/** AVEP-3-I2 — bounded spatial-motion intent → typed governed plan.
 *
 * Same rule as every assistant grammar: deterministic parsing only,
 * recognized spans consumed verbatim, contradictions/ambiguity become
 * explicit issues, leftover meaningful words are reported. The output
 * is an ORDERED plan of governed commands — each step previews and
 * commits through the spatial bridge only on explicit approval. The
 * bind step resolves the path identity AFTER the create step commits
 * (steps execute strictly in order). No external AI, no free-form
 * reasoning claims.
 *
 * Supported intent (documented grammar):
 *   shape     entrance | exit | curved entrance | arc | s-curve |
 *             orbit/loop | sweep
 *   direction from the left|right|top|bottom
 *   duration  N seconds | N frames (progress-key span)
 *   easing    linear | hold | ease-in-out/eased/smooth | bezier
 *   mode      "constant speed" → distance | "parametric"
 *   orient    "along the path" | "tangent" | "facing <N>°" | "no orientation"
 *   reverse   "in reverse" | "backwards"
 */

import type { SpatialPathGeometry } from "../../../api/types";
import type { BuiltInId } from "../anim/spatial/pathTemplates";
import { builtinGeometry } from "../anim/spatial/pathTemplates";

export const SPATIAL_TRIGGER =
  /\b(?:motion )?paths?\b|\bspatial\b|\borbits?\b|\bloops?\b|\bsweeps?\b|\barcs?\b|\bs-?curves?\b|\bentrances?\b|\bexits?\b|\bmove(?:s|ment)? along\b/i;

export interface SpatialOverrides {
  /** travel heading — 'to the X' / 'Xward' wording. */
  direction?: "left" | "right" | "top" | "bottom";
  /** named origin — 'from the X'; the plan converts it to the
   * OPPOSITE travel heading (an entrance from the left travels
   * rightward). */
  origin?: "left" | "right" | "top" | "bottom";
  durationFrames?: number;
  interp?: "linear" | "hold" | "ease_in_out" | "bezier";
  mode?: "parametric" | "distance";
  orientation?: "none" | "tangent";
  orientationOffsetDeg?: number;
  reverse?: boolean;
}

export interface SpatialIntent {
  shape: BuiltInId | null;
  overrides: SpatialOverrides;
  understood: string[];
  issues: string[];
}

const SHAPE_WORDS: Array<[RegExp, BuiltInId, string]> = [
  [/\bcurved entrance\b|\bsmooth entrance\b/i, "curved_entrance",
    "curved entrance"],
  [/\bentrances?\b|\bcomes? in\b|\bbrings? in\b/i, "entrance",
    "straight entrance"],
  [/\bexits?\b|\bgoes? out\b|\bleaves?\b/i, "exit", "straight exit"],
  [/\bs-?curves?\b/i, "s_curve", "s-curve"],
  [/\borbits?\b|\bclosed loops?\b|\bloops?\b/i, "orbit",
    "orbit / closed loop"],
  [/\barcs?\b/i, "arc", "arc"],
  [/\bsweeps?\b|\btraverse\b/i, "sweep", "directional sweep"],
];

const STOPWORDS = new Set([
  "a", "an", "the", "it", "to", "of", "in", "on", "at", "my", "me",
  "do", "make", "use", "with", "for", "over", "last", "please", "and",
  "this", "that", "clip", "clips", "path", "motion", "spatial",
  "create", "add", "apply", "want", "like", "would", "from", "by",
  "into", "onto", "across", "about", "around", "some", "just", "can",
  "could", "should", "i", "give", "set", "put", "its", "then", "them",
  "is", "be", "your", "you", "we", "let", "frame", "frames", "second",
  "seconds", "sec", "secs", "have", "has", "have", "three", "two",
  "one", "give", "give",
]);

export function parseSpatialIntent(
  text: string, fps: number,
): SpatialIntent {
  const understood: string[] = [];
  const issues: string[] = [];
  const overrides: SpatialOverrides = {};
  let shape: BuiltInId | null = null;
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

  for (const [re, id, label] of SHAPE_WORDS) {
    const m = free(text.match(re));
    if (!m) continue;
    if (shape && shape !== id) {
      issues.push(`mentions both '${label}' and another shape — ` +
        "say one shape at a time (entrance/exit/curved entrance/" +
        "arc/s-curve/orbit/sweep)");
      continue;
    }
    if (shape === id) continue;
    shape = id;
    understood.push(`shape: ${label}`);
    eat(m);
  }

  const dirFrom = free(text.match(
    /from the (left|right|top|bottom)\b/i));
  const dirTo = free(text.match(
    /\bto the (left|right|top|bottom)\b|\b(left|right|up|down)wards?\b/i));
  if (dirFrom && dirTo) {
    issues.push(`two directions given ('${dirFrom[0]}' and ` +
      `'${dirTo[0]}') — say one origin ('from the left') or one ` +
      "heading ('to the right' / 'downward')");
  } else if (dirFrom) {
    overrides.origin = dirFrom[1].toLowerCase() as
      NonNullable<SpatialOverrides["origin"]>;
    understood.push(`origin: from the ${overrides.origin}`);
    eat(dirFrom);
  } else if (dirTo) {
    const d = (dirTo[1] ?? dirTo[2]).toLowerCase();
    overrides.direction = (d === "up" ? "top" : d === "down" ? "bottom"
      : d) as SpatialOverrides["direction"];
    understood.push(`direction: toward ${overrides.direction}`);
    eat(dirTo);
  }

  const NUMWORD: Record<string, number> = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
    half: 0.5 };
  const durSec = free(text.match(
    /(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half)\s*(s|sec|secs|second|seconds)\b/i));
  const durF = free(text.match(
    /(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(f|fr|frame|frames)\b/i));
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

  /* every easing word in the sentence is consumed; same-valued repeats
   * ("smooth ... ease-in-out") are fine, distinct values refuse. */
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
      NonNullable<SpatialOverrides["interp"]>;
    understood.push(`easing: ${overrides.interp.replace(/_/g, " ")}`);
  }

  if (free(text.match(/\bconstant speed\b|\beven speed\b|\bdistance[- ]based\b/i))) {
    overrides.mode = "distance";
    understood.push("progress: distance (constant speed)");
    eat(text.match(/\bconstant speed\b|\beven speed\b|\bdistance[- ]based\b/i));
  } else if (free(text.match(/\bparametric\b/i))) {
    overrides.mode = "parametric";
    understood.push("progress: parametric");
    eat(text.match(/\bparametric\b/i));
  }

  const orient = free(text.match(
    /\b(?:oriented?|facing|orient) (?:along|with|to) (?:the )?path\b|\btangent(?:ial|ially)?\b|\balong the path\b/i));
  if (orient) {
    overrides.orientation = "tangent";
    understood.push("orientation: along the path (tangent)");
    eat(orient);
  } else if (free(text.match(/\bno (?:orientation|rotation|turning)\b/i))) {
    overrides.orientation = "none";
    understood.push("orientation: none");
    eat(text.match(/\bno (?:orientation|rotation|turning)\b/i));
  }
  const off = free(text.match(/(?:offset|facing)\s*(?:of|by)?\s*(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?)/i));
  if (off) {
    overrides.orientationOffsetDeg = Number(off[1]);
    understood.push(`orientation offset ${off[1]}°`);
    eat(off);
  }

  if (free(text.match(/\bin reverse\b|\bbackwards?\b|\breversed\b/i))) {
    overrides.reverse = true;
    understood.push("direction of travel: reverse");
    eat(text.match(/\bin reverse\b|\bbackwards?\b|\breversed\b/i));
  }

  /* leftover meaningful words — reported, never silently dropped. */
  const masked = text.split("").map((c, i) =>
    consumed.some(([a, b]) => i >= a && i < b) ? " " : c).join("");
  const leftovers = masked.toLowerCase().match(/[a-z-]+/g)
    ?.filter((w) => w.length >= 4 && !STOPWORDS.has(w)) ?? [];
  const KNOWN = new Set([
    "entrance", "entrances", "exit", "exits", "curved", "straight",
    "smooth", "smoothly", "arc", "arcs", "s-curve", "scurve", "curve",
    "curves", "orbit", "orbits", "loop", "loops", "closed", "sweep",
    "sweeps", "traverse", "come", "comes", "go", "goes", "leave",
    "leaves", "bring", "brings", "left", "right", "top", "bottom",
    "upwards", "downwards", "upward", "downward", "linear", "hold",
    "step", "stepped", "ease", "eased", "eases", "bezier", "constant",
    "even", "speed", "distance", "based", "distance-based",
    "parametric", "oriented", "orient", "facing", "along", "tangent",
    "tangentially", "tangential", "orientation", "rotation", "turning",
    "offset", "degree", "degrees", "reverse", "reversed", "backwards",
    "backward", "lasting", "duration", "long", "move", "moves",
    "movement", "in-out", "mode", "key", "keys", "keyframe",
    "keyframes", "value", "unit", "units", "enter", "enters",
  ]);
  const unknown = leftovers.filter((w) => !KNOWN.has(w));
  if (unknown.length) {
    issues.push(`didn't understand: ${unknown
      .map((w) => `'${w}'`).join(", ")} — supported wording: a shape ` +
      "(entrance/exit/curved entrance/arc/s-curve/orbit/sweep), a " +
      "direction (from the left…), a duration (3s/12f), easing " +
      "(linear/hold/ease/bezier), progress mode (constant speed/" +
      "parametric), orientation (along the path · no orientation · " +
      "offset N°), or 'in reverse'");
  }
  if (!shape && !issues.length) {
    issues.push("no spatial shape understood — try 'entrance from " +
      "the left', 'curved entrance 3s', 'orbit', 'arc to the right', " +
      "'s-curve', or 'sweep downward'");
  }
  return { shape, overrides, understood, issues };
}

/* ── the typed plan ──────────────────────────────────────────────── */

export interface SpatialPlanStep {
  /** governed command type (spatialBridge.SPATIAL_COMMAND_TYPES). */
  command: string;
  /** human-readable summary for the approval card. */
  label: string;
}

export interface SpatialPlan {
  ok: boolean;
  steps: SpatialPlanStep[];
  geometry: SpatialPathGeometry | null;
  /** binding-update ops for the timeline.spatial.update step. */
  ops: Record<string, unknown>[];
  explain: string[];
  issues: string[];
}

/** Plan entrance/exit/… for a clip in a composition box. The bind +
 * progress steps reference the to-be-created path by a placeholder —
 * the panel resolves the actual row id after step 1 commits (ordered
 * execution). */
export function planSpatial(
  intent: SpatialIntent,
  ctx: { compW: number; compH: number; extentFrames: number;
         clipStartLocal: number; fps: number; hasBinding: boolean },
): SpatialPlan {
  if (!intent.shape || intent.issues.length) {
    return { ok: false, steps: [], geometry: null, ops: [],
      explain: [], issues: intent.issues };
  }
  const o = intent.overrides;
  /* 'from the X' is an origin → travel is the opposite heading;
   * 'to the X'/'Xward' is already a travel heading. Default enters
   * left→right for entrance shapes and traverses left→right for the
   * rest. */
  const OPP: Record<string, "left" | "right" | "top" | "bottom"> = {
    left: "right", right: "left", top: "bottom", bottom: "top" };
  const direction = o.direction
    ?? (o.origin ? OPP[o.origin] : "right");
  const geometry = builtinGeometry(intent.shape,
    { direction, compW: ctx.compW, compH: ctx.compH });
  const spec = intent.shape;
  const explain = [
    `Create a ${spec.replace(/_/g, " ")} path (` +
      (o.origin ? `from the ${o.origin}` : `traveling ${direction}`) +
      ") in composition coordinates",
    ctx.hasBinding
      ? "Bind this clip to the new path — the existing binding is " +
        "NOT replaced; unbind it first (the plan refuses silently " +
        "replacing it)"
      : "Bind this clip to the new path (created disabled — inert " +
        "until you enable it)",
  ];
  const steps: SpatialPlanStep[] = [
    { command: "spatial.path.create",
      label: `create path (${spec.replace(/_/g, " ")}, ` +
        `${geometry.nodes.length} nodes)` },
  ];
  if (ctx.hasBinding) {
    return { ok: false, steps, geometry, ops: [], explain,
      issues: ["this clip already has a spatial binding — the plan " +
        "never replaces bindings implicitly; unbind it in the " +
        "Spatial panel first"] };
  }
  const dur = Math.min(
    o.durationFrames ?? Math.max(1, Math.round(ctx.extentFrames)),
    Math.max(1, Math.round(ctx.extentFrames)));
  const f0 = Math.max(0, Math.round(ctx.clipStartLocal));
  const f1 = f0 + dur;
  const interp = o.interp ?? "ease_in_out";
  const ops: Record<string, unknown>[] = [
    { op: "progress.set", frame: f0, frame_domain: "clip_local",
      value: 0, interp },
    { op: "progress.set", frame: f1, frame_domain: "clip_local",
      value: 1, interp },
    { op: "spatial.mode",
      mode: o.mode ?? (spec === "orbit" ? "distance" : "parametric") },
    ...(o.reverse ? [{ op: "spatial.direction",
                       direction: "reverse" }] : []),
    { op: "spatial.orientation",
      orientation: o.orientation ?? "tangent",
      ...(o.orientationOffsetDeg !== undefined
        ? { offset_deg: o.orientationOffsetDeg } : {}) },
  ];
  explain.push(
    `Progress keys u 0→1 at clip-local ${f0}→${f1}` +
    (o.durationFrames ? ` (${dur}f — your duration)` :
      " (the clip's full extent)") +
    ` · ${interp.replace(/_/g, " ")} · ` +
    `${o.mode ?? (spec === "orbit" ? "distance" : "parametric")} · ` +
    `${o.reverse ? "reverse" : "forward"} · orientation ` +
    `${o.orientation ?? "tangent"}` +
    (o.orientationOffsetDeg ? ` ${o.orientationOffsetDeg}°` : ""));
  steps.push(
    { command: "timeline.spatial.bind",
      label: "bind clip to the new path (disabled)" },
    { command: "timeline.spatial.update",
      label: `set ${ops.length} binding op(s): progress keys + ` +
        "mode/orientation" });
  return { ok: true, steps, geometry, ops, explain, issues: [] };
}
