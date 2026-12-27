/** AVEP-3-I3 — TypeScript mirror conformance for the canonical
 * virtual camera. Same shared vector file the Python suite runs
 * (backend/tests/data/camera_conformance_vectors.json) — expected
 * values are produced by INDEPENDENT reference methods (closed-form
 * algebra, hand-rolled inverse affine, independent hold/linear
 * channel eval, two-node line lerp), never by either implementation
 * under test.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyMatrix, cameraMatrix, CameraError, checkParams, checkValue,
  emptySpec, evalCamera, evalParams, frameCorners, invertMatrix,
  isNeutral, lookAt, NEUTRAL_PARAMS, validatePathBinding,
  validateSpec, visibleRect,
} from "./cameraEval";
import { parsePathGeometry } from "./spatialEval";

const VECTORS = JSON.parse(readFileSync(
  resolve(process.cwd(),
          "../../backend/tests/data/camera_conformance_vectors.json"),
  "utf-8"));
const TOL = VECTORS.declared_tolerances;

const close = (got: number, exp: number, kind = "param"): number => {
  const d = Math.abs(got - exp);
  const lim = kind === "angular" ? TOL.angular_deg_abs
    : Math.max(TOL[`${kind}_abs`], TOL[`${kind}_rel`] * Math.abs(exp));
  expect(d, `|${got} - ${exp}| = ${d} > ${lim}`).toBeLessThanOrEqual(lim);
  return d;
};

describe("AVEP-3-I3 shared conformance vectors (TS mirror)", () => {
  it("covers every vector case", () => {
    const maxErr: Record<string, number> = {};
    for (const c of VECTORS.cases as Array<Record<string, any>>) {
      let d = 0;
      if (c.kind === "matrix") {
        const m = cameraMatrix(c.params, c.comp[0], c.comp[1]);
        d = Math.max(...m.map((g, i) => close(g, c.expected[i])));
      } else if (c.kind === "corners") {
        const got = frameCorners(c.params, c.comp[0], c.comp[1]);
        d = Math.max(...got.map((g, i) =>
          Math.max(close(g[0], c.expected[i][0]),
                   close(g[1], c.expected[i][1]))));
      } else if (c.kind === "params_eval") {
        const got = evalParams(validateSpec(c.spec), c.frame);
        d = Math.max(...Object.entries(c.expected).map(
          ([p, e]) => close(got[p], e as number)));
      } else if (c.kind === "camera_eval") {
        const doc = parsePathGeometry(c.path);
        const ev = evalCamera(validateSpec(c.spec), c.frame, doc);
        const e = c.expected;
        d = Math.max(...Object.entries(e.params).map(
          ([p, v]) => close(ev.params[p], v as number)));
        if (e.path) {
          d = Math.max(d, close(ev.path!.u, e.path.u),
            close(ev.path!.dx, e.path.dx),
            close(ev.path!.dy, e.path.dy),
            close(ev.path!.rotation_delta_deg,
                  e.path.rotation_delta_deg, "angular"));
        }
      } else if (c.kind === "neutral") {
        expect(isNeutral(c.params), c.name).toBe(c.expected);
      } else {
        throw new Error(`unknown case kind ${c.kind}`);
      }
      maxErr[c.kind] = Math.max(maxErr[c.kind] ?? 0, d);
    }
    for (const [k, e] of Object.entries(maxErr)) {
      console.log(`maxerr[${k}] = ${e.toExponential(3)}`);
    }
    expect(Object.keys(maxErr).length).toBeGreaterThan(0);
  });
});

describe("AVEP-3-I3 camera contract math (TS)", () => {
  it("neutral is the exact identity", () => {
    const m = cameraMatrix({ ...NEUTRAL_PARAMS }, 1920, 1080);
    m.forEach((v, i) => expect(v + 0).toBeCloseTo([1, 0, 0, 0, 1, 0][i], 9));
    for (const p of [[0, 0], [960, 540], [1919.5, 1079.25],
                     [-40, 2000]]) {
      const [x, y] = applyMatrix(m, p[0], p[1]);
      expect(x).toBeCloseTo(p[0], 6);
      expect(y).toBeCloseTo(p[1], 6);
    }
  });

  it("translation places the look-at on the screen center", () => {
    const p = { ...NEUTRAL_PARAMS, cx: 100, cy: -40 };
    expect(lookAt(p, 1920, 1080)).toEqual([1060, 500]);
    const [x, y] = applyMatrix(cameraMatrix(p, 1920, 1080), 1060, 500);
    expect(x).toBeCloseTo(960, 6);
    expect(y).toBeCloseTo(540, 6);
  });

  it("zoom=2 frames half the comp in each dimension", () => {
    const c = frameCorners({ ...NEUTRAL_PARAMS, zoom: 2 }, 1920, 1080);
    const exp = [[480, 270], [1440, 270], [1440, 810], [480, 810]];
    c.forEach((g, i) => {
      expect(g[0]).toBeCloseTo(exp[i][0], 6);
      expect(g[1]).toBeCloseTo(exp[i][1], 6);
    });
    const vr = visibleRect({ ...NEUTRAL_PARAMS, zoom: 2 }, 1920, 1080);
    expect(vr.width).toBe(960);
    expect(vr.height).toBe(540);
  });

  it("invert roundtrips through the forward affine", () => {
    const p = { ...NEUTRAL_PARAMS, cx: 33.5, cy: -71.25, zoom: 2.75,
                rotation_deg: 33, anchor_x: 80, anchor_y: -45 };
    const m = cameraMatrix(p, 1920, 1080);
    const inv = invertMatrix(m);
    for (const s of [[0, 0], [960, 540], [1919.9, 1079.9]]) {
      const f = applyMatrix(m, s[0], s[1]);
      const r = applyMatrix(inv, f[0], f[1]);
      expect(r[0]).toBeCloseTo(s[0], 6);
      expect(r[1]).toBeCloseTo(s[1], 6);
    }
  });
});

describe("AVEP-3-I3 contract refusals (TS)", () => {
  it("rejects malformed specs — never silently normalized", () => {
    expect(() => validateSpec(null)).toThrow(CameraError);
    expect(() => validateSpec([])).toThrow(CameraError);
    expect(() => validateSpec({ version: 2 })).toThrow(CameraError);
    expect(() => validateSpec({ version: 1, extra: 1 }))
      .toThrow(CameraError);
    expect(() => validateSpec(
      { version: 1, channels: { cx: { static_value: NaN } } }))
      .toThrow(CameraError);
    expect(() => validateSpec(
      { version: 1, channels: { zoom: { static_value: 0 } } }))
      .toThrow(CameraError);
    expect(() => validateSpec(
      { version: 1, channels: { zoom: { static_value: -1 } } }))
      .toThrow(CameraError);
    expect(() => validateSpec(
      { version: 1, channels: { bogus: {} } }))
      .toThrow(CameraError);
    expect(() => validateSpec(
      { version: 1, channels: { cx: { surprise: true } } }))
      .toThrow(CameraError);
  });

  it("bounds check params individually", () => {
    expect(() => checkValue("zoom", 1e-5)).toThrow(CameraError);
    expect(() => checkValue("zoom", 1e5)).toThrow(CameraError);
    expect(() => checkValue("rotation_deg", 40000))
      .toThrow(CameraError);
    expect(() => checkValue("nope", 1)).toThrow(CameraError);
    expect(checkValue("zoom", 2.5)).toBe(2.5);
    expect(() => checkParams({ cx: 10, bogus: 1 }))
      .toThrow(CameraError);
  });

  it("rejects malformed path bindings", () => {
    expect(() => validatePathBinding(42)).toThrow(CameraError);
    expect(() => validatePathBinding({ version: 9 }))
      .toThrow(CameraError);
    expect(() => validatePathBinding(
      { version: 1, path_id: "p", mode: "warp" }))
      .toThrow(CameraError);
    expect(() => validatePathBinding(
      { version: 1, path_id: "p", mystery: 1 }))
      .toThrow(CameraError);
    expect(validatePathBinding(null)).toBeNull();
    expect(validatePathBinding(
      { version: 1, path_id: "p" })!.enabled).toBe(false);
  });

  it("empty spec is the neutral camera", () => {
    const s = emptySpec();
    expect(s.version).toBe(1);
    expect(isNeutral(evalParams(s, 7))).toBe(true);
  });
});
