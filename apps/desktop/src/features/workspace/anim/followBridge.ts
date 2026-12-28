/** AVEP-3-I4 — governed camera-follow command bridge.
 *
 * Typed client for the five I4 follow command types:
 * camerafollow.create/update/duplicate/delete/ops — project entity
 * commands; a follow binds 1:1 to a camera row and is revisioned like
 * the camera library (expected_follow_revision pins the staged doc).
 * camerafollow.ops stages the canonical fol.* op names against the
 * follow's spec. Every mutation rides the UCC path — previewCommand →
 * approval → commitCommand; the backend planner is the authority and
 * its 422s surface verbatim.
 *
 * Follows are created DISABLED (the spatialbind convention): enable
 * is a separate governed op so an approval always precedes a live
 * follow configuration.
 */

import { commitCommand, previewCommand } from "../../../api/commands";
import type {
  CameraFollowSpec, CommandProposal,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";

export const FOLLOW_COMMAND_TYPES = [
  "camerafollow.create", "camerafollow.update",
  "camerafollow.duplicate", "camerafollow.delete",
  "camerafollow.ops",
] as const;
export type FollowCommandType = (typeof FOLLOW_COMMAND_TYPES)[number];

/** Staged follow-op names (camera_follow_store.FOLLOW_OP_NAMES). */
export type FollowOpName =
  | "fol.enable" | "fol.mode" | "fol.targets"
  | "fol.target.add" | "fol.target.remove" | "fol.target.weight"
  | "fol.target.anchor" | "fol.anchor" | "fol.offset" | "fol.axes"
  | "fol.smooth" | "fol.temporal" | "fol.deadzone" | "fol.framing"
  | "fol.path" | "fol.override" | "fol.fallback" | "fol.reset";

export const FOLLOW_BATCH_MAX_OPS = 64;
export type FollowOp = Record<string, unknown> & { op: FollowOpName };

/* ── payloads ────────────────────────────────────────────────────── */

export const createFollowPayload = (f: {
  cameraId: string; spec?: CameraFollowSpec; enabled?: boolean;
}): Record<string, unknown> => ({
  camera_id: f.cameraId,
  ...(f.spec !== undefined ? { spec: f.spec } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
});

export const updateFollowPayload = (f: {
  followId: string; spec?: CameraFollowSpec; enabled?: boolean;
  expectedFollowRevision?: number;
}): Record<string, unknown> => ({
  follow_id: f.followId,
  ...(f.spec !== undefined ? { spec: f.spec } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
  ...(f.expectedFollowRevision !== undefined
    ? { expected_follow_revision: f.expectedFollowRevision } : {}),
});

export const duplicateFollowPayload = (
  followId: string, cameraId: string,
): Record<string, unknown> => ({
  follow_id: followId, camera_id: cameraId,
});

export const deleteFollowPayload = (
  followId: string, expectedFollowRevision?: number,
): Record<string, unknown> => ({
  follow_id: followId,
  ...(expectedFollowRevision !== undefined
    ? { expected_follow_revision: expectedFollowRevision } : {}),
});

export const followOpsPayload = (f: {
  followId: string; ops: FollowOp[]; expectedFollowRevision?: number;
}): Record<string, unknown> => ({
  follow_id: f.followId, operations: f.ops,
  ...(f.expectedFollowRevision !== undefined
    ? { expected_follow_revision: f.expectedFollowRevision } : {}),
});

/* ── preview / commit ────────────────────────────────────────────── */

export async function previewFollow(
  projectId: string, commandType: FollowCommandType,
  payload: Record<string, unknown>,
): Promise<CommandProposal> {
  return previewCommand(projectId, commandType, payload);
}

export async function commitFollow(
  projectId: string, commandType: FollowCommandType,
  payload: Record<string, unknown>,
) {
  const rev = useApp.getState().currentProject()?.revision ?? 0;
  return commitCommand(projectId, rev, commandType, payload, "timeline");
}

/* ── op builders (normalized staged-op form) ─────────────────────── */

export const opFolEnable = (enabled: boolean): FollowOp =>
  ({ op: "fol.enable", enabled });
export const opFolMode = (mode: string): FollowOp =>
  ({ op: "fol.mode", mode });
export const opFolTargets = (
  targets: { clip_id: string; weight?: number; anchor?: string }[],
): FollowOp => ({ op: "fol.targets", targets });
export const opFolTargetAdd = (f: {
  clipId: string; weight?: number; anchor?: string;
}): FollowOp => ({
  op: "fol.target.add", clip_id: f.clipId,
  ...(f.weight !== undefined ? { weight: f.weight } : {}),
  ...(f.anchor !== undefined ? { anchor: f.anchor } : {}) });
export const opFolTargetRemove = (clipId: string): FollowOp =>
  ({ op: "fol.target.remove", clip_id: clipId });
export const opFolTargetWeight = (clipId: string,
                                  weight: number): FollowOp =>
  ({ op: "fol.target.weight", clip_id: clipId, weight });
export const opFolTargetAnchor = (clipId: string,
                                  anchor: string): FollowOp =>
  ({ op: "fol.target.anchor", clip_id: clipId, anchor });
export const opFolAnchor = (u: number, v: number): FollowOp =>
  ({ op: "fol.anchor", u, v });
export const opFolOffset = (x: number, y: number): FollowOp =>
  ({ op: "fol.offset", x, y });
export const opFolAxes = (axes: "both" | "x" | "y"): FollowOp =>
  ({ op: "fol.axes", axes });
export const opFolSmooth = (tauSeconds: number): FollowOp =>
  ({ op: "fol.smooth", tau_seconds: tauSeconds });
export const opFolTemporal = (f: {
  leadFrames?: number; lagFrames?: number;
}): FollowOp => ({
  // the staged op carries both fields — the contract's mutual-
  // exclusion check runs authoritatively at commit
  op: "fol.temporal",
  lead_frames: f.leadFrames ?? 0,
  lag_frames: f.lagFrames ?? 0 });
export const opFolDeadzone = (w: number, h: number): FollowOp =>
  ({ op: "fol.deadzone", w, h });
export const opFolFraming = (f: {
  adaptiveZoom?: boolean; margin?: number;
  minZoom?: number | null; maxZoom?: number | null;
  zoomTauSeconds?: number;
}): FollowOp => ({
  op: "fol.framing",
  ...(f.adaptiveZoom !== undefined
    ? { adaptive_zoom: f.adaptiveZoom } : {}),
  ...(f.margin !== undefined ? { margin: f.margin } : {}),
  ...(f.minZoom !== undefined ? { min_zoom: f.minZoom } : {}),
  ...(f.maxZoom !== undefined ? { max_zoom: f.maxZoom } : {}),
  ...(f.zoomTauSeconds !== undefined
    ? { zoom_tau_seconds: f.zoomTauSeconds } : {}) });
export const opFolPath = (f: {
  pathId?: string | null; mode?: "project" | "offset";
  offsetX?: number; offsetY?: number;
}): FollowOp => ({
  op: "fol.path",
  ...(f.pathId !== undefined ? { path_id: f.pathId } : {}),
  ...(f.mode !== undefined ? { mode: f.mode } : {}),
  ...(f.offsetX !== undefined ? { offset_x: f.offsetX } : {}),
  ...(f.offsetY !== undefined ? { offset_y: f.offsetY } : {}) });
export const opFolOverride = (f: {
  enabled?: boolean; dx?: number; dy?: number; zoomScale?: number;
}): FollowOp => ({
  op: "fol.override",
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
  ...(f.dx !== undefined ? { dx: f.dx } : {}),
  ...(f.dy !== undefined ? { dy: f.dy } : {}),
  ...(f.zoomScale !== undefined ? { zoom_scale: f.zoomScale } : {}) });
export const opFolFallback = (fallback: "hold" | "refuse"): FollowOp =>
  ({ op: "fol.fallback", fallback });
export const opFolReset = (keepTargets?: boolean): FollowOp => ({
  op: "fol.reset",
  ...(keepTargets !== undefined ? { keep_targets: keepTargets } : {}) });
