"""Generate backend/tests/data/spatial_conformance_vectors.json.

AVEP-3-I1 — shared Python/TypeScript numerical-conformance vectors
for the canonical spatial motion engine. Every expected value is
computed by an INDEPENDENT reference method, never by the module
under test:

  point    – de Casteljau ladder           (impl: Bernstein basis)
  length   – fixed 16-pt Gauss-Legendre on a uniform grid
             (impl: adaptive Simpson, ARC_MAX_DEPTH 24)
  inversion– bisection on the GL arc-length function
             (impl: bisection on its Simpson arc function)
  tangent  – 4-point central finite difference, h = 1e-4
             (impl: closed-form analytic derivative)
  progress – direct hold/linear/3t²−2t³ smoothstep evaluation
             (impl: canonical Channel/evaluate machinery)

Both sides compute the same mathematical object; agreement within
the declared tolerances qualifies parity without circularity.

Usage:  python backend/tests/fixtures/gen_spatial_vectors.py
"""
import json
import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "data",
                   "spatial_conformance_vectors.json")

# ── independent segment model ───────────────────────────────────────

def _lerp(a, b, t):
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def dc_point(p0, c1, c2, p3, kind, t):
    """de Casteljau evaluation — different arithmetic than the
    implementation's Bernstein-basis form."""
    if kind == "linear":
        return _lerp(p0, p3, t)
    q0, q1, q2 = _lerp(p0, c1, t), _lerp(c1, c2, t), _lerp(c2, p3, t)
    r0, r1 = _lerp(q0, q1, t), _lerp(q1, q2, t)
    return _lerp(r0, r1, t)


def dc_deriv(p0, c1, c2, p3, kind, t):
    """Closed-form derivative — used ONLY as the integrand of the
    independent Gauss-Legendre arc-length quadrature (the integrand
    definition is fixed; the integration algorithm differs)."""
    if kind == "linear":
        return (p3[0] - p0[0], p3[1] - p0[1])
    u = 1.0 - t
    return (3 * u * u * (c1[0] - p0[0])
            + 6 * u * t * (c2[0] - c1[0])
            + 3 * t * t * (p3[0] - c2[0]),
            3 * u * u * (c1[1] - p0[1])
            + 6 * u * t * (c2[1] - c1[1])
            + 3 * t * t * (p3[1] - c2[1]))


# 16-point Gauss-Legendre on [-1, 1] (standard tabulated values).
_GL16 = (
    ((-0.9894009349916499, 0.0271524594117541),
     (-0.9445750230732326, 0.0622535239386479),
     (-0.8656312023878318, 0.0951585116824928),
     (-0.7554044083550030, 0.1246289712555339),
     (-0.6178762444026438, 0.1495959888165767),
     (-0.4580167776572274, 0.1691565193950025),
     (-0.2816035507792589, 0.1826034150449236),
     (-0.0950125098376374, 0.1894506104550685)),
)
_GL16 = tuple(_GL16[0]) + tuple((-x, w) for x, w in
                                reversed(_GL16[0]))
_GL16_SUBS = 256  # uniform subintervals per segment


def gl_seg_len(seg, t0=0.0, t1=1.0):
    """Arc length over [t0,t1] — fixed Gauss-Legendre grid (no
    adaptivity, different convergence family than the impl)."""
    if t1 <= t0:
        return 0.0
    p0, c1, c2, p3, kind = seg
    total = 0.0
    step = (t1 - t0) / _GL16_SUBS
    for k in range(_GL16_SUBS):
        a = t0 + k * step
        mid = a + step / 2.0
        half = step / 2.0
        for x, w in _GL16:
            dx, dy = dc_deriv(p0, c1, c2, p3, kind,
                              mid + half * x)
            total += w * half * math.hypot(dx, dy)
    return total


def path_segments(path):
    """[(p0, c1, c2, p3, kind), …] from a contract geometry dict."""
    nodes = [(n["x"], n["y"]) for n in path["nodes"]]
    n = len(nodes)
    out = []
    for i, s in enumerate(path["segments"]):
        out.append((nodes[i], s.get("c1") and (s["c1"]["x"],
                                               s["c1"]["y"]),
                    s.get("c2") and (s["c2"]["x"], s["c2"]["y"]),
                    nodes[(i + 1) % n], s["kind"]))
    return out


def gl_cumulative(path):
    cum = [0.0]
    for seg in path_segments(path):
        cum.append(cum[-1] + gl_seg_len(seg))
    return cum


def ref_locate_parametric(path, u):
    n = len(path["segments"])
    if u <= 0.0:
        return 0, 0.0
    if u >= 1.0:
        return n - 1, 1.0
    g = u * n
    i = min(n - 1, math.floor(g))
    return i, g - i


def ref_locate_distance(path, u, cum):
    """Bisection inversion on the GL cumulative function."""
    n = len(path["segments"])
    total = cum[-1]
    if total <= 0.0 or u <= 0.0:
        return 0, 0.0
    if u >= 1.0:
        return n - 1, 1.0
    s = u * total
    i = 0
    while i < n - 1 and cum[i + 1] < s:
        i += 1
    while i > 0 and cum[i] >= s:
        i -= 1
    seg_len = cum[i + 1] - cum[i]
    if seg_len <= 0.0:
        return i, 0.0
    target = s - cum[i]
    seg = path_segments(path)[i]
    lo, hi = 0.0, 1.0
    t = 0.0
    for _ in range(200):
        t = (lo + hi) / 2.0
        err = gl_seg_len(seg, 0.0, t) - target
        if abs(err) <= 1e-12:
            break
        if err > 0.0:
            hi = t
        else:
            lo = t
    return i, t


def ref_point(path, u, mode, cum=None):
    segs = path_segments(path)
    if mode == "distance":
        i, t = ref_locate_distance(path, u,
                                   cum or gl_cumulative(path))
    else:
        i, t = ref_locate_parametric(path, u)
    p0, c1, c2, p3, kind = segs[i]
    return dc_point(p0, c1, c2, p3, kind, t), (i, t)


def ref_tangent(path, i, t):
    """4-point central finite difference on the de Casteljau point,
    h = 1e-4 — independent of the impl's closed-form derivative.
    Deterministic fallback chain mirrors the declared spec."""
    segs = path_segments(path)
    p0, c1, c2, p3, kind = segs[i]
    h = 1e-4

    def pt(tt):
        return dc_point(p0, c1, c2, p3, kind, tt)

    if t - 2 * h >= 0.0 and t + 2 * h <= 1.0:
        m2, m1 = pt(t - 2 * h), pt(t - h)
        p1, p2 = pt(t + h), pt(t + 2 * h)
        dx = (-p2[0] + 8 * p1[0] - 8 * m1[0] + m2[0]) / (12 * h)
        dy = (-p2[1] + 8 * p1[1] - 8 * m1[1] + m2[1]) / (12 * h)
    else:
        # one-sided 3-point FD at the segment ends
        if t + 2 * h <= 1.0:
            a, b, c = pt(t), pt(t + h), pt(t + 2 * h)
            dx = (-3 * a[0] + 4 * b[0] - c[0]) / (2 * h)
            dy = (-3 * a[1] + 4 * b[1] - c[1]) / (2 * h)
        else:
            a, b, c = pt(t - 2 * h), pt(t - h), pt(t)
            dx = (3 * c[0] - 4 * b[0] + a[0]) / (2 * h)
            dy = (3 * c[1] - 4 * b[1] + a[1]) / (2 * h)
    if math.hypot(dx, dy) > 1e-9:
        return math.degrees(math.atan2(dy, dx))
    # fallback chain: chord → first non-degenerate chord → 0
    cx, cy = p3[0] - p0[0], p3[1] - p0[1]
    if math.hypot(cx, cy) > 1e-9:
        return math.degrees(math.atan2(cy, cx))
    for q0, _, _, q3, _ in segs:
        cx, cy = q3[0] - q0[0], q3[1] - q0[1]
        if math.hypot(cx, cy) > 1e-9:
            return math.degrees(math.atan2(cy, cx))
    return 0.0


def ref_progress(binding, frame):
    """Direct hold/linear/smoothstep evaluation — same semantics as
    the canonical evaluate() contract, independently coded."""
    keys = sorted(binding.get("keys", []), key=lambda k: k["frame"])
    if not binding.get("enabled", True) or not keys:
        sv = binding.get("static_progress")
        return 0.0 if sv is None else sv
    if frame <= keys[0]["frame"]:
        return keys[0]["value"]
    if frame >= keys[-1]["frame"]:
        return keys[-1]["value"]
    hi = 1
    while keys[hi]["frame"] <= frame:
        hi += 1
    lo, up = keys[hi - 1], keys[hi]
    if lo.get("interp", "linear") == "hold":
        return lo["value"]
    t = (frame - lo["frame"]) / (up["frame"] - lo["frame"])
    if lo.get("interp", "linear") == "ease_in_out":
        t = t * t * (3.0 - 2.0 * t)
    return lo["value"] + t * (up["value"] - lo["value"])


def ref_eval_binding(path, binding, frame):
    p = ref_progress(binding, frame)
    u = (1.0 - p) if binding.get("direction") == "reverse" else p
    mode = binding.get("mode", "parametric")
    cum = gl_cumulative(path) if mode == "distance" else None
    (x, y), (i, t) = ref_point(path, u, mode, cum)
    u_ref = 1.0 if binding.get("direction") == "reverse" else 0.0
    (rx, ry), _ = ref_point(path, u_ref, mode, cum)
    tangent = None
    rot = 0.0
    if binding.get("orientation") == "tangent":
        tangent = ref_tangent(path, i, t)
        rot = (tangent + (180.0 if binding.get("direction") == "reverse"
                          else 0.0)
               + binding.get("orientation_offset_deg", 0.0))
    return {"progress": p, "u": u, "x": x, "y": y,
            "dx": x - rx, "dy": y - ry,
            "tangent_deg": tangent, "rotation_delta_deg": rot,
            "seg": i, "t": t}


# ── fixture paths (contract geometry documents) ─────────────────────

def geo(closed, nodes, segs):
    return {"version": 1, "closed": closed,
            "nodes": [{"id": nid, "x": x, "y": y}
                      for nid, x, y in nodes],
            "segments": segs}


def lin(sid):
    return {"id": sid, "kind": "linear"}


def cub(sid, c1, c2):
    return {"id": sid, "kind": "cubic",
            "c1": {"x": c1[0], "y": c1[1]},
            "c2": {"x": c2[0], "y": c2[1]}}


PATHS = {
    # open single linear — length is exact hypot(300,40)
    "line": geo(False, [("n1", 0.0, 0.0), ("n2", 300.0, 40.0)],
                [lin("s1")]),
    # open two-segment polyline, unequal legs — parametric ≠ distance
    "poly": geo(False, [("n1", 0.0, 0.0), ("n2", 30.0, 0.0),
                        ("n3", 30.0, 80.0)],
                [lin("s1"), lin("s2")]),
    # open symmetric cubic bump
    "bump": geo(False, [("n1", 0.0, 0.0), ("n2", 300.0, 0.0)],
                [cub("s1", (0.0, 200.0), (300.0, 200.0))]),
    # open asymmetric cubic hook
    "hook": geo(False, [("n1", 10.0, 10.0), ("n2", 320.0, 120.0)],
                [cub("s1", (80.0, 160.0), (240.0, -60.0))]),
    # mixed linear+cubic open chain
    "mixed": geo(False, [("n1", 0.0, 0.0), ("n2", 100.0, 0.0),
                         ("n3", 100.0, 100.0)],
                 [lin("s1"), cub("s2", (180.0, 20.0), (40.0, 80.0))]),
    # closed square — seam wraps segment 3 (node3 → node0)
    "square": geo(True, [("n1", 0.0, 0.0), ("n2", 100.0, 0.0),
                         ("n3", 100.0, 100.0), ("n4", 0.0, 100.0)],
                  [lin("s1"), lin("s2"), lin("s3"), lin("s4")]),
    # open with a zero-length leading segment (coincident nodes)
    "degen": geo(False, [("n1", 0.0, 0.0), ("n2", 0.0, 0.0),
                         ("n3", 60.0, 0.0)],
                 [lin("s1"), lin("s2")]),
    # fully degenerate point path — every fallback to 0°
    "dot": geo(False, [("n1", 50.0, 50.0), ("n2", 50.0, 50.0)],
               [lin("s1")]),
}


def B(**kw):
    d = {"enabled": True, "mode": "parametric", "direction": "forward",
         "orientation": "none", "orientation_offset_deg": 0.0,
         "time_domain": "clip_local", "static_progress": None,
         "keys": []}
    d.update(kw)
    return d


def K(fid, frame, value, interp="linear"):
    return {"id": fid, "frame": frame, "value": value,
            "interp": interp, "curve": None}


def main():
    cases = []
    cums = {name: gl_cumulative(p) for name, p in PATHS.items()}

    # ── arc lengths ──
    for name, path in PATHS.items():
        cases.append({"name": f"len_{name}", "kind": "length",
                      "path": name, "expected": cums[name][-1]})

    # ── points at u, both modes ──
    for name in ("line", "poly", "bump", "hook", "mixed", "square"):
        path = PATHS[name]
        for u in (0.0, 0.25, 0.5, 0.75, 0.99, 1.0):
            for mode in ("parametric", "distance"):
                (x, y), _ = ref_point(path, u, mode, cums[name])
                cases.append({"name": f"pt_{name}_{mode}_{u}",
                              "kind": "point", "path": name,
                              "u": u, "mode": mode,
                              "expected": [x, y]})

    # ── raw segment eval (de Casteljau vs Bernstein) ──
    for name, seg, t in (("bump", 0, 0.37), ("hook", 0, 0.62),
                         ("mixed", 1, 0.45), ("poly", 1, 0.5),
                         ("square", 3, 0.5)):
        p0, c1, c2, p3, kind = path_segments(PATHS[name])[seg]
        x, y = dc_point(p0, c1, c2, p3, kind, t)
        cases.append({"name": f"segpt_{name}_{seg}_{t}",
                      "kind": "seg_point", "path": name, "seg": seg,
                      "t": t, "expected": [x, y]})

    # ── tangents mid-segment (FD, away from corner boundaries) ──
    for name, seg, t in (("bump", 0, 0.15), ("bump", 0, 0.5),
                         ("bump", 0, 0.85), ("hook", 0, 0.3),
                         ("hook", 0, 0.7), ("mixed", 1, 0.5),
                         ("square", 0, 0.5), ("square", 2, 0.5),
                         ("poly", 0, 0.5), ("poly", 1, 0.5)):
        cases.append({"name": f"tan_{name}_{seg}_{t}",
                      "kind": "tangent_deg", "path": name,
                      "seg": seg, "t": t,
                      "expected": ref_tangent(PATHS[name], seg, t)})

    # ── deterministic tangent fallbacks ──
    cases.append({"name": "tan_degen_seg0", "kind": "tangent_deg",
                  "path": "degen", "seg": 0, "t": 0.5,
                  "expected": 0.0})
    cases.append({"name": "tan_dot_allzero", "kind": "tangent_deg",
                  "path": "dot", "seg": 0, "t": 0.5,
                  "expected": 0.0})

    # ── progress channel eval (static / hold / linear / ease) ──
    b_lin = B(keys=[K("k0", 0, 0.0), K("k1", 100, 1.0)])
    b_hold = B(keys=[K("k0", 0, 0.0, "hold"), K("k1", 50, 1.0)])
    b_ease = B(keys=[K("k0", 10, 0.25, "ease_in_out"),
                     K("k1", 90, 0.75)])
    b_static = B(static_progress=0.4)
    for nm, b, fr in (
            ("lin_mid", b_lin, 50), ("lin_pre", b_lin, -10),
            ("lin_post", b_lin, 500), ("hold_mid", b_hold, 25),
            ("hold_post", b_hold, 60), ("ease_mid", b_ease, 50),
            ("ease_q", b_ease, 30), ("static", b_static, 42),
            ("static_neg", b_static, -3)):
        cases.append({"name": f"prog_{nm}", "kind": "progress_eval",
                      "binding": b, "frame": fr,
                      "expected": ref_progress(b, fr)})

    # ── full binding evals ──
    ramp = [K("k0", 0, 0.0), K("k1", 100, 1.0)]
    for nm, pname, b, fr in (
        ("fwd_param", "line", B(keys=ramp), 50),
        ("rev_param", "line", B(direction="reverse", keys=ramp), 50),
        ("fwd_dist_poly", "poly",
         B(mode="distance", keys=ramp), 50),
        ("rev_dist_poly", "poly",
         B(mode="distance", direction="reverse", keys=ramp), 50),
        ("tan_fwd", "hook",
         B(mode="distance", orientation="tangent", keys=ramp), 50),
        ("tan_rev_off", "hook",
         B(mode="distance", direction="reverse",
           orientation="tangent", orientation_offset_deg=-15.0,
           keys=ramp), 50),
        ("seam_closed", "square",
         B(mode="distance", keys=[K("k0", 0, 0.9), K("k1", 10, 1.0)]),
         10),
        ("static_poly", "poly",
         B(mode="distance", static_progress=0.5), 7),
        ("ease_mixed", "mixed",
         B(keys=[K("k0", 0, 0.0, "ease_in_out"), K("k1", 80, 1.0)]),
         40),
        ("degen_fwd", "degen", B(keys=ramp), 10),
    ):
        exp = ref_eval_binding(PATHS[pname], b, fr)
        cases.append({"name": f"bind_{nm}", "kind": "binding_eval",
                      "path": pname, "binding": b, "frame": fr,
                      "expected": exp})

    doc = {
        "version": "spatialvec/v1",
        "note": ("Shared AVEP-3-I1 backend/frontend spatial-motion "
                 "conformance vectors. Expected values are produced "
                 "by independent reference methods (de Casteljau, "
                 "fixed Gauss-Legendre quadrature, bisection "
                 "inversion, finite-difference tangents, direct "
                 "progress interp) — not by either implementation "
                 "under test."),
        "declared_tolerances": {
            "position_abs": 1e-6, "position_rel": 1e-9,
            "arc_abs": 1e-9, "arc_rel": 1e-9,
            "inversion_abs": 1e-9,
            "angular_deg_abs": 1e-6, "progress_abs": 1e-9},
        "reference_methods": {
            "point": "de-casteljau-ladder",
            "length": "gauss-legendre-16x256-uniform",
            "inversion": "bisect-200-on-gl-arc",
            "tangent": "4point-central-fd-h1e-4",
            "progress": "direct-hold-linear-smoothstep"},
        "paths": PATHS,
        "cases": cases,
    }
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, indent=1, sort_keys=False)
        f.write("\n")
    print(f"wrote {OUT} — {len(cases)} cases, "
          f"{len(PATHS)} paths")


if __name__ == "__main__":
    main()
