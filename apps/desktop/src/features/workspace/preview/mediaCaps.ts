/**
 * AVEP-P1-I12 — interactive-preview capability admission.
 *
 * Fail-closed, honest diagnostics (Package F/B): only configurations
 * whose frame mapping, decode path and canvas composition are qualified
 * admit. Everything else returns an actionable reason — never silently
 * omitted, never rendered at lower fidelity without a label.
 */
import type { Asset, TimelineClip, TimelineDetail } from "../../../api/types";

/** Upper bound on a source pulled into browser memory as an object URL
 * (Package H — decoded-buffer bound for the fetch itself). */
export const MAX_SOURCE_BYTES = 384 * 1024 * 1024;
/** Max simultaneous decoded video elements (Package H). */
export const MAX_VIDEO_SOURCES = 6;
/** Max canvas pixels composite per frame (Package H). */
export const MAX_CANVAS_PX = 1920 * 1080;
/** Codecs admitted for interactive <video> decode — browser CFR-safe
 * set only; anything else is refused (Package B). */
export const ADMITTED_CODECS = new Set([
  "h264", "hevc", "vp8", "vp9", "av1",
]);
/** Qualified output rates (Package D): rational output-frame indexing
 * is implemented for these rates only — other timeline FPS values
 * make the preview 'unavailable', never silently approximate. */
export const QUALIFIED_TL_RATES: ReadonlyArray<readonly [number, number]> = [
  [24, 1], [30, 1], [24000, 1001], [30000, 1001],
];
export const timelineRateOk = (d: TimelineDetail): boolean =>
  QUALIFIED_TL_RATES.some(
    ([n, dn]) => n === d.fps_num && dn === d.fps_den);

export interface ProbeInfo {
  ok?: boolean;
  codec?: string;
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  vfr?: boolean;
  container?: string;
}

export const probeOf = (a: Asset | undefined): ProbeInfo =>
  ((a?.media_json?.probe ?? {}) as ProbeInfo);

export interface ClipAdmission {
  clipId: string;
  /** 'video' | 'image' | 'audio-only' | 'refused' */
  mode: "video" | "image" | "audio-only" | "refused";
  reasons: string[];
}

/** Per-clip admission — video/overlay lanes must present picture; audio
 * lanes contribute nothing visually. Returns mode + refusal reasons. */
export function admitClip(
  clip: TimelineClip,
  trackKind: string | undefined,
  trackVisible: boolean | undefined,
  asset: Asset | undefined,
): ClipAdmission {
  const reasons: string[] = [];
  if (trackKind === "audio" || trackVisible === false) {
    return { clipId: clip.id, mode: "audio-only", reasons };
  }
  if (!asset) {
    reasons.push(`clip ${clip.id}: source asset is missing — ` +
      "it cannot be decoded for preview");
    return { clipId: clip.id, mode: "refused", reasons };
  }
  if (asset.kind === "image") {
    if ((asset.byte_size ?? 0) > MAX_SOURCE_BYTES) {
      reasons.push(`image ${asset.name}: ${asset.byte_size} bytes ` +
        `exceeds the ${MAX_SOURCE_BYTES}-byte preview bound`);
      return { clipId: clip.id, mode: "refused", reasons };
    }
    return { clipId: clip.id, mode: "image", reasons };
  }
  if (asset.kind !== "video") {
    reasons.push(`asset ${asset.name}: kind '${asset.kind}' has no ` +
      "picture stream the preview can decode");
    return { clipId: clip.id, mode: "refused", reasons };
  }
  if ((asset.byte_size ?? 0) > MAX_SOURCE_BYTES) {
    reasons.push(`video ${asset.name}: ${asset.byte_size} bytes ` +
      `exceeds the ${MAX_SOURCE_BYTES}-byte preview bound`);
  }
  const p = probeOf(asset);
  if (!p.ok) reasons.push(`video ${asset.name}: probe is unavailable ` +
    `(${asset.media_json?.probe ? "unqualified" : "missing"}) — ` +
    "frame mapping cannot be established");
  if (p.codec && !ADMITTED_CODECS.has(p.codec)) {
    reasons.push(`video ${asset.name}: codec '${p.codec}' is outside ` +
      "the qualified interactive set — export remains authoritative");
  }
  if (p.vfr === true) {
    reasons.push(`video ${asset.name}: variable frame rate — ` +
      "deterministic frame selection cannot be guaranteed (avg vs " +
      "base rate diverge)");
  }
  if (!(clip.src_fps_num > 0 && clip.src_fps_den > 0)) {
    reasons.push(`clip ${clip.id}: source fps ` +
      `${clip.src_fps_num}/${clip.src_fps_den} is not positive`);
  }
  if (!(clip.out_frame > clip.in_frame)) {
    reasons.push(`clip ${clip.id}: source range ` +
      `[${clip.in_frame},${clip.out_frame}) is empty`);
  }
  if (clip.out_frame > (clip.src_frames || 0)) {
    reasons.push(`clip ${clip.id}: out_frame ${clip.out_frame} ` +
      `exceeds measured source frames ${clip.src_frames}`);
  }
  const w = p.width ?? 0, h = p.height ?? 0;
  if (!(w > 0 && h > 0)) {
    reasons.push(`video ${asset.name}: measured dimensions ` +
      `${w}×${h} are unusable`);
  }
  return {
    clipId: clip.id,
    mode: reasons.length ? "refused" : "video",
    reasons,
  };
}

export interface TimelineAdmission {
  byClip: Record<string, ClipAdmission>;
  /** Any visual clip refused → timeline is 'degraded' (those clips
   * draw an explicit unsupported placeholder, never silent). */
  refused: string[];
  /** Any visual clip at all → interactive preview applies. */
  hasVisual: boolean;
  /** Timeline output rate is in the qualified set. */
  rateOk: boolean;
  /** Human reason when rateOk is false. */
  rateReason?: string;
}

/** Whole-timeline admission over the committed detail. */
export function admitTimeline(
  detail: TimelineDetail, assets: Record<string, Asset>,
): TimelineAdmission {
  const byClip: Record<string, ClipAdmission> = {};
  const refused: string[] = [];
  let hasVisual = false;
  for (const c of detail.clips) {
    const t = detail.tracks.find((x) => x.id === c.track_id);
    const a = admitClip(c, t?.kind, t?.visible,
      assets[c.source_asset_id]);
    byClip[c.id] = a;
    if (a.mode === "video" || a.mode === "image") hasVisual = true;
    if (a.mode === "refused") refused.push(c.id);
  }
  const rateOk = timelineRateOk(detail);
  return {
    byClip, refused, hasVisual, rateOk,
    rateReason: rateOk ? undefined
      : `timeline rate ${detail.fps_num}/${detail.fps_den} fps is `
        + "outside the qualified output set (24, 30, 24000/1001, "
        + "30000/1001) — interactive preview unavailable; export "
        + "remains authoritative",
  };
}
