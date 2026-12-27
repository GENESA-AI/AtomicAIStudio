/**
 * AVEP-P1-I12 — the shared preview coordinator (Package A/G).
 *
 * One instance per mounted player. Every request binds {project,
 * timeline, committed revision, generation}; stale or superseded
 * results are dropped before they can paint (G — revision safety).
 * Fidelity labels: 'schematic' | 'interactive — approximate' |
 * 'rendered proxy — unavailable' | 'final export — independent'.
 */
import type { Asset, TimelineDetail } from "../../../api/types";
import { apiFetch } from "../../../api/client";
import type { AssetPage } from "../../../api/types";
import {
  admitTimeline, MAX_CANVAS_PX, MAX_VIDEO_SOURCES,
  type TimelineAdmission,
} from "./mediaCaps";
import {
  compositePlan, drawPlan, finalizeOp, previewCanvas,
  type CanvasSize, type Ctx2d, type DrawOp,
} from "./compositor";
import {
  ImageFrameSource, SourcePool, VideoFrameSource, rvfcSupported,
  type FrameSource,
} from "./frameSource";
import { programEnd } from "./frameMap";

export type PreviewState =
  | "idle" | "loading" | "ready" | "playing" | "paused"
  | "buffering" | "stale" | "degraded" | "failed" | "unavailable";

export type FidelityLabel =
  | "schematic"
  | "interactive — approximate"
  | "interactive — approximate (unverified frame mapping)"
  | "rendered proxy — unavailable in this build"
  | "final export — independent authority";

export interface CoordinatorHooks {
  onState?: (s: PreviewState) => void;
  onFidelity?: (f: FidelityLabel) => void;
  onDiagnostics?: (d: string[]) => void;
  /** A decoded frame is on the canvas (test/acceptance hook). */
  onPresented?: (n: number) => void;
}

export class PreviewCoordinator {
  private detail: TimelineDetail | null = null;
  private projectId = "";
  private admission: TimelineAdmission | null = null;
  private canvas: CanvasSize = { w: 0, h: 0 };
  private ctx: Ctx2d | null = null;
  private ops: DrawOp[] = [];
  private pool = new SourcePool(MAX_VIDEO_SOURCES, (clipId) => this.makeSource(clipId));
  private drawables = new Map<string, ReturnType<FrameSource["current"]>>();
  private gen = 0;
  private boundRevision = 0;
  private _state: PreviewState = "idle";
  private _fidelity: FidelityLabel = "schematic";
  private diagnostics: string[] = [];
  private disposed = false;
  private verifiedMode = true; // flips if any video lacks rVFC verify

  constructor(private hooks: CoordinatorHooks = {}) {}

  get state(): PreviewState { return this._state; }
  get fidelity(): FidelityLabel { return this._fidelity; }
  get generation(): number { return this.gen; }
  get canvasSize(): CanvasSize { return this.canvas; }
  get programEndFrames(): number {
    return this.detail ? programEnd(this.detail) : 0;
  }
  /** The ops for the currently bound frame (tests/transport). */
  get currentOps(): DrawOp[] { return this.ops; }
  get currentDetail(): TimelineDetail | null { return this.detail; }

  private setState(s: PreviewState) {
    if (this._state === s) return;
    this._state = s; this.hooks.onState?.(s);
  }
  private setFidelity(f: FidelityLabel) {
    if (this._fidelity === f) return;
    this._fidelity = f; this.hooks.onFidelity?.(f);
  }
  private isCurrent = (g: number) =>
    !this.disposed && g === this.gen && this.ctx !== null;

  private makeSource(clipId: string): FrameSource {
    const c = this.detail!.clips.find((x) => x.id === clipId)!;
    if (this.admission?.byClip[clipId]?.mode === "image") {
      return new ImageFrameSource(this.projectId, c.source_asset_id);
    }
    return new VideoFrameSource(this.projectId, c.source_asset_id,
      c.src_fps_num, c.src_fps_den);
  }

  /** Attach a canvas and committed detail. Re-attach on revision
   * change invalidates every in-flight request and cached drawable —
   * committed state only; pending UCC edits never enter the plan. */
  async attach(
    ctx: Ctx2d | null, detail: TimelineDetail, projectId: string,
  ): Promise<void> {
    this.gen++;
    const g = this.gen;
    this.ctx = ctx; this.detail = detail; this.projectId = projectId;
    this.boundRevision = detail.revision;
    this.ops = []; this.drawables.clear();
    if (!ctx) { this.setState("idle"); return; }
    this.setState("loading");
    this.diagnostics = [];
    try {
      // One asset-metadata fetch per attach — probe fields drive
      // admission; nothing is invented.
      const page = await apiFetch<AssetPage>(
        `/api/projects/${projectId}/assets?limit=500`);
      if (!this.isCurrent(g)) return;
      const assets: Record<string, Asset> = {};
      for (const a of page.items) assets[a.id] = a;
      this.admission = admitTimeline(detail, assets);
      this.diagnostics = this.admission.refused.flatMap(
        (id) => this.admission!.byClip[id].reasons);
      if (!this.admission.rateOk) {
        this.diagnostics.unshift(this.admission.rateReason!);
        this.hooks.onDiagnostics?.(this.diagnostics);
        this.setFidelity("interactive — approximate");
        this.setState("unavailable");
        return;
      }
      this.canvas = previewCanvas(detail, (c) => {
        const a = assets[c.source_asset_id];
        const p = (a?.media_json?.probe ?? {}) as
          { width?: number; height?: number };
        return p.width && p.height ? { w: p.width, h: p.height } : null;
      });
      if (this.canvas.w * this.canvas.h > MAX_CANVAS_PX) {
        this.setState("unavailable");
        this.diagnostics.push(
          `canvas ${this.canvas.w}×${this.canvas.h} exceeds the `
          + `${MAX_CANVAS_PX}-pixel preview bound`);
        this.hooks.onDiagnostics?.(this.diagnostics);
        return;
      }
      this.verifiedMode = rvfcSupported();
      this.setFidelity(this.admission.hasVisual
        ? (this.verifiedMode ? "interactive — approximate"
          : "interactive — approximate (unverified frame mapping)")
        : "schematic");
      this.setState(this.admission.refused.length
        ? "degraded" : "ready");
      this.hooks.onDiagnostics?.(this.diagnostics);
    } catch (e) {
      if (!this.isCurrent(g)) return;
      this.diagnostics.push(`preview load failed: ${(e as Error).message}`);
      this.hooks.onDiagnostics?.(this.diagnostics);
      this.setState("failed");
    }
  }

  /** Mark current bound state stale (timeline revision moved without
   * re-attach — caller re-attaches with the new detail). */
  markStale(): void {
    if (this._state !== "idle") this.setState("stale");
  }

  /** Render output frame n into the bound canvas. Latest-request-wins:
   * an older generation never paints after a newer request. Returns
   * the painted frame or null when superseded/failed. */
  async requestFrame(n: number): Promise<number | null> {
    const ctx = this.ctx, detail = this.detail, ad = this.admission;
    if (!ctx || !detail || !ad || !ad.rateOk || this.disposed) {
      return null;
    }
    if (detail.revision !== this.boundRevision) {
      this.markStale(); return null;
    }
    this.gen++;
    const g = this.gen;
    const ops = compositePlan(detail, ad, n);
    // Decode each op's frame (sequential keeps source count bounded;
    // superseded work drops at each await).
    for (const op of ops) {
      if (op.kind !== "clip") continue;
      if (!this.isCurrent(g)) return null;
      const src = this.pool.get(op.clipId);
      const res = await src.frameAt(
        op.frameIdx, op.winLo, op.winHi, g, this.isCurrent);
      if (!this.isCurrent(g)) return null;
      if (!res.ok) {
        this.diagnostics.push(
          `frame ${op.frameIdx} of clip ${op.clipId}: ${res.reason}`);
        this.setState("failed");
        this.hooks.onDiagnostics?.(this.diagnostics);
        return null;
      }
      if (res.verified === false) {
        this.verifiedMode = false;
        this.setFidelity(
          "interactive — approximate (unverified frame mapping)");
      }
      this.drawables.set(op.clipId, res.drawable ?? null);
    }
    if (!this.isCurrent(g)) return null;
    // Finalize geometry with real dims, then paint.
    const clipById = new Map(detail.clips.map((c) => [c.id, c]));
    const finalOps = ops.map((op) => {
      const d = this.drawables.get(op.clipId);
      const clip = clipById.get(op.clipId)!;
      return op.kind === "clip" && d
        ? finalizeOp(op, detail, clip, this.canvas, d.w, d.h, n)
        : op;
    });
    this.ops = finalOps;
    drawPlan(ctx, finalOps,
      (op) => this.drawables.get(op.clipId) ?? null, this.canvas);
    this.hooks.onPresented?.(n);
    return n;
  }

  /** Fast path during transport: repaint whatever frame each video
   * element currently presents (no seeking). */
  repaintPresented(n: number): number | null {
    const ctx = this.ctx, detail = this.detail, ad = this.admission;
    if (!ctx || !detail || !ad || !ad.rateOk || this.disposed) {
      return null;
    }
    if (detail.revision !== this.boundRevision) {
      this.markStale(); return null;
    }
    const ops = compositePlan(detail, ad, n);
    const clipById = new Map(detail.clips.map((c) => [c.id, c]));
    const finalOps = ops.map((op) => {
      const d = this.drawables.get(op.clipId);
      const clip = clipById.get(op.clipId)!;
      return op.kind === "clip" && d
        ? finalizeOp(op, detail, clip, this.canvas, d.w, d.h, n)
        : op;
    });
    this.ops = finalOps;
    const r = drawPlan(ctx, finalOps,
      (op) => this.drawables.get(op.clipId) ?? null, this.canvas);
    this.hooks.onPresented?.(n);
    return r.pending.length ? null : n;
  }

  /** Source handle for transport playback/drift correction. */
  source(clipId: string): FrameSource | undefined {
    return this.pool.peek(clipId);
  }

  /** Present the video element of a clip for playback (no seek). */
  videoEl(clipId: string) {
    const s = this.source(clipId);
    return s instanceof VideoFrameSource ? s.element() : null;
  }

  /** Register a live drawable for a clip (transport-driven). */
  notePresented(clipId: string): void {
    const s = this.source(clipId);
    const d = s?.current() ?? null;
    if (d) this.drawables.set(clipId, d);
  }

  dispose(): void {
    this.disposed = true;
    this.gen++;
    this.pool.disposeAll();
    this.drawables.clear();
    this.ctx = null; this.detail = null; this.ops = [];
    this.setState("idle");
  }
}
