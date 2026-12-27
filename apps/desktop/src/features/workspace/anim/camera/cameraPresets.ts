/** AVEP-3-I3 (D) — cinematic framing presets and authored-motion
 * recipes for the 2D composition-space camera.
 *
 * Presets produce EXPLICIT camera parameters or governed camera.ops
 * proposals — they are composition templates, not guarantees of
 * subject-relative shot size: without actual subject geometry a
 * "close-up" frames a region of the composition, not a detected face.
 * Every preset maps honest 2D translation/zoom/roll — never labelled
 * perspective change, depth of field or 3D parallax.
 *
 * Conventions (camera.py):
 *   cx/cy        look-at offset from composition center, comp units
 *   zoom         ≥ 1 magnifies (frames less); < 1 widens
 *   rotation_deg CCW roll about the pivot (look-at + anchor)
 * "Centered" fractions address composition-relative points —
 * e.g. thirds-left means the look-at sits on the left vertical third
 * line (cx = −W/6).
 */

import type { CameraOp } from "../cameraBridge";

export interface FramingPreset {
  id: string;
  label: string;
  /** honest description surfaced in the UI/assistant explain. */
  note: string;
  statics: { cx: number; cy: number; zoom: number;
             rotation_deg?: number };
}

/** Static framing presets — composition-relative. `thirds` variants
 * aim the look-at at a rule-of-thirds intersection; "center" is the
 * neutral look-at. */
export function framingPreset(
  id: string, compW: number, compH: number): FramingPreset | null {
  const w6 = compW / 6, h6 = compH / 6;
  const table: Record<string, FramingPreset> = {
    establishing: { id, label: "Establishing",
      note: "widest framing — zoom-out 0.6× centered; a composition " +
        "template (2D zoom-out, not a physical dolly back)",
      statics: { cx: 0, cy: 0, zoom: 0.6 } },
    wide: { id, label: "Wide",
      note: "wide framing — 0.8× centered",
      statics: { cx: 0, cy: 0, zoom: 0.8 } },
    medium: { id, label: "Medium",
      note: "medium framing — 1.5× centered",
      statics: { cx: 0, cy: 0, zoom: 1.5 } },
    closeup: { id, label: "Close-up",
      note: "close framing — 2.5× centered on the upper third " +
        "intersection; composition-relative (no subject detection)",
      statics: { cx: 0, cy: -h6, zoom: 2.5 } },
    extreme_closeup: { id, label: "Extreme close-up",
      note: "extreme close framing — 5× centered on the upper third " +
        "intersection; composition-relative",
      statics: { cx: 0, cy: -h6, zoom: 5.0 } },
    center: { id, label: "Centered",
      note: "neutral look-at, 1× — the identity framing",
      statics: { cx: 0, cy: 0, zoom: 1.0 } },
    thirds_left: { id, label: "Thirds · left",
      note: "look-at on the left third line, 1.3×",
      statics: { cx: -w6, cy: 0, zoom: 1.3 } },
    thirds_right: { id, label: "Thirds · right",
      note: "look-at on the right third line, 1.3×",
      statics: { cx: w6, cy: 0, zoom: 1.3 } },
    thirds_upper_left: { id, label: "Thirds · upper-left",
      note: "look-at on the upper-left third intersection, 1.3×",
      statics: { cx: -w6, cy: -h6, zoom: 1.3 } },
    thirds_lower_right: { id, label: "Thirds · lower-right",
      note: "look-at on the lower-right third intersection, 1.3×",
      statics: { cx: w6, cy: h6, zoom: 1.3 } },
  };
  return table[id] ?? null;
}

export const FRAMING_PRESET_IDS = [
  "establishing", "wide", "medium", "closeup", "extreme_closeup",
  "center", "thirds_left", "thirds_right",
  "thirds_upper_left", "thirds_lower_right",
] as const;

/** Authored-motion recipe ids — each produces a deterministic
 * two-key channel animation between startFrame and endFrame (clip-
 * local frames for the assigned shot's camera). */
export const MOTION_RECIPE_IDS = [
  "push_in", "pull_out", "pan_left", "pan_right", "pan_up", "pan_down",
  "tilt_up", "tilt_down", "roll_cw", "roll_ccw",
] as const;
export type MotionRecipeId = (typeof MOTION_RECIPE_IDS)[number];

export interface MotionRecipe {
  id: MotionRecipeId;
  label: string;
  note: string;
  /** staged camera.ops the recipe produces (key.set pairs + optional
   * cam.statics to seed the start pose). */
  ops: CameraOp[];
  /** human-readable affected parameters for the approval card. */
  params: string[];
}

export function motionRecipe(
  id: MotionRecipeId, compW: number, compH: number,
  startFrame: number, endFrame: number, interp = "ease_in_out",
): MotionRecipe | null {
  if (endFrame <= startFrame) return null;
  const key = (param: string, frame: number, value: number): CameraOp =>
    ({ op: "key.set", param, frame, value, interp });
  const table: Record<MotionRecipeId, () => MotionRecipe> = {
    push_in: () => ({
      id, label: "Push in",
      note: "2D zoom 1×→1.6× — magnifies the composition; a framing " +
        "zoom, not physical dolly movement or perspective change",
      params: ["zoom"],
      ops: [key("zoom", startFrame, 1.0), key("zoom", endFrame, 1.6)],
    }),
    pull_out: () => ({
      id, label: "Pull out",
      note: "2D zoom 1.6×→1× — widening reveal, not a physical dolly",
      params: ["zoom"],
      ops: [key("zoom", startFrame, 1.6), key("zoom", endFrame, 1.0)],
    }),
    pan_left: () => ({
      id, label: "Pan left",
      note: "look-at travels right→left across ¼ of the composition " +
        "(2D translation — a reframing pan, not a camera-body swivel)",
      params: ["cx"],
      ops: [key("cx", startFrame, compW / 8),
            key("cx", endFrame, -compW / 8)],
    }),
    pan_right: () => ({
      id, label: "Pan right",
      note: "look-at travels left→right across ¼ of the composition",
      params: ["cx"],
      ops: [key("cx", startFrame, -compW / 8),
            key("cx", endFrame, compW / 8)],
    }),
    pan_up: () => ({
      id, label: "Pan up",
      note: "look-at travels down→up across ¼ of the composition",
      params: ["cy"],
      ops: [key("cy", startFrame, compH / 8),
            key("cy", endFrame, -compH / 8)],
    }),
    pan_down: () => ({
      id, label: "Pan down",
      note: "look-at travels up→down across ¼ of the composition",
      params: ["cy"],
      ops: [key("cy", startFrame, -compH / 8),
            key("cy", endFrame, compH / 8)],
    }),
    tilt_up: () => ({
      id, label: "Tilt-style reframe up",
      note: "vertical reframing −⅛→+⅛ comp height (2D translation — " +
        "a tilt-STYLE move, not a lens tilt)",
      params: ["cy"],
      ops: [key("cy", startFrame, -compH / 8),
            key("cy", endFrame, compH / 8)],
    }),
    tilt_down: () => ({
      id, label: "Tilt-style reframe down",
      note: "vertical reframing +⅛→−⅛ comp height",
      params: ["cy"],
      ops: [key("cy", startFrame, compH / 8),
            key("cy", endFrame, -compH / 8)],
    }),
    roll_cw: () => ({
      id, label: "Roll clockwise",
      note: "0°→+8° roll about the pivot (2D rotation)",
      params: ["rotation_deg"],
      ops: [key("rotation_deg", startFrame, 0),
            key("rotation_deg", endFrame, 8)],
    }),
    roll_ccw: () => ({
      id, label: "Roll counter-clockwise",
      note: "0°→−8° roll about the pivot",
      params: ["rotation_deg"],
      ops: [key("rotation_deg", startFrame, 0),
            key("rotation_deg", endFrame, -8)],
    }),
  };
  return table[id]?.() ?? null;
}
