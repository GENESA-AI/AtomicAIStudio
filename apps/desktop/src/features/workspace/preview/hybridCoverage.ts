/** P-5 — coverage-map fetch + the bounded playhead-aware prefetch
 * plan (Package D). `planPrefetch` mirrors the canonical Python rule
 * (`app/domain/hybrid_preview.py#plan_prefetch`) verbatim — same
 * targets, same order, same finite limits. The orchestration that
 * consumes this plan is itself bounded by the backend's preview-time
 * admission (max queued jobs, max pending frames, 512-frame segments,
 * request-byte bound) — the client policy is the tighter inner bound.
 */
import { getPreviewCoverage } from "../../../api/client";
import type {
  CoverageInterval, HybridMode, PreviewCoverageDoc,
} from "../../../api/types";

export async function fetchCoverage(
  projectId: string, timelineId: string, profile: string,
): Promise<PreviewCoverageDoc | null> {
  try {
    return await getPreviewCoverage(projectId, timelineId, profile);
  } catch {
    /* Coverage is an honest read of canonical state — a fetch
     * failure degrades to the legacy fallback path, never to a
     * guessed classification. */
    return null;
  }
}

export interface PrefetchRequest {
  start_frame: number;
  end_frame: number;
}

/** Mirrors hybrid_preview.plan_prefetch EXACTLY.
 *
 * Targets: only intervals with NO rendered coverage in flight
 * (`rendered === "missing"`) — 'generating' rows are the dedupe
 * (never re-requested), 'failed'/'stale' rows are never auto-retried
 * (a failed generation needs an explicit user action). Mode gating:
 * auto → rendered-required intervals only; rendered → all uncovered
 * intervals; original/proxy → nothing. Order: the playhead interval
 * first, then ascending start. Each request is clipped to
 * `max_segment_frames` AND the remaining lookahead budget.
 */
export function planPrefetch(
  mode: HybridMode,
  ivs: CoverageInterval[],
  playhead: number,
  limits: {
    lookahead: number;
    maxAuto: number;
    maxSegmentFrames: number;
  },
  outstandingFrames = 0,
): PrefetchRequest[] {
  if (mode !== "auto" && mode !== "rendered") return [];
  let budget = limits.lookahead - outstandingFrames;
  if (budget <= 0) return [];
  const horizon = playhead + limits.lookahead;
  const wants = (iv: CoverageInterval) =>
    mode === "auto" ? iv.requires_rendered : true;
  const targets = ivs.filter((iv) =>
    iv.rendered === "missing" && wants(iv)
    && iv.end > playhead && iv.start < horizon);
  targets.sort((a, b) =>
    Number(!(a.start <= playhead && playhead < a.end))
      - Number(!(b.start <= playhead && playhead < b.end))
    || a.start - b.start);
  const reqs: PrefetchRequest[] = [];
  for (const iv of targets) {
    const s = iv.start <= playhead && playhead < iv.end
      ? playhead : iv.start;
    const e = Math.min(iv.end, s + limits.maxSegmentFrames,
      s + budget);
    if (e <= s || reqs.length >= limits.maxAuto) break;
    reqs.push({ start_frame: s, end_frame: e });
    budget -= e - s;
  }
  return reqs;
}

/** Outstanding auto-request frames: generating rows overlapping the
 * lookahead window count against the budget (the client mirror of
 * the admission `pending_frames` bound). */
export function generatingFrames(
  segs: { start_frame: number; end_frame: number; status: string;
    profile: string }[],
  profile: string,
): number {
  return segs.reduce((acc, r) => acc + (
    r.status === "generating" && r.profile === profile
      ? r.end_frame - r.start_frame : 0), 0);
}
