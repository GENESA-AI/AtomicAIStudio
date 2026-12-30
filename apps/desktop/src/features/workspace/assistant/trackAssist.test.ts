/** AVEP-4-I1 — bounded tracking grammar + planner tests.
 *
 * Deterministic parsing only: recognized spans consumed, ambiguity
 * and unsupported wording become issues — never mutations. Plans
 * produce ORDERED governed steps (create → ops → run); a run step
 * queues a job whose proposal is applied explicitly, never
 * auto-committed.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRACK_METHOD, TRACK_LANE_GUARD, TRACK_TRIGGER,
  parseTrackIntent, planTrack,
} from "./trackAssist";

const SRC = { sourceFrames: 120, sourceW: 640, sourceH: 360 };
const CTX = {
  existingTracks: [] as { id: string; name: string; enabled: boolean;
                         revision: number }[],
  clipLocal: 40,
  evalPoint: null as [number, number] | null,
  evalRect: null as [number, number, number, number] | null,
  defaultMethod: DEFAULT_TRACK_METHOD,
  ...SRC,
};
const EXISTING = [{ id: "trk-1", name: "hero", enabled: false,
                    revision: 3 }];

describe("track grammar triggers", () => {
  it("fires on tracking vocabulary only", () => {
    for (const s of [
      "track this", "track the character", "tracked object",
      "tracking this region", "retrack it", "untrack the target",
    ]) {
      expect(TRACK_TRIGGER.test(s), s).toBe(true);
    }
  });
  it("does not fire on camera/spatial/preset-only wording", () => {
    for (const s of [
      "make a close-up camera", "pan left over 2 seconds",
      "apply the drift preset", "follow this clip",
    ]) {
      expect(TRACK_TRIGGER.test(s), s).toBe(false);
    }
  });
  it("the lane guard excludes timeline-lane wording", () => {
    for (const s of [
      "add a new track", "audio track height", "video track",
      "add an empty lane", "the tracks panel",
    ]) {
      expect(TRACK_LANE_GUARD.test(s), s).toBe(true);
    }
    for (const s of ["track this", "track the subject"]) {
      expect(TRACK_LANE_GUARD.test(s), s).toBe(false);
    }
  });
});

describe("parseTrackIntent", () => {
  it("parses a bare track request (point is the doc default)", () => {
    const i = parseTrackIntent("track this");
    expect(i.issues).toEqual([]);
    expect(i.overrides.kind).toBeUndefined();
  });

  it("parses kind: region/box ⇒ rect, point ⇒ point; both = issue", () => {
    expect(parseTrackIntent("track this region")
      .overrides.kind).toBe("rect");
    expect(parseTrackIntent("track the bounding box")
      .overrides.kind).toBe("rect");
    expect(parseTrackIntent("track a single point")
      .overrides.kind).toBe("point");
    expect(parseTrackIntent("track the region and the point")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses direction — conflicting directions issue", () => {
    expect(parseTrackIntent("track forwards")
      .overrides.direction).toBe("forward");
    expect(parseTrackIntent("track backwards")
      .overrides.direction).toBe("backward");
    expect(parseTrackIntent("track in both directions")
      .overrides.direction).toBe("both");
    expect(parseTrackIntent("track forward and backward")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses intervals: range / first / next / last / whole", () => {
    const r = parseTrackIntent("track frames 10 to 60");
    expect(r.overrides.fromFrame).toBe(10);
    expect(r.overrides.toFrame).toBe(60);
    const f = parseTrackIntent("track the first 24 frames");
    expect(f.overrides.fromFrame).toBe(0);
    expect(f.overrides.toFrame).toBe(24);
    expect(parseTrackIntent("track the next 12 frames")
      .overrides.toFrame).toBe(-12);
    expect(parseTrackIntent("track the last 8 frames")
      .overrides.fromFrame).toBe(-8);
    expect(parseTrackIntent(
      "track the first 10 frames and the last 10 frames")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses the anchor frame", () => {
    expect(parseTrackIntent("track this anchor at frame 12")
      .overrides.anchorFrame).toBe(12);
    expect(parseTrackIntent("track this at frame 7")
      .overrides.anchorFrame).toBe(7);
  });

  it("parses method overrides with bounds", () => {
    const i = parseTrackIntent(
      "track this template 24 search radius 40 " +
      "min confidence 0.7 occlusion threshold 30% " +
      "reacquire after 5 frames hold interpolation");
    expect(i.overrides.templatePx).toBe(24);
    expect(i.overrides.searchRadiusPx).toBe(40);
    expect(i.overrides.minConfidence).toBe(0.7);
    expect(i.overrides.occludeConfidence).toBe(0.3);
    expect(i.overrides.reacquireFrames).toBe(5);
    expect(i.overrides.interp).toBe("hold");
    expect(parseTrackIntent("track this template 2")
      .issues.length).toBeGreaterThan(0);
    expect(parseTrackIntent("track this search radius 999")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses sensitivity scales and bridging policy", () => {
    expect(parseTrackIntent("track with higher sensitivity")
      .overrides.confidenceScale).toBe("more");
    expect(parseTrackIntent("track stricter")
      .overrides.confidenceScale).toBe("less");
    expect(parseTrackIntent("track bridge lost spans")
      .overrides.bridgeLost).toBe(true);
    expect(parseTrackIntent("track keep lost spans")
      .overrides.bridgeLost).toBe(false);
    expect(parseTrackIntent(
      "track bridge lost and never bridge")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses correction / mark / clear", () => {
    expect(parseTrackIntent("correct the track at frame 9")
      .overrides.correctFrame).toBe(9);
    expect(parseTrackIntent("pin the track at frame")
      .overrides.correctFrame).toBe(-1);
    const m = parseTrackIntent("mark lost at frame 14");
    expect(m.overrides.markKind).toBe("lost");
    expect(m.overrides.markFrame).toBe(14);
    const occ = parseTrackIntent("mark occluded");
    expect(occ.overrides.markKind).toBe("unavailable");
    expect(occ.overrides.markFrame).toBe(-1);
    expect(parseTrackIntent("track clear the observations")
      .overrides.clearObs).toBe(true);
  });

  it("parses enable/disable — both issue", () => {
    expect(parseTrackIntent("track this and enable it")
      .overrides.enable).toBe(true);
    expect(parseTrackIntent("track disable it")
      .overrides.disable).toBe(true);
    expect(parseTrackIntent("track enable and disable")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses 'a new track' force-new and a quoted name", () => {
    const i = parseTrackIntent("track a new track named 'left eye'");
    expect(i.overrides.forceNew).toBe(true);
    expect(i.overrides.name).toBe("left eye");
  });

  it("retrack/untrack carry their own intent", () => {
    expect(parseTrackIntent("retrack it")
      .overrides.retrack).toBe(true);
    expect(parseTrackIntent("untrack the target")
      .overrides.delete).toBe(true);
  });

  it("reports leftover unsupported words", () => {
    const i = parseTrackIntent("track this clairvoyantly");
    expect(i.issues.some((s) => s.includes("clairvoyantly")))
      .toBe(true);
  });
});

describe("planTrack", () => {
  it("plans create → run on a bare request (disabled convention)", () => {
    const p = planTrack(parseTrackIntent("track this"), CTX);
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(
      ["track.create", "track.run"]);
    expect(p.create?.kind).toBe("point");
    expect(p.create?.anchor.frame).toBe(40);
    expect(p.run?.command).toBe("track.run");
    expect(p.targetTrackId).toBeNull();
    expect(p.explain.join(" ")).toContain("disabled");
  });

  it("reuses the existing clip-bound track — no create step", () => {
    const p = planTrack(
      parseTrackIntent("track this forward and enable it"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(
      ["track.ops", "track.run"]);
    expect(p.targetTrackId).toBe("trk-1");
    expect(p.ops).toContainEqual({ op: "trk.enable" });
  });

  it("'a new track' forces a create even when a track exists", () => {
    const p = planTrack(
      parseTrackIntent("track a new track region"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(
      ["track.create", "track.run"]);
    expect(p.create?.kind).toBe("rect");
  });

  it("action-only prompts on an existing track skip the run step", () => {
    const p = planTrack(
      parseTrackIntent("track enable it"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(["track.ops"]);
    expect(p.run).toBeNull();
  });

  it("retrack targets the existing row over the resolved interval", () => {
    const p = planTrack(
      parseTrackIntent("retrack frames 10 to 30"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(true);
    expect(p.run?.command).toBe("track.retrack");
    expect(p.run?.fromFrame).toBe(10);
    expect(p.run?.toFrame).toBe(30);
    const noExisting = planTrack(parseTrackIntent("retrack it"), CTX);
    expect(noExisting.ok).toBe(false);
    expect(noExisting.issues.join(" ")).toContain("no existing track");
  });

  it("'retrack' + 'a new track' is contradictory — refused", () => {
    const p = planTrack(
      parseTrackIntent("retrack a new track"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(false);
    expect(p.issues.join(" ")).toContain("existing");
  });

  it("corrections need a resolved position — never invented", () => {
    const p = planTrack(
      parseTrackIntent("correct the track at frame 9"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ok).toBe(false);
    expect(p.issues.join(" ")).toContain("no evaluated position");
    const ok = planTrack(
      parseTrackIntent("correct the track at frame 9"),
      { ...CTX, existingTracks: EXISTING, evalPoint: [100, 80] });
    expect(ok.ok).toBe(true);
    expect(ok.ops).toContainEqual({ op: "trk.correct", frame: 9,
      geometry: { point: [100, 80] } });
  });

  it("marks/clear stage canonical ops on the resolved frame", () => {
    const p = planTrack(
      parseTrackIntent("track mark lost at frame 14"),
      { ...CTX, existingTracks: EXISTING });
    expect(p.ops).toContainEqual({ op: "trk.mark", frame: 14,
      kind: "lost" });
    const c = planTrack(
      parseTrackIntent("track clear the observations"),
      { ...CTX, existingTracks: EXISTING });
    expect(c.ops).toContainEqual({ op: "trk.reset" });
  });

  it("method overrides land on create.method / a trk.method op", () => {
    const p = planTrack(
      parseTrackIntent("track this template 24"), CTX);
    /* a create plan carries the merged method in create.method — a
     * separate trk.method op would double-commit the same doc. */
    expect((p.create?.method as Record<string, unknown>)
      ?.template_px).toBe(24);
    expect(p.ops.some((o) => o.op === "trk.method")).toBe(false);
    const e = planTrack(
      parseTrackIntent("track template 24"),
      { ...CTX, existingTracks: EXISTING });
    const m = e.ops.find((o) => o.op === "trk.method");
    expect(m).toBeTruthy();
    const method = (m as { method: Record<string, unknown> }).method;
    expect(method.template_px).toBe(24);
    expect(method.name).toBe("ncc-template");
  });

  it("an enabled prompt stages trk.enable — never auto-enabled", () => {
    const p = planTrack(
      parseTrackIntent("track this and enable it"), CTX);
    expect(p.ops).toContainEqual({ op: "trk.enable" });
    /* create payload must NOT carry enabled — enable is an explicit
     * governed op after create, per the disabled convention. */
    expect(p.create && "enabled" in p.create).toBe(false);
  });

  it("a run explain discloses the proposal-only contract", () => {
    const p = planTrack(parseTrackIntent("track this"), CTX);
    expect(p.explain.join(" ").toLowerCase())
      .toContain("apply results");
    expect(p.explain.join(" ")).toContain("atomic-track-proposal/v1");
  });
});
