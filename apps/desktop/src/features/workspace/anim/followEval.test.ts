/** AVEP-3-I4 — TypeScript mirror conformance for the canonical
 * camera-follow engine. Same shared vector file the Python suite runs
 * (backend/tests/data/follow_conformance_vectors.json) — expected
 * values are produced by INDEPENDENT reference methods
 * (tests/fixtures/gen_follow_vectors.py restates the contract as
 * hand-rolled math), never by either implementation under test.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  emptySpec, evalFollow, FollowError, validateSpec,
  type ResolvedTargetPt,
} from "./followEval";
import { parsePathGeometry } from "./spatialEval";

const VECTORS = JSON.parse(readFileSync(
  resolve(process.cwd(),
          "../../backend/tests/data/follow_conformance_vectors.json"),
  "utf-8"));
const TOL = VECTORS.declared_tolerances;

/** Scripted trajectory → resolved-target record (independent of both
 * implementations — identical in the Python harness). Defined for
 * every integer frame so window reconstruction before 0 stays
 * deterministic. */
function traj(tr: Record<string, any>, f: number): ResolvedTargetPt {
  let x = 0, y = 0;
  if (tr.kind === "linear") {
    x = tr.x0 + tr.vx * f; y = tr.y0 + tr.vy * f;
  } else if (tr.kind === "step") {
    const on = f >= tr.at;
    x = on ? tr.x1 : tr.x0; y = on ? tr.y1 : tr.y0;
  } else if (tr.kind === "gap") {
    if (tr.a0 <= f && f < tr.a1) {
      return { x: null, y: null, bounds: null, available: false,
               reason: "out_of_range" };
    }
    x = tr.x0 + (tr.vx ?? 0) * f; y = tr.y0 + (tr.vy ?? 0) * f;
  } else {
    x = tr.x; y = tr.y;
  }
  const bounds = tr.hw !== undefined && tr.hw !== null
    ? [x - tr.hw, y - tr.hh, x + tr.hw, y + tr.hh] as
      [number, number, number, number]
    : null;
  return { x, y, bounds, available: true, reason: null };
}

describe("AVEP-3-I4 shared conformance vectors (TS mirror)", () => {
  it("covers every vector case", () => {
    const maxErr: Record<string, number> = {};
    for (const c of VECTORS.cases as Array<Record<string, any>>) {
      const spec = JSON.parse(JSON.stringify(c.spec));
      const seg = spec.path?.seg;
      if (seg) delete spec.path.seg;
      spec.targets = c.targets.map((t: Record<string, any>) => ({
        kind: "clip", clip_id: t.clip_id, weight: t.weight,
        anchor: t.anchor }));
      const trajs = new Map(c.targets.map(
        (t: Record<string, any>) => [t.clip_id, t.traj]));
      const pathDoc = seg ? parsePathGeometry({
        version: 1, closed: false,
        nodes: [{ id: "a", x: seg[0][0], y: seg[0][1] },
                { id: "b", x: seg[1][0], y: seg[1][1] }],
        segments: [{ id: "s", kind: "linear" }] }) : null;
      const out = evalFollow(validateSpec(spec), c.frame, {
        resolveTarget: (cid, f) => traj(trajs.get(cid), f),
        evalAuthored: () => c.authored,
        compW: c.comp[0], compH: c.comp[1], fps: c.fps, pathDoc });
      const e = c.expected;
      expect(out.status, `${c.name}: ${out.status} != ${e.status}`)
        .toBe(e.status);
      if (e.status !== "resolved") continue;
      const lim = seg ? TOL.proj_abs : TOL.param_abs;
      for (const [p, v] of Object.entries(e.params)) {
        const d = Math.abs(out.params![p] - (v as number));
        expect(d, `${c.name}/${p}: |${out.params![p]} - ${v}| = ${d}`)
          .toBeLessThanOrEqual(lim);
        maxErr[c.name] = Math.max(maxErr[c.name] ?? 0, d);
      }
    }
    for (const [k, e] of Object.entries(maxErr)) {
      console.log(`maxerr[${k}] = ${e.toExponential(3)}`);
    }
    expect(Object.keys(maxErr).length).toBeGreaterThan(0);
  });
});

describe("AVEP-3-I4 follow contract (TS)", () => {
  const authored = () => ({ cx: 0, cy: 0, zoom: 1, rotation_deg: 0,
                            anchor_x: 0, anchor_y: 0 });
  const moving = (x0: number, vx: number) =>
    (_id: string, f: number): ResolvedTargetPt => (
      { available: true, reason: null, x: x0 + vx * f, y: 540,
        bounds: null });

  it("locked places the target on the framing anchor", () => {
    const s = validateSpec({ version: 1, mode: "locked",
      targets: [{ clip_id: "c", weight: 1 }] });
    const out = evalFollow(s, 30, {
      resolveTarget: moving(960, 10), evalAuthored: authored,
      compW: 1920, compH: 1080, fps: 30 });
    expect(out.status).toBe("resolved");
    expect(out.params!.cx).toBeCloseTo(300, 6);
    expect(out.params!.cy).toBeCloseTo(0, 6);
  });

  it("evaluation is order-independent (pure bounded reconstruction)",
     () => {
       const s = validateSpec({ version: 1, mode: "smooth",
         smoothing: { tau_seconds: 0.3 },
         targets: [{ clip_id: "c", weight: 1 }] });
       const ev = (f: number) => evalFollow(s, f, {
         resolveTarget: moving(100, 7), evalAuthored: authored,
         compW: 1920, compH: 1080, fps: 30 });
       const frames = Array.from({ length: 13 }, (_, i) => i * 10);
       const seq = frames.map((f) => ev(f));
       const shuffled = [...frames].reverse().map((f) => ev(f));
       shuffled.reverse().forEach((r, i) => {
         expect(r).toEqual(seq[i]);
       });
       expect(ev(60)).toEqual(ev(60));   // repeated
     });

  it("refuse surfaces; hold keeps the last-seen window position",
     () => {
       const gap = (_id: string, f: number): ResolvedTargetPt => (
         (40 <= f && f < 60)
           ? { available: false, reason: "out_of_range", x: null,
               y: null, bounds: null }
           : { available: true, reason: null, x: 960 + 10 * f,
               y: 540, bounds: null });
       const hold = validateSpec({ version: 1, mode: "locked",
         fallback: "hold", targets: [{ clip_id: "c", weight: 1 }] });
       const o = evalFollow(hold, 50, { resolveTarget: gap,
         evalAuthored: authored, compW: 1920, compH: 1080, fps: 30 });
       expect(o.status).toBe("resolved");
       expect(o.params!.cx).toBeCloseTo(390, 6);   // held at f=39 pos
       const ref = validateSpec({ version: 1, mode: "locked",
         fallback: "refuse", targets: [{ clip_id: "c", weight: 1 }] });
       const r = evalFollow(ref, 50, { resolveTarget: gap,
         evalAuthored: authored, compW: 1920, compH: 1080, fps: 30 });
       expect(r.status).toBe("refused");
     });

  it("rejects malformed + incoherent specs", () => {
    expect(() => validateSpec(null)).toThrow(FollowError);
    expect(() => validateSpec({ version: 2 })).toThrow(FollowError);
    expect(() => validateSpec({ version: 1, mode: "warp" }))
      .toThrow(FollowError);
    expect(() => validateSpec({ version: 1, mode: "locked",
      smoothing: { tau_seconds: 0.5 } })).toThrow(FollowError);
    expect(() => validateSpec({ version: 1, mode: "smooth" }))
      .toThrow(FollowError);
    expect(() => validateSpec({ version: 1,
      temporal: { lead_frames: 2, lag_frames: 3 } }))
      .toThrow(FollowError);
    expect(() => validateSpec({ version: 1,
      targets: [{ clip_id: "c" }, { clip_id: "c" }] }))
      .toThrow(FollowError);
    expect(() => validateSpec({ version: 1, offset: { x: 2e6 } }))
      .toThrow(FollowError);
    expect(() => validateSpec({ version: 1,
      dead_zone: { w: 1.5 } })).toThrow(FollowError);
  });

  it("empty spec is valid + inert-shaped", () => {
    const s = emptySpec();
    expect(s.mode).toBe("locked");
    expect(s.targets).toEqual([]);
    expect(s.fallback).toBe("hold");
  });
});
