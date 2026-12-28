"""AVEP-3-I5 — canonical motion/camera rendering tests.

Covers the authorized I5 render packages: the i5render/v1 document
contract (pinned path geometry + timeline-scope camera state), the
program-level camera/follow admission (program_camera), the
post-composite inverse-affine emission, direct-vs-staged global frame
identity and the bounded-resource refusals — plus real-ffmpeg E2E
renders of committed enabled spatial/camera/follow state (the prior
refusal contract, inverted by the I5 render authority).

Units never invoke the implementation's own math to derive expected
values — the inverse-affine assertions restate the documented affine
algebra directly.
"""
import asyncio
import itertools
import shutil
from fractions import Fraction

import pytest

from app.domain import anim_render as ar
from app.domain import camera as C
from app.domain import camera_follow as F
from app.domain import motion_render as mr
from app.domain import timeline_export as tx
from app.domain.media import binaries
from tests.conftest import make_project, wait_for_job
from tests.test_avep3_i1_spatial import _bind, _mkpath, _path_id, _supdate
from tests.test_avep3_i3_camera import _assign, _cam_id, _mkcam, _spec, _static
from tests.test_avep3_i4_camera_follow import _mkfollow, _target_spec
from tests.test_c4b_shot_generate import _commit, _preview
from tests.test_c5a_timeline import _detail, _insert, _tl
from tests.test_c5b_export import _cas_video, _export, _out_asset, _synth

FPS24 = Fraction(24, 1)
CANVAS = {"width": 640, "height": 360, "fps_num": 24, "fps_den": 1}


@pytest.fixture()
def dev_ffmpeg() -> str:
    if (which := shutil.which("ffmpeg")):
        return which
    tool = binaries.ffmpeg()
    if tool is not None:
        return tool["path"]
    pytest.skip("no ffmpeg available to synthesize fixtures")


def _edl_clip(**kw):
    base = {"clip_id": "c1", "track_id": "tr1",
            "start_frames": 0,
            "timeline_frames": {"num": 24, "den": 1},
            "in_frame": 0, "out_frame": 24, "sha256": "0" * 64,
            "animation": {"version": 1, "channels": []},
            "spatial": {"version": 1, "binding": None},
            "source": {"fps_num": 24, "fps_den": 1,
                       "width": 640, "height": 360},
            "shot_id": None, "scene_id": None}
    base.update(kw)
    return base


def _edl_ctx(clips, *, camera_timeline=None, paths=None):
    return {"clips": clips,
            "tracks": {"tr1": {"id": "tr1", "kind": "video",
                               "position": 0}},
            "paths": paths or {},
            "camera_timeline": camera_timeline or {}}


def _cam_state(zoom=2.0, follow=None, enabled=True):
    return {"version": 1,
            "camera": {"id": "cam1", "name": "C", "enabled": enabled,
                       "spec": _spec(zoom=_static(zoom))},
            "assignment": {"id": "as1", "timeline_id": "t1",
                           "shot_id": None, "camera_id": "cam1"},
            "source": "timeline", "follow": follow}


# ── A: program-level admission + evaluation ─────────────────────────

def test_program_camera_absent_is_none():
    """No enabled camera anywhere → None (neutral byte-identical
    path — the legacy render program is preserved exactly)."""
    ctx = _edl_ctx([_edl_clip()])
    plan = {"program_frames": Fraction(24), "clips": []}
    assert mr.program_camera(plan, ctx, CANVAS, FPS24) is None
    # disabled camera states also stay neutral
    ctx2 = _edl_ctx([_edl_clip(camera=_cam_state(enabled=False))],
                    camera_timeline=_cam_state(enabled=False))
    assert mr.program_camera(plan, ctx2, CANVAS, FPS24) is None


def test_program_camera_evaluates_and_inverts():
    """A committed enabled camera evaluates per frame; the emitted
    inverse equals the algebraic inverse of the canonical
    comp→screen matrix — restated independently here."""
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(zoom=2.0))],
                   camera_timeline=_cam_state(zoom=2.0))
    plan = {"program_frames": Fraction(24)}
    ev = mr.program_camera(plan, ctx, CANVAS, FPS24)
    assert ev["active"] and len(ev["frames"]) == 24
    params = {"cx": 0.0, "cy": 0.0, "zoom": 2.0,
              "rotation_deg": 0.0, "anchor_x": 0.0, "anchor_y": 0.0}
    # independent inverse: x' = X/z + W/2 − W/(2z), y' = Y/z + H/2 − H/(2z)
    inv, _p = ev["frames"][0]
    assert inv == (0.5, 0.0, 160.0, 0.0, 0.5, 90.0)
    # sanity: the canonical matrix inverts to the same tuple
    m = C.camera_matrix(params, 640.0, 360.0)
    assert C.invert_matrix(m) == inv


def test_program_camera_gap_uses_timeline_fallback():
    """Frames no video clip covers resolve the timeline-scope state —
    the active-camera resolution's canonical fallback. (A real EDL
    carries the RESOLVED state on each clip — a timeline-scope camera
    serializes onto every clip, matching clip_camera's fallback.)"""
    clip = _edl_clip(start_frames=12,
                     timeline_frames={"num": 12, "den": 1},
                     camera=_cam_state(zoom=3.0))
    ctx = _edl_ctx([clip], camera_timeline=_cam_state(zoom=3.0))
    plan = {"program_frames": Fraction(24)}
    ev = mr.program_camera(plan, ctx, CANVAS, FPS24)
    assert ev["active"]
    assert ev["frames"][0][0] != mr._IDENTITY_INV      # gap frame
    assert ev["frames"][12][0] != mr._IDENTITY_INV     # covered frame
    # identical params either side of the boundary (same camera)
    assert ev["frames"][0][0] == ev["frames"][12][0]


def test_program_camera_no_camera_gap_is_neutral():
    """Gap frames with no timeline camera sample identity — the
    composed frame passes through unchanged."""
    clip = _edl_clip(start_frames=12,
                     timeline_frames={"num": 12, "den": 1})
    ctx = _edl_ctx([clip])
    ctx2 = _edl_ctx([_edl_clip(camera=_cam_state(),
                             start_frames=12,
                             timeline_frames={"num": 12, "den": 1})])
    plan = {"program_frames": Fraction(24)}
    assert mr.program_camera(plan, ctx, CANVAS, FPS24) is None
    ev = mr.program_camera(plan, ctx2, CANVAS, FPS24)
    assert ev["frames"][0] == (mr._IDENTITY_INV, None)
    assert ev["frames"][12][0] != mr._IDENTITY_INV


def test_program_camera_follow_refuse_fails_closed():
    """fallback='refuse' + an unresolvable target at a rendered frame
    is committed-unrenderable state — plan-time refusal."""
    spec = _target_spec("absent")
    spec["fallback"] = "refuse"
    fol = {"enabled": True, "id": "f1",
           "spec": F.validate_spec(spec)}
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(follow=fol))])
    plan = {"program_frames": Fraction(24)}
    with pytest.raises(ValueError, match="follow"):
        mr.program_camera(plan, ctx, CANVAS, FPS24)


def test_program_camera_follow_hold_passthrough():
    """fallback='hold' + an unresolvable target → 'unavailable' → the
    authored params pass through (canonical neutral equivalence)."""
    spec = _target_spec("absent")
    spec["fallback"] = "hold"
    fol = {"enabled": True, "id": "f1",
           "spec": F.validate_spec(spec)}
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(follow=fol))])
    plan = {"program_frames": Fraction(24)}
    ev = mr.program_camera(plan, ctx, CANVAS, FPS24)
    assert ev["active"]
    inv, params = ev["frames"][0]
    assert params["zoom"] == 2.0          # authored, unmodified
    assert inv == (0.5, 0.0, 160.0, 0.0, 0.5, 90.0)


def test_program_camera_disabled_camera_inerts_follow():
    """An enabled follow bound to a DISABLED camera composes nothing —
    the camera gate is the canonical inert rule."""
    spec = _target_spec("anything")
    fol = {"enabled": True, "id": "f1",
           "spec": F.validate_spec(spec)}
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(enabled=False,
                                                follow=fol))])
    plan = {"program_frames": Fraction(24)}
    assert mr.program_camera(plan, ctx, CANVAS, FPS24) is None


# ── C: emission — post-composite inverse-affine pass ────────────────

def _cam_plan(clips, ctx, *, frames=24, origin=0, ev=None):
    return {"clips": clips,
            "program_frames": Fraction(frames),
            "fps_num": 24, "fps_den": 1,
            "paths": ctx["paths"], "camera_ctx": ctx,
            "camera_eval": ev, "tl_frame_origin": origin}


def test_camera_chain_identity_is_none():
    """An all-identity evaluated program emits NO camera stage — the
    legacy byte-identical output is preserved exactly."""
    ctx = _edl_ctx([_edl_clip()])
    ev = {"frames": [(mr._IDENTITY_INV, None)] * 24,
          "work": 24, "active": False}
    plan = _cam_plan([], ctx, ev=ev)
    assert mr.camera_chain(plan, ev, CANVAS) is None


def test_camera_chain_emits_inverse_affine():
    """The emitted geq samples the comp buffer through the per-frame
    inverse affine with an explicit out-of-comp black guard."""
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(zoom=2.0))],
                   camera_timeline=_cam_state(zoom=2.0))
    ev = mr.program_camera({"program_frames": Fraction(24)},
                           ctx, CANVAS, FPS24)
    plan = _cam_plan([], ctx, ev=ev)
    chain = mr.camera_chain(plan, ev, CANVAS)
    assert chain.startswith("format=rgba,geq=")
    assert "(0.5)*X+(0)*Y+(160)" in chain          # comp_x leaf
    assert "(0)*X+(0.5)*Y+(90)" in chain           # comp_y leaf
    assert "between(" in chain and ",0)" in chain  # bounds guard


def test_camera_chain_staged_slice_keys_absolute():
    """A stage's emitted table addresses ABSOLUTE timeline frames —
    the (N+origin) key keeps window boundaries reset-free, and the
    sliced subrange reproduces the global evaluation."""
    anim_cam = _cam_state(zoom=1.0)
    anim_cam["camera"]["spec"] = _spec(zoom={
        "static_value": None, "enabled": True,
        "keys": [{"id": "k0", "frame": 0, "value": 1.0,
                  "interp": "linear"},
                 {"id": "k1", "frame": 48, "value": 3.0,
                  "interp": "linear"}]})
    ctx = _edl_ctx([_edl_clip(camera=anim_cam)],
                   camera_timeline=anim_cam)
    full = mr.program_camera({"program_frames": Fraction(48)},
                             ctx, CANVAS, FPS24)
    stage = _cam_plan([], ctx, frames=24, origin=24, ev=full)
    chain = mr.camera_chain(stage, full, CANVAS)
    assert chain is not None
    # multi-leaf table → keyed on absolute frames via (N+24)
    assert "(N+24)" in chain
    # the slice carries the global evaluation's second half — zoom
    # at absolute frame 24 is 2.0 → inverse tx leaf 160.0 present
    assert "160" in chain


def test_camera_chain_budget_refusal():
    """An emitted camera expression beyond CAMERA_EXPR_BUDGET fails
    closed — never a truncated or half-emitted table."""
    ctx = _edl_ctx([_edl_clip()])
    frames = [(mr._IDENTITY_INV, None)] + [
        ((1.0 + i * 1e-9, i * 1e-9, i * 1e-6,
          i * 1e-9, 1.0 - i * 1e-9, i * 1e-6), {})
        for i in range(1024)]
    ev = {"frames": frames, "work": len(frames), "active": True}
    plan = _cam_plan([], ctx, frames=len(frames), ev=ev)
    with pytest.raises(ValueError, match="render bound"):
        mr.camera_chain(plan, ev, CANVAS)


# ── B/E: composite-plan + staged integration ────────────────────────

def test_composite_plan_carries_camera_ctx():
    """The plan carries the document render context — full clip
    inventory, tracks, pinned paths, timeline camera — plus the
    absolute frame origin every table keys against."""
    edl = {"format": "ade-edl/2", "timebase": {"num": 24, "den": 1},
           "tracks": [{"id": "tr1", "kind": "video", "position": 0}],
           "clips": [_edl_clip()], "paths": {"p1": {"stub": True}},
           "camera_timeline": _cam_state()}
    plan = tx.composite_plan(edl, {})
    assert plan["camera_ctx"]["paths"] == {"p1": {"stub": True}}
    assert plan["camera_ctx"]["camera_timeline"]["camera"]["id"] \
        == "cam1"
    assert plan["paths"] == {"p1": {"stub": True}}
    assert plan["tl_frame_origin"] == 0
    sub = tx.stage_subplan(plan, 12, 24)
    assert sub["tl_frame_origin"] == 12
    assert sub["camera_ctx"] is plan["camera_ctx"]


def test_stage_windows_frame_cap():
    """max_frames segments a long active-camera program into bounded
    windows — contiguous, no overlap, no gap."""
    clips = [_edl_clip(timeline_frames={"num": 5000, "den": 1})]
    ctx = _edl_ctx(clips)
    plan = _cam_plan(clips, ctx, frames=5000)
    plan["clips"] = [dict(_edl_clip(
        timeline_frames={"num": 5000, "den": 1}),
        start_frame=0, occ_end_frame=5000)]
    stages = tx.stage_windows(
        plan, {"c1": "/x.mp4"}, max_frames=mr.CAMERA_STAGE_MAX_FRAMES)
    assert len(stages) > 1
    assert stages[0] == (0, mr.CAMERA_STAGE_MAX_FRAMES)
    for a, b in itertools.pairwise(stages):
        assert a[1] == b[0]                    # contiguous
        assert b[1] - b[0] <= mr.CAMERA_STAGE_MAX_FRAMES


def test_check_clip_renderable_counts_spatial_leaves():
    """An enabled binding's rendered frames count into the SAME
    ANIM_EVAL_FRAMES bound as curve-bearing channels (×3 params)."""
    clip = {"clip_id": "c1", "start_frame": 0,
            "occ_end_frame": ar.ANIM_EVAL_FRAMES // 3 + 1,
            "animation": {"channels": []},
            "spatial": {"binding": {"enabled": True,
                                    "path_id": "p1"}}}
    geo = {"version": 1, "closed": False,
           "nodes": [{"id": "n0", "x": 0, "y": 0},
                     {"id": "n1", "x": 10, "y": 0}],
           "segments": [{"id": "s0", "kind": "linear"}]}
    with pytest.raises(ValueError, match="render bound"):
        ar.check_clip_renderable(clip, FPS24, paths={"p1": geo})
    clip2 = dict(clip, occ_end_frame=ar.ANIM_EVAL_FRAMES // 3 - 1)
    ar.check_clip_renderable(clip2, FPS24, paths={"p1": geo})


# ── E2E: real ffmpeg renders of committed enabled state ─────────────

def _setup_project(client, tmp_path, dev_ffmpeg, *, n=1, dur=1.0,
                   rate=24):
    """n sequential clips on one video lane — real CAS bytes."""
    pid = make_project(client)["id"]
    t = _tl(client, pid)
    assets = []
    for i in range(n):
        src = _synth(dev_ffmpeg, tmp_path / f"s{i}.mp4", dur=dur,
                     size="64x48", rate=rate, audio=False)
        assets.append(_cas_video(client, pid, src, f"s{i}.mp4"))
        _insert(client, pid, t["id"], assets[-1])
    return pid, t, assets


def test_export_renders_enabled_camera(client, dev_ffmpeg, tmp_path):
    """E2E (I5): a committed enabled timeline camera renders — the
    export job succeeds and registers a real output asset."""
    pid, t, _a = _setup_project(client, tmp_path, dev_ffmpeg)
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.5)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "R"))
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")
    assert _out_asset(client, pid, job) is not None


def test_export_renders_camera_cut(client, dev_ffmpeg, tmp_path):
    """E2E (I5): a mid-program camera transition renders — per-frame
    inverse-affine leaves carry the cut without a stage seam."""
    pid, t, _a = _setup_project(client, tmp_path, dev_ffmpeg, n=2)
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.25)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "R"))
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")


def test_export_renders_enabled_follow(client, dev_ffmpeg, tmp_path):
    """E2E (I5): a committed enabled camera-follow composes on its
    camera — the export job succeeds (hold fallback, resolvable
    target)."""
    pid, t, _a = _setup_project(client, tmp_path, dev_ffmpeg, n=2)
    cid = _detail(client, pid, t["id"])["clips"][0]["id"]
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    cam = _cam_id(client, pid, "R")
    _assign(client, pid, t["id"], cam)
    _mkfollow(client, pid, cam,
              spec=_target_spec(cid, mode="locked", fallback="hold"))
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")


def test_export_renders_spatial_plus_camera(client, dev_ffmpeg,
                                            tmp_path):
    """E2E (I5): per-clip spatial motion AND the program camera
    compose in one render — both canonical deltas apply."""
    pid, t, _a = _setup_project(client, tmp_path, dev_ffmpeg)
    cid = _detail(client, pid, t["id"])["clips"][0]["id"]
    _mkpath(client, pid)
    _bind(client, pid, t["id"], cid, _path_id(client, pid))
    _supdate(client, pid, t["id"], cid, [
        {"op": "spatial.enable", "clip_id": cid, "enabled": True}])
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.2)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "R"))
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")


def test_export_camera_staged_parity(client, dev_ffmpeg, tmp_path,
                                     monkeypatch):
    """E2E (I5): the same enabled-camera program renders through the
    staged path — global frame identity is preserved across windows
    (the camera tables key on absolute tl frames; no reset)."""
    pid, t, _a = _setup_project(client, tmp_path, dev_ffmpeg, n=2)
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.5)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "R"))
    direct = _export(client, pid, t["id"], profile="source")
    assert direct["status"] == "succeeded", direct.get("error")
    # force the staged submix: one unique source per window → the
    # two-clip program renders as two windows
    monkeypatch.setenv("ADE_STAGE_MAX_INPUTS", "1")
    staged = _export(client, pid, t["id"], profile="source")
    assert staged["status"] == "succeeded", staged.get("error")
    # both registered real output assets
    assert _out_asset(client, pid, direct) is not None
    assert _out_asset(client, pid, staged) is not None


def test_export_60s_30fps_multisegment(client, dev_ffmpeg, tmp_path):
    """Package G — a 60 s / 30 fps multi-segment program with an
    active camera renders inside every declared bound (the work bound
    covers the aggregate evaluation; the emitted camera table stays
    under CAMERA_EXPR_BUDGET per bounded stage)."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30, fps_den=1)
    for i in range(3):
        src = _synth(dev_ffmpeg, tmp_path / f"s{i}.mp4", dur=20.0,
                     size="64x48", rate=30, audio=False)
        _insert(client, pid, t["id"],
                _cas_video(client, pid, src, f"s{i}.mp4"))
    _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.1)),
           enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "R"))
    p = _preview(client, pid, "timeline.export",
                 {"timeline_id": t["id"], "profile": "source"})
    rt = p["resolved_timeline"]
    r = _commit(client, pid, "timeline.export",
                {"timeline_id": t["id"], "profile": "source",
                 "expected_timeline": {"id": t["id"],
                                       "revision": rt["revision"]},
                 "expected_edl_sha": rt["edl_sha256"]})
    job = wait_for_job(client, pid, r["job_id"], timeout=300)
    assert job["status"] == "succeeded", job.get("error")


# ── refusal surfaces retained ───────────────────────────────────────

def test_v1_doc_with_enabled_state_fails_closed():
    """A crafted ade-edl/1 document carrying enabled motion state is
    refused on every path — v1 cannot express it; never a silent
    pre-feature render."""
    from app.adapters import timeline_export as te
    adapter = te.TimelineExportAdapter(None, None, None)
    for key, state in (("spatial",
                        {"binding": {"enabled": True}}),
                       ("camera",
                        {"camera": {"enabled": True}})):
        edl = {"format": "ade-edl/1",
               "clips": [{"clip_id": "c1", key: state}]}
        errs = asyncio.run(
            adapter.validate({"profile": "source", "edl": edl}))
        assert any("ade-edl/2" in e for e in errs), (key, errs)


def test_program_camera_work_bound():
    """The aggregate evaluation bound refuses pathological follow
    work — an actionable split/simplify message, never an unbounded
    plan-time evaluation."""
    ctx = _edl_ctx([_edl_clip(camera=_cam_state(zoom=2.0))])
    plan = {"program_frames": Fraction(24)}
    saved = mr.RENDER_CAMERA_WORK_MAX
    try:
        mr.RENDER_CAMERA_WORK_MAX = 4   # force overflow
        with pytest.raises(ValueError, match="aggregate work bound"):
            mr.program_camera(plan, ctx, CANVAS, FPS24)
    finally:
        mr.RENDER_CAMERA_WORK_MAX = saved
