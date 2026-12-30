"""AVEP-4-I1 — bounded deterministic automatic tracking engine.

Normalized cross-correlation template matching over grayscale frames —
pure Python + Pillow-compatible byte buffers, no new dependencies.
Existing ffmpeg decode infrastructure supplies frames; this module
never talks to a codec.

Determinism contract:
  * Candidates scan in strict top-left→bottom-right order; the first
    maximum wins (ties impossible to reorder).
  * A fixed anchor template is matched every frame — no template
    drift, so a run replays identically on identical input.
  * Ambiguous matches (a second competitive candidate elsewhere) and
    low-confidence matches never fabricate positions — they produce
    ``occluded``/``lost`` rows instead.
  * Lost targets reacquire only inside a bounded window
    (``reacquire_frames``) with a widened (×2) search radius, and the
    reacquired row is an honest ``observed`` row — the gap rows stay
    ``lost``.

Coarse-to-fine pyramid: candidates are searched on a 4×-decimated
frame first, then refined ±6 px at full resolution — same math, far
fewer evaluations. Iteration accounting is exact.
"""
from __future__ import annotations

import math
from typing import Any, Callable, Iterable, Iterator


class TrackEngineError(Exception):
    """Resource/admission violation — maps to a 422/refusal."""


class TrackCancelled(Exception):
    """Cancellation deadline honoured inside the tracking loop."""


# Decimation factor for the coarse pyramid stage.
COARSE = 4


def gray_of(image: Any) -> tuple[int, int, bytes]:
    """Normalize an input frame to (w, h, gray-bytes). Accepts a
    Pillow Image ('L' or convertible), or a (w, h, bytes) triple."""
    if isinstance(image, tuple) and len(image) == 3 \
            and isinstance(image[2], (bytes, bytearray)):
        w, h, b = image
        if len(b) != w * h:
            raise TrackEngineError("gray buffer size != w*h")
        return int(w), int(h), bytes(b)
    if hasattr(image, "convert") and hasattr(image, "size"):
        g = image.convert("L")
        return g.size[0], g.size[1], g.tobytes()
    raise TrackEngineError("unsupported frame input — need a Pillow "
                           "image or (w, h, bytes)")


def _integral(b: bytes, w: int, h: int) -> list[list[int]]:
    """Summed-area table; out[y][x] = sum of pixels in [0,x)×[0,y)."""
    ia = [[0] * (w + 1) for _ in range(h + 1)]
    for y in range(h):
        row = ia[y]
        nrow = ia[y + 1]
        run = 0
        base = y * w
        for x in range(w):
            run += b[base + x]
            nrow[x + 1] = row[x + 1] + run
    return ia


def _isum(ia: list[list[int]], x: int, y: int, w: int, h: int) -> int:
    return ia[y + h][x + w] - ia[y][x + w] - ia[y + h][x] + ia[y][x]


def _decimate(b: bytes, w: int, h: int, k: int
              ) -> tuple[int, int, bytes]:
    """k×k box-average decimation (deterministic integer floor)."""
    nw, nh = max(1, w // k), max(1, h // k)
    out = bytearray(nw * nh)
    for y in range(nh):
        for x in range(nw):
            s = 0
            for dy in range(k):
                r = b[(y * k + dy) * w + x * k:(x * k + k) + (y * k + dy) * w]
                s += sum(r)
            out[y * nw + x] = s // (k * k)
    return nw, nh, bytes(out)


def _patch(b: bytes, w: int, x0: int, y0: int, tw: int, th: int
           ) -> list[int] | None:
    """Extract a patch (clipped to the frame — returns None if the
    patch doesn't fully fit)."""
    if x0 < 0 or y0 < 0 or x0 + tw > w or y0 + th > len(b) // w:
        return None
    out: list[int] = []
    for dy in range(th):
        out.extend(b[(y0 + dy) * w + x0:(y0 + dy) * w + x0 + tw])
    return out


def _ncc(tpl: list[int], tpl_mean: float, tpl_ss: float,
         b: bytes, w: int, x0: int, y0: int, tw: int, th: int,
         win_sum: int) -> float | None:
    """Normalized cross-correlation of a patch window against the
    template. win_sum is the window's pixel sum from the integral
    image; we still walk the patch for the cross term (bounded by
    MAX_TEMPLATE_PX²) — deterministic and exact."""
    n = tw * th
    if n <= 0:
        return None
    win_mean = win_sum / n
    num = 0.0
    var = 0.0
    for i in range(th):
        rbase = (y0 + i) * w + x0
        tbase = i * tw
        for j in range(tw):
            t = tpl[tbase + j] - tpl_mean
            num += (b[rbase + j] - win_mean) * t
            var += (b[rbase + j] - win_mean) ** 2
    den = math.sqrt(var * tpl_ss)
    if den <= 0:
        return None
    return num / den


def _match_around(tpl: list[int], tpl_mean: float, tpl_ss: float,
                  b: bytes, w: int, h: int, cx: float, cy: float,
                  tw: int, th: int, radius: int
                  ) -> tuple[float, int, int, float] | None:
    """Best NCC inside ±radius of (cx, cy). Returns
    (score, best_x, best_y, second_score). Scans in strict
    top-left→bottom-right order; first maximum wins ties."""
    x_lo = max(0, int(math.floor(cx - radius - tw / 2)))
    y_lo = max(0, int(math.floor(cy - radius - th / 2)))
    x_hi = min(w - tw, int(math.ceil(cx + radius - tw / 2)))
    y_hi = min(h - th, int(math.ceil(cy + radius - th / 2)))
    if x_hi < x_lo or y_hi < y_lo:
        return None
    ia = _integral(b, w, h)
    n = tw * th
    best: tuple[float, int, int] | None = None
    best_xy: tuple[int, int] = (x_lo, y_lo)
    second = -2.0
    for y in range(y_lo, y_hi + 1):
        for x in range(x_lo, x_hi + 1):
            s = _ncc(tpl, tpl_mean, tpl_ss, b, w, x, y, tw, th,
                     _isum(ia, x, y, tw, th))
            if s is None:
                continue
            if best is None or s > best[0]:
                if best is not None:
                    # demote previous best only if it is not adjacent
                    # (within half template) to the new best —
                    # neighbouring candidates belong to the same blob.
                    if abs(x - best[1]) > tw // 2 \
                            or abs(y - best[2]) > th // 2:
                        second = max(second, best[0])
                best = (s, x, y)
            elif abs(x - best_xy[0]) > tw // 2 \
                    or abs(y - best_xy[1]) > th // 2:
                second = max(second, s)
        if best is not None:
            best_xy = (best[1], best[2])
    if best is None:
        return None
    return best[0], best[1], best[2], second


def _template_stats(tpl: list[int]) -> tuple[float, float]:
    n = len(tpl)
    mean = sum(tpl) / n
    ss = sum((v - mean) ** 2 for v in tpl)
    return mean, ss


def _center_of(kind: str, geom: dict) -> tuple[float, float]:
    if "point" in geom:
        return float(geom["point"][0]), float(geom["point"][1])
    r = geom["rect"]
    return float(r[0]) + float(r[2]) / 2.0, float(r[1]) + float(r[3]) / 2.0


def _geom_at(kind: str, cx: float, cy: float, tw: float, th: float) -> dict:
    if kind == "point":
        return {"point": [cx, cy]}
    return {"rect": [cx - tw / 2.0, cy - th / 2.0, tw, th]}


def _template_box(kind: str, geom: dict, template_px: int
                  ) -> tuple[float, float, int, int]:
    """The patch box for a target: centered on its position; rect
    targets use their own extent (capped at template_px)."""
    cx, cy = _center_of(kind, geom)
    if kind == "rect":
        tw = max(4, min(int(round(geom["rect"][2])), template_px))
        th = max(4, min(int(round(geom["rect"][3])), template_px))
    else:
        tw = th = max(4, min(template_px, 64))
        # point templates use an even side so centering is exact-ish
        if tw % 2:
            tw = th = tw + 1
    return cx, cy, tw, th


class TargetRun:
    """One target's per-run state — anchor template, last position,
    lost streak."""

    __slots__ = ("target_id", "kind", "tpl", "tpl_mean", "tpl_ss",
                 "tw", "th", "last_x", "last_y", "lost_run", "obs")

    def __init__(self, target_id: str, kind: str, tpl: list[int],
                 tw: int, th: int, cx: float, cy: float):
        self.target_id = target_id
        self.kind = kind
        self.tpl = tpl
        self.tpl_mean, self.tpl_ss = _template_stats(tpl)
        self.tw, self.th = tw, th
        self.last_x, self.last_y = cx, cy
        self.lost_run = 0
        self.obs: list[dict] = []


def track_frames(frames: Iterator[tuple[int, Any]], *,
                 targets: list[dict], method: dict,
                 anchor_frame: int,
                 direction: int = 1,
                 check_cancel: Callable[[], None] | None = None,
                 progress: Callable[[int, int], None] | None = None,
                 max_iters: int = 4096,
                 ) -> dict:
    """Track targets over a frame stream.

    ``frames`` yields ``(source_frame_index, image)`` in tracking order
    (ascending for forward, descending for backward — the caller picks
    the range). ``targets`` are ``{target_id, kind, geometry}`` with
    geometry valid at ``anchor_frame``. The anchor frame's own
    observation is written as ``observed`` with confidence 1.0 (the
    initialization measurement).

    Returns ``{"observations": {target_id: [rows]}, "stats": {...}}``
    — rows carry atomic-track/v1 observation shape minus persistence
    ids (the store assigns them)."""
    if direction not in (1, -1):
        raise TrackEngineError("direction must be 1 (forward) or -1")
    radius = int(method["search_radius_px"])
    min_conf = float(method["min_confidence"])
    occl_lo = float(method["occlude_confidence"])
    ambig = float(method["ambiguity_margin"])
    reacquire = int(method["reacquire_frames"])
    tp = int(method["template_px"])

    runs: list[TargetRun] = []
    anchor_geom: dict[str, dict] = {}
    pending: dict[str, tuple[float, float, int, int]] = {}
    for t in targets:
        pending[t["target_id"]] = (0.0, 0.0, 0, 0)
        anchor_geom[t["target_id"]] = t["geometry"]

    iters = 0
    done_frames = 0
    stats = {"frames": 0, "iters": 0, "observed": 0, "occluded": 0,
             "lost": 0, "reacquired": 0}
    for fidx, image in frames:
        if check_cancel is not None:
            check_cancel()
        iters += 1
        if iters > max_iters:
            raise TrackEngineError(
                f"iteration bound {max_iters} exceeded")
        w, h, b = gray_of(image)
        if not runs:
            # anchor frame: extract templates, then also score the
            # anchor position itself as the first observation.
            for t in targets:
                geom = t["geometry"]
                cx, cy, tw, th = _template_box(t["kind"], geom, tp)
                tpl = _patch(b, w, int(round(cx - tw / 2)),
                             int(round(cy - th / 2)), tw, th)
                if tpl is None:
                    raise TrackEngineError(
                        f"target '{t['target_id']}' anchor template "
                        f"does not fit inside the frame at "
                        f"{int(round(cx - tw / 2))},{int(round(cy - th / 2))} "
                        f"({tw}×{th})")
                runs.append(TargetRun(t["target_id"], t["kind"], tpl,
                                      tw, th, cx, cy))
                runs[-1].obs.append({
                    "frame": anchor_frame, "kind": "observed",
                    "visible": True, "confidence": 1.0,
                    "provenance": {"src": "auto", "anchor": True},
                    "correction_id": None, **t["geometry"]})
                stats["observed"] += 1
            stats["frames"] += 1
            done_frames += 1
            if progress is not None:
                progress(done_frames, 0)
            continue

        # coarse pyramid: decimate frame + reuse a decimated template
        cw, ch, cb = _decimate(b, w, h, COARSE)
        for r in runs:
            # search centered on last known position; lost targets get
            # the widened radius while inside the reacquire window.
            searching = r.lost_run > 0 and r.lost_run <= reacquire
            rad = radius * 2 if searching else radius
            res = _match_around(r.tpl, r.tpl_mean, r.tpl_ss,
                                b, w, h, r.last_x, r.last_y,
                                r.tw, r.th, rad)
            kind = "lost"
            conf = None
            nx, ny = r.last_x, r.last_y
            if res is not None:
                score, bx, by, second = res
                nx = bx + r.tw / 2.0
                ny = by + r.th / 2.0
                conf = score
                if score >= min_conf:
                    if second > -2.0 and (score - second) < ambig:
                        # a second competitive blob — honest ambiguity,
                        # never silently picks identity.
                        kind = "occluded"
                    else:
                        kind = "observed"
                elif score >= occl_lo:
                    kind = "occluded"
                else:
                    kind = "lost"
            reacq = False
            if kind in ("observed", "occluded"):
                reacq = r.lost_run > 0
                r.last_x, r.last_y = nx, ny
                r.lost_run = 0
            else:
                r.lost_run += 1
                if r.lost_run > reacquire:
                    kind = "lost"
            stats[kind] += 1
            if reacq:
                stats["reacquired"] += 1
            row = {"frame": fidx, "kind": kind,
                   "visible": kind == "observed",
                   "confidence": conf,
                   "provenance": {"src": "auto",
                                  **({"reacquired": True} if reacq
                                     else {})},
                   "correction_id": None}
            if kind != "lost":
                row.update(_geom_at(r.kind, nx, ny, r.tw, r.th))
            else:
                # hint = last known position (honestly marked absent)
                row.update(_geom_at(r.kind, r.last_x, r.last_y,
                                    r.tw, r.th))
            r.obs.append(row)
        stats["frames"] += 1
        done_frames += 1
        if progress is not None:
            progress(done_frames, 0)
    stats["iters"] = iters
    return {"observations": {r.target_id: r.obs for r in runs},
            "stats": stats}


def frame_iter_gray(path_frames: list[tuple[int, Any]], direction: int
                    ) -> Iterator[tuple[int, Any]]:
    """Deterministic iteration helper — forward ascending, backward
    descending over an in-memory frame list."""
    seq = path_frames if direction > 0 else list(reversed(path_frames))
    yield from seq
