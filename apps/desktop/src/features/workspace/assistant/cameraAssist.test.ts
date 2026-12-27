/** AVEP-3-I3 — bounded camera grammar + planner tests.
 *
 * Deterministic parsing only: recognized spans consumed, ambiguity
 * and unsupported wording become issues — never mutations.
 */
import { describe, expect, it } from "vitest";
import {
  CAMERA_TRIGGER, parseCameraIntent, planCamera,
} from "./cameraAssist";

const CTX = {
  compW: 1920, compH: 1080, clipLocal: 10, extentFrames: 48,
  existingCameras: [{ id: "cam-a", name: "Hero" }],
  hasShot: true, shotCameraId: null, fallbackCameraId: null,
  selectedCameraId: "cam-a",
};

describe("camera grammar triggers", () => {
  it("fires on camera vocabulary only", () => {
    for (const s of [
      "close-up on this shot", "make an establishing camera",
      "push in over two seconds", "roll the camera clockwise",
      "tilt down a bit", "assign the camera as fallback",
      "extreme close-up named 'Hero'",
    ]) {
      expect(CAMERA_TRIGGER.test(s), s).toBe(true);
    }
  });
  it("does not fire on spatial-only wording", () => {
    for (const s of [
      "make the text orbit", "sweep left along a path",
      "curved entrance from the left",
    ]) {
      expect(CAMERA_TRIGGER.test(s), s).toBe(false);
    }
  });
});

describe("parseCameraIntent", () => {
  it("parses framing + named target + assignment", () => {
    const i = parseCameraIntent(
      "close-up named 'Hero' assign to this shot", 24);
    expect(i.kind).toBe("framing");
    expect(i.overrides.presetId).toBe("closeup");
    expect(i.overrides.newCameraName).toBe("Hero");
    expect(i.overrides.assign).toBe("shot");
    expect(i.issues).toEqual([]);
  });

  it("parses motion with duration and easing", () => {
    const i = parseCameraIntent(
      "push in over two seconds ease-in-out", 24);
    expect(i.kind).toBe("motion");
    expect(i.overrides.motionId).toBe("push_in");
    expect(i.overrides.durationFrames).toBe(48);
    expect(i.overrides.interp).toBe("ease_in_out");
    expect(i.issues).toEqual([]);
  });

  it("parses explicit values", () => {
    const i = parseCameraIntent("camera zoom to 2.5", 24);
    expect(i.kind).toBe("values");
    expect(i.overrides.zoomTo).toBe(2.5);
    const r = parseCameraIntent("camera rotate to 12°", 24);
    expect(r.overrides.rotateTo).toBe(12);
    const m = parseCameraIntent("camera move to 100,-40", 24);
    expect(m.overrides.moveTo).toEqual([100, -40]);
  });

  it("reports ambiguity — never silently picks", () => {
    expect(parseCameraIntent(
      "close-up and wide at once", 24).issues.length)
      .toBeGreaterThan(0);
    expect(parseCameraIntent(
      "push in for 3s over 12f", 24).issues.length)
      .toBeGreaterThan(0);
    expect(parseCameraIntent(
      "camera linear bezier", 24).issues.length)
      .toBeGreaterThan(0);
  });

  it("reports leftover unsupported words", () => {
    const i = parseCameraIntent(
      "camera close-up sparkle-blur", 24);
    expect(i.issues.some((s) => s.includes("sparkle-blur")))
      .toBe(true);
  });

  it("empty camera requests get a guided refusal", () => {
    const i = parseCameraIntent("camera", 24);
    expect(i.issues.length).toBeGreaterThan(0);
    expect(i.kind).toBeNull();
  });
});

describe("planCamera", () => {
  it("plans create → ops → assign for a new framed camera", () => {
    const i = parseCameraIntent(
      "medium shot named 'Mid' assign as fallback", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(
      ["camera.create", "camera.ops", "timeline.camera.assign"]);
    expect(p.assign).toBe("fallback");
    expect(p.ops.some((o) => o.param === "zoom")).toBe(true);
  });

  it("targets an existing named camera without creating", () => {
    const i = parseCameraIntent("camera 'Hero' zoom to 2", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(true);
    expect(p.targetCameraId).toBe("cam-a");
    expect(p.steps.map((s) => s.command)).toEqual(["camera.ops"]);
    expect(p.newCameraName).toBeNull();
  });

  it("refuses an unknown named target", () => {
    const i = parseCameraIntent("camera 'Ghost' zoom to 2", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(false);
    expect(p.issues[0]).toContain("Ghost");
  });

  it("assign-only uses the resolved/selected camera", () => {
    const i = parseCameraIntent(
      "assign the camera as fallback", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(true);
    expect(p.targetCameraId).toBe("cam-a");
    expect(p.steps.map((s) => s.command))
      .toEqual(["timeline.camera.assign"]);
  });

  it("refuses shot assignment when the clip has no shot", () => {
    const i = parseCameraIntent(
      "wide assign to this shot", 24);
    const p = planCamera(i, { ...CTX, hasShot: false });
    expect(p.ok).toBe(false);
    expect(p.issues[0]).toContain("no shot");
  });

  it("discloses replace (a deterministic cut)", () => {
    const i = parseCameraIntent("wide assign to this shot", 24);
    const p = planCamera(i, { ...CTX, shotCameraId: "cam-old" });
    expect(p.ok).toBe(true);
    expect(p.steps.some(
      (s) => s.label.toLowerCase().includes("replace"))).toBe(true);
  });

  it("refuses a bare create with no parameters", () => {
    const i = parseCameraIntent("camera named 'Empty'", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(false);
  });

  it("clamps the motion span to the clip extent", () => {
    const i = parseCameraIntent("pan right for 10 seconds", 24);
    const p = planCamera(i, CTX);
    expect(p.ok).toBe(true);
    const frames = p.ops.map((o) => o.frame as number).sort();
    expect(Math.max(...frames) - Math.min(...frames))
      .toBeLessThanOrEqual(48);
  });
});
