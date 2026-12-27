"""AVEP-3-I3 — generate backend/tests/data/camera_conformance_vectors.json.

Expected values are produced by INDEPENDENT reference methods — direct
closed-form algebra and hand-rolled interpolation written here from the
contract statement — never by importing app.domain.camera. The backend
test (test_avep3_i3_camera.py) and the TypeScript mirror test
(cameraEval.test.ts) both assert against these expectations.

Reference methods:
  matrix      direct closed form of screen(p) = C + z·R(−θ)·(p−P) + z·(P−L)
  corners     screen-corner pullback through the hand-rolled inverse affine
  params_eval hold / piecewise-linear keyframe evaluation written from the
              contract (hold = step at key frame; linear = lerp; outside
              the key range = first/last value)
  path_effect two-node line lerp for the bound path's (dx, dy)
Run:  python tests/fixtures/gen_camera_vectors.py
"""
import json
import math
from pathlib import Path

OUT = (Path(__file__).parent.parent / "data"
       / "camera_conformance_vectors.json")

DEFAULTS = {"cx": 0.0, "cy": 0.0, "zoom": 1.0, "rotation_deg": 0.0,
            "anchor_x": 0.0, "anchor_y": 0.0}


def _params(base=None, **kw):
    p = dict(DEFAULTS)
    p.update(base or {})
    p.update(kw)
    return p


def ref_matrix(p, w, h):
    """Closed form, written directly — screen = C + z·R(−θ)·(p−P) +
    z·(P−L) where L = C + (cx, cy), P = L + anchor."""
    z = p["zoom"]
    th = math.radians(p["rotation_deg"])
    ct, st = math.cos(th), math.sin(th)
    lx, ly = w / 2.0 + p["cx"], h / 2.0 + p["cy"]
    px, py = lx + p["anchor_x"], ly + p["anchor_y"]
    a, b = z * ct, z * st
    c, d = -z * st, z * ct
    tx = w / 2.0 + z * (px - lx) - (a * px + b * py)
    ty = h / 2.0 + z * (py - ly) - (c * px + d * py)
    return [a, b, tx, c, d, ty]


def ref_corners(p, w, h):
    """Screen-corner pullback through a hand-computed inverse of the
    closed-form matrix (no shared code with the implementation)."""
    a, b, tx, c, d, ty = ref_matrix(p, w, h)
    det = a * d - b * c
    ia, ib = d / det, -b / det
    ic, idd = -c / det, a / det
    itx, ity = -(ia * tx + ib * ty), -(ic * tx + idd * ty)
    out = []
    for sx, sy in ((0.0, 0.0), (w, 0.0), (w, h), (0.0, h)):
        out.append([ia * sx + ib * sy + itx, ic * sx + idd * sy + ity])
    return out


def ref_eval_channel(ch, frame, default):
    """Independent keyframe eval — hold steps at the key frame, linear
    lerps between, outside the range clamps to first/last. Statics win
    when no keys exist."""
    keys = sorted(ch.get("keys", []), key=lambda k: k["frame"])
    if not keys or not ch.get("enabled", True):
        return ch.get("static_value") if ch.get("static_value") is not None \
            else default
    if frame <= keys[0]["frame"]:
        return keys[0]["value"]
    if frame >= keys[-1]["frame"]:
        return keys[-1]["value"]
    for i in range(len(keys) - 1):
        a, b = keys[i], keys[i + 1]
        if a["frame"] <= frame <= b["frame"]:
            if a.get("interp") == "hold":
                return a["value"]
            t = (frame - a["frame"]) / (b["frame"] - a["frame"])
            return a["value"] + (b["value"] - a["value"]) * t
    return keys[-1]["value"]


def ref_eval_params(spec, frame):
    return {p: ref_eval_channel(spec["channels"].get(p, {}), frame, d)
            for p, d in DEFAULTS.items()}


def ref_camera_eval(spec, frame, path_geom):
    """Params composed with the path effect — channels first, then the
    binding's displacement + tangent rotation (deterministic order)."""
    vals = ref_eval_params(spec, frame)
    eff = None
    pb = spec.get("path")
    if pb and pb.get("enabled") and path_geom:
        u = pb.get("static_progress")
        if u is None:
            u = ref_eval_channel({"keys": pb.get("keys", []),
                                  "enabled": True,
                                  "static_value": None}, frame, 0.0)
        if pb.get("direction") == "reverse":
            u = 1.0 - u
        u = max(0.0, min(1.0, u))
        # two-node line: point = n0 + u·(n1 − n0)
        n0, n1 = path_geom["nodes"][0], path_geom["nodes"][1]
        x = n0["x"] + u * (n1["x"] - n0["x"])
        y = n0["y"] + u * (n1["y"] - n0["y"])
        dx, dy = x - n0["x"], y - n0["y"]
        rot = 0.0
        if pb.get("orientation") == "tangent":
            rot = math.degrees(math.atan2(n1["y"] - n0["y"],
                                          n1["x"] - n0["x"]))
            if pb.get("direction") == "reverse":
                rot += 180.0
            rot += pb.get("orientation_offset_deg", 0.0)
        vals["cx"] += dx
        vals["cy"] += dy
        vals["rotation_deg"] += rot
        eff = {"u": u, "progress": u, "dx": dx, "dy": dy,
               "rotation_delta_deg": rot}
    return {"params": vals, "path": eff}


def _spec(**kw):
    return {"version": 1, "channels": kw, "path": None}


def _keys(*pairs, interp="linear"):
    return [{"id": f"k{i}", "frame": f, "value": v, "interp": interp}
            for i, (f, v) in enumerate(pairs)]


LINE = {"version": 1, "closed": False,
        "nodes": [{"id": "n1", "x": 100.0, "y": 200.0},
                  {"id": "n2", "x": 500.0, "y": 80.0}],
        "segments": [{"id": "s1", "kind": "linear"}]}


def main():
    cases = []

    # ── matrix cases — all six params exercised independently ──────
    for name, p in [
        ("neutral", _params()),
        ("translate", _params(cx=120.0, cy=-40.0)),
        ("zoom-in", _params(zoom=2.5)),
        ("zoom-out", _params(zoom=0.5)),
        ("rotate-30", _params(rotation_deg=30.0)),
        ("rotate-neg", _params(rotation_deg=-15.0)),
        ("anchor", _params(anchor_x=50.0, anchor_y=-20.0,
                           rotation_deg=45.0)),
        ("all", _params(cx=-80.0, cy=60.0, zoom=1.8,
                        rotation_deg=12.5, anchor_x=10.0,
                        anchor_y=-30.0)),
    ]:
        cases.append({"kind": "matrix", "name": name, "params": p,
                      "comp": [1920.0, 1080.0],
                      "expected": ref_matrix(p, 1920.0, 1080.0)})
        cases.append({"kind": "corners", "name": name, "params": p,
                      "comp": [1920.0, 1080.0],
                      "expected": ref_corners(p, 1920.0, 1080.0)})

    # aspect conversion — non-16:9 comp
    p = _params(cx=25.0, zoom=1.4, rotation_deg=10.0)
    cases.append({"kind": "matrix", "name": "aspect-4x3", "params": p,
                  "comp": [1440.0, 1080.0],
                  "expected": ref_matrix(p, 1440.0, 1080.0)})

    # ── channel eval — hold/linear/clamp semantics ─────────────────
    specs = {
        "linear-zoom": _spec(
            zoom={"static_value": None,
                  "keys": _keys((0, 1.0), (48, 3.0)), "enabled": True}),
        "hold-cx": _spec(
            cx={"static_value": None,
                "keys": _keys((0, 0.0), (24, 100.0), interp="hold"),
                "enabled": True}),
        "static-mixed": _spec(
            cy={"static_value": -55.0, "keys": [], "enabled": True},
            zoom={"static_value": None,
                  "keys": _keys((10, 1.0), (20, 2.0)),
                  "enabled": True}),
        "disabled-channel": _spec(
            cx={"static_value": 42.0,
                "keys": _keys((0, 0.0), (10, 500.0)),
                "enabled": False}),
    }
    for sname, s in specs.items():
        for f in (0, 5, 12, 24, 48, 60):
            cases.append({"kind": "params_eval", "name": sname,
                          "spec": s, "frame": f,
                          "expected": ref_eval_params(s, f)})

    # ── bound-path composition — line lerp + optional tangent ──────
    for name, binding, frame in [
        ("path-static-mid",
         {"version": 1, "path_id": "p", "enabled": True,
          "mode": "parametric", "direction": "forward",
          "orientation": "none", "orientation_offset_deg": 0.0,
          "time_domain": "clip_local", "origin_tl_frames": 0,
          "static_progress": 0.25, "keys": []},
         12),
        ("path-keys-lerp",
         {"version": 1, "path_id": "p", "enabled": True,
          "mode": "parametric", "direction": "forward",
          "orientation": "none", "orientation_offset_deg": 0.0,
          "time_domain": "clip_local", "origin_tl_frames": 0,
          "static_progress": None,
          "keys": [{"id": "k0", "frame": 0, "value": 0.0,
                    "interp": "linear"},
                   {"id": "k1", "frame": 40, "value": 1.0,
                    "interp": "linear"}]},
         10),
        ("path-tangent",
         {"version": 1, "path_id": "p", "enabled": True,
          "mode": "parametric", "direction": "forward",
          "orientation": "tangent", "orientation_offset_deg": 90.0,
          "time_domain": "clip_local", "origin_tl_frames": 0,
          "static_progress": 0.5, "keys": []},
         0),
    ]:
        spec = _spec()
        spec["path"] = binding
        cases.append({"kind": "camera_eval", "name": name,
                      "spec": spec, "frame": frame, "path": LINE,
                      "expected": ref_camera_eval(spec, frame, LINE)})

    # ── neutral detection ──────────────────────────────────────────
    for name, p, want in [
        ("neutral-yes", _params(), True),
        ("neutral-tiny", _params(cx=1e-7), True),
        ("neutral-zoom", _params(zoom=1.0 + 5e-7), True),
        ("neutral-no", _params(cx=0.01), False),
        ("neutral-rot", _params(rotation_deg=0.5), False),
    ]:
        cases.append({"kind": "neutral", "name": name, "params": p,
                      "expected": want})

    doc = {
        "version": "cameravec/v1",
        "note": "Shared AVEP-3-I3 backend/frontend camera conformance "
                "vectors. Expected values are produced by independent "
                "reference methods — never by either implementation "
                "under test.",
        "declared_tolerances": {
            "param_abs": 1e-06, "param_rel": 1e-09,
            "matrix_abs": 1e-06, "matrix_rel": 1e-09,
            "angular_deg_abs": 1e-06,
        },
        "reference_methods": {
            "matrix": "closed-form C + z·R(−θ)·(p−P) + z·(P−L)",
            "corners": "hand-rolled inverse-affine pullback",
            "params_eval": "independent hold/linear/clamp channel eval",
            "path_effect": "two-node line lerp + atan2 tangent",
        },
        "cases": cases,
    }
    OUT.write_text(json.dumps(doc, indent=1) + "\n")
    print(f"wrote {len(cases)} cases -> {OUT}")


if __name__ == "__main__":
    main()
