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
import type {
  AssetPage, MediaProxy, PreviewSegment,
} from "../../../api/types";
import {
  admitTimeline, MAX_CANVAS_PX, MAX_VIDEO_SOURCES,
  type TimelineAdmission,
} from "./mediaCaps";
import {
  compositePlan, drawPlan, finalizeOp, previewCanvas,
  type CanvasSize, type Ctx2d, type DrawOp,
} from "./compositor";
import {
  ImageFrameSource, SegmentFrameSource, SourcePool,
  VideoFrameSource, rvfcSupported,
  type Drawable, type FrameResult, type FrameSource,
} from "./frameSource";
import { fitDims, programEnd } from "./frameMap";
import { coveringSegment } from "./previewSegments";

export type PreviewState =
  | "idle" | "loading" | "ready" | "playing" | "paused"
  | "buffering" | "stale" | "degraded" | "failed" | "unavailable";

export type FidelityLabel =
  | "schematic"
  | "interactive — approximate"
  | "interactive — approximate (unverified frame mapping)"
  | "rendered segment — engine-qualified"
  | "rendered segment — engine-qualified (unverified frame mapping)"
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
  /** P-3 — proxy lifecycle rows for this project (all profiles).
   * Selection is explicit (`sourceProfile`); a clip whose chosen proxy
   * isn't servable draws as refused — never silently substituted. */
  private proxies: MediaProxy[] = [];
  /** null = Original; otherwise the selected proxy profile id. */
  private sourceProfile: string | null = null;
  /** P-4 — rendered-segment lifecycle rows for the bound timeline.
   * Rendered mode is explicit: when on, a ready segment covering the
   * requested frame decodes through SegmentFrameSource and replaces
   * the interactive composite wholesale (the segment already holds
   * the engine's composite — spatial, camera, fades, canonical
   * order). Uncovered frames keep the interactive path with its
   * honest 'approximate' label. */
  private segments: PreviewSegment[] = [];
  private renderedMode = false;
  /** Selected segment quality profile; null = any ready profile. */
  private segmentProfile: string | null = null;
  /** Bounded pool keyed on segment row id (at most 4 live segment
   * elements — larger than a playhead's adjacent-coverage working
   * set; eviction disposes element + object URL). */
  private segSources = new SourcePool<SegmentFrameSource>(
    4, (id) => this.makeSegSource(id));
  /** Presented drawable of the segment currently painting, if any. */
  private segDrawable: Drawable | null = null;
  /** Canonical source geometry per clip (original probe dims) — the
   * transform contract NEVER uses decoded proxy dims (Package C: the
   * proxy representation must not change anchor/fit/framing). */
  private srcDims = new Map<string, { w: number; h: number }>();
  private assetsMeta: Record<string, { name: string; kind: string }> = {};
  /** Base diagnostics produced at attach (refused clips, bounds) —
   * proxy-state notices merge on top so selection changes can
   * recompute them without re-admitting the timeline. */
  private baseDiags: string[] = [];
  private gen = 0;
  /** Attach validity is a separate generation: proxy refreshes,
   * profile switches and frame requests bump `gen` to supersede
   * in-flight decodes, but they must NOT strand a mid-flight attach
   * in "loading" — only a newer attach or dispose supersedes it. */
  private attachGen = 0;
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
  /** P-3 — last-fetched proxy rows (player status surfaces). */
  get proxyRows(): MediaProxy[] { return this.proxies; }
  /** P-4 — last-fetched segment rows (player status surfaces). */
  get segmentRows(): PreviewSegment[] { return this.segments; }
  get isRenderedMode(): boolean { return this.renderedMode; }
  get activeSegmentProfile(): string | null { return this.segmentProfile; }
  /** Asset id → {name, kind} from the attach-time fetch (the proxies
   * panel labels rows with real names; nothing invented). */
  get assetMeta(): Record<string, { name: string; kind: string }> {
    return this.assetsMeta;
  }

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
  private isAttachCurrent = (g: number) =>
    !this.disposed && g === this.attachGen && this.ctx !== null;

  private makeSource(clipId: string): FrameSource {
    const c = this.detail!.clips.find((x) => x.id === clipId)!;
    if (this.admission?.byClip[clipId]?.mode === "image") {
      return new ImageFrameSource(this.projectId, c.source_asset_id);
    }
    // P-3 — an explicit proxy selection binds the clip's ready proxy
    // blob; frame indices/windows are identical by contract.
    const px = this.proxyFor(c.source_asset_id);
    return new VideoFrameSource(this.projectId, c.source_asset_id,
      c.src_fps_num, c.src_fps_den, px?.id ?? null);
  }

  private makeSegSource(rowId: string): SegmentFrameSource {
    const row = this.segments.find((r) => r.id === rowId);
    if (!row) throw new Error(`segment row ${rowId} is no longer listed`);
    return new SegmentFrameSource(
      this.projectId, row.timeline_id, row.id,
      row.start_frame, row.fps_num, row.fps_den);
  }

  /** The ready segment serving absolute tl frame `n` under the
   * selected profile — null when uncovered (the interactive path
   * stays the fallback with its honest 'approximate' label). */
  segmentFor(n: number): PreviewSegment | null {
    if (!this.renderedMode) return null;
    return coveringSegment(this.segments, n, this.segmentProfile);
  }

  /** P-4 — toggle rendered-segment mode. Disposes pooled segment
   * elements and invalidates in-flight work; the caller re-requests
   * the current frame. */
  setRenderedMode(on: boolean): void {
    if (this.renderedMode === on) return;
    this.renderedMode = on;
    this.gen++;
    this.segSources.disposeAll();
    this.segDrawable = null;
    this.refreshDiagnostics();
  }

  /** P-4 — select the serving quality profile (null = any ready). */
  setSegmentProfile(profile: string | null): void {
    if (this.segmentProfile === profile) return;
    this.segmentProfile = profile;
    if (!this.renderedMode) return;
    this.gen++;
    this.segSources.disposeAll();
    this.segDrawable = null;
    this.refreshDiagnostics();
  }

  /** P-4 — re-pull segment rows after lifecycle changes (job
   * completion, clear). Ready-set changes recycle pooled sources so
   * nothing decodes a revoked blob. */
  async refreshSegments(rows?: PreviewSegment[]): Promise<void> {
    if (this.disposed || !this.ctx || !this.detail) return;
    if (rows) {
      this.segments = rows;
    } else {
      try {
        const res = await apiFetch<{ segments?: PreviewSegment[] }>(
          `/api/projects/${this.projectId}/timelines/${this.detail.id}`
          + "/preview-segments");
        this.segments = res.segments ?? [];
      } catch { /* keep last-known rows; diagnostics stay honest */ }
    }
    if (this.renderedMode) {
      this.gen++;
      this.segSources.disposeAll();
      this.segDrawable = null;
    }
    this.refreshDiagnostics();
  }

  /** The servable proxy row for one asset under the current
   * selection — 'ready' + file_url only (the list route already
   * rewrites stale/missing rows out of 'ready'). */
  private proxyFor(assetId: string): MediaProxy | null {
    if (!this.sourceProfile) return null;
    return this.proxies.find((p) =>
      p.asset_id === assetId && p.profile === this.sourceProfile
      && p.status === "ready" && p.file_url) ?? null;
  }

  /** Status text for an asset's selected-profile row ('none' when no
   * row exists at all) — the honest selector/diagnostic label. */
  private proxyStatusFor(assetId: string): string {
    if (!this.sourceProfile) return "original";
    const row = this.proxies.find((p) =>
      p.asset_id === assetId && p.profile === this.sourceProfile);
    return row ? row.status : "missing";
  }

  /** Ops where the selected representation exists. In proxy mode a
   * clip without a servable proxy becomes 'refused' (the striped
   * placeholder) — reported, never swapped back to the original. */
  private applySelection(ops: DrawOp[]): DrawOp[] {
    if (!this.sourceProfile) return ops;
    return ops.map((op) => {
      if (op.kind !== "clip") return op;
      const c = this.detail!.clips.find((x) => x.id === op.clipId)!;
      return this.proxyFor(c.source_asset_id)
        ? op : { ...op, kind: "refused" as const };
    });
  }

  /** Recompute surfaced diagnostics: base attach notices + one
   * honest line per clip whose selected proxy can't serve. */
  private refreshDiagnostics() {
    const pxDiags: string[] = [];
    if (this.sourceProfile && this.detail) {
      const seen = new Set<string>();
      for (const c of this.detail.clips) {
        if (seen.has(c.source_asset_id)) continue;
        seen.add(c.source_asset_id);
        const st = this.proxyStatusFor(c.source_asset_id);
        if (st !== "ready") {
          pxDiags.push(
            `proxy ${this.sourceProfile} for asset `
            + `${c.source_asset_id.slice(-6)} is ${st} — select `
            + `Original or generate/regenerate`);
        }
      }
    }
    this.diagnostics = [...this.baseDiags, ...pxDiags];
    this.hooks.onDiagnostics?.(this.diagnostics);
  }

  /** P-3 — switch the decoded representation. Disposes pooled
   * elements + cached drawables and invalidates in-flight work; the
   * caller re-requests the current frame. Same logical timeline
   * frame, same canonical geometry — only the decoded bitmap source
   * changes. Never called with an in-flight playback: the surface
   * pauses first. */
  setSourceProfile(profile: string | null): void {
    if (this.sourceProfile === profile) return;
    this.sourceProfile = profile;
    this.gen++;
    this.pool.disposeAll();
    this.drawables.clear();
    this.refreshDiagnostics();
  }

  /** P-3 — re-pull proxy rows after lifecycle changes (job progress,
   * regeneration, deletion); callers that already fetched pass them
   * in. Ready-set changes recycle pooled sources so nothing decodes
   * a revoked blob. */
  async refreshProxies(rows?: MediaProxy[]): Promise<void> {
    if (this.disposed || !this.ctx) return;
    if (rows) {
      this.proxies = rows;
    } else {
      try {
        const res = await apiFetch<{ proxies?: MediaProxy[] }>(
          `/api/projects/${this.projectId}/proxies`);
        this.proxies = res.proxies ?? [];
      } catch { /* keep last-known rows; diagnostics stay honest */ }
    }
    this.gen++;
    this.pool.disposeAll();
    this.drawables.clear();
    this.refreshDiagnostics();
  }

  /** Attach a canvas and committed detail. Re-attach on revision
   * change invalidates every in-flight request and cached drawable —
   * committed state only; pending UCC edits never enter the plan. */
  async attach(
    ctx: Ctx2d | null, detail: TimelineDetail, projectId: string,
  ): Promise<void> {
    this.gen++;
    this.attachGen++;
    const g = this.attachGen;
    this.ctx = ctx; this.detail = detail; this.projectId = projectId;
    this.boundRevision = detail.revision;
    this.ops = []; this.drawables.clear();
    if (!ctx) { this.setState("idle"); return; }
    this.setState("loading");
    this.diagnostics = []; this.baseDiags = [];
    try {
      // One asset-metadata fetch per attach — probe fields drive
      // admission; nothing is invented. Proxy rows ride alongside:
      // they only matter when the user selects a proxy profile.
      const [page, px, sg] = await Promise.all([
        apiFetch<AssetPage>(
          `/api/projects/${projectId}/assets?limit=500`),
        apiFetch<{ proxies?: MediaProxy[] }>(
          `/api/projects/${projectId}/proxies`)
          .catch(() => ({ proxies: [] as MediaProxy[] })),
        apiFetch<{ segments?: PreviewSegment[] }>(
          `/api/projects/${projectId}/timelines/${detail.id}`
          + "/preview-segments")
          .catch(() => ({ segments: [] as PreviewSegment[] })),
      ]);
      if (!this.isAttachCurrent(g)) return;
      this.proxies = px.proxies ?? [];
      this.segments = sg.segments ?? [];
      const assets: Record<string, Asset> = {};
      this.assetsMeta = {};
      for (const a of page.items) {
        assets[a.id] = a;
        this.assetsMeta[a.id] = { name: a.name, kind: a.kind };
      }
      this.srcDims.clear();
      for (const c of detail.clips) {
        const p = (assets[c.source_asset_id]?.media_json?.probe
          ?? {}) as { width?: number; height?: number };
        if (p.width && p.height) {
          this.srcDims.set(c.id, { w: p.width, h: p.height });
        }
      }
      this.admission = admitTimeline(detail, assets);
      this.baseDiags = this.admission.refused.flatMap(
        (id) => this.admission!.byClip[id].reasons);
      if (!this.admission.rateOk) {
        this.baseDiags.unshift(this.admission.rateReason!);
        this.refreshDiagnostics();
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
        this.baseDiags.push(
          `canvas ${this.canvas.w}×${this.canvas.h} exceeds the `
          + `${MAX_CANVAS_PX}-pixel preview bound`);
        this.refreshDiagnostics();
        return;
      }
      this.verifiedMode = rvfcSupported();
      this.setFidelity(this.admission.hasVisual
        ? (this.verifiedMode ? "interactive — approximate"
          : "interactive — approximate (unverified frame mapping)")
        : "schematic");
      this.setState(this.admission.refused.length
        ? "degraded" : "ready");
      this.refreshDiagnostics();
    } catch (e) {
      if (!this.isAttachCurrent(g)) return;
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
    // P-4 — rendered mode: a ready segment covering n paints the
    // engine's composite directly (verified presented-frame identity);
    // per-clip ops never run on covered frames.
    const seg = this.segmentFor(n);
    if (seg) {
      let res: FrameResult;
      try {
        res = await this.segSources.get(seg.id).frameAt(
          n, g, this.isCurrent);
      } catch (e) {
        res = { ok: false, verified: false,
          reason: (e as Error).message };
      }
      if (!this.isCurrent(g)) return null;
      if (!res.ok) {
        this.diagnostics.push(
          `segment ${seg.id.slice(-6)} frame ${n}: ${res.reason}`);
        this.setState("failed");
        this.hooks.onDiagnostics?.(this.diagnostics);
        return null;
      }
      if (res.verified === false) {
        this.setFidelity(
          "rendered segment — engine-qualified (unverified frame mapping)");
      } else {
        this.setFidelity("rendered segment — engine-qualified");
      }
      this.segDrawable = res.drawable ?? null;
      this.ops = [];
      this.drawSegment(res.drawable ?? null);
      this.hooks.onPresented?.(n);
      return n;
    }
    this.segDrawable = null;
    // Uncovered frame in rendered mode — restore the honest
    // interactive label (the rendered claim must not linger on
    // approximated frames).
    if (this.renderedMode) {
      this.setFidelity(ad.hasVisual
        ? (this.verifiedMode ? "interactive — approximate"
          : "interactive — approximate (unverified frame mapping)")
        : "schematic");
    }
    const ops = this.applySelection(compositePlan(detail, ad, n));
    // Decode each op's frame (sequential keeps source count bounded;
    // superseded work drops at each await).
    for (const op of ops) {
      if (op.kind !== "clip") continue;
      if (!this.isCurrent(g)) return null;
      const src = this.pool.get(op.clipId);
      let res: FrameResult;
      try {
        res = await src.frameAt(
          op.frameIdx, op.winLo, op.winHi, g, this.isCurrent);
      } catch (e) {
        // e.g. a selected proxy's blob vanished server-side after the
        // row was listed — honest decode failure, never silent.
        res = { ok: false, verified: false,
          reason: (e as Error).message };
      }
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
    // Finalize geometry with CANONICAL source dims (a proxy's smaller
    // bitmap must not move anchor/fit/framing — Package C), then paint.
    const clipById = new Map(detail.clips.map((c) => [c.id, c]));
    const finalOps = ops.map((op) => {
      const d = this.drawables.get(op.clipId);
      const clip = clipById.get(op.clipId)!;
      const geo = this.srcDims.get(op.clipId)
        ?? (d ? { w: d.w, h: d.h } : null);
      return op.kind === "clip" && d && geo
        ? finalizeOp(op, detail, clip, this.canvas, geo.w, geo.h, n)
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
    // P-4 — covered frame: repaint the segment element's presented
    // frame (no seeking during playback).
    const seg = this.segmentFor(n);
    if (seg) {
      const src = this.segSources.peek(seg.id);
      const fresh = src instanceof SegmentFrameSource ? src.current() : null;
      const d = fresh ?? this.segDrawable;
      this.ops = [];
      /* Hold the last painted composite across a decode gap: a
       * covering element still fetching metadata — or a stale
       * drawable whose element was recycled — must not flash black
       * over live playback. */
      const dead = d?.draw instanceof HTMLVideoElement
        && d.draw.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
      if (!d || dead) return null;
      this.segDrawable = d;
      this.drawSegment(d);
      /* A held paint across a decode gap is not a fresh presentation
       * of n — report the element's actual presented index, never the
       * requested one, and claim nothing when the paint was held. */
      if (!fresh) return null;
      const el = (src as SegmentFrameSource).element();
      const presented = el
        ? seg.start_frame
          + Math.floor(el.currentTime * seg.fps_num / seg.fps_den)
        : n;
      this.hooks.onPresented?.(presented);
      return presented;
    }
    this.segDrawable = null;
    const ops = this.applySelection(compositePlan(detail, ad, n));
    const clipById = new Map(detail.clips.map((c) => [c.id, c]));
    const finalOps = ops.map((op) => {
      const d = this.drawables.get(op.clipId);
      const clip = clipById.get(op.clipId)!;
      const geo = this.srcDims.get(op.clipId)
        ?? (d ? { w: d.w, h: d.h } : null);
      return op.kind === "clip" && d && geo
        ? finalizeOp(op, detail, clip, this.canvas, geo.w, geo.h, n)
        : op;
    });
    this.ops = finalOps;
    const r = drawPlan(ctx, finalOps,
      (op) => this.drawables.get(op.clipId) ?? null, this.canvas);
    this.hooks.onPresented?.(n);
    return r.pending.length ? null : n;
  }

  /** P-4 — paint a whole-canvas segment drawable: black base, then
   * the frame aspect-fitted (the segment's dims are the profile-
   * bounded preview geometry of the same canvas aspect — fit is
   * scale-only, never a re-layout). */
  private drawSegment(d: Drawable | null): void {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.save();
    ctx.globalAlpha = 1; ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, this.canvas.w, this.canvas.h);
    if (d?.draw) {
      try {
        const [fw, fh] = fitDims(d.w, d.h, this.canvas.w, this.canvas.h);
        ctx.drawImage(d.draw, 0, 0, d.w, d.h,
          (this.canvas.w - fw) / 2, (this.canvas.h - fh) / 2, fw, fh);
      } catch {
        /* element invalidated mid-repaint (pool recycle, blob revoke)
         * — drop it so the next tick re-reads current() rather than
         * wedging the repaint loop on a dead drawable. */
        this.segDrawable = null;
      }
    }
    ctx.restore();
  }

  /** Segment element for transport playback/drift correction. */
  segmentEl(n: number): HTMLVideoElement | null {
    const seg = this.segmentFor(n);
    if (!seg) return null;
    const src = this.segSources.peek(seg.id);
    return src instanceof SegmentFrameSource ? src.element() : null;
  }

  /** The segment row currently serving playback, if any. */
  segmentRowFor(n: number): PreviewSegment | null {
    return this.segmentFor(n);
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
    this.attachGen++;
    this.pool.disposeAll();
    this.drawables.clear();
    this.srcDims.clear();
    this.proxies = [];
    this.segments = [];
    this.segSources.disposeAll();
    this.segDrawable = null;
    this.renderedMode = false;
    this.ctx = null; this.detail = null; this.ops = [];
    this.setState("idle");
  }
}
