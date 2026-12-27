"""AVEP-3-I2 — governed shapes the visual editor issues.

New I2 usage patterns on top of the I1 canonical engine:
- full ``spatialpath/v1`` replacement docs committed through
  ``spatial.path.update`` under ``expected_path_revision`` pinning
  (every completed gesture = one bounded commit);
- an INDEPENDENT de Casteljau subdivision fixture verifying that a
  split-produced document is accepted by the canonical parser and
  evaluates identically to the original curve (shape-preserving
  insertion is qualified independently of the TS implementation);
- the assistant's ordered plan shape — one atomic
  ``timeline.spatial.update`` batch carrying progress keys + mode +
  orientation;
- open→closed geometry updates on a bound path;
- bounded-batch / bounds refusals on editor payload shapes.
"""
import json
import time

import pytest

from app.domain import spatial as S
from app.domain import spatial_store as SS
from tests.conftest import make_project
from tests.test_avep1_i3_animation_commands import _clip
from tests.test_avep3_i1_spatial import (
    _bind, _binding, _geo, _mkpath, _path_id, _setup, _supdate)
from tests.test_c4b_shot_generate import _commit, _preview
from tests.test_c5a_timeline import _detail, _tl


def _pupdate(client, pid, path_id, expect=200, **kw):
    return _commit(client, pid, "spatial.path.update",
                   {"path_id": path_id, **kw}, expect=expect)


def _path_row(client, pid, path_id):
    r = client.get(f"/api/projects/{pid}/spatial-paths")
    assert r.status_code == 200, r.text
    return next(i for i in r.json() if i["id"] == path_id)


def _seg_eval(doc, i, t):
    """Evaluate segment i at t through the canonical engine."""
    a, b = i, (i + 1) % len(doc["nodes"])
    s = doc["segments"][i]
    p0 = (doc["nodes"][a]["x"], doc["nodes"][a]["y"])
    p3 = (doc["nodes"][b]["x"], doc["nodes"][b]["y"])
    c1 = (s["c1"]["x"], s["c1"]["y"]) if s.get("c1") else None
    c2 = (s["c2"]["x"], s["c2"]["y"]) if s.get("c2") else None
    return S.seg_point(p0, c1, c2, p3, s["kind"], t)


def _decasteljau(p0, c1, c2, p3, t):
    """Independent implementation — lerp pyramid straight from the
    definition; deliberately NOT a transcription of the TS kernel."""
    def L(a, b):
        return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
    q1, q2, q3 = L(p0, c1), L(c1, c2), L(c2, p3)
    r1, r2 = L(q1, q2), L(q2, q3)
    mid = L(r1, r2)
    return (q1, r1), (r2, q3), mid


def test_editor_full_geometry_update_revision_pinned(client):
    """One completed gesture → one full-doc governed update."""
    pid = make_project(client)["id"]
    _mkpath(client, pid, name="P")
    path = _path_row(client, pid, _path_id(client, pid, "P"))
    rev = path["revision"]

    new_geo = _geo(
        nodes=[{"id": "a", "x": 0.0, "y": 0.0},
               {"id": "mid", "x": 50.0, "y": 80.0},
               {"id": "b", "x": 100.0, "y": 0.0}],
        segments=[{"id": "s1", "kind": "cubic",
                   "c1": {"x": 20.0, "y": 40.0},
                   "c2": {"x": 40.0, "y": 60.0}},
                  {"id": "s2", "kind": "linear"}])
    _pupdate(client, pid, path["id"], geometry=new_geo,
             expected_path_revision=rev)

    after = _path_row(client, pid, path["id"])
    assert after["revision"] == rev + 1
    assert after["geometry"]["nodes"] == new_geo["nodes"]
    assert after["geometry"]["segments"] == new_geo["segments"]

    # A second gesture pins the NEW revision; the stale one refuses.
    _pupdate(client, pid, path["id"],
             geometry=_geo(), expected_path_revision=rev,
             expect=422)
    _pupdate(client, pid, path["id"],
             geometry=_geo(), expected_path_revision=rev + 1)


def test_decasteljau_split_doc_equivalence():
    """Split-produced docs are canonical and shape-identical.

    The test's own subdivision computes the halves from first
    principles; the canonical parser then validates the emitted doc
    and the canonical evaluator compares curves — the editor's
    inserted node never deforms the path.
    """
    p0, c1, c2, p3 = (0.0, 0.0), (60.0, 200.0), (240.0, -80.0), (300.0, 100.0)
    t = 0.37
    (l1, l2), (r1, r2), mid = _decasteljau(p0, c1, c2, p3, t)

    split = S.parse_path_geometry({
        "version": 1, "closed": False,
        "nodes": [{"id": "a", "x": p0[0], "y": p0[1]},
                  {"id": "m", "x": mid[0], "y": mid[1]},
                  {"id": "b", "x": p3[0], "y": p3[1]}],
        "segments": [
            {"id": "s1", "kind": "cubic",
             "c1": {"x": l1[0], "y": l1[1]},
             "c2": {"x": l2[0], "y": l2[1]}},
            {"id": "s2", "kind": "cubic",
             "c1": {"x": r1[0], "y": r1[1]},
             "c2": {"x": r2[0], "y": r2[1]}}]})

    split_geo = json.loads(S.geometry_json_text(split))
    observed = 0.0
    for k in range(33):
        u = k / 32
        want = S.seg_point(p0, c1, c2, p3, "cubic", u)
        got = (_seg_eval(split_geo, 0, u / t) if u <= t
               else _seg_eval(split_geo, 1, (u - t) / (1 - t)))
        observed = max(observed, abs(got[0] - want[0]),
                       abs(got[1] - want[1]))
    # Declared tolerance 1e-9 comp units; the observed max deviation is
    # recorded in the assertion so the evidence carries a real number,
    # not just a bound (I2-QM R06).
    assert observed <= 1e-9, \
        f"observed max subdivision error {observed:.3e} exceeds 1e-9"


def test_assistant_plan_atomic_batch(client):
    """The ordered plan's final step commits its whole op batch
    atomically: two progress keys + mode + orientation in ONE
    governed update."""
    pid = make_project(client)["id"]
    tid, cid = _setup(client, pid)

    ops = [
        {"op": "progress.set", "clip_id": cid, "frame": 12,
         "frame_domain": "clip_local", "value": 0.0,
         "interp": "ease_in_out"},
        {"op": "progress.set", "clip_id": cid, "frame": 84,
         "frame_domain": "clip_local", "value": 1.0,
         "interp": "ease_in_out"},
        {"op": "spatial.mode", "clip_id": cid, "mode": "distance"},
        {"op": "spatial.orientation", "clip_id": cid,
         "orientation": "tangent", "offset_deg": 90.0},
    ]
    _supdate(client, pid, tid, cid, ops)

    b = _binding(client, pid, tid, cid)
    assert b is not None
    assert b["mode"] == "distance"
    assert b["orientation"] == "tangent"
    assert b["orientation_offset_deg"] == 90.0
    got = sorted((k["frame"], k["value"], k["interp"])
                 for k in b["keys"])
    assert got == [(12, 0.0, "ease_in_out"), (84, 1.0, "ease_in_out")]


def test_editor_open_to_closed_update_bound_path(client):
    """Closing a bound path's geometry keeps the binding valid and
    evaluable across the wrap segment."""
    pid = make_project(client)["id"]
    tid, cid = _setup(client, pid)

    closed_geo = {
        "version": 1, "closed": True,
        "nodes": [{"id": "a", "x": 0.0, "y": 0.0},
                  {"id": "b", "x": 200.0, "y": 0.0},
                  {"id": "c", "x": 100.0, "y": 160.0}],
        "segments": [{"id": "s1", "kind": "linear"},
                     {"id": "s2", "kind": "linear"},
                     {"id": "s3", "kind": "linear"}]}
    path_id = _path_id(client, pid, "P")
    rev = _path_row(client, pid, path_id)["revision"]
    _pupdate(client, pid, path_id, geometry=closed_geo,
             expected_path_revision=rev)

    row = _path_row(client, pid, path_id)
    assert row["closed"] is True
    doc = S.parse_path_geometry(row["geometry"])
    # the whole loop evaluates — wrap segment included
    first = S.point_at(doc, 0.0, "parametric")
    last = S.point_at(doc, 1.0, "parametric")
    assert first == last  # closed loop: u=0 meets u=1
    mid = S.point_at(doc, 0.75, "parametric")
    assert mid[1] < 160.0


def test_editor_batch_and_geometry_limits(client):
    """Editor payload shapes hit the same canonical bounds."""
    pid = make_project(client)["id"]
    tid, cid = _setup(client, pid)

    # > BATCH_MAX_OPS refuses
    _supdate(client, pid, tid, cid,
             [{"op": "progress.set", "clip_id": cid,
               "frame": i, "value": 0.0}
              for i in range(SS.BATCH_MAX_OPS + 1)], expect=422)

    # > MAX_NODES refuses
    path_id = _path_id(client, pid, "P")
    rev = _path_row(client, pid, path_id)["revision"]
    _pupdate(client, pid, path_id, expected_path_revision=rev,
             geometry={
                 "version": 1, "closed": False,
                 "nodes": [{"id": f"n{i}", "x": float(i), "y": 0.0}
                           for i in range(S.MAX_NODES + 1)],
                 "segments": [{"id": f"s{i}", "kind": "linear"}
                              for i in range(S.MAX_NODES)]},
             expect=422)

    # a legal 3-op batch still commits
    _supdate(client, pid, tid, cid,
             [{"op": "progress.set", "clip_id": cid,
               "frame": 0, "value": 0.0},
              {"op": "progress.set", "clip_id": cid,
               "frame": 96, "value": 1.0},
              {"op": "spatial.mode", "clip_id": cid,
               "mode": "parametric"}])


def test_sequential_gesture_commits_keep_identity(client):
    """A run of gesture commits on one path keeps the row identity and
    bumps revision each time — bound clips never re-target."""
    pid = make_project(client)["id"]
    tid, cid = _setup(client, pid)
    path_id = _path_id(client, pid, "P")

    for i in range(3):
        rev = _path_row(client, pid, path_id)["revision"]
        _pupdate(client, pid, path_id, expected_path_revision=rev,
                 geometry=_geo(
                     nodes=[{"id": "a", "x": float(i * 10), "y": 0.0},
                            {"id": "b", "x": 100.0 + i * 10, "y": 0.0}]))

    row = _path_row(client, pid, path_id)
    assert row["id"] == path_id
    b = _binding(client, pid, tid, cid)
    assert b["path_id"] == path_id


def test_editor_workload_measurements(client, capsys):
    """Software-only workload measurements — reported, not benchmarked.

    Representative editor workloads: (a) canonical parse+validate of a
    MAX_NODES-size document, (b) governed full-doc updates (the
    gesture-commit shape), (c) a 64-op binding batch, (d) progress
    evaluation over the resulting keys. Wall-clock on the shared dev
    box — NOT a sustained or hardware-accelerated claim.
    """
    pid = make_project(client)["id"]
    tid, cid = _setup(client, pid)

    # (a) parse a 256-node / 256-segment closed cubic document
    n = S.MAX_NODES
    big = {
        "version": 1, "closed": True,
        "nodes": [{"id": f"n{i}", "x": float(500 + i % 500),
                   "y": float(300 + i % 300)} for i in range(n)],
        "segments": [{"id": f"s{i}", "kind": "cubic",
                      "c1": {"x": float(i), "y": float(i % 97)},
                      "c2": {"x": float(i + 1), "y": float(i % 89)}}
                     for i in range(n)]}
    t0 = time.perf_counter()
    doc = S.parse_path_geometry(big)
    parse_ms = (time.perf_counter() - t0) * 1000
    assert len(doc.nodes) == n and len(doc.segments) == n

    # (b) 12 sequential governed full-doc gesture updates
    path_id = _path_id(client, pid, "P")
    t0 = time.perf_counter()
    for i in range(12):
        rev = _path_row(client, pid, path_id)["revision"]
        _pupdate(client, pid, path_id, expected_path_revision=rev,
                 geometry=_geo(
                     nodes=[{"id": "a", "x": float(i), "y": 0.0},
                            {"id": "b", "x": 100.0 + i, "y": 0.0}]))
    update_ms = (time.perf_counter() - t0) * 1000

    # (c) one 64-op progress batch (the editor's bounded batch shape)
    ops = [{"op": "progress.set", "clip_id": cid,
            "frame": i, "frame_domain": "clip_local", "value": 0.5}
           for i in range(SS.BATCH_MAX_OPS)]
    t0 = time.perf_counter()
    _supdate(client, pid, tid, cid, ops)
    batch_ms = (time.perf_counter() - t0) * 1000
    assert len(_binding(client, pid, tid, cid)["keys"]) == SS.BATCH_MAX_OPS

    # (d) evaluate the bound progress channel at 1,024 sample frames
    sbind = _binding(client, pid, tid, cid)
    geo = S.parse_path_geometry(
        _path_row(client, pid, path_id)["geometry"])
    t0 = time.perf_counter()
    for f in range(1024):
        S.eval_binding(geo, sbind, f)
    eval_ms = (time.perf_counter() - t0) * 1000

    print("\nI2 workload (software-only, single dev box):")
    print(f"  parse+validate {n} nodes/{n} segs: {parse_ms:.1f} ms")
    print(f"  12 governed full-doc updates: {update_ms:.1f} ms "
          f"({update_ms / 12:.1f} ms/commit)")
    print(f"  64-op binding batch commit: {batch_ms:.1f} ms")
    print(f"  1,024 eval_binding samples (64 progress keys): "
          f"{eval_ms:.1f} ms ({eval_ms / 1024:.3f} ms/eval)")
    # Generous regression guards — catches pathological blowups, not
    # a performance SLA.
    assert parse_ms < 5_000 and update_ms < 30_000
    assert batch_ms < 30_000 and eval_ms < 30_000
