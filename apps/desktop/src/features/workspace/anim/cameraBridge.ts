/** AVEP-3-I3 — governed camera command bridge.
 *
 * Typed client for the seven I3 camera command types:
 * camera.create/update/duplicate/delete/ops (project entity commands —
 * the camera library is revisioned like the path library; camera.ops
 * stages the 20 canonical op names against a camera row's spec) and
 * timeline.camera.assign/unassign (timeline-scoped state pinned by
 * expected_timeline + the undo stack; shot_id targets a shot override,
 * null targets the timeline fallback). Every mutation rides the UCC
 * path — previewCommand → approval → commitCommand; the backend
 * planner is the authority and its 422s surface verbatim.
 */

import { commitCommand, previewCommand } from "../../../api/commands";
import type {
  CameraSpec, CommandProposal, TimelineDetail,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import { pinTimeline } from "./animBridge";

export const CAMERA_COMMAND_TYPES = [
  "camera.create", "camera.update", "camera.duplicate",
  "camera.delete", "camera.ops",
  "timeline.camera.assign", "timeline.camera.unassign",
] as const;
export type CameraCommandType = (typeof CAMERA_COMMAND_TYPES)[number];

/** Staged camera-op names (camera_store.CAMERA_OP_NAMES). Channel ops
 * target a param, not a clip — one channel per param per camera. */
export type CameraOpName =
  | "cam.enable" | "cam.static" | "cam.reset"
  | "key.set" | "key.delete" | "key.move" | "key.interp" | "key.curve"
  | "path.bind" | "path.unbind" | "path.enable" | "path.mode"
  | "path.direction" | "path.orientation" | "path.static"
  | "progress.set" | "progress.delete" | "progress.move"
  | "progress.interp" | "progress.curve" | "progress.reset";

export const CAMERA_BATCH_MAX_OPS = 64;
export type CameraOp = Record<string, unknown> & { op: CameraOpName };
export type CameraParam =
  "cx" | "cy" | "zoom" | "rotation_deg" | "anchor_x" | "anchor_y";

/* ── camera library payloads (project entity commands — no timeline
 * pin; expected_camera_revision guards stale library views) ──────── */

export const createCameraPayload = (f: {
  name: string; spec?: CameraSpec; enabled?: boolean;
}): Record<string, unknown> => ({
  name: f.name,
  ...(f.spec !== undefined ? { spec: f.spec } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
});

export const updateCameraPayload = (f: {
  cameraId: string; name?: string; spec?: CameraSpec;
  enabled?: boolean; expectedCameraRevision?: number;
}): Record<string, unknown> => ({
  camera_id: f.cameraId,
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.spec !== undefined ? { spec: f.spec } : {}),
  ...(f.enabled !== undefined ? { enabled: f.enabled } : {}),
  ...(f.expectedCameraRevision !== undefined
    ? { expected_camera_revision: f.expectedCameraRevision } : {}),
});

export const duplicateCameraPayload = (
  cameraId: string, name?: string,
): Record<string, unknown> => ({
  camera_id: cameraId, ...(name !== undefined ? { name } : {}),
});

export const deleteCameraPayload = (
  cameraId: string, expectedCameraRevision?: number,
): Record<string, unknown> => ({
  camera_id: cameraId,
  ...(expectedCameraRevision !== undefined
    ? { expected_camera_revision: expectedCameraRevision } : {}),
});

export const cameraOpsPayload = (f: {
  cameraId: string; ops: CameraOp[]; expectedCameraRevision?: number;
}): Record<string, unknown> => ({
  camera_id: f.cameraId, operations: f.ops,
  ...(f.expectedCameraRevision !== undefined
    ? { expected_camera_revision: f.expectedCameraRevision } : {}),
});

/* ── timeline assignment payloads (timeline-scoped — the expected_
 * timeline pin guards stale timeline views; shot_id null = the
 * timeline fallback assignment) ─────────────────────────────────── */

export const assignCameraPayload = (f: {
  detail: TimelineDetail; shotId: string | null; cameraId: string;
}): Record<string, unknown> => ({
  timeline_id: f.detail.id,
  shot_id: f.shotId, camera_id: f.cameraId,
  ...pinTimeline(f.detail),
});

export const unassignCameraPayload = (f: {
  detail: TimelineDetail; shotId: string | null;
}): Record<string, unknown> => ({
  timeline_id: f.detail.id, shot_id: f.shotId,
  ...pinTimeline(f.detail),
});

/* ── preview / commit ────────────────────────────────────────────── */

export async function previewCamera(
  projectId: string, commandType: CameraCommandType,
  payload: Record<string, unknown>,
): Promise<CommandProposal> {
  return previewCommand(projectId, commandType, payload);
}

export async function commitCamera(
  projectId: string, commandType: CameraCommandType,
  payload: Record<string, unknown>,
) {
  const rev = useApp.getState().currentProject()?.revision ?? 0;
  return commitCommand(projectId, rev, commandType, payload, "timeline");
}

/* ── op builders (normalized staged-op form) ─────────────────────── */

export const opCamEnable = (enabled: boolean): CameraOp =>
  ({ op: "cam.enable", enabled });
export const opCamStatic = (param: CameraParam,
                            value: number | null): CameraOp =>
  ({ op: "cam.static", param, value });
export const opCamReset = (f: {
  params?: CameraParam[]; clearKeys?: boolean; resetStatics?: boolean;
}): CameraOp => ({
  op: "cam.reset",
  ...(f.params !== undefined ? { params: f.params } : {}),
  ...(f.clearKeys !== undefined ? { clear_keys: f.clearKeys } : {}),
  ...(f.resetStatics !== undefined
    ? { reset_statics: f.resetStatics } : {}),
});

export const opKeySet = (param: CameraParam, f: {
  keyId?: string; frame?: number; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): CameraOp => ({
  op: "key.set", param,
  ...(f.keyId !== undefined ? { key_id: f.keyId } : {}),
  ...(f.frame !== undefined ? { frame: f.frame } : {}),
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opKeyDelete = (param: CameraParam, keyId: string): CameraOp =>
  ({ op: "key.delete", param, key_id: keyId });
export const opKeyMove = (param: CameraParam, f: {
  keyId: string; frame: number; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): CameraOp => ({
  op: "key.move", param, key_id: f.keyId, frame: f.frame,
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opKeyInterp = (param: CameraParam, interp: string,
                            keyId?: string): CameraOp =>
  ({ op: "key.interp", param, interp,
     ...(keyId !== undefined ? { key_id: keyId } : {}) });
export const opKeyCurve = (param: CameraParam, f: {
  keyId?: string; in?: Record<string, unknown> | null;
  out?: Record<string, unknown> | null; easing?: string;
  link?: boolean; reset?: boolean;
}): CameraOp => ({
  op: "key.curve", param,
  ...(f.keyId !== undefined ? { key_id: f.keyId } : {}),
  ...(f.in !== undefined ? { in: f.in } : {}),
  ...(f.out !== undefined ? { out: f.out } : {}),
  ...(f.easing !== undefined ? { easing: f.easing } : {}),
  ...(f.link !== undefined ? { link: f.link } : {}),
  ...(f.reset !== undefined ? { reset: f.reset } : {}),
});

export const opPathBind = (pathId: string, f?: {
  mode?: "parametric" | "distance"; direction?: "forward" | "reverse";
  orientation?: "none" | "tangent"; orientationOffsetDeg?: number;
  staticProgress?: number | null; enabled?: boolean;
}): CameraOp => ({
  op: "path.bind", path_id: pathId,
  ...(f?.mode !== undefined ? { mode: f.mode } : {}),
  ...(f?.direction !== undefined ? { direction: f.direction } : {}),
  ...(f?.orientation !== undefined
    ? { orientation: f.orientation } : {}),
  ...(f?.orientationOffsetDeg !== undefined
    ? { orientation_offset_deg: f.orientationOffsetDeg } : {}),
  ...(f?.staticProgress !== undefined
    ? { static_progress: f.staticProgress } : {}),
  ...(f?.enabled !== undefined ? { enabled: f.enabled } : {}),
});
export const opPathUnbind = (): CameraOp => ({ op: "path.unbind" });
export const opPathEnable = (enabled: boolean): CameraOp =>
  ({ op: "path.enable", enabled });
export const opPathMode = (
  mode: "parametric" | "distance"): CameraOp =>
  ({ op: "path.mode", mode });
export const opPathDirection = (
  direction: "forward" | "reverse"): CameraOp =>
  ({ op: "path.direction", direction });
export const opPathOrientation = (orientation: "none" | "tangent",
                                  offsetDeg?: number): CameraOp =>
  ({ op: "path.orientation", orientation,
     ...(offsetDeg !== undefined ? { offset_deg: offsetDeg } : {}) });
export const opPathStatic = (value: number | null): CameraOp =>
  ({ op: "path.static", value });

export const opProgressSet = (f: {
  keyId?: string; frame?: number; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): CameraOp => ({
  op: "progress.set",
  ...(f.keyId !== undefined ? { key_id: f.keyId } : {}),
  ...(f.frame !== undefined ? { frame: f.frame } : {}),
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opProgressDelete = (keyId: string): CameraOp =>
  ({ op: "progress.delete", key_id: keyId });
export const opProgressMove = (f: {
  keyId: string; frame: number; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): CameraOp => ({
  op: "progress.move", key_id: f.keyId, frame: f.frame,
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opProgressInterp = (interp: string,
                                 keyId?: string): CameraOp =>
  ({ op: "progress.interp", interp,
     ...(keyId !== undefined ? { key_id: keyId } : {}) });
export const opProgressCurve = (f: {
  keyId?: string; in?: Record<string, unknown> | null;
  out?: Record<string, unknown> | null; easing?: string;
  link?: boolean; reset?: boolean;
}): CameraOp => ({
  op: "progress.curve",
  ...(f.keyId !== undefined ? { key_id: f.keyId } : {}),
  ...(f.in !== undefined ? { in: f.in } : {}),
  ...(f.out !== undefined ? { out: f.out } : {}),
  ...(f.easing !== undefined ? { easing: f.easing } : {}),
  ...(f.link !== undefined ? { link: f.link } : {}),
  ...(f.reset !== undefined ? { reset: f.reset } : {}),
});
export const opProgressReset = (f: {
  clearKeys?: boolean; resetStatic?: boolean;
}): CameraOp => ({
  op: "progress.reset",
  ...(f.clearKeys !== undefined ? { clear_keys: f.clearKeys } : {}),
  ...(f.resetStatic !== undefined ? { reset_static: f.resetStatic } : {}),
});
