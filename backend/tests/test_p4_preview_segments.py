"""AVEP-P4 — rendered-segment interactive preview qualification.

Covers the previewsegment/v1 contract + deterministic fingerprint,
the admission/refusal matrix (interval bounds, visible-lane coverage,
unique-source window capacity, queue/pending-frames limits), the
content-addressed segment cache (publish, dedupe, staleness, missing
blob, refcounted clear), the serving routes' honest states, orphan
reconciliation, and real-ffmpeg E2E renders measured by decoded output
(frame counts, dims, fps, per-clip content identity).

Decoded assertions restate the expected values independently — frame
count = requested interval length, dims = the documented profile fit
of the source canvas, content = the synthetic fixture's own colors.
"""
import re
import shutil
import subprocess

import pytest

from app.db.models import (AssetFile, GenerationJob, PreviewSegment,
                           new_id)
from app.domain import preview as pvd
from app.domain.media import binaries, engine
from tests.conftest import make_project, wait_for_job
from tests.test_c4b_shot_generate import _commit, _preview
from tests.test_c5a_timeline import _detail, _insert, _tl
from tests.test_c5b_export import _cas_video, _synth


@pytest.fixture()
def dev_ffmpeg() -> str:
    if (which := shutil.which("ffmpeg")):
        return which
    tool = binaries.ffmpeg()
    if tool is not None:
        return tool["path"]
    pytest.skip("no ffmpeg available to synthesize fixtures")


@pytest.fixture()
def media_tools():
    if binaries.ffmpeg() is None or binaries.ffprobe() is None:
        pytest.skip("ffmpeg/ffprobe not resolvable")


# ── contract + fingerprint ──────────────────────────────────────────

CONTRACT_ARGS = dict(
    project_id="p1", timeline_id="t1", timeline_revision=3,
    edl_sha256="a" * 64, start_frame=0, end_frame=48,
    fps_num=24, fps_den=1, width=64, height=48, profile="p720",
    encoder="libx264", toolchain={"ffmpeg": {"version": "n9.0.2"}},
    media_sha256s=["b" * 64])


def test_contract_is_versioned_and_bounded():
    c = pvd.contract_for(**CONTRACT_ARGS)
    assert c["recipe"] == pvd.CONTRACT_RECIPE
    assert c["engine"] == pvd.ENGINE_CONTRACT == "i5render/v1"
    # video-only contract — the preview never carries audio
    assert c["audio_policy"] == "drop"
    assert c["timestamp_policy"] == "tl-frame-indexed"
    assert c["codec"] == "h264" and c["container"] == "mp4"


def test_fingerprint_deterministic_and_material():
    base = pvd.contract_for(**CONTRACT_ARGS)
    assert pvd.fingerprint(base) == pvd.fingerprint(
        pvd.contract_for(**CONTRACT_ARGS))
    # every material input changes the derivation key
    for field, value in (
            ("profile", "p540"), ("start_frame", 1), ("end_frame", 24),
            ("edl_sha256", "c" * 64), ("project_id", "p2"),
            ("timeline_id", "t2"), ("timeline_revision", 4),
            ("fps_num", 30), ("width", 128),
            ("media_sha256s", ["d" * 64])):
        changed = pvd.contract_for(
            **{**CONTRACT_ARGS, field: value})
        assert pvd.fingerprint(changed) != pvd.fingerprint(base), field


def test_profiles_and_default():
    assert pvd.DEFAULT_PROFILE == "p720"
    assert set(pvd.PROFILES) == {"p540", "p720", "p1080"}
    # never upscaled: a small canvas stays at its own geometry
    assert pvd.target_dims(64, 48, "p1080") == (64, 48)
    # a large canvas fits the profile box, aspect preserved
    w, h = pvd.target_dims(1920, 1080, "p540")
    assert (w, h) == (960, 540)
    w, h = pvd.target_dims(640, 480, "p540")
    assert h <= 540 and w % 2 == 0 and h % 2 == 0


# ── admission (finite refusal semantics) ────────────────────────────

def _clip(sha, start, out_frames=24, track="tr1"):
    return {"clip_id": f"c-{sha[:6]}", "track_id": track,
            "start_frames": start, "in_frame": 0,
            "out_frame": out_frames, "sha256": sha,
            "source": {"fps_num": 24, "fps_den": 1,
                       "width": 64, "height": 48}}


def _edl(clips, tracks=({"id": "tr1", "kind": "video",
                        "visible": True},)):
    return {"clips": clips, "tracks": list(tracks),
            "timebase": {"num": 24, "den": 1}}


def test_admission_accepts_covered_interval():
    assert pvd.admission(_edl([_clip("a" * 64, 0)]), 0, 24) == []


def test_admission_refuses_past_program_end():
    r = pvd.admission(_edl([_clip("a" * 64, 0)]), 0, 48)
    assert any("program end" in x for x in r)


def test_admission_refuses_uncovered_interval():
    r = pvd.admission(_edl([_clip("a" * 64, 0)]), 40, 60)
    assert any("no visible-lane" in x for x in r)
    r = pvd.admission(_edl([]), 0, 10)
    assert any("no visible-lane" in x for x in r)


def test_admission_refuses_overlong_interval():
    r = pvd.admission(
        _edl([_clip("a" * 64, 0, out_frames=600)]), 0,
        pvd.MAX_SEGMENT_FRAMES + 1)
    assert any("segment bound" in x for x in r)


def test_admission_refuses_too_many_sources_per_window():
    from app.domain import timeline_export as tx
    clips = [_clip(f"{i:064x}", 0) for i in range(tx.STAGE_MAX_INPUTS + 1)]
    r = pvd.admission(_edl(clips), 0, 24)
    assert any("stage capacity" in x for x in r)


def test_admission_ignores_audio_and_invisible_tracks():
    audio_only = _edl([_clip("a" * 64, 0, track="ta")],
                      tracks=[{"id": "ta", "kind": "audio",
                               "visible": True}])
    assert any("no visible-lane" in x
               for x in pvd.admission(audio_only, 0, 24))
    hidden = _edl([_clip("a" * 64, 0)],
                  tracks=[{"id": "tr1", "kind": "video",
                           "visible": False}])
    assert any("no visible-lane" in x
               for x in pvd.admission(hidden, 0, 24))


def test_admission_rejects_malformed_interval():
    assert pvd.admission(_edl([_clip("a" * 64, 0)]), -1, 10)
    assert pvd.admission(_edl([_clip("a" * 64, 0)]), 10, 10)
    assert pvd.admission(_edl([_clip("a" * 64, 0)]), 10, 5)
    assert pvd.admission(_edl([_clip("a" * 64, 0)]), 0.5, 10)


# ── command validation (approval-time refusal) ──────────────────────

def _project_tl(client):
    pid = make_project(client)["id"]
    return pid, _tl(client, pid)


def test_render_rejects_bad_profile(client):
    pid, t = _project_tl(client)
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": t["id"], "start_frame": 0, "end_frame": 24,
              "profile": "p4k"}, expect=422)


def test_render_rejects_inverted_and_overlong_interval(client):
    pid, t = _project_tl(client)
    for payload in (
            {"start_frame": 10, "end_frame": 10},
            {"start_frame": 10, "end_frame": 5},
            {"start_frame": 0, "end_frame": 513},
            {"start_frame": -1, "end_frame": 5}):
        _preview(client, pid, "timeline.preview.render",
                 {"timeline_id": t["id"], **payload}, expect=422)


def test_render_rejects_unknown_timeline(client):
    pid = make_project(client)["id"]
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": "nope", "start_frame": 0, "end_frame": 24},
             expect=404)


def test_render_rejects_uncovered_interval_at_approval(client, tmp_path,
                                                       dev_ffmpeg):
    """A validly-shaped interval no clip covers refuses at preview —
    the same reasons the job would apply, surfaced at approval."""
    pid, t = _project_tl(client)
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=1.0, rate=24)
    _insert(client, pid, t["id"], _cas_video(client, pid, src))
    # the program is 24 frames — [30, 40) covers nothing
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": t["id"], "start_frame": 30, "end_frame": 40},
             expect=422)
    # and past the program end
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": t["id"], "start_frame": 0, "end_frame": 40},
             expect=422)


def test_clear_no_segments_refuses_honestly(client):
    """Clearing a timeline with no recorded segments is an honest
    404 — 'nothing to clear', not a silent success."""
    pid, t = _project_tl(client)
    _commit(client, pid, "timeline.preview.clear",
            {"timeline_id": t["id"]}, expect=404)


def test_clear_unknown_segment_refuses(client):
    pid, t = _project_tl(client)
    _commit(client, pid, "timeline.preview.clear",
            {"timeline_id": t["id"], "segment_id": "nope"}, expect=404)


def test_queue_and_pending_frame_limits(client, monkeypatch, tmp_path,
                                        dev_ffmpeg):
    """A synthetic in-flight preview job trips both admission caps —
    409s, never silently queued."""
    pid, t = _project_tl(client)
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=1.0, rate=24)
    _insert(client, pid, t["id"], _cas_video(client, pid, src))
    with client.app.state.session_factory() as s:
        s.add(GenerationJob(
            id=new_id(), project_id=pid, adapter_id="ops.preview.render",
            kind="preview", status="queued",
            request_json={"start_frame": 0, "end_frame": 512},
            idempotency_key="p4-test-queued"))
        s.commit()
    monkeypatch.setattr(pvd, "MAX_QUEUED_JOBS", 1)
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": t["id"], "start_frame": 0, "end_frame": 24},
             expect=409)
    monkeypatch.setattr(pvd, "MAX_QUEUED_JOBS", 8)
    monkeypatch.setattr(pvd, "MAX_PENDING_FRAMES", 512)
    _preview(client, pid, "timeline.preview.render",
             {"timeline_id": t["id"], "start_frame": 0, "end_frame": 24},
             expect=409)


# ── serving routes — honest states without rendering ────────────────

def _segs_url(pid, tid):
    return f"/api/projects/{pid}/timelines/{tid}/preview-segments"


def test_segment_list_envelope(client):
    pid, t = _project_tl(client)
    r = client.get(_segs_url(pid, t["id"]))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["segments"] == []
    assert body["default_profile"] == "p720"
    assert set(body["profiles"]) == {"p540", "p720", "p1080"}
    assert body["max_segment_frames"] == pvd.MAX_SEGMENT_FRAMES
    assert body["edl_sha256"]  # staleness identity is served
    assert body["quota_bytes"] > 0 and body["used_bytes"] == 0


def test_segment_list_404s(client):
    pid, t = _project_tl(client)
    other = make_project(client, "Other")
    assert client.get(_segs_url(pid, "nope")).status_code == 404
    # project isolation — the other project can't see this timeline
    assert client.get(
        _segs_url(other["id"], t["id"])).status_code == 404
    assert client.get(
        _segs_url(pid, t["id"]) + "/nope/file").status_code == 404


def test_orphan_reconcile_marks_failed(client):
    """A 'generating' row whose job is gone (restart mid-render) is
    reconciled to an honest terminal state — never 'ready'."""
    pid, t = _project_tl(client)
    with client.app.state.session_factory() as s:
        s.add(PreviewSegment(
            id=new_id(), project_id=pid, timeline_id=t["id"],
            timeline_revision=t["revision"], edl_sha256="a" * 64,
            start_frame=0, end_frame=24, fps_num=24, fps_den=1,
            profile="p720", fingerprint="f1", status="generating"))
        s.commit()
        assert pvd.reconcile_orphans(s) == 1
        row = s.query(PreviewSegment).one()
        assert row.status == "failed"
        s.commit()
    # the list reports the honest state
    segs = client.get(_segs_url(pid, t["id"])).json()["segments"]
    assert segs[0]["status"] == "failed"
    assert segs[0]["file_url"] is None


# ── E2E: real ffmpeg renders, decoded measurement ───────────────────

def _synth2(ffmpeg, path, *, dur=1.0, size="64x48", rate=24,
            color="red"):
    """Solid-color plate — decoded pixel content is the independent
    measurement (red first half / blue second half of the program)."""
    import subprocess
    from app.domain import timeline_export as tx
    from app.domain.media import supervise
    enc = tx.h264_encoder(ffmpeg, supervise.run)
    r = subprocess.run(
        [ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i",
         f"color=c={color}:duration={dur}:size={size}:rate={rate}",
         "-c:v", enc, "-pix_fmt", "yuv420p", str(path)],
        capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return path


def _render(client, pid, tid, start, end, profile=None):
    payload = {"timeline_id": tid, "start_frame": start,
               "end_frame": end}
    if profile:
        payload["profile"] = profile
    p = _preview(client, pid, "timeline.preview.render", payload)
    rt = p["resolved_timeline"]
    r = _commit(client, pid, "timeline.preview.render",
                {**payload,
                 "expected_timeline": {"id": tid,
                                       "revision": rt["revision"]},
                 "expected_edl_sha": rt["edl_sha256"]})
    return wait_for_job(client, pid, r["job_id"], timeout=60)


def _seg(client, pid, tid, start=None):
    segs = client.get(_segs_url(pid, tid)).json()["segments"]
    if start is None:
        return segs[0]
    return next(s for s in segs if s["start_frame"] == start)


def _seg_blob_path(client, row):
    with client.app.state.session_factory() as s:
        af = s.get(AssetFile, row["segment_sha256"])
        assert af is not None
        return client.app.state.storage.file_path(s, af)


def _probe(path):
    meta = engine.probe(path)
    assert meta["ok"], meta.get("reason")
    return meta


def _frame(path, n):
    av = pytest.importorskip("av")
    with av.open(str(path)) as c:
        for i, f in enumerate(c.decode(video=0)):
            if i == n:
                return f.to_image().convert("RGB")
    raise AssertionError(f"decoded output has no frame {n}")


def _count_frames(path):
    av = pytest.importorskip("av")
    with av.open(str(path)) as c:
        return sum(1 for _ in c.decode(video=0))


def _setup_2clip(client, tmp_path, dev_ffmpeg, *, dur=1.0, rate=24):
    """[red 1s | blue 1s] sequential program at `rate` fps — the two
    clip identities are independently measurable in decoded output."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=rate, fps_den=1)
    for color in ("red", "blue"):
        src = _synth2(dev_ffmpeg, tmp_path / f"{color}.mp4", dur=dur,
                      rate=rate, color=color)
        _insert(client, pid, t["id"],
                _cas_video(client, pid, src, f"{color}.mp4"))
    return pid, t


@pytest.mark.usefixtures("media_tools")
def test_render_ready_servable_and_measured(client, dev_ffmpeg,
                                            tmp_path):
    """E2E: a bounded interval renders through the preview lane into a
    ready, servable CAS segment — frame count, dims and fps are the
    requested interval's, independently restated."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    job = _render(client, pid, t["id"], 0, 48, profile="p540")
    assert job["status"] == "succeeded", job.get("error")
    assert job["kind"] == "preview"  # preview lane, not export

    row = _seg(client, pid, t["id"], 0)
    assert row["status"] == "ready"
    assert row["start_frame"] == 0 and row["end_frame"] == 48
    assert row["profile"] == "p540"
    assert row["fingerprint"] and row["edl_sha256"]
    assert row["contract"]["recipe"] == "previewsegment/v1"
    assert row["contract"]["engine"] == "i5render/v1"
    assert row["contract"]["audio_policy"] == "drop"
    assert row["file_url"]

    blob = _seg_blob_path(client, row)
    meta = _probe(blob)
    # the source canvas (64x48) fits under the 540p box → unchanged;
    # frame identity = the 48-frame interval at the timeline rate
    assert meta["width"] == 64 and meta["height"] == 48
    assert _count_frames(blob) == 48
    assert int(round(meta.get("fps") or 0)) == 24

    # content: clip 1 (red) owns frames [0,24), clip 2 (blue) [24,48)
    f10 = _frame(blob, 10)
    f36 = _frame(blob, 36)
    assert f10.getpixel((32, 24))[0] > 150   # red plate
    assert f36.getpixel((32, 24))[2] > 150   # blue plate

    # the serving route returns the actual mp4 bytes as video/mp4
    r = client.get(
        f"/api/projects/{pid}/timelines/{t['id']}"
        f"/preview-segments/{row['id']}/file")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("video/mp4")
    assert len(r.content) == row["byte_size"] > 0
    # and the list reports honest usage
    body = client.get(_segs_url(pid, t["id"])).json()
    assert body["used_bytes"] == row["byte_size"]


@pytest.mark.usefixtures("media_tools")
def test_second_identical_request_dedupes(client, dev_ffmpeg, tmp_path):
    """Same timeline + interval + profile → same fingerprint → the
    existing lifecycle row is reused (upsert), not duplicated."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    j1 = _render(client, pid, t["id"], 0, 48)
    assert j1["status"] == "succeeded"
    j2 = _render(client, pid, t["id"], 0, 48)
    assert j2["status"] == "succeeded"
    segs = client.get(_segs_url(pid, t["id"])).json()["segments"]
    assert len(segs) == 1 and segs[0]["status"] == "ready"


@pytest.mark.usefixtures("media_tools")
def test_timeline_edit_marks_stale_and_refuses(client, dev_ffmpeg,
                                               tmp_path):
    """Whole-EDL invalidation: a committed edit after the render makes
    the pinned sha diverge — the row is served 'stale' and its file
    refuses 409 (never substituted)."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    assert _render(client, pid, t["id"], 0, 48)["status"] == "succeeded"
    row = _seg(client, pid, t["id"], 0)
    assert row["status"] == "ready"
    # a committed clip insert changes the EDL sha
    src = _synth2(dev_ffmpeg, tmp_path / "green.mp4", color="green")
    _insert(client, pid, t["id"], _cas_video(client, pid, src))
    row2 = _seg(client, pid, t["id"], 0)
    assert row2["status"] == "stale"
    assert row2["file_url"] is None
    assert client.get(
        f"/api/projects/{pid}/timelines/{t['id']}"
        f"/preview-segments/{row['id']}/file").status_code == 409


@pytest.mark.usefixtures("media_tools")
def test_clear_deletes_rows_and_unrefereferenced_blob(client, dev_ffmpeg,
                                                      tmp_path):
    """Governed clear removes the lifecycle row AND the CAS blob it
    uniquely referenced — derived media only."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    assert _render(client, pid, t["id"], 0, 48)["status"] == "succeeded"
    row = _seg(client, pid, t["id"], 0)
    blob = _seg_blob_path(client, row)
    assert blob.exists()
    _commit(client, pid, "timeline.preview.clear",
            {"timeline_id": t["id"]})
    assert client.get(_segs_url(pid, t["id"])) \
        .json()["segments"] == []
    assert not blob.exists()
    with client.app.state.session_factory() as s:
        assert s.get(AssetFile, row["segment_sha256"]) is None


@pytest.mark.usefixtures("media_tools")
def test_clear_one_segment_keeps_others(client, dev_ffmpeg, tmp_path):
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    for s, e in ((0, 24), (24, 48)):
        assert _render(client, pid, t["id"], s, e)["status"] \
            == "succeeded"
    first = _seg(client, pid, t["id"], 0)
    _commit(client, pid, "timeline.preview.clear",
            {"timeline_id": t["id"], "segment_id": first["id"]})
    segs = client.get(_segs_url(pid, t["id"])).json()["segments"]
    assert [s["start_frame"] for s in segs] == [24]
    assert segs[0]["status"] == "ready"


@pytest.mark.usefixtures("media_tools")
def test_missing_blob_is_served_honestly(client, dev_ffmpeg, tmp_path):
    """Delete the blob on disk behind the row's back → the list reports
    'missing' (not 'ready') and the file route refuses 404."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    assert _render(client, pid, t["id"], 0, 48)["status"] == "succeeded"
    row = _seg(client, pid, t["id"], 0)
    _seg_blob_path(client, row).unlink()
    row2 = _seg(client, pid, t["id"], 0)
    assert row2["status"] == "missing"
    assert row2["file_url"] is None
    assert client.get(
        f"/api/projects/{pid}/timelines/{t['id']}"
        f"/preview-segments/{row['id']}/file").status_code == 404


@pytest.mark.usefixtures("media_tools")
def test_segment_boundary_global_frame_continuity(client, dev_ffmpeg,
                                                  tmp_path):
    """Two adjacent segments cover [0,24)+[24,48): each holds exactly
    its own interval's decoded frames — segment frame 0 of the second
    is global frame 24 (blue), never a re-run of frame 0."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    for s, e in ((0, 24), (24, 48)):
        assert _render(client, pid, t["id"], s, e)["status"] \
            == "succeeded"
    a = _seg_blob_path(client, _seg(client, pid, t["id"], 0))
    b = _seg_blob_path(client, _seg(client, pid, t["id"], 24))
    assert _count_frames(a) == 24 and _count_frames(b) == 24
    # absolute-frame identity: last frame of A is red, first of B blue
    assert _frame(a, 23).getpixel((32, 24))[0] > 150
    assert _frame(b, 0).getpixel((32, 24))[2] > 150


@pytest.mark.usefixtures("media_tools")
def test_decoded_spatial_camera_follow_and_cut(client, dev_ffmpeg,
                                               tmp_path):
    """Absolute-domain engine evaluation on a mid-program interval.

    Fixture (30 fps, 60 frames, two shots):
      s0 [0,30): marker on a linear spatial path (0,0)→(60,40),
         progress 0→1 over its 30 clip-local frames; camera zoom 1.0.
      s1 [30,60): marker on an authored pos_x ramp −60→+60; camera
         zoom 1.5 with a lag-8 follow on the marker.

    Segment [15,45) is decoded; expected centroids are the path/ramp
    formulas restated independently — a rebase (segment-local frame 0
    treated as global 0) is distinguishable by ~80 px on the spatial
    leg and ~50 px on the follow leg.
    """
    from tests.test_avep3_i1_spatial import (_mkpath, _path_id,
                                            _supdate)
    from tests.test_avep3_i3_camera import (_assign, _cam_id, _mkcam,
                                            _spec, _static)
    from tests.test_avep3_i4_camera_follow import (_mkfollow,
                                                  _target_spec)
    from tests.test_avep3_i5_qm_render import (_marker_at,
                                              _marker_src,
                                              _mk_marker_clip,
                                              _scene_src)
    from tests.test_c4b_shot_generate import _scene, _shot
    from tests.test_n1a_tracks import _track

    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30, fps_den=1)
    v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
    v2 = _track(client, pid, t["id"], kind="video", name="V2")
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")

    sc0 = _scene(client, pid, "P0")["scene"]
    sh0 = _shot(client, pid, sc0["id"], "p0")["shot"]
    sc1 = _scene(client, pid, "P1")["scene"]
    sh1 = _shot(client, pid, sc1["id"], "p1")["shot"]
    _insert(client, pid, t["id"], scene, track_id=v1,
            start_frames=0, in_frame=0, out_frame=30,
            shot_id=sh0["id"], scene_id=sc0["id"])
    _insert(client, pid, t["id"], scene, track_id=v1,
            start_frames=30, in_frame=30, out_frame=60,
            shot_id=sh1["id"], scene_id=sc1["id"],
            allow_duplicate=True)

    # s0: spatial LIN marker — comp center offset (−40,−10) +
    # path delta (60u, 40u) at progress u = cf/29.
    _mkpath(client, pid, name="PL", geo={
        "version": 1, "closed": False,
        "nodes": [{"id": "a", "x": 0.0, "y": 0.0},
                  {"id": "b", "x": 60.0, "y": 40.0}],
        "segments": [{"id": "s", "kind": "linear"}]})
    m0 = _mk_marker_clip(
        client, pid, t["id"], v2, mark, start=0, frames=30,
        pos_x={"static": -40.0}, pos_y={"static": -10.0},
        path_id=_path_id(client, pid, "PL"),
        shot_id=sh0["id"], scene_id=sc0["id"])
    _supdate(client, pid, t["id"], m0, [
        {"op": "spatial.enable", "clip_id": m0, "enabled": True},
        {"op": "progress.set", "clip_id": m0, "frame": 0,
         "value": 0.0},
        {"op": "progress.set", "clip_id": m0, "frame": 29,
         "value": 1.0}])

    # s1: marker on authored pos_x ramp −60→+60 (v = 120/29 px/f);
    # follow lag=8 → the camera frames the marker as it was 8
    # GLOBAL frames earlier (history-dependent).
    m1 = _mk_marker_clip(
        client, pid, t["id"], v2, mark, start=30, frames=30,
        in_frame=30,
        pos_x={"keys": [{"frame": 0, "value": -60.0,
                         "interp": "linear"},
                        {"frame": 29, "value": 60.0,
                         "interp": "linear"}]},
        shot_id=sh1["id"], scene_id=sc1["id"])
    _mkcam(client, pid, "C0", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "C0"),
            shot_id=sh0["id"])
    _mkcam(client, pid, "C1", spec=_spec(zoom=_static(1.5)),
           enabled=True)
    c1 = _cam_id(client, pid, "C1")
    _assign(client, pid, t["id"], c1, shot_id=sh1["id"])
    _mkfollow(client, pid, c1, spec=_target_spec(
        m1, mode="lag", fallback="hold",
        temporal={"lead_frames": 0, "lag_frames": 8}), enabled=True)

    job = _render(client, pid, t["id"], 15, 45, profile="p540")
    assert job["status"] == "succeeded", job.get("error")
    blob = _seg_blob_path(client, _seg(client, pid, t["id"], 15))
    meta = _probe(blob)
    assert meta["width"] == 160 and meta["height"] == 120
    assert _count_frames(blob) == 30

    TOL = 7.0
    # spatial leg — global frame g = 15+k, u = g/29 → expected
    # marker center (40 + 60u, 50 + 40u); zoom 1.0 leaves comp
    # coords unchanged.
    for k in (0, 7, 14):
        g = 15 + k
        ex, ey = 40.0 + 60.0 * g / 29, 50.0 + 40.0 * g / 29
        b = _marker_at(_frame(blob, k))
        assert b is not None, f"seg frame {k}: no marker"
        assert abs(b[0] - ex) <= TOL and abs(b[1] - ey) <= TOL, (
            f"spatial seg {k} (global {g}): centroid {b[:2]} vs "
            f"({ex:.1f},{ey:.1f})")
    # follow leg — marker comp pos_x = 80 + (−60 + 120·cf/29) with
    # cf = g−30; lag-8 camera centers on pos(g−8): the marker lands
    # Δx = 120·8/29 ≈ 33.1 comp-px right of center, × zoom 1.5 →
    # ≈ (129.7, 60) in output. The lagged target resolves only for
    # g−8 ≥ 30 (the marker clip starts at 30) → k ≥ 23. A rebase
    # would pin it near center.
    lag_dx = 120.0 * 8 / 29
    for k in (24, 27, 29):
        b = _marker_at(_frame(blob, k))
        assert b is not None, f"seg frame {k}: no marker"
        ex = 80.0 + lag_dx * 1.5
        assert abs(b[0] - ex) <= TOL and abs(b[1] - 60.0) <= TOL, (
            f"follow seg {k} (global {15 + k}): centroid {b[:2]} "
            f"vs ({ex:.1f},60.0)")
    # the camera cut at global 30 is real: the marker bbox scales
    # from ~40×30 (z=1.0, k=14) to ~60×45 (z=1.5, k=29).
    b0 = _marker_at(_frame(blob, 14))
    b1 = _marker_at(_frame(blob, 29))
    assert b0 and b1 and b1[2] > b0[2] + 5 and b1[3] > b0[3] + 3, (
        f"camera cut: bbox {b0[2:4]} → {b1[2:4]}")


@pytest.mark.usefixtures("media_tools")
def test_fractional_rate_segment(client, dev_ffmpeg, tmp_path):
    """Rational-rate mapping: a 30000/1001 program renders a segment
    at the same cadence — decoded fps ≈ 29.97, frame count exact."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30000, fps_den=1001)
    src = _synth2(dev_ffmpeg, tmp_path / "f.mp4", dur=2.0,
                  rate="30000/1001", color="red")
    _insert(client, pid, t["id"], _cas_video(client, pid, src))
    job = _render(client, pid, t["id"], 0, 45, profile="p540")
    assert job["status"] == "succeeded", job.get("error")
    blob = _seg_blob_path(client, _seg(client, pid, t["id"], 0))
    meta = _probe(blob)
    assert abs((meta.get("fps") or 0) - 30000 / 1001) < 0.1, meta
    assert _count_frames(blob) == 45


@pytest.mark.usefixtures("media_tools")
def test_render_uses_source_not_proxy(client, dev_ffmpeg, tmp_path):
    """A clip that owns a generated proxy still renders its segment
    from the authoritative source — proxies never feed the preview
    engine (frame identity + dims are the source's)."""
    pid = make_project(client)["id"]
    t = _tl(client, pid)
    src = _synth2(dev_ffmpeg, tmp_path / "s.mp4", dur=1.0, rate=24,
                  color="red")
    asset = _cas_video(client, pid, src)
    _insert(client, pid, t["id"], asset)
    gen = _commit(client, pid, "asset.proxy.generate",
                  {"asset_id": asset["id"], "profile": "p540"})
    assert wait_for_job(client, pid, gen["job_id"],
                        timeout=60)["status"] == "succeeded"
    job = _render(client, pid, t["id"], 0, 24, profile="p540")
    assert job["status"] == "succeeded", job.get("error")
    blob = _seg_blob_path(client, _seg(client, pid, t["id"], 0))
    meta = _probe(blob)
    assert meta["width"] == 64 and meta["height"] == 48
    assert _count_frames(blob) == 24
    assert _frame(blob, 10).getpixel((32, 24))[0] > 150


@pytest.mark.usefixtures("media_tools")
def test_cancelled_job_leaves_no_ready_row(client, dev_ffmpeg,
                                         tmp_path):
    """A cancel lands the job terminal and the row never publishes —
    startup reconcile marks the orphan honestly (stale), so a
    cancelled render is never mistaken for usable coverage."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg, dur=4.0)
    payload = {"timeline_id": t["id"], "start_frame": 0, "end_frame": 96}
    p = _preview(client, pid, "timeline.preview.render", payload)
    rt = p["resolved_timeline"]
    r = _commit(client, pid, "timeline.preview.render",
                {**payload,
                 "expected_timeline": {"id": t["id"],
                                       "revision": rt["revision"]},
                 "expected_edl_sha": rt["edl_sha256"]})
    client.post(f"/api/jobs/{r['job_id']}/cancel")
    job = wait_for_job(client, pid, r["job_id"], timeout=60)
    assert job["status"] == "cancelled"
    with client.app.state.session_factory() as s:
        pvd.reconcile_orphans(s)
        s.commit()
    segs = client.get(_segs_url(pid, t["id"])).json()["segments"]
    assert all(s["status"] != "ready" for s in segs)
    assert not any(s["file_url"] for s in segs)


@pytest.mark.usefixtures("media_tools")
def test_corrupted_blob_is_refused_and_reported_missing(client,
                                                      dev_ffmpeg,
                                                      tmp_path):
    """Foreign bytes under the CAS address: content verification fails
    — the list reports 'missing' (file_url withheld) and the file
    route refuses 409. Corrupt bytes are never served as the segment."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    assert _render(client, pid, t["id"], 0, 48)["status"] == "succeeded"
    row = _seg(client, pid, t["id"], 0)
    blob = _seg_blob_path(client, row)
    blob.write_bytes(b"\x00" * 7 + blob.read_bytes()[7:])
    row2 = _seg(client, pid, t["id"], 0)
    assert row2["status"] == "missing"
    assert row2["file_url"] is None
    assert client.get(
        f"/api/projects/{pid}/timelines/{t['id']}"
        f"/preview-segments/{row['id']}/file").status_code == 409


@pytest.mark.usefixtures("media_tools")
def test_project_delete_preserves_shared_segment_blob(client,
                                                      dev_ffmpeg,
                                                      tmp_path):
    """Cross-project CAS dedupe: a blob still referenced by ANOTHER
    project's segment row must survive the deleted project's orphan
    sweep — reference counting spans every lifecycle row kind."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    assert _render(client, pid, t["id"], 0, 48)["status"] == "succeeded"
    row = _seg(client, pid, t["id"], 0)
    sha = row["segment_sha256"]
    blob = _seg_blob_path(client, row)
    assert blob.exists()

    pid2 = make_project(client, name="survivor")["id"]
    t2 = _tl(client, pid2)
    with client.app.state.session_factory() as s:
        s.add(PreviewSegment(
            project_id=pid2, timeline_id=t2["id"], timeline_revision=1,
            edl_sha256="e" * 64, start_frame=0, end_frame=48,
            fps_num=24, fps_den=1, profile="p540",
            fingerprint="f" * 64, contract_json={}, status="ready",
            segment_sha256=sha, byte_size=row["byte_size"],
            media_json={}))
        s.commit()

    _commit(client, pid, "project.delete", {"confirm_name": "Test Project"})
    assert blob.exists()
    with client.app.state.session_factory() as s:
        assert s.get(AssetFile, sha) is not None


@pytest.mark.usefixtures("media_tools")
def test_render_request_size_bound_enforced(client, dev_ffmpeg,
                                            monkeypatch, tmp_path):
    """The declared request-payload bound is enforced at commit: a
    request whose serialized EDL+contract exceeds it refuses honestly
    instead of queueing an unbounded job."""
    pid, t = _setup_2clip(client, tmp_path, dev_ffmpeg)
    monkeypatch.setattr(pvd, "MAX_REQUEST_BYTES", 512)
    payload = {"timeline_id": t["id"], "start_frame": 0, "end_frame": 24}
    p = _preview(client, pid, "timeline.preview.render", payload)
    rt = p["resolved_timeline"]
    r = _commit(client, pid, "timeline.preview.render",
                {**payload,
                 "expected_timeline": {"id": t["id"],
                                       "revision": rt["revision"]},
                 "expected_edl_sha": rt["edl_sha256"]},
                expect=422)
    assert "bound" in r.json()["detail"]


@pytest.mark.usefixtures("media_tools")
def test_p1080_profile_fit_and_cache_separation(client, dev_ffmpeg,
                                                tmp_path):
    """p1080: aspect-preserved fit inside the 1920×1080 box, even
    rounding, never upscaled — and the same interval at two profiles
    is two distinct cache rows (a p540 row never substitutes for a
    p1080 request)."""
    pid = make_project(client)["id"]
    t = _tl(client, pid)
    # 2560×1440 source: the 1080p box bounds it to exactly 1920×1080
    src = _synth2(dev_ffmpeg, tmp_path / "hi.mp4", dur=1.0, rate=24,
                  size="2560x1440", color="red")
    _insert(client, pid, t["id"], _cas_video(client, pid, src, "hi.mp4"))
    job = _render(client, pid, t["id"], 0, 24, profile="p1080")
    assert job["status"] == "succeeded", job.get("error")
    blob = _seg_blob_path(client, _seg(client, pid, t["id"], 0))
    meta = _probe(blob)
    assert meta["width"] == 1920 and meta["height"] == 1080
    assert meta["width"] <= pvd.MAX_WIDTH \
        and meta["height"] <= pvd.MAX_HEIGHT
    assert _count_frames(blob) == 24

    # small source at p1080 → source dims (never upscaled); the same
    # interval at p540 is a second row — profiles never substitute
    pid2, t2 = _setup_2clip(client, tmp_path, dev_ffmpeg)
    for prof in ("p540", "p1080"):
        j = _render(client, pid2, t2["id"], 0, 48, profile=prof)
        assert j["status"] == "succeeded", j.get("error")
    segs = client.get(_segs_url(pid2, t2["id"])).json()["segments"]
    assert len(segs) == 2
    by_prof = {s["profile"]: s for s in segs}
    assert by_prof["p540"]["fingerprint"] \
        != by_prof["p1080"]["fingerprint"]
    assert by_prof["p540"]["file_url"] != by_prof["p1080"]["file_url"]
    assert _probe(_seg_blob_path(client, by_prof["p1080"]))["width"] \
        == 64


def _synth_av(ffmpeg, path, *, rate=24):
    """2 s @ `rate` A/V fixture: red [0,16) green [16,32) blue [32,48)
    frames + 440 Hz beeps gated to exactly the two switch instants —
    audio and visual event times are independently measurable."""
    from app.domain import timeline_export as tx
    from app.domain.media import supervise
    enc = tx.h264_encoder(ffmpeg, supervise.run)
    t1, t2 = 16 / rate, 32 / rate
    r = subprocess.run(
        [ffmpeg, "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=c=red:s=64x48:r={rate}",
         "-f", "lavfi", "-i", f"color=c=green:s=64x48:r={rate}",
         "-f", "lavfi", "-i", f"color=c=blue:s=64x48:r={rate}",
         "-f", "lavfi", "-i",
         ("aevalsrc=exprs='sin(440*2*PI*t)*"
          f"(between(t,{t1},{t1 + 0.08})+between(t,{t2},{t2 + 0.08}))'"
          ":sample_rate=48000:duration=2"),
         "-filter_complex",
         ("[0:v]trim=end_frame=16,setpts=PTS-STARTPTS[a];"
          "[1:v]trim=end_frame=16,setpts=PTS-STARTPTS[b];"
          "[2:v]trim=end_frame=16,setpts=PTS-STARTPTS[c];"
          "[a][b][c]concat=n=3:v=1[v]"),
         "-map", "[v]", "-map", "3:a",
         "-c:v", enc, "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le",
         "-shortest", str(path)],
        check=False, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    return path


def _beep_onsets(ffmpeg, path, *, noise="-35dB", d=0.03):
    """Decoded-audio event times: silence_end instants of a
    silencedetect pass over the real decoded stream."""
    r = subprocess.run(
        [ffmpeg, "-v", "info", "-i", str(path),
         "-af", f"silencedetect=noise={noise}:d={d}",
         "-f", "null", "-"],
        check=False, capture_output=True, text=True, timeout=60)
    return [float(m.group(1)) for m in
            re.finditer(r"silence_end: ([0-9.]+)", r.stderr)]


def _dominant(img):
    r, g, b = img.convert("RGB").resize((1, 1)).getpixel((0, 0))
    return max((r, "r"), (g, "g"), (b, "b"))[1]


def _transitions(path):
    """Decoded visual-event frames: indices where the dominant color
    changes — independently measured from decoded pixels."""
    av = pytest.importorskip("av")
    out = []
    prev = None
    with av.open(str(path)) as c:
        for i, f in enumerate(c.decode(video=0)):
            dom = _dominant(f.to_image())
            if prev is not None and dom != prev:
                out.append(i)
            prev = dom
    return out


@pytest.mark.usefixtures("media_tools")
def test_decoded_audio_visual_sync(client, dev_ffmpeg, tmp_path):
    """Measured A/V correspondence: audio beeps authored at the two
    color switches are detected in the DECODED source audio; the same
    switches are detected in the DECODED segment at identical global
    frames — and the segment carries NO audio stream (the source's
    audio clock stays the only clock, so no duplicate playback can
    exist)."""
    rate = 24
    src = _synth_av(dev_ffmpeg, tmp_path / "av.mp4", rate=rate)

    # decoded audio events land on the authored frame times
    onsets = _beep_onsets(dev_ffmpeg, src)
    assert len(onsets) >= 2, onsets  # the two gated regions detected
    assert abs(onsets[0] - 16 / rate) < 0.06, onsets
    assert abs(onsets[1] - 32 / rate) < 0.06, onsets

    # decoded video events land on the authored frames
    assert _transitions(src) == [16, 32]

    # decoded audio-event time vs decoded visual-event frame time:
    # per-event deviation within the detection slack
    for onset, frame in zip(onsets[:2], (16, 32)):
        assert abs(onset - frame / rate) < 0.06

    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=rate, fps_den=1)
    _insert(client, pid, t["id"], _cas_video(client, pid, src, "av.mp4"))
    job = _render(client, pid, t["id"], 8, 40)
    assert job["status"] == "succeeded", job.get("error")

    blob = _seg_blob_path(client, _seg(client, pid, t["id"], 8))
    meta = _probe(blob)
    # the segment is video-only — no secondary audio clock can exist
    assert meta["audio_streams"] == 0
    # the two decoded transitions land at segment-local 8 and 24 →
    # global 16 and 32 — identical to the source's authored events
    assert _transitions(blob) == [8, 24]
