"""AVEP-3-I1 — canonical two-dimensional spatial motion engine contract.

Pure, deterministic, database-free. Python is the canonical
mathematical authority; ``anim/spatialEval.ts`` is the equivalent
interactive evaluator — both are qualified against the SAME shared
versioned conformance vectors
(``backend/tests/data/spatial_conformance_vectors.json``).

The engine separates three layers:

* ``SpatialPathDoc`` (``spatialpath/v1``) — reusable path geometry:
  ordered named nodes joined by linear or cubic-Bézier segments, open
  or closed. A path is project-scoped geometry, independent of any
  clip.
* Binding state (``spatialbind/v1``, persisted on ``spatial_bindings``
  rows) — per-clip motion binding: which path, whether it is enabled,
  the progress mode, direction, orientation and the temporal progress
  channel. The progress channel reuses the canonical animation
  keyframe/interpolation machinery (``animation.py`` semantics: hold /
  linear / ease_in_out / bezier with per-endpoint tangent metadata)
  carried on a [0,1] progress domain — identical bound semantics to
  the contract's ``opacity`` spec, which is used as the bound-carrier
  for channel validation. ``path_progress`` is deliberately NOT an
  ``animation.PARAMS`` member — the transform parameter set is frozen.
* Transform composition (``apply_spatial``) — the evaluated binding
  produces an ADDITIVE position displacement Δ = P(u) − P(u_ref) plus
  an optional additive rotation delta (tangent-aligned orientation);
  both fold into ``pos_x``/``pos_y``/``rotation_deg`` BEFORE the
  existing canonical affine assembly
  (``M = T(pos+anchor)·R·S·T(−anchor)``), so anchor semantics,
  negative-scale reflection and neutral-transform equivalence are
  preserved by construction. A disabled or absent binding returns no
  delta and is fully inert.

Declared canonical definitions (§7):

1. Coordinate system: path node/control coordinates are
   composition-canvas coordinates (pixels), same space the fitted
   clip rect lives in. The binding's reference origin is the path
   point evaluated at progress 0 in the binding's own mode/direction
   (``P(u_ref)``: forward → path start u=0, reverse → path end u=1);
   displacement is Δ(u) = P(u) − P(u_ref), so an enabled binding at
   progress 0 is an identity contribution.
2. Segment parameterization: segment i runs node[i] → node[(i+1) mod n]
   with local parameter t ∈ [0,1]. Raw parameterized progress maps
   u ∈ [0,1] → global parameter u·N_SEG (u=1 → last segment end).
   Distance-normalized progress maps u → target arc length u·L via
   deterministic arc-length inversion. Progress values are stored and
   evaluated in [0,1]; direction "reverse" substitutes p' = 1 − p.
3. Arc-length integration: adaptive Simpson quadrature of |B'(t)|
   (linear segments are closed-form) with Richardson error control.
   Inversion is a Newton–bisection hybrid on the monotone
   cumulative-arc function per segment — Newton steps on the analytic
   speed |B'(t)|, every iterate bracket-clamped so bisection's
   convergence guarantee bounds the work; explicit residual check,
   never silent substitution.
4. Convergence: ARC_ABS_TOL = ARC_REL_TOL = 1e-9, maximum adaptive
   depth 24; inversion absolute tolerance 1e-9 on the arc residual
   with ≤ 64 hybrid iterations (each bracket-clamped — worst case is
   bisection, bracket shrink ≤ 2^-64).
   Tangent degeneracy threshold TANGENT_EPS = 1e-9 on |B'| or chord
   length. Failure raises SpatialError — never silent substitution.
5. Tangent/orientation: tangent angle = atan2(dy, dx) in degrees of
   the segment derivative at the evaluated point; degenerate
   derivatives fall back to the segment chord direction, then the
   first non-degenerate segment chord of the path, then 0°. Reverse
   traversal adds 180°; ``orientation_offset_deg`` is added last.
6. Boundaries: open paths clamp at u=0/u=1 (first/last node); closed
   paths include the closing segment node[N−1]→node[0] and u=1 ≡ u=0
   is the seam node. Degenerate (zero-length) segments evaluate to
   their node position deterministically.
7. Affine composition order: spatial displacement is added to
   resolved ``pos_x``/``pos_y`` and the orientation delta to resolved
   ``rotation_deg``; the existing canonical assembly then applies —
   unchanged.
8. Time domains: the binding progress channel owns ``clip_local`` or
   ``source_content`` (operational); ``composition``/``normalized``
   are representation-reserved (static only). Channel frames follow
   the same origin_tl_frames / rational-FPS mapping rules as
   animation channels; non-integral source mappings refuse to invent
   a frame and contribute the static progress.
9. Persistence/lifecycle: ``spatial_paths`` rows carry the versioned
   geometry document + own revision counter; ``spatial_bindings``
   rows are per-clip (unique clip_id), ride the timeline snapshot /
   undo stack and clip lifecycle (trim/split/move/duplicate/delete)
   exactly as animation channels do. Clip duplication SHARES the path
   row (geometry is reusable); path duplication copies the document
   independently with a new path identity.
10. Preview/export admission: committed ENABLED bindings are honest
    refusal state — the interactive composite emits a refused op and
    final export refuses the clip until the binding is disabled or
    removed (I5 rendering is a separate authorized increment).

Complexity/work bounds (§6-I): MAX_NODES/MAX_SEGMENTS 256,
MAX_PATHS_PER_PROJECT 256, coordinate magnitude ≤ 1e6, serialized
geometry ≤ 128 KiB, per-call evaluation steps bounded by the arc
depth/iteration limits above.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass

from app.domain import animation as A

# ── Contracts ────────────────────────────────────────────────────────

CONTRACT_PATH = "spatialpath/v1"
CONTRACT_BINDING = "spatialbind/v1"
SCHEMA_VERSION = 1


class SpatialError(ValueError):
    """Contract validation / convergence failure (caller → 422)."""


def _fail(msg: str) -> None:
    raise SpatialError(msg)


# ── Bounds and tolerances ────────────────────────────────────────────

MAX_NODES = 256
MAX_SEGMENTS = 256
MAX_PATHS_PER_PROJECT = 256
MAX_NAME = 200
MAX_ID = 80
COORD_ABS_MAX = 1.0e6
GEOMETRY_MAX_BYTES = 128 * 1024
MAX_PROGRESS_KEYS = 128  # matches anim_transform.TRANSFORM_MAX_KEYS bound

SEGMENT_KINDS = ("linear", "cubic")
PROGRESS_MODES = ("parametric", "distance")
DIRECTIONS = ("forward", "reverse")
ORIENTATIONS = ("none", "tangent")
BINDING_DOMAINS = A.TIME_DOMAINS  # same declared set; reserved subset static-only

# Declared numerical tolerances (§7.4) — justified: arc quadrature and
# inversion act on pixel-space lengths where 1e-9 px is far below any
# representable sub-pixel difference; progress/position parity vs the
# TypeScript mirror uses the shared anim tolerances A.ABS_TOL/A.REL_TOL.
ARC_ABS_TOL = 1e-9
ARC_REL_TOL = 1e-9
ARC_MAX_DEPTH = 24
INV_ABS_TOL = 1e-9
INV_MAX_ITER = 64
TANGENT_EPS = 1e-9
# The progress channel's declared value domain. Bound semantics are
# identical to the animation contract's ``opacity`` spec ([0,1]) —
# Channel/Keyframe machinery is reused via that carrier parameter.
PROGRESS_CARRIER_PARAM = "opacity"
PROGRESS_MIN = 0.0
PROGRESS_MAX = 1.0


def _finite(v, where: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        _fail(f"{where}: value must be a number")
    f = float(v)
    if not math.isfinite(f):
        _fail(f"{where}: value must be finite")
    return f


def _coord(v, where: str) -> float:
    f = _finite(v, where)
    if abs(f) > COORD_ABS_MAX:
        _fail(f"{where}: |{f}| exceeds the {COORD_ABS_MAX:g} coordinate bound")
    return f


def _check_id(v, where: str) -> str:
    if not isinstance(v, str) or not v or len(v) > MAX_ID:
        _fail(f"{where}: id must be a non-empty string ≤ {MAX_ID} chars")
    return v


# ── spatialpath/v1 geometry document ────────────────────────────────


@dataclass(frozen=True)
class PathNode:
    id: str
    x: float
    y: float


@dataclass(frozen=True)
class PathSegment:
    """Node[i] → node[(i+1) % n]. Cubic control points are stored as
    (x, y) tuples in absolute composition-canvas coordinates; linear
    segments carry no control geometry."""
    id: str
    kind: str                    # "linear" | "cubic"
    c1: tuple[float, float] | None
    c2: tuple[float, float] | None


@dataclass(frozen=True)
class SpatialPathDoc:
    """Parsed + validated spatialpath/v1 document."""
    closed: bool
    nodes: tuple[PathNode, ...]
    segments: tuple[PathSegment, ...]

    @property
    def nseg(self) -> int:
        return len(self.segments)

    def seg_points(self, i: int):
        """(p0, c1, c2, p3) for segment i — linear → c1/c2 None."""
        n = self.nodes
        p0 = (n[i].x, n[i].y)
        p3 = (n[(i + 1) % len(n)].x, n[(i + 1) % len(n)].y)
        s = self.segments[i]
        return p0, s.c1, s.c2, p3


def _point_obj(v, where: str) -> tuple[float, float]:
    if not isinstance(v, dict) or set(v) != {"x", "y"}:
        _fail(f"{where}: control point must be an object {{x, y}}")
    return (_coord(v["x"], f"{where}.x"), _coord(v["y"], f"{where}.y"))


def parse_path_geometry(doc) -> SpatialPathDoc:
    """Validate + parse a spatialpath/v1 document (dict or JSON text).
    Rejects malformed geometry, nonfinite values, duplicate/invalid
    identities and unsupported versions — nothing is coerced."""
    if isinstance(doc, str):
        try:
            doc = json.loads(doc)
        except (TypeError, ValueError) as e:
            _fail(f"path geometry is not valid JSON: {e}")
    if not isinstance(doc, dict):
        _fail("path geometry must be an object")
    if doc.get("version") != SCHEMA_VERSION:
        _fail(f"unsupported path contract version {doc.get('version')!r}"
              f" — expected {SCHEMA_VERSION}")
    extra = set(doc) - {"version", "closed", "nodes", "segments"}
    if extra:
        _fail("path geometry: unknown field(s) " + ", ".join(sorted(extra)))
    closed = doc.get("closed")
    if isinstance(closed, bool) is False:
        _fail("path geometry: 'closed' must be a boolean")
    nodes_in = doc.get("nodes")
    if not isinstance(nodes_in, list):
        _fail("path geometry: 'nodes' must be an array")
    if not 2 <= len(nodes_in) <= MAX_NODES:
        _fail(f"path nodes must number 2..{MAX_NODES}")
    nodes: list[PathNode] = []
    seen: set[str] = set()
    for i, nd in enumerate(nodes_in):
        if not isinstance(nd, dict) or set(nd) != {"id", "x", "y"}:
            _fail(f"nodes[{i}]: must be an object {{id, x, y}}")
        nid = _check_id(nd["id"], f"nodes[{i}].id")
        if nid in seen:
            _fail(f"nodes[{i}]: duplicate node id '{nid}'")
        seen.add(nid)
        nodes.append(PathNode(nid, _coord(nd["x"], f"nodes[{i}].x"),
                              _coord(nd["y"], f"nodes[{i}].y")))
    segs_in = doc.get("segments")
    if not isinstance(segs_in, list):
        _fail("path geometry: 'segments' must be an array")
    want = len(nodes) if closed else len(nodes) - 1
    if len(segs_in) != want:
        _fail(f"{'closed' if closed else 'open'} path with {len(nodes)} "
              f"nodes requires exactly {want} segment(s), got "
              f"{len(segs_in)}")
    if not 1 <= len(segs_in) <= MAX_SEGMENTS:
        _fail(f"path segments must number 1..{MAX_SEGMENTS}")
    segs: list[PathSegment] = []
    seen = set()
    for i, sg in enumerate(segs_in):
        if not isinstance(sg, dict):
            _fail(f"segments[{i}]: must be an object")
        sid = _check_id(sg.get("id"), f"segments[{i}].id")
        if sid in seen:
            _fail(f"segments[{i}]: duplicate segment id '{sid}'")
        seen.add(sid)
        kind = sg.get("kind")
        if kind not in SEGMENT_KINDS:
            _fail(f"segments[{i}]: unknown kind {kind!r}")
        if kind == "cubic":
            if set(sg) != {"id", "kind", "c1", "c2"}:
                _fail(f"segments[{i}]: cubic requires exactly "
                      "{id, kind, c1, c2}")
            c1 = _point_obj(sg["c1"], f"segments[{i}].c1")
            c2 = _point_obj(sg["c2"], f"segments[{i}].c2")
        else:
            if set(sg) != {"id", "kind"}:
                _fail(f"segments[{i}]: linear requires exactly "
                      "{id, kind} — no control geometry")
            c1 = c2 = None
        segs.append(PathSegment(sid, kind, c1, c2))
    return SpatialPathDoc(bool(closed), tuple(nodes), tuple(segs))


def path_doc_to_json(doc: SpatialPathDoc) -> dict:
    """Canonical serialization of a parsed path (versioned document)."""
    segs = []
    for s in doc.segments:
        if s.kind == "cubic":
            segs.append({"id": s.id, "kind": "cubic",
                         "c1": {"x": s.c1[0], "y": s.c1[1]},
                         "c2": {"x": s.c2[0], "y": s.c2[1]}})
        else:
            segs.append({"id": s.id, "kind": "linear"})
    return {"version": SCHEMA_VERSION, "closed": doc.closed,
            "nodes": [{"id": n.id, "x": n.x, "y": n.y} for n in doc.nodes],
            "segments": segs}


def geometry_json_text(doc: SpatialPathDoc) -> str:
    """Canonical compact JSON text for the geometry_json column —
    identical content → identical bytes (stable hashes)."""
    return A.canonical_json(path_doc_to_json(doc))


# ── Segment geometry (deterministic) ────────────────────────────────


def seg_point(p0, c1, c2, p3, kind: str, t: float
              ) -> tuple[float, float]:
    """Point on one segment at local t ∈ [0,1]."""
    if kind == "linear":
        return (p0[0] + (p3[0] - p0[0]) * t,
                p0[1] + (p3[1] - p0[1]) * t)
    # Cubic Bézier — de Casteljau form.
    u = 1.0 - t
    b0 = u * u * u
    b1 = 3.0 * u * u * t
    b2 = 3.0 * u * t * t
    b3 = t * t * t
    return (b0 * p0[0] + b1 * c1[0] + b2 * c2[0] + b3 * p3[0],
            b0 * p0[1] + b1 * c1[1] + b2 * c2[1] + b3 * p3[1])


def seg_deriv(p0, c1, c2, p3, kind: str, t: float
              ) -> tuple[float, float]:
    """First derivative B'(t) (per unit local t)."""
    if kind == "linear":
        return (p3[0] - p0[0], p3[1] - p0[1])
    u = 1.0 - t
    return (3.0 * u * u * (c1[0] - p0[0])
            + 6.0 * u * t * (c2[0] - c1[0])
            + 3.0 * t * t * (p3[0] - c2[0]),
            3.0 * u * u * (c1[1] - p0[1])
            + 6.0 * u * t * (c2[1] - c1[1])
            + 3.0 * t * t * (p3[1] - c2[1]))


def _seg_arc_length_sub(p0, c1, c2, p3, kind: str,
                        t0: float, t1: float) -> float:
    """Arc length over [t0,t1] — linear is closed-form; cubic uses
    adaptive Simpson on |B'(t)| with declared depth/tolerance."""
    if t1 <= t0:
        return 0.0
    if kind == "linear":
        dx, dy = p3[0] - p0[0], p3[1] - p0[1]
        return math.hypot(dx, dy) * (t1 - t0)

    def sp(t: float) -> float:
        dx, dy = seg_deriv(p0, c1, c2, p3, kind, t)
        return math.hypot(dx, dy)

    def simp(a: float, b: float, fa: float, fb: float, fm: float
             ) -> float:
        return (b - a) * (fa + 4.0 * fm + fb) / 6.0

    fa, fb = sp(t0), sp(t1)
    m = (t0 + t1) / 2.0
    fm = sp(m)
    whole = simp(t0, t1, fa, fb, fm)
    # Iterative deepening (explicit stack — deterministic order).
    stack = [(t0, t1, fa, fb, m, fm, whole, 0)]
    total = 0.0
    while stack:
        a, b, fa_, fb_, m_, fm_, s_, depth = stack.pop()
        lm = (a + m_) / 2.0
        rm = (m_ + b) / 2.0
        flm, frm = sp(lm), sp(rm)
        s_l = simp(a, m_, fa_, fm_, flm)
        s_r = simp(m_, b, fm_, fb_, frm)
        err = abs(s_l + s_r - s_) / 15.0
        tol = max(ARC_ABS_TOL, ARC_REL_TOL * abs(s_l + s_r))
        if err <= tol or depth >= ARC_MAX_DEPTH - 1:
            if err > tol:
                _fail("arc-length quadrature did not converge within "
                      f"{ARC_MAX_DEPTH} subdivisions (residual {err:g})")
            # Richardson-extrapolated value.
            total += s_l + s_r + (s_l + s_r - s_) / 15.0
            continue
        stack.append((m_, b, fm_, fb_, rm, frm, s_r, depth + 1))
        stack.append((a, m_, fa_, fm_, lm, flm, s_l, depth + 1))
    return total


def seg_arc_length(path: SpatialPathDoc, i: int,
                   t0: float = 0.0, t1: float = 1.0) -> float:
    """Arc length of segment i over local [t0, t1]."""
    if not 0 <= i < path.nseg:
        _fail(f"segment index {i} out of range")
    p0, c1, c2, p3 = path.seg_points(i)
    return _seg_arc_length_sub(p0, c1, c2, p3, path.segments[i].kind,
                             t0, t1)


def cumulative_lengths(path: SpatialPathDoc) -> list[float]:
    """Cumulative arc lengths [0, L1, L1+L2, …, L_total] — the
    monotone function arc-length inversion searches."""
    out = [0.0]
    for i in range(path.nseg):
        out.append(out[-1] + seg_arc_length(path, i))
    return out


def path_length(path: SpatialPathDoc) -> float:
    return cumulative_lengths(path)[-1]


# ── Parameter → point/tangent ────────────────────────────────────────


def _locate_parametric(path: SpatialPathDoc, u: float
                       ) -> tuple[int, float]:
    """u ∈ [0,1] → (segment index, local t) under raw parameterized
    progress (uniform parameter split across segments)."""
    n = path.nseg
    if u <= 0.0:
        return 0, 0.0
    if u >= 1.0:
        return n - 1, 1.0
    g = u * n
    i = min(n - 1, math.floor(g))
    return i, g - i


def _locate_distance(path: SpatialPathDoc, u: float, cum: list[float]
                     ) -> tuple[int, float]:
    """u ∈ [0,1] → (segment index, local t) under distance-normalized
    progress — Newton–bisection inversion of the cumulative arc."""
    n = path.nseg
    total = cum[-1]
    if total <= 0.0 or u <= 0.0:
        return 0, 0.0
    if u >= 1.0:
        return n - 1, 1.0
    s = u * total
    # Segment containing cumulative length s (zero-length segments are
    # skipped — they contribute no arc).
    i = 0
    while i < n - 1 and cum[i + 1] < s:
        i += 1
    while i > 0 and cum[i] >= s:
        i -= 1
    seg_len = cum[i + 1] - cum[i]
    if seg_len <= 0.0:
        return i, 0.0
    local = s - cum[i]
    # Newton–bisection hybrid on monotone t → arc(t): Newton steps on
    # analytic speed converge quadratically on smooth arcs; every step
    # is bracket-clamped so convergence is bounded by bisection's
    # guarantee — explicit residual + iteration limit, never silent.
    lo, hi = 0.0, 1.0
    t = min(1.0, max(0.0, local / seg_len))
    for _ in range(INV_MAX_ITER):
        arc = seg_arc_length(path, i, 0.0, t)
        err = arc - local
        if abs(err) <= INV_ABS_TOL or hi - lo <= 1e-15:
            return i, t
        if err > 0.0:
            hi = t
        else:
            lo = t
        p0, c1, c2, p3 = path.seg_points(i)
        dx, dy = seg_deriv(p0, c1, c2, p3, path.segments[i].kind, t)
        sp = math.hypot(dx, dy)
        cand = t - err / sp if sp > TANGENT_EPS else (lo + hi) / 2.0
        t = cand if lo < cand < hi else (lo + hi) / 2.0
    return i, t


def locate(path: SpatialPathDoc, u: float, mode: str,
           cum: list[float] | None = None) -> tuple[int, float]:
    """u ∈ [0,1] → (segment index, local t) under the binding's mode."""
    if mode == "distance":
        return _locate_distance(path, u,
                                cum if cum is not None
                                else cumulative_lengths(path))
    if mode == "parametric":
        return _locate_parametric(path, u)
    _fail(f"unknown progress mode {mode!r}")


def point_at(path: SpatialPathDoc, u: float, mode: str,
             cum: list[float] | None = None) -> tuple[float, float]:
    i, t = locate(path, u, mode, cum)
    p0, c1, c2, p3 = path.seg_points(i)
    return seg_point(p0, c1, c2, p3, path.segments[i].kind, t)


def point_at_seg(path: SpatialPathDoc, i: int, t: float
                 ) -> tuple[float, float]:
    p0, c1, c2, p3 = path.seg_points(i)
    return seg_point(p0, c1, c2, p3, path.segments[i].kind, t)


def tangent_deg_at(path: SpatialPathDoc, i: int, t: float) -> float:
    """Tangent direction in degrees at segment i, local t.

    Deterministic fallback chain for stationary derivatives /
    degenerate segments: (a) derivative direction when |B'| >
    TANGENT_EPS; (b) the segment's chord direction; (c) the first
    non-degenerate segment chord of the whole path; (d) 0°."""
    p0, c1, c2, p3 = path.seg_points(i)
    dx, dy = seg_deriv(p0, c1, c2, p3, path.segments[i].kind, t)
    if math.hypot(dx, dy) > TANGENT_EPS:
        return math.degrees(math.atan2(dy, dx))
    cx, cy = p3[0] - p0[0], p3[1] - p0[1]
    if math.hypot(cx, cy) > TANGENT_EPS:
        return math.degrees(math.atan2(cy, cx))
    for j in range(path.nseg):
        q0, _, _, q3 = path.seg_points(j)
        cx, cy = q3[0] - q0[0], q3[1] - q0[1]
        if math.hypot(cx, cy) > TANGENT_EPS:
            return math.degrees(math.atan2(cy, cx))
    return 0.0


# ── Binding state (spatialbind/v1) ──────────────────────────────────

BINDING_DEFAULTS: dict = {
    "version": SCHEMA_VERSION,
    "path_id": None,
    "enabled": False,
    "mode": "parametric",
    "direction": "forward",
    "orientation": "none",
    "orientation_offset_deg": 0.0,
    "time_domain": "clip_local",
    "origin_tl_frames": 0,
    "static_progress": None,
    "keys": [],
}


def _progress_channel(keys: list[dict] | tuple,
                      static_value: float | None,
                      time_domain: str,
                      origin_tl_frames: int = 0) -> A.Channel:
    """The binding's progress channel as a canonical contract Channel.

    Progress lives on the [0,1] domain — the same bound semantics as
    the contract's ``opacity`` parameter, which carries the channel
    validation (frame ordering, interp modes, curve/tangent metadata
    and analytic bezier bound checks). ``path_progress`` is NOT a
    PARAMS member; the carrier is internal mechanics, never persisted
    or rendered as an opacity channel."""
    try:
        ks = tuple(A.Keyframe(id=k.get("id"), frame=k["frame"],
                              value=k["value"],
                              interp=k.get("interp", "linear"),
                              curve=k.get("curve"))
                   for k in keys)
        return A.Channel(param=PROGRESS_CARRIER_PARAM,
                         time_domain=time_domain,
                         enabled=True, keys=ks,
                         static_value=PROGRESS_MIN if static_value is None
                         else static_value)
    except A.AnimError as exc:
        _fail(str(exc))


def progress_channel_frames(binding: dict) -> list[int]:
    return [k["frame"] for k in binding.get("keys", [])]


def validate_binding_state(state: dict, *, require_path: bool = True
                           ) -> dict:
    """Structural + semantic validation of a spatialbind/v1 state dict.
    Returns the normalized state (canonical key order, floats)."""
    if not isinstance(state, dict):
        _fail("binding state must be an object")
    if state.get("version") != SCHEMA_VERSION:
        _fail(f"unsupported binding contract version "
              f"{state.get('version')!r}")
    extra = set(state) - set(BINDING_DEFAULTS)
    if extra:
        _fail("binding state: unknown field(s) "
              + ", ".join(sorted(extra)))
    out = dict(BINDING_DEFAULTS)
    pid = state.get("path_id")
    if pid is not None:
        pid = _check_id(pid, "path_id")
    elif require_path:
        _fail("binding requires path_id")
    out["path_id"] = pid
    enabled = state.get("enabled", False)
    if isinstance(enabled, bool) is False:
        _fail("enabled must be a boolean")
    out["enabled"] = enabled
    mode = state.get("mode", "parametric")
    if mode not in PROGRESS_MODES:
        _fail(f"unknown progress mode {mode!r}")
    out["mode"] = mode
    direction = state.get("direction", "forward")
    if direction not in DIRECTIONS:
        _fail(f"unknown direction {direction!r}")
    out["direction"] = direction
    orientation = state.get("orientation", "none")
    if orientation not in ORIENTATIONS:
        _fail(f"unknown orientation {orientation!r}")
    out["orientation"] = orientation
    out["orientation_offset_deg"] = _finite(
        state.get("orientation_offset_deg", 0.0),
        "orientation_offset_deg")
    dom = state.get("time_domain", "clip_local")
    if dom not in BINDING_DOMAINS:
        _fail(f"unknown time_domain {dom!r}")
    out["time_domain"] = dom
    org = state.get("origin_tl_frames", 0)
    if isinstance(org, bool) or not isinstance(org, int):
        _fail("origin_tl_frames must be an integer")
    out["origin_tl_frames"] = org
    sp = state.get("static_progress")
    if sp is not None:
        sp = _finite(sp, "static_progress")
        if not PROGRESS_MIN <= sp <= PROGRESS_MAX:
            _fail("static_progress outside [0,1]")
    out["static_progress"] = sp
    keys_in = state.get("keys", [])
    if not isinstance(keys_in, list):
        _fail("keys must be an array")
    if len(keys_in) > MAX_PROGRESS_KEYS:
        _fail(f"progress channel exceeds {MAX_PROGRESS_KEYS} keys")
    keys = []
    for i, k in enumerate(keys_in):
        if not isinstance(k, dict):
            _fail(f"keys[{i}] must be an object")
        extra_k = set(k) - {"id", "frame", "value", "interp", "curve"}
        if extra_k:
            _fail(f"keys[{i}]: unknown field(s) "
                  + ", ".join(sorted(extra_k)))
        keys.append({"id": k.get("id"), "frame": k.get("frame"),
                     "value": k.get("value"),
                     "interp": k.get("interp", "linear"),
                     "curve": k.get("curve")})
    # Full contract validation (ordering, bounds, interp, curve
    # metadata, analytic bezier overshoot) via the [0,1] carrier.
    _progress_channel(keys, out["static_progress"], out["time_domain"])
    out["keys"] = keys
    return out


def eval_progress(binding: dict, channel_frame) -> float:
    """Progress value ∈ [0,1] at a stored channel-domain frame —
    canonical evaluate() semantics on the binding's keys (hold, linear,
    ease_in_out, bezier incl. per-endpoint tangent metadata); empty
    channel → static_progress ?? 0.0. An ``int`` evaluates through
    ``A.evaluate``; a ``Fraction`` (the render boundary's exact
    rational source position for ``source_content`` bindings) through
    the canonical ``A.evaluate_at`` — never quantized."""
    ch = _progress_channel(binding.get("keys", []),
                           binding.get("static_progress"),
                           binding["time_domain"])
    return A.evaluate_at(ch, channel_frame)


def _u_ref(direction: str) -> float:
    return 1.0 if direction == "reverse" else 0.0


def eval_binding(path: SpatialPathDoc, binding: dict,
                 channel_frame) -> dict:
    """Evaluate the binding at a CHANNEL-domain frame (``int``; the
    render boundary also passes the exact rational ``Fraction`` a
    ``source_content`` clip-local position maps to).

    Returns the resolved effect:
      progress   – evaluated progress p ∈ [0,1] (pre-direction)
      u          – direction-adjusted parameter position ∈ [0,1]
      x, y       – absolute path point P(u)
      dx, dy     – additive displacement P(u) − P(u_ref)
      tangent_deg– absolute path tangent at (seg,t), or None when the
                   binding does not request tangent orientation
      rotation_delta_deg – additive rotation: tangent + 180° when
                   reversing + orientation_offset_deg; 0 when the
                   orientation is "none"
      seg, t     – located segment + local parameter (diagnostics)

    Caller checks ``enabled`` before applying — this function is pure
    evaluation; a disabled binding is refused upstream as inert."""
    p = eval_progress(binding, channel_frame)
    u = (1.0 - p) if binding["direction"] == "reverse" else p
    mode = binding["mode"]
    cum = cumulative_lengths(path) if mode == "distance" else None
    i, t = locate(path, u, mode, cum)
    x, y = point_at_seg(path, i, t)
    rx, ry = point_at(path, _u_ref(binding["direction"]), mode, cum)
    tangent: float | None = None
    rot_delta = 0.0
    if binding["orientation"] == "tangent":
        tangent = tangent_deg_at(path, i, t)
        rot_delta = tangent + (180.0 if binding["direction"] == "reverse"
                               else 0.0) + binding["orientation_offset_deg"]
    return {"progress": p, "u": u, "x": x, "y": y,
            "dx": x - rx, "dy": y - ry,
            "tangent_deg": tangent, "rotation_delta_deg": rot_delta,
            "seg": i, "t": t}


def binding_effect(path: SpatialPathDoc, binding: dict | None,
                   channel_frame: int) -> dict | None:
    """The additive transform delta, or None when the binding is
    absent/disabled (fully inert — neutral transform equivalence)."""
    if not binding or not binding.get("enabled"):
        return None
    ev = eval_binding(path, binding, channel_frame)
    return {"dx": ev["dx"], "dy": ev["dy"],
            "rotation_delta_deg": ev["rotation_delta_deg"],
            "u": ev["u"], "progress": ev["progress"],
            "tangent_deg": ev["tangent_deg"]}


def apply_spatial(params: dict, effect: dict | None) -> dict:
    """Fold the spatial delta into resolved transform params —
    pos_x/pos_y/rotation_deg inputs to the unchanged canonical affine
    assembly (anchor, reflection and neutral semantics preserved)."""
    if not effect:
        return dict(params)
    out = dict(params)
    out["pos_x"] = out.get("pos_x", 0.0) + effect["dx"]
    out["pos_y"] = out.get("pos_y", 0.0) + effect["dy"]
    out["rotation_deg"] = (out.get("rotation_deg", 0.0)
                           + effect["rotation_delta_deg"])
    return out
