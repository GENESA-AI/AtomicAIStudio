/**
 * AVEP-P1-I12 — frame/expression mapping for the interactive preview.
 *
 * Pure math, exact rational arithmetic — mirrors the qualified render
 * contract (backend/app/domain/timeline_export.py occupancy + anim_render
 * per-domain evaluation). Nothing here touches the DOM; every function
 * is deterministic for a committed `TimelineDetail`.
 *
 * Frame model:
 * - Output frame n (integer, timeline rate fps_num/fps_den).
 * - Clip occupancy: [start_frames, occ_end) where
 *   occ_end = start + ceil((out−in)·tl_fps/src_fps) — the same ceil
 *   lane-occupancy rule as the export planner.
 * - Clip-local output frame cf = n − start_frames.
 * - Source position (source-frame units, exact rational):
 *   src_pos = in_frame + cf·(src_fps/tl_fps); displayed source frame
 *   index = ⌊src_pos⌋ (frame containing the presentation instant —
 *   trim+demux-equivalent for CFR sources; VFR is refused upstream).
 */
import type {
  TimelineClip, TimelineDetail, TimelineTrack,
} from "../../../api/types";
import type { AnimChannelRow } from "../../../api/types";
import {
  channelFromRow, evaluate, evalAt, rational, transformMatrix,
  PARAMS, type Channel, type Matrix, type Rational,
} from "../anim/animEval";

export { rational };
export type { Rational, Matrix };

const out_default = (param: string): number =>
  PARAMS[param]?.default ?? 0;

/** Lane occupancy end — ceil(start + (out−in)·tl_fps/src_fps), integer
 * math only (mirrors timeline_export `_ceil(start + extent)`). */
export function occEnd(
  clip: Pick<TimelineClip, "start_frames" | "in_frame" | "out_frame"
        | "src_fps_num" | "src_fps_den">,
  tlNum: number, tlDen: number,
): number {
  const num = (clip.out_frame - clip.in_frame)
    * tlNum * clip.src_fps_den;
  const den = clip.src_fps_num * tlDen;
  return clip.start_frames + Math.ceil(num / den);
}

/** Program end in output frames — max lane occupancy (no tail pad). */
export function programEnd(detail: TimelineDetail): number {
  let e = 0;
  for (const c of detail.clips) {
    const t = detail.tracks.find((x) => x.id === c.track_id);
    if (!t || !t.visible) continue;
    e = Math.max(e, occEnd(c, detail.fps_num, detail.fps_den));
  }
  return e;
}

/** P-4 — the renderable program end: visible PICTURE lanes only (the
 * backend's preview-segment admission bound — an audio/hidden-lane
 * tail has no frames to render into a video segment). Distinct from
 * programEnd: playback still spans the audio tail. */
export function visualProgramEnd(detail: TimelineDetail): number {
  let e = 0;
  for (const c of detail.clips) {
    const t = detail.tracks.find((x) => x.id === c.track_id);
    if (!t || !t.visible || t.kind === "audio") continue;
    e = Math.max(e, occEnd(c, detail.fps_num, detail.fps_den));
  }
  return e;
}

/** Does clip present picture at output frame n? (visible lane, inside
 * occupancy — mirrors the overlay enable='gte(n,S)*lt(n,E)' window). */
export function clipPresentsAt(
  clip: TimelineClip, track: TimelineTrack | undefined,
  detail: TimelineDetail, n: number,
): boolean {
  if (!track || !track.visible) return false;
  if (track.kind === "audio") return false;
  return n >= clip.start_frames
    && n < occEnd(clip, detail.fps_num, detail.fps_den);
}

export interface SourceMapping {
  /** Clip-local output frame (0 = clip's first presented frame). */
  cf: number;
  /** Exact rational source position in source-frame units. */
  srcPos: Rational;
  /** ⌊src_pos⌋ — the decoded frame the output frame shows (CFR). */
  frameIdx: number;
  /** Mid-frame presentation time in seconds — the seek target. */
  seekS: number;
  /** Presented-frame acceptance window [lo, hi) seconds (rVFC). */
  winLo: number;
  winHi: number;
}

/** Deterministic output→source mapping. Exact: src position is the
 * rational in_frame + cf·src_fps/tl_fps; the presented frame is its
 * floor; seeking targets mid-frame so `seeked` is never ambiguous.
 * Pure occupancy — lane visibility is the compositor's concern. */
export function sourceMapping(
  clip: TimelineClip, detail: TimelineDetail, n: number,
): SourceMapping | null {
  const cf = n - clip.start_frames;
  if (cf < 0
      || n >= occEnd(clip, detail.fps_num, detail.fps_den)) return null;
  // src_pos = in_frame + cf·(src_num·tl_den)/(src_den·tl_num)
  const num = clip.in_frame * clip.src_fps_den * detail.fps_num
    + cf * clip.src_fps_num * detail.fps_den;
  const den = clip.src_fps_den * detail.fps_num;
  const frameIdx = Math.floor(num / den);
  const fden = clip.src_fps_num, fnum = clip.src_fps_den;
  return {
    cf,
    srcPos: rational(num, den),
    frameIdx,
    seekS: (frameIdx + 0.5) * fnum / fden,
    winLo: frameIdx * fnum / fden,
    winHi: (frameIdx + 1) * fnum / fden,
  };
}

/* ── canonical transform evaluation — per-domain routing identical to
 * anim_render._param_value: clip_local evaluates at the stored frame
 * cf − origin_tl_frames (integer); source_content at the exact rational
 * source position; reserved domains contribute statics only. ── */

export interface TransformCtx {
  inFrame: number;
  /** rate = src_fps/tl_fps as (num, den). */
  rateNum: number;
  rateDen: number;
}

function channelValue(
  row: AnimChannelRow, cf: number, origins: Record<string, number>,
  ctx: TransformCtx,
): number {
  const ch: Channel = channelFromRow(row);
  const animated = ch.enabled && ch.keys.length > 0
    && (ch.time_domain === "clip_local"
      || ch.time_domain === "source_content");
  if (!animated) {
    // mirrors anim_render._static: reserved domains + disabled/empty
    // channels contribute static_value only — keys are ignored entirely.
    if (ch.static_value !== null && ch.static_value !== undefined) {
      return ch.static_value;
    }
    return out_default(row.param);
  }
  if (ch.time_domain === "clip_local") {
    const f = cf - (origins[ch.param] ?? 0);
    return evaluate(ch, f);
  }
  // source_content — exact rational position in_frame + cf·rate
  return evalAt(ch,
    ctx.inFrame * ctx.rateDen + cf * ctx.rateNum, ctx.rateDen);
}

/** All eight canonical params at clip-local output frame cf. */
export function clipTransformAt(
  anim: TimelineClip["animation"], cf: number, ctx: TransformCtx,
): Record<string, number> {
  const out: Record<string, number> = {
    pos_x: 0, pos_y: 0, scale_x: 1, scale_y: 1,
    rotation_deg: 0, anchor_x: 0.5, anchor_y: 0.5, opacity: 1,
  };
  if (!anim?.channels?.length) return out;
  const origins: Record<string, number> = {};
  for (const row of anim.channels) {
    origins[row.param] = row.origin_tl_frames ?? 0;
  }
  for (const row of anim.channels) {
    if (!(row.param in out)) continue;
    out[row.param] = channelValue(row, cf, origins, ctx);
  }
  return out;
}

/** Aspect-fit into canvas — mirrors anim_render.fit_dims: tighter axis
 * fixed, other = round-half-away of the aspect product. */
export function fitDims(
  srcW: number, srcH: number, w: number, h: number,
): [number, number] {
  if (srcW <= 0 || srcH <= 0) return [0, 0];
  if (srcW * h > srcH * w) return [w, Math.round((w * srcH) / srcH)];
  return [Math.round((h * srcW) / srcH), h];
}

/** Affine for the fitted rect at canvas offset (bx,by) — the exact
 * forward map of the render path: T(bx,by)·T(pos+anchor)·R·S·T(−anchor)
 * (proven equal to the geq inverse in anim_render). */
export function clipMatrix(
  params: Record<string, number>, fw: number, fh: number,
  bx: number, by: number,
): Matrix {
  const m = transformMatrix(params, fw, fh);
  return [m[0], m[1], m[2], m[3], m[4] + bx, m[5] + by];
}
