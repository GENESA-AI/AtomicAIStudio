/** AVEP-3-I3 (F) — bounded camera intent → typed governed plan.
 *
 * Same rule as every assistant grammar: deterministic parsing only,
 * recognized spans consumed verbatim, contradictions/ambiguity become
 * explicit issues, leftover meaningful words are reported. The output
 * is an ORDERED plan of governed commands — each step previews and
 * commits through the camera bridge only on explicit approval. The
 * create step's camera id resolves AFTER it commits (steps execute
 * strictly in order). No external AI, no free-form reasoning claims.
 *
 * Supported intent (documented grammar):
 *   framing   wide | establishing | medium | close-up |
 *             extreme close-up | centered | rule of thirds
 *             (left|right|upper-left|lower-right)
 *   motion    push in | pull out | pan left|right|up|down |
 *             tilt up|down | roll [N°] (clockwise|counter-clockwise)
 *   value     zoom to N | rotate to N° | move to X,Y
 *   duration  N seconds | N frames (motion-recipe span)
 *   easing    linear | hold | ease(-in-out)/smooth | bezier
 *   target    (new camera — default) | on camera 'NAME'
 *   assign    assign to this shot | assign as fallback
 *
 * Honest 2D semantics: framing presets are composition templates —
 * a 'close-up' frames a composition region; without subject geometry
 * there is no subject-relative guarantee.
 */

import {
  framingPreset, motionRecipe, type MotionRecipeId,
} from "../anim/camera/cameraPresets";
import type { CameraOp } from "../anim/cameraBridge";

/* camera-specific vocabulary only — bare 'zoom'/'pan' belong to the
 * spatial/anim grammars unless 'camera' is also present. */
export const CAMERA_TRIGGER =
  /\bcameras?\b|\bclose[- ]?ups?\b|\bextreme close[- ]?up\b|\bpush[- ]?in\b|\bpull[- ]?out\b|\bdolly\b|\bestablishing\b|\bwide shot\b|\bmedium shot\b|\broll\b|\btilts?\b/i;

export interface CameraOverrides {
  presetId?: string;
  motionId?: MotionRecipeId;
  zoomTo?: number;
  rotateTo?: number;
  moveTo?: [number, number];
  durationFrames?: number;
  interp?: "linear" | "hold" | "ease_in_out" | "bezier";
  cameraName?: string;      // 'on camera NAME' — existing row target
  newCameraName?: string;
  assign?: "shot" | "fallback" | false;
}

export interface CameraIntent {
  kind: "framing" | "motion" | "values" | "assign" | null;
  overrides: CameraOverrides;
  understood: string[];
  issues: string[];
}

const PRESET_WORDS: Array<[RegExp, string, string]> = [
  [/\bextreme close[- ]?ups?\b|\becu\b/i, "extreme_closeup",
    "extreme close-up"],
  [/\bclose[- ]?ups?\b|\bcu\b/i, "closeup", "close-up"],
  [/\bestablishing\b|\bestablishing shots?\b/i, "establishing",
    "establishing"],
  [/\bwide(?: shot)?\b/i, "wide", "wide"],
  [/\bmedium(?: shot)?\b/i, "medium", "medium"],
  [/\bcent(?:er|red)\b|\bcenter(?:ed)?\b/i, "center", "centered"],
  [/\b(?:rule of )?thirds? upper[- ]?left\b|\bupper[- ]?left third\b/i,
    "thirds_upper_left", "thirds upper-left"],
  [/\b(?:rule of )?thirds? lower[- ]?right\b|\blower[- ]?right third\b/i,
    "thirds_lower_right", "thirds lower-right"],
  [/\b(?:rule of )?thirds? left\b|\bleft third\b/i,
    "thirds_left", "thirds left"],
  [/\b(?:rule of )?thirds? right\b|\bright third\b/i,
    "thirds_right", "thirds right"],
];

const MOTION_WORDS: Array<[RegExp, MotionRecipeId, string]> = [
  [/\bpush[- ]?ins?\b|\bpush in\b|\bzooms? in\b/i, "push_in", "push in"],
  [/\bpull[- ]?outs?\b|\bpull out\b|\bzooms? out\b/i, "pull_out",
    "pull out"],
  [/\bpan (?:to the )?left\b|\bpans? left\b/i, "pan_left", "pan left"],
  [/\bpan (?:to the )?right\b|\bpans? right\b/i, "pan_right",
    "pan right"],
  [/\bpan (?:to the )?up\b|\bpans? up\b/i, "pan_up", "pan up"],
  [/\bpan (?:to the )?down\b|\bpans? down\b/i, "pan_down", "pan down"],
  [/\btilts? up\b/i, "tilt_up", "tilt up"],
  [/\btilts? down\b/i, "tilt_down", "tilt down"],
  [/\broll (?:counter[- ]?clockwise|ccw|left)\b|\bcounter[- ]?clockwise\b/i,
    "roll_ccw", "roll counter-clockwise"],
  [/\broll (?:clockwise|cw|right)\b|\bclockwise\b/i, "roll_cw",
    "roll clockwise"],
];

const STOPWORDS = new Set([
  "a", "an", "the", "it", "to", "of", "in", "on", "at", "my", "me",
  "do", "make", "use", "with", "for", "over", "last", "please", "and",
  "this", "that", "shot", "shots", "camera", "cameras", "create",
  "add", "apply", "want", "like", "would", "from", "by", "into",
  "onto", "across", "about", "around", "some", "just", "can", "could",
  "should", "i", "give", "set", "put", "its", "then", "them", "is",
  "be", "your", "you", "we", "let", "frame", "frames", "second",
  "seconds", "sec", "secs", "have", "has", "as", "new", "named",
  "called", "one", "two", "three",
]);

export function parseCameraIntent(
  text: string, fps: number,
): CameraIntent {
  const understood: string[] = [];
  const issues: string[] = [];
  const overrides: CameraOverrides = {};
  let kind: CameraIntent["kind"] = null;
  const consumed: Array<[number, number]> = [];
  const eat = (m: RegExpMatchArray | null): boolean => {
    if (m && m.index !== undefined) {
      consumed.push([m.index, m.index + m[0].length]);
      return true;
    }
    return false;
  };
  const free = (m: RegExpMatchArray | null) =>
    (m && !consumed.some(([a, b]) =>
      m.index! < b && m.index! + m[0].length > a) ? m : null);

  /* ── target: 'on camera NAME' / "named 'NAME'" ──────────────── */
  const named = free(text.match(
    /on (?:the )?camera ['"]([^'"]+)['"]|camera ['"]([^'"]+)['"]/i));
  if (named) {
    overrides.cameraName = named[1] ?? named[2];
    understood.push(`target camera '${overrides.cameraName}'`);
    eat(named);
  }
  const newNamed = free(text.match(
    /(?:new camera|name it|named|called)\s+['"]([^'"]+)['"]/i));
  if (newNamed) {
    overrides.newCameraName = newNamed[1];
    understood.push(`new camera named '${overrides.newCameraName}'`);
    eat(newNamed);
  }

  /* ── assignment ─────────────────────────────────────────────── */
  /* precedence: the explicit fallback/no-assign wording is checked
   * before the shot scope — 'assign the camera as fallback' is a
   * fallback request, not 'assign the camera' + leftover words. */
  const assignFb = free(text.match(
    /\b(?:as |to )?(?:the )?(?:timeline )?fallback\b|\bdefault camera\b/i));
  const noAssign = free(text.match(
    /\b(?:do not|don't|without) assign(?:ing|ment)?\b|\bno assignment\b/i));
  const assignShot = assignFb || noAssign ? null : free(text.match(
    /\bassign(?:ed)? (?:it |the camera |this camera )?to (?:this |the )?shot\b|\bassign (?:it |this |the )?(?:camera )?shot[- ]?level\b|\bassign (?:the )?camera\b/i));
  if (assignShot && assignFb) {
    issues.push("two assignment targets — say 'assign to this shot' " +
      "or 'as fallback', not both");
    eat(assignShot); eat(assignFb);
  } else if (noAssign) {
    overrides.assign = false;
    understood.push("no assignment — the camera stays unassigned");
    eat(noAssign);
  } else if (assignShot) {
    overrides.assign = "shot";
    understood.push("assign to this clip's shot");
    eat(assignShot);
  } else if (assignFb) {
    overrides.assign = "fallback";
    understood.push("assign as the timeline fallback camera");
    eat(assignFb);
  }

  /* ── framing presets ────────────────────────────────────────── */
  let preset: string | null = null;
  for (const [re, id, label] of PRESET_WORDS) {
    const m = free(text.match(re));
    if (!m) continue;
    if (preset && preset !== id) {
      issues.push(`mentions both '${label}' and another framing — ` +
        "one framing preset at a time");
      continue;
    }
    if (preset === id) continue;
    preset = id;
    understood.push(`framing: ${label}`);
    eat(m);
  }
  if (preset) {
    overrides.presetId = preset;
    kind = "framing";
  }

  /* ── motion recipes ─────────────────────────────────────────── */
  let motion: MotionRecipeId | null = null;
  for (const [re, id, label] of MOTION_WORDS) {
    const m = free(text.match(re));
    if (!m) continue;
    if (motion && motion !== id) {
      issues.push(`mentions both '${label}' and another motion — ` +
        "one motion recipe at a time");
      continue;
    }
    if (motion === id) continue;
    motion = id;
    understood.push(`motion: ${label}`);
    eat(m);
  }
  if (motion) {
    overrides.motionId = motion;
    kind = "motion";
  }

  /* ── explicit values ────────────────────────────────────────── */
  const zoomTo = free(text.match(
    /\bzoom (?:to|=)\s*(\d+(?:\.\d+)?)\b/i));
  const rotTo = free(text.match(
    /\b(?:rotate|roll) (?:to|=)\s*(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?)?\b/i));
  const moveTo = free(text.match(
    /\bmove (?:to|=)\s*(-?\d+(?:\.\d+)?)\s*[,x ]\s*(-?\d+(?:\.\d+)?)\b/i));
  const rollDeg = free(text.match(
    /\broll (?:by )?\s*(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?)\b/i));
  const given = [zoomTo, rotTo, moveTo].filter(Boolean).length;
  if (given > 1) {
    issues.push("multiple value targets — give one of " +
      "'zoom to N', 'rotate to N°' or 'move to X,Y' at a time");
  } else if (zoomTo) {
    overrides.zoomTo = Number(zoomTo[1]);
    kind = kind ?? "values";
    understood.push(`zoom to ${overrides.zoomTo}`);
    eat(zoomTo);
  } else if (rotTo) {
    overrides.rotateTo = Number(rotTo[1]);
    kind = kind ?? "values";
    understood.push(`rotate to ${overrides.rotateTo}°`);
    eat(rotTo);
  } else if (moveTo) {
    overrides.moveTo = [Number(moveTo[1]), Number(moveTo[2])];
    kind = kind ?? "values";
    understood.push(`move look-at to (${overrides.moveTo[0]}, ` +
      `${overrides.moveTo[1]})`);
    eat(moveTo);
  } else if (rollDeg && !motion) {
    overrides.rotateTo = Number(rollDeg[1]);
    kind = kind ?? "values";
    understood.push(`roll ${overrides.rotateTo}°`);
    eat(rollDeg);
  }

  /* ── duration + easing (shared span semantics) ──────────────── */
  const NUMWORD: Record<string, number> = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
    half: 0.5 };
  const durSec = free(text.match(
    /(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half)\s*(s|sec|secs|second|seconds)\b/i));
  const durF = free(text.match(
    /(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(f|fr|frame|frames)\b/i));
  if (durSec && durF) {
    issues.push(`two durations given (${durSec[0]}, ${durF[0]}) — ` +
      "say one, in seconds or frames");
  } else if (durSec) {
    const s = NUMWORD[durSec[1].toLowerCase()] ?? Number(durSec[1]);
    const f = Math.round(s * fps);
    if (!Number.isFinite(s) || s <= 0 || f < 1) {
      issues.push(`duration '${durSec[0]}' is not usable — must be > 0`);
    } else {
      overrides.durationFrames = f;
      understood.push(`duration ${s}s ≈ ${f}f`);
    }
    eat(durSec);
  } else if (durF) {
    const f = NUMWORD[durF[1].toLowerCase()] ?? Number(durF[1]);
    if (f < 1) {
      issues.push(`duration '${durF[0]}' is not usable — ≥ 1 frame`);
    } else {
      overrides.durationFrames = f;
      understood.push(`duration ${f}f`);
    }
    eat(durF);
  }

  const interpVals = new Set<string>();
  for (const m of text.matchAll(
    /\b(linear)\b|\b(hold|stepped?)\b|\b(ease[-_ ]?in[-_ ]?out)\b|\b(eased?|smooth(?:ly)?)\b|\b(bezier)\b/gi)) {
    const w = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5])
      .toLowerCase().replace(/[-_ ]/g, "");
    interpVals.add(w === "linear" ? "linear"
      : w === "hold" || w === "step" || w === "stepped" ? "hold"
      : w === "bezier" ? "bezier" : "ease_in_out");
    eat(m);
  }
  if (interpVals.size > 1) {
    issues.push(`conflicting easings (${[...interpVals]
      .join(", ")}) — say one of linear/hold/ease-in-out/bezier`);
  } else if (interpVals.size === 1) {
    overrides.interp = [...interpVals][0] as
      NonNullable<CameraOverrides["interp"]>;
    understood.push(`easing: ${overrides.interp.replace(/_/g, " ")}`);
  }

  /* leftover meaningful words — reported, never silently dropped. */
  const masked = text.split("").map((c, i) =>
    consumed.some(([a, b]) => i >= a && i < b) ? " " : c).join("");
  const leftovers = masked.toLowerCase().match(/[a-z-]+/g)
    ?.filter((w) => w.length >= 4 && !STOPWORDS.has(w)) ?? [];
  const KNOWN = new Set([
    "camera", "cameras", "close", "close-up", "closeup", "extreme",
    "establishing", "wide", "medium", "center", "centered", "centred",
    "third", "thirds", "rule", "upper", "lower", "left", "right",
    "push", "pull", "zoom", "zooms", "dolly", "pan", "pans", "tilt",
    "tilts", "roll", "rolls", "rotate", "rotation", "clockwise",
    "counter", "counter-clockwise", "move", "moves", "assign",
    "assigned", "assignment", "fallback", "default", "shot",
    "linear", "hold", "step", "stepped", "ease", "eased", "smooth",
    "smoothly", "bezier", "named", "called", "degree", "degrees",
    "lasting", "duration", "long", "value", "values", "keyframes",
    "keyframe", "keys", "level",
  ]);
  const unknown = leftovers.filter((w) => !KNOWN.has(w));
  if (unknown.length) {
    issues.push(`didn't understand: ${unknown
      .map((w) => `'${w}'`).join(", ")} — supported wording: a ` +
      "framing (wide/establishing/medium/close-up/extreme " +
      "close-up/centered/thirds …), a motion (push in/pull out/" +
      "pan/tilt/roll), a value (zoom to N · rotate to N° · move to " +
      "X,Y), a duration (3s/12f), easing (linear/hold/ease/bezier), " +
      "a target ('on camera NAME' / 'named NAME'), and an assignment " +
      "('assign to this shot' / 'as fallback' / 'don't assign')");
  }
  if (!kind && !overrides.assign && !issues.length) {
    issues.push("no camera intent understood — try 'close-up named " +
      "\"Hero\" assign to this shot', 'push in over 3s', 'pan left " +
      "ease-in-out', 'zoom to 2', or 'assign camera \"A\" as " +
      "fallback'");
  }
  return { kind, overrides, understood, issues };
}

/* ── the typed plan ──────────────────────────────────────────────── */

export interface CameraPlanStep {
  /** governed command type (cameraBridge.CAMERA_COMMAND_TYPES). */
  command: string;
  /** human-readable summary for the approval card. */
  label: string;
}

export interface CameraPlan {
  ok: boolean;
  steps: CameraPlanStep[];
  /** staged camera.ops for the camera.ops step. */
  ops: CameraOp[];
  /** which scope the assign step targets (none = no assign step). */
  assign: "shot" | "fallback" | null;
  /** resolved existing-camera target (when 'on camera NAME'). */
  targetCameraId: string | null;
  /** name for the camera.create step. */
  newCameraName: string | null;
  explain: string[];
  issues: string[];
}

/** Plan the governed camera steps for an intent. `existingCameras`
 * resolves the 'on camera NAME' target; `clipShotId`/`hasShotAssign`
 * gate the shot assignment. Steps: [camera.create?] → [camera.ops?] →
 * [timeline.camera.assign?]. A bare assignment intent needs no create
 * or ops step — the existing camera is reused. */
export function planCamera(
  intent: CameraIntent,
  ctx: {
    compW: number; compH: number;
    clipLocal: number; extentFrames: number;
    existingCameras: { id: string; name: string }[];
    hasShot: boolean;
    /** shot-scope assignment already present (replace disclosed). */
    shotCameraId: string | null;
    fallbackCameraId: string | null;
    selectedCameraId: string | null;
  },
): CameraPlan {
  const o = intent.overrides;
  const empty: CameraPlan = { ok: false, steps: [], ops: [],
    assign: null, targetCameraId: null, newCameraName: null,
    explain: [], issues: [...intent.issues] };
  if (!intent.kind && !o.assign) return empty;
  if (intent.issues.length) return empty;

  /* resolve the camera target */
  let targetId: string | null = null;
  let needsCreate = false;
  if (o.cameraName) {
    const row = ctx.existingCameras.find(
      (c) => c.name.toLowerCase() ===
        o.cameraName!.toLowerCase());
    if (!row) {
      empty.issues.push(`no camera named '${o.cameraName}' exists — ` +
        "create it first or drop the target");
      return empty;
    }
    targetId = row.id;
  } else if (intent.kind === null && o.assign) {
    /* assignment-only: 'assign camera X …' needs a named target, or
     * the currently selected camera. */
    targetId = ctx.selectedCameraId;
    if (!targetId) {
      empty.issues.push("no camera selected — say 'assign camera " +
        "'NAME' …' or select a camera in the Camera panel first");
      return empty;
    }
  } else {
    needsCreate = true;
  }

  const ops: CameraOp[] = [];
  const explain: string[] = [];
  const steps: CameraPlanStep[] = [];
  const name = o.newCameraName
    ?? (intent.kind === "framing"
      ? `assistant ${o.presetId?.replace(/_/g, " ")}`
      : intent.kind === "motion"
        ? `assistant ${o.motionId?.replace(/_/g, " ")}`
        : "assistant camera");

  if (needsCreate) {
    steps.push({ command: "camera.create",
      label: `create camera '${name}'` });
    explain.push(`Create a neutral camera '${name}'`);
  }

  if (intent.kind === "framing" && o.presetId) {
    const p = framingPreset(o.presetId, ctx.compW, ctx.compH)!;
    ops.push(...(Object.entries(p.statics) as [string, number][])
      .map(([param, value]) =>
        ({ op: "cam.static", param, value }) as CameraOp));
    explain.push(`${p.label}: statics ${Object.entries(p.statics)
      .map(([k, v]) => `${k}=${v}`).join(", ")} — ${p.note}`);
  } else if (intent.kind === "motion" && o.motionId) {
    const f0 = Math.max(0, Math.round(ctx.clipLocal));
    const dur = Math.min(
      o.durationFrames ?? Math.max(1, Math.round(ctx.extentFrames)),
      Math.max(1, Math.round(ctx.extentFrames)));
    const r = motionRecipe(o.motionId, ctx.compW, ctx.compH,
      f0, f0 + dur, o.interp ?? "ease_in_out");
    if (!r) {
      empty.issues.push("motion recipe needs a usable frame span");
      return empty;
    }
    ops.push(...r.ops);
    explain.push(`${r.label}: keys on ${r.params.join("/")} at ` +
      `clip-local ${f0}→${f0 + dur}` +
      (o.durationFrames ? " (your duration)" : " (the clip extent)") +
      ` · ${o.interp ?? "ease_in_out"} — ${r.note}`);
  } else if (intent.kind === "values") {
    if (o.zoomTo !== undefined) {
      ops.push({ op: "cam.static", param: "zoom", value: o.zoomTo });
      explain.push(`zoom = ${o.zoomTo}`);
    }
    if (o.rotateTo !== undefined) {
      ops.push({ op: "cam.static", param: "rotation_deg",
                 value: o.rotateTo });
      explain.push(`rotation = ${o.rotateTo}°`);
    }
    if (o.moveTo) {
      ops.push({ op: "cam.static", param: "cx", value: o.moveTo[0] },
               { op: "cam.static", param: "cy", value: o.moveTo[1] });
      explain.push(`look-at offset (${o.moveTo[0]}, ${o.moveTo[1]})`);
    }
  }

  /* the ops step precedes any assignment — order is create → ops →
   * assign, strictly. */
  if (ops.length) {
    steps.push({ command: "camera.ops",
      label: needsCreate
        ? `set ${ops.length} camera op(s)`
        : `update '${o.cameraName ??
            ctx.existingCameras.find((c) => c.id === targetId)?.name
            ?? "camera"}' (${ops.length} op(s))` });
  }

  /* assignment step */
  let assign: CameraPlan["assign"] = null;
  if (o.assign === "shot") {
    if (!ctx.hasShot) {
      empty.issues.push("the selected clip has no shot — only the " +
        "timeline fallback can carry a camera");
      return empty;
    }
    assign = "shot";
    steps.push({ command: "timeline.camera.assign",
      label: ctx.shotCameraId
        ? `replace this shot's camera (a camera cut)`
        : "assign to this clip's shot" });
    explain.push(ctx.shotCameraId
      ? "Replaces the shot's existing camera — a deterministic cut"
      : "Assigns the camera to this clip's shot");
  } else if (o.assign === "fallback") {
    assign = "fallback";
    steps.push({ command: "timeline.camera.assign",
      label: ctx.fallbackCameraId
        ? "replace the timeline fallback camera"
        : "set as the timeline fallback camera" });
    explain.push(ctx.fallbackCameraId
      ? "Replaces the existing timeline fallback"
      : "Sets the timeline fallback camera");
  }

  if (!ops.length && !assign) {
    /* a bare create with no parameters changes nothing — refuse. */
    empty.issues.push("nothing to do — add a framing, motion, value " +
      "or assignment to the request");
    return empty;
  }
  return { ok: true, steps, ops, assign,
    targetCameraId: needsCreate ? null : targetId,
    newCameraName: needsCreate ? name : null,
    explain, issues: [] };
}
