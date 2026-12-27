/**
 * AVEP-3-I1 — canonical 2D spatial motion engine, TypeScript mirror.
 *
 * The authoritative implementation is backend/app/domain/spatial.py —
 * this file mirrors it exactly: same spatialpath/v1 geometry contract,
 * same adaptive-Simpson arc-length quadrature (identical subdivision
 * order, depth and tolerance), same bounded bisection inversion, same
 * tangent fallback chain, same spatialbind/v1 progress semantics
 * (canonical animation channel machinery on the [0,1] domain — the
 * "opacity" spec carries identical bound semantics; path_progress is
 * deliberately NOT a PARAMS member) and the same additive transform
 * composition (Δ position folds into pos_x/pos_y, tangent orientation
 * delta into rotation_deg, BEFORE the unchanged canonical affine
 * assembly).
 *
 * Conformance is verified against the shared versioned vectors in
 * backend/tests/data/spatial_conformance_vectors.json — the same
 * fixture the Python suite qualifies against.
 */

import {
  evaluate, makeChannel, type Channel, type Keyframe,
} from "./animEval";
import type { SpatialBindingRow, SpatialPathGeometry } from "../../../api/types";

export const CONTRACT_PATH = "spatialpath/v1";
export const CONTRACT_BINDING = "spatialbind/v1";
export const SCHEMA_VERSION = 1;

export const MAX_NODES = 256;
export const MAX_SEGMENTS = 256;
export const COORD_ABS_MAX = 1.0e6;
export const SEGMENT_KINDS = ["linear", "cubic"] as const;
export const PROGRESS_MODES = ["parametric", "distance"] as const;
export const DIRECTIONS = ["forward", "reverse"] as const;
export const ORIENTATIONS = ["none", "tangent"] as const;
export type ProgressMode = (typeof PROGRESS_MODES)[number];

/* Declared numerical tolerances — identical to spatial.py. */
export const ARC_ABS_TOL = 1e-9;
export const ARC_REL_TOL = 1e-9;
export const ARC_MAX_DEPTH = 24;
export const INV_ABS_TOL = 1e-9;
export const INV_MAX_ITER = 64;
export const TANGENT_EPS = 1e-9;
export const PROGRESS_MIN = 0.0;
export const PROGRESS_MAX = 1.0;

export class SpatialError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "SpatialError";
  }
}
const fail = (msg: string): never => { throw new SpatialError(msg); };

const finite = (v: unknown, where: string): number => {
  if (typeof v !== "number" || typeof v === "boolean") {
    fail(`${where}: value must be a number`);
  }
  const f = v as number;
  if (!Number.isFinite(f)) fail(`${where}: value must be finite`);
  return f;
};
const coord = (v: unknown, where: string): number => {
  const f = finite(v, where);
  if (Math.abs(f) > COORD_ABS_MAX) {
    fail(`${where}: |${f}| exceeds the ${COORD_ABS_MAX} coordinate bound`);
  }
  return f;
};
const checkId = (v: unknown, where: string): string => {
  if (typeof v !== "string" || !v || v.length > 80) {
    fail(`${where}: id must be a non-empty string ≤ 80 chars`);
  }
  return v as string;
};

export type Pt = [number, number];

export interface SpatialPathDoc {
  closed: boolean;
  nodes: { id: string; x: number; y: number }[];
  segments: { id: string; kind: "linear" | "cubic";
              c1: Pt | null; c2: Pt | null }[];
}

const pointObj = (v: unknown, where: string): Pt => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    fail(`${where}: control point must be an object {x, y}`);
  }
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== "x,y") {
    fail(`${where}: control point must be an object {x, y}`);
  }
  return [coord(o.x, `${where}.x`), coord(o.y, `${where}.y`)];
};

/** spatialpath/v1 document → validated doc — the same refusal set as
 *  the Python mirror (malformed geometry, nonfinite values, duplicate
 *  identities, unsupported versions; nothing is coerced). */
export function parsePathGeometry(doc: unknown): SpatialPathDoc {
  if (typeof doc === "string") {
    try { doc = JSON.parse(doc); }
    catch (e) { fail(`path geometry is not valid JSON: ${e}`); }
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    fail("path geometry must be an object");
  }
  const o = doc as SpatialPathGeometry & Record<string, unknown>;
  if (o.version !== SCHEMA_VERSION) {
    fail(`unsupported path contract version ${String(o.version)} — expected ${SCHEMA_VERSION}`);
  }
  for (const k of Object.keys(o)) {
    if (!["version", "closed", "nodes", "segments"].includes(k)) {
      fail(`path geometry: unknown field(s) ${k}`);
    }
  }
  if (typeof o.closed !== "boolean") {
    fail("path geometry: 'closed' must be a boolean");
  }
  if (!Array.isArray(o.nodes)) fail("path geometry: 'nodes' must be an array");
  if (o.nodes.length < 2 || o.nodes.length > MAX_NODES) {
    fail(`path nodes must number 2..${MAX_NODES}`);
  }
  const seenN = new Set<string>();
  const nodes = o.nodes.map((nd, i) => {
    const keys = nd !== null && typeof nd === "object"
      ? Object.keys(nd).sort().join() : "";
    if (keys !== "id,x,y") fail(`nodes[${i}]: must be an object {id, x, y}`);
    const nid = checkId(nd.id, `nodes[${i}].id`);
    if (seenN.has(nid)) fail(`nodes[${i}]: duplicate node id '${nid}'`);
    seenN.add(nid);
    return { id: nid, x: coord(nd.x, `nodes[${i}].x`),
             y: coord(nd.y, `nodes[${i}].y`) };
  });
  if (!Array.isArray(o.segments)) {
    fail("path geometry: 'segments' must be an array");
  }
  const want = o.closed ? nodes.length : nodes.length - 1;
  if (o.segments.length !== want) {
    fail(`${o.closed ? "closed" : "open"} path with ${nodes.length} nodes requires exactly ${want} segment(s), got ${o.segments.length}`);
  }
  if (o.segments.length < 1 || o.segments.length > MAX_SEGMENTS) {
    fail(`path segments must number 1..${MAX_SEGMENTS}`);
  }
  const seenS = new Set<string>();
  const segments = o.segments.map((sg, i) => {
    if (sg === null || typeof sg !== "object") {
      fail(`segments[${i}]: must be an object`);
    }
    const sid = checkId(sg.id, `segments[${i}].id`);
    if (seenS.has(sid)) fail(`segments[${i}]: duplicate segment id '${sid}'`);
    seenS.add(sid);
    const kind = sg.kind;
    if (kind !== "linear" && kind !== "cubic") {
      fail(`segments[${i}]: unknown kind ${String(kind)}`);
    }
    const skeys = Object.keys(sg as object).sort().join();
    if (kind === "cubic") {
      if (skeys !== "c1,c2,id,kind") {
        fail(`segments[${i}]: cubic requires exactly {id, kind, c1, c2}`);
      }
      return { id: sid, kind, c1: pointObj(sg.c1, `segments[${i}].c1`),
               c2: pointObj(sg.c2, `segments[${i}].c2`) };
    }
    if (skeys !== "id,kind") {
      fail(`segments[${i}]: linear requires exactly {id, kind} — no control geometry`);
    }
    return { id: sid, kind, c1: null, c2: null };
  });
  return { closed: o.closed, nodes, segments };
}

/** (p0, c1, c2, p3) for segment i — linear → c1/c2 null. */
const segPoints = (d: SpatialPathDoc, i: number)
    : [Pt, Pt | null, Pt | null, Pt] => {
  const n = d.nodes;
  const s = d.segments[i];
  return [[n[i].x, n[i].y], s.c1, s.c2,
          [n[(i + 1) % n.length].x, n[(i + 1) % n.length].y]];
};

export function segPoint(p0: Pt, c1: Pt | null, c2: Pt | null,
                         p3: Pt, kind: string, t: number): Pt {
  if (kind === "linear") {
    return [p0[0] + (p3[0] - p0[0]) * t,
            p0[1] + (p3[1] - p0[1]) * t];
  }
  const u = 1.0 - t;
  const b0 = u * u * u, b1 = 3.0 * u * u * t,
        b2 = 3.0 * u * t * t, b3 = t * t * t;
  return [b0 * p0[0] + b1 * (c1 as Pt)[0] + b2 * (c2 as Pt)[0] + b3 * p3[0],
          b0 * p0[1] + b1 * (c1 as Pt)[1] + b2 * (c2 as Pt)[1] + b3 * p3[1]];
}

export function segDeriv(p0: Pt, c1: Pt | null, c2: Pt | null,
                         p3: Pt, kind: string, t: number): Pt {
  if (kind === "linear") return [p3[0] - p0[0], p3[1] - p0[1]];
  const u = 1.0 - t;
  return [3.0 * u * u * ((c1 as Pt)[0] - p0[0])
          + 6.0 * u * t * ((c2 as Pt)[0] - (c1 as Pt)[0])
          + 3.0 * t * t * (p3[0] - (c2 as Pt)[0]),
          3.0 * u * u * ((c1 as Pt)[1] - p0[1])
          + 6.0 * u * t * ((c2 as Pt)[1] - (c1 as Pt)[1])
          + 3.0 * t * t * (p3[1] - (c2 as Pt)[1])];
}

/** Arc length over [t0,t1] — linear closed-form; cubic adaptive
 *  Simpson on |B'(t)| with the identical iterative-deepening order,
 *  tolerance and depth as the Python mirror. */
function segArcLengthSub(p0: Pt, c1: Pt | null, c2: Pt | null,
                         p3: Pt, kind: string,
                         t0: number, t1: number): number {
  if (t1 <= t0) return 0.0;
  if (kind === "linear") {
    return Math.hypot(p3[0] - p0[0], p3[1] - p0[1]) * (t1 - t0);
  }
  const sp = (t: number) => {
    const [dx, dy] = segDeriv(p0, c1, c2, p3, kind, t);
    return Math.hypot(dx, dy);
  };
  const simp = (a: number, b: number, fa: number, fb: number,
                fm: number) => (b - a) * (fa + 4.0 * fm + fb) / 6.0;
  const fa = sp(t0), fb = sp(t1);
  const m = (t0 + t1) / 2.0;
  const fm = sp(m);
  const whole = simp(t0, t1, fa, fb, fm);
  const stack: [number, number, number, number, number, number,
                number, number][] = [[t0, t1, fa, fb, m, fm, whole, 0]];
  let total = 0.0;
  while (stack.length) {
    const [a, b, fa_, fb_, m_, fm_, s_, depth] = stack.pop()!;
    const lm = (a + m_) / 2.0, rm = (m_ + b) / 2.0;
    const flm = sp(lm), frm = sp(rm);
    const sL = simp(a, m_, fa_, fm_, flm);
    const sR = simp(m_, b, fm_, fb_, frm);
    const err = Math.abs(sL + sR - s_) / 15.0;
    const tol = Math.max(ARC_ABS_TOL, ARC_REL_TOL * Math.abs(sL + sR));
    if (err <= tol || depth >= ARC_MAX_DEPTH - 1) {
      if (err > tol) {
        fail("arc-length quadrature did not converge within " +
             `${ARC_MAX_DEPTH} subdivisions (residual ${err})`);
      }
      total += sL + sR + (sL + sR - s_) / 15.0;
      continue;
    }
    stack.push([m_, b, fm_, fb_, rm, frm, sR, depth + 1]);
    stack.push([a, m_, fa_, fm_, lm, flm, sL, depth + 1]);
  }
  return total;
}

export function segArcLength(d: SpatialPathDoc, i: number,
                             t0 = 0.0, t1 = 1.0): number {
  if (i < 0 || i >= d.segments.length) {
    fail(`segment index ${i} out of range`);
  }
  const [p0, c1, c2, p3] = segPoints(d, i);
  return segArcLengthSub(p0, c1, c2, p3, d.segments[i].kind, t0, t1);
}

export function cumulativeLengths(d: SpatialPathDoc): number[] {
  const out = [0.0];
  for (let i = 0; i < d.segments.length; i++) {
    out.push(out[out.length - 1] + segArcLength(d, i));
  }
  return out;
}
export const pathLength = (d: SpatialPathDoc): number =>
  cumulativeLengths(d)[d.segments.length];

function locateParametric(d: SpatialPathDoc, u: number): [number, number] {
  const n = d.segments.length;
  if (u <= 0.0) return [0, 0.0];
  if (u >= 1.0) return [n - 1, 1.0];
  const g = u * n;
  const i = Math.min(n - 1, Math.floor(g));
  return [i, g - i];
}

function locateDistance(d: SpatialPathDoc, u: number, cum: number[]
                        ): [number, number] {
  const n = d.segments.length;
  const total = cum[cum.length - 1];
  if (total <= 0.0 || u <= 0.0) return [0, 0.0];
  if (u >= 1.0) return [n - 1, 1.0];
  const s = u * total;
  let i = 0;
  while (i < n - 1 && cum[i + 1] < s) i += 1;
  while (i > 0 && cum[i] >= s) i -= 1;
  const segLen = cum[i + 1] - cum[i];
  if (segLen <= 0.0) return [i, 0.0];
  const local = s - cum[i];
  // Newton–bisection hybrid on monotone t → arc(t): Newton steps on
  // analytic speed converge quadratically on smooth arcs; every step
  // is bracket-clamped so convergence is bounded by bisection's
  // guarantee — explicit residual + iteration limit, never silent.
  let lo = 0.0, hi = 1.0;
  let t = Math.min(1.0, Math.max(0.0, local / segLen));
  for (let k = 0; k < INV_MAX_ITER; k++) {
    const arc = segArcLength(d, i, 0.0, t);
    const err = arc - local;
    if (Math.abs(err) <= INV_ABS_TOL || hi - lo <= 1e-15) return [i, t];
    if (err > 0.0) hi = t; else lo = t;
    const [p0, c1, c2, p3] = segPoints(d, i);
    const [dx, dy] = segDeriv(p0, c1, c2, p3, d.segments[i].kind, t);
    const sp = Math.hypot(dx, dy);
    const cand = sp > TANGENT_EPS ? t - err / sp : (lo + hi) / 2.0;
    t = (cand > lo && cand < hi) ? cand : (lo + hi) / 2.0;
  }
  return [i, t];
}

export function locate(d: SpatialPathDoc, u: number, mode: string,
                       cum?: number[]): [number, number] {
  if (mode === "distance") {
    return locateDistance(d, u, cum ?? cumulativeLengths(d));
  }
  if (mode === "parametric") return locateParametric(d, u);
  return fail(`unknown progress mode ${mode}`);
}

export function pointAt(d: SpatialPathDoc, u: number, mode: string,
                        cum?: number[]): Pt {
  const [i, t] = locate(d, u, mode, cum);
  const [p0, c1, c2, p3] = segPoints(d, i);
  return segPoint(p0, c1, c2, p3, d.segments[i].kind, t);
}
export function pointAtSeg(d: SpatialPathDoc, i: number, t: number): Pt {
  const [p0, c1, c2, p3] = segPoints(d, i);
  return segPoint(p0, c1, c2, p3, d.segments[i].kind, t);
}

/** Tangent direction in degrees — identical fallback chain: derivative
 *  → segment chord → first non-degenerate path chord → 0°. */
export function tangentDegAt(d: SpatialPathDoc, i: number,
                             t: number): number {
  const [p0, c1, c2, p3] = segPoints(d, i);
  const [dx, dy] = segDeriv(p0, c1, c2, p3, d.segments[i].kind, t);
  if (Math.hypot(dx, dy) > TANGENT_EPS) {
    return Math.atan2(dy, dx) * 180.0 / Math.PI;
  }
  let cx = p3[0] - p0[0], cy = p3[1] - p0[1];
  if (Math.hypot(cx, cy) > TANGENT_EPS) {
    return Math.atan2(cy, cx) * 180.0 / Math.PI;
  }
  for (let j = 0; j < d.segments.length; j++) {
    const [q0, , , q3] = segPoints(d, j);
    cx = q3[0] - q0[0]; cy = q3[1] - q0[1];
    if (Math.hypot(cx, cy) > TANGENT_EPS) {
      return Math.atan2(cy, cx) * 180.0 / Math.PI;
    }
  }
  return 0.0;
}

/* ── Binding evaluation (spatialbind/v1) ─────────────────────────── */

/** Progress-key input — persisted binding keys carry their backend
 *  ids; staged/provisional keys (e.g. a camera's embedded binding)
 *  may be id-less. */
export type ProgressKeyInput = { id?: string | null; frame: number;
  value: number; interp?: string; curve?: Keyframe["curve"] };

/** The binding's progress channel as a contract Channel on the [0,1]
 *  carrier — identical bound semantics to PARAMS.opacity. */
const progressChannel = (
  keys: readonly ProgressKeyInput[],
  staticProgress: number | null | undefined,
  timeDomain: string,
): Channel => makeChannel(
  "opacity",
  keys.map((k) => ({ id: k.id ?? null, frame: k.frame, value: k.value,
                     interp: (k.interp ?? "linear") as Keyframe["interp"],
                     curve: k.curve })),
  { time_domain: timeDomain as Channel["time_domain"], enabled: true,
    static_value: staticProgress ?? PROGRESS_MIN },
);

/** Progress ∈ [0,1] at a stored channel frame — canonical evaluate()
 *  semantics; empty channel → static_progress ?? 0.0. */
export function evalProgress(
  b: Omit<Pick<SpatialBindingRow, "keys" | "static_progress" |
               "time_domain">, "keys"> &
     { keys: readonly ProgressKeyInput[] },
  channelFrame: number): number {
  return evaluate(
    progressChannel(b.keys, b.static_progress, b.time_domain),
    channelFrame);
}

export interface BindingEval {
  progress: number;
  u: number;
  x: number; y: number;
  dx: number; dy: number;
  tangent_deg: number | null;
  rotation_delta_deg: number;
  seg: number; t: number;
}

const uRef = (direction: string): number =>
  direction === "reverse" ? 1.0 : 0.0;

/** Evaluate the binding at a CHANNEL-domain frame — the same resolved
 *  effect shape as spatial.eval_binding. */
export function evalBinding(
  d: SpatialPathDoc,
  b: Omit<Pick<SpatialBindingRow, "keys" | "static_progress" |
               "time_domain" | "mode" | "direction" | "orientation" |
               "orientation_offset_deg">, "keys"> &
     { keys: readonly ProgressKeyInput[] },
  channelFrame: number,
): BindingEval {
  const p = evalProgress(b, channelFrame);
  const u = b.direction === "reverse" ? 1.0 - p : p;
  const cum = b.mode === "distance" ? cumulativeLengths(d) : undefined;
  const [i, t] = locate(d, u, b.mode, cum);
  const [x, y] = pointAtSeg(d, i, t);
  const [rx, ry] = pointAt(d, uRef(b.direction), b.mode, cum);
  let tangent: number | null = null;
  let rotDelta = 0.0;
  if (b.orientation === "tangent") {
    tangent = tangentDegAt(d, i, t);
    rotDelta = tangent + (b.direction === "reverse" ? 180.0 : 0.0)
      + b.orientation_offset_deg;
  }
  return { progress: p, u, x, y, dx: x - rx, dy: y - ry,
           tangent_deg: tangent, rotation_delta_deg: rotDelta,
           seg: i, t };
}

export interface SpatialDelta {
  dx: number; dy: number; rotation_delta_deg: number;
  u: number; progress: number; tangent_deg: number | null;
}

/** The additive transform delta, or null when the binding is
 *  absent/disabled (fully inert — neutral transform equivalence). */
export function bindingEffect(
  d: SpatialPathDoc, b: SpatialBindingRow | null | undefined,
  channelFrame: number,
): SpatialDelta | null {
  if (!b || !b.enabled) return null;
  const ev = evalBinding(d, b, channelFrame);
  return { dx: ev.dx, dy: ev.dy,
           rotation_delta_deg: ev.rotation_delta_deg,
           u: ev.u, progress: ev.progress,
           tangent_deg: ev.tangent_deg };
}

/** Fold the spatial delta into resolved transform params — pos/rotation
 *  inputs to the unchanged canonical affine assembly. */
export function applySpatial(
  params: Record<string, number>, effect: SpatialDelta | null,
): Record<string, number> {
  if (!effect) return { ...params };
  return { ...params,
           pos_x: (params.pos_x ?? 0) + effect.dx,
           pos_y: (params.pos_y ?? 0) + effect.dy,
           rotation_deg: (params.rotation_deg ?? 0)
             + effect.rotation_delta_deg };
}
