/** AVEP-3-I1 — governed spatial command bridge.
 *
 * Typed client for the seven I1 spatial command types:
 * spatial.path.create/update/duplicate/delete (project entity
 * commands — the path library is revisioned like the preset library)
 * and timeline.spatial.bind/unbind/update (clip-scoped timeline state
 * pinned by expected_timeline + the undo stack). Every mutation rides
 * the UCC path — previewCommand → approval → commitCommand; the
 * backend planner is the authority and its 422s surface verbatim.
 */

import { commitCommand, previewCommand } from "../../../api/commands";
import type {
  CommandProposal, SpatialPathGeometry, TimelineDetail,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import { pinTimeline } from "./animBridge";

export const SPATIAL_COMMAND_TYPES = [
  "spatial.path.create", "spatial.path.update",
  "spatial.path.duplicate", "spatial.path.delete",
  "timeline.spatial.bind", "timeline.spatial.unbind",
  "timeline.spatial.update",
  "spatial.template.create", "spatial.template.update",
  "spatial.template.duplicate", "spatial.template.delete",
] as const;
export type SpatialCommandType = (typeof SPATIAL_COMMAND_TYPES)[number];

/** Staged binding-op names (spatial_store._SPATIAL_OP_FIELDS). */
export type SpatialOpName =
  | "spatial.enable" | "spatial.mode" | "spatial.direction"
  | "spatial.orientation" | "spatial.static"
  | "progress.set" | "progress.delete" | "progress.move"
  | "progress.interp" | "progress.curve" | "progress.reset";

export const SPATIAL_BATCH_MAX_OPS = 64;
export type SpatialOp = Record<string, unknown> & { op: SpatialOpName };

/* ── payload builders ────────────────────────────────────────────── */

export function bindPayload(
  detail: TimelineDetail, clipId: string, pathId: string,
  fields?: Partial<{
    enabled: boolean; mode: string; direction: string;
    orientation: string; orientation_offset_deg: number;
    time_domain: string; static_progress: number | null;
  }>,
): Record<string, unknown> {
  return {
    timeline_id: detail.id, clip_id: clipId, path_id: pathId,
    ...(fields ?? {}), ...pinTimeline(detail),
  };
}

export function unbindPayload(
  detail: TimelineDetail, clipId: string,
): Record<string, unknown> {
  return {
    timeline_id: detail.id, clip_id: clipId, ...pinTimeline(detail),
  };
}

export function updatePayload(
  detail: TimelineDetail, clipId: string, ops: SpatialOp[],
): Record<string, unknown> {
  return {
    timeline_id: detail.id, clip_id: clipId,
    operations: ops, ...pinTimeline(detail),
  };
}

/* ── preview / commit ────────────────────────────────────────────── */

export async function previewSpatial(
  projectId: string, commandType: SpatialCommandType,
  payload: Record<string, unknown>,
): Promise<CommandProposal> {
  return previewCommand(projectId, commandType, payload);
}

export async function commitSpatial(
  projectId: string, commandType: SpatialCommandType,
  payload: Record<string, unknown>,
) {
  const rev = useApp.getState().currentProject()?.revision ?? 0;
  return commitCommand(projectId, rev, commandType, payload, "timeline");
}

/* ── op builders (normalized staged-op form) ─────────────────────── */

export const opEnable = (clipId: string, enabled: boolean): SpatialOp =>
  ({ op: "spatial.enable", clip_id: clipId, enabled });
export const opMode = (clipId: string,
                       mode: "parametric" | "distance"): SpatialOp =>
  ({ op: "spatial.mode", clip_id: clipId, mode });
export const opDirection = (clipId: string,
                            direction: "forward" | "reverse"): SpatialOp =>
  ({ op: "spatial.direction", clip_id: clipId, direction });
export const opOrientation = (clipId: string, orientation: "none" | "tangent",
                              offsetDeg?: number): SpatialOp =>
  ({ op: "spatial.orientation", clip_id: clipId, orientation,
     ...(offsetDeg !== undefined ? { offset_deg: offsetDeg } : {}) });
export const opStatic = (clipId: string,
                         value: number | null): SpatialOp =>
  ({ op: "spatial.static", clip_id: clipId, value });
export const opProgressSet = (clipId: string, f: {
  keyId?: string; frame?: number; frameDomain?: string; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): SpatialOp => ({
  op: "progress.set", clip_id: clipId,
  ...(f.keyId !== undefined ? { key_id: f.keyId } : {}),
  ...(f.frame !== undefined ? { frame: f.frame } : {}),
  ...(f.frameDomain !== undefined ? { frame_domain: f.frameDomain } : {}),
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opProgressDelete = (clipId: string, keyId: string): SpatialOp =>
  ({ op: "progress.delete", clip_id: clipId, key_id: keyId });
export const opProgressMove = (clipId: string, f: {
  keyId: string; frame: number; frameDomain?: string; value?: number;
  interp?: string; curve?: Record<string, unknown>; replace?: boolean;
}): SpatialOp => ({
  op: "progress.move", clip_id: clipId, key_id: f.keyId, frame: f.frame,
  ...(f.frameDomain !== undefined ? { frame_domain: f.frameDomain } : {}),
  ...(f.value !== undefined ? { value: f.value } : {}),
  ...(f.interp !== undefined ? { interp: f.interp } : {}),
  ...(f.curve !== undefined ? { curve: f.curve } : {}),
  ...(f.replace !== undefined ? { replace: f.replace } : {}),
});
export const opProgressInterp = (clipId: string, interp: string,
                                 keyId?: string): SpatialOp =>
  ({ op: "progress.interp", clip_id: clipId, interp,
     ...(keyId !== undefined ? { key_id: keyId } : {}) });
export const opProgressReset = (clipId: string, f: {
  clearKeys?: boolean; resetStatic?: boolean;
}): SpatialOp => ({
  op: "progress.reset", clip_id: clipId,
  ...(f.clearKeys !== undefined ? { clear_keys: f.clearKeys } : {}),
  ...(f.resetStatic !== undefined ? { reset_static: f.resetStatic } : {}),
});

/* ── path library payloads (project entity commands — no timeline
 *  pin; expected_path_revision guards stale library views) ───────── */

export const createPathPayload = (
  name: string, geometry: SpatialPathGeometry,
): Record<string, unknown> => ({ name, geometry });

export const updatePathPayload = (f: {
  pathId: string; name?: string; geometry?: SpatialPathGeometry;
  expectedPathRevision?: number;
}): Record<string, unknown> => ({
  path_id: f.pathId,
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.geometry !== undefined ? { geometry: f.geometry } : {}),
  ...(f.expectedPathRevision !== undefined
    ? { expected_path_revision: f.expectedPathRevision } : {}),
});

export const duplicatePathPayload = (
  pathId: string, name?: string,
): Record<string, unknown> => ({
  path_id: pathId, ...(name !== undefined ? { name } : {}),
});

export const deletePathPayload = (
  pathId: string, expectedPathRevision?: number,
): Record<string, unknown> => ({
  path_id: pathId,
  ...(expectedPathRevision !== undefined
    ? { expected_path_revision: expectedPathRevision } : {}),
});

/* ── durable template library payloads (AVEP-3-I2 — project entity
 * commands; expected_template_revision guards stale library views) ── */

export const createTemplatePayload = (f: {
  name: string; template: unknown;
  scope?: "project" | "shared"; description?: string;
  provenance?: Record<string, unknown>;
}): Record<string, unknown> => ({
  name: f.name, template: f.template,
  ...(f.scope !== undefined ? { scope: f.scope } : {}),
  ...(f.description !== undefined ? { description: f.description } : {}),
  ...(f.provenance !== undefined ? { provenance: f.provenance } : {}),
});

export const updateTemplatePayload = (f: {
  templateId: string; name?: string; description?: string;
  template?: unknown; expectedTemplateRevision?: number;
}): Record<string, unknown> => ({
  template_id: f.templateId,
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.description !== undefined ? { description: f.description } : {}),
  ...(f.template !== undefined ? { template: f.template } : {}),
  ...(f.expectedTemplateRevision !== undefined
    ? { expected_template_revision: f.expectedTemplateRevision } : {}),
});

export const duplicateTemplatePayload = (f: {
  templateId: string; name?: string; scope?: "project" | "shared";
}): Record<string, unknown> => ({
  template_id: f.templateId,
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.scope !== undefined ? { scope: f.scope } : {}),
});

export const deleteTemplatePayload = (
  templateId: string, expectedTemplateRevision?: number,
): Record<string, unknown> => ({
  template_id: templateId,
  ...(expectedTemplateRevision !== undefined
    ? { expected_template_revision: expectedTemplateRevision } : {}),
});
