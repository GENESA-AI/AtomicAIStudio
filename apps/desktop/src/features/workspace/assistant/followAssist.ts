/** AVEP-3-I4 (G) — bounded camera-follow intent → typed governed plan.
 *
 * Same rule as every assistant grammar: deterministic parsing only,
 * recognized spans consumed verbatim, contradictions/ambiguity become
 * explicit issues, leftover meaningful words are reported. The output
 * is an ORDERED plan of governed commands — each step previews and
 * commits through the follow bridge only on explicit approval. A
 * follow binds 1:1 to a camera; when the target camera already has a
 * follow no create step is needed — the ops step reconfigures it.
 * The create step's follow id resolves AFTER it commits (steps
 * execute strictly in order). No external AI.
 *
 * Supported intent (documented grammar):
 *   trigger   follow | follow this clip | lock(ed) on(to) |
 *             keep … in frame | pursue | chase
 *   target    this clip | the selected clip (default: the clip
 *             the prompt is staged on)
 *   camera    on camera 'NAME' | the resolved/selected camera
 *   mode      locked | smooth(ly) | lead | lag | dead zone | custom
 *   frames    lead Nf | lag Nf | N frame(s) lead|lag
 *   tau       tau N(s) — smoothing time constant
 *   framing   centered | top | bottom | left | right |
 *             thirds (left|right|upper-left|lower-right)
 *   fallback  hold (last target) | refuse (when lost)
 *   axes      x only | y only | both axes
 *   zoom      adaptive zoom
 *   enable    (and) enable it | enabled
 *
 * Every governed mutation is an op on the follow spec — a follow is
 * created DISABLED; 'and enable it' adds an explicit fol.enable op
 * so the approval card discloses the live-state transition.
 */

import type { FollowOp } from "../anim/followBridge";

/* follow-specific vocabulary — 'lead'/'lag'/'dead zone' alone do NOT
 * trigger; they only parse inside an already-triggered follow
 * intent (bare 'lead' could belong to other grammars). */
export const FOLLOW_TRIGGER =
  /\bfollow(?:s|ed|ing)?\b|\block(?:ed|ing)?[ -]?on(?:to)?\b|\bkeep\b[^.?!]{0,24}\bin (?:the )?frame\b|\bpursue\b|\bchase\b/i;

export interface FollowOverrides {
  mode?: "locked" | "smooth" | "lead" | "lag" | "dead_zone" | "custom";
  leadFrames?: number;
  lagFrames?: number;
  tauSeconds?: number;
  anchorUv?: [number, number];
  anchorLabel?: string;
  fallback?: "hold" | "refuse";
  axes?: "both" | "x" | "y";
  adaptiveZoom?: boolean;
  enable?: boolean;
  cameraName?: string;
}

export interface FollowIntent {
  overrides: FollowOverrides;
  understood: string[];
  issues: string[];
}

const ANCHOR_WORDS: Array<[RegExp, [number, number], string]> = [
  [/\bcenter(?:ed|ing)?\b|\bcentred\b|\bin (?:the )?(?:middle|center)\b/i,
    [0.5, 0.5], "centered"],
  [/\bthirds? upper[- ]?left\b|\bupper[- ]?left third\b/i,
    [1 / 3, 1 / 3], "thirds upper-left"],
  [/\bthirds? (?:upper|lower)[- ]?right\b|\b(?:upper|lower)[- ]?right third\b|\bright third\b|\bthirds? right\b/i,
    [2 / 3, 2 / 3], "thirds right"],
  [/\bthirds? (?:upper|lower)[- ]?left\b|\b(?:upper|lower)[- ]?left third\b|\bleft third\b|\bthirds? left\b/i,
    [1 / 3, 1 / 3], "thirds left"],
  [/\bat (?:the )?top\b|\bframe (?:it |the clip |them )?top\b/i,
    [0.5, 0], "top"],
  [/\bat (?:the )?bottom\b|\bframe (?:it |the clip |them )?bottom\b/i,
    [0.5, 1], "bottom"],
  [/\bon (?:the )?left\b|\bframe (?:it |the clip |them )?left\b/i,
    [0, 0.5], "left"],
  [/\bon (?:the )?right\b|\bframe (?:it |the clip |them )?right\b/i,
    [1, 0.5], "right"],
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
  "called", "one", "two", "three", "when", "while", "keep", "keeps",
]);

export function parseFollowIntent(text: string): FollowIntent {
  const understood: string[] = [];
  const issues: string[] = [];
  const overrides: FollowOverrides = {};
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

  /* ── the trigger itself is consumed; a 'lock on(to)' trigger also
   * carries the locked mode (the span is already eaten, so the mode
   * matcher below would never see it). */
  const trig = text.match(FOLLOW_TRIGGER);
  const trigLocked = trig !== null &&
    /\block/i.test(trig[0]);
  eat(trig);

  /* ── camera target: 'on camera NAME' ────────────────────────── */
  const named = free(text.match(
    /on (?:the )?camera ['"]([^'"]+)['"]|camera ['"]([^'"]+)['"]/i));
  if (named) {
    overrides.cameraName = named[1] ?? named[2];
    understood.push(`on camera '${overrides.cameraName}'`);
    eat(named);
  }

  /* ── mode (one at a time; lead/lag are frame-quantified below) ── */
  let mode: FollowOverrides["mode"] | undefined;
  const setMode = (m: NonNullable<FollowOverrides["mode"]>,
                   label: string, match: RegExpMatchArray | null) => {
    if (!match) return;
    if (mode && mode !== m) {
      issues.push(`mentions both '${label}' and another mode — ` +
        "one follow mode at a time");
      return;
    }
    if (mode === m) return;
    mode = m;
    understood.push(`mode: ${label}`);
    eat(match);
  };
  if (trigLocked) { mode = "locked"; understood.push("mode: locked"); }
  setMode("locked", "locked",
    free(text.match(/\block(?:ed|ing)?[ -]?on(?:to)?\b|\blocked\b/i)));
  setMode("smooth", "smooth",
    free(text.match(/\bsmooth(?:ly|ing)?\b/i)));
  setMode("dead_zone", "dead zone",
    free(text.match(/\bdead[ -]?zone\b/i)));
  setMode("custom", "custom",
    free(text.match(/\bcustom\b/i)));

  /* lead/lag — the word alone sets the mode, a frame count refines */
  const leadN = free(text.match(
    /\bleads?\b(?:\s+(?:by|ahead(?: by)?))?\s*(\d+)\s*(?:f|fr|frames?)\b|(\d+)\s*(?:f|fr|frames?)\s+(?:of )?lead\b/i));
  const lagN = free(text.match(
    /\blags?\b(?:\s+(?:by|behind(?: by)?))?\s*(\d+)\s*(?:f|fr|frames?)\b|(\d+)\s*(?:f|fr|frames?)\s+(?:of )?lag\b/i));
  const leadWord = free(text.match(/\bleads?\b|\bahead of\b/i));
  const lagWord = free(text.match(/\blags?\b|\bbehind\b/i));
  if (leadN) {
    setMode("lead", "lead", leadN);
    overrides.leadFrames = Number(leadN[1] ?? leadN[2]);
    understood.push(`lead ${overrides.leadFrames}f`);
  } else if (leadWord && !/\bfollow/i.test(leadWord[0])) {
    setMode("lead", "lead", leadWord);
  }
  if (lagN) {
    setMode("lag", "lag", lagN);
    overrides.lagFrames = Number(lagN[1] ?? lagN[2]);
    understood.push(`lag ${overrides.lagFrames}f`);
  } else if (lagWord) {
    setMode("lag", "lag", lagWord);
  }
  if (overrides.leadFrames !== undefined &&
      overrides.lagFrames !== undefined) {
    issues.push("lead and lag are mutually exclusive — say one");
  }

  /* ── smoothing time constant ────────────────────────────────── */
  const tau = free(text.match(
    /\btau\s*(?:=|of)?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?\b/i));
  if (tau) {
    const v = Number(tau[1]);
    if (v <= 0) {
      issues.push(`tau '${tau[1]}' is not usable — must be > 0`);
    } else {
      overrides.tauSeconds = v;
      understood.push(`smoothing tau ${v}s`);
      if (!mode) { mode = "smooth"; understood.push("mode: smooth"); }
    }
    eat(tau);
  }

  /* ── framing anchor ─────────────────────────────────────────── */
  for (const [re, uv, label] of ANCHOR_WORDS) {
    const m = free(text.match(re));
    if (!m) continue;
    if (overrides.anchorUv &&
        (overrides.anchorUv[0] !== uv[0] ||
         overrides.anchorUv[1] !== uv[1])) {
      issues.push(`mentions both '${label}' and another framing — ` +
        "one anchor at a time");
      continue;
    }
    if (overrides.anchorUv) continue;
    overrides.anchorUv = uv;
    overrides.anchorLabel = label;
    understood.push(`frame the target ${label}`);
    eat(m);
  }

  /* ── fallback / axes / zoom / enable ────────────────────────── */
  const holdFb = free(text.match(
    /\bhold(?:s|ing)?\b(?!\s+(?:the )?frame)|\bhold position\b|\bhold (?:the )?last\b/i));
  const refuseFb = free(text.match(
    /\brefuse\b|\brefuses\b|\bfail (?:when|if) (?:the )?(?:target )?(?:lost|missing|gone)\b/i));
  if (holdFb && refuseFb) {
    issues.push("both 'hold' and 'refuse' fallbacks — say one");
    eat(holdFb); eat(refuseFb);
  } else if (holdFb) {
    overrides.fallback = "hold";
    understood.push("fallback: hold the last resolved target");
    eat(holdFb);
  } else if (refuseFb) {
    overrides.fallback = "refuse";
    understood.push("fallback: refuse when the target is lost");
    eat(refuseFb);
  }

  const xOnly = free(text.match(/\bx[- ]?only\b|\bhorizontal only\b/i));
  const yOnly = free(text.match(/\by[- ]?only\b|\bvertical only\b/i));
  const bothAx = free(text.match(/\bboth axes\b|\bx ?(?:and|&) ?y\b/i));
  const axN = [xOnly, yOnly, bothAx].filter(Boolean).length;
  if (axN > 1) {
    issues.push("conflicting axis constraints — say x only, y only, " +
      "or both axes");
  } else if (xOnly) {
    overrides.axes = "x"; understood.push("axes: x only"); eat(xOnly);
  } else if (yOnly) {
    overrides.axes = "y"; understood.push("axes: y only"); eat(yOnly);
  } else if (bothAx) {
    overrides.axes = "both"; understood.push("axes: both"); eat(bothAx);
  }

  const az = free(text.match(/\badaptive[- ]?zoom\b|\bauto[- ]?zoom\b/i));
  if (az) {
    overrides.adaptiveZoom = true;
    understood.push("adaptive zoom");
    eat(az);
  }

  const en = free(text.match(
    /\b(?:and )?enables?\b|\b(?:and )?enable it\b|\benabled\b|\bturn (?:it )?on\b/i));
  if (en) {
    overrides.enable = true;
    understood.push("enable the follow");
    eat(en);
  }

  /* target wording — 'this clip' is the default; other phrasing is
   * consumed for honesty but resolves to the selected clip. */
  const tgt = free(text.match(
    /\b(?:this|the|that|the selected|selected) clip\b|\b(?:the )?subject\b/i));
  if (tgt) { understood.push("target: the selected clip"); eat(tgt); }

  /* leftover meaningful words — reported, never silently dropped. */
  const masked = text.split("").map((c, i) =>
    consumed.some(([a, b]) => i >= a && i < b) ? " " : c).join("");
  const leftovers = masked.toLowerCase().match(/[a-z-]+/g)
    ?.filter((w) => w.length >= 4 && !STOPWORDS.has(w)) ?? [];
  const KNOWN = new Set([
    "follow", "follows", "followed", "following", "lock", "locked",
    "locking", "onto", "keep", "frame", "pursue", "pursues", "chase",
    "chases", "clip", "clips", "subject", "target", "targets",
    "smooth", "smoothly", "smoothing", "lead", "leads", "leading",
    "lag", "lags", "lagging", "ahead", "behind", "dead", "zone",
    "custom", "tau", "center", "centered", "centred", "middle",
    "third", "thirds", "upper", "lower", "left", "right", "top",
    "bottom", "hold", "holds", "holding", "position", "refuse",
    "refuses", "fail", "lost", "missing", "gone", "axes", "axis",
    "only", "horizontal", "vertical", "both", "adaptive", "auto",
    "zoom", "enable", "enables", "enabled", "turn", "selected",
    "mode", "constant",
  ]);
  const unknown = leftovers.filter((w) => !KNOWN.has(w));
  if (unknown.length) {
    issues.push(`didn't understand: ${unknown
      .map((w) => `'${w}'`).join(", ")} — supported wording: ` +
      "'follow this clip', a mode (locked/smooth/lead/lag/dead " +
      "zone), 'lead Nf'/'lag Nf', 'tau N', a framing (centered/" +
      "top/bottom/left/right/thirds …), a fallback (hold/refuse), " +
      "'x only'/'y only', 'adaptive zoom', 'on camera NAME', " +
      "'and enable it'");
  }
  overrides.mode = mode;
  return { overrides, understood, issues };
}

/* ── the typed plan ──────────────────────────────────────────────── */

export interface FollowPlanStep {
  /** governed command type (followBridge.FOLLOW_COMMAND_TYPES). */
  command: string;
  /** human-readable summary for the approval card. */
  label: string;
}

export interface FollowPlan {
  ok: boolean;
  steps: FollowPlanStep[];
  /** staged camerafollow.ops ops for the ops step. */
  ops: FollowOp[];
  /** existing-camera target resolved at interpret time. */
  targetCameraId: string | null;
  /** the target clip for fol.targets/target.add. */
  targetClipId: string | null;
  explain: string[];
  issues: string[];
}

/** Plan the governed follow steps for an intent. A follow binds 1:1
 * to a camera — `existingFollows` decides create-vs-reconfigure.
 * Steps: [camerafollow.create?] → [camerafollow.ops]. */
export function planFollow(
  intent: FollowIntent,
  ctx: {
    /** cameras the follow can bind to. */
    existingCameras: { id: string; name: string }[];
    /** camera ids that already own a follow row (1:1). */
    followedCameraIds: string[];
    /** camera resolved for the selected clip / selected in the
     * panel — the default follow target. */
    resolvedCameraId: string | null;
    /** the clip the prompt targets (becomes the follow target). */
    clipId: string;
  },
): FollowPlan {
  const o = intent.overrides;
  const empty: FollowPlan = { ok: false, steps: [], ops: [],
    targetCameraId: null, targetClipId: null, explain: [],
    issues: [...intent.issues] };
  if (intent.issues.length) return empty;

  /* resolve the camera the follow binds to */
  let camId: string | null = null;
  if (o.cameraName) {
    const row = ctx.existingCameras.find(
      (c) => c.name.toLowerCase() === o.cameraName!.toLowerCase());
    if (!row) {
      empty.issues.push(`no camera named '${o.cameraName}' exists — ` +
        "create it first, or target a different camera");
      return empty;
    }
    camId = row.id;
  } else {
    camId = ctx.resolvedCameraId;
    if (!camId) {
      empty.issues.push("no camera resolves for this clip and no " +
        "camera is selected — create/assign a camera first, or say " +
        "'on camera 'NAME''");
      return empty;
    }
  }

  const ops: FollowOp[] = [];
  const explain: string[] = [];
  const steps: FollowPlanStep[] = [];
  const hasFollow = ctx.followedCameraIds.includes(camId);

  if (!hasFollow) {
    steps.push({ command: "camerafollow.create",
      label: "create a follow on this camera (disabled)" });
    explain.push("Create a camerafollow/v1 row bound to the camera " +
      "— created disabled by convention");
  }

  /* the selected clip becomes the (single) follow target — replaces
   * any staged target list so the result is exactly what was said. */
  ops.push({ op: "fol.targets",
             targets: [{ clip_id: ctx.clipId }] });
  explain.push("Target: the selected clip (replaces any committed " +
    "target list)");

  if (o.mode) {
    ops.push({ op: "fol.mode", mode: o.mode });
    explain.push(`Mode: ${o.mode.replace("_", "-")}`);
  }
  if (o.leadFrames !== undefined || o.lagFrames !== undefined) {
    ops.push({ op: "fol.temporal",
      lead_frames: o.leadFrames ?? 0,
      lag_frames: o.lagFrames ?? 0 });
    if (o.leadFrames) explain.push(`Lead ${o.leadFrames}f`);
    if (o.lagFrames) explain.push(`Lag ${o.lagFrames}f`);
  }
  if (o.tauSeconds !== undefined) {
    ops.push({ op: "fol.smooth", tau_seconds: o.tauSeconds });
    explain.push(`Smoothing tau ${o.tauSeconds}s`);
  }
  if (o.anchorUv) {
    ops.push({ op: "fol.anchor",
               u: o.anchorUv[0], v: o.anchorUv[1] });
    explain.push(`Framing anchor: ${o.anchorLabel}`);
  }
  if (o.fallback) {
    ops.push({ op: "fol.fallback", fallback: o.fallback });
    explain.push(`Fallback: ${o.fallback}`);
  }
  if (o.axes) {
    ops.push({ op: "fol.axes", axes: o.axes });
    explain.push(`Axes: ${o.axes}`);
  }
  if (o.adaptiveZoom) {
    ops.push({ op: "fol.framing", adaptive_zoom: true });
    explain.push("Adaptive zoom enabled");
  }
  if (o.enable) {
    ops.push({ op: "fol.enable", enabled: true });
    explain.push("Enable the follow — with an enabled camera, " +
      "preview/export refuse until AVEP-3-I5 qualifies rendering");
  }

  if (ops.length) {
    steps.push({ command: "camerafollow.ops",
      label: `configure the follow (${ops.length} op(s))` });
  }
  if (!ops.length) {
    empty.issues.push("nothing to do — add a mode, framing, " +
      "fallback, axes, zoom or 'enable it' to the request");
    return empty;
  }
  return { ok: true, steps, ops,
    targetCameraId: camId, targetClipId: ctx.clipId,
    explain, issues: [] };
}
