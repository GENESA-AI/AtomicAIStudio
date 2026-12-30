/** AVEP-4-I1 — governed tracking command bridge.
 *
 * Typed client for the canonical track.* command family:
 * create/update/duplicate/delete/ops plus the job-launching
 * track.run/track.retrack and the proposal-committing
 * track.results.apply — project entity commands; a track is an
 * atomic-track/v1 row revisioned like the camera/follow libraries
 * (expected_track_revision pins the staged doc). track.ops stages
 * the canonical trk.* op names against the track document. Every
 * mutation rides the UCC path — previewCommand → approval →
 * commitCommand; the backend planner is the authority and its 422s
 * surface verbatim.
 *
 * Tracks are created DISABLED (the camera-follow convention): enable
 * is a separate governed op so an approval always precedes live
 * tracking state. Run/retrack commands queue a durable tracking job —
 * their results land as proposals, and only an explicit
 * track.results.apply commit (pinned by the proposal sha + the
 * track's base revision) makes engine output authoritative. Manual
 * corrections are user authority: job output never overwrites them.
 */

import { commitCommand, previewCommand } from "../../../api/commands";
import type {
  CommandProposal, TrackMethod,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";

export const TRACK_COMMAND_TYPES = [
  "track.create", "track.update", "track.duplicate",
  "track.delete", "track.ops",
  "track.run", "track.retrack", "track.results.apply",
] as const;
export type TrackCommandType = (typeof TRACK_COMMAND_TYPES)[number];

/** Staged track-op names (tracking_store.TRACK_OP_NAMES). */
export type TrackOpName =
  | "trk.enable" | "trk.disable" | "trk.name" | "trk.method"
  | "trk.anchor" | "trk.correct" | "trk.correct.move"
  | "trk.correct.delete" | "trk.mark"
  | "trk.obs.clear" | "trk.obs.clear_range" | "trk.reset";

export const TRACK_BATCH_MAX_OPS = 64;
export type TrackOp = Record<string, unknown> & { op: TrackOpName };

/* ── payloads ────────────────────────────────────────────────────── */

export const createTrackPayload = (f: {
  kind: "point" | "rect";
  sourceAssetId: string;
  clipId?: string | null;
  timelineId?: string | null;
  anchor: { frame: number } & Record<string, unknown>;
  method?: TrackMethod;
  name?: string;
  enabled?: boolean;
}): Record<string, unknown> => ({
  kind: f.kind,
  source_asset_id: f.sourceAssetId,
  anchor: f.anchor,
  ...(f.clipId != null ? { clip_id: f.clipId } : {}),
  ...(f.timelineId != null ? { timeline_id: f.timelineId } : {}),
  ...(f.method !== undefined ? { method: f.method } : {}),
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
});

export const updateTrackPayload = (f: {
  trackId: string;
  method?: TrackMethod;
  name?: string;
  enabled?: boolean;
  expectedTrackRevision?: number;
}): Record<string, unknown> => ({
  track_id: f.trackId,
  ...(f.method !== undefined ? { method: f.method } : {}),
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
  ...(f.expectedTrackRevision !== undefined
    ? { expected_track_revision: f.expectedTrackRevision } : {}),
});

export const duplicateTrackPayload = (
  trackId: string, name?: string,
): Record<string, unknown> => ({
  track_id: trackId,
  ...(name !== undefined ? { name } : {}),
});

export const deleteTrackPayload = (
  trackId: string, expectedTrackRevision?: number,
): Record<string, unknown> => ({
  track_id: trackId,
  ...(expectedTrackRevision !== undefined
    ? { expected_track_revision: expectedTrackRevision } : {}),
});

export const trackOpsPayload = (f: {
  trackId: string; ops: TrackOp[]; expectedTrackRevision?: number;
}): Record<string, unknown> => ({
  track_id: f.trackId, operations: f.ops,
  ...(f.expectedTrackRevision !== undefined
    ? { expected_track_revision: f.expectedTrackRevision } : {}),
});

export const trackRunPayload = (f: {
  trackIds: string[];
  fromFrame?: number;
  toFrame?: number;
  direction?: "both" | "forward" | "backward";
  expectedRevisions?: Record<string, number>;
}): Record<string, unknown> => ({
  track_ids: f.trackIds,
  ...(f.fromFrame !== undefined ? { from_frame: f.fromFrame } : {}),
  ...(f.toFrame !== undefined ? { to_frame: f.toFrame } : {}),
  ...(f.direction !== undefined ? { direction: f.direction } : {}),
  ...(f.expectedRevisions !== undefined
    ? { expected_revisions: f.expectedRevisions } : {}),
});

export const trackRetrackPayload = (f: {
  trackId: string;
  fromFrame: number;
  toFrame: number;
  direction?: "both" | "forward" | "backward";
  expectedTrackRevision?: number;
}): Record<string, unknown> => ({
  track_id: f.trackId,
  from_frame: f.fromFrame,
  to_frame: f.toFrame,
  ...(f.direction !== undefined ? { direction: f.direction } : {}),
  ...(f.expectedTrackRevision !== undefined
    ? { expected_track_revision: f.expectedTrackRevision } : {}),
});

export const trackApplyPayload = (f: {
  trackId: string;
  jobId: string;
  expectedTrackRevision?: number;
  proposalSha256?: string;
}): Record<string, unknown> => ({
  track_id: f.trackId,
  job_id: f.jobId,
  ...(f.expectedTrackRevision !== undefined
    ? { expected_track_revision: f.expectedTrackRevision } : {}),
  ...(f.proposalSha256 !== undefined
    ? { proposal_sha256: f.proposalSha256 } : {}),
});

/* ── preview / commit ────────────────────────────────────────────── */

export async function previewTrack(
  projectId: string, commandType: TrackCommandType,
  payload: Record<string, unknown>,
): Promise<CommandProposal> {
  return previewCommand(projectId, commandType, payload);
}

export async function commitTrack(
  projectId: string, commandType: TrackCommandType,
  payload: Record<string, unknown>,
) {
  const rev = useApp.getState().currentProject()?.revision ?? 0;
  return commitCommand(projectId, rev, commandType, payload, "timeline");
}

/* ── op builders (normalized staged-op form) ─────────────────────── */

export const opTrkEnable = (): TrackOp => ({ op: "trk.enable" });
export const opTrkDisable = (): TrackOp => ({ op: "trk.disable" });
export const opTrkName = (name: string): TrackOp =>
  ({ op: "trk.name", name });
export const opTrkMethod = (method: TrackMethod): TrackOp =>
  ({ op: "trk.method", method });
export const opTrkAnchor = (f: {
  frame: number; point?: [number, number];
  rect?: [number, number, number, number];
}): TrackOp => ({
  op: "trk.anchor", frame: f.frame,
  geometry: f.point ? { point: f.point } : { rect: f.rect } });
export const opTrkCorrect = (f: {
  frame: number; point?: [number, number];
  rect?: [number, number, number, number];
}): TrackOp => ({
  op: "trk.correct", frame: f.frame,
  geometry: f.point ? { point: f.point } : { rect: f.rect } });
export const opTrkCorrectMove = (f: {
  correctionId: string; frame?: number;
  point?: [number, number]; rect?: [number, number, number, number];
}): TrackOp => ({
  op: "trk.correct.move", correction_id: f.correctionId,
  ...(f.frame !== undefined ? { frame: f.frame } : {}),
  ...(f.point !== undefined || f.rect !== undefined
    ? { geometry: f.point ? { point: f.point } : { rect: f.rect } }
    : {}) });
export const opTrkCorrectDelete = (correctionId: string): TrackOp =>
  ({ op: "trk.correct.delete", correction_id: correctionId });
export const opTrkMark = (frame: number,
                          kind: "unavailable" | "lost"): TrackOp =>
  ({ op: "trk.mark", frame, kind });
export const opTrkObsClear = (frame: number): TrackOp =>
  ({ op: "trk.obs.clear", frame });
export const opTrkObsClearRange = (
  fromFrame: number, toFrame: number,
): TrackOp =>
  ({ op: "trk.obs.clear_range",
     from_frame: fromFrame, to_frame: toFrame });
export const opTrkReset = (): TrackOp => ({ op: "trk.reset" });
