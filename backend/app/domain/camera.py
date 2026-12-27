"""AVEP-3-I3 — canonical virtual camera contract (``cameraspec/v1``).

A 2D composition-space virtual camera: which point of the composition
the frame looks at, how much it magnifies, and how it rolls — NOT a
reconstructed 3D scene. Every quantity is finite and bounded; this
module is the single authority for schema, defaults, evaluation and
the comp→screen affine, consumed identically by the backend, the
TypeScript mirror and the persistence layer.

Camera model (canonical semantics)
----------------------------------
A camera spec carries six scalar parameters, each a static value and/or
a keyframed channel over the shot-local frame domain (frame 0 = the
assigned shot's timeline start; the channel mechanics — hold, linear,
ease, bezier with tangent metadata — are the unchanged animation
contract evaluated through the ``pos_x`` mechanics carrier, exactly
like the spatial progress channel):

    cx, cy        – framing-center offset from composition center, in
                    composition units (x right, y down). The comp-space
                    look-at point is L = (W/2 + cx, H/2 + cy).
    zoom          – magnification; the visible comp-space extent is
                    W/zoom × H/zoom. zoom = 1 frames the whole comp.
                    Strictly positive within [ZOOM_MIN, ZOOM_MAX].
    rotation_deg  – camera roll in degrees, CCW-positive. The world
                    appears to rotate −θ in frame.
    anchor_x, anchor_y – rotation pivot, expressed as a comp-unit
                    offset from the look-at point. The pivot is
                    P = L + (anchor_x, anchor_y); anchor (0,0) rolls
                    about the framing center.

Transform: comp point p → screen point (comp units, frame centered on
the comp center C):

    screen(p) = C + zoom · R(−θ) · (p − P) + zoom · (P − L)

Neutral is the identity: cx=cy=anchor=0, zoom=1, θ=0 → screen(p) = p.

Path driving (``camerapathbind/v1`` sub-document, the spatialbind/v1
field shape evaluated by the unchanged spatial engine): an enabled
path binding adds (dx, dy) to (cx, cy) and rotation_delta to
rotation_deg — the camera follows an authored motion path in the same
deterministic composition order a clip transform does.

Time domain: channel frames are shot-local — the camera's frame 0 is
the assigned shot's timeline start, so a clip move carries the camera
with it; a split fragment sharing shot_id keeps resolving the same
camera (continuity). ``origin_tl_frames`` is reserved (0).

Tolerances: parameter comparisons reuse the animation contract's
absolute 1e-6 / relative 1e-9. Screen-space interaction in the
TypeScript mirror may declare a coarser pixel tolerance (documented in
the mirror), never a looser authoring tolerance.
"""

from __future__ import annotations

import math
from typing import Any

from app.domain import animation as A
from app.domain import spatial as S

CONTRACT = "cameraspec/v1"
SCHEMA_VERSION = 1

# ── parameter registry ──────────────────────────────────────────────
# Ordered; each entry = (default, lo, hi) — authored values (statics
# AND keyframe values) must stay inside the explicit finite bound. The
# zoom lower bound is strictly positive. Path-driven displacement is
# added AFTER bound checking (authored bounds govern authored values;
# a path may legitimately carry the look-at anywhere in comp space).
CAMERA_PARAMS: dict[str, tuple[float, float, float]] = {
    "cx":           (0.0, -1.0e6, 1.0e6),
    "cy":           (0.0, -1.0e6, 1.0e6),
    "zoom":         (1.0, 1.0e-4, 1.0e4),
    "rotation_deg": (0.0, -36000.0, 36000.0),
    "anchor_x":     (0.0, -1.0e6, 1.0e6),
    "anchor_y":     (0.0, -1.0e6, 1.0e6),
}
CAMERA_PARAM_ORDER = tuple(CAMERA_PARAMS)
NEUTRAL_PARAMS: dict[str, float] = {p: d for p, (d, _, _) in
                                    CAMERA_PARAMS.items()}

# Mechanics carrier: camera channels validate through the animation
# contract as ``pos_x`` (finite, unbounded) — the identical carrier
# trick the spatial progress channel uses with ``opacity``. The
# carrier is internal mechanics only; persisted states and every
# public surface use the camera parameter names.
CARRIER_PARAM = "pos_x"

# Channel frames are shot-local (the assigned shot's clip-local frame).
CHANNEL_TIME_DOMAIN = "clip_local"

# Finite resource limits (A: explicit, not UI-convenience caps):
CAMERA_MAX_KEYS_PER_CHANNEL = 2048   # per channel per camera
CAMERA_EVAL_LIMIT = 8192             # aggregate evaluations per batch
                                   # (parity with the animation
                                   # export evaluation bound)

# Absolute/relative tolerances for parameter + neutral equivalence —
# the animation contract's own tolerances, preserved verbatim.
ABS_TOL = 1e-6
REL_TOL = 1e-9


class CameraError(A.AnimError):
    """Camera contract violation — same 422 surface family as AnimError
    through the store layer; malformed or out-of-bounds camera state
    is refused, never silently normalized."""


def _fail(msg: str) -> None:
    raise CameraError(msg)


def _finite(v: Any, name: str) -> float:
    try:
        return A._finite_number(v, name)
    except A.AnimError as exc:
        _fail(str(exc))


def _check_id(v: Any, name: str) -> str:
    if not isinstance(v, str) or not v:
        _fail(f"{name} must be a non-empty string")
    if len(v) > 80:
        _fail(f"{name} is too long")
    return v


def check_value(param: str, v: Any, *, name: str = "value") -> float:
    """Finite + per-param explicit bound. Authored values only — the
    path-driven contribution is evaluated, not authored."""
    if param not in CAMERA_PARAMS:
        _fail(f"unknown camera parameter '{param}'")
    f = _finite(v, name)
    _, lo, hi = CAMERA_PARAMS[param]
    if not (lo <= f <= hi):
        _fail(f"{param} {name} {f} outside [{lo}, {hi}]")
    return f


def check_params(params: Any) -> dict[str, float]:
    """Validate a {param: value} mapping (subset allowed)."""
    if not isinstance(params, dict):
        _fail("params must be an object")
    extra = set(params) - set(CAMERA_PARAMS)
    if extra:
        _fail("unknown camera parameter(s) " + ", ".join(sorted(extra)))
    return {p: check_value(p, v) for p, v in params.items()}


# ── channels ────────────────────────────────────────────────────────

def channel(param: str, *, static_value: float | None = None,
            keys: tuple[A.Keyframe, ...] = (),
            enabled: bool = True) -> A.Channel:
    """The canonical mechanics channel for one camera parameter."""
    if param not in CAMERA_PARAMS:
        _fail(f"unknown camera parameter '{param}'")
    default = CAMERA_PARAMS[param][0]
    try:
        return A.Channel(param=CARRIER_PARAM,
                         time_domain=CHANNEL_TIME_DOMAIN,
                         enabled=enabled,
                         static_value=(default if static_value is None
                                       else static_value),
                         keys=keys)
    except A.AnimError as exc:
        _fail(f"{param}: {exc}")


def _channel_from_state(param: str, chd: dict) -> A.Channel:
    ks = tuple(A.Keyframe(id=k.get("id"), frame=k.get("frame"),
                          value=k.get("value"),
                          interp=k.get("interp", "linear"),
                          curve=k.get("curve"))
               for k in chd.get("keys", []))
    return channel(param, static_value=chd.get("static_value"),
                   keys=ks, enabled=chd.get("enabled", True))


def _validate_channel_state(param: str, chd: Any) -> dict:
    """Normalize one channel sub-document {static_value, keys, enabled}
    — full contract mechanics via the carrier, plus the per-param
    authored-value bound on every static and key."""
    if not isinstance(chd, dict):
        _fail(f"channels.{param} must be an object")
    extra = set(chd) - {"static_value", "keys", "enabled"}
    if extra:
        _fail(f"channels.{param}: unknown field(s) "
              + ", ".join(sorted(extra)))
    enabled = chd.get("enabled", True)
    if not isinstance(enabled, bool):
        _fail(f"channels.{param}.enabled must be a boolean")
    sv = chd.get("static_value")
    if sv is not None:
        sv = check_value(param, sv, name="static_value")
    keys_in = chd.get("keys")
    if keys_in is None:
        keys_in = []
    if not isinstance(keys_in, list):
        _fail(f"channels.{param}.keys must be an array")
    if len(keys_in) > CAMERA_MAX_KEYS_PER_CHANNEL:
        _fail(f"channel '{param}' exceeds "
              f"{CAMERA_MAX_KEYS_PER_CHANNEL} keys")
    keys = []
    for i, k in enumerate(keys_in):
        if not isinstance(k, dict):
            _fail(f"channels.{param}.keys[{i}] must be an object")
        extra_k = set(k) - {"id", "frame", "value", "interp", "curve"}
        if extra_k:
            _fail(f"channels.{param}.keys[{i}]: unknown field(s) "
                  + ", ".join(sorted(extra_k)))
        v = k.get("value")
        if v is not None:
            v = check_value(param, v, name=f"keys[{i}].value")
        keys.append({"id": k.get("id"), "frame": k.get("frame"),
                     "value": v, "interp": k.get("interp", "linear"),
                     "curve": k.get("curve")})
    # Contract mechanics (ordering, interp modes, curve/tangent
    # metadata, analytic bezier bound checks) via the pos_x carrier.
    _channel_from_state(param, {"static_value": sv, "keys": keys,
                                "enabled": enabled})
    return {"static_value": sv, "keys": keys, "enabled": enabled}


# ── spec state (cameraspec/v1) ──────────────────────────────────────
#
# Persisted shape:
#   {"version": 1,
#    "channels": {param: {"static_value": f|null,
#                         "keys": [key, ...], "enabled": bool}},
#    "path": null | <spatialbind/v1-shaped binding sub-document>}
#
# Row-level enabled lives on the cameras row (not inside the spec) —
# the spec is pure camera state.
SPEC_DEFAULTS: dict = {"version": SCHEMA_VERSION, "channels": {},
                      "path": None}


def validate_path_binding(state: Any) -> dict | None:
    """The embedded camera motion-path binding — a ``spatialbind/v1``
    field-shape sub-document validated by the unchanged spatial
    validator. Path-driven channels live on the [0,1] progress domain
    keyed in shot-local frames."""
    if state is None:
        return None
    try:
        return S.validate_binding_state(state)
    except S.SpatialError as exc:
        _fail(f"path binding: {exc}")


def validate_spec(state: Any) -> dict:
    """Structural + semantic validation of a ``cameraspec/v1`` state.
    Returns the normalized spec (canonical channel order, floats)."""
    if not isinstance(state, dict):
        _fail("camera spec must be an object")
    if state.get("version") != SCHEMA_VERSION:
        _fail(f"unsupported camera spec version {state.get('version')!r}")
    extra = set(state) - set(SPEC_DEFAULTS)
    if extra:
        _fail("camera spec: unknown field(s) " + ", ".join(sorted(extra)))
    channels_in = state.get("channels")
    if channels_in is None:
        channels_in = {}
    if not isinstance(channels_in, dict):
        _fail("channels must be an object")
    extra_c = set(channels_in) - set(CAMERA_PARAMS)
    if extra_c:
        _fail("unknown camera channel(s) " + ", ".join(sorted(extra_c)))
    channels = {p: _validate_channel_state(p, channels_in[p])
                for p in CAMERA_PARAM_ORDER if p in channels_in}
    return {"version": SCHEMA_VERSION, "channels": channels,
            "path": validate_path_binding(state.get("path"))}


def empty_spec() -> dict:
    return validate_spec({"version": SCHEMA_VERSION})


def spec_is_animated(spec: dict) -> bool:
    """True when any channel carries keyframes or a bound+enabled path."""
    for chd in (spec.get("channels") or {}).values():
        if chd.get("keys"):
            return True
    p = spec.get("path")
    return bool(p and p.get("enabled"))


# ── evaluation ──────────────────────────────────────────────────────

def eval_params(spec: dict, channel_frame: int) -> dict[str, float]:
    """Resolved camera params at a shot-local channel frame.

    Static default when a param has no keys; canonical ``evaluate``
    semantics otherwise. The authored bound is enforced at
    validation — evaluation re-checks finiteness only."""
    vals = dict(NEUTRAL_PARAMS)
    for p, chd in (spec.get("channels") or {}).items():
        ch = _channel_from_state(p, chd)
        if chd.get("keys") and chd.get("enabled", True):
            v = A.evaluate(ch, channel_frame)
            if not math.isfinite(v):
                _fail(f"{p} evaluated to a nonfinite value")
            vals[p] = v
        elif chd.get("static_value") is not None:
            vals[p] = chd["static_value"]
    return vals


def eval_camera(spec: dict, channel_frame: int, *,
                path_doc: S.SpatialPathDoc | None = None) -> dict:
    """Full camera state at a shot-local frame: params composed with
    the path effect (deterministic order — channels, then path
    displacement + tangent rotation), plus the comp→screen affine and
    the framed rect. ``comp`` is (width, height) in comp units."""
    vals = eval_params(spec, channel_frame)
    path_ev: dict | None = None
    pb = spec.get("path")
    if pb and pb.get("enabled") and path_doc is not None:
        ev = S.eval_binding(path_doc, pb, channel_frame)
        path_ev = {"dx": ev["dx"], "dy": ev["dy"],
                   "rotation_delta_deg": ev["rotation_delta_deg"],
                   "u": ev["u"], "progress": ev["progress"],
                   "tangent_deg": ev["tangent_deg"],
                   "x": ev["x"], "y": ev["y"]}
        vals["cx"] += ev["dx"]
        vals["cy"] += ev["dy"]
        vals["rotation_deg"] += ev["rotation_delta_deg"]
    return {"params": vals, "path": path_ev}


def eval_camera_range(spec: dict, frames: list[int], *,
                      path_doc: S.SpatialPathDoc | None = None,
                      limit: int = CAMERA_EVAL_LIMIT) -> list[dict]:
    """Bounded batch evaluation — the aggregate evaluation bound is
    per batch of frames (each frame costs ≤ len(CAMERA_PARAMS) + 1
    channel evaluations)."""
    if len(frames) * (len(CAMERA_PARAMS) + 1) > limit:
        _fail(f"camera evaluation batch exceeds the {limit} aggregate "
              "evaluation bound")
    return [eval_camera(spec, f, path_doc=path_doc) for f in frames]


# ── geometry: comp → screen affine ──────────────────────────────────

def look_at(params: dict[str, float], comp_w: float,
            comp_h: float) -> tuple[float, float]:
    """Comp-space look-at point L = C + (cx, cy)."""
    return (comp_w / 2.0 + params["cx"], comp_h / 2.0 + params["cy"])


def camera_matrix(params: dict[str, float], comp_w: float,
                  comp_h: float) -> tuple[float, ...]:
    """The comp→screen 2×3 affine ``(a, b, tx, c, d, ty)``:

        screen = C + z·R(−θ)·(p − P) + z·(P − L)

    with P = L + anchor. Neutral params produce the identity."""
    z = params["zoom"]
    th = math.radians(params["rotation_deg"])
    ct, st = math.cos(th), math.sin(th)
    lx, ly = look_at(params, comp_w, comp_h)
    px, py = lx + params["anchor_x"], ly + params["anchor_y"]
    a, b = z * ct, z * st
    c, d = -z * st, z * ct
    tx = comp_w / 2.0 + z * (px - lx) - (a * px + b * py)
    ty = comp_h / 2.0 + z * (py - ly) - (c * px + d * py)
    return (a, b, tx, c, d, ty)


def invert_matrix(m: tuple[float, ...]) -> tuple[float, ...]:
    """The exact inverse 2×3 affine (screen→comp)."""
    a, b, tx, c, d, ty = m
    det = a * d - b * c
    if det == 0:
        _fail("camera matrix is singular")
    ia, ib = d / det, -b / det
    ic, idd = -c / det, a / det
    return (ia, ib, -(ia * tx + ib * ty), ic, idd,
            -(ic * tx + idd * ty))


def apply_matrix(m: tuple[float, ...], x: float, y: float
                 ) -> tuple[float, float]:
    a, b, tx, c, d, ty = m
    return (a * x + b * y + tx, c * x + d * y + ty)


def is_neutral(params: dict[str, float], *, abs_tol: float = ABS_TOL,
               rel_tol: float = REL_TOL) -> bool:
    """Neutral equivalence under the animation contract's tolerances:
    the produced transform is the identity."""
    for p, d in NEUTRAL_PARAMS.items():
        v = params.get(p, d)
        if abs(v - d) > max(abs_tol, rel_tol * max(abs(v), abs(d))):
            return False
    return True


def visible_rect(params: dict[str, float], comp_w: float,
                 comp_h: float) -> dict:
    """The comp-space rect the camera frames — aspect-aware: the
    visible extent is comp/zoom centered on L, rolled by θ about P."""
    lx, ly = look_at(params, comp_w, comp_h)
    z = params["zoom"]
    return {"center": [lx, ly], "width": comp_w / z,
            "height": comp_h / z,
            "rotation_deg": params["rotation_deg"],
            "pivot": [lx + params["anchor_x"], ly + params["anchor_y"]]}


def frame_corners(params: dict[str, float], comp_w: float,
                  comp_h: float) -> list[list[float]]:
    """The four comp-space corners of the framed rect, in order
    TL,TR,BR,BL — the overlay polygon the canvas draws. Derived from
    the inverse affine so it is exactly consistent with
    ``camera_matrix`` (including anchor-pivot rotation)."""
    inv = invert_matrix(camera_matrix(params, comp_w, comp_h))
    hw, hh = comp_w / 2.0, comp_h / 2.0
    out = []
    for sx, sy in ((-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)):
        out.append(list(apply_matrix(inv, comp_w / 2.0 + sx,
                                     comp_h / 2.0 + sy)))
    return out


def canonical_spec_json(spec: dict) -> str:
    """Deterministic canonical JSON of a normalized spec — the
    persisted shape."""
    return A.canonical_json(spec)
