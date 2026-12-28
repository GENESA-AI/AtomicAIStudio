"""AVEP-3-I4 — generate backend/tests/data/follow_conformance_vectors.json.

Expected values are produced by INDEPENDENT reference methods — the
camerafollow/v1 contract restated as hand-rolled closed-form /
sequential math in THIS file — never by importing app.domain.camera_follow.
The backend test (test_avep3_i4_camera_follow.py) and the TypeScript
mirror test (followEval.test.ts) both assert against these expectations.

Reference methods (written directly from the contract):
  d_raw       D(i) = T(i) − a + R(θ)(a − Δa/z) with
              Δa = ((u−½)W, (v−½)H) — solved by hand per frame
  ema         cur += α·(d − cur), α = 1−exp(−1/(τ·fps)), seeded at the
              window's first resolved frame (per-contract recursion)
  dead_zone   zone rect centered on the held position; inside → hold;
              exit → slide by exactly the overshoot
  weighted    composite target = Σ wᵢ·pᵢ / Σ wᵢ
  bounds-fit  z = clamp(min(W/(bw+2m), H/(bh+2m)), z_lo, z_hi) then the
              same EMA with zoom_tau
  lead/lag    the target sample shifts by +lead / −lag frames
  path_proj   nearest point on a straight segment — closed form
  compose     cx = mask_x·(D.x − W/2) + A.cx (+override) etc.
Run:  python tests/fixtures/gen_follow_vectors.py
"""
import json
import math
from pathlib import Path

OUT = (Path(__file__).parent.parent / "data"
       / "follow_conformance_vectors.json")

W, H = 1920.0, 1080.0
FPS = 30.0
HISTORY_MAX = 4096
EVAL_LIMIT = 8192

DEFAULTS = {"cx": 0.0, "cy": 0.0, "zoom": 1.0, "rotation_deg": 0.0,
            "anchor_x": 0.0, "anchor_y": 0.0}


def _merge_spec(frag):
    spec = {"version": 1, "mode": "locked", "targets": [],
            "anchor": {"u": 0.5, "v": 0.5},
            "offset": {"x": 0.0, "y": 0.0}, "axes": "both",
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
            "fallback": "hold"}
    for k, v in frag.items():
        if isinstance(v, dict) and isinstance(spec.get(k), dict):
            spec[k].update(v)
        else:
            spec[k] = v
    return spec


def _traj(tr, f):
    """Scripted target trajectory → resolved-target record. Defined
    for every integer f (linear/const extrapolation) so bounded window
    reconstruction before frame 0 stays deterministic."""
    k = tr["kind"]
    if k == "linear":
        x = tr["x0"] + tr["vx"] * f
        y = tr["y0"] + tr["vy"] * f
    elif k == "step":   # jump at tr["at"] — discontinuity fixture
        on = f >= tr["at"]
        x = tr["x1"] if on else tr["x0"]
        y = tr["y1"] if on else tr["y0"]
    elif k == "gap":    # unavailable on [a0, a1) — lifecycle fixture
        if tr["a0"] <= f < tr["a1"]:
            return {"x": None, "y": None, "bounds": None,
                    "available": False, "reason": "out_of_range"}
        x = tr["x0"] + tr.get("vx", 0.0) * f
        y = tr["y0"] + tr.get("vy", 0.0) * f
    else:  # const
        x, y = tr["x"], tr["y"]
    b = tr.get("hw"), tr.get("hh")
    bounds = ((x - b[0], y - b[1], x + b[0], y + b[1])
              if b[0] is not None else None)
    return {"x": x, "y": y, "bounds": bounds,
            "available": True, "reason": None}


def _ema_win(tau, fps):
    if tau <= 0.0 or fps <= 0.0:
        return 0, 1.0
    alpha = 1.0 - math.exp(-1.0 / (tau * fps))
    if alpha >= 1.0:
        return 0, alpha
    need = math.ceil(math.log(1e-9) / math.log(1.0 - alpha))
    return min(need, HISTORY_MAX), alpha


def _nearest_on_segment(p, a, b):
    """Closed-form nearest point of p on segment ab + param u."""
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    u = 0.0 if L2 == 0 else max(0.0, min(1.0,
        ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2))
    return (ax + u * dx, ay + u * dy, u)


def ref_eval(spec, targets, authored, frame, fps=FPS):
    """Independent reference — one pass over the contract pipeline.
    targets: ordered [{clip_id, weight, traj}]. authored: 6 params."""
    spec = _merge_spec(spec)
    mode = spec["mode"]
    anchor, axes = spec["anchor"], spec["axes"]
    tau = spec["smoothing"]["tau_seconds"]
    lead, lag = (spec["temporal"]["lead_frames"],
                 spec["temporal"]["lag_frames"])
    dz, fr = spec["dead_zone"], spec["framing"]
    off, ov = spec["offset"], spec["override"]
    fallback = spec["fallback"]

    shift = lead if mode == "lead" else (-lag if mode == "lag" else 0)
    win_ema, alpha = _ema_win(tau, fps)
    ztau = fr["zoom_tau_seconds"] if fr["adaptive_zoom"] else 0.0
    win_z, zalpha = _ema_win(ztau, fps)
    dz_on = dz["w"] > 0.0 or dz["h"] > 0.0
    window = max(win_ema, win_z,
                 HISTORY_MAX if (dz_on or (fallback == "hold"
                                           and targets)) else 0)
    per_frame = max(1, len(targets) + 1)
    max_window = EVAL_LIMIT // per_frame
    truncated = window > max_window
    window = min(window, max_window)
    t0 = frame - window
    da = ((anchor["u"] - 0.5) * W, (anchor["v"] - 0.5) * H)

    dseq, zseq = [], []
    last = {}
    for i in range(t0, frame + 1):
        ts = i + shift
        pts, wts, bxs, bys = [], [], [], []
        refuse_now = False
        for tg in targets:
            r = _traj(tg["traj"], ts)
            if not r["available"]:
                if fallback == "refuse":
                    refuse_now = True
                    continue
                h = last.get(tg["clip_id"])
                if h is None:
                    refuse_now = "hold_none"
                    continue
                r = {"x": h[0], "y": h[1], "bounds": h[2]}
            else:
                last[tg["clip_id"]] = (r["x"], r["y"], r["bounds"])
            b = r["bounds"]
            if b is not None:
                fu, fv = {"center": (0.5, 0.5), "top": (0.5, 0.0),
                          "bottom": (0.5, 1.0), "left": (0.0, 0.5),
                          "right": (1.0, 0.5)}[tg.get("anchor",
                                                      "center")]
                pts.append((b[0] + fu * (b[2] - b[0]),
                            b[1] + fv * (b[3] - b[1])))
            else:
                pts.append((r["x"], r["y"]))
            wts.append(tg["weight"])
            if b is not None:
                bxs.append((b[0], b[2]))
                bys.append((b[1], b[3]))
        if refuse_now == "hold_none" and not pts or \
                refuse_now is True or not pts:
            dseq.append(None)
            zseq.append(None)
            continue
        sw = sum(wts)
        tx = sum(p[0] * w for p, w in zip(pts, wts)) / sw
        ty = sum(p[1] * w for p, w in zip(pts, wts)) / sw
        a = authored
        z_i, th = a["zoom"], math.radians(a["rotation_deg"])
        ct, st_ = math.cos(th), math.sin(th)
        gx, gy = a["anchor_x"] - da[0] / z_i, a["anchor_y"] - da[1] / z_i
        dx = tx - a["anchor_x"] + (ct * gx - st_ * gy)
        dy = ty - a["anchor_y"] + (st_ * gx + ct * gy)
        dseq.append((dx, dy))
        if fr["adaptive_zoom"] and bxs:
            bw = max(b[1] for b in bxs) - min(b[0] for b in bxs)
            bh = max(b[1] for b in bys) - min(b[0] for b in bys)
            bw += 2.0 * fr["margin"]
            bh += 2.0 * fr["margin"]
            zr = min(W / bw if bw > 0 else 1e4,
                     H / bh if bh > 0 else 1e4)
            zlo = fr["min_zoom"] if fr["min_zoom"] is not None else 1e-4
            zhi = fr["max_zoom"] if fr["max_zoom"] is not None else 1e4
            zseq.append(max(zlo, min(zhi, zr)))
        else:
            zseq.append(None)

    if dseq[window] is None:
        return {"status": "refused" if fallback == "refuse"
                else "unavailable", "params": None,
                "look_at": None, "zoom": None,
                "diagnostics": {"window": window,
                                "truncated": truncated}}

    df = list(dseq)
    if dz_on:
        hw, hh = dz["w"] * W / 2.0, dz["h"] * H / 2.0
        cur = None
        for k, d in enumerate(df):
            if d is None:
                continue
            if cur is None:
                cur = d
                df[k] = d
                continue
            x0, y0, x1, y1 = (cur[0] - hw, cur[1] - hh,
                              cur[0] + hw, cur[1] + hh)
            if x0 <= d[0] <= x1 and y0 <= d[1] <= y1:
                df[k] = cur
                continue
            cx_ = max(x0, min(x1, d[0]))
            cy_ = max(y0, min(y1, d[1]))
            cur = (d[0] + cur[0] - cx_, d[1] + cur[1] - cy_)
            df[k] = cur
    if tau > 0.0:
        cur = None
        for k, d in enumerate(df):
            if d is None:
                continue
            cur = d if cur is None else (
                cur[0] + alpha * (d[0] - cur[0]),
                cur[1] + alpha * (d[1] - cur[1]))
            df[k] = cur
    D = df[window]

    z_follow = None
    if fr["adaptive_zoom"]:
        zc = None
        for zv in zseq:
            if zv is None:
                continue
            zc = zv if zc is None else zc + zalpha * (zv - zc)
        z_follow = zc

    if spec["path"]["path_id"] and spec["path"].get("seg"):
        a_, b_ = spec["path"]["seg"]
        px, py, _u = _nearest_on_segment(D, a_, b_)
        D = (px + spec["path"]["offset_x"],
             py + spec["path"]["offset_y"])

    D = (D[0] + off["x"], D[1] + off["y"])
    ox, oy = D[0] - W / 2.0, D[1] - H / 2.0
    if axes == "x":
        oy = 0.0
    elif axes == "y":
        ox = 0.0
    a_t = authored
    cx = ox + a_t["cx"] + (ov["dx"] if ov["enabled"] else 0.0)
    cy = oy + a_t["cy"] + (ov["dy"] if ov["enabled"] else 0.0)
    zs = ov["zoom_scale"] if ov["enabled"] else 1.0
    zoom = (z_follow if z_follow is not None else a_t["zoom"]) * zs
    return {"status": "resolved",
            "params": {"cx": cx, "cy": cy, "zoom": zoom,
                       "rotation_deg": a_t["rotation_deg"],
                       "anchor_x": a_t["anchor_x"],
                       "anchor_y": a_t["anchor_y"]},
            "look_at": [D[0], D[1]], "zoom_follow": z_follow,
            "diagnostics": {"window": window, "truncated": truncated}}


def _tg(cid, w, traj, anchor="center"):
    return {"clip_id": cid, "weight": w, "anchor": anchor, "traj": traj}


CASES = []


def _case(name, spec, targets, frame, authored=None, fps=FPS):
    spec = _merge_spec(spec)
    authored = dict(DEFAULTS, **(authored or {}))
    exp = ref_eval(spec, targets, authored, frame, fps=fps)
    CASES.append({"name": name, "spec": spec, "targets": targets,
                  "authored": authored, "frame": frame,
                  "comp": [W, H], "fps": fps, "expected": exp})


# 1 — locked: camera look-at lands on the target exactly.
_case("locked_linear", {"mode": "locked"},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 2.0})], 30)

# 2 — locked + framing offset.
_case("locked_offset",
      {"mode": "locked", "offset": {"x": 40.0, "y": -20.0}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 0.0})], 30)

# 3 — smooth EMA over a linearly-moving target.
_case("smooth_linear",
      {"mode": "smooth", "smoothing": {"tau_seconds": 0.25}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 0.0})], 60)

# 4 — smooth step discontinuity (target jump at f=30).
_case("smooth_step",
      {"mode": "smooth", "smoothing": {"tau_seconds": 0.2}},
      [_tg("c1", 1.0, {"kind": "step", "x0": 300.0, "y0": 300.0,
                       "x1": 1200.0, "y1": 800.0, "at": 30})], 45)

# 5 — lead: samples the target 15 frames ahead.
_case("lead_15",
      {"mode": "lead", "temporal": {"lead_frames": 15}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 0.0})], 40)

# 6 — lag: samples the target 10 frames behind.
_case("lag_10",
      {"mode": "lag", "temporal": {"lag_frames": 10}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 0.0})], 40)

# 7 — dead-zone: target dwells inside then exits; camera holds then
# slides by the overshoot only.
_case("deadzone_drift",
      {"mode": "dead_zone", "dead_zone": {"w": 0.5, "h": 0.5}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 0.0})], 150)

# 8 — axis masks.
_case("axes_x_only", {"mode": "locked", "axes": "x"},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 400.0, "y0": 900.0,
                       "vx": 10.0, "vy": -5.0})], 20)
_case("axes_y_only", {"mode": "locked", "axes": "y"},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 400.0, "y0": 900.0,
                       "vx": 10.0, "vy": -5.0})], 20)

# 9 — look-at framing anchor (left-third, upper-third).
_case("anchor_left_third",
      {"mode": "locked",
       "anchor": {"u": 1.0 / 3.0, "v": 1.0 / 3.0}},
      [_tg("c1", 1.0, {"kind": "const", "x": 800.0, "y": 600.0})], 12)

# 10 — multi-target weighted centroid.
_case("multi_weighted", {"mode": "locked"},
      [_tg("a", 1.0, {"kind": "const", "x": 300.0, "y": 300.0}),
       _tg("b", 3.0, {"kind": "const", "x": 1500.0, "y": 900.0})], 8)

# 11 — adaptive zoom fitting two moving bounds.
_case("adaptive_zoom",
      {"mode": "locked",
       "framing": {"adaptive_zoom": True, "margin": 40.0,
                   "min_zoom": 0.5, "max_zoom": 4.0,
                   "zoom_tau_seconds": 0.1}},
      [_tg("a", 1.0, {"kind": "linear", "x0": 700.0, "y0": 540.0,
                      "vx": 5.0, "vy": 0.0, "hw": 30.0, "hh": 20.0}),
       _tg("b", 1.0, {"kind": "linear", "x0": 1220.0, "y0": 540.0,
                      "vx": -5.0, "vy": 0.0, "hw": 30.0, "hh": 20.0})],
      30)

# 12 — manual override composes non-destructively.
_case("override_dx_zoom",
      {"mode": "locked",
       "override": {"enabled": True, "dx": 25.0, "dy": -15.0,
                    "zoom_scale": 1.5}},
      [_tg("c1", 1.0, {"kind": "const", "x": 800.0, "y": 600.0})], 10)

# 13 — authored camera animation composes ON the follow result.
_case("authored_compose", {"mode": "locked"},
      [_tg("c1", 1.0, {"kind": "const", "x": 800.0, "y": 600.0})], 10,
      authored={"cx": 30.0, "cy": -10.0, "zoom": 2.0,
                "rotation_deg": 0.0})

# 14 — rotation pivot: authored anchor + roll keep T on the anchor.
_case("rotated_anchor",
      {"mode": "locked",
       "anchor": {"u": 0.75, "v": 0.5}},
      [_tg("c1", 1.0, {"kind": "const", "x": 800.0, "y": 600.0})], 10,
      authored={"rotation_deg": 30.0, "anchor_x": 50.0,
                "anchor_y": -20.0})

# 15 — hold fallback: target gap → last-known, then re-resolution.
_case("gap_hold",
      {"mode": "locked", "fallback": "hold"},
      [_tg("c1", 1.0, {"kind": "gap", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "a0": 40, "a1": 60})], 50)

# 16 — refuse fallback: required target missing → status refused.
_case("gap_refuse",
      {"mode": "locked", "fallback": "refuse"},
      [_tg("c1", 1.0, {"kind": "gap", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "a0": 40, "a1": 60})], 50)

# 17 — path constraint: follow result projects onto a y=400 line.
_case("path_project",
      {"mode": "locked",
       "path": {"path_id": "p1", "mode": "project",
                "seg": [[0.0, 400.0], [1920.0, 400.0]]}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 900.0,
                       "vx": 10.0, "vy": -2.0})], 25)

# 18 — fractional fps trajectory.
_case("smooth_ntsc",
      {"mode": "smooth", "smoothing": {"tau_seconds": 0.5}},
      [_tg("c1", 1.0, {"kind": "linear", "x0": 960.0, "y0": 540.0,
                       "vx": 10.0, "vy": 3.0})], 45,
      fps=30000.0 / 1001.0)

doc = {"artifact": "avep3-i4-follow-conformance-vectors",
       "contract": "camerafollow/v1",
       "generator": "tests/fixtures/gen_follow_vectors.py",
       "declared_tolerances": {
           "param_abs": 1e-6, "param_rel": 1e-9,
           # separately justified: bounded nearest-point path
           # projection (256 samples + fixed golden-section
           # refinement) approximates the closed-form projection —
           # residual ≤ ~4e-6 comp units observed.
           "proj_abs": 1e-5},
       "cases": CASES}
OUT.write_text(json.dumps(doc, indent=1, sort_keys=True) + "\n")
print(f"wrote {OUT} — {len(CASES)} cases")
for c in CASES:
    print(f"  {c['name']:<20} {c['expected']['status']}")
