"""AVEP-4-I1 — canonical tracking contract ``atomic-track/v1``.

Pure contract module (no DB, no IO): schema validation, observation
semantics, deterministic evaluation/serialization, source-frame
temporal identity and coordinate-domain rules. Rows in
``tracking_tracks``/``tracking_observations`` are the physical
representation; this module is the authority on what the data means.

Canonical identities:
  * track_id / target_id — stable uuid strings.
  * frame — integer SOURCE-frame index of the pinned source asset
    (never wall-clock or float seconds).
  * geometry — source-pixel coordinates: point ``[x, y]`` or rect
    ``[x, y, w, h]``; floats, finite. Source pixels are the tracking
    coordinate domain — timeline/canvas mapping happens outside the
    stored observations (see ``map_source_point`` / clip math).

Observation kinds (explicit, never conflated):
  observed    — produced by an automatic measurement
  corrected   — a manual correction anchor (authored by a user op)
  interpolated— derived between eligible observations at eval time
                (stored only when a job explicitly commits derived rows)
  predicted   — extrapolated beyond measured data (schema-supported;
                the v1 engine does not produce predicted rows)
  occluded    — target measured but the match indicates occlusion
                (below-confidence band; position present, visibility
                False)
  lost        — no acceptable match (position absent)
  unavailable — explicitly marked unavailable (manual) or never
                produced (eval fallback)

Manual ``corrected`` observations are authoritative over automatic
``observed`` rows at the same frame. Interpolated values never claim
to be measurements.
"""
from __future__ import annotations

import json
import math
from fractions import Fraction
from typing import Any, Iterable

CONTRACT = "atomic-track/v1"

TRACK_KINDS = ("point", "rect")
OBS_KINDS = ("observed", "corrected", "interpolated", "predicted",
             "occluded", "lost", "unavailable")
# Rows the automatic engine may write.
ENGINE_KINDS = ("observed", "occluded", "lost")
# Kinds a manual op may write.
MANUAL_KINDS = ("corrected", "unavailable", "lost")
# Kinds eligible as interpolation anchors (real measurements only —
# interpolated/predicted rows never seed further interpolation).
INTERP_ANCHOR_KINDS = ("observed", "corrected")
METHODS = ("ncc-template", "manual")
INTERP_MODES = ("linear", "hold")

# ── declared numerical/resource bounds (Package K §14 contract) ────
# Declared before execution and enforced at every boundary: contract
# validation, command payloads, job admission and adapter checks.
MAX_SOURCE_W = 8192
MAX_SOURCE_H = 8192
MAX_SOURCE_PIXELS = 8_294_400
MAX_SOURCE_FRAMES = 86_400          # 1 h @ 24 fps ceiling
MAX_TRACKS_PER_PROJECT = 64
MAX_OBS_PER_TRACK = 8192
MAX_JOB_FRAMES = 1440               # per-job frame bound (60 s @ 24)
MAX_TARGETS_PER_JOB = 16
MAX_TEMPLATE_PX = 64
MIN_TEMPLATE_PX = 4
MAX_SEARCH_RADIUS = 128
MAX_REACQUIRE = 64
MAX_DOC_BYTES = 4 * 1024 * 1024
MAX_JOB_PAYLOAD_BYTES = 2 * 1024 * 1024
MAX_CORRECTIONS_PER_TRACK = 2048
DOC_MAX_OPS = 64                    # track.ops batch bound
MAX_QUEUED_TRACK_JOBS = 4           # per-project in-flight runs
CANCEL_DEADLINE_S = 2.0

# Declared tolerances (Package K qualification anchors).
TOL_POINT_PX = 2.0      # position error bound for synthetic fixtures
TOL_RECT_PX = 2.0       # rect corner error bound
TOL_IOU = 0.5           # region-overlap bound where applicable

_DEFAULT_METHOD = {
    "name": "ncc-template",
    "template_px": 16,
    "search_radius_px": 24,
    "min_confidence": 0.55,
    "occlude_confidence": 0.25,
    "ambiguity_margin": 0.08,
    "reacquire_frames": 8,
    "interp": "linear",
    "bridge_lost": False,
}


class TrackError(Exception):
    """Contract violation — maps to a 422 at the governed boundary."""


def _fail(msg: str) -> None:
    raise TrackError(msg)


def _finite(v: Any, name: str) -> float:
    if not isinstance(v, (int, float)) or isinstance(v, bool) \
            or not math.isfinite(v):
        _fail(f"{name} must be a finite number")
    return float(v)


def _int(v: Any, name: str, lo: int, hi: int) -> int:
    if not isinstance(v, int) or isinstance(v, bool):
        _fail(f"{name} must be an integer")
    if not lo <= v <= hi:
        _fail(f"{name} must be within [{lo}, {hi}] (got {v})")
    return v


def _str(v: Any, name: str, maxlen: int = 200) -> str:
    if not isinstance(v, str) or not v:
        _fail(f"{name} must be a non-empty string")
    if len(v) > maxlen:
        _fail(f"{name} exceeds {maxlen} chars")
    return v


def default_method() -> dict:
    return dict(_DEFAULT_METHOD)


# ── geometry ────────────────────────────────────────────────────────

def validate_point(v: Any, src_w: int, src_h: int,
                   name: str = "point") -> list[float]:
    """Source-pixel ``[x, y]``. Positions may legitimately leave the
    frame while a target exits — bound at ±4× source dims so a corrupt
    value still fails loudly."""
    if not isinstance(v, (list, tuple)) or len(v) != 2:
        _fail(f"{name} must be [x, y]")
    x, y = _finite(v[0], f"{name}.x"), _finite(v[1], f"{name}.y")
    lim_x, lim_y = src_w * 4, src_h * 4
    if not -lim_x <= x <= lim_x or not -lim_y <= y <= lim_y:
        _fail(f"{name} [{x}, {y}] outside the source domain "
              f"±{lim_x}×±{lim_y}")
    return [x, y]


def validate_rect(v: Any, src_w: int, src_h: int,
                  name: str = "rect") -> list[float]:
    if not isinstance(v, (list, tuple)) or len(v) != 4:
        _fail(f"{name} must be [x, y, w, h]")
    x, y = _finite(v[0], f"{name}.x"), _finite(v[1], f"{name}.y")
    w, h = _finite(v[2], f"{name}.w"), _finite(v[3], f"{name}.h")
    if w <= 0 or h <= 0:
        _fail(f"{name} must have positive w/h")
    if w > MAX_SOURCE_W or h > MAX_SOURCE_H:
        _fail(f"{name} exceeds {MAX_SOURCE_W}×{MAX_SOURCE_H}")
    lim_x, lim_y = src_w * 4, src_h * 4
    if not -lim_x <= x <= lim_x or not -lim_y <= y <= lim_y:
        _fail(f"{name} origin outside the source domain")
    return [x, y, w, h]


def rect_iou(a: list[float], b: list[float]) -> float:
    """Axis-aligned intersection-over-union of ``[x, y, w, h]``
    rects — the region-overlap criterion for region tracking."""
    ax2, ay2 = a[0] + a[2], a[1] + a[3]
    bx2, by2 = b[0] + b[2], b[1] + b[3]
    ix, iy = max(0.0, min(ax2, bx2) - max(a[0], b[0])), \
        max(0.0, min(ay2, by2) - max(a[1], b[1]))
    inter = ix * iy
    if inter <= 0:
        return 0.0
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def geometry_of(kind: str, v: Any, src_w: int, src_h: int) -> dict:
    """Validate a geometry payload for a track kind →
    ``{"point": [x,y]}`` or ``{"rect": [x,y,w,h]}``."""
    if kind == "point":
        return {"point": validate_point(
            v.get("point") if isinstance(v, dict) else v, src_w, src_h)}
    if kind == "rect":
        return {"rect": validate_rect(
            v.get("rect") if isinstance(v, dict) else v, src_w, src_h)}
    _fail(f"geometry kind must be one of {TRACK_KINDS}")
    raise AssertionError


def geom_position(geom: dict) -> list[float]:
    """Center position of a geometry dict."""
    if "point" in geom:
        return list(geom["point"])
    r = geom["rect"]
    return [r[0] + r[2] / 2.0, r[1] + r[3] / 2.0]


def geom_translate(geom: dict, dx: float, dy: float) -> dict:
    if "point" in geom:
        return {"point": [geom["point"][0] + dx, geom["point"][1] + dy]}
    r = geom["rect"]
    return {"rect": [r[0] + dx, r[1] + dy, r[2], r[3]]}


# ── method/config ───────────────────────────────────────────────────

def validate_method(v: Any) -> dict:
    if v is None:
        return default_method()
    if not isinstance(v, dict):
        _fail("method must be an object")
    name = v.get("name", "ncc-template")
    if name not in METHODS:
        _fail(f"method.name must be one of {METHODS}")
    m = default_method()
    m["name"] = name
    for k in ("interp", "bridge_lost"):
        if v.get(k) is not None:
            m[k] = v[k]
    if name != "manual":
        for k, lo, hi in (
                ("template_px", MIN_TEMPLATE_PX, MAX_TEMPLATE_PX),
                ("search_radius_px", 1, MAX_SEARCH_RADIUS),
                ("reacquire_frames", 0, MAX_REACQUIRE)):
            if v.get(k) is not None:
                m[k] = _int(v[k], f"method.{k}", lo, hi)
        for k in ("min_confidence", "occlude_confidence",
                  "ambiguity_margin"):
            if v.get(k) is not None:
                f = _finite(v[k], f"method.{k}")
                if not 0.0 <= f <= 1.0:
                    _fail(f"method.{k} must be within [0, 1]")
                m[k] = f
        if m["occlude_confidence"] > m["min_confidence"]:
            _fail("method.occlude_confidence must be ≤ min_confidence")
    if m["interp"] not in INTERP_MODES:
        _fail("method.interp must be one of " + ", ".join(INTERP_MODES))
    if not isinstance(m["bridge_lost"], bool):
        _fail("method.bridge_lost must be a boolean")
    return m


# ── temporal authority ─────────────────────────────────────────────

def source_fps(spec: dict) -> Fraction:
    src = spec["source"]
    n, d = int(src["fps_num"]), int(src["fps_den"])
    if n <= 0 or d <= 0:
        _fail("source fps must be positive rational")
    return Fraction(n, d)


def frame_time(spec: dict, frame: int) -> Fraction:
    """Exact source timestamp of a frame index — rational math only."""
    return Fraction(frame) / source_fps(spec)


def time_to_frame(spec: dict, seconds: Any) -> int:
    """Map a source-time (seconds, rational-coerced) to the nearest
    source frame. Refuses non-finite input — never fabricates frame
    identity from a float timestamp without explicit quantization."""
    if isinstance(seconds, Fraction):
        t = seconds
    else:
        t = Fraction(str(_finite(seconds, "seconds"))
                     ).limit_denominator(1_000_000)
    f = t * source_fps(spec)
    # round-half-up to the nearest integer frame
    q = int(f) + (1 if f - int(f) >= Fraction(1, 2) else 0)
    if not 0 <= q <= int(spec["source"]["frames"]):
        _fail(f"time {seconds}s maps to frame {q} — outside "
              f"[0, {spec['source']['frames']}]")
    return q


def validate_source(v: Any) -> dict:
    if not isinstance(v, dict):
        _fail("source must be an object")
    w = _int(v.get("width"), "source.width", 1, MAX_SOURCE_W)
    h = _int(v.get("height"), "source.height", 1, MAX_SOURCE_H)
    if w * h > MAX_SOURCE_PIXELS:
        _fail(f"source {w}×{h} exceeds {MAX_SOURCE_PIXELS} px")
    fr = _int(v.get("frames"), "source.frames", 1, MAX_SOURCE_FRAMES)
    fps_num = _int(v.get("fps_num"), "source.fps_num", 1, 240)
    fps_den = _int(v.get("fps_den"), "source.fps_den", 1, 240)
    sha = v.get("sha256")
    if sha is not None and (not isinstance(sha, str)
                            or len(sha) != 64
                            or any(c not in "0123456789abcdef"
                                   for c in sha)):
        _fail("source.sha256 must be a 64-hex digest or null")
    return {"asset_id": v.get("asset_id"), "sha256": sha,
            "width": w, "height": h, "frames": fr,
            "fps_num": fps_num, "fps_den": fps_den}


# ── observations ────────────────────────────────────────────────────

def validate_observation(v: Any, spec: dict,
                         *, allow_null_geom: bool = True) -> dict:
    if not isinstance(v, dict):
        _fail("observation must be an object")
    kind = v.get("kind")
    if kind not in OBS_KINDS:
        _fail("observation.kind must be one of " + ", ".join(OBS_KINDS))
    frame = _int(v.get("frame"), "observation.frame",
                 0, int(spec["source"]["frames"]))
    conf = v.get("confidence")
    if conf is not None:
        conf = _finite(conf, "observation.confidence")
        if not 0.0 <= conf <= 1.0:
            _fail("observation.confidence must be within [0, 1]")
    visible = v.get("visible", kind not in
                    ("occluded", "lost", "unavailable"))
    if not isinstance(visible, bool):
        _fail("observation.visible must be a boolean")
    geom = {}
    if kind in ("lost", "unavailable"):
        if v.get("point") is not None or v.get("rect") is not None:
            # lost/unavailable rows may still carry a *hint* position
            # (last known) — validate but keep it a hint only.
            pass
        if v.get("point") is None and v.get("rect") is None:
            geom = {}
        else:
            geom = geometry_of(spec["kind"], v, spec["source"]["width"],
                               spec["source"]["height"])
    else:
        if v.get("point") is None and v.get("rect") is None:
            if not allow_null_geom:
                _fail(f"{kind} observation requires geometry")
            geom = {}
        else:
            geom = geometry_of(spec["kind"], v, spec["source"]["width"],
                               spec["source"]["height"])
    prov = v.get("provenance") or {}
    if not isinstance(prov, dict):
        _fail("observation.provenance must be an object")
    src = prov.get("src")
    if src is not None and src not in ("auto", "manual", "derived",
                                       "imported"):
        _fail("observation.provenance.src must be auto|manual|derived|"
              "imported")
    if kind == "corrected" and prov.get("src") != "manual":
        _fail("corrected observations must carry manual provenance")
    if kind in ("observed", "occluded") \
            and prov.get("src") not in (None, "auto"):
        _fail(f"{kind} observations must carry automatic provenance")
    cid = v.get("correction_id")
    if cid is not None:
        _str(cid, "correction_id")
        if kind != "corrected":
            _fail("correction_id is only meaningful on corrected rows")
    out = {"frame": frame, "kind": kind, "visible": visible,
           "confidence": conf, "provenance": prov,
           "correction_id": cid}
    out.update(geom)
    return out


def obs_sort_key(o: dict) -> tuple:
    return (int(o["frame"]), OBS_KINDS.index(o["kind"]))


def canonicalize_observations(obs: Iterable[dict]) -> list[dict]:
    """Sort by frame; at one frame the authoritative kind wins
    (corrected > observed > interpolated > predicted > occluded >
    lost > unavailable is NOT a rank — manual corrected rows always
    outrank auto rows at the same frame; all rows are kept, eval
    chooses)."""
    return sorted(obs, key=obs_sort_key)


# ── track document ─────────────────────────────────────────────────

def empty_track_doc(track_id: str, kind: str, source: dict, *,
                    method: dict | None = None,
                    clip_id: str | None = None,
                    timeline_id: str | None = None,
                    name: str = "") -> dict:
    return {
        "schema": CONTRACT, "track_id": track_id, "kind": kind,
        "name": name, "enabled": False,
        "method": method or default_method(),
        "source": source,
        "clip_id": clip_id, "timeline_id": timeline_id,
        "anchor": None, "observations": [], "revision": 0,
        "extension": {},
    }


def validate_track_doc(v: Any) -> dict:
    if not isinstance(v, dict):
        _fail("track document must be an object")
    if v.get("schema") != CONTRACT:
        _fail(f"schema must be {CONTRACT!r}")
    kind = v.get("kind")
    if kind not in TRACK_KINDS:
        _fail("kind must be one of " + ", ".join(TRACK_KINDS))
    src = validate_source(v.get("source"))
    spec = {"kind": kind, "source": src}
    m = validate_method(v.get("method"))
    obs = [validate_observation(o, spec)
           for o in (v.get("observations") or [])]
    if len(obs) > MAX_OBS_PER_TRACK:
        _fail(f"observations exceed {MAX_OBS_PER_TRACK} per track")
    if sum(1 for o in obs if o["kind"] == "corrected") \
            > MAX_CORRECTIONS_PER_TRACK:
        _fail(f"corrections exceed {MAX_CORRECTIONS_PER_TRACK}")
    anchor = v.get("anchor")
    if anchor is not None:
        if not isinstance(anchor, dict):
            _fail("anchor must be an object or null")
        af = _int(anchor.get("frame"), "anchor.frame", 0, src["frames"])
        geom = geometry_of(kind, anchor, src["width"], src["height"])
        anchor = {"frame": af, **geom}
    enabled = v.get("enabled", False)
    if not isinstance(enabled, bool):
        _fail("enabled must be a boolean")
    out = {
        "schema": CONTRACT,
        "track_id": _str(v.get("track_id"), "track_id"),
        "kind": kind,
        "name": v.get("name") or "",
        "enabled": enabled,
        "method": m,
        "source": src,
        "clip_id": v.get("clip_id"),
        "timeline_id": v.get("timeline_id"),
        "anchor": anchor,
        "observations": canonicalize_observations(obs),
        "revision": _int(v.get("revision", 0), "revision", 0, 1 << 40),
        "extension": v.get("extension") or {},
    }
    return out


def canonical_json(doc: dict) -> str:
    """Deterministic serialization — sorted keys, tight separators,
    float round-trip through repr for cross-language parity."""
    return json.dumps(doc, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False)


def doc_bytes(doc: dict) -> int:
    return len(canonical_json(doc).encode("utf-8"))


# ── evaluation (read-only) ─────────────────────────────────────────

def authoritative_at(doc: dict, frame: int) -> dict | None:
    """The stored row at a frame, if any — corrected rows outrank
    automatic rows (both may coexist; the corrected one answers)."""
    rows = [o for o in doc["observations"] if o["frame"] == frame]
    if not rows:
        return None
    for want in ("corrected", "observed", "interpolated", "predicted",
                 "occluded", "lost", "unavailable"):
        for o in rows:
            if o["kind"] == want:
                return o
    return rows[0]


def _interp_between(kind: str, a: dict, b: dict, frame: int,
                    mode: str) -> dict | None:
    """Deterministic interpolation between two eligible anchors —
    derived, never presented as a measurement."""
    fa, fb = a["frame"], b["frame"]
    if fb <= fa or not (fa < frame < fb):
        return None
    ga, gb = a if a.get("point") or a.get("rect") else None, \
        b if b.get("point") or b.get("rect") else None
    if ga is None or gb is None:
        return None
    if mode == "hold":
        out = {"frame": frame, "kind": "interpolated",
               "visible": bool(a.get("visible", True)),
               "confidence": None,
               "provenance": {"src": "derived",
                              "between": [fa, fb], "mode": "hold"},
               "correction_id": None}
        for k in ("point", "rect"):
            if k in a:
                out[k] = list(a[k])
        return out
    t = Fraction(frame - fa, fb - fa)
    out = {"frame": frame, "kind": "interpolated",
           "visible": True, "confidence": None,
           "provenance": {"src": "derived",
                          "between": [fa, fb], "mode": "linear"},
           "correction_id": None}
    if kind == "point":
        pa, pb = a["point"], b["point"]
        out["point"] = [float(pa[i] + (pb[i] - pa[i]) * t)
                        for i in range(2)]
    else:
        ra, rb = a["rect"], b["rect"]
        out["rect"] = [float(ra[i] + (rb[i] - ra[i]) * t)
                       for i in range(4)]
    return out


def eval_observation(doc: dict, frame: int) -> dict:
    """The canonical read-only view of a track at one source frame:
    the stored authoritative row when present, else a derived
    interpolated row when the method policy permits, else an
    explicit unavailable answer. Never returns a measured position
    that was not measured or derived by declared policy."""
    src = doc["source"]
    if frame < 0 or frame > src["frames"]:
        return {"frame": frame, "kind": "unavailable",
                "visible": False, "confidence": None,
                "provenance": {"src": "derived",
                               "reason": "frame outside source"},
                "correction_id": None}
    row = authoritative_at(doc, frame)
    if row is not None:
        return row
    m = doc["method"]
    anchors = [o for o in doc["observations"]
               if o["kind"] in INTERP_ANCHOR_KINDS
               and (o.get("point") or o.get("rect"))]
    if not m.get("bridge_lost", False):
        # Nearest anchors must be the nearest NON-lost neighbours: a
        # lost/occluded interval between two anchors blocks bridging.
        def _gap_blocked(f0: int, f1: int) -> bool:
            return any(o["kind"] in ("lost", "occluded", "unavailable")
                       and f0 < o["frame"] < f1
                       for o in doc["observations"])
    else:
        def _gap_blocked(f0: int, f1: int) -> bool:
            return False
    before = [o for o in anchors if o["frame"] < frame]
    after = [o for o in anchors if o["frame"] > frame]
    if before and after:
        a, b = before[-1], after[0]
        if not _gap_blocked(a["frame"], b["frame"]):
            out = _interp_between(doc["kind"], a, b, frame,
                                  m.get("interp", "linear"))
            if out is not None:
                return out
    return {"frame": frame, "kind": "unavailable",
            "visible": False, "confidence": None,
            "provenance": {"src": "derived",
                           "reason": "no eligible observations"},
            "correction_id": None}


def eval_range(doc: dict, start: int, end: int) -> list[dict]:
    """Read-only evaluation over [start, end) — deterministic order."""
    return [eval_observation(doc, f)
            for f in range(start, min(end, int(doc["source"]["frames"]) + 1))]


# ── source → clip/timeline mapping (Package H) ─────────────────────
#
# Observations are stored in SOURCE-frame/source-pixel authority.
# Timeline mapping is a pure Fraction computation over clip geometry —
# never bakes canvas transforms into stored data.

def clip_source_frame(clip: dict, tl_frame: int,
                      tl_fps: Fraction) -> int | None:
    """Absolute source frame for a timeline frame inside a clip —
    exact Fraction arithmetic (clip: in_frame/start_frames/src_fps).
    Returns None outside the clip — never approximates."""
    s = int(clip["start_frames"])
    dur_tl = Fraction(int(clip["out_frame"]) - int(clip["in_frame"]),
                      1) * Fraction(int(clip["src_fps_den"]),
                                    int(clip["src_fps_num"])) * tl_fps
    rel = Fraction(tl_frame - s, 1)
    if rel < 0 or rel >= dur_tl:
        return None
    src_f = int(clip["in_frame"]) + rel / tl_fps * \
        Fraction(int(clip["src_fps_num"]), int(clip["src_fps_den"]))
    q = int(src_f)
    if q < int(clip["in_frame"]):
        q = int(clip["in_frame"])
    if q >= int(clip["out_frame"]):
        return None
    return q


def tl_frame_of_source(clip: dict, source_frame: int,
                       tl_fps: Fraction) -> int | None:
    """Timeline frame for an absolute source frame inside a clip."""
    rel_src = Fraction(source_frame - int(clip["in_frame"]), 1) * \
        Fraction(int(clip["src_fps_den"]), int(clip["src_fps_num"]))
    if rel_src < 0:
        return None
    tl = int(clip["start_frames"]) + rel_src * tl_fps
    q = int(tl)
    dur_tl = Fraction(int(clip["out_frame"]) - int(clip["in_frame"]),
                      1) * Fraction(int(clip["src_fps_den"]),
                                    int(clip["src_fps_num"])) * tl_fps
    if Fraction(q) - int(clip["start_frames"]) >= dur_tl:
        return None
    return q


def map_source_to_canvas(geom: dict, src_w: int, src_h: int,
                         fit: dict) -> dict | None:
    """Map source-pixel geometry into canvas coordinates under an
    explicit fit transform {canvas_w, canvas_h, scale, off_x, off_y}
    (letterboxed fit — the same semantic the compositor uses; the
    caller computes it). Returns None when the geometry is entirely
    outside the canvas — never fabricates a clipped position."""
    cw, ch = fit["canvas_w"], fit["canvas_h"]
    scale, ox, oy = float(fit["scale"]), float(fit["off_x"]), \
        float(fit["off_y"])
    def _p(x: float, y: float) -> list[float]:
        return [x * scale + ox, y * scale + oy]
    if "point" in geom:
        x, y = geom["point"]
        return {"point": _p(x, y)}
    r = geom["rect"]
    x2, y2 = r[0] + r[2], r[1] + r[3]
    ix0, iy0 = max(r[0], 0.0), max(r[1], 0.0)
    ix1, iy1 = min(x2, float(src_w)), min(y2, float(src_h))
    if ix1 <= ix0 or iy1 <= iy0:
        return None
    p0, p1 = _p(r[0], r[1]), _p(x2, y2)
    return {"rect": [p0[0], p0[1], p1[0] - p0[0], p1[1] - p0[1]]}
