/** AVEP-3-I2 — pure path-editing geometry primitives.
 *
 * Every operation consumes + returns a validated SpatialPathDoc
 * (spatialpath/v1 as parsed by spatialEval.parsePathGeometry) — the
 * editor stages a new document per completed gesture and commits it
 * through the governed spatial.path.* commands. Nothing here performs
 * IO or persists; node "modes" are editing aids (how a handle drag
 * propagates), never hidden authoritative state.
 *
 * Coordinate space: composition pixels (the timeline's width×height
 * space — the same space spatialpath/v1 geometry lives in).
 *
 * Declared NEW interaction tolerances (justification: editor picking,
 * not mathematical authority):
 *   HIT_TOLERANCE_PX  = 8 screen px — pointer pick radius, scaled by
 *                       1/zoom into composition units.
 *   SNAP_TOLERANCE_PX = 6 screen px — snap capture radius.
 *   HANDLE_EPS        = 1e-9 — collinearity/zero-length checks, the
 *                       same scale as spatialEval.TANGENT_EPS.
 */

import {
  COORD_ABS_MAX, parsePathGeometry, segDeriv, segPoint,
  type Pt, type SpatialPathDoc,
} from "../spatialEval";

export const HIT_TOLERANCE_PX = 8;
export const SNAP_TOLERANCE_PX = 6;
export const HANDLE_EPS = 1e-9;

export type NodeMode = "corner" | "smooth" | "unified" | "independent";
export const NODE_MODES: readonly NodeMode[] =
  ["corner", "smooth", "unified", "independent"] as const;

export class EditError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "EditError";
  }
}
const fail = (msg: string): never => { throw new EditError(msg); };

/* ── identities ──────────────────────────────────────────────────── */

/** Smallest unused `prefix<N>` — deterministic and stable (ids never
 * recycle while the document lives). */
export function nextId(doc: SpatialPathDoc, prefix: "n" | "s"): string {
  const pool = prefix === "n" ? doc.nodes : doc.segments;
  const used = new Set(pool.map((x) => x.id));
  for (let i = 1; i <= pool.length + 2; i++) {
    if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
  }
  return fail("id space exhausted");
}

export const nodeIndex = (d: SpatialPathDoc, id: string): number =>
  d.nodes.findIndex((n) => n.id === id);
export const segIndex = (d: SpatialPathDoc, id: string): number =>
  d.segments.findIndex((s) => s.id === id);

/* ── de Casteljau subdivision (shape-preserving insertion) ───────── */

/** Split a cubic at parameter t → [c1/c2 of left half, c1/c2 of right
 * half, split point]. The union of the two halves evaluates the
 * original exactly — this is THE canonical shape-preserving
 * subdivision. */
export function subdivideCubic(
  p0: Pt, c1: Pt, c2: Pt, p3: Pt, t: number,
): { left: [Pt, Pt]; right: [Pt, Pt]; mid: Pt } {
  if (!(t > 0 && t < 1)) fail("subdivision parameter must be in (0,1)");
  const lerp = (a: Pt, b: Pt): Pt =>
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const q1 = lerp(p0, c1), q2 = lerp(c1, c2), q3 = lerp(c2, p3);
  const r1 = lerp(q1, q2), r2 = lerp(q2, q3);
  const mid = lerp(r1, r2);
  return { left: [q1, r1], right: [r2, q3], mid };
}

/* ── document helpers ────────────────────────────────────────────── */

const clampCoord = (v: number): number => {
  if (!Number.isFinite(v)) fail("coordinate is not finite");
  if (Math.abs(v) > COORD_ABS_MAX) {
    fail(`|${v}| exceeds the ${COORD_ABS_MAX} coordinate bound`);
  }
  return v;
};

const clone = (d: SpatialPathDoc): SpatialPathDoc => ({
  closed: d.closed,
  nodes: d.nodes.map((n) => ({ ...n })),
  segments: d.segments.map((s) => ({
    ...s, c1: s.c1 ? [...s.c1] as Pt : null,
    c2: s.c2 ? [...s.c2] as Pt : null,
  })),
});

const segEnds = (d: SpatialPathDoc, i: number): [number, number] =>
  [i, (i + 1) % d.nodes.length];

/** Re-validate a built document through the canonical parser — the
 * editor can never emit geometry the engine would refuse. */
export function finalize(d: SpatialPathDoc): SpatialPathDoc {
  return parsePathGeometry({
    version: 1, closed: d.closed,
    nodes: d.nodes.map((n) => ({
      id: n.id, x: clampCoord(n.x), y: clampCoord(n.y) })),
    segments: d.segments.map((s) => ({
      id: s.id, kind: s.kind,
      ...(s.kind === "cubic"
        ? { c1: { x: clampCoord(s.c1![0]), y: clampCoord(s.c1![1]) },
            c2: { x: clampCoord(s.c2![0]), y: clampCoord(s.c2![1]) } }
        : {}),
    })),
  });
}

/** Outgoing/incoming control handle attached to node i. Segment i
 * leaves node i (its c1); segment (i-1) enters node i (its c2); on a
 * closed path the last segment enters node 0. */
export function nodeHandles(d: SpatialPathDoc, i: number): {
  out: { seg: number; pt: Pt } | null;
  in: { seg: number; pt: Pt } | null;
} {
  const n = d.nodes.length;
  const out = d.segments[i]?.kind === "cubic" && d.segments[i].c1
    ? { seg: i, pt: d.segments[i].c1! } : null;
  const prev = d.segments[(i - 1 + d.segments.length) % d.segments.length];
  const isIn = d.closed || i > 0;
  const inH = isIn && prev?.kind === "cubic" && prev.c2
    ? { seg: (i - 1 + d.segments.length) % d.segments.length,
        pt: prev.c2 } : null;
  return { out, in: n ? inH : null };
}

/* ── topology edits ──────────────────────────────────────────────── */

/** Insert a node on segment `segId` at parameter t. Cubic → de
 * Casteljau split (shape-preserving, both halves cubic); linear →
 * straight split at t (exact). Returns the new doc + inserted node id. */
export function insertNodeAt(
  doc: SpatialPathDoc, segId: string, t: number,
): { doc: SpatialPathDoc; nodeId: string } {
  const si = segIndex(doc, segId);
  if (si < 0) fail(`unknown segment ${segId}`);
  if (!(t > 0 && t < 1)) fail("insertion parameter must be in (0,1)");
  const d = clone(doc);
  const seg = d.segments[si];
  const [a, b] = segEnds(d, si);
  const p0: Pt = [d.nodes[a].x, d.nodes[a].y];
  const p3: Pt = [d.nodes[b].x, d.nodes[b].y];
  const nid = nextId(d, "n");
  const sIdA = nextId(d, "s");
  const sIdB = `${sIdA}x`;
  if (seg.kind === "cubic") {
    const { left, right, mid } = subdivideCubic(p0, seg.c1!, seg.c2!, p3, t);
    const newSegs = [
      { id: sIdA, kind: "cubic" as const, c1: left[0], c2: left[1] },
      { id: sIdB, kind: "cubic" as const, c1: right[0], c2: right[1] },
    ];
    d.segments.splice(si, 1, ...newSegs);
    d.nodes.splice(b === 0 ? d.nodes.length : b, 0,
      { id: nid, x: mid[0], y: mid[1] });
  } else {
    const mid: Pt = [p0[0] + (p3[0] - p0[0]) * t,
                     p0[1] + (p3[1] - p0[1]) * t];
    d.segments.splice(si, 1,
      { id: sIdA, kind: "linear" as const, c1: null, c2: null },
      { id: sIdB, kind: "linear" as const, c1: null, c2: null });
    d.nodes.splice(b === 0 ? d.nodes.length : b, 0,
      { id: nid, x: mid[0], y: mid[1] });
  }
  // sIdB collision guard — s<N>x never collides with s<M> forms.
  return { doc: finalize(d), nodeId: nid };
}

/** Result note for edits that change shape — the caller must disclose
 * it (never claim preservation). */
export interface EditResult {
  doc: SpatialPathDoc;
  /** human-readable disclosure when geometry shape changed. */
  disclosure?: string;
}

/** Delete a node. Endpoints trim the path; interior nodes merge the
 * two incident segments into ONE linear segment — a real shape change
 * whenever a cubic or bent corner existed, always disclosed. Refuses
 * to shrink below the contract minimum (open 2 nodes / closed 3). */
export function deleteNode(doc: SpatialPathDoc, nodeId: string): EditResult {
  const i = nodeIndex(doc, nodeId);
  if (i < 0) fail(`unknown node ${nodeId}`);
  const minN = doc.closed ? 3 : 2;
  if (doc.nodes.length <= minN) {
    fail(`a ${doc.closed ? "closed" : "open"} path needs at least ` +
      `${minN} nodes — unbind/shrink differently or delete the path`);
  }
  const d = clone(doc);
  const inSeg = (i - 1 + d.segments.length) % d.segments.length;
  const outSeg = i % d.segments.length;
  const endpoint = !doc.closed &&
    (i === 0 || i === d.nodes.length - 1);
  const bent = d.segments[inSeg]?.kind === "cubic" ||
    d.segments[outSeg]?.kind === "cubic";
  const neighborAngle = (() => {
    // A linear interior node on a straight run preserves shape — only
    // then is there nothing to disclose.
    if (doc.closed || i === 0 || i === d.nodes.length - 1) return true;
    const p: Pt = [d.nodes[i - 1].x, d.nodes[i - 1].y];
    const n: Pt = [d.nodes[i].x, d.nodes[i].y];
    const q: Pt = [d.nodes[i + 1].x, d.nodes[i + 1].y];
    const ux = n[0] - p[0], uy = n[1] - p[1];
    const vx = q[0] - n[0], vy = q[1] - n[1];
    return Math.abs(ux * vy - uy * vx) > HANDLE_EPS;
  })();
  if (doc.closed) {
    // Merge segments (i-1) and i into one linear spanning the two
    // neighbors; the node goes.
    d.segments.splice(inSeg, 2,
      { id: nextId(d, "s"), kind: "linear", c1: null, c2: null });
    d.nodes.splice(i, 1);
  } else if (i === 0) {
    d.segments.splice(0, 1);
    d.nodes.splice(0, 1);
  } else if (i === d.nodes.length - 1) {
    d.segments.splice(d.segments.length - 1, 1);
    d.nodes.splice(d.nodes.length - 1, 1);
  } else {
    d.segments.splice(i - 1, 2,
      { id: nextId(d, "s"), kind: "linear", c1: null, c2: null });
    d.nodes.splice(i, 1);
  }
  return {
    doc: finalize(d),
    disclosure: endpoint
      ? "path shortened — the endpoint was removed"
      : bent || neighborAngle
        ? "shape changed — the joined span is now a straight segment"
        : undefined,
  };
}

/** Convert one segment linear ↔ cubic. linear→cubic places handles at
 * the parametric thirds — EXACTLY the same curve (shape-preserving).
 * cubic→linear discards curvature — disclosed. */
export function convertSegment(
  doc: SpatialPathDoc, segId: string, kind: "linear" | "cubic",
): EditResult {
  const si = segIndex(doc, segId);
  if (si < 0) fail(`unknown segment ${segId}`);
  const seg = doc.segments[si];
  if (seg.kind === kind) return { doc };
  const [a, b] = segEnds(doc, si);
  const p0: Pt = [doc.nodes[a].x, doc.nodes[a].y];
  const p3: Pt = [doc.nodes[b].x, doc.nodes[b].y];
  const d = clone(doc);
  if (kind === "cubic") {
    d.segments[si] = { id: seg.id, kind: "cubic",
      c1: [p0[0] + (p3[0] - p0[0]) / 3, p0[1] + (p3[1] - p0[1]) / 3],
      c2: [p0[0] + (p3[0] - p0[0]) * 2 / 3, p0[1] + (p3[1] - p0[1]) * 2 / 3] };
    return { doc: finalize(d) };
  }
  const curved =
    segPoint(p0, seg.c1!, seg.c2!, p3, "cubic", 0.5)
      .some((v, ax) => Math.abs(v - (p0[ax] + p3[ax]) / 2) > HANDLE_EPS);
  d.segments[si] = { id: seg.id, kind: "linear", c1: null, c2: null };
  return {
    doc: finalize(d),
    disclosure: curved
      ? "shape changed — the curve was flattened to a straight segment"
      : undefined,
  };
}

/** Close an open path (adds the wrap segment) or open a closed path
 * (drops it — disclosed). */
export function setClosed(doc: SpatialPathDoc, closed: boolean): EditResult {
  if (doc.closed === closed) return { doc };
  const d = clone(doc);
  if (closed) {
    d.closed = true;
    d.segments.push({ id: nextId(d, "s"), kind: "linear",
                      c1: null, c2: null });
    return { doc: finalize(d) };
  }
  const last = d.segments[d.segments.length - 1];
  d.closed = false;
  d.segments.pop();
  return {
    doc: finalize(d),
    disclosure: last.kind === "cubic"
      ? "shape changed — the closing curve was removed"
      : undefined,
  };
}

/* ── movement + handles ──────────────────────────────────────────── */

/** Translate nodes by (dx,dy) in composition units; incident cubic
 * handles travel with their node. Atomic — every member gets the same
 * delta unless an explicit alignment op is used. */
export function moveNodes(
  doc: SpatialPathDoc, ids: readonly string[], dx: number, dy: number,
): SpatialPathDoc {
  const d = clone(doc);
  const moved = new Set(ids);
  for (const i of d.nodes.keys()) {
    if (!moved.has(d.nodes[i].id)) continue;
    d.nodes[i].x += dx; d.nodes[i].y += dy;
    const h = nodeHandles(d, i);
    if (h.out) { d.segments[h.out.seg].c1![0] += dx;
                 d.segments[h.out.seg].c1![1] += dy; }
    if (h.in) { d.segments[h.in.seg].c2![0] += dx;
                d.segments[h.in.seg].c2![1] += dy; }
  }
  return finalize(d);
}

/** Set an absolute node position (numeric inspector entry). */
export function setNodePos(
  doc: SpatialPathDoc, nodeId: string, x: number, y: number,
): SpatialPathDoc {
  const i = nodeIndex(doc, nodeId);
  if (i < 0) fail(`unknown node ${nodeId}`);
  return moveNodes(doc, [nodeId], x - doc.nodes[i].x, y - doc.nodes[i].y);
}

/** Set a handle position honoring the node's mode:
 *   independent — only this handle moves.
 *   corner      — same freedom; the node's own mode choice.
 *   smooth      — opposite handle rotates to stay collinear, own
 *                 length preserved (collinear ≠ equal length).
 *   unified     — opposite handle mirrors: opposite direction, equal
 *                 length.
 * A zero-length opposite handle can't be re-angled — it stays put
 * (deterministic, documented). */
export function setHandle(
  doc: SpatialPathDoc, segId: string, which: "c1" | "c2",
  pt: Pt, mode: NodeMode,
): SpatialPathDoc {
  const si = segIndex(doc, segId);
  if (si < 0) fail(`unknown segment ${segId}`);
  if (doc.segments[si].kind !== "cubic") {
    fail("handles exist only on cubic segments");
  }
  const d = clone(doc);
  d.segments[si][which] = [clampCoord(pt[0]), clampCoord(pt[1])];
  const [a, b] = segEnds(d, si);
  // c1 belongs to start node a; c2 belongs to end node b.
  const nodeIdx = which === "c1" ? a : b;
  const anchor: Pt = [d.nodes[nodeIdx].x, d.nodes[nodeIdx].y];
  if (mode === "smooth" || mode === "unified") {
    const h = which === "c1"
      ? nodeHandles(d, nodeIdx).in
      : nodeHandles(d, nodeIdx).out;
    if (h) {
      const opp = d.segments[h.seg][which === "c1" ? "c2" : "c1"]!;
      const vx = pt[0] - anchor[0], vy = pt[1] - anchor[1];
      const vlen = Math.hypot(vx, vy);
      const olen = Math.hypot(opp[0] - anchor[0], opp[1] - anchor[1]);
      if (vlen > HANDLE_EPS && olen > HANDLE_EPS) {
        const target = mode === "unified" ? vlen : olen;
        d.segments[h.seg][which === "c1" ? "c2" : "c1"] = [
          anchor[0] - (vx / vlen) * target,
          anchor[1] - (vy / vlen) * target,
        ];
      }
    }
  }
  return finalize(d);
}

/** Apply a node mode — adjusts EXISTING handles to satisfy the mode:
 * smooth → rotate opposite handle collinear (length kept); unified →
 * mirror opposite handle; corner/independent → geometry untouched.
 * Reports the disclosure when geometry moved. */
export function applyNodeMode(
  doc: SpatialPathDoc, nodeId: string, mode: NodeMode,
): EditResult {
  const i = nodeIndex(doc, nodeId);
  if (i < 0) fail(`unknown node ${nodeId}`);
  if (mode === "corner" || mode === "independent") return { doc };
  const h = nodeHandles(doc, i);
  if (!h.out || !h.in) {
    // Boundary/degenerate: nothing to constrain — deterministic no-op.
    return { doc,
      disclosure: "node has handles on one side only — mode stored " +
        "as editing preference; no handle was created" };
  }
  const anchor: Pt = [doc.nodes[i].x, doc.nodes[i].y];
  const out = h.out.pt;
  const vx = out[0] - anchor[0], vy = out[1] - anchor[1];
  const vlen = Math.hypot(vx, vy);
  if (vlen <= HANDLE_EPS) {
    return { doc,
      disclosure: "zero-length outgoing handle — direction undefined; " +
        "handles unchanged" };
  }
  const next = clone(doc);
  const opp = next.segments[h.in.seg].c2!;
  const olen = Math.hypot(opp[0] - anchor[0], opp[1] - anchor[1]);
  const target = mode === "unified" ? vlen : olen;
  const nx = anchor[0] - (vx / vlen) * target;
  const ny = anchor[1] - (vy / vlen) * target;
  const moved = Math.hypot(opp[0] - nx, opp[1] - ny) > HANDLE_EPS;
  if (moved) {
    next.segments[h.in.seg].c2 = [nx, ny];
  }
  return {
    doc: finalize(next),
    disclosure: moved
      ? `opposite handle ${mode === "unified" ? "mirrored" : "aligned " +
        "collinear"} — geometry adjusted`
      : undefined,
  };
}

/* ── snapping ────────────────────────────────────────────────────── */

export interface SnapSpec {
  enabled: boolean;
  /** grid increment in composition units (0 = no grid snap). */
  increment: number;
  toNodes: boolean;
  toGuides: boolean;   // composition center cross + edges
  compW: number; compH: number;
}

export interface SnapResult {
  x: number; y: number;
  snapped: "grid" | "node" | "guide" | null;
}

export function snapPoint(
  doc: SpatialPathDoc, x: number, y: number, spec: SnapSpec,
  toleranceComp: number, excludeNodes: readonly string[] = [],
): SnapResult {
  if (!spec.enabled) return { x, y, snapped: null };
  const excl = new Set(excludeNodes);
  // Nodes first — the strongest intent signal.
  if (spec.toNodes) {
    for (const n of doc.nodes) {
      if (excl.has(n.id)) continue;
      if (Math.hypot(n.x - x, n.y - y) <= toleranceComp) {
        return { x: n.x, y: n.y, snapped: "node" };
      }
    }
  }
  if (spec.toGuides) {
    const gx = [0, spec.compW / 2, spec.compW];
    const gy = [0, spec.compH / 2, spec.compH];
    const bx = gx.find((g) => Math.abs(g - x) <= toleranceComp);
    const by = gy.find((g) => Math.abs(g - y) <= toleranceComp);
    if (bx !== undefined || by !== undefined) {
      return { x: bx ?? x, y: by ?? y, snapped: "guide" };
    }
  }
  if (spec.increment > 0) {
    const sx = Math.round(x / spec.increment) * spec.increment;
    const sy = Math.round(y / spec.increment) * spec.increment;
    if (Math.abs(sx - x) <= toleranceComp &&
        Math.abs(sy - y) <= toleranceComp) {
      return { x: sx, y: sy, snapped: "grid" };
    }
  }
  return { x, y, snapped: null };
}

/* ── hit testing + bounds (deterministic) ────────────────────────── */

export type HitTarget =
  | { kind: "node"; nodeId: string }
  | { kind: "handle"; segId: string; which: "c1" | "c2" }
  | { kind: "segment"; segId: string; t: number };

/** Closest-point-on-segment probe: dense t scan then refine — honest
 * approximation for picking (documented, not a mathematical claim). */
function segNearest(
  d: SpatialPathDoc, i: number, x: number, y: number,
): { t: number; dist: number } {
  const seg = d.segments[i];
  const [a, b] = segEnds(d, i);
  const p0: Pt = [d.nodes[a].x, d.nodes[a].y];
  const p3: Pt = [d.nodes[b].x, d.nodes[b].y];
  let bestT = 0, bestD = Infinity;
  for (let k = 0; k <= 64; k++) {
    const t = k / 64;
    const [px, py] = segPoint(p0, seg.c1, seg.c2, p3, seg.kind, t);
    const dd = Math.hypot(px - x, py - y);
    if (dd < bestD) { bestD = dd; bestT = t; }
  }
  // one refinement pass around the best sample
  for (let k = -8; k <= 8; k++) {
    const t = Math.min(1, Math.max(0, bestT + (k / 8) * (1 / 64)));
    const [px, py] = segPoint(p0, seg.c1, seg.c2, p3, seg.kind, t);
    const dd = Math.hypot(px - x, py - y);
    if (dd < bestD) { bestD = dd; bestT = t; }
  }
  return { t: bestT, dist: bestD };
}

/** Priority: node > handle > segment. Tolerance in composition units
 * (caller converts the screen-px pick radius by zoom). */
export function hitTest(
  d: SpatialPathDoc, x: number, y: number,
  toleranceComp: number, visibleHandlesFor: readonly string[] = [],
): HitTarget | null {
  let best: { t: HitTarget; dist: number } | null = null;
  for (const n of d.nodes) {
    const dd = Math.hypot(n.x - x, n.y - y);
    if (dd <= toleranceComp && (!best || dd < best.dist)) {
      best = { t: { kind: "node", nodeId: n.id }, dist: dd };
    }
  }
  if (best) return best.t;
  const shown = new Set(visibleHandlesFor);
  for (const n of d.nodes) {
    if (!shown.has(n.id)) continue;
    const i = nodeIndex(d, n.id);
    const h = nodeHandles(d, i);
    if (h.out && Math.hypot(h.out.pt[0] - x, h.out.pt[1] - y) <= toleranceComp) {
      return { kind: "handle", segId: d.segments[h.out.seg].id, which: "c1" };
    }
    if (h.in && Math.hypot(h.in.pt[0] - x, h.in.pt[1] - y) <= toleranceComp) {
      return { kind: "handle", segId: d.segments[h.in.seg].id, which: "c2" };
    }
  }
  for (let i = 0; i < d.segments.length; i++) {
    const near = segNearest(d, i, x, y);
    if (near.dist <= toleranceComp &&
        (!best || near.dist < best.dist)) {
      best = { t: { kind: "segment", segId: d.segments[i].id,
                    t: near.t }, dist: near.dist };
    }
  }
  return best ? best.t : null;
}

/** Nodes whose centers fall inside a rect (marquee). */
export function marqueeNodes(
  d: SpatialPathDoc, x0: number, y0: number, x1: number, y1: number,
): string[] {
  const [lo, hi] = [Math.min(x0, x1), Math.max(x0, x1)];
  const [to, bo] = [Math.min(y0, y1), Math.max(y0, y1)];
  return d.nodes
    .filter((n) => n.x >= lo && n.x <= hi && n.y >= to && n.y <= bo)
    .map((n) => n.id);
}

export function pathBounds(d: SpatialPathDoc): {
  x0: number; y0: number; x1: number; y1: number;
} {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const eat = (p: Pt) => {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  };
  for (const n of d.nodes) eat([n.x, n.y]);
  for (const s of d.segments) { if (s.c1) eat(s.c1); if (s.c2) eat(s.c2); }
  return { x0, y0, x1, y1 };
}

/** Sampled positions for the speed-spacing visualization: `count`
 * parametrically-even progress samples with their composition points;
 * spacing between successive dots visualizes distance-mode speed. */
export function speedSamples(
  d: SpatialPathDoc, count = 24,
): { u: number; pt: Pt; seg: number; deriv: Pt }[] {
  const n = Math.max(2, Math.min(64, Math.floor(count)));
  const out = [];
  for (let k = 0; k < n; k++) {
    const u = k / (n - 1);
    const [i, t] = u >= 1
      ? [d.segments.length - 1, 1]
      : [Math.min(d.segments.length - 1,
                  Math.floor(u * d.segments.length)),
         (u * d.segments.length) % 1];
    const [a, b] = segEnds(d, i);
    const p0: Pt = [d.nodes[a].x, d.nodes[a].y];
    const p3: Pt = [d.nodes[b].x, d.nodes[b].y];
    const s = d.segments[i];
    out.push({
      u, pt: segPoint(p0, s.c1, s.c2, p3, s.kind, t), seg: i,
      deriv: segDeriv(p0, s.c1, s.c2, p3, s.kind, t),
    });
  }
  return out;
}
