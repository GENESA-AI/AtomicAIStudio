// AVEP-P1-I12 — coordinator: committed-revision binding, generation
// supersession, admission states, fidelity labels, disposal.
// DOM-free: frame sources are faked; the ctx is a recording canvas.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Asset, TimelineClip, TimelineDetail, TimelineTrack,
} from "../../../api/types";
import { PreviewCoordinator } from "./coordinator";
import type { Ctx2d } from "./compositor";

const apiFetch = vi.fn();
vi.mock("../../../api/client", () => ({
  apiFetch: (...a: unknown[]) => apiFetch(...a),
}));

/* ── controllable frame sources ─────────────────────────────────── */
const st = vi.hoisted(() => ({
  frames: [] as { clipKind: string; idx: number }[],
  disposed: 0,
  gate: null as Promise<void> | null,
  verifiedFlag: true,
}));

vi.mock("./frameSource", async (importOriginal) => {
  const m = await importOriginal<typeof import("./frameSource")>();
  class FakeVideo {
    constructor(
      readonly projectId: string, readonly assetId: string,
      readonly fpsNum: number, readonly fpsDen: number) {}
    prepare() { return Promise.resolve(); }
    async frameAt(idx: number, _lo: number, _hi: number, gen: number,
      isCurrent: (g: number) => boolean) {
      st.frames.push({ clipKind: "video", idx });
      if (st.gate) await st.gate;
      if (!isCurrent(gen)) return { ok: false, verified: false,
        reason: "superseded" };
      return { ok: true, verified: st.verifiedFlag,
        drawable: { draw: {} as CanvasImageSource, w: 640, h: 360 } };
    }
    current() { return { draw: {} as CanvasImageSource, w: 640, h: 360 }; }
    element() { return null; }
    dispose() { st.disposed++; }
  }
  class FakeImage {
    constructor(readonly projectId: string, readonly assetId: string) {}
    prepare() { return Promise.resolve(); }
    async frameAt() {
      st.frames.push({ clipKind: "image", idx: 0 });
      return { ok: true, verified: true,
        drawable: { draw: {} as CanvasImageSource, w: 320, h: 180 } };
    }
    current() { return { draw: {} as CanvasImageSource, w: 320, h: 180 }; }
    dispose() { st.disposed++; }
  }
  return { ...m,
    VideoFrameSource: FakeVideo, ImageFrameSource: FakeImage,
    rvfcSupported: () => true };
});

/* ── fixtures ───────────────────────────────────────────────────── */
const TRACK = (id: string, over: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id, project_id: "p", timeline_id: "t", kind: "video",
  name: id.toUpperCase(), position: 0,
  visible: true, locked: false, muted: false,
  gain_db: 0, solo: false,
  automation_json: "[]", automation_interp: "linear",
  created_at: "2026-01-01", ...over,
});
const CLIP = (id: string, over: Partial<TimelineClip> = {}): TimelineClip => ({
  id, project_id: "p", timeline_id: "t", track_id: "v1",
  start_frames: 0, position: 0,
  source_asset_id: "a", source_version_id: "v",
  source_sha256: "ab".repeat(32),
  in_frame: 0, out_frame: 72,
  src_frames: 72, src_fps_num: 24, src_fps_den: 1,
  src_duration_s: 3, src_has_audio: true, gain_db: 0,
  fade_in_units: 0, fade_in_curve: "linear",
  fade_out_units: 0, fade_out_curve: "linear",
  automation_json: "[]",
  shot_id: null, scene_id: null,
  created_at: "2026-01-01", ...over,
});
const DETAIL = (over: Partial<TimelineDetail> = {}): TimelineDetail => ({
  id: "t", project_id: "p", name: "Cut", description: "",
  fps_num: 24, fps_den: 1, status: "active", revision: 3,
  created_at: "2026-01-01", updated_at: "2026-01-01",
  tracks: [TRACK("v1")],
  clips: [CLIP("c0")],
  crossfades: [],
  total_duration_s: 3,
  undo_label: null, redo_label: null,
  ...over,
});
const ASSET = (over: Partial<Asset> = {}): Asset => ({
  id: "a", project_id: "p", kind: "video",
  name: "clip.mp4", byte_size: 1_000_000, sha256: "ab".repeat(32),
  media_json: { probe: { ok: true, codec: "h264",
    width: 640, height: 360, fps: 24, frames: 72, vfr: false } },
  created_at: "2026-01-01", ...over,
} as Asset);

function recCtx() {
  const calls: unknown[][] = [];
  const ctx: Ctx2d & { calls: unknown[][] } = {
    calls,
    save: () => calls.push(["save"]),
    restore: () => calls.push(["restore"]),
    transform: (...a: number[]) => calls.push(["transform", ...a]),
    drawImage: (...a: unknown[]) => calls.push(["drawImage", ...a]),
    fillRect: (...a: number[]) => calls.push(["fillRect", ...a]),
    globalAlpha: 1, fillStyle: "#000",
    canvas: { width: 640, height: 360 },
  };
  return ctx;
}

const defer = () => {
  let res!: () => void;
  const p = new Promise<void>((r) => { res = r; });
  return { p, res };
};

beforeEach(() => {
  st.frames.length = 0; st.disposed = 0; st.gate = null;
  st.verifiedFlag = true;
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ items: [ASSET()], total: 1 });
});

describe("PreviewCoordinator", () => {
  it("attaches ready with the interactive fidelity label", async () => {
    const states: string[] = [];
    const c = new PreviewCoordinator({ onState: (s) => states.push(s) });
    await c.attach(recCtx(), DETAIL(), "p");
    expect(c.state).toBe("ready");
    expect(c.fidelity).toBe("interactive — approximate");
    expect(c.canvasSize).toEqual({ w: 640, h: 360 });
    expect(states).toEqual(["loading", "ready"]);
  });

  it("P-3 — proxy refresh/profile switch mid-attach must not strand it",
    async () => {
      // refreshProxies/setSourceProfile bump the request generation to
      // supersede decodes; an in-flight attach has its own generation —
      // a mid-flight bump must not leave the state stuck 'loading'.
      const ctx = recCtx();
      const c = new PreviewCoordinator();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      apiFetch.mockImplementation(async () => {
        await gate;
        return { items: [ASSET()], total: 1 };
      });
      const pending = c.attach(ctx, DETAIL(), "p");
      await c.refreshProxies([{
        id: "px1", asset_id: "a",
        source_version_id: "v", source_sha256: "ab".repeat(32),
        profile: "p540", fingerprint: "f", status: "ready",
        proxy_sha256: "cd".repeat(32), byte_size: 1,
        width: 640, height: 360, fps: "24/1",
        duration_s: 3, codec: "h264", frames: 72,
        job_id: null, error: null, contract: {},
        file_url: "/api/projects/p/proxies/px1/file",
        created_at: "2026-01-01", updated_at: "2026-01-01",
      }]);
      c.setSourceProfile("p540");
      release();
      await pending;
      expect(c.state).toBe("ready");
    });

  it("requestFrame decodes and paints the mapped source frame", async () => {
    const ctx = recCtx();
    const c = new PreviewCoordinator();
    await c.attach(ctx, DETAIL(), "p");
    expect(await c.requestFrame(5)).toBe(5);
    expect(st.frames).toEqual([{ clipKind: "video", idx: 5 }]);
    expect(ctx.calls.some((x) => x[0] === "drawImage")).toBe(true);
    expect(c.currentOps[0].clipId).toBe("c0");
  });

  it("latest request wins — a superseded request never paints", async () => {
    const ctx = recCtx();
    const c = new PreviewCoordinator();
    await c.attach(ctx, DETAIL(), "p");
    const g = defer(); st.gate = g.p;
    const slow = c.requestFrame(2);
    const fast = c.requestFrame(9);
    g.res();
    expect(await slow).toBeNull();
    expect(await fast).toBe(9);
    // the stale request's decode result was dropped — only the final
    // frame's draw landed after release
    const lastDraw = ctx.calls.filter((x) => x[0] === "drawImage")
      .at(-1);
    expect(lastDraw).toBeTruthy();
    expect(c.currentOps[0].frameIdx).toBe(9);
  });

  it("rejects work once the committed revision moves (stale)", async () => {
    const states: string[] = [];
    const c = new PreviewCoordinator({ onState: (s) => states.push(s) });
    const d = DETAIL();
    await c.attach(recCtx(), d, "p");
    d.revision = 4;
    expect(await c.requestFrame(1)).toBeNull();
    expect(c.state).toBe("stale");
  });

  it("refused clips paint explicit placeholders; state 'degraded'", async () => {
    apiFetch.mockResolvedValue({ items: [], total: 0 }); // asset missing
    const ctx = recCtx();
    const c = new PreviewCoordinator();
    await c.attach(ctx, DETAIL(), "p");
    expect(c.state).toBe("degraded");
    expect(await c.requestFrame(0)).toBe(0);
    expect(c.currentOps[0].kind).toBe("refused");
    // no decode happened — the refused clip draws a placeholder
    expect(st.frames).toEqual([]);
  });

  it("unqualified timeline rate → 'unavailable', frames refused", async () => {
    const diags: string[] = [];
    const c = new PreviewCoordinator(
      { onDiagnostics: (d) => diags.push(...d) });
    await c.attach(recCtx(), DETAIL({ fps_num: 25 }), "p");
    expect(c.state).toBe("unavailable");
    expect(diags.join(" ")).toContain("25/1");
    expect(await c.requestFrame(0)).toBeNull();
  });

  it("audio-only timelines report schematic fidelity", async () => {
    const c = new PreviewCoordinator();
    const d = DETAIL({
      tracks: [TRACK("a1", { kind: "audio" })],
      clips: [CLIP("c0", { track_id: "a1" })],
    });
    await c.attach(recCtx(), d, "p");
    expect(c.fidelity).toBe("schematic");
    expect(c.state).toBe("ready");
  });

  it("unverified frame mapping downgrades the fidelity label", async () => {
    st.verifiedFlag = false;
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    await c.requestFrame(0);
    expect(c.fidelity)
      .toBe("interactive — approximate (unverified frame mapping)");
  });

  it("dispose releases sources and refuses further work", async () => {
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    await c.requestFrame(0); // materialize a source
    c.dispose();
    expect(st.disposed).toBe(1);
    expect(c.state).toBe("idle");
    expect(await c.requestFrame(0)).toBeNull();
  });

  it("P-4 — repaintPresented reports the element's actual presented index; a held repaint claims nothing", async () => {
    const { SegmentFrameSource } = await import("./frameSource");
    const presented: number[] = [];
    const c = new PreviewCoordinator(
      { onPresented: (n) => presented.push(n) });
    await c.attach(recCtx(), DETAIL(), "p");
    c.setRenderedMode(true);
    const seg = {
      id: "seg1", timeline_id: "t", timeline_revision: 3,
      edl_sha256: "e".repeat(64), start_frame: 0, end_frame: 48,
      fps_num: 24, fps_den: 1, profile: "p720",
      fingerprint: "f".repeat(64), status: "ready",
      segment_sha256: "cd".repeat(32), byte_size: 1000,
      width: 640, height: 360, fps: "24/1", duration_s: 2,
      codec: "h264", frames: 48, job_id: null, error: null,
      contract: {},
      file_url: "/api/projects/p/timelines/t/preview-segments/seg1/file",
      created_at: "2026-01-01", updated_at: "2026-01-01",
    };
    await c.refreshSegments([seg]);
    expect(c.segmentFor(10)?.id).toBe("seg1");

    const src = (c as unknown as {
      segSources: { get(id: string): SegmentFrameSource };
    }).segSources.get("seg1");
    // the element presents tl frame 12 while frame 10 was requested —
    // the reported identity is the presented truth, not the request
    (src as unknown as { el: unknown }).el = {
      videoWidth: 640, videoHeight: 360, currentTime: 12 / 24 };
    expect(c.repaintPresented(10)).toBe(12);
    expect(presented).toEqual([12]);
    // decode gap: current() yields nothing → the held drawable paints
    // but no fresh presentation is claimed
    (src as unknown as { el: unknown }).el = null;
    expect(c.repaintPresented(11)).toBeNull();
    expect(presented).toEqual([12]);
    // and the held paint stays held until the element decodes again —
    // an updated element reports its own presented index
    (src as unknown as { el: unknown }).el = {
      videoWidth: 640, videoHeight: 360, currentTime: 11 / 24 };
    expect(c.repaintPresented(11)).toBe(11);
    expect(presented).toEqual([12, 11]);
  });
});
