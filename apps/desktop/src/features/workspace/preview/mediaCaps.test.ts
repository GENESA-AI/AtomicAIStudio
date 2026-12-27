// AVEP-P1-I12 — capability admission: fail-closed clip modes with
// actionable refusal reasons; the qualified output-rate set.
import { describe, expect, it } from "vitest";
import type { Asset, TimelineClip, TimelineDetail, TimelineTrack } from "../../../api/types";
import {
  admitClip, admitTimeline, MAX_SOURCE_BYTES,
} from "./mediaCaps";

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

const ASSET = (over: Partial<Asset> = {}): Asset => ({
  id: "a", project_id: "p", kind: "video",
  name: "clip.mp4", byte_size: 1_000_000,
  sha256: "ab".repeat(32),
  media_json: {
    probe: {
      ok: true, codec: "h264", width: 640, height: 360,
      fps: 24, frames: 72, vfr: false,
    },
  },
  created_at: "2026-01-01", ...over,
} as Asset);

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

describe("admitClip", () => {
  it("admits a qualified CFR h264 clip", () => {
    const a = admitClip(CLIP("c"), "video", true, ASSET());
    expect(a.mode).toBe("video");
    expect(a.reasons).toEqual([]);
  });
  it("admits qualified fractional-FPS sources (30000/1001 CFR)", () => {
    const a = admitClip(
      CLIP("c", { src_fps_num: 30000, src_fps_den: 1001 }),
      "video", true, ASSET({
        media_json: { probe: { ok: true, codec: "h264",
          width: 640, height: 360, fps: 29.97, frames: 72, vfr: false } },
      } as Partial<Asset>));
    expect(a.mode).toBe("video");
  });
  it("admits images without probe requirements", () => {
    const a = admitClip(CLIP("c"), "video", true,
      ASSET({ kind: "image" }));
    expect(a.mode).toBe("image");
  });
  it("audio-lane and hidden clips contribute audio-only", () => {
    expect(admitClip(CLIP("c"), "audio", true, ASSET()).mode)
      .toBe("audio-only");
    expect(admitClip(CLIP("c"), "video", false, ASSET()).mode)
      .toBe("audio-only");
  });
  it("refuses missing assets with an actionable reason", () => {
    const a = admitClip(CLIP("c"), "video", true, undefined);
    expect(a.mode).toBe("refused");
    expect(a.reasons[0]).toContain("missing");
  });
  it("refuses non-video non-image assets", () => {
    const a = admitClip(CLIP("c"), "video", true,
      ASSET({ kind: "audio" }));
    expect(a.mode).toBe("refused");
    expect(a.reasons[0]).toContain("no picture stream");
  });
  it("refuses unqualified codecs", () => {
    const a = admitClip(CLIP("c"), "video", true, ASSET({
      media_json: { probe: { ok: true, codec: "prores",
        width: 640, height: 360, fps: 24, frames: 72 } },
    } as Partial<Asset>));
    expect(a.mode).toBe("refused");
    expect(a.reasons[0]).toContain("prores");
  });
  it("refuses VFR sources — frame selection is not deterministic", () => {
    const a = admitClip(CLIP("c"), "video", true, ASSET({
      media_json: { probe: { ok: true, codec: "h264",
        width: 640, height: 360, fps: 24, frames: 72, vfr: true } },
    } as Partial<Asset>));
    expect(a.mode).toBe("refused");
    expect(a.reasons[0]).toContain("variable frame rate");
  });
  it("refuses missing or failed probes", () => {
    const a = admitClip(CLIP("c"), "video", true, ASSET({
      media_json: {},
    } as Partial<Asset>));
    expect(a.mode).toBe("refused");
    const b = admitClip(CLIP("c"), "video", true, ASSET({
      media_json: { probe: { ok: false } },
    } as Partial<Asset>));
    expect(b.mode).toBe("refused");
  });
  it("refuses oversized sources and empty source ranges", () => {
    const big = admitClip(CLIP("c"), "video", true,
      ASSET({ byte_size: MAX_SOURCE_BYTES + 1 }));
    expect(big.mode).toBe("refused");
    const empty = admitClip(CLIP("c", { in_frame: 5, out_frame: 5 }),
      "video", true, ASSET());
    expect(empty.mode).toBe("refused");
    expect(empty.reasons[0]).toContain("empty");
  });
  it("refuses out_frame beyond measured frames and zero dims", () => {
    const beyond = admitClip(CLIP("c", { out_frame: 999 }),
      "video", true, ASSET());
    expect(beyond.mode).toBe("refused");
    expect(beyond.reasons[0]).toContain("exceeds");
    const dims = admitClip(CLIP("c"), "video", true, ASSET({
      media_json: { probe: { ok: true, codec: "h264",
        width: 0, height: 360, fps: 24, frames: 72 } },
    } as Partial<Asset>));
    expect(dims.mode).toBe("refused");
    expect(dims.reasons[0]).toContain("dimensions");
  });
});

describe("admitTimeline", () => {
  it("qualified rates admit; refused clips surface individually", () => {
    const d = DETAIL({
      tracks: [TRACK("v1"), TRACK("a1", { kind: "audio" })],
      clips: [
        CLIP("c0"),
        CLIP("c1", { track_id: "a1" }),
        CLIP("c2", { source_asset_id: "missing" }),
      ],
    });
    const t = admitTimeline(d, { a: ASSET() });
    expect(t.rateOk).toBe(true);
    expect(t.hasVisual).toBe(true);
    expect(t.refused).toEqual(["c2"]);
    expect(t.byClip.c1.mode).toBe("audio-only");
    expect(t.byClip.c2.reasons[0]).toContain("missing");
  });
  it("unqualified output rates fail the whole timeline honestly", () => {
    const d = DETAIL({ fps_num: 25, fps_den: 1 });
    const t = admitTimeline(d, { a: ASSET() });
    expect(t.rateOk).toBe(false);
    expect(t.rateReason).toContain("25/1");
  });
  it("each qualified rate admits", () => {
    for (const [n, dn] of [[24, 1], [30, 1], [24000, 1001],
                          [30000, 1001]] as const) {
      const t = admitTimeline(DETAIL({ fps_num: n, fps_den: dn }),
        { a: ASSET() });
      expect(t.rateOk).toBe(true);
    }
  });
  it("audio-only timelines report hasVisual=false", () => {
    const d = DETAIL({
      tracks: [TRACK("a1", { kind: "audio" })],
      clips: [CLIP("c0", { track_id: "a1" })],
    });
    expect(admitTimeline(d, { a: ASSET() }).hasVisual).toBe(false);
  });
});
