/** AVEP-3-I4 — bounded follow grammar + planner tests.
 *
 * Deterministic parsing only: recognized spans consumed, ambiguity
 * and unsupported wording become issues — never mutations.
 */
import { describe, expect, it } from "vitest";
import {
  FOLLOW_TRIGGER, parseFollowIntent, planFollow,
} from "./followAssist";

const CTX = {
  existingCameras: [{ id: "cam-a", name: "Hero" }],
  followedCameraIds: [] as string[],
  resolvedCameraId: "cam-a",
  clipId: "clip-1",
};

describe("follow grammar triggers", () => {
  it("fires on follow vocabulary only", () => {
    for (const s of [
      "follow this clip", "lock onto the clip", "lock on",
      "keep it in frame", "keep the subject in the frame",
      "pursue the target", "chase this clip",
    ]) {
      expect(FOLLOW_TRIGGER.test(s), s).toBe(true);
    }
  });
  it("does not fire on camera/spatial-only wording", () => {
    for (const s of [
      "make a close-up camera", "pan left over 2 seconds",
      "orbit around the path", "zoom to 2",
    ]) {
      expect(FOLLOW_TRIGGER.test(s), s).toBe(false);
    }
  });
});

describe("parseFollowIntent", () => {
  it("parses a bare follow request (locked is the doc default)", () => {
    const i = parseFollowIntent("follow this clip");
    expect(i.issues).toEqual([]);
    expect(i.overrides.mode).toBeUndefined();
  });

  it("'lock onto' carries the locked mode from the trigger", () => {
    const i = parseFollowIntent("lock onto this clip");
    expect(i.overrides.mode).toBe("locked");
    expect(i.issues).toEqual([]);
  });

  it("parses modes: smooth / dead zone / custom", () => {
    expect(parseFollowIntent("follow smoothly")
      .overrides.mode).toBe("smooth");
    expect(parseFollowIntent("follow with a dead zone")
      .overrides.mode).toBe("dead_zone");
    expect(parseFollowIntent("follow custom")
      .overrides.mode).toBe("custom");
  });

  it("parses lead/lag frame counts — mutually exclusive", () => {
    const l = parseFollowIntent("follow this clip lead 8f");
    expect(l.overrides.mode).toBe("lead");
    expect(l.overrides.leadFrames).toBe(8);
    const g = parseFollowIntent("follow this clip lag by 4 frames");
    expect(g.overrides.mode).toBe("lag");
    expect(g.overrides.lagFrames).toBe(4);
    expect(parseFollowIntent("follow lead 3f lag 3f")
      .issues.length).toBeGreaterThan(0);
  });

  it("parses tau and implies smooth when no mode is given", () => {
    const i = parseFollowIntent("follow this clip tau 0.4");
    expect(i.overrides.tauSeconds).toBe(0.4);
    expect(i.overrides.mode).toBe("smooth");
  });

  it("parses framing anchors", () => {
    const c = parseFollowIntent("follow this clip keep it centered");
    expect(c.overrides.anchorUv).toEqual([0.5, 0.5]);
    const t = parseFollowIntent(
      "follow this clip on the left third");
    expect(t.overrides.anchorUv).toEqual([1 / 3, 1 / 3]);
  });

  it("parses fallback / axes / zoom / enable / named camera", () => {
    const i = parseFollowIntent(
      "follow this clip on camera 'Hero' hold position x only " +
      "adaptive zoom and enable it");
    expect(i.overrides.cameraName).toBe("Hero");
    expect(i.overrides.fallback).toBe("hold");
    expect(i.overrides.axes).toBe("x");
    expect(i.overrides.adaptiveZoom).toBe(true);
    expect(i.overrides.enable).toBe(true);
    expect(i.issues).toEqual([]);
  });

  it("reports ambiguity — never silently picks", () => {
    expect(parseFollowIntent("follow locked and smooth")
      .issues.length).toBeGreaterThan(0);
    expect(parseFollowIntent("follow hold and refuse")
      .issues.length).toBeGreaterThan(0);
    expect(parseFollowIntent("follow x only and y only")
      .issues.length).toBeGreaterThan(0);
  });

  it("reports leftover unsupported words", () => {
    const i = parseFollowIntent("follow this clip telepathically");
    expect(i.issues.some((s) => s.includes("telepathically")))
      .toBe(true);
  });
});

describe("planFollow", () => {
  it("plans create → ops when the camera has no follow", () => {
    const i = parseFollowIntent("follow this clip");
    const p = planFollow(i, CTX);
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command)).toEqual(
      ["camerafollow.create", "camerafollow.ops"]);
    expect(p.targetCameraId).toBe("cam-a");
    expect(p.ops[0]).toMatchObject({ op: "fol.targets",
      targets: [{ clip_id: "clip-1" }] });
  });

  it("reconfigures in place when the camera already owns a follow", () => {
    const i = parseFollowIntent("follow this clip smoothly");
    const p = planFollow(i, { ...CTX, followedCameraIds: ["cam-a"] });
    expect(p.ok).toBe(true);
    expect(p.steps.map((s) => s.command))
      .toEqual(["camerafollow.ops"]);
    expect(p.ops.some((o) => o.op === "fol.mode")).toBe(true);
  });

  it("'and enable it' stages an explicit fol.enable op", () => {
    const i = parseFollowIntent("follow this clip and enable it");
    const p = planFollow(i, CTX);
    expect(p.ok).toBe(true);
    expect(p.ops).toContainEqual(
      { op: "fol.enable", enabled: true });
    expect(p.explain.join(" ").toLowerCase())
      .toContain("export renders");
  });

  it("lead/lag stage a fol.temporal op with both fields", () => {
    const i = parseFollowIntent("follow this clip lead 6f");
    const p = planFollow(i, CTX);
    expect(p.ops).toContainEqual({ op: "fol.temporal",
      lead_frames: 6, lag_frames: 0 });
  });

  it("targets a named camera; refuses an unknown name", () => {
    const ok = planFollow(
      parseFollowIntent("follow this clip on camera 'Hero'"), CTX);
    expect(ok.ok).toBe(true);
    expect(ok.targetCameraId).toBe("cam-a");
    const bad = planFollow(
      parseFollowIntent("follow this clip on camera 'Ghost'"), CTX);
    expect(bad.ok).toBe(false);
    expect(bad.issues[0]).toContain("Ghost");
  });

  it("refuses when no camera resolves and none is named", () => {
    const i = parseFollowIntent("follow this clip");
    const p = planFollow(i, { ...CTX, resolvedCameraId: null });
    expect(p.ok).toBe(false);
    expect(p.issues[0]).toContain("no camera");
  });
});
