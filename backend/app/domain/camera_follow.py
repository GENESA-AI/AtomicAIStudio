"""AVEP-3-I4 — canonical camera-follow contract (``camerafollow/v1``).

A deterministic 2D composition-space camera-follow engine layered on
the I3 virtual camera: the camera's look-at is driven by KNOWN
AUTHORED TARGETS — timeline clips whose composition-space position and
bounds resolve through the unchanged animation + spatial-motion
authorities. No visual inference: a target is an authored clip id; its
position is the evaluated anchor point of the clip's canonical
transform (the identical math the render path and the compositor use).

Canonical composition order (the directive's order, made exact)
----------------------------------------------------------------
For a driving clip at timeline frame ``t`` (channel frame ``f``):

    1. authored target transforms + spatial paths resolve per target
    2. target time-domain resolution: clip-local ``cf = t − start``;
       unavailable → per-config fallback policy (never a silent
       reassignment to another target)
    3. follow evaluation + framing constraints (this module):
         a. per-frame desired look-at  D_raw(i) = T(i) − a + R(θ)(a − Δa/z)
            with Δa = ((u−½)·W, (v−½)·H) the framing-anchor screen
            offset — solving screen(T) = C + Δa under the I3 affine
            (pivot P = L + a included)
         b. temporal filters on the D_raw sequence: dead-zone gating
            then EMA smoothing — reconstructed over a bounded window
         c. path constraint: bounded nearest-point projection onto the
            authored spatial path (geometry never modified)
         d. framing offset
    4. authored camera animation + camera path compose additively:
         cx = mask_x·(D.x − W/2) + A.cx ;  cy = mask_y·(D.y − H/2) + A.cy
         (A = the I3 eval including the embedded path displacement —
         authored keyframed motion rides ON the follow result; a
         disabled/absent follow contributes (0,0) → exact legacy)
    5. explicit manual override: cx += ov.dx, cy += ov.dy;
         zoom = Z·ov.zoom_scale
    6. final canonical 2D result — rotation is always authored (the
       follow never rotates the frame; honest 2D, no 3D orientation)

Determinism
-----------
Evaluation is a pure function of (spec, resolved target sequence,
authored params sequence, frame): every call reconstructs the identical
bounded history window [t−W, t] — identical results under sequential
playback, direct seek, reverse, random order, repeated evaluation,
scrubbing, shot cuts and cache eviction. History NEVER replays from
frame 0: the window is capped at HISTORY_MAX_FRAMES and the per-call
aggregate target/authored evaluations at FOLLOW_EVAL_LIMIT; window
truncation is reported in diagnostics (geometric EMA decay keeps the
residual bounded and disclosed).

Zoom: authored zoom is preserved unless ``framing.adaptive_zoom``
explicitly replaces it with the bounds-fit value (smoothed by
``zoom_tau_seconds`` over the same window). Point-only targets carry
no authoritative bounds — adaptive zoom is inert and reported, never a
silent containment claim.
"""

from __future__ import annotations

import math
from typing import Any, Callable

from app.domain import animation as A

CONTRACT = "camerafollow/v1"
SCHEMA_VERSION = 1

# Canonical tolerance policy — the animation contract's own (preserved
# verbatim); temporal integration carries a separately disclosed
# residual bound, never a looser authoring tolerance.
ABS_TOL = 1e-6
REL_TOL = 1e-9

MODES = ("locked", "smooth", "lead", "lag", "dead_zone", "custom")
AXES = ("both", "x", "y")
FALLBACKS = ("hold", "refuse")
TARGET_KINDS = ("clip",)
TARGET_ANCHORS = ("center", "top", "bottom", "left", "right")
PATH_CONSTRAINT_MODES = ("project", "offset")

# ── finite resource bounds (explicit, not UI-convenience caps) ──────
FOLLOW_MAX_TARGETS = 64            # serialized+eval target references
FOLLOW_MAX_SPEC_BYTES = 16384      # serialized configuration size
HISTORY_MAX_FRAMES = 4096          # bounded reconstruction window
FOLLOW_EVAL_LIMIT = 8192           # aggregate target/authored evals
                                   # per call — parity with the
                                   # render-evaluation bound
PATH_PROJ_SAMPLES = 256            # bounded nearest-point samples
PATH_PROJ_REFINE_ITERS = 48        # fixed local refinement iterations
LEAD_LAG_MAX = 1 << 20             # lead/lag frame shift bound
TAU_MAX_SECONDS = 3600.0           # smoothing time-constant bound
COORD_BOUND = 1.0e6                # offset/override comp-unit bound


class FollowError(A.AnimError):
    """Camera-follow contract violation — same 422 family as
    CameraError/AnimError through the store layer."""


def _fail(msg: str) -> None:
    raise FollowError(msg)


def _finite(v: Any, name: str, lo: float | None = None,
            hi: float | None = None) -> float:
    try:
        f = A._finite_number(v, name)
    except A.AnimError as exc:
        _fail(str(exc))
    if lo is not None and f < lo:
        _fail(f"{name} {f} below minimum {lo}")
    if hi is not None and f > hi:
        _fail(f"{name} {f} above maximum {hi}")
    return f


def _bool(v: Any, name: str) -> bool:
    if not isinstance(v, bool):
        _fail(f"{name} must be a boolean")
    return v


def _enum(v: Any, name: str, allowed: tuple) -> str:
    if v not in allowed:
        _fail(f"{name} must be one of " + ", ".join(allowed))
    return v


# ── spec validation ────────────────────────────────────────────────
#
# Persisted shape (all optional groups normalized, canonical order):
#   {"version": 1,
#    "mode": "smooth",
#    "targets": [{"kind": "clip", "clip_id": str, "weight": f,
#                 "anchor": "center"}],
#    "anchor": {"u": 0.5, "v": 0.5},
#    "offset": {"x": 0.0, "y": 0.0},
#    "axes": "both",
#    "smoothing": {"tau_seconds": 0.0},
#    "temporal": {"lead_frames": 0, "lag_frames": 0},
#    "dead_zone": {"w": 0.0, "h": 0.0},
#    "framing": {"adaptive_zoom": false, "margin": 0.0,
#                "min_zoom": null, "max_zoom": null,
#                "zoom_tau_seconds": 0.0},
#    "path": {"path_id": null, "mode": "project",
#             "offset_x": 0.0, "offset_y": 0.0},
#    "override": {"enabled": false, "dx": 0.0, "dy": 0.0,
#                 "zoom_scale": 1.0},
#    "fallback": "hold"}

SPEC_DEFAULTS: dict = {
    "version": SCHEMA_VERSION,
    "mode": "locked",
    "targets": [],
    "anchor": {"u": 0.5, "v": 0.5},
    "offset": {"x": 0.0, "y": 0.0},
    "axes": "both",
    "smoothing": {"tau_seconds": 0.0},
    "temporal": {"lead_frames": 0, "lag_frames": 0},
    "dead_zone": {"w": 0.0, "h": 0.0},
    "framing": {"adaptive_zoom": False, "margin": 0.0,
                "min_zoom": None, "max_zoom": None,
                "zoom_tau_seconds": 0.0},
    "path": {"path_id": None, "mode": "project",
             "offset_x": 0.0, "offset_y": 0.0},
    "override": {"enabled": False, "dx": 0.0, "dy": 0.0,
                 "zoom_scale": 1.0},
    "fallback": "hold",
}


def _group(state: dict, name: str) -> dict:
    v = state.get(name)
    if v is None:
        v = {}
    if not isinstance(v, dict):
        _fail(f"{name} must be an object")
    extra = set(v) - set(SPEC_DEFAULTS[name])
    if extra:
        _fail(f"{name}: unknown field(s) " + ", ".join(sorted(extra)))
    return v


def _validate_targets(raw: Any) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        _fail("targets must be an array")
    if len(raw) > FOLLOW_MAX_TARGETS:
        _fail(f"at most {FOLLOW_MAX_TARGETS} follow targets")
    out: list[dict] = []
    seen: set[str] = set()
    for i, t in enumerate(raw):
        if not isinstance(t, dict):
            _fail(f"targets[{i}] must be an object")
        extra = set(t) - {"kind", "clip_id", "weight", "anchor"}
        if extra:
            _fail(f"targets[{i}]: unknown field(s) "
                  + ", ".join(sorted(extra)))
        kind = _enum(t.get("kind", "clip"), f"targets[{i}].kind",
                     TARGET_KINDS)
        cid = t.get("clip_id")
        if not isinstance(cid, str) or not cid:
            _fail(f"targets[{i}].clip_id must be a non-empty string")
        if len(cid) > 80:
            _fail(f"targets[{i}].clip_id is too long")
        if cid in seen:
            _fail(f"targets[{i}]: duplicate clip_id '{cid}'")
        seen.add(cid)
        out.append({"kind": kind, "clip_id": cid,
                    "weight": _finite(t.get("weight", 1.0),
                                      f"targets[{i}].weight", lo=1e-9,
                                      hi=1e6),
                    "anchor": _enum(t.get("anchor", "center"),
                                    f"targets[{i}].anchor",
                                    TARGET_ANCHORS)})
    return out


def validate_spec(state: Any) -> dict:
    """Structural + semantic validation of ``camerafollow/v1``.
    Returns the normalized spec; malformed/nonfinite/out-of-bounds or
    mode-contradicting state is refused, never silently normalized."""
    if not isinstance(state, dict):
        _fail("follow spec must be an object")
    if state.get("version") != SCHEMA_VERSION:
        _fail(f"unsupported follow spec version "
              f"{state.get('version')!r}")
    extra = set(state) - set(SPEC_DEFAULTS)
    if extra:
        _fail("follow spec: unknown field(s) " + ", ".join(sorted(extra)))
    mode = _enum(state.get("mode", "locked"), "mode", MODES)
    targets = _validate_targets(state.get("targets"))
    anchor = _group(state, "anchor")
    anchor = {"u": _finite(anchor.get("u", 0.5), "anchor.u",
                           lo=0.0, hi=1.0),
              "v": _finite(anchor.get("v", 0.5), "anchor.v",
                           lo=0.0, hi=1.0)}
    offset = _group(state, "offset")
    offset = {"x": _finite(offset.get("x", 0.0), "offset.x",
                           lo=-COORD_BOUND, hi=COORD_BOUND),
              "y": _finite(offset.get("y", 0.0), "offset.y",
                           lo=-COORD_BOUND, hi=COORD_BOUND)}
    axes = _enum(state.get("axes", "both"), "axes", AXES)
    smoothing = _group(state, "smoothing")
    smoothing = {"tau_seconds": _finite(
        smoothing.get("tau_seconds", 0.0), "smoothing.tau_seconds",
        lo=0.0, hi=TAU_MAX_SECONDS)}
    temporal = _group(state, "temporal")
    for k in ("lead_frames", "lag_frames"):
        v = temporal.get(k, 0)
        if isinstance(v, bool) or not isinstance(v, int):
            _fail(f"temporal.{k} must be an integer")
        if not (0 <= v <= LEAD_LAG_MAX):
            _fail(f"temporal.{k} {v} outside [0, {LEAD_LAG_MAX}]")
    temporal = {"lead_frames": temporal.get("lead_frames", 0),
                "lag_frames": temporal.get("lag_frames", 0)}
    if temporal["lead_frames"] and temporal["lag_frames"]:
        _fail("temporal: lead and lag are mutually exclusive")
    dead_zone = _group(state, "dead_zone")
    dead_zone = {"w": _finite(dead_zone.get("w", 0.0), "dead_zone.w",
                              lo=0.0, hi=1.0),
                 "h": _finite(dead_zone.get("h", 0.0), "dead_zone.h",
                              lo=0.0, hi=1.0)}
    framing = _group(state, "framing")
    zlo = framing.get("min_zoom")
    zhi = framing.get("max_zoom")
    zlo = None if zlo is None else _finite(
        zlo, "framing.min_zoom", lo=1.0e-4, hi=1.0e4)
    zhi = None if zhi is None else _finite(
        zhi, "framing.max_zoom", lo=1.0e-4, hi=1.0e4)
    if zlo is not None and zhi is not None and zlo > zhi:
        _fail("framing.min_zoom must not exceed framing.max_zoom")
    framing = {"adaptive_zoom": _bool(
        framing.get("adaptive_zoom", False), "framing.adaptive_zoom"),
        "margin": _finite(framing.get("margin", 0.0), "framing.margin",
                          lo=0.0, hi=COORD_BOUND),
        "min_zoom": zlo, "max_zoom": zhi,
        "zoom_tau_seconds": _finite(
            framing.get("zoom_tau_seconds", 0.0),
            "framing.zoom_tau_seconds", lo=0.0, hi=TAU_MAX_SECONDS)}
    path = _group(state, "path")
    pid = path.get("path_id")
    if pid is not None and (not isinstance(pid, str) or not pid
                            or len(pid) > 80):
        _fail("path.path_id must be a non-empty string or null")
    path = {"path_id": pid,
            "mode": _enum(path.get("mode", "project"), "path.mode",
                          PATH_CONSTRAINT_MODES),
            "offset_x": _finite(path.get("offset_x", 0.0),
                                "path.offset_x", lo=-COORD_BOUND,
                                hi=COORD_BOUND),
            "offset_y": _finite(path.get("offset_y", 0.0),
                                "path.offset_y", lo=-COORD_BOUND,
                                hi=COORD_BOUND)}
    if path["mode"] == "project" and (path["offset_x"]
                                    or path["offset_y"]):
        _fail("path.mode 'project' takes no offset — use 'offset'")
    override = _group(state, "override")
    override = {"enabled": _bool(override.get("enabled", False),
                                 "override.enabled"),
                "dx": _finite(override.get("dx", 0.0), "override.dx",
                              lo=-COORD_BOUND, hi=COORD_BOUND),
                "dy": _finite(override.get("dy", 0.0), "override.dy",
                              lo=-COORD_BOUND, hi=COORD_BOUND),
                "zoom_scale": _finite(override.get("zoom_scale", 1.0),
                                      "override.zoom_scale",
                                      lo=1.0e-4, hi=1.0e4)}
    fallback = _enum(state.get("fallback", "hold"), "fallback",
                     FALLBACKS)

    # Mode coherence — the named modes are canonical parameter
    # families; unconstrained compositions declare "custom".
    tau = smoothing["tau_seconds"]
    lead = temporal["lead_frames"]
    lag = temporal["lag_frames"]
    dz_on = dead_zone["w"] > 0.0 or dead_zone["h"] > 0.0
    if mode == "locked" and (tau or lead or lag or dz_on):
        _fail("mode 'locked' takes no smoothing, lead/lag or dead zone")
    if mode == "smooth" and (tau == 0.0 or dz_on):
        _fail("mode 'smooth' requires tau_seconds > 0 and no dead zone")
    if mode == "lead" and (lead == 0 or lag):
        _fail("mode 'lead' requires lead_frames > 0 (and no lag)")
    if mode == "lag" and (lag == 0 or lead):
        _fail("mode 'lag' requires lag_frames > 0 (and no lead)")
    if mode == "dead_zone" and not dz_on:
        _fail("mode 'dead_zone' requires dead_zone.w or .h > 0")

    return {"version": SCHEMA_VERSION, "mode": mode,
            "targets": targets, "anchor": anchor, "offset": offset,
            "axes": axes, "smoothing": smoothing, "temporal": temporal,
            "dead_zone": dead_zone, "framing": framing, "path": path,
            "override": override, "fallback": fallback}


def empty_spec() -> dict:
    return validate_spec({"version": SCHEMA_VERSION})


def canonical_spec_json(spec: dict) -> str:
    return A.canonical_json(spec)


# ── evaluation ──────────────────────────────────────────────────────
#
# Injected authorities (identical on both mirrors):
#   resolve_target(clip_id, tl_frame) ->
#       {"x": f, "y": f, "bounds": (x0,y0,x1,y1) | None,
#        "available": bool, "reason": str | None}
#   eval_authored(tl_frame) -> the six authored camera params
#       (channels + embedded path already composed)
#
# Both are pure functions of the timeline frame — the evaluator never
# touches persistence, clocks or mutable state itself.

ResolvedTarget = dict
ResolveFn = Callable[[str, int], ResolvedTarget]
AuthoredFn = Callable[[int], dict[str, float]]

_ANCHOR_FRAC = {"center": (0.5, 0.5), "top": (0.5, 0.0),
                "bottom": (0.5, 1.0), "left": (0.0, 0.5),
                "right": (1.0, 0.5)}


def _anchor_point(x: float, y: float,
                  bounds: tuple | None,
                  anchor: str) -> tuple[float, float]:
    """The target's framing point: the named anchor selects the point
    inside authoritative bounds (edge midpoints / center); point-only
    targets resolve their evaluated anchor point regardless — the
    anchor is inert there, never a fabricated bound."""
    if bounds is None:
        return (x, y)
    fu, fv = _ANCHOR_FRAC[anchor]
    return (bounds[0] + fu * (bounds[2] - bounds[0]),
            bounds[1] + fv * (bounds[3] - bounds[1]))


def _ema_window(tau_seconds: float, fps: float) -> tuple[int, float]:
    """(window, α) for the EMA. α = 1−exp(−1/(τ·fps)); the window is
    the smaller of the convergence horizon (residual ≤1e-9 of range)
    and HISTORY_MAX_FRAMES."""
    if tau_seconds <= 0.0 or fps <= 0.0:
        return 0, 1.0
    alpha = 1.0 - math.exp(-1.0 / (tau_seconds * fps))
    if alpha >= 1.0:
        return 0, alpha
    need = math.ceil(math.log(1e-9) / math.log(1.0 - alpha))
    return min(need, HISTORY_MAX_FRAMES), alpha


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def eval_follow(spec: dict, tl_frame: int, *,
                resolve_target: ResolveFn,
                eval_authored: AuthoredFn,
                comp_w: float, comp_h: float, fps: float,
                path_doc: Any = None) -> dict:
    """The canonical follow evaluation at one timeline frame.

    ``tl_frame`` is an integer timeline frame; the caller maps the
    shot-local channel domain. Returns the composed result::

        {"status": "resolved"|"unavailable"|"refused",
         "offset": [ox, oy],        # follow contribution to cx/cy
                                    # (axis-masked, pre-override)
         "zoom": z | None,          # adaptive-zoom result else None
         "look_at": [x, y],         # comp-space camera look-at
         "params": {cx..anchor_y},  # full composed camera params
         "targets": [{clip_id, x, y, available, reason, bounds}],
         "diagnostics": {"window", "work", "truncated",
                         "residual", "notes": [...]}}

    A disabled/empty spec is refused upstream — this evaluates an
    ENABLED spec. Unavailable targets resolve to their last-seen
    window position under fallback 'hold' (a target never resolved
    inside the bounded window contributes nothing — authored
    passthrough, status 'unavailable'), or status 'refused' under
    'refuse'.
    """
    mode = spec["mode"]
    targets = spec["targets"]
    anchor = spec["anchor"]
    offset = spec["offset"]
    axes = spec["axes"]
    tau = spec["smoothing"]["tau_seconds"]
    lead = spec["temporal"]["lead_frames"]
    lag = spec["temporal"]["lag_frames"]
    dz = spec["dead_zone"]
    framing = spec["framing"]
    pathc = spec["path"]
    override = spec["override"]
    fallback = spec["fallback"]
    n_targets = len(targets)
    notes: list[str] = []

    # ── bounded reconstruction window ────────────────────────────
    # The filters needing history: dead-zone (settled-seed then
    # sequential gating), EMA position smoothing, EMA zoom smoothing.
    # lead/lag shift the TARGET sample, not the window.
    win_ema, alpha = _ema_window(tau, fps)
    win_zema, zalpha = _ema_window(
        framing["zoom_tau_seconds"] if framing["adaptive_zoom"] else 0.0,
        fps)
    dz_active = dz["w"] > 0.0 or dz["h"] > 0.0
    window = 0
    if dz_active or (fallback == "hold" and n_targets):
        # latch semantics need the bounded history: a dead-zone holds
        # until re-containment; a held target holds its last-seen
        # position within the window — both reconstruct identically.
        window = HISTORY_MAX_FRAMES
    window = max(window, win_ema, win_zema)
    # Work bound: every window frame costs n_targets target evals + 1
    # authored eval. Truncate deterministically and disclose.
    per_frame = max(1, n_targets + 1)
    max_window = FOLLOW_EVAL_LIMIT // per_frame
    truncated = window > max_window
    window = min(window, max_window)
    work = (window + 1) * per_frame
    residual = None
    if tau > 0 and not truncated:
        residual = (1.0 - alpha) ** win_ema  # ≤ 1e-9 by construction
    elif tau > 0 and truncated:
        residual = (1.0 - alpha) ** window
        notes.append("history window truncated by the work bound — "
                     f"EMA residual ≤ {residual:.3g} of target range")

    shift = lead if mode == "lead" else (-lag if mode == "lag" else 0)
    t0 = tl_frame - window

    # ── per-frame desired positions over the window ──────────────
    # D_raw(i) = T(i) − a + R(θ)(a − Δa/z): the look-at placing the
    # composite target point on the framing anchor under the authored
    # affine (pivot included).
    da = ((anchor["u"] - 0.5) * comp_w, (anchor["v"] - 0.5) * comp_h)
    dseq: list[tuple[float, float] | None] = []   # None = unresolved
    zseq: list[float | None] = []                 # adaptive zoom raw
    last_seen: dict[str, tuple[float, float, Any]] = {}
    missing_ids: list[str] = []
    point_only = True
    per_target_last: list[dict] = []

    for i in range(t0, tl_frame + 1):
        t_sample = i + shift
        pts: list[tuple[float, float]] = []
        wts: list[float] = []
        bx0 = by0 = bx1 = by1 = None
        missing_here: list[str] = []
        for trg in targets:
            r = resolve_target(trg["clip_id"], t_sample)
            if i == tl_frame:
                per_target_last.append({
                    "clip_id": trg["clip_id"],
                    "weight": trg["weight"], "anchor": trg["anchor"],
                    "x": r.get("x"), "y": r.get("y"),
                    "available": r.get("available", False),
                    "reason": r.get("reason"),
                    "bounds": r.get("bounds")})
            if r.get("available"):
                last_seen[trg["clip_id"]] = (r["x"], r["y"],
                                             r.get("bounds"))
            elif fallback == "refuse":
                # strict refusal: a required target is unresolvable —
                # never silently drop it from the composite.
                missing_here.append(trg["clip_id"])
                continue
            else:  # hold — deterministic last-known within the window
                h = last_seen.get(trg["clip_id"])
                if h is None:
                    missing_here.append(trg["clip_id"])
                    continue
                r = {"x": h[0], "y": h[1], "bounds": h[2]}
            b = r.get("bounds")
            pts.append(_anchor_point(r["x"], r["y"], b,
                                     trg["anchor"]))
            wts.append(trg["weight"])
            if b is not None:
                point_only = False
                bx0 = b[0] if bx0 is None else min(bx0, b[0])
                by0 = b[1] if by0 is None else min(by0, b[1])
                bx1 = b[2] if bx1 is None else max(bx1, b[2])
                by1 = b[3] if by1 is None else max(by1, b[3])
        if not pts or (fallback == "refuse" and missing_here):
            dseq.append(None)
            zseq.append(None)
            missing_ids.extend(missing_here)
            continue
        sw = sum(wts)
        tx = sum(p[0] * w for p, w in zip(pts, wts)) / sw
        ty = sum(p[1] * w for p, w in zip(pts, wts)) / sw
        a = eval_authored(i)
        ax_, ay_ = a["anchor_x"], a["anchor_y"]
        z_i = a["zoom"]
        th = math.radians(a["rotation_deg"])
        ct, st = math.cos(th), math.sin(th)
        # L = T − a + R(θ)(a − Δa/z)
        gx = ax_ - da[0] / z_i
        gy = ay_ - da[1] / z_i
        dx = tx - ax_ + (ct * gx - st * gy)
        dy = ty - ay_ + (st * gx + ct * gy)
        dseq.append((dx, dy))
        if framing["adaptive_zoom"] and bx0 is not None:
            bw = (bx1 - bx0) + 2.0 * framing["margin"]
            bh = (by1 - by0) + 2.0 * framing["margin"]
            z_raw = min(comp_w / bw if bw > 0 else 1e4,
                        comp_h / bh if bh > 0 else 1e4)
            z_lo = framing["min_zoom"] if framing["min_zoom"] is not None \
                else 1.0e-4
            z_hi = framing["max_zoom"] if framing["max_zoom"] is not None \
                else 1.0e4
            zseq.append(_clamp(z_raw, z_lo, z_hi))
        else:
            zseq.append(None)

    if framing["adaptive_zoom"] and point_only:
        notes.append("adaptive zoom inert — targets carry no "
                     "authoritative bounds (point-only framing; no "
                     "full-body containment claim)")
    if missing_ids:
        notes.append("unresolved target(s) in window: "
                     + ", ".join(sorted(set(missing_ids))))

    if dseq[window] is None:
        if fallback == "refuse":
            return {"status": "refused",
                    "reason": "a required follow target does not "
                              "resolve at this frame",
                    "offset": [0.0, 0.0], "zoom": None,
                    "look_at": None, "params": None,
                    "targets": per_target_last,
                    "diagnostics": {"window": window, "work": work,
                                    "truncated": truncated,
                                    "residual": residual,
                                    "notes": notes}}
        # hold — deterministic: follow contributes nothing (authored
        # passthrough), disclosed honestly.
        return {"status": "unavailable",
                "offset": [0.0, 0.0], "zoom": None, "look_at": None,
                "params": None, "targets": per_target_last,
                "diagnostics": {"window": window, "work": work,
                                "truncated": truncated,
                                "residual": residual, "notes": notes}}

    # ── temporal filters on the D_raw sequence ───────────────────
    # dead-zone: hold while the desired position stays inside the
    # comp-normalized rect centered on the current camera position;
    # on exit, move the minimum amount to re-contain it.
    dfilt: list[tuple[float, float] | None] = list(dseq)
    if dz_active:
        hw = dz["w"] * comp_w / 2.0
        hh = dz["h"] * comp_h / 2.0
        cur: tuple[float, float] | None = None
        for k, d in enumerate(dfilt):
            if d is None:
                continue
            if cur is None:
                cur = d
                dfilt[k] = d
                continue
            zx0, zy0 = cur[0] - hw, cur[1] - hh
            zx1, zy1 = cur[0] + hw, cur[1] + hh
            if zx0 <= d[0] <= zx1 and zy0 <= d[1] <= zy1:
                dfilt[k] = cur          # inside → hold
                continue
            # Minimal move: the camera slides by exactly the overshoot
            # so the desired point lands ON the zone boundary —
            # cur' = d + (cur − clamp(d, zone(cur))).
            cx_ = _clamp(d[0], zx0, zx1)
            cy_ = _clamp(d[1], zy0, zy1)
            cur = (d[0] + cur[0] - cx_, d[1] + cur[1] - cy_)
            dfilt[k] = cur
    # EMA smoothing (position)
    if tau > 0.0:
        cur2: tuple[float, float] | None = None
        for k, d in enumerate(dfilt):
            if d is None:
                continue
            if cur2 is None:
                cur2 = d
            else:
                cur2 = (cur2[0] + alpha * (d[0] - cur2[0]),
                        cur2[1] + alpha * (d[1] - cur2[1]))
            dfilt[k] = cur2
    D = dfilt[window]
    assert D is not None

    # ── adaptive zoom smoothing (same bounded window) ────────────
    z_follow: float | None = None
    if framing["adaptive_zoom"]:
        zcur: float | None = None
        for k, zv in enumerate(zseq):
            if zv is None:
                continue
            if zcur is None:
                zcur = zv
            else:
                zcur = zcur + zalpha * (zv - zcur)
            zseq[k] = zcur
        z_follow = zcur

    # ── path constraint: bounded nearest-point projection ────────
    path_ev = None
    if pathc["path_id"] and path_doc is not None:
        proj = _project_onto_path(path_doc, D)
        D = (proj[0] + pathc["offset_x"], proj[1] + pathc["offset_y"])
        path_ev = {"u": proj[2], "x": proj[0], "y": proj[1],
                   "path_id": pathc["path_id"]}
    elif pathc["path_id"]:
        notes.append("path constraint inert — bound path did not "
                     "resolve")

    # ── framing offset ────────────────────────────────────────────
    D = (D[0] + offset["x"], D[1] + offset["y"])

    # ── composition (order 4 + 5) ────────────────────────────────
    a_t = eval_authored(tl_frame)
    ox = D[0] - comp_w / 2.0
    oy = D[1] - comp_h / 2.0
    if axes == "x":
        oy = 0.0
    elif axes == "y":
        ox = 0.0
    ov = override
    cx = ox + a_t["cx"] + (ov["dx"] if ov["enabled"] else 0.0)
    cy = oy + a_t["cy"] + (ov["dy"] if ov["enabled"] else 0.0)
    zs = ov["zoom_scale"] if ov["enabled"] else 1.0
    zoom = (z_follow if z_follow is not None else a_t["zoom"]) * zs
    params = {"cx": cx, "cy": cy, "zoom": zoom,
              "rotation_deg": a_t["rotation_deg"],
              "anchor_x": a_t["anchor_x"], "anchor_y": a_t["anchor_y"]}
    return {"status": "resolved", "offset": [ox, oy],
            "zoom": z_follow, "look_at": [D[0], D[1]],
            "params": params, "targets": per_target_last,
            "path": path_ev,
            "diagnostics": {"window": window, "work": work,
                            "truncated": truncated,
                            "residual": residual, "notes": notes}}


def _project_onto_path(path_doc, pt: tuple[float, float]
                       ) -> tuple[float, float, float]:
    """Bounded deterministic nearest-point projection of a comp-space
    point onto an authored spatial path — PATH_PROJ_SAMPLES uniform
    parametric samples + a fixed-iteration local refinement on the
    best segment. Path geometry is read-only."""
    from app.domain import spatial as S
    n = PATH_PROJ_SAMPLES
    best_u, best_d2 = 0.0, float("inf")
    for k in range(n):
        u = k / (n - 1)
        x, y = S.point_at(path_doc, u, "parametric", None)
        d2 = (x - pt[0]) ** 2 + (y - pt[1]) ** 2
        if d2 < best_d2:
            best_u, best_d2 = u, d2
    # local golden-section refinement inside the best sampling cell —
    # fixed iteration count, deterministic.
    step = 1.0 / (n - 1)
    lo, hi = max(0.0, best_u - step), min(1.0, best_u + step)
    inv_phi = (math.sqrt(5.0) - 1.0) / 2.0
    for _ in range(PATH_PROJ_REFINE_ITERS):
        if hi - lo <= 1e-12:
            break
        c = hi - inv_phi * (hi - lo)
        d = lo + inv_phi * (hi - lo)
        xc, yc = S.point_at(path_doc, c, "parametric", None)
        xd, yd = S.point_at(path_doc, d, "parametric", None)
        fc = (xc - pt[0]) ** 2 + (yc - pt[1]) ** 2
        fd = (xd - pt[0]) ** 2 + (yd - pt[1]) ** 2
        if fc < fd:
            hi = d
        else:
            lo = c
    u = (lo + hi) / 2.0
    x, y = S.point_at(path_doc, u, "parametric", None)
    return (x, y, u)


# ── target anchor → comp-space point ────────────────────────────────

def target_point(anchor: str, pos: tuple[float, float],
                 bounds: tuple[float, float, float, float] | None
                 ) -> tuple[float, float]:
    """The resolved target POINT for one clip: the authored anchor
    position unless a named edge anchor is requested (bounds
    required — absent bounds fall back to the anchor point with no
    containment claim)."""
    if bounds is None or anchor == "center":
        return pos
    x0, y0, x1, y1 = bounds
    return {"top": ((x0 + x1) / 2.0, y0),
            "bottom": ((x0 + x1) / 2.0, y1),
            "left": (x0, (y0 + y1) / 2.0),
            "right": (x1, (y0 + y1) / 2.0)}[anchor]
