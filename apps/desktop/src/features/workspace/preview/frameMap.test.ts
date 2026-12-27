// AVEP-P1-I12 — frame/expression mapping: occupancy, source mapping,
// per-domain transform evaluation, fit and affine composition. Pure
// math — deterministic against the qualified render contract.
import { describe, expect, it } from "vitest";
import type {
  AnimChannelRow, TimelineClip, TimelineDetail, TimelineTrack,
} from "../../../api/types";
import {
  clipMatrix, clipPresentsAt, clipTransformAt, fitDims, occEnd,
  programEnd, sourceMapping,
} from "./frameMap";
import { PARAMS, transformMatrix } from "../anim/animEval";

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

const CHAN = (param: string, over: Partial<AnimChannelRow> = {}): AnimChannelRow => ({
  id: `ch-${param}`, param, time_domain: "clip_local",
  enabled: true, static_value: null, origin_tl_frames: 0,
  keys: [], ...over,
});

describe("occEnd", () => {
  it("equals start + extent when rates match", () => {
    expect(occEnd(CLIP("c"), 24, 1)).toBe(72);
  });
  it("ceils the converted extent (30fps clip in 24fps timeline)", () => {
    const c = CLIP("c", { src_fps_num: 30, out_frame: 30, in_frame: 0 });
    // extent = 30 frames × 24/30 = 24 output frames exactly
    expect(occEnd(c, 24, 1)).toBe(24);
  });
  it("ceils partial output frames (30000/1001 source, 24fps timeline)", () => {
    const c = CLIP("c", {
      src_fps_num: 30000, src_fps_den: 1001,
      in_frame: 0, out_frame: 10,
    });
    // 10 src frames × 24·1001/30000 = 8.008 → ceil 9
    expect(occEnd(c, 24, 1)).toBe(9);
  });
  it("adds to start_frames", () => {
    const c = CLIP("c", { start_frames: 48 });
    expect(occEnd(c, 24, 1)).toBe(120);
  });
});

describe("programEnd", () => {
  it("is the max occupancy end over visible lanes", () => {
    const d = DETAIL({
      clips: [CLIP("a"), CLIP("b", { start_frames: 100 })],
    });
    expect(programEnd(d)).toBe(172);
  });
  it("ignores hidden lanes", () => {
    const d = DETAIL({
      tracks: [TRACK("v1"), TRACK("v2", { visible: false })],
      clips: [CLIP("a"), CLIP("b",
        { track_id: "v2", start_frames: 500 })],
    });
    expect(programEnd(d)).toBe(72);
  });
  it("is 0 on an empty timeline", () => {
    expect(programEnd(DETAIL({ clips: [] }))).toBe(0);
  });
});

describe("clipPresentsAt", () => {
  const d = DETAIL();
  const c = CLIP("c", { start_frames: 10 });
  it("presents inside [start, occ_end)", () => {
    expect(clipPresentsAt(c, d.tracks[0], d, 10)).toBe(true);
    expect(clipPresentsAt(c, d.tracks[0], d, 81)).toBe(true);
    expect(clipPresentsAt(c, d.tracks[0], d, 82)).toBe(false);
    expect(clipPresentsAt(c, d.tracks[0], d, 9)).toBe(false);
  });
  it("never presents on hidden or audio lanes", () => {
    const hid = TRACK("h", { visible: false });
    const aud = TRACK("a", { kind: "audio" });
    expect(clipPresentsAt(c, hid, d, 12)).toBe(false);
    expect(clipPresentsAt(c, aud, d, 12)).toBe(false);
    expect(clipPresentsAt(c, undefined, d, 12)).toBe(false);
  });
});

describe("sourceMapping", () => {
  it("same-rate identity: output frame n → source frame in+n", () => {
    const d = DETAIL();
    const m = sourceMapping(CLIP("c", { in_frame: 12 }), d, 5)!;
    expect(m.frameIdx).toBe(17);
    expect(m.srcPos.num / m.srcPos.den).toBe(17);
    expect(m.seekS).toBeCloseTo(17.5 / 24, 9);
    expect(m.winLo).toBeCloseTo(17 / 24, 9);
    expect(m.winHi).toBeCloseTo(18 / 24, 9);
  });
  it("floors the rational source position (24fps tl ← 30fps src)", () => {
    const d = DETAIL();
    const c = CLIP("c", { src_fps_num: 30, in_frame: 0, out_frame: 60 });
    // cf=1 → src pos 1.25 → frame 1; cf=4 → 5.0 → frame 5
    expect(sourceMapping(c, d, 1)!.frameIdx).toBe(1);
    expect(sourceMapping(c, d, 4)!.frameIdx).toBe(5);
    // exact rational position, not the float
    const m = sourceMapping(c, d, 1)!;
    expect(m.srcPos).toEqual({ num: 5, den: 4 });
  });
  it("fractional source rate (30000/1001 → 24fps tl)", () => {
    const d = DETAIL();
    const c = CLIP("c", {
      src_fps_num: 30000, src_fps_den: 1001, out_frame: 240,
    });
    // cf=10 → 10·(30000/1001)/24 = 10·1250/1001 = 12.487… → frame 12
    expect(sourceMapping(c, d, 10)!.frameIdx).toBe(12);
  });
  it("returns null outside occupancy", () => {
    const d = DETAIL();
    const c = CLIP("c", { start_frames: 10 });
    expect(sourceMapping(c, d, 9)).toBeNull();
    expect(sourceMapping(c, d, 82)).toBeNull();
    // hidden-track clips still map (visibility is the compositor's)
    const hid = DETAIL({ tracks: [TRACK("v1", { visible: false })] });
    expect(sourceMapping(c, hid, 15)).not.toBeNull();
  });
});

describe("clipTransformAt", () => {
  const ctx = { inFrame: 0, rateNum: 1, rateDen: 1 };
  const anim = (channels: AnimChannelRow[]) =>
    ({ version: 1, channels }) as TimelineClip["animation"];

  it("returns neutral defaults without animation", () => {
    const p = clipTransformAt(anim([]), 7, ctx);
    expect(p).toEqual({
      pos_x: 0, pos_y: 0, scale_x: 1, scale_y: 1,
      rotation_deg: 0, anchor_x: 0.5, anchor_y: 0.5, opacity: 1,
    });
  });
  it("disabled/empty channels contribute static_value — keys ignored", () => {
    // anim_render._static: a channel that is not (enabled && keys &&
    // operational domain) yields static_value ?? default — even if it
    // still carries keys.
    const p = clipTransformAt(anim([CHAN("pos_x", {
      enabled: false, static_value: 42,
      keys: [{ id: "k1", frame: 0, value: -9, interp: "linear" }],
    })]), 0, ctx);
    expect(p.pos_x).toBe(42);
  });
  it("static_value fallback is the param default when null", () => {
    const p = clipTransformAt(anim([CHAN("scale_x", {
      enabled: false, static_value: null })]), 0, ctx);
    expect(p.scale_x).toBe(PARAMS.scale_x.default);
  });
  it("clip_local channels evaluate at stored frame − origin", () => {
    const p = clipTransformAt(anim([CHAN("pos_x", {
      origin_tl_frames: 10,
      keys: [
        { id: "k1", frame: 0, value: 0, interp: "linear" },
        { id: "k2", frame: 20, value: 100, interp: "linear" },
      ],
    })]), 15, ctx);
    // stored frame = 15 − 10 = 5 → t=0.25 → 25
    expect(p.pos_x).toBe(25);
  });
  it("hold interpolation", () => {
    const p = clipTransformAt(anim([CHAN("pos_y", {
      keys: [
        { id: "k1", frame: 0, value: 7, interp: "hold" },
        { id: "k2", frame: 10, value: 70, interp: "hold" },
      ],
    })]), 9, ctx);
    expect(p.pos_y).toBe(7);
  });
  it("ease_in_out interpolation", () => {
    const p = clipTransformAt(anim([CHAN("pos_y", {
      keys: [
        { id: "k1", frame: 0, value: 0, interp: "ease_in_out" },
        { id: "k2", frame: 10, value: 10, interp: "ease_in_out" },
      ],
    })]), 5, ctx);
    expect(p.pos_y).toBeCloseTo(5, 6);
  });
  it("source_content channels evaluate at the exact rational position", () => {
    // rate 30/24: cf=4 → src pos 5.0 exactly
    const p = clipTransformAt(anim([CHAN("pos_x", {
      time_domain: "source_content",
      keys: [
        { id: "k1", frame: 0, value: 0, interp: "linear" },
        { id: "k2", frame: 10, value: 100, interp: "linear" },
      ],
    })]), 4, { inFrame: 0, rateNum: 30, rateDen: 24 });
    expect(p.pos_x).toBe(50);
  });
  it("source_content position includes in_frame offset", () => {
    const p = clipTransformAt(anim([CHAN("pos_x", {
      time_domain: "source_content",
      keys: [
        { id: "k1", frame: 12, value: 0, interp: "linear" },
        { id: "k2", frame: 24, value: 120, interp: "linear" },
      ],
    })]), 0, { inFrame: 12, rateNum: 1, rateDen: 1 });
    expect(p.pos_x).toBe(0);
  });
  it("reserved-domain channels are static-only", () => {
    const p = clipTransformAt(anim([CHAN("pos_x", {
      time_domain: "composition", static_value: 33,
      keys: [{ id: "k1", frame: 0, value: 9, interp: "linear" }],
    })]), 0, ctx);
    expect(p.pos_x).toBe(33);
  });
});

describe("fitDims", () => {
  it("fits by the tighter axis, rounding the other half-away", () => {
    expect(fitDims(1920, 1080, 640, 360)).toEqual([640, 360]);
    // 360·1080/1920 = 202.5 → round-half-away 203
    expect(fitDims(1080, 1920, 640, 360)).toEqual([203, 360]);
    expect(fitDims(100, 100, 640, 360)).toEqual([360, 360]);
  });
  it("refuses degenerate sources", () => {
    expect(fitDims(0, 100, 640, 360)).toEqual([0, 0]);
    expect(fitDims(100, -5, 640, 360)).toEqual([0, 0]);
  });
});

describe("clipMatrix", () => {
  it("equals translate(bx,by) ∘ transformMatrix — canonical order", () => {
    const params = {
      pos_x: 10, pos_y: -4, scale_x: 2, scale_y: 0.5,
      rotation_deg: 30, anchor_x: 0.25, anchor_y: 0.75,
      opacity: 1,
    };
    const m = clipMatrix(params, 100, 50, 7, 11);
    const t = transformMatrix(params, 100, 50);
    expect(m[0]).toBeCloseTo(t[0], 12);
    expect(m[1]).toBeCloseTo(t[1], 12);
    expect(m[2]).toBeCloseTo(t[2], 12);
    expect(m[3]).toBeCloseTo(t[3], 12);
    expect(m[4]).toBeCloseTo(t[4] + 7, 12);
    expect(m[5]).toBeCloseTo(t[5] + 11, 12);
  });
  it("neutral transform centres the fitted rect at (bx,by)", () => {
    const m = clipMatrix({
      pos_x: 0, pos_y: 0, scale_x: 1, scale_y: 1,
      rotation_deg: 0, anchor_x: 0.5, anchor_y: 0.5, opacity: 1,
    }, 100, 50, 270, 235);
    expect(m).toEqual([1, 0, 0, 1, 270, 235]);
  });
});
