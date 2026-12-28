/**
 * AVEP-P4 — rendered-segment coverage, render orchestration and the
 * honest lifecycle the player surfaces (Package C/D/E).
 *
 * A segment covers a half-open global-frame interval [start, end) of
 * the committed timeline. Coverage lookup is exact: only 'ready' rows
 * with a servable `file_url` count — 'generating'/'failed'/'stale'/
 * 'missing' are surfaced as their honest states, never substituted.
 * Rendering goes through the governed `timeline.preview.render`
 * command (preview → commit); clearing through
 * `timeline.preview.clear`. Nothing here mutates timeline state.
 */
import type { PreviewSegment } from "../../../api/types";
import {
  listPreviewSegments,
} from "../../../api/client";
import { commitCommand, previewCommand } from "../../../api/commands";

/** A ready segment serving absolute tl frame `n` — profile-scoped
 * when `profile` is set (the selected quality binds explicitly; a
 * segment at another quality never silently substitutes). */
export function coveringSegment(
  rows: PreviewSegment[], n: number,
  profile?: string | null,
): PreviewSegment | null {
  let best: PreviewSegment | null = null;
  for (const r of rows) {
    if (r.status !== "ready" || !r.file_url) continue;
    if (profile && r.profile !== profile) continue;
    if (n < r.start_frame || n >= r.end_frame) continue;
    // The longest cover wins — an inner window is never preferred
    // over a wider one (wider = fewer seeks across boundaries).
    if (!best
        || (r.end_frame - r.start_frame)
           > (best.end_frame - best.start_frame)) {
      best = r;
    }
  }
  return best;
}

/** Ready coverage of a specific row-set around frame `n`, for the
 * status surface: the row covering n, plus the nearest ready row
 * overlapping/approaching it at any profile. */
export function rowsForTimeline(rows: PreviewSegment[]): PreviewSegment[] {
  return [...rows].sort((a, b) => a.start_frame - b.start_frame);
}

/** Contiguous uncovered gaps inside [lo, hi) for `profile` — each
 * returned [s, e) needs a render request. Adjacent ready rows merge. */
export function coverageGaps(
  rows: PreviewSegment[], lo: number, hi: number,
  profile?: string | null,
): Array<[number, number]> {
  const gaps: Array<[number, number]> = [];
  let cur = lo;
  const sorted = rows
    .filter((r) => r.status === "ready" && r.file_url
      && (!profile || r.profile === profile))
    .sort((a, b) => a.start_frame - b.start_frame);
  for (const r of sorted) {
    if (r.end_frame <= cur) continue;
    if (r.start_frame > cur) gaps.push([cur, Math.min(r.start_frame, hi)]);
    cur = Math.max(cur, r.end_frame);
    if (cur >= hi) break;
  }
  if (cur < hi) gaps.push([cur, hi]);
  return gaps;
}

/** Is a row still in flight (a job owns it)? 'generating' rows poll;
 * a terminal-job orphan is reconciled server-side at startup. */
export const inFlight = (r: PreviewSegment): boolean =>
  r.status === "generating";

/** Poll the segment list until no 'generating' rows remain or the
 * deadline passes — returns the latest rows either way (honest:
 * callers read statuses, never assume success). */
export async function pollSegments(
  projectId: string, timelineId: string, timeoutMs = 120_000,
  onRows?: (rows: PreviewSegment[]) => void,
): Promise<PreviewSegment[]> {
  const t0 = Date.now();
  let rows: PreviewSegment[] = [];
  for (;;) {
    const res = await listPreviewSegments(projectId, timelineId);
    rows = res.segments ?? [];
    onRows?.(rows);
    if (!rows.some(inFlight)) return rows;
    if (Date.now() - t0 > timeoutMs) return rows;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** One governed render request: preview → (caller-approved) → commit.
 * Returns the commit result (job_id under `job_id` like every job
 * command) — or throws the command error verbatim. The approval
 * surface is the caller's responsibility; this helper only threads
 * the resolved pin the preview produced. */
export async function requestSegment(
  projectId: string, timelineId: string, start: number, end: number,
  opts: { profile?: string; revision: number; origin?: string },
): Promise<{ jobId: string | null }> {
  const payload: Record<string, unknown> = {
    timeline_id: timelineId,
    start_frame: Math.floor(start),
    end_frame: Math.floor(end),
    ...(opts.profile ? { profile: opts.profile } : {}),
  };
  const p = await previewCommand(
    projectId, "timeline.preview.render", payload);
  const rt = p.resolved_timeline;
  const r = await commitCommand(
    projectId, opts.revision, "timeline.preview.render",
    {
      ...payload,
      expected_timeline: rt
        ? { id: rt.id, revision: rt.revision } : undefined,
      expected_edl_sha: rt?.edl_sha256,
    },
    opts.origin ?? "ui",
  );
  return { jobId: r.job_id ?? null };
}

/** Governed cache clear — one segment or the whole timeline cache. */
export async function clearSegments(
  projectId: string, timelineId: string, revision: number,
  segmentId?: string,
): Promise<void> {
  const payload: Record<string, unknown> = { timeline_id: timelineId };
  if (segmentId) payload.segment_id = segmentId;
  const p = await previewCommand(
    projectId, "timeline.preview.clear", payload);
  const rt = p.resolved_timeline;
  await commitCommand(projectId, revision, "timeline.preview.clear", {
    ...payload,
    expected_timeline: rt
      ? { id: rt.id, revision: rt.revision } : undefined,
  });
}
