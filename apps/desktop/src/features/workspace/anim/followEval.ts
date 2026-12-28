/**
 * AVEP-3-I4 — canonical camera-follow engine (camerafollow/v1),
 * TypeScript mirror.
 *
 * The authoritative implementation is backend/app/domain/camera_follow.py
 * — this file mirrors it exactly: the same versioned spec, the same
 * composition order (target resolution → bounded-history temporal
 * filters → path constraint → framing offset → authored compose →
 * manual override), the same bounded deterministic reconstruction
 * (a pure function of spec + resolved sequences + frame — identical
 * under sequential playback, direct seek, reverse, random order,
 * repeated evaluation, scrubbing and cache eviction), and the same
 * finite resource bounds.
 *
 * A follow is evaluated on KNOWN AUTHORED TARGETS — timeline clip
 * identities whose comp-space anchor/bounds resolve through the
 * unchanged animation + spatial authorities (the caller injects
 * resolveTarget). No visual inference; a character name is never a
 * target. An unavailable target is never a valid origin coordinate:
 * fallback "hold" reuses the last-seen position inside the bounded
 * window; "refuse" reports status "refused".
 *
 * Tolerances: the animation contract's own — absolute 1e-6, relative
 * 1e-9. Bounded path projection (256 samples + fixed golden-section
 * refinement) declares a separately justified geometric tolerance —
 * never a looser authoring tolerance.
 */

import { pointAt, type SpatialPathDoc } from "./spatialEval";
import type { CameraFollowSpec, FollowEvalResult, FollowTarget }
  from "../../../api/types";

export const CONTRACT = "camerafollow/v1";
export const SCHEMA_VERSION = 1;

export const ABS_TOL = 1e-6;
export const REL_TOL = 1e-9;

export const MODES = ["locked", "smooth", "lead", "lag", "dead_zone",
                      "custom"] as const;
export const AXES = ["both", "x", "y"] as const;
export const FALLBACKS = ["hold", "refuse"] as const;
export const TARGET_KINDS = ["clip"] as const;
export const TARGET_ANCHORS = ["center", "top", "bottom", "left",
                               "right"] as const;
export const PATH_CONSTRAINT_MODES = ["project", "offset"] as const;

export const FOLLOW_MAX_TARGETS = 64;
export const FOLLOW_MAX_SPEC_BYTES = 16384;
export const HISTORY_MAX_FRAMES = 4096;
export const FOLLOW_EVAL_LIMIT = 8192;
export const PATH_PROJ_SAMPLES = 256;
export const PATH_PROJ_REFINE_ITERS = 48;
export const LEAD_LAG_MAX = 1 << 20;
export const TAU_MAX_SECONDS = 3600.0;
export const COORD_BOUND = 1.0e6;

export class FollowError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "FollowError";
  }
}
function fail(msg: string): never { throw new FollowError(msg); }

const finite = (v: unknown, name: string, lo?: number,
                hi?: number): number => {
  if (typeof v !== "number" || typeof v === "boolean") {
    fail(`${name}: value must be a number`);
  }
  const f = v as number;
  if (!Number.isFinite(f)) fail(`${name}: value must be finite`);
  if (lo !== undefined && f < lo) fail(`${name} ${f} below minimum ${lo}`);
  if (hi !== undefined && f > hi) fail(`${name} ${f} above maximum ${hi}`);
  return f;
};

const boolOf = (v: unknown, name: string): boolean => {
  if (typeof v !== "boolean") fail(`${name} must be a boolean`);
  return v;
};

const enumOf = <T extends string>(v: unknown, name: string,
                                  allowed: readonly T[]): T => {
  if (!allowed.includes(v as T)) {
    fail(`${name} must be one of ${allowed.join(", ")}`);
  }
  return v as T;
};

/* ── spec validation (mirrors camera_follow.validate_spec) ────────── */

const SPEC_DEFAULT_KEYS = ["version", "mode", "targets", "anchor",
                          "offset", "axes", "smoothing", "temporal",
                          "dead_zone", "framing", "path", "override",
                          "fallback"];

function group(state: Record<string, unknown>, name: string,
               keys: string[]): Record<string, unknown> {
  let v = state[name];
  if (v === null || v === undefined) v = {};
  if (typeof v !== "object" || Array.isArray(v)) {
    fail(`${name} must be an object`);
  }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) {
      fail(`${name}: unknown field(s) ${k}`);
    }
  }
  return o;
}

function validateTargets(raw: unknown): FollowTarget[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) fail("targets must be an array");
  if (raw.length > FOLLOW_MAX_TARGETS) {
    fail(`at most ${FOLLOW_MAX_TARGETS} follow targets`);
  }
  const out: FollowTarget[] = [];
  const seen = new Set<string>();
  raw.forEach((t, i) => {
    if (t === null || typeof t !== "object" || Array.isArray(t)) {
      fail(`targets[${i}] must be an object`);
    }
    const o = t as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (!["kind", "clip_id", "weight", "anchor"].includes(k)) {
        fail(`targets[${i}]: unknown field(s) ${k}`);
      }
    }
    const kind = enumOf(o.kind ?? "clip", `targets[${i}].kind`,
                        TARGET_KINDS);
    const cid = o.clip_id;
    if (typeof cid !== "string" || !cid) {
      fail(`targets[${i}].clip_id must be a non-empty string`);
    }
    if (cid.length > 80) fail(`targets[${i}].clip_id is too long`);
    if (seen.has(cid)) {
      fail(`targets[${i}]: duplicate clip_id '${cid}'`);
    }
    seen.add(cid);
    out.push({ kind, clip_id: cid,
               weight: finite(o.weight ?? 1.0, `targets[${i}].weight`,
                              1e-9, 1e6),
               anchor: enumOf(o.anchor ?? "center",
                              `targets[${i}].anchor`, TARGET_ANCHORS) });
  });
  return out;
}

/** Structural + semantic validation of camerafollow/v1 — returns the
 * normalized spec; malformed, nonfinite, out-of-bounds or
 * mode-contradicting state refuses, never silently normalized. */
export function validateSpec(state: unknown): CameraFollowSpec {
  if (state === null || typeof state !== "object"
      || Array.isArray(state)) {
    fail("follow spec must be an object");
  }
  const o = state as Record<string, unknown>;
  if (o.version !== SCHEMA_VERSION) {
    fail(`unsupported follow spec version ${String(o.version)}`);
  }
  for (const k of Object.keys(o)) {
    if (!SPEC_DEFAULT_KEYS.includes(k)) {
      fail(`follow spec: unknown field(s) ${k}`);
    }
  }
  const mode = enumOf(o.mode ?? "locked", "mode", MODES);
  const targets = validateTargets(o.targets);
  const anchorIn = group(o, "anchor", ["u", "v"]);
  const anchor = { u: finite(anchorIn.u ?? 0.5, "anchor.u", 0.0, 1.0),
                   v: finite(anchorIn.v ?? 0.5, "anchor.v", 0.0, 1.0) };
  const offsetIn = group(o, "offset", ["x", "y"]);
  const offset = {
    x: finite(offsetIn.x ?? 0.0, "offset.x", -COORD_BOUND, COORD_BOUND),
    y: finite(offsetIn.y ?? 0.0, "offset.y", -COORD_BOUND, COORD_BOUND) };
  const axes = enumOf(o.axes ?? "both", "axes", AXES);
  const smIn = group(o, "smoothing", ["tau_seconds"]);
  const smoothing = { tau_seconds: finite(
    smIn.tau_seconds ?? 0.0, "smoothing.tau_seconds",
    0.0, TAU_MAX_SECONDS) };
  const tpIn = group(o, "temporal", ["lead_frames", "lag_frames"]);
  const temporal = { lead_frames: 0, lag_frames: 0 };
  for (const k of ["lead_frames", "lag_frames"] as const) {
    const v = tpIn[k] ?? 0;
    if (typeof v !== "number" || !Number.isInteger(v)) {
      fail(`temporal.${k} must be an integer`);
    }
    if (v < 0 || v > LEAD_LAG_MAX) {
      fail(`temporal.${k} ${v} outside [0, ${LEAD_LAG_MAX}]`);
    }
    temporal[k] = v;
  }
  if (temporal.lead_frames && temporal.lag_frames) {
    fail("temporal: lead and lag are mutually exclusive");
  }
  const dzIn = group(o, "dead_zone", ["w", "h"]);
  const deadZone = { w: finite(dzIn.w ?? 0.0, "dead_zone.w", 0.0, 1.0),
                     h: finite(dzIn.h ?? 0.0, "dead_zone.h", 0.0, 1.0) };
  const frIn = group(o, "framing", ["adaptive_zoom", "margin",
                                    "min_zoom", "max_zoom",
                                    "zoom_tau_seconds"]);
  const zlo = frIn.min_zoom === null || frIn.min_zoom === undefined
    ? null : finite(frIn.min_zoom, "framing.min_zoom", 1.0e-4, 1.0e4);
  const zhi = frIn.max_zoom === null || frIn.max_zoom === undefined
    ? null : finite(frIn.max_zoom, "framing.max_zoom", 1.0e-4, 1.0e4);
  if (zlo !== null && zhi !== null && zlo > zhi) {
    fail("framing.min_zoom must not exceed framing.max_zoom");
  }
  const framing = {
    adaptive_zoom: boolOf(frIn.adaptive_zoom ?? false,
                          "framing.adaptive_zoom"),
    margin: finite(frIn.margin ?? 0.0, "framing.margin",
                   0.0, COORD_BOUND),
    min_zoom: zlo, max_zoom: zhi,
    zoom_tau_seconds: finite(frIn.zoom_tau_seconds ?? 0.0,
                             "framing.zoom_tau_seconds",
                             0.0, TAU_MAX_SECONDS) };
  const pIn = group(o, "path", ["path_id", "mode", "offset_x",
                                "offset_y"]);
  const pid = pIn.path_id ?? null;
  if (pid !== null && (typeof pid !== "string" || !pid
                       || (pid as string).length > 80)) {
    fail("path.path_id must be a non-empty string or null");
  }
  const path = {
    path_id: pid as string | null,
    mode: enumOf(pIn.mode ?? "project", "path.mode",
                 PATH_CONSTRAINT_MODES),
    offset_x: finite(pIn.offset_x ?? 0.0, "path.offset_x",
                     -COORD_BOUND, COORD_BOUND),
    offset_y: finite(pIn.offset_y ?? 0.0, "path.offset_y",
                     -COORD_BOUND, COORD_BOUND) };
  if (path.mode === "project" && (path.offset_x || path.offset_y)) {
    fail("path.mode 'project' takes no offset — use 'offset'");
  }
  const ovIn = group(o, "override", ["enabled", "dx", "dy",
                                     "zoom_scale"]);
  const override = {
    enabled: boolOf(ovIn.enabled ?? false, "override.enabled"),
    dx: finite(ovIn.dx ?? 0.0, "override.dx", -COORD_BOUND, COORD_BOUND),
    dy: finite(ovIn.dy ?? 0.0, "override.dy", -COORD_BOUND, COORD_BOUND),
    zoom_scale: finite(ovIn.zoom_scale ?? 1.0, "override.zoom_scale",
                       1.0e-4, 1.0e4) };
  const fallback = enumOf(o.fallback ?? "hold", "fallback", FALLBACKS);

  // Mode coherence — named modes are canonical parameter families.
  const tau = smoothing.tau_seconds;
  const dzOn = deadZone.w > 0.0 || deadZone.h > 0.0;
  if (mode === "locked"
      && (tau || temporal.lead_frames || temporal.lag_frames || dzOn)) {
    fail("mode 'locked' takes no smoothing, lead/lag or dead zone");
  }
  if (mode === "smooth" && (tau === 0.0 || dzOn)) {
    fail("mode 'smooth' requires tau_seconds > 0 and no dead zone");
  }
  if (mode === "lead" && (temporal.lead_frames === 0
                         || temporal.lag_frames)) {
    fail("mode 'lead' requires lead_frames > 0 (and no lag)");
  }
  if (mode === "lag" && (temporal.lag_frames === 0
                        || temporal.lead_frames)) {
    fail("mode 'lag' requires lag_frames > 0 (and no lead)");
  }
  if (mode === "dead_zone" && !dzOn) {
    fail("mode 'dead_zone' requires dead_zone.w or .h > 0");
  }
  return { version: SCHEMA_VERSION, mode, targets, anchor, offset,
           axes, smoothing, temporal, dead_zone: deadZone, framing,
           path, override, fallback };
}

export function emptySpec(): CameraFollowSpec {
  return validateSpec({ version: SCHEMA_VERSION });
}

/* ── evaluation (mirrors camera_follow.eval_follow) ───────────────── */

/** The injected target authority — identical shape to the backend's
 * resolve_target: an authored clip's comp-space anchor point and
 * axis-aligned bounds, or a deterministic unavailability record. */
export interface ResolvedTargetPt {
  available: boolean;
  reason: string | null;
  x: number | null;
  y: number | null;
  bounds: [number, number, number, number] | null;
}
export type ResolveFn = (clipId: string, tlFrame: number)
  => ResolvedTargetPt;
export type AuthoredFn = (tlFrame: number) => Record<string, number>;

const ANCHOR_FRAC: Record<string, [number, number]> = {
  center: [0.5, 0.5], top: [0.5, 0.0], bottom: [0.5, 1.0],
  left: [0.0, 0.5], right: [1.0, 0.5] };

function anchorPoint(x: number, y: number,
                     b: [number, number, number, number] | null,
                     anchor: string): [number, number] {
  if (b === null) return [x, y];
  const [fu, fv] = ANCHOR_FRAC[anchor] ?? ANCHOR_FRAC.center;
  return [b[0] + fu * (b[2] - b[0]), b[1] + fv * (b[3] - b[1])];
}

function emaWindow(tauSeconds: number, fps: number): [number, number] {
  if (tauSeconds <= 0.0 || fps <= 0.0) return [0, 1.0];
  const alpha = 1.0 - Math.exp(-1.0 / (tauSeconds * fps));
  if (alpha >= 1.0) return [0, alpha];
  const need = Math.ceil(Math.log(1e-9) / Math.log(1.0 - alpha));
  return [Math.min(need, HISTORY_MAX_FRAMES), alpha];
}

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

/** Bounded deterministic nearest-point projection — PATH_PROJ_SAMPLES
 * uniform parametric samples + fixed-iteration golden-section
 * refinement on the best cell. Geometry is read-only. */
function projectOntoPath(doc: SpatialPathDoc, pt: [number, number])
    : [number, number, number] {
  const n = PATH_PROJ_SAMPLES;
  let bestU = 0.0, bestD2 = Infinity;
  for (let k = 0; k < n; k++) {
    const u = k / (n - 1);
    const p = pointAt(doc, u, "parametric");
    const d2 = (p[0] - pt[0]) ** 2 + (p[1] - pt[1]) ** 2;
    if (d2 < bestD2) { bestU = u; bestD2 = d2; }
  }
  const step = 1.0 / (n - 1);
  let lo = Math.max(0.0, bestU - step), hi = Math.min(1.0, bestU + step);
  const invPhi = (Math.sqrt(5.0) - 1.0) / 2.0;
  for (let k = 0; k < PATH_PROJ_REFINE_ITERS; k++) {
    if (hi - lo <= 1e-12) break;
    const c = hi - invPhi * (hi - lo);
    const d = lo + invPhi * (hi - lo);
    const pc = pointAt(doc, c, "parametric");
    const pd = pointAt(doc, d, "parametric");
    const dc = (pc[0] - pt[0]) ** 2 + (pc[1] - pt[1]) ** 2;
    const dd = (pd[0] - pt[0]) ** 2 + (pd[1] - pt[1]) ** 2;
    if (dc < dd) hi = d; else lo = c;
  }
  const u = (lo + hi) / 2.0;
  const p = pointAt(doc, u, "parametric");
  return [p[0], p[1], u];
}

/** The canonical follow evaluation at one timeline frame — see the
 * backend contract docstring for the exact composition order. */
export function evalFollow(
    spec: CameraFollowSpec, tlFrame: number, opts: {
      resolveTarget: ResolveFn;
      evalAuthored: AuthoredFn;
      compW: number; compH: number; fps: number;
      pathDoc?: SpatialPathDoc | null;
    }): FollowEvalResult {
  const { resolveTarget, evalAuthored, compW, compH, fps } = opts;
  const pathDoc = opts.pathDoc ?? null;
  const mode = spec.mode;
  const targets = spec.targets;
  const anchor = spec.anchor;
  const offset = spec.offset;
  const axes = spec.axes;
  const tau = spec.smoothing.tau_seconds;
  const lead = spec.temporal.lead_frames;
  const lag = spec.temporal.lag_frames;
  const dz = spec.dead_zone;
  const framing = spec.framing;
  const pathc = spec.path;
  const override = spec.override;
  const fallback = spec.fallback;
  const nTargets = targets.length;
  const notes: string[] = [];

  // Bounded reconstruction window — latch semantics (dead-zone, hold
  // fallback) and EMA filters reconstruct over HISTORY_MAX_FRAMES /
  // the EMA convergence horizon, never from frame 0 of an arbitrary
  // timeline.
  const [winEma, alpha] = emaWindow(tau, fps);
  const [winZ, zalpha] = emaWindow(
    framing.adaptive_zoom ? framing.zoom_tau_seconds : 0.0, fps);
  const dzActive = dz.w > 0.0 || dz.h > 0.0;
  let window = 0;
  if (dzActive || (fallback === "hold" && nTargets)) {
    window = HISTORY_MAX_FRAMES;
  }
  window = Math.max(window, winEma, winZ);
  const perFrame = Math.max(1, nTargets + 1);
  const maxWindow = Math.floor(FOLLOW_EVAL_LIMIT / perFrame);
  const truncated = window > maxWindow;
  window = Math.min(window, maxWindow);
  const work = (window + 1) * perFrame;
  let residual: number | null = null;
  if (tau > 0 && !truncated) {
    residual = (1.0 - alpha) ** winEma;
  } else if (tau > 0 && truncated) {
    residual = (1.0 - alpha) ** window;
    notes.push("history window truncated by the work bound — " +
               `EMA residual ≤ ${residual.toExponential(3)} of target range`);
  } else if (truncated) {
    notes.push("history window truncated by the work bound");
  }

  const shift = mode === "lead" ? lead : (mode === "lag" ? -lag : 0);
  const t0 = tlFrame - window;
  const da: [number, number] = [(anchor.u - 0.5) * compW,
                                (anchor.v - 0.5) * compH];
  const dseq: ([number, number] | null)[] = [];
  const zseq: (number | null)[] = [];
  const lastSeen = new Map<string,
    [number, number, [number, number, number, number] | null]>();
  const missingIds: string[] = [];
  let pointOnly = true;
  const perTargetLast: FollowEvalResult["targets"] = [];

  for (let i = t0; i <= tlFrame; i++) {
    const tSample = i + shift;
    const pts: [number, number][] = [];
    const wts: number[] = [];
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    let hasB = false;
    const missingHere: string[] = [];
    for (const trg of targets) {
      let r = resolveTarget(trg.clip_id, tSample);
      if (i === tlFrame) {
        perTargetLast.push({
          clip_id: trg.clip_id, weight: trg.weight,
          anchor: trg.anchor, x: r.x, y: r.y,
          available: r.available ?? false, reason: r.reason,
          bounds: r.bounds ?? null });
      }
      if (r.available) {
        lastSeen.set(trg.clip_id, [r.x as number, r.y as number,
                                   r.bounds ?? null]);
      } else if (fallback === "refuse") {
        missingHere.push(trg.clip_id);
        continue;
      } else {
        const h = lastSeen.get(trg.clip_id);
        if (h === undefined) {
          missingHere.push(trg.clip_id);
          continue;
        }
        r = { available: true, reason: null, x: h[0], y: h[1],
              bounds: h[2] };
      }
      const b = r.bounds ?? null;
      pts.push(anchorPoint(r.x as number, r.y as number, b,
                           trg.anchor));
      wts.push(trg.weight);
      if (b !== null) {
        pointOnly = false;
        hasB = true;
        bx0 = Math.min(bx0, b[0]); by0 = Math.min(by0, b[1]);
        bx1 = Math.max(bx1, b[2]); by1 = Math.max(by1, b[3]);
      }
    }
    if (!pts.length || (fallback === "refuse" && missingHere.length)) {
      dseq.push(null);
      zseq.push(null);
      missingIds.push(...missingHere);
      continue;
    }
    const sw = wts.reduce((a, b) => a + b, 0.0);
    let tx = 0.0, ty = 0.0;
    pts.forEach((p, j) => { tx += p[0] * wts[j]; ty += p[1] * wts[j]; });
    tx /= sw; ty /= sw;
    const a = evalAuthored(i);
    const ax = a.anchor_x ?? 0.0, ay = a.anchor_y ?? 0.0;
    const zI = a.zoom ?? 1.0;
    const th = (a.rotation_deg ?? 0.0) * Math.PI / 180.0;
    const ct = Math.cos(th), st = Math.sin(th);
    // L = T − a + R(θ)(a − Δa/z) — solving screen(T) = C + Δa.
    const gx = ax - da[0] / zI, gy = ay - da[1] / zI;
    dseq.push([tx - ax + (ct * gx - st * gy),
               ty - ay + (st * gx + ct * gy)]);
    if (framing.adaptive_zoom && hasB) {
      const bw = (bx1 - bx0) + 2.0 * framing.margin;
      const bh = (by1 - by0) + 2.0 * framing.margin;
      const zRaw = Math.min(bw > 0 ? compW / bw : 1e4,
                            bh > 0 ? compH / bh : 1e4);
      const zLo = framing.min_zoom ?? 1.0e-4;
      const zHi = framing.max_zoom ?? 1.0e4;
      zseq.push(clamp(zRaw, zLo, zHi));
    } else {
      zseq.push(null);
    }
  }

  if (framing.adaptive_zoom && pointOnly) {
    notes.push("adaptive zoom inert — targets carry no " +
               "authoritative bounds (point-only framing; no " +
               "full-body containment claim)");
  }
  if (missingIds.length) {
    notes.push("unresolved target(s) in window: " +
               [...new Set(missingIds)].sort().join(", "));
  }

  if (dseq[window] === null || dseq[window] === undefined) {
    if (fallback === "refuse") {
      return { status: "refused",
               reason: "a required follow target does not resolve at "
                       + "this frame",
               offset: [0.0, 0.0], zoom: null, look_at: null,
               params: null, targets: perTargetLast, path: null,
               diagnostics: { window, work, truncated, residual,
                              notes } };
    }
    return { status: "unavailable", offset: [0.0, 0.0], zoom: null,
             look_at: null, params: null, targets: perTargetLast,
             path: null,
             diagnostics: { window, work, truncated, residual,
                            notes } };
  }

  // Temporal filters on the D_raw sequence: dead-zone gating, then
  // EMA smoothing — reconstructed identically every call.
  const dfilt: ([number, number] | null)[] = [...dseq];
  if (dzActive) {
    const hw = dz.w * compW / 2.0, hh = dz.h * compH / 2.0;
    let cur: [number, number] | null = null;
    for (let k = 0; k < dfilt.length; k++) {
      const d = dfilt[k];
      if (d === null) continue;
      if (cur === null) { cur = d; dfilt[k] = d; continue; }
      const zx0 = cur[0] - hw, zy0 = cur[1] - hh;
      const zx1 = cur[0] + hw, zy1 = cur[1] + hh;
      if (zx0 <= d[0] && d[0] <= zx1 && zy0 <= d[1] && d[1] <= zy1) {
        dfilt[k] = cur;
        continue;
      }
      const cx = clamp(d[0], zx0, zx1), cy = clamp(d[1], zy0, zy1);
      cur = [d[0] + cur[0] - cx, d[1] + cur[1] - cy];
      dfilt[k] = cur;
    }
  }
  if (tau > 0.0) {
    let cur: [number, number] | null = null;
    for (let k = 0; k < dfilt.length; k++) {
      const d = dfilt[k];
      if (d === null) continue;
      cur = cur === null ? d
        : [cur[0] + alpha * (d[0] - cur[0]),
           cur[1] + alpha * (d[1] - cur[1])];
      dfilt[k] = cur;
    }
  }
  let D = dfilt[window] as [number, number];

  // Adaptive zoom smoothing over the same window.
  let zFollow: number | null = null;
  if (framing.adaptive_zoom) {
    let zc: number | null = null;
    for (let k = 0; k < zseq.length; k++) {
      const zv = zseq[k];
      if (zv === null) continue;
      zc = zc === null ? zv : zc + zalpha * (zv - zc);
      zseq[k] = zc;
    }
    zFollow = zc;
  }

  // Path constraint: bounded nearest-point projection.
  let pathEv: FollowEvalResult["path"] = null;
  if (pathc.path_id && pathDoc) {
    const proj = projectOntoPath(pathDoc, D);
    D = [proj[0] + pathc.offset_x, proj[1] + pathc.offset_y];
    pathEv = { u: proj[2], x: proj[0], y: proj[1],
               path_id: pathc.path_id };
  } else if (pathc.path_id) {
    notes.push("path constraint inert — bound path did not resolve");
  }

  // Framing offset.
  D = [D[0] + offset.x, D[1] + offset.y];

  // Composition (order 4 + 5): authored camera params compose
  // additively; the manual override rides last, non-destructively.
  const aT = evalAuthored(tlFrame);
  let ox = D[0] - compW / 2.0, oy = D[1] - compH / 2.0;
  if (axes === "x") oy = 0.0;
  else if (axes === "y") ox = 0.0;
  const ov = override;
  const cx = ox + (aT.cx ?? 0.0) + (ov.enabled ? ov.dx : 0.0);
  const cy = oy + (aT.cy ?? 0.0) + (ov.enabled ? ov.dy : 0.0);
  const zs = ov.enabled ? ov.zoom_scale : 1.0;
  const zoom = (zFollow ?? (aT.zoom ?? 1.0)) * zs;
  return { status: "resolved", offset: [ox, oy], zoom: zFollow,
           look_at: [D[0], D[1]],
           params: { cx, cy, zoom,
                     rotation_deg: aT.rotation_deg ?? 0.0,
                     anchor_x: aT.anchor_x ?? 0.0,
                     anchor_y: aT.anchor_y ?? 0.0 },
           targets: perTargetLast, path: pathEv,
           diagnostics: { window, work, truncated, residual, notes } };
}
