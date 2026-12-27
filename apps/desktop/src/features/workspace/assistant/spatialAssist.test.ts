// AVEP-3-I2 — bounded spatial intent grammar: supported wording →
// typed ordered plan (create → bind → options), ambiguity/contradiction
// → explicit issues, unsupported words reported, no autonomous
// mutation and no free-form AI claims.
import { describe, expect, it } from "vitest";
import { parsePathGeometry } from "../anim/spatialEval";
import {
  parseSpatialIntent, planSpatial, SPATIAL_TRIGGER,
} from "./spatialAssist";

const FPS = 24;
const CTX = {
  compW: 1920, compH: 1080, extentFrames: 120, clipStartLocal: 12,
  fps: FPS, hasBinding: false,
};

const intent = (s: string) => parseSpatialIntent(s, FPS);

describe("SPATIAL_TRIGGER — routes only spatial wording", () => {
  it.each([
    "motion path", "create a path", "spatial move", "orbit",
    "arc to the right", "s-curve", "entrance", "sweep down",
    "move along a curve",
  ])("triggers: %s", (s) => {
    expect(SPATIAL_TRIGGER.test(s)).toBe(true);
  });

  it.each([
    "fade in over 2 seconds", "zoom 15%", "rotate 5 degrees",
    "use a cinematic preset",
  ])("does not trigger: %s", (s) => {
    expect(SPATIAL_TRIGGER.test(s)).toBe(false);
  });
});

describe("the directive's example intent parses completely", () => {
  const sp = intent(
    "Create a smooth curved entrance from the left, lasting three " +
    "seconds, with ease-in-out motion and orientation along the path.");

  it("shape + origin understood, zero issues", () => {
    expect(sp.shape).toBe("curved_entrance");
    expect(sp.overrides.origin).toBe("left");
    expect(sp.issues).toEqual([]);
  });

  it("plan produces the ordered governed steps", () => {
    const plan = planSpatial(sp, CTX);
    expect(plan.ok).toBe(true);
    expect(plan.steps.map((s) => s.command)).toEqual([
      "spatial.path.create",
      "timeline.spatial.bind",
      "timeline.spatial.update",
    ]);
    // geometry is a canonical spatialpath/v1 doc the parser accepts
    const d = parsePathGeometry(plan.geometry!);
    expect(d.segments[0].kind).toBe("cubic");
    // enters from the left → first node off the left edge
    expect(d.nodes[0].x).toBeLessThan(0);
  });

  it("duration/easing/mode/orientation land in the binding ops", () => {
    const plan = planSpatial(sp, CTX);
    const sets = plan.ops.filter((o) => o.op === "progress.set");
    expect(sets).toHaveLength(2);
    // "three seconds" ≈ 72f at 24fps, from clip-local 12 → 84
    expect(sets[0]).toMatchObject(
      { frame: 12, frame_domain: "clip_local", value: 0 });
    expect(sets[1]).toMatchObject(
      { frame: 84, frame_domain: "clip_local", value: 1 });
    expect(sets[1].interp).toBe("ease_in_out");
    expect(plan.ops).toContainEqual({ op: "spatial.orientation",
      orientation: "tangent" });
  });
});

describe("grammar coverage — direction/duration/easing/mode/orientation", () => {
  it("'to the right' is a travel heading", () => {
    const sp = intent("sweep to the right");
    expect(sp.overrides.direction).toBe("right");
    expect(sp.overrides.origin).toBeUndefined();
  });

  it("frame and second durations both parse; conflict refuses", () => {
    expect(intent("arc 48 frames").overrides.durationFrames).toBe(48);
    expect(intent("arc for 2.5s").overrides.durationFrames).toBe(60);
    expect(intent("arc 3s 30 frames").issues.join(" "))
      .toMatch(/two durations/);
  });

  it("easing words map to canonical interp names", () => {
    expect(intent("arc, linear").overrides.interp).toBe("linear");
    expect(intent("arc, hold").overrides.interp).toBe("hold");
    expect(intent("arc, ease in out").overrides.interp)
      .toBe("ease_in_out");
    expect(intent("arc, bezier").overrides.interp).toBe("bezier");
  });

  it("'constant speed' selects distance progress mode", () => {
    expect(intent("orbit at constant speed").overrides.mode)
      .toBe("distance");
    expect(intent("arc parametric").overrides.mode).toBe("parametric");
  });

  it("orientation offset and 'no orientation' parse", () => {
    const sp = intent("arc with orientation offset 90°");
    expect(sp.overrides.orientationOffsetDeg).toBe(90);
    expect(intent("arc, no orientation").overrides.orientation)
      .toBe("none");
  });

  it("'in reverse' sets the reverse flag → spatial.direction op", () => {
    const sp = intent("arc to the right, in reverse");
    expect(sp.overrides.reverse).toBe(true);
    const plan = planSpatial(sp, CTX);
    expect(plan.ops).toContainEqual(
      { op: "spatial.direction", direction: "reverse" });
  });
});

describe("refusal boundaries — honest, actionable issues", () => {
  it("reports unrecognized wording verbatim", () => {
    const sp = intent("arc shimmering mysteriously");
    expect(sp.issues.join(" ")).toMatch(/didn't understand/);
    expect(sp.issues.join(" ")).toMatch(/'shimmering'/);
  });

  it("refuses contradictory shapes", () => {
    const sp = intent("create an entrance and an orbit");
    expect(sp.issues.join(" ")).toMatch(/one shape at a time/i);
    expect(planSpatial(sp, CTX).ok).toBe(false);
  });

  it("asks for a shape when none is understood", () => {
    // every word is a known/stop word, so the only issue is 'no shape'
    const sp = intent("please make the clip move along");
    expect(sp.shape).toBeNull();
    expect(sp.issues.join(" ")).toMatch(/no spatial shape understood/);
  });

  it("never replaces an existing binding implicitly", () => {
    const sp = intent("entrance from the left");
    const plan = planSpatial(sp, { ...CTX, hasBinding: true });
    expect(plan.ok).toBe(false);
    expect(plan.issues.join(" ")).toMatch(/already has a spatial binding/);
  });

  it("clamps an over-extent duration to the clip", () => {
    const sp = intent("arc to the right, lasting 30 seconds");
    const plan = planSpatial(sp, CTX);
    expect(plan.ok).toBe(true);
    const end = plan.ops.filter((o) => o.op === "progress.set")[1];
    // 30s ≈ 720f but the clip has 120f — the second key sits at the
    // clip edge, honestly disclosed in the plan's ops.
    expect(end.frame).toBe(12 + 120);
  });
});

describe("plan ops — canonical staged form", () => {
  it("emits progress.set/move-shaped ops the governed store accepts", () => {
    const sp = intent("orbit, constant speed, along the path");
    const plan = planSpatial(sp, CTX);
    expect(plan.ok).toBe(true);
    const names = plan.ops.map((o) => o.op);
    expect(names).toEqual([
      "progress.set", "progress.set",
      "spatial.mode", "spatial.orientation"]);
    expect(plan.ops).toContainEqual(
      { op: "spatial.mode", mode: "distance" });
  });

  it("orbit defaults to distance mode, others to parametric", () => {
    const orbit = planSpatial(intent("orbit"), CTX);
    expect(orbit.ops).toContainEqual(
      { op: "spatial.mode", mode: "distance" });
    const arc = planSpatial(intent("arc"), CTX);
    expect(arc.ops).toContainEqual(
      { op: "spatial.mode", mode: "parametric" });
  });
});
