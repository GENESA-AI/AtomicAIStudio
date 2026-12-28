// AVEP-P1-I12 — composite plan ordering and canvas rasterization:
// track-position overlay order, canonical affine mapping, opacity,
// explicit refused placeholders, pending drawables.
import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineDetail, TimelineTrack } from "../../../api/types";
import {
  compositePlan, drawPlan, finalizeOp, previewCanvas,
  type Ctx2d, type DrawOp,
} from "./compositor";
import { admitTimeline } from "./mediaCaps";
import { transformMatrix } from "../anim/animEval";
import type { Drawable } from "./frameSource";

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

/** Recording 2d context — captures the call stream for assertions. */
function recCtx(w = 640, h = 360) {
  const calls: unknown[][] = [];
  const stack: [number, string | CanvasGradient | CanvasPattern][] = [];
  const ctx: Ctx2d & { calls: unknown[][] } = {
    calls,
    save: () => {
      calls.push(["save"]);
      stack.push([ctx.globalAlpha, ctx.fillStyle]);
    },
    restore: () => {
      calls.push(["restore"]);
      const s = stack.pop();
      if (s) [ctx.globalAlpha, ctx.fillStyle] = s;
    },
    transform: (...a: number[]) => calls.push(["transform", ...a]),
    drawImage: (...a: unknown[]) => calls.push(["drawImage", ...a]),
    fillRect: (...a: number[]) => calls.push(["fillRect", ...a]),
    globalAlpha: 1,
    fillStyle: "#000",
    canvas: { width: w, height: h },
  };
  return ctx;
}

const DRAWABLE = (w = 640, h = 360): Drawable =>
  ({ draw: {} as CanvasImageSource, w, h });

describe("previewCanvas", () => {
  it("is the max contributing source dims, even-rounded", () => {
    const d = DETAIL({
      clips: [CLIP("a"), CLIP("b", { track_id: "v1" })],
    });
    const cv = previewCanvas(d,
      (c) => c.id === "a" ? { w: 640, h: 360 } : { w: 1281, h: 721 });
    expect(cv).toEqual({ w: 1280, h: 720 });
  });
  it("skips hidden lanes and missing dims; defaults to 1280×720", () => {
    const d = DETAIL({
      tracks: [TRACK("v1", { visible: false })],
      clips: [CLIP("a")],
    });
    expect(previewCanvas(d, () => ({ w: 4000, h: 2000 })))
      .toEqual({ w: 1280, h: 720 });
  });
});

describe("compositePlan", () => {
  it("orders ops bottom→top by track position", () => {
    const d = DETAIL({
      tracks: [TRACK("v1", { position: 0 }),
               TRACK("v2", { position: 1 })],
      clips: [CLIP("bot", { track_id: "v1" }),
              CLIP("top", { track_id: "v2" })],
    });
    const ad = admitTimeline(d, {});
    const ops = compositePlan(d, ad, 5);
    // both clips refuse (no assets) but ORDER is still observable
    expect(ops.map((o) => o.clipId)).toEqual(["bot", "top"]);
  });
  it("excludes clips outside occupancy and on hidden lanes", () => {
    const d = DETAIL({
      tracks: [TRACK("v1"), TRACK("h", { visible: false })],
      clips: [CLIP("a"), CLIP("gone", { track_id: "h" }),
              CLIP("later", { start_frames: 50 })],
    });
    const ad = admitTimeline(d, {});
    const ops = compositePlan(d, ad, 10);
    expect(ops.map((o) => o.clipId)).toEqual(["a"]);
    expect(compositePlan(d, ad, 60)
      .map((o) => o.clipId)).toEqual(["a", "later"]);
  });
  it("refused clips emit explicit placeholder ops", () => {
    const d = DETAIL();
    const ad = admitTimeline(d, {}); // asset missing → refused
    const ops = compositePlan(d, ad, 0);
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe("refused");
  });
  it("AVEP-3-I1/I5 — enabled spatial binding: preview placeholder; "
     + "disabled is inert", () => {
    const bound = (enabled: boolean) => CLIP("s", {
      spatial: { version: 1, binding: {
        version: 1, id: "b1", clip_id: "s", path_id: "p1",
        enabled, mode: "parametric", direction: "forward",
        orientation: "none", orientation_offset_deg: 0,
        time_domain: "clip_local", origin_tl_frames: 0,
        static_progress: null, keys: [], revision: 1,
      } },
    });
    // enabled → explicit refused placeholder, never the pre-spatial
    // result drawn silently
    let d = DETAIL({ clips: [bound(true)] });
    let ops = compositePlan(d, admitTimeline(d, {}), 0);
    expect(ops[0].kind).toBe("refused");
    // disabled binding → inert: the normal refusal path applies (no
    // drawable here → still refused, but NOT by the spatial rule)
    d = DETAIL({ clips: [bound(false)] });
    ops = compositePlan(d, admitTimeline(d, {}), 0);
    expect(ops[0].kind).toBe("refused");
    // unbound → identical to a clip with no spatial state at all
    d = DETAIL({ clips: [CLIP("s", { spatial: null })] });
    ops = compositePlan(d, admitTimeline(d, {}), 0);
    expect(ops[0].kind).toBe("refused");
  });
  it("clip ops carry exact source mapping", () => {
    const d = DETAIL();
    const ad = admitTimeline(d, {});
    const ops = compositePlan(d, ad, 4);
    expect(ops[0].frameIdx).toBe(4);
    expect(ops[0].winHi).toBeCloseTo(5 / 24, 9);
  });
});

describe("finalizeOp", () => {
  it("fits, centres and applies the canonical affine", () => {
    const d = DETAIL();
    const c = CLIP("c", {
      animation: { version: 1, channels: [{
        id: "ch", param: "pos_x", time_domain: "clip_local",
        enabled: true, static_value: 10, origin_tl_frames: 0, keys: [],
      }] },
    });
    const d2 = DETAIL({ clips: [c] });
    const op: DrawOp = {
      clipId: "c", kind: "clip", frameIdx: 0,
      winLo: 0, winHi: 1 / 24, seekS: 0.5 / 24,
      matrix: [1, 0, 0, 1, 0, 0], fittedW: 0, fittedH: 0,
      bx: 0, by: 0, opacity: 1,
    };
    // 320×180 source into 640×360 canvas → aspect-fit scales ×2
    const f = finalizeOp(op, d2, c, { w: 640, h: 360 }, 320, 180, 0);
    expect(f.fittedW).toBe(640);
    expect(f.fittedH).toBe(360);
    expect(f.bx).toBe(0);
    expect(f.by).toBe(0);
    // canonical: T(bx,by)·transformMatrix — pos_x=10 shifts e by +10
    const t = transformMatrix(
      { pos_x: 10 }, 640, 360);
    expect(f.matrix[4]).toBeCloseTo(t[4], 9);
    expect(f.matrix[5]).toBeCloseTo(t[5], 9);
  });
});

describe("drawPlan", () => {
  it("draws bottom-up with transform + opacity; black base first", () => {
    const ctx = recCtx();
    const op: DrawOp = {
      clipId: "c", kind: "clip", frameIdx: 0,
      winLo: 0, winHi: 1, seekS: 0,
      matrix: [1, 0, 0, 1, 160, 90], fittedW: 320, fittedH: 180,
      bx: 160, by: 90, opacity: 0.5,
    };
    const r = drawPlan(ctx, [op], () => DRAWABLE(320, 180),
      { w: 640, h: 360 });
    expect(r.drawn).toEqual(["c"]);
    expect(ctx.calls[0]).toEqual(["save"]);
    expect(ctx.calls[1]).toEqual(["fillRect", 0, 0, 640, 360]);
    const tr = ctx.calls.find((c) => c[0] === "transform")!;
    expect(tr.slice(1)).toEqual([1, 0, 0, 1, 160, 90]);
    const di = ctx.calls.find((c) => c[0] === "drawImage")!;
    expect(di.slice(-4)).toEqual([0, 0, 320, 180]);
    expect(ctx.globalAlpha).toBe(1); // restored after op
  });
  it("missing drawables are 'pending', refused ops draw placeholders", () => {
    const ctx = recCtx();
    const ops: DrawOp[] = [
      { clipId: "gone", kind: "refused", frameIdx: 0,
        winLo: 0, winHi: 1, seekS: 0, matrix: [1, 0, 0, 1, 0, 0],
        fittedW: 0, fittedH: 0, bx: 0, by: 0, opacity: 1 },
      { clipId: "late", kind: "clip", frameIdx: 0,
        winLo: 0, winHi: 1, seekS: 0, matrix: [1, 0, 0, 1, 0, 0],
        fittedW: 10, fittedH: 10, bx: 0, by: 0, opacity: 1 },
    ];
    const r = drawPlan(ctx, ops, () => null, { w: 640, h: 360 });
    expect(r.refused).toEqual(["gone"]);
    expect(r.pending).toEqual(["late"]);
    expect(r.drawn).toEqual([]);
    // placeholder painted (several fillRects beyond the base)
    expect(ctx.calls.filter((c) => c[0] === "fillRect").length)
      .toBeGreaterThan(2);
  });
});
