/**
 * AVEP-3-I3 — canonical 2D composition-space virtual camera,
 * TypeScript mirror.
 *
 * The authoritative implementation is backend/app/domain/camera.py —
 * this file mirrors it exactly: the same cameraspec/v1 contract, the
 * same six channel-keyed parameters (cx/cy framing-center offset in
 * comp units, zoom, rotation_deg CCW roll, anchor_x/anchor_y pivot
 * offset from the look-at), the same authored finite bounds, the same
 * shot-local frame domain evaluated through the canonical animation
 * channel machinery on the "pos_x" mechanics carrier, and the same
 * comp→screen affine
 *
 *     screen(p) = C + z·R(−θ)·(p − P) + z·(P − L)
 *
 * with L = C + (cx, cy) the look-at and P = L + anchor the pivot.
 * Neutral (all defaults) is the identity. An enabled embedded
 * spatialbind/v1 path binding adds (dx, dy) to (cx, cy) and
 * rotation_delta to rotation_deg — deterministic composition order:
 * channels first, then path displacement + tangent rotation.
 *
 * This is a 2D composition-space camera — not a reconstructed 3D
 * scene; no perspective, depth of field or parallax.
 *
 * Tolerances: the animation contract's own — absolute 1e-6, relative
 * 1e-9. Screen-space interaction may declare a coarser pixel
 * tolerance in the consuming component, never a looser authoring
 * tolerance.
 */

import { evaluate, makeChannel, type Channel, type Keyframe }
  from "./animEval";
import { evalBinding, type SpatialPathDoc } from "./spatialEval";
import type {
  CameraChannelState, CameraKeyframe, CameraPathBinding,
  CameraSpec,
} from "../../../api/types";

/** Staged/persisted key shape — persisted keys carry their backend
 * id, provisional staged keys may be id-less (assigned at commit). */
type StagedKey = { id?: string | null; frame: number; value: number;
                   interp?: string; curve?: Keyframe["curve"] };

export const CONTRACT = "cameraspec/v1";
export const SCHEMA_VERSION = 1;

/** Ordered parameter registry — each entry [default, lo, hi]; the
 * authored bound applies to statics AND keyframe values, checked at
 * validation. The zoom lower bound is strictly positive. */
export const CAMERA_PARAMS: Record<string, [number, number, number]> = {
  cx: [0.0, -1.0e6, 1.0e6],
  cy: [0.0, -1.0e6, 1.0e6],
  zoom: [1.0, 1.0e-4, 1.0e4],
  rotation_deg: [0.0, -36000.0, 36000.0],
  anchor_x: [0.0, -1.0e6, 1.0e6],
  anchor_y: [0.0, -1.0e6, 1.0e6],
};
export const CAMERA_PARAM_ORDER = Object.keys(CAMERA_PARAMS);
export const NEUTRAL_PARAMS: Record<string, number> = Object.fromEntries(
  Object.entries(CAMERA_PARAMS).map(([p, [d]]) => [p, d]));

/** Mechanics carrier — camera channels validate through the
 * animation contract as "pos_x" (the spatial progress channel's
 * "opacity" trick). Internal mechanics only; never persisted. */
export const CARRIER_PARAM = "pos_x";
export const CHANNEL_TIME_DOMAIN = "clip_local";

export const CAMERA_MAX_KEYS_PER_CHANNEL = 2048;
export const CAMERA_EVAL_LIMIT = 8192;

export const ABS_TOL = 1e-6;
export const REL_TOL = 1e-9;

export class CameraError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "CameraError";
  }
}
const fail = (msg: string): never => { throw new CameraError(msg); };

const finite = (v: unknown, where: string): number => {
  if (typeof v !== "number" || typeof v === "boolean") {
    fail(`${where}: value must be a number`);
  }
  if (!Number.isFinite(v as number)) {
    fail(`${where}: value must be finite`);
  }
  return v as number;
};

export function checkValue(param: string, v: unknown,
                           name = "value"): number {
  const b = CAMERA_PARAMS[param];
  if (!b) fail(`unknown camera parameter '${param}'`);
  const f = finite(v, name);
  if (!(b[1] <= f && f <= b[2])) {
    fail(`${param} ${name} ${f} outside [${b[1]}, ${b[2]}]`);
  }
  return f;
}

export function checkParams(params: unknown): Record<string, number> {
  if (params === null || typeof params !== "object"
      || Array.isArray(params)) {
    fail("params must be an object");
  }
  const o = params as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(k in CAMERA_PARAMS)) fail(`unknown camera parameter(s) ${k}`);
  }
  return Object.fromEntries(
    Object.entries(o).map(([p, v]) => [p, checkValue(p, v)]));
}

/** The canonical mechanics channel for one camera parameter. */
export function channel(param: string, f?: {
  static_value?: number | null;
  keys?: readonly StagedKey[];
  enabled?: boolean;
}): Channel {
  const b = CAMERA_PARAMS[param];
  if (!b) fail(`unknown camera parameter '${param}'`);
  return makeChannel(
    CARRIER_PARAM,
    (f?.keys ?? []).map((k) => ({
      id: k.id ?? null, frame: k.frame, value: k.value,
      interp: (k.interp ?? "linear") as Keyframe["interp"],
      curve: k.curve,
    })),
    { time_domain: CHANNEL_TIME_DOMAIN as Channel["time_domain"],
      enabled: f?.enabled ?? true,
      static_value: f?.static_value ?? b[0] },
  );
}

const KEY_FIELDS = new Set(["id", "frame", "value", "interp", "curve"]);

function validateChannelState(param: string,
                              chd: unknown): CameraChannelState {
  if (chd === null || typeof chd !== "object" || Array.isArray(chd)) {
    fail(`channels.${param} must be an object`);
  }
  const o = chd as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!["static_value", "keys", "enabled"].includes(k)) {
      fail(`channels.${param}: unknown field(s) ${k}`);
    }
  }
  const enabledIn = o.enabled ?? true;
  if (typeof enabledIn !== "boolean") {
    fail(`channels.${param}.enabled must be a boolean`);
  }
  const enabled = enabledIn as boolean;
  let sv: number | null = null;
  const svIn = o.static_value ?? null;
  if (svIn !== null) sv = checkValue(param, svIn, "static_value");
  const keysInRaw = o.keys ?? [];
  if (!Array.isArray(keysInRaw)) {
    fail(`channels.${param}.keys must be an array`);
  }
  const keysIn = keysInRaw as unknown[];
  if (keysIn.length > CAMERA_MAX_KEYS_PER_CHANNEL) {
    fail(`channel '${param}' exceeds ${CAMERA_MAX_KEYS_PER_CHANNEL} keys`);
  }
  const keys: CameraKeyframe[] = keysIn.map((k: unknown, i: number) => {
    if (k === null || typeof k !== "object" || Array.isArray(k)) {
      fail(`channels.${param}.keys[${i}] must be an object`);
    }
    const ko = k as Record<string, unknown>;
    for (const kk of Object.keys(ko)) {
      if (!KEY_FIELDS.has(kk)) {
        fail(`channels.${param}.keys[${i}]: unknown field(s) ${kk}`);
      }
    }
    let v: number | null = null;
    const vIn = ko.value ?? null;
    if (vIn !== null) v = checkValue(param, vIn, `keys[${i}].value`);
    // The backend's carrier mechanics refuse a missing key value —
    // mirror the same refusal here (fail-closed).
    if (v === null) fail(`channels.${param}.keys[${i}].value must be a number`);
    const frame = finite(ko.frame, `keys[${i}].frame`);
    return { id: (ko.id ?? null) as string | null, frame,
             value: v as number,
             interp: (ko.interp ?? "linear") as CameraKeyframe["interp"],
             curve: (ko.curve ?? null) as CameraKeyframe["curve"] };
  });
  // Contract mechanics (ordering, interp modes, curve/tangent
  // metadata, analytic bezier bound checks) via the pos_x carrier.
  channel(param, { static_value: sv, keys, enabled });
  return { static_value: sv, keys, enabled };
}

/** Validate the embedded path binding — the unchanged spatial
 * contract owns spatialbind/v1 semantics; structural normalization
 * here mirrors camera.py's surface (the spatial validator runs
 * backend-side authoritatively at commit). */
export function validatePathBinding(state: unknown): CameraPathBinding | null {
  if (state === null || state === undefined) return null;
  if (typeof state !== "object" || Array.isArray(state)) {
    fail("path binding must be an object");
  }
  const o = state as Record<string, unknown>;
  const allowed = new Set(["version", "path_id", "enabled", "mode",
                           "direction", "orientation",
                           "orientation_offset_deg", "time_domain",
                           "origin_tl_frames", "static_progress",
                           "keys"]);
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) {
      fail(`path binding: unknown field(s) ${k}`);
    }
  }
  if (o.version !== SCHEMA_VERSION) {
    fail(`path binding: unsupported binding contract version ` +
         `${String(o.version)}`);
  }
  const pidIn = o.path_id ?? null;
  if (pidIn !== null && (typeof pidIn !== "string" || !pidIn)) {
    fail("path binding requires path_id");
  }
  const pid: string | null = pidIn as string | null;
  const enabled = o.enabled ?? false;
  if (typeof enabled !== "boolean") fail("path binding: enabled must be a boolean");
  const mode = o.mode ?? "parametric";
  if (mode !== "parametric" && mode !== "distance") {
    fail(`path binding: unknown progress mode ${String(mode)}`);
  }
  const direction = o.direction ?? "forward";
  if (direction !== "forward" && direction !== "reverse") {
    fail(`path binding: unknown direction ${String(direction)}`);
  }
  const orientation = o.orientation ?? "none";
  if (orientation !== "none" && orientation !== "tangent") {
    fail(`path binding: unknown orientation ${String(orientation)}`);
  }
  return {
    version: SCHEMA_VERSION,
    path_id: pid,
    enabled: enabled as boolean,
    mode: mode as string,
    direction: direction as string,
    orientation: orientation as string,
    orientation_offset_deg: finite(o.orientation_offset_deg ?? 0.0,
                                   "orientation_offset_deg"),
    time_domain: (o.time_domain ?? "clip_local") as string,
    origin_tl_frames: 0,
    static_progress: o.static_progress === null
      || o.static_progress === undefined
      ? null : finite(o.static_progress, "static_progress"),
    keys: (o.keys ?? []) as CameraKeyframe[],
  };
}

/** Structural + semantic validation of a cameraspec/v1 state —
 * returns the normalized spec; malformed or out-of-bounds state is
 * refused, never silently normalized. */
export function validateSpec(state: unknown): CameraSpec {
  if (state === null || typeof state !== "object"
      || Array.isArray(state)) {
    fail("camera spec must be an object");
  }
  const o = state as Record<string, unknown>;
  if (o.version !== SCHEMA_VERSION) {
    fail(`unsupported camera spec version ${String(o.version)}`);
  }
  for (const k of Object.keys(o)) {
    if (!["version", "channels", "path"].includes(k)) {
      fail(`camera spec: unknown field(s) ${k}`);
    }
  }
  let channelsIn = o.channels;
  if (channelsIn === null || channelsIn === undefined) channelsIn = {};
  if (typeof channelsIn !== "object" || Array.isArray(channelsIn)) {
    fail("channels must be an object");
  }
  const channels: CameraSpec["channels"] = {};
  for (const p of CAMERA_PARAM_ORDER) {
    const chd = (channelsIn as Record<string, unknown>)[p];
    if (chd !== undefined) channels[p] = validateChannelState(p, chd);
  }
  for (const k of Object.keys(channelsIn as object)) {
    if (!(k in CAMERA_PARAMS)) fail(`unknown camera channel(s) ${k}`);
  }
  return { version: SCHEMA_VERSION, channels,
           path: validatePathBinding(o.path) };
}

export function emptySpec(): CameraSpec {
  return validateSpec({ version: SCHEMA_VERSION });
}

/** Resolved camera params at a shot-local channel frame — static
 * default when a param has no keys, canonical evaluate semantics
 * otherwise. */
export function evalParams(spec: CameraSpec,
                           channelFrame: number): Record<string, number> {
  const vals = { ...NEUTRAL_PARAMS };
  for (const [p, chd] of Object.entries(spec.channels ?? {})) {
    const ch = channel(p, chd);
    if (chd.keys?.length && (chd.enabled ?? true)) {
      const v = evaluate(ch, channelFrame);
      if (!Number.isFinite(v)) {
        fail(`${p} evaluated to a nonfinite value`);
      }
      vals[p] = v;
    } else if (chd.static_value !== null
               && chd.static_value !== undefined) {
      vals[p] = chd.static_value;
    }
  }
  return vals;
}

export interface CameraEval {
  params: Record<string, number>;
  path: {
    dx: number; dy: number; rotation_delta_deg: number;
    u: number; progress: number; tangent_deg: number | null;
    x: number; y: number;
  } | null;
}

/** Full camera state at a shot-local frame — params composed with the
 * path effect (channels, then path displacement + tangent rotation —
 * the deterministic order). */
export function evalCamera(spec: CameraSpec, channelFrame: number,
                           pathDoc?: SpatialPathDoc | null): CameraEval {
  const vals = evalParams(spec, channelFrame);
  let pathEv: CameraEval["path"] = null;
  const pb = spec.path;
  if (pb?.enabled && pathDoc) {
    const ev = evalBinding(pathDoc, pb, channelFrame);
    pathEv = { dx: ev.dx, dy: ev.dy,
               rotation_delta_deg: ev.rotation_delta_deg,
               u: ev.u, progress: ev.progress,
               tangent_deg: ev.tangent_deg, x: ev.x, y: ev.y };
    vals.cx += ev.dx;
    vals.cy += ev.dy;
    vals.rotation_deg += ev.rotation_delta_deg;
  }
  return { params: vals, path: pathEv };
}

/** Bounded batch evaluation — the aggregate bound is per batch. */
export function evalCameraRange(spec: CameraSpec, frames: number[],
                                pathDoc?: SpatialPathDoc | null): CameraEval[] {
  if (frames.length * (CAMERA_PARAM_ORDER.length + 1)
      > CAMERA_EVAL_LIMIT) {
    fail(`camera evaluation batch exceeds the ${CAMERA_EVAL_LIMIT} ` +
         "aggregate evaluation bound");
  }
  return frames.map((f) => evalCamera(spec, f, pathDoc));
}

/* ── geometry: comp → screen affine ──────────────────────────────── */

/** Comp-space look-at point L = C + (cx, cy). */
export function lookAt(params: Record<string, number>,
                       compW: number, compH: number): [number, number] {
  return [compW / 2.0 + (params.cx ?? 0), compH / 2.0 + (params.cy ?? 0)];
}

/** The comp→screen 2×3 affine (a, b, tx, c, d, ty):
 *  screen = C + z·R(−θ)·(p − P) + z·(P − L); neutral → identity. */
export function cameraMatrix(params: Record<string, number>,
                             compW: number, compH: number)
    : [number, number, number, number, number, number] {
  const z = params.zoom ?? 1.0;
  const th = (params.rotation_deg ?? 0) * Math.PI / 180.0;
  const ct = Math.cos(th), st = Math.sin(th);
  const [lx, ly] = lookAt(params, compW, compH);
  const px = lx + (params.anchor_x ?? 0);
  const py = ly + (params.anchor_y ?? 0);
  const a = z * ct, b = z * st;
  const c = -z * st, d = z * ct;
  const tx = compW / 2.0 + z * (px - lx) - (a * px + b * py);
  const ty = compH / 2.0 + z * (py - ly) - (c * px + d * py);
  return [a, b, tx, c, d, ty];
}

/** The exact inverse 2×3 affine (screen→comp). */
export function invertMatrix(m: readonly number[])
    : [number, number, number, number, number, number] {
  const [a, b, tx, c, d, ty] = m;
  const det = a * d - b * c;
  if (det === 0) fail("camera matrix is singular");
  const ia = d / det, ib = -b / det;
  const ic = -c / det, idd = a / det;
  return [ia, ib, -(ia * tx + ib * ty), ic, idd,
          -(ic * tx + idd * ty)];
}

export function applyMatrix(m: readonly number[], x: number,
                            y: number): [number, number] {
  return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];
}

/** Neutral equivalence under the animation contract's tolerances —
 * the produced transform is the identity. */
export function isNeutral(params: Record<string, number>,
                          absTol = ABS_TOL, relTol = REL_TOL): boolean {
  for (const [p, d] of Object.entries(NEUTRAL_PARAMS)) {
    const v = params[p] ?? d;
    if (Math.abs(v - d) > Math.max(absTol,
                                   relTol * Math.max(Math.abs(v),
                                                     Math.abs(d)))) {
      return false;
    }
  }
  return true;
}

/** The comp-space rect the camera frames — aspect-aware: comp/zoom
 * centered on L, rolled by θ about P. */
export function visibleRect(params: Record<string, number>,
                            compW: number, compH: number) {
  const [lx, ly] = lookAt(params, compW, compH);
  const z = params.zoom ?? 1.0;
  return { center: [lx, ly] as [number, number],
           width: compW / z, height: compH / z,
           rotation_deg: params.rotation_deg ?? 0,
           pivot: [lx + (params.anchor_x ?? 0),
                   ly + (params.anchor_y ?? 0)] as [number, number] };
}

/** The four comp-space corners of the framed rect (TL,TR,BR,BL) —
 * derived from the inverse affine, exactly consistent with
 * cameraMatrix (including anchor-pivot rotation). This is the
 * overlay polygon the canvas draws. */
export function frameCorners(params: Record<string, number>,
                             compW: number, compH: number)
    : [number, number][] {
  const inv = invertMatrix(cameraMatrix(params, compW, compH));
  const hw = compW / 2.0, hh = compH / 2.0;
  return ([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]] as const)
    .map(([sx, sy]) => applyMatrix(inv, compW / 2.0 + sx,
                                   compH / 2.0 + sy));
}
