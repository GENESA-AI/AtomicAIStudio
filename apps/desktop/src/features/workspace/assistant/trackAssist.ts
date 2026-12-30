/** AVEP-4-I1 (J) — bounded tracking intent → typed governed plan.
 *
 * Same rule as every assistant grammar: deterministic parsing only,
 * recognized spans consumed verbatim, contradictions/ambiguity become
 * explicit issues, leftover meaningful words are reported. The output
 * is an ORDERED plan of governed commands — each step previews and
 * commits through the track bridge only on explicit approval. A track
 * binds to a source (the selected clip's asset) and optionally the
 * clip itself; the create step's track id resolves AFTER it commits
 * (steps execute strictly in order). No external AI.
 *
 * Supported intent (documented grammar):
 *   trigger    track | tracked | tracking | retrack | untrack —
 *              requires a tracked-thing word (object|target|region|
 *              point|box|character|subject|it) or a tracking action
 *              (forward|backward|retrack|correct|mark|clear) so
 *              'add an audio track' never routes here
 *   kind       point (default) | region | area | box
 *   new        (a) new track | another track | also track — forces a
 *              second target on the same source (multi-target)
 *   direction  forward | backward | both directions (default: both —
 *              the engine tracks out from the anchor)
 *   interval   from frame N to M | frames N..M | first N frames |
 *              next N frames | last N frames | whole clip (default)
 *   anchor     at the current frame (default) | at frame N
 *   method     template N(px) | search radius N(px) |
 *              smaller|larger search region |
 *              min confidence N% | occlusion threshold N% |
 *              reacquire after N frames |
 *              more|less sensitive | stricter |
 *              linear|hold interpolation | bridge lost |
 *              don't bridge | stop when lost
 *   correct    correct (the target) at (the|frame) N |
 *              pin (the target) at (the|frame) N — pins the current
 *              evaluated position as user authority
 *   mark       mark lost at frame N | mark unavailable at frame N
 *   clear      clear observations | reset (the) track
 *   run        (and) track it | run tracking | track forward/backward
 *   retrack    retrack (the selected interval) — interval-scoped
 *   enable     (and) enable it | enabled
 *   disable    disable it | disabled
 *   delete     untrack | delete (this|the) track
 *
 * A tracking job's output lands as a PROPOSAL, never authoritative
 * state: only an explicit track.results.apply commit (pinned by the
 * proposal sha + base revision) writes engine rows. Manual
 * corrections are user authority — job output never overwrites them.
 * The grammar never claims recognition: 'track the red car' parses
 * the span but the object identity is the user's anchor choice, not
 * a semantic detection.
 */

import type { TrackOp } from "../anim/trackBridge";
import type { TrackMethod } from "../../../api/types";

/** Recommended contract defaults — mirror backend tracking.py
 * _DEFAULT_METHOD. The committed doc is the authority once a track
 * exists; this only seeds create-form methods + plan diffing. */
export const DEFAULT_TRACK_METHOD: TrackMethod = {
  name: "ncc-template",
  template_px: 16,
  search_radius_px: 24,
  min_confidence: 0.55,
  occlude_confidence: 0.25,
  ambiguity_margin: 0.08,
  reacquire_frames: 8,
  interp: "linear",
  bridge_lost: false,
};

/* 'track' alone is a timeline-lane word — the trigger requires the
 * tracking-domain vocabulary so lane requests never steal. */
export const TRACK_TRIGGER =
  /\btracks?\b|\btracked\b|\btracking\b|\bretrack(?:ed|ing)?\b|\buntrack\b/i;
/** Lane-vocabulary guard — panel-side: these prompts are never
 * tracking intent even though they contain 'track'. */
export const TRACK_LANE_GUARD =
  /\b(?:audio|video|title|text|colour|color|new|add|empty|lane|subtitle)\s+tracks?\b|\btracks?\s+(?:panel|lane|header|height)\b|\blane\b/i;

export interface TrackOverrides {
  kind?: "point" | "rect";
  forceNew?: boolean;
  direction?: "forward" | "backward" | "both";
  fromFrame?: number;
  toFrame?: number;
  anchorFrame?: number;
  templatePx?: number;
  searchRadiusPx?: number;
  searchScale?: "smaller" | "larger";
  minConfidence?: number;
  confidenceScale?: "more" | "less" | "stricter";
  occludeConfidence?: number;
  reacquireFrames?: number;
  interp?: "linear" | "hold";
  bridgeLost?: boolean;
  correctFrame?: number;
  markFrame?: number;
  markKind?: "lost" | "unavailable";
  clearObs?: boolean;
  run?: boolean;
  retrack?: boolean;
  enable?: boolean;
  disable?: boolean;
  delete?: boolean;
  name?: string;
}

export interface TrackIntent {
  overrides: TrackOverrides;
  understood: string[];
  issues: string[];
}

const STOPWORDS = new Set([
  "a", "an", "the", "it", "to", "of", "in", "on", "at", "my", "me",
  "do", "make", "use", "with", "for", "over", "last", "please", "and",
  "this", "that", "clip", "clips", "object", "objects", "target",
  "targets", "add", "apply", "want", "like", "would", "from", "by",
  "into", "onto", "across", "about", "around", "some", "just", "can",
  "could", "should", "i", "give", "set", "put", "its", "then", "them",
  "is", "be", "your", "you", "we", "let", "frame", "frames", "second",
  "seconds", "sec", "secs", "have", "has", "as", "new", "named",
  "called", "when", "while", "keep", "keeps", "where", "selected",
  "selection", "current", "currently",
]);

export function parseTrackIntent(text: string): TrackIntent {
  const understood: string[] = [];
  const issues: string[] = [];
  const overrides: TrackOverrides = {};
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

  /* ── trigger ─────────────────────────────────────────────────
   * Recorded for retrack/untrack semantics; its span is eaten LATE
   * (after the correct/mark verbs) because those verbs own their
   * object word — 'correct the track at frame 9' is a correction,
   * not an anchor. `eat` tolerates an overlap already consumed. */
  const trig = text.match(TRACK_TRIGGER);
  const isRetrack = trig !== null && /\bretrack/i.test(trig[0]);
  const isUntrack = trig !== null && /\buntrack/i.test(trig[0]);
  if (isRetrack) {
    overrides.retrack = true;
    understood.push("retrack the resolved interval");
  }
  if (isUntrack) {
    overrides.delete = true;
    understood.push("delete the track");
  }

  /* ── kind — 'region/area/box' ⇒ rect, else point ────────────── */
  const regionW = free(text.match(
    /\b(?:the |this |that |selected )?(?:character )?region\b|\barea\b|\bbounding[ -]?box\b|\bbox\b|\brectangle\b/i));
  const pointW = free(text.match(
    /\bpoint\b|\bsingle point\b/i));
  if (regionW && pointW) {
    issues.push("mentions both a region and a point — say one kind " +
      "(point or region)");
    eat(regionW); eat(pointW);
  } else if (regionW) {
    overrides.kind = "rect";
    understood.push("kind: region");
    eat(regionW);
  } else if (pointW) {
    overrides.kind = "point";
    understood.push("kind: point");
    eat(pointW);
  }

  /* ── force-new target on the same source ────────────────────── */
  const newW = free(text.match(
    /\ba new track\b|\banother track\b|\balso track\b|\bsecond target\b|\bnew target\b/i));
  if (newW) {
    overrides.forceNew = true;
    understood.push("a separate new target");
    eat(newW);
  }

  /* ── direction ──────────────────────────────────────────────── */
  const fwd = free(text.match(
    /\bforward(?:s)?\b|\bfrom (?:the )?(?:current|selected) frame (?:on|onwards?)\b/i));
  const bwd = free(text.match(
    /\bbackward(?:s)?\b|\bback in time\b/i));
  const both = free(text.match(
    /\bboth (?:ways|directions)\b|\bin both directions\b/i));
  const dirN = [fwd, bwd, both].filter(Boolean).length;
  if (dirN > 1) {
    issues.push("conflicting directions — say forward, backward, " +
      "or both directions");
    [fwd, bwd, both].forEach(eat);
  } else if (fwd) {
    overrides.direction = "forward";
    understood.push("direction: forward");
    eat(fwd);
  } else if (bwd) {
    overrides.direction = "backward";
    understood.push("direction: backward");
    eat(bwd);
  } else if (both) {
    overrides.direction = "both";
    understood.push("direction: both");
    eat(both);
  }

  /* ── interval — one bound at a time ─────────────────────────── */
  const range = free(text.match(
    /from (?:the )?frame\s*(\d+)\s*to\s*(?:frame\s*)?(\d+)\b|frames?\s*(\d+)\s*(?:\.{2}|to|-)\s*(\d+)\b/i));
  const firstN = free(text.match(
    /\b(?:the )?first\s*(\d+)\s*frames?\b/i));
  const nextN = free(text.match(
    /\b(?:the )?next\s*(\d+)\s*frames?\b/i));
  const lastN = free(text.match(
    /\b(?:the )?last\s*(\d+)\s*frames?\b/i));
  const whole = free(text.match(
    /\bwhole (?:clip|source|asset)\b|\bentire (?:clip|source|asset)\b|\bfull (?:clip|source)\b/i));
  const ivl = [range, firstN, nextN, lastN, whole].filter(Boolean).length;
  if (ivl > 1) {
    issues.push("several intervals given — say one range");
    [range, firstN, nextN, lastN, whole].forEach(eat);
  } else if (range) {
    overrides.fromFrame = Number(range[1] ?? range[3]);
    overrides.toFrame = Number(range[2] ?? range[4]);
    understood.push(
      `interval ${overrides.fromFrame}→${overrides.toFrame}`);
    eat(range);
  } else if (firstN) {
    overrides.fromFrame = 0;
    overrides.toFrame = Number(firstN[1]);
    understood.push(`first ${firstN[1]} frames`);
    eat(firstN);
  } else if (nextN) {
    overrides.toFrame = -Number(nextN[1]);  // resolved vs anchor later
    understood.push(`next ${nextN[1]} frames`);
    eat(nextN);
  } else if (lastN) {
    overrides.fromFrame = -Number(lastN[1]); // resolved vs end later
    understood.push(`last ${lastN[1]} frames`);
    eat(lastN);
  } else if (whole) {
    understood.push("the whole source");
    eat(whole);
  }

  /* ── method overrides ───────────────────────────────────────── */
  const tpl = free(text.match(
    /\btemplate\s*(?:size\s*)?(?:of|=)?\s*(\d+)\s*(?:px|pixels?)?\b/i));
  if (tpl) {
    const v = Number(tpl[1]);
    if (v < 4 || v > 64) {
      issues.push(`template '${v}' outside the supported 4–64 px ` +
        "range");
    } else {
      overrides.templatePx = v;
      understood.push(`template ${v}px`);
    }
    eat(tpl);
  }
  const radius = free(text.match(
    /\bsearch (?:radius|region|area|window)\s*(?:of|=|to)?\s*(\d+)\s*(?:px|pixels?)?\b/i));
  if (radius) {
    const v = Number(radius[1]);
    if (v < 1 || v > 128) {
      issues.push(`search radius '${v}' outside the supported ` +
        "1–128 px range");
    } else {
      overrides.searchRadiusPx = v;
      understood.push(`search radius ${v}px`);
    }
    eat(radius);
  }
  const smallSearch = free(text.match(
    /\b(?:a |use a )?smaller search (?:region|area|window|radius)\b|\bnarrower search\b/i));
  const largeSearch = free(text.match(
    /\b(?:a |use a )?(?:larger|bigger|wider) search (?:region|area|window|radius)\b|\bwider search\b/i));
  if (smallSearch && largeSearch) {
    issues.push("both a smaller and a larger search region — say one");
    eat(smallSearch); eat(largeSearch);
  } else if (smallSearch) {
    overrides.searchScale = "smaller";
    understood.push("smaller search region");
    eat(smallSearch);
  } else if (largeSearch) {
    overrides.searchScale = "larger";
    understood.push("larger search region");
    eat(largeSearch);
  }

  const minConf = free(text.match(
    /\bmin(?:imum)? confidence\s*(?:of|=|to)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent\b|pct\b)?/i));
  const occConf = free(text.match(
    /\bocclusion (?:threshold|confidence)\s*(?:of|=|to)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent\b|pct\b)?/i));
  for (const [m, key, label] of [
      [minConf, "minConfidence", "min confidence"],
      [occConf, "occludeConfidence", "occlusion threshold"]] as const) {
    if (!m) continue;
    const raw = Number(m[1]);
    const v = raw > 1 ? raw / 100 : raw;
    if (!(v >= 0 && v <= 1)) {
      issues.push(`${label} '${m[1]}' must be within 0–1 (or 0–100%)`);
    } else {
      overrides[key] = v;
      understood.push(`${label} ${v}`);
    }
    eat(m);
  }

  const moreSens = free(text.match(
    /\b(?:more|higher|increase(?:d)?) (?:tracking )?sensitiv\w+\b|\bmore permissive\b/i));
  const lessSens = free(text.match(
    /\b(?:less|lower|reduce(?:d)?|decrease(?:d)?) (?:tracking )?sensitiv\w+\b|\bstricter\b|\bmore strict\b/i));
  if (moreSens && lessSens) {
    issues.push("both more and less sensitivity — say one");
    eat(moreSens); eat(lessSens);
  } else if (moreSens) {
    overrides.confidenceScale = "more";
    understood.push("higher sensitivity (accept weaker matches)");
    eat(moreSens);
  } else if (lessSens) {
    overrides.confidenceScale = "less";
    understood.push("stricter matching (mark lost sooner)");
    eat(lessSens);
  }
  const stopLost = free(text.match(
    /\bstop (?:tracking )?when (?:the )?confidence (?:is |becomes )?(?:too |insufficient|low|poor)\w*\b|\bstop (?:tracking )?when lost\b/i));
  if (stopLost) {
    /* honest mapping: stopping on weak confidence IS the engine's
     * min_confidence → 'lost' behavior; the override keeps it and
     * disables post-hoc bridging so a lost span stays lost. */
    overrides.bridgeLost = false;
    understood.push("stop when confidence is insufficient " +
      "(lost spans stay lost — no bridging)");
    eat(stopLost);
  }
  const bridge = free(text.match(/\bbridge (?:the )?lost\b|\bbridge lost spans?\b|\bfill gaps?\b/i));
  const noBridge = free(text.match(/\b(?:don'?t|do not|never|no) bridge\b|\bkeep lost spans?\b/i));
  if (bridge && noBridge) {
    issues.push("both 'bridge lost' and 'don't bridge' — say one");
    eat(bridge); eat(noBridge);
  } else if (bridge) {
    overrides.bridgeLost = true;
    understood.push("bridge lost spans between anchors");
    eat(bridge);
  } else if (noBridge) {
    overrides.bridgeLost = false;
    understood.push("don't bridge lost spans");
    eat(noBridge);
  }

  const reacq = free(text.match(
    /\breacquire (?:after|within)\s*(\d+)\s*frames?\b/i));
  if (reacq) {
    const v = Number(reacq[1]);
    overrides.reacquireFrames = v;
    understood.push(`reacquire window ${v}f`);
    eat(reacq);
  }

  const interp = free(text.match(
    /\b(linear)\b(?:\s+interp\w*)?|\b(hold)\b(?:\s+interp\w*)?|\binterp(?:olation)?\s*(linear|hold)\b/i));
  if (interp) {
    const w = (interp[1] ?? interp[2] ?? interp[3]).toLowerCase();
    overrides.interp = w as "linear" | "hold";
    understood.push(`interpolation: ${w}`);
    eat(interp);
  }

  /* ── correct / mark / clear ─────────────────────────────────── */
  const correct = free(text.match(
    /\b(?:correct|pin|fix)(?:s|ed|ing)? (?:the )?(?:target |track )?(?:at |on )?(?:(?:the )?(?:selected |current )?frame\s*(\d+)|frame)\b/i));
  if (correct) {
    overrides.correctFrame = correct[1] !== undefined
      ? Number(correct[1]) : -1;   // -1 = "the selected frame"
    understood.push(
      `pin a correction at ${correct[1] !== undefined
        ? `frame ${correct[1]}` : "the selected frame"}`);
    eat(correct);
  }
  const mark = free(text.match(
    /\bmark (?:as )?(lost|unavailable|occluded)\b(?:\s+at (?:the )?frame\s*(\d+))?/i));
  if (mark) {
    const k = mark[1].toLowerCase();
    overrides.markKind = k === "lost" ? "lost" : "unavailable";
    overrides.markFrame =
      mark[2] !== undefined ? Number(mark[2]) : -1;
    understood.push(
      `mark ${overrides.markKind}${mark[2] !== undefined
        ? ` at frame ${mark[2]}` : " at the selected frame"}`);
    eat(mark);
  }
  const clear = free(text.match(
    /\bclear (?:the )?(?:observations|tracking|track data)\b|\breset (?:the )?track\b/i));
  if (clear) {
    overrides.clearObs = true;
    understood.push("clear the stored observations");
    eat(clear);
  }

  eat(trig);   // deferred — see the trigger note above

  /* ── anchor at frame N (default: the current source frame) ────
   * Runs AFTER correct/mark — those verbs own their 'at frame N'
   * spans ('correct the track at frame 9' is a correction, not an
   * anchor). A bare 'at frame N' still lands here. */
  const anchorAt = free(text.match(
    /\b(?:anchor|start|starting|begin|beginning) at (?:the )?frame\s*(\d+)\b|\bat frame\s*(\d+)\b/i));
  if (anchorAt) {
    overrides.anchorFrame = Number(anchorAt[1] ?? anchorAt[2]);
    understood.push(`anchor at frame ${overrides.anchorFrame}`);
    eat(anchorAt);
  }

  /* ── enable / disable ───────────────────────────────────────── */
  const en = free(text.match(
    /\b(?:and )?enables?\b|\b(?:and )?enable it\b|\benabled\b|\bturn (?:it )?on\b/i));
  const dis = free(text.match(
    /\b(?:and )?disables?\b|\b(?:and )?disable it\b|\bdisabled\b|\bturn (?:it )?off\b/i));
  if (en && dis) {
    issues.push("both enable and disable — say one");
    eat(en); eat(dis);
  } else if (en) {
    overrides.enable = true;
    understood.push("enable the track");
    eat(en);
  } else if (dis) {
    overrides.disable = true;
    understood.push("disable the track");
    eat(dis);
  }

  /* ── name ───────────────────────────────────────────────────── */
  const named = free(text.match(
    /\b(?:named?|call(?:ed)?)\s+['"]([^'"]+)['"]/i));
  if (named) {
    overrides.name = named[1];
    understood.push(`named '${overrides.name}'`);
    eat(named);
  }

  /* ── leftover meaningful words — reported, never dropped ────── */
  const masked = text.split("").map((c, i) =>
    consumed.some(([a, b]) => i >= a && i < b) ? " " : c).join("");
  const leftovers = masked.toLowerCase().match(/[a-z-]+/g)
    ?.filter((w) => w.length >= 4 && !STOPWORDS.has(w)) ?? [];
  const KNOWN = new Set([
    "track", "tracks", "tracked", "tracking", "retrack",
    "retracked", "retracking", "untrack", "point", "points", "region",
    "regions", "area", "areas", "box", "boxes", "rectangle",
    "bounding", "character", "subject", "anchor", "anchors",
    "forward", "forwards", "backward", "backwards", "both",
    "directions", "direction", "ways", "first", "next", "last",
    "whole", "entire", "full", "source", "asset", "start",
    "starting", "begin", "beginning", "at", "template", "search",
    "radius", "window", "smaller", "larger", "bigger", "wider",
    "narrower", "min", "minimum", "confidence", "occlusion",
    "threshold", "more", "higher", "increase", "increased", "less",
    "lower", "reduce", "reduced", "decrease", "decreased",
    "sensitive", "sensitivity", "stricter", "strict", "permissive",
    "stop", "when", "becomes", "insufficient", "low", "poor", "lost",
    "bridge", "bridging", "fill", "gaps", "never", "reacquire",
    "after", "within", "linear", "hold", "interp", "interpolate",
    "interpolation", "correct", "corrected", "pin", "pinned", "fix",
    "fixed", "mark", "marked", "unavailable", "occluded", "clear",
    "reset", "enable", "enables", "enabled", "disable", "disables",
    "disabled", "turn", "delete", "another", "second", "also",
    "don", "dont",
  ]);
  const unknown = leftovers.filter((w) => !KNOWN.has(w));
  if (unknown.length) {
    issues.push(`didn't understand: ${unknown
      .map((w) => `'${w}'`).join(", ")} — supported wording: ` +
      "'track this object', a kind (point/region), a direction " +
      "(forward/backward), an interval (from frame 10 to 40 / " +
      "first 24 frames), method overrides ('search radius 32', " +
      "'min confidence 60%', 'more sensitive'), 'correct at frame " +
      "N', 'mark lost at frame N', 'bridge/don't bridge', " +
      "'retrack', 'untrack'");
  }
  return { overrides, understood, issues };
}

/* ── the typed plan ──────────────────────────────────────────────── */

export interface TrackPlanStep {
  /** governed command type (trackBridge.TRACK_COMMAND_TYPES). */
  command: string;
  /** human-readable summary for the approval card. */
  label: string;
}

export interface TrackPlan {
  ok: boolean;
  steps: TrackPlanStep[];
  /** staged trk.* ops for the ops step. */
  ops: TrackOp[];
  /** track.create payload (null when acting on an existing track). */
  create: {
    kind: "point" | "rect";
    anchor: { frame: number } & Record<string, unknown>;
    name?: string;
    method?: Record<string, unknown>;
  } | null;
  /** run/retrack parameters for the job step. */
  run: {
    command: "track.run" | "track.retrack";
    fromFrame: number;
    toFrame: number;
    direction: "forward" | "backward" | "both";
  } | null;
  /** existing-track target resolved at interpret time. */
  targetTrackId: string | null;
  explain: string[];
  issues: string[];
}

/** Plan the governed tracking steps for an intent.
 * Steps: [track.create?] → [track.ops?] → [track.run|track.retrack?]
 * — the run step's track id resolves after create commits. */
export function planTrack(
  intent: TrackIntent,
  ctx: {
    /** tracks already bound to the clip's source/clip. */
    existingTracks: { id: string; name: string; enabled: boolean;
                      revision: number }[];
    /** the clip's source-local frame at the playhead. */
    clipLocal: number;
    /** source geometry — frames length + dims (probe). */
    sourceFrames: number;
    sourceW: number;
    sourceH: number;
    /** evaluated geometry at the current frame (for pin-correction). */
    evalPoint?: [number, number] | null;
    evalRect?: [number, number, number, number] | null;
    /** contract defaults — the panel passes the doc/default method. */
    defaultMethod: Record<string, unknown> & {
      template_px: number; search_radius_px: number;
      min_confidence: number; occlude_confidence: number;
      ambiguity_margin: number; reacquire_frames: number;
      interp: string; bridge_lost: boolean; name: string };
  },
): TrackPlan {
  const o = intent.overrides;
  const empty: TrackPlan = { ok: false, steps: [], ops: [],
    create: null, run: null, targetTrackId: null, explain: [],
    issues: [...intent.issues] };
  if (intent.issues.length) return empty;

  const sframes = Math.max(1, ctx.sourceFrames);
  const anchorF = Math.max(0, Math.min(
    o.anchorFrame ?? ctx.clipLocal, sframes - 1));
  const existing = ctx.existingTracks[0] ?? null;
  const needCreate = (o.forceNew || !existing) && !o.retrack;
  if (o.retrack && o.forceNew) {
    empty.issues.push("'retrack' acts on the existing track — " +
      "drop 'a new track', or say 'track …' for a fresh target");
    return empty;
  }

  /* ── delete is its own plan (no create/ops/run steps) ───────── */
  if (o.delete) {
    if (!existing) {
      empty.issues.push("nothing to delete — no track exists on " +
        "this selection yet");
      return empty;
    }
    return { ok: true,
      steps: [{ command: "track.delete",
                label: `delete track '${existing.name || existing.id}'` }],
      ops: [], create: null, run: null,
      targetTrackId: existing.id,
      explain: ["Delete the track — observations and corrections " +
                "go with it (undo restores the committed state)"],
      issues: [] };
  }

  /* ── interval resolution ────────────────────────────────────── */
  let f0 = 0, f1 = sframes;
  if (o.fromFrame !== undefined && o.toFrame !== undefined) {
    f0 = o.fromFrame; f1 = o.toFrame;
  } else if (o.toFrame !== undefined && o.toFrame < 0) {
    // 'next N frames' → [anchor, anchor+N]
    f0 = anchorF; f1 = anchorF - o.toFrame;
  } else if (o.fromFrame !== undefined && o.fromFrame < 0) {
    // 'last N frames' → [frames-N, frames]
    f0 = sframes + o.fromFrame; f1 = sframes;
  } else if (o.direction === "forward") {
    f0 = anchorF; f1 = sframes;
  } else if (o.direction === "backward") {
    f0 = 0; f1 = anchorF + 1;
  }
  f0 = Math.max(0, Math.min(f0, sframes - 1));
  f1 = Math.max(f0 + 1, Math.min(f1, sframes));
  const direction = o.direction ?? "both";

  /* ── method override merge — recommended defaults stay visible ── */
  const method = { ...ctx.defaultMethod };
  const methodChanged: string[] = [];
  const setM = (k: string, v: unknown, label: string) => {
    method[k] = v;
    methodChanged.push(label);
  };
  if (o.templatePx !== undefined)
    setM("template_px", o.templatePx, `template ${o.templatePx}px`);
  if (o.searchRadiusPx !== undefined)
    setM("search_radius_px", o.searchRadiusPx,
         `search radius ${o.searchRadiusPx}px`);
  if (o.searchScale) {
    const cur = method.search_radius_px;
    const v = o.searchScale === "smaller"
      ? Math.max(4, Math.round(cur * 0.5))
      : Math.min(128, Math.round(cur * 2));
    setM("search_radius_px", v,
         `search radius ${v}px (${o.searchScale})`);
  }
  if (o.minConfidence !== undefined)
    setM("min_confidence", o.minConfidence,
         `min confidence ${o.minConfidence}`);
  if (o.confidenceScale) {
    const cur = method.min_confidence;
    const v = o.confidenceScale === "more"
      ? Math.max(0.05, Math.round(cur * 0.75 * 100) / 100)
      : Math.min(0.95, Math.round(cur * 1.25 * 100) / 100);
    setM("min_confidence", v,
         `min confidence ${v} (${o.confidenceScale === "more"
           ? "more sensitive" : "stricter"})`);
  }
  if (o.occludeConfidence !== undefined)
    setM("occlude_confidence", o.occludeConfidence,
         `occlusion threshold ${o.occludeConfidence}`);
  if (o.occludeConfidence !== undefined &&
      method.occlude_confidence > method.min_confidence) {
    empty.issues.push("occlusion threshold must be ≤ min confidence " +
      "— adjust one of them");
    return empty;
  }
  if (o.reacquireFrames !== undefined)
    setM("reacquire_frames", o.reacquireFrames,
         `reacquire ${o.reacquireFrames}f`);
  if (o.interp !== undefined)
    setM("interp", o.interp, `interp ${o.interp}`);
  if (o.bridgeLost !== undefined)
    setM("bridge_lost", o.bridgeLost,
         o.bridgeLost ? "bridge lost spans" : "don't bridge lost");

  const ops: TrackOp[] = [];
  const explain: string[] = [];
  const steps: TrackPlanStep[] = [];

  /* create — a separate track only when none exists or 'a new track'
   * was said (multi-target on one source). */
  let create: TrackPlan["create"] = null;
  if (needCreate) {
    const kind = o.kind ?? "point";
    const geom = kind === "rect"
      ? { rect: [
          Math.round(ctx.sourceW * 0.375), Math.round(ctx.sourceH * 0.375),
          Math.round(ctx.sourceW * 0.25), Math.round(ctx.sourceH * 0.25),
        ] as [number, number, number, number] }
      : { point: [
          Math.round(ctx.sourceW / 2), Math.round(ctx.sourceH / 2),
        ] as [number, number] };
    create = { kind,
      anchor: { frame: anchorF, ...geom },
      ...(o.name ? { name: o.name } : {}),
      ...(methodChanged.length ? { method } : {}) };
    steps.push({ command: "track.create",
      label: `create a ${kind} track (anchor f${anchorF}, disabled)` });
    explain.push(
      `Create an atomic-track/v1 ${kind} target anchored at source ` +
      `frame ${anchorF} — created disabled by convention. The anchor ` +
      "position is the recommended default (source center); adjust " +
      "it in the tracking viewport before or after approval.");
  } else if (o.kind && existing) {
    explain.push(`existing ${o.kind === "rect" ? "region" : "point"} ` +
      "track reused — say 'a new track' for a separate target");
  }

  /* ops — method + correction/mark/clear + enable/disable */
  if (!needCreate && methodChanged.length) {
    ops.push({ op: "trk.method", method });
    explain.push(`Method: ${methodChanged.join(", ")}`);
  }
  if (o.correctFrame !== undefined) {
    const cf = o.correctFrame < 0 ? ctx.clipLocal : o.correctFrame;
    const geom = ctx.evalPoint
      ? { point: ctx.evalPoint }
      : ctx.evalRect ? { rect: ctx.evalRect } : null;
    if (!geom) {
      empty.issues.push("no evaluated position at this frame to " +
        "pin — drag the overlay correction in the tracking panel " +
        "instead (the assistant never invents a position)");
      return empty;
    }
    ops.push({ op: "trk.correct", frame: cf, geometry: geom });
    explain.push(`Pin the evaluated position at frame ${cf} as a ` +
      "user-authority correction");
  }
  if (o.markFrame !== undefined) {
    const mf = o.markFrame < 0 ? ctx.clipLocal : o.markFrame;
    ops.push({ op: "trk.mark", frame: mf,
               kind: o.markKind ?? "lost" });
    explain.push(`Mark frame ${mf} ${o.markKind ?? "lost"}`);
  }
  if (o.clearObs) {
    ops.push({ op: "trk.reset" });
    explain.push("Reset the track — stored observations cleared " +
      "(the anchor persists)");
  }
  if (o.enable) {
    ops.push({ op: "trk.enable" });
    explain.push("Enable the track — an enabled track's state is " +
      "the authoring truth overlays and downstream eval read");
  }
  if (o.disable) {
    ops.push({ op: "trk.disable" });
    explain.push("Disable the track — committed but inert");
  }
  if (o.name && !needCreate) {
    ops.push({ op: "trk.name", name: o.name });
    explain.push(`Name: '${o.name}'`);
  }
  if (ops.length) {
    steps.push({ command: "track.ops",
      label: `configure the track (${ops.length} op(s))` });
  }

  /* run/retrack — the job step */
  let run: TrackPlan["run"] = null;
  if (o.retrack) {
    if (!existing) {
      empty.issues.push("no existing track to retrack — say " +
        "'track …' to create one first");
      return empty;
    }
    run = { command: "track.retrack",
            fromFrame: f0, toFrame: f1, direction };
    steps.push({ command: "track.retrack",
      label: `retrack frames ${f0}–${f1} (${direction}) — queues a ` +
             "job; results land as a proposal for review" });
  } else {
    /* a run is implied when a target is created, when direction or
     * an interval was said, or when the bare 'track …' request asks
     * for tracking itself — but never when the request is only a
     * correction/mark/config/enable on an existing track. */
    const actionOnly = o.correctFrame !== undefined ||
      o.markFrame !== undefined || o.clearObs ||
      methodChanged.length > 0 || o.enable || o.disable ||
      o.name !== undefined;
    const wantsRun = needCreate || o.direction !== undefined ||
      o.fromFrame !== undefined || o.toFrame !== undefined ||
      !actionOnly;
    if (wantsRun) {
      run = { command: "track.run",
              fromFrame: f0, toFrame: f1, direction };
      steps.push({ command: "track.run",
        label: `track frames ${f0}–${f1} (${direction}) — queues a ` +
               "job; results land as a proposal for review" });
    }
  }
  if (run) {
    explain.push(
      "The job writes NOTHING authoritative — engine rows land as " +
      "an atomic-track-proposal/v1 for review; only an explicit " +
      "'Apply results' commit (sha-pinned) makes them durable. " +
      "Manual corrections are never overwritten.");
  }

  if (!steps.length) {
    empty.issues.push("nothing to do — add a direction, interval, " +
      "method override, correction, mark, 'retrack' or 'enable it' " +
      "to the request");
    return empty;
  }
  return { ok: true, steps, ops, create, run,
    targetTrackId: needCreate ? null : existing!.id,
    explain, issues: [] };
}

