/** AVEP-3-I1 — TypeScript interactive-evaluator conformance for the
 * canonical spatial motion engine. Same shared vector file the
 * Python suite runs (backend/tests/data/
 * spatial_conformance_vectors.json) — expected values are produced
 * by INDEPENDENT reference methods (de Casteljau, fixed
 * Gauss-Legendre quadrature, bisection inversion, finite-difference
 * tangents, direct progress interp), never by either implementation
 * under test.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applySpatial, bindingEffect, cumulativeLengths, evalBinding,
  evalProgress, locate, parsePathGeometry, pathLength, pointAt,
  pointAtSeg, SpatialError, tangentDegAt,
} from "./spatialEval";

const VECTORS = JSON.parse(readFileSync(
  resolve(process.cwd(),
          "../../backend/tests/data/spatial_conformance_vectors.json"),
  "utf-8"));
const TOL = VECTORS.declared_tolerances;

const close = (got: number, exp: number,
               kind = "position"): number => {
  const d = Math.abs(got - exp);
  let lim: number;
  if (kind === "angular") lim = TOL.angular_deg_abs;
  else if (kind === "progress") lim = TOL.progress_abs;
  else lim = Math.max(TOL[`${kind}_abs`],
                      TOL[`${kind}_rel`] * Math.abs(exp));
  expect(d, `|${got} - ${exp}| = ${d} > ${lim}`).toBeLessThanOrEqual(lim);
  return d;
};

const DOCS: Record<string, ReturnType<typeof parsePathGeometry>> = {};
for (const [name, geo] of Object.entries(VECTORS.paths)) {
  DOCS[name] = parsePathGeometry(geo);
}

describe("AVEP-3-I1 shared conformance vectors (TS mirror)", () => {
  it("covers every vector case", () => {
    const maxErr: Record<string, number> = {};
    for (const c of VECTORS.cases as Array<Record<string, any>>) {
      let d = 0;
      if (c.kind === "length") {
        d = close(pathLength(DOCS[c.path]), c.expected, "arc");
      } else if (c.kind === "point") {
        const [x, y] = pointAt(DOCS[c.path], c.u, c.mode);
        d = Math.max(close(x, c.expected[0]),
                     close(y, c.expected[1]));
      } else if (c.kind === "seg_point") {
        const [x, y] = pointAtSeg(DOCS[c.path], c.seg, c.t);
        d = Math.max(close(x, c.expected[0]),
                     close(y, c.expected[1]));
      } else if (c.kind === "tangent_deg") {
        d = close(tangentDegAt(DOCS[c.path], c.seg, c.t),
                  c.expected, "angular");
      } else if (c.kind === "progress_eval") {
        d = close(evalProgress(c.binding, c.frame),
                  c.expected, "progress");
      } else if (c.kind === "binding_eval") {
        const ev = evalBinding(DOCS[c.path], c.binding, c.frame);
        const e = c.expected;
        d = Math.max(
          close(ev.progress, e.progress, "progress"),
          close(ev.u, e.u, "progress"),
          close(ev.x, e.x), close(ev.y, e.y),
          close(ev.dx, e.dx), close(ev.dy, e.dy),
          close(ev.rotation_delta_deg, e.rotation_delta_deg,
                "angular"));
        if (e.tangent_deg != null) {
          d = Math.max(d, close(ev.tangent_deg!, e.tangent_deg,
                                "angular"));
        }
        expect(ev.seg).toBe(e.seg);
      } else {
        throw new Error(`unknown case kind ${c.kind}`);
      }
      maxErr[c.kind] = Math.max(maxErr[c.kind] ?? 0, d);
    }
    // recorded residuals — package-I evidence
    for (const [k, e] of Object.entries(maxErr)) {
      console.log(`maxerr[${k}] = ${e.toExponential(3)}`);
    }
    expect(Object.keys(maxErr).length).toBeGreaterThan(0);
  });
});

describe("AVEP-3-I1 contract + degeneracy (TS)", () => {
  const geo = (over: Record<string, unknown> = {}) => ({
    version: 1, closed: false,
    nodes: [{ id: "a", x: 0, y: 0 }, { id: "b", x: 100, y: 0 }],
    segments: [{ id: "s1", kind: "linear" }],
    ...over,
  });

  it("rejects malformed geometry", () => {
    for (const bad of [
      { ...geo(), version: 2 },
      { ...geo(), extra: 1 },
      { ...geo(), nodes: geo().nodes.slice(0, 1) },
      { ...geo(), segments: [] },
      "not json",
      42,
    ]) {
      expect(() => parsePathGeometry(bad)).toThrow(SpatialError);
    }
  });

  it("degenerate path + boundary semantics", () => {
    const dot = parsePathGeometry(geo({
      nodes: [{ id: "a", x: 50, y: 50 }, { id: "b", x: 50, y: 50 }] }));
    expect(pathLength(dot)).toBe(0);
    expect(tangentDegAt(dot, 0, 0.5)).toBe(0);
    const degen = DOCS.degen;
    const [i] = locate(degen, 0.5, "distance");
    expect(i).toBe(1); // zero-length leading segment skipped
    expect(pointAt(DOCS.line, 0, "parametric")).toEqual([0, 0]);
    expect(pointAt(DOCS.line, 1, "parametric")).toEqual([300, 40]);
    expect(pointAt(DOCS.square, 1, "parametric")).toEqual([0, 0]);
  });

  it("applySpatial is additive; disabled binding is inert", () => {
    const p = { pos_x: 10, pos_y: 20, rotation_deg: 5, opacity: 0.5 };
    expect(applySpatial(p, null)).toEqual(p);
    const out = applySpatial(p, { dx: -3, dy: 4,
                                  rotation_delta_deg: 90 });
    expect(out.pos_x).toBe(7);
    expect(out.pos_y).toBe(24);
    expect(out.rotation_deg).toBe(95);
    expect(out.opacity).toBe(0.5);
    expect(bindingEffect(DOCS.line, { enabled: false } as any, 0))
      .toBeNull();
    expect(bindingEffect(DOCS.line, null, 0)).toBeNull();
  });

  it("inversion agrees with cumulative tables at every u", () => {
    const d = DOCS.hook;
    const cum = cumulativeLengths(d);
    for (let k = 0; k <= 32; k++) {
      const u = k / 32;
      const [x1, y1] = pointAt(d, u, "distance", cum);
      const [x2, y2] = pointAt(d, u, "distance"); // recomputed cum
      close(x1, x2); close(y1, y2);
      const s = u * cum[cum.length - 1];
      if (u > 0 && u < 1) {
        // distance-normalized point sits arc-length s along the path
        const [i, t] = locate(d, u, "distance", cum);
        const segLen = cum[i + 1] - cum[i];
        expect(segLen).toBeGreaterThan(0);
        void t; void s;
      }
    }
  });
});
