/** AVEP-3-I2 — reusable path templates and guided recipes.
 *
 * `spatialtemplate/v1` — a versioned recipe envelope. Built-ins are
 * parametric generators that emit ordinary spatialpath/v1 geometry in
 * composition coordinates; user captures normalize an existing path's
 * geometry into a unit-box recipe that can be re-placed/scaled.
 * Instantiation always produces a NEW path with independent identity
 * (governed spatial.path.create) — never implicit replacement of
 * existing bindings or animation. User captures are durable governed
 * entities: spatialtemplate/v1 rows mutated through the
 * spatial.template.* commands (backup + project-duplication safe).
 * Built-ins remain frontend generators, never rows.
 */

import type {
  SpatialPathGeometry, SpatialTemplateDoc, SpatialTemplateRow,
} from "../../../../api/types";
import { finalize } from "./pathGeom";
import { parsePathGeometry, type Pt, type SpatialPathDoc } from "../spatialEval";

export const TEMPLATE_CONTRACT = "spatialtemplate/v1";

export type BuiltInId =
  | "entrance" | "exit" | "curved_entrance" | "arc"
  | "s_curve" | "orbit" | "sweep";
export const BUILTIN_IDS: readonly BuiltInId[] = [
  "entrance", "exit", "curved_entrance", "arc",
  "s_curve", "orbit", "sweep",
] as const;

export interface TemplateParams {
  /** placement direction — entrance direction or sweep heading. */
  direction: "left" | "right" | "top" | "bottom";
  /** composition box the path is placed into. */
  compW: number; compH: number;
  /** linear or curved shape (entrance/exit/sweep default linear or
   * curved per template). */
  closed?: boolean;
}

export interface BuiltInSpec {
  id: BuiltInId;
  label: string;
  summary: string;
}

export const BUILTINS: readonly BuiltInSpec[] = [
  { id: "entrance", label: "Straight entrance",
    summary: "Straight line from off-edge to the composition centre" },
  { id: "exit", label: "Straight exit",
    summary: "Straight line from the composition centre off-edge" },
  { id: "curved_entrance", label: "Curved entrance",
    summary: "Smooth cubic arc easing from off-edge into the centre" },
  { id: "arc", label: "Arc",
    summary: "Single cubic arc across the composition" },
  { id: "s_curve", label: "S-curve",
    summary: "Two-arc S traversal through the composition" },
  { id: "orbit", label: "Orbit / closed loop",
    summary: "Closed cubic loop centred on the composition" },
  { id: "sweep", label: "Directional sweep",
    summary: "Straight traverse across the composition in a direction" },
];

const dirVec = (d: TemplateParams["direction"]): Pt =>
  d === "left" ? [-1, 0] : d === "right" ? [1, 0]
  : d === "top" ? [0, -1] : [0, 1];

let segCounter = 0;
const sid = () => `s${++segCounter}`;

/** Build the built-in's geometry inside the composition box. Margin =
 * 20% off-edge so entrances/exits visibly start outside the frame. */
export function builtinGeometry(
  id: BuiltInId, p: TemplateParams,
): SpatialPathGeometry {
  const [dx, dy] = dirVec(p.direction);
  const cx = p.compW / 2, cy = p.compH / 2;
  const margin = Math.max(p.compW, p.compH) * 0.2;
  const pt = (x: number, y: number): { id: string; x: number; y: number } =>
    ({ id: `n${segCounter + 1}`, x, y });
  segCounter = 0;
  const nodes: SpatialPathGeometry["nodes"] = [];
  const segments: SpatialPathGeometry["segments"] = [];
  const N = (x: number, y: number) => {
    nodes.push(pt(x, y)); return nodes[nodes.length - 1];
  };
  const L = () => segments.push({ id: sid(), kind: "linear" });
  const C = (c1: Pt, c2: Pt) =>
    segments.push({ id: sid(), kind: "cubic",
                    c1: { x: c1[0], y: c1[1] }, c2: { x: c2[0], y: c2[1] } });
  switch (id) {
    case "entrance": {
      N(cx - dx * (cx + margin), cy - dy * (cy + margin));
      N(cx, cy);
      L();
      break;
    }
    case "exit": {
      N(cx, cy);
      N(cx + dx * (cx + margin), cy + dy * (cy + margin));
      L();
      break;
    }
    case "curved_entrance": {
      const a = N(cx - dx * (cx + margin), cy - dy * (cy + margin));
      const b = N(cx, cy);
      const c1: Pt = [a.x + dx * margin * 0.5,
                      a.y + dy * margin * 0.5 - (dx !== 0 ? margin * 0.3 : 0)];
      const c2: Pt = [b.x - dx * margin * 0.5,
                      b.y - dy * margin * 0.5];
      C(c1, c2);
      break;
    }
    case "arc": {
      const horizontal = dx !== 0;
      const a = N(horizontal ? cx - dx * cx : cx,
                  horizontal ? cy : cy - dy * cy);
      const b = N(horizontal ? cx + dx * cx : cx,
                  horizontal ? cy : cy + dy * cy);
      // 60%-height bow perpendicular to the heading.
      const bow = (horizontal ? p.compH : p.compW) * 0.3;
      const c1: Pt = [a.x + dx * (horizontal ? cx * 0.66 : 0) + (horizontal ? 0 : bow),
                      a.y + dy * (horizontal ? 0 : cy * 0.66) - (horizontal ? bow : 0)];
      const c2: Pt = [b.x - dx * (horizontal ? cx * 0.66 : 0) + (horizontal ? 0 : bow),
                      b.y - dy * (horizontal ? 0 : cy * 0.66) - (horizontal ? bow : 0)];
      C(c1, c2);
      break;
    }
    case "s_curve": {
      const horizontal = dx !== 0;
      const a = N(horizontal ? cx - dx * cx : cx,
                  horizontal ? cy : cy - dy * cy);
      const m = N(cx, cy);
      const b = N(horizontal ? cx + dx * cx : cx,
                  horizontal ? cy : cy + dy * cy);
      const amp = (horizontal ? p.compH : p.compW) * 0.18;
      const px = horizontal ? 0 : amp, py = horizontal ? amp : 0;
      C([a.x + dx * (horizontal ? cx * 0.7 : 0) + px,
         a.y + dy * (horizontal ? 0 : cy * 0.7) + py],
        [m.x - dx * (horizontal ? cx * 0.3 : 0) + px,
         m.y - dy * (horizontal ? 0 : cy * 0.3) + py]);
      C([m.x + dx * (horizontal ? cx * 0.3 : 0) - px,
         m.y + dy * (horizontal ? 0 : cy * 0.3) - py],
        [b.x - dx * (horizontal ? cx * 0.7 : 0) - px,
         b.y - dy * (horizontal ? 0 : cy * 0.7) - py]);
      break;
    }
    case "orbit": {
      const rx = p.compW * 0.25, ry = p.compH * 0.25;
      // 4-node circle approximation (cubic, κ = 4/3·tan(π/8) ≈ 0.5523).
      const k = 0.5523;
      const pts: Pt[] = [
        [cx + rx, cy], [cx, cy - ry], [cx - rx, cy], [cx, cy + ry]];
      for (const q of pts) N(q[0], q[1]);
      for (let i = 0; i < 4; i++) {
        const a = pts[i], b = pts[(i + 1) % 4];
        const mx = (a[0] + b[0]) / 2 - cx, my = (a[1] + b[1]) / 2 - cy;
        const ml = Math.hypot(mx, my) || 1;
        const tx = (b[1] - a[1]) * k / 2, ty = -(b[0] - a[0]) * k / 2;
        void ml;
        C([a[0] + tx, a[1] + ty], [b[0] - tx, b[1] - ty]);
      }
      break;
    }
    case "sweep": {
      N(dx > 0 ? 0 : dx < 0 ? p.compW : cx,
        dy > 0 ? 0 : dy < 0 ? p.compH : cy);
      N(dx > 0 ? p.compW : dx < 0 ? 0 : cx,
        dy > 0 ? p.compH : dy < 0 ? 0 : cy);
      L();
      break;
    }
  }
  // Node ids must be stable + unique — assign after building.
  nodes.forEach((n, i) => { n.id = `n${i + 1}`; });
  return { version: 1, closed: id === "orbit", nodes, segments };
}

/* ── user template capture / reuse ───────────────────────────────── */

/** The recipe document persisted inside a durable template row.
 * Re-exported so call sites stay on the domain type. */
export type TemplateDoc = SpatialTemplateDoc;
export type TemplateRow = SpatialTemplateRow;

export const normalizeTemplate = (
  doc: SpatialPathDoc, name: string, fromPathId: string,
): TemplateDoc => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const pts: Pt[] = [];
  const eat = (p: Pt) => {
    pts.push(p);
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  };
  for (const n of doc.nodes) eat([n.x, n.y]);
  for (const s of doc.segments) { if (s.c1) eat(s.c1); if (s.c2) eat(s.c2); }
  const w = Math.max(x1 - x0, 1e-9), h = Math.max(y1 - y0, 1e-9);
  const sc = Math.max(w, h);               // uniform scale, aspect kept
  const norm = (p: Pt): Pt => [(p[0] - x0) / sc, (p[1] - y0) / sc];
  let cursor = 0;
  const nodePts = doc.nodes.map(() => norm(pts[cursor++]));
  return {
    version: 1, name, created_from: fromPathId,
    closed: doc.closed, nodes: nodePts.map((p) => ({ x: p[0], y: p[1] })),
    segments: doc.segments.map((s) => ({
      kind: s.kind,
      ...(s.kind === "cubic"
        ? { c1: norm(s.c1!), c2: norm(s.c2!) } : {}),
    })),
  };
};

/** Instantiate a captured template into a target box; optional
 * direction flips horizontally (left) or vertically (top). */
export function instantiateTemplate(
  t: TemplateDoc, box: { x: number; y: number; w: number; h: number },
  flip: { x?: boolean; y?: boolean } = {},
): SpatialPathGeometry {
  const map = (n: { x: number; y: number }): Pt => [
    box.x + (flip.x ? 1 - n.x : n.x) * box.w,
    box.y + (flip.y ? 1 - n.y : n.y) * box.h,
  ];
  const nodes = t.nodes.map((n, i) => {
    const [x, y] = map(n);
    return { id: `n${i + 1}`, x, y };
  });
  const segments = t.segments.map((s, i) => ({
    id: `s${i + 1}`, kind: s.kind,
    ...(s.kind === "cubic"
      ? (() => {
          const c1 = map({ x: s.c1![0], y: s.c1![1] });
          const c2 = map({ x: s.c2![0], y: s.c2![1] });
          return { c1: { x: c1[0], y: c1[1] }, c2: { x: c2[0], y: c2[1] } };
        })()
      : {}),
  }));
  return { version: 1, closed: t.closed, nodes, segments };
}

/* ── durable user template store ───────────────────────────────────
 * User captures are governed backend entities (spatialtemplate/v1
 * rows) — created/updated/deleted through the spatial.template.*
 * command path and read back via GET /spatial-templates. Templates
 * ride the backup package, survive project duplication and keep
 * independent row identities; nothing user-authored lives in
 * localStorage anymore.
 *
 * LEGACY: pre-R01 builds kept captures under a per-project
 * localStorage key. Those entries are never silently migrated or
 * dropped — `loadLegacyTemplates` surfaces them so the editor can
 * offer an explicit "save to library" / "discard" choice per item. */

export interface LegacyTemplate {
  version: string;
  name: string;
  created_from: string;
  closed: boolean;
  nodes: { x: number; y: number }[];
  segments: { kind: "linear" | "cubic"; c1?: Pt; c2?: Pt }[];
}

const legacyKey = (projectId: string) =>
  `avep3i2.spatial.templates.${projectId}`;

/** Read any pre-durability localStorage captures — presentation
 * residue only; never treated as owned creative assets. */
export function loadLegacyTemplates(projectId: string): LegacyTemplate[] {
  try {
    const raw = localStorage.getItem(legacyKey(projectId));
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((t): t is LegacyTemplate =>
      t !== null && typeof t === "object" &&
      (t as LegacyTemplate).version === TEMPLATE_CONTRACT &&
      typeof (t as LegacyTemplate).name === "string");
  } catch { return []; }
}

/** Convert a legacy capture into the backend recipe document so an
 * explicit user action can persist it via spatial.template.create. */
export function legacyToDoc(t: LegacyTemplate): TemplateDoc {
  return {
    version: 1, name: t.name, created_from: t.created_from,
    closed: t.closed, nodes: t.nodes, segments: t.segments,
  };
}

/** Drop one (or all) legacy entries — only ever on an explicit user
 * action (saved-to-library or discard), never automatically. */
export function discardLegacyTemplate(
  projectId: string, name?: string,
): void {
  try {
    if (name === undefined) {
      localStorage.removeItem(legacyKey(projectId));
      return;
    }
    const next = loadLegacyTemplates(projectId)
      .filter((t) => t.name !== name);
    if (next.length)
      localStorage.setItem(legacyKey(projectId), JSON.stringify(next));
    else localStorage.removeItem(legacyKey(projectId));
  } catch { /* presentation-only */ }
}

/** Validate any emitted geometry through the canonical parser. */
export const validateGeometry = (g: SpatialPathGeometry): SpatialPathDoc =>
  finalize(parsePathGeometry(g));

/** Node-mode presentation metadata — localStorage, per path. NOT
 * authoritative geometry (the contract carries no mode field); it is
 * the editor's drag-behavior preference, disclosed as such. */
export type NodeModeMap = Record<string,
  "corner" | "smooth" | "unified" | "independent">;

const modeKey = (pathId: string) => `avep3i2.spatial.modes.${pathId}`;

export function loadNodeModes(pathId: string): NodeModeMap {
  try {
    const raw = localStorage.getItem(modeKey(pathId));
    const o = raw ? JSON.parse(raw) : null;
    return o && typeof o === "object" ? o as NodeModeMap : {};
  } catch { return {}; }
}

export function saveNodeModes(pathId: string, m: NodeModeMap): void {
  try { localStorage.setItem(modeKey(pathId), JSON.stringify(m)); }
  catch { /* presentation-only; ignore */ }
}

/** Deterministic stale-metadata invalidation (I2-QM R02): node ids
 * are recycled by the editor's `nextId`, so a deleted node's stored
 * mode could silently attach to a NEW node later issued the same id.
 * Drop every entry whose node is absent from the committed doc —
 * metadata never travels across a topology change. Returns the same
 * map (identity) when nothing was pruned. Geometry is never read or
 * altered here; modes only steer drag behavior. */
export function pruneNodeModes(
  doc: SpatialPathDoc, m: NodeModeMap,
): NodeModeMap {
  const live = new Set(doc.nodes.map((n) => n.id));
  let dropped = false;
  const out: NodeModeMap = {};
  for (const [k, v] of Object.entries(m)) {
    if (live.has(k)) out[k] = v; else dropped = true;
  }
  return dropped ? out : m;
}
