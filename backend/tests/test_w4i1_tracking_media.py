"""AVEP-4-I1 — Package K, actual offline decoded-media qualification.

Bounded synthetic source media with KNOWN motion is synthesized by the
approved ffmpeg toolchain (declared trajectories below — never derived
by calling the production tracker). Source decoding exercises the real
supervised ffmpeg rawvideo pipe (``track_run._decode_frames`` — the
same path the durable tracking job uses); the engine then tracks the
decoded frames and measured positions are asserted against the declared
trajectory inside declared tolerances.

Declared tolerances (stated before measurement):

  * ``position_abs`` — |measured − expected| center error, pixels.
    NCC on crisp synthetic motion is near-pixel-exact; h264 codec
    noise plus gray decimation justifies a small absolute bound.
  * ``iou_min`` — measured-vs-expected box overlap for rect targets.
  * ``conf_min`` — observed-row confidence floor (codec noise lowers
    the synthetic optimum below 1.0).

Synthetic qualification does not establish universal real-world
tracking accuracy — that claim stays deferred (AVEP-4-I1-L*).
"""
from __future__ import annotations

import shutil
import subprocess
import threading
from fractions import Fraction
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from app.adapters.track_run import _decode_frames
from app.domain import timeline_export as tx
from app.domain.media import binaries, supervise
from app.domain.track_engine import (
    TrackCancelled, TrackEngineError, frame_iter_gray, track_frames,
)
from tests.conftest import make_project, wait_for_job
from tests.test_c4b_shot_generate import _commit
from tests.test_c5b_export import _cas_video
from tests.test_w4i1_tracking import _track, _track_id

W, H, FPS = 160, 96, 24
TOL = {"position_abs": 2.0, "iou_min": 0.55, "conf_min": 0.55}
METHOD = {"name": "ncc-template", "template_px": 16,
          "search_radius_px": 24, "min_confidence": 0.55,
          "occlude_confidence": 0.25, "ambiguity_margin": 0.08,
          "reacquire_frames": 12, "interp": "linear",
          "bridge_lost": False}


@pytest.fixture()
def dev_ffmpeg() -> str:
    if (which := shutil.which("ffmpeg")):
        return which
    tool = binaries.ffmpeg()
    if tool is not None:
        return tool["path"]
    pytest.skip("no ffmpeg available to synthesize fixtures")


def _synth(ffmpeg: str, path: Path, *, frames: int,
           draw: list[dict]) -> Path:
    """Synthesize a real video with KNOWN per-frame geometry: PIL
    draws the declared trajectory frame-by-frame (exact pixels, no
    expression ambiguity), ffmpeg encodes the PNG sequence to h264
    — decode later exercises the real supervised rawvideo pipe.

    Each `draw` entry: {box: (x,y,w,h) callable f(n)->(x,y,w,h),
    fill, notch: bool (default True — a TEXTURED target; a uniform
    template is degenerate for NCC ⇒ no correlation),
    visible(n)->bool}."""
    dirp = path.parent / (path.stem + "_frames")
    dirp.mkdir(parents=True, exist_ok=True)
    for n in range(frames):
        im = Image.new("L", (W, H), 0x18)
        dr = ImageDraw.Draw(im)
        for d in draw:
            if d.get("visible") is not None and not d["visible"](n):
                continue
            x, y, bw, bh = d["box"](n)
            dr.rectangle([x, y, x + bw - 1, y + bh - 1],
                         fill=d.get("fill", 235))
            if d.get("notch", True):
                nw, nh = max(2, bw // 3), max(2, bh // 3)
                dr.rectangle([x + 2, y + 2, x + 2 + nw - 1,
                              y + 2 + nh - 1], fill=0x60)
        im.save(dirp / f"f{n:04d}.png")
    enc = tx.h264_encoder(ffmpeg, supervise.run)
    r = subprocess.run(
        [ffmpeg, "-y", "-v", "error", "-framerate", str(FPS),
         "-i", str(dirp / "f%04d.png"),
         "-c:v", enc, "-pix_fmt", "yuv420p", str(path)],
        capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    return path


def _decode(path: Path, f0: int, f1: int,
            cancel: threading.Event | None = None):
    return list(_decode_frames(path, w=W, h=H, f0=f0, f1=f1,
                               cancel=cancel))


def _rows_for(result: dict, tid: str = "t1") -> dict[int, dict]:
    return {r["frame"]: r
            for r in result["observations"][tid]}


def _center(row: dict) -> tuple[float, float]:
    g = row.get("geometry") or row
    if g.get("point"):
        return float(g["point"][0]), float(g["point"][1])
    if g.get("rect"):
        x, y, w, h = g["rect"]
        return x + w / 2, y + h / 2
    raise AssertionError(f"row carries no geometry: {row}")


def _iou(a: list[float], b: list[float]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix = max(0.0, min(ax + aw, bx + bw) - max(ax, bx))
    iy = max(0.0, min(ay + ah, by + bh) - max(ay, by))
    inter = ix * iy
    return inter / max(1e-9, aw * ah + bw * bh - inter)


def test_decoded_frame_identity(dev_ffmpeg, tmp_path):
    """Exact frame indexing: count, order and dims are verified —
    never a partial stream."""
    src = _synth(dev_ffmpeg, tmp_path / "id.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    got = _decode(src, 0, 48)
    assert len(got) == 48
    assert [f for f, _ in got] == list(range(48))
    for _, (w, h, buf) in got:
        assert (w, h) == (W, H) and len(buf) == W * H
    with pytest.raises(Exception):
        _decode(src, 0, 60)  # 60 > produced — integrity refusal


def test_point_forward_matches_declared_trajectory(dev_ffmpeg,
                                                   tmp_path):
    # Declared trajectory: box top-left x(n) = 16 + 2·n, y fixed;
    # center = (16+2n+8, 24+8) = (24+2n, 32).
    src = _synth(dev_ffmpeg, tmp_path / "fwd.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    frames = _decode(src, 0, 48)
    res = track_frames(iter(frames), targets=[{
        "target_id": "t1", "kind": "point",
        "geometry": {"point": [24, 32]}}],
        method=METHOD, anchor_frame=0, direction=1)
    rows = _rows_for(res)
    assert len(rows) == 48
    worst = 0.0
    for n in range(48):
        row = rows[n]
        assert row["kind"] == "observed", (n, row)
        assert row["confidence"] >= TOL["conf_min"]
        cx, cy = _center(row)
        ex, ey = 24 + 2 * n, 32
        err = ((cx - ex) ** 2 + (cy - ey) ** 2) ** 0.5
        worst = max(worst, err)
    assert worst <= TOL["position_abs"], f"worst error {worst}px"


def test_region_forward_iou(dev_ffmpeg, tmp_path):
    # Declared: rect top-left (32 + n, 40), 20×14 (integer pixels).
    src = _synth(dev_ffmpeg, tmp_path / "rect.mp4", frames=48,
                 draw=[{"box": lambda n: (32 + n, 40, 20, 14)}])
    frames = _decode(src, 0, 48)
    res = track_frames(iter(frames), targets=[{
        "target_id": "t1", "kind": "rect",
        "geometry": {"rect": [32, 40, 20, 14]}}],
        method=METHOD, anchor_frame=0, direction=1)
    rows = _rows_for(res)
    assert len(rows) == 48
    for n in (4, 12, 24, 36, 47):
        row = rows[n]
        assert row["kind"] == "observed", (n, row)
        # the engine reports the template-capped rect (16×14 —
        # rect templates cap at template_px) centred on the
        # declared box centre.
        exp = [32 + n + (20 - 16) / 2, 40, 16, 14]
        iou = _iou(row["rect"], exp)
        assert iou >= TOL["iou_min"], (n, iou)
        cx, cy = _center(row)
        assert abs(cx - (32 + n + 10)) <= TOL["position_abs"]
        assert abs(cy - (40 + 7)) <= TOL["position_abs"]


def test_stationary_target(dev_ffmpeg, tmp_path):
    src = _synth(dev_ffmpeg, tmp_path / "still.mp4", frames=48,
                 draw=[{"box": lambda n: (60, 40, 16, 16)}])
    frames = _decode(src, 0, 48)
    res = track_frames(iter(frames), targets=[{
        "target_id": "t1", "kind": "point",
        "geometry": {"point": [68, 48]}}],
        method=METHOD, anchor_frame=0, direction=1)
    for n, row in _rows_for(res).items():
        assert row["kind"] == "observed"
        cx, cy = _center(row)
        assert abs(cx - 68) <= TOL["position_abs"]
        assert abs(cy - 48) <= TOL["position_abs"]


def test_backward_direction_matches(dev_ffmpeg, tmp_path):
    # Track backward from the LAST frame (anchor at frame 47,
    # descending iteration over the same decoded media).
    src = _synth(dev_ffmpeg, tmp_path / "bwd.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    frames = list(reversed(_decode(src, 0, 48)))
    # anchor at the last decoded source frame: center = (24+2·47, 32)
    res = track_frames(iter(frames), targets=[{
        "target_id": "t1", "kind": "point",
        "geometry": {"point": [24 + 2 * 47, 32]}}],
        method=METHOD, anchor_frame=47, direction=-1)
    rows = _rows_for(res)
    assert len(rows) == 48
    worst = 0.0
    for n in range(48):
        row = rows[n]
        assert row["kind"] == "observed", (n, row)
        cx, cy = _center(row)
        err = ((cx - (24 + 2 * n)) ** 2 + (cy - 32) ** 2) ** 0.5
        worst = max(worst, err)
    assert worst <= TOL["position_abs"], f"worst error {worst}px"


def test_occlusion_is_honest_then_reacquires(dev_ffmpeg, tmp_path):
    # Target passes under a same-colour blocker covering frames
    # 12–22: during full cover the rows are honest lost/occluded —
    # NEVER fabricated positions; the target reacquires inside the
    # declared reacquire window once visible.
    # Trajectory: x(n) = 20 + 2n → covered ≈ frames 12–22
    # (target x∈[44,64]+16 ⊂ blocker x∈[40,96]).
    src = _synth(dev_ffmpeg, tmp_path / "occ.mp4", frames=48,
                 draw=[
                     {"box": lambda n: (20 + 2 * n, 30, 16, 16)},
                     {"box": lambda n: (40, 24, 56, 30),
                      "fill": 0x18, "notch": False,
                      "visible": lambda n: 12 <= n <= 22}])
    frames = _decode(src, 0, 48)
    res = track_frames(iter(frames), targets=[{
        "target_id": "t1", "kind": "point",
        "geometry": {"point": [28, 38]}}],
        method=METHOD, anchor_frame=0, direction=1)
    rows = _rows_for(res)
    for n in (14, 16, 18, 20):
        assert rows[n]["kind"] in ("occluded", "lost"), (n, rows[n])
    # reacquired once visible again — an honest observed row.
    assert any(rows[n]["kind"] == "observed" for n in range(24, 36))


def test_deterministic_replay_on_decoded_media(dev_ffmpeg, tmp_path):
    src = _synth(dev_ffmpeg, tmp_path / "rep.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    frames = _decode(src, 0, 48)
    run = lambda: track_frames(
        iter(frames), targets=[{
            "target_id": "t1", "kind": "point",
            "geometry": {"point": [24, 32]}}],
        method=METHOD, anchor_frame=0, direction=1)
    assert run() == run()


def test_multi_target_and_cancellation(dev_ffmpeg, tmp_path):
    # Two independently-declared movers, tracked in one pass.
    src = _synth(dev_ffmpeg, tmp_path / "multi.mp4", frames=48,
                 draw=[
                     {"box": lambda n: (8 + 2 * n, 20, 16, 16)},
                     {"box": lambda n: (120 - n, 60, 16, 16)}])
    frames = _decode(src, 0, 48)
    res = track_frames(iter(frames), targets=[
        {"target_id": "a", "kind": "point",
         "geometry": {"point": [16, 28]}},
        {"target_id": "b", "kind": "point",
         "geometry": {"point": [128, 68]}}],
        method=METHOD, anchor_frame=0, direction=1)
    for n in (4, 20, 40):
        ra = _rows_for(res, "a")[n]
        rb = _rows_for(res, "b")[n]
        assert ra["kind"] == rb["kind"] == "observed"
        ax, _ = _center(ra)
        bx, _ = _center(rb)
        assert abs(ax - (16 + 2 * n)) <= TOL["position_abs"]
        assert abs(bx - (128 - n)) <= TOL["position_abs"]

    # Cancellation deadline honoured inside the tracking loop.
    calls = {"n": 0}

    def _cancel():
        calls["n"] += 1
        if calls["n"] >= 3:
            raise TrackCancelled()
    with pytest.raises(TrackCancelled):
        track_frames(iter(frames), targets=[{
            "target_id": "a", "kind": "point",
            "geometry": {"point": [16, 28]}}],
            method=METHOD, anchor_frame=0,
            direction=1, check_cancel=_cancel)


def test_iteration_bound_refuses_unbounded_work(dev_ffmpeg,
                                                tmp_path):
    src = _synth(dev_ffmpeg, tmp_path / "bound.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    frames = _decode(src, 0, 48)
    with pytest.raises(TrackEngineError):
        track_frames(iter(frames), targets=[{
            "target_id": "t1", "kind": "point",
            "geometry": {"point": [24, 32]}}],
            method=METHOD, anchor_frame=0, direction=1,
            max_iters=4)


def test_track_run_job_end_to_end(client, dev_ffmpeg, tmp_path):
    """Governed end-to-end: a committed track.run is executed by the
    real job engine over real decoded media and must reach a SUCCEEDED
    job carrying an atomic-track-proposal/v1 — the engine only accepts
    the terminal {"done": True, "output": {"no_asset": True,
    "result": …}} record; anything else fails as 'finished without an
    output record'. Measured rows are asserted against the declared
    trajectory inside declared tolerances."""
    if binaries.ffprobe() is None:
        pytest.skip("ffprobe not resolvable — run scripts/fetch-ffmpeg.ps1")
    pid = make_project(client)["id"]
    src = _synth(dev_ffmpeg, tmp_path / "jobrun.mp4", frames=48,
                 draw=[{"box": lambda n: (16 + 2 * n, 24, 16, 16)}])
    asset = _cas_video(client, pid, src, "jobrun")
    _track(client, pid, asset,
           anchor={"frame": 0, "point": [24.0, 32.0]})
    tid = _track_id(client, pid)
    st = client.get(f"/api/projects/{pid}/tracks").json()[0]
    _commit(client, pid, "track.update",
            {"track_id": tid,
             "expected_track_revision": st["revision"],
             "enabled": True})
    r = _commit(client, pid, "track.run",
                {"track_ids": [tid], "from_frame": 0, "to_frame": 48,
                 "direction": "forward"})
    job = wait_for_job(client, pid, r["job_id"], timeout=90)
    assert job["status"] == "succeeded", job.get("error")
    body = job["result_json"]["proposals"][tid]
    assert body["schema"] == "atomic-track-proposal/v1"
    assert body["track_id"] == tid
    rows = {o["frame"]: o for o in body["observations"]}
    worst = 0.0
    for n in range(1, 48):
        row = rows[n]
        assert row["kind"] == "observed", (n, row)
        assert row["confidence"] >= TOL["conf_min"]
        cx, cy = _center(row)
        err = ((cx - (24 + 2 * n)) ** 2 + (cy - 32) ** 2) ** 0.5
        worst = max(worst, err)
    assert worst <= TOL["position_abs"], f"worst error {worst}px"

    # Apply the proposal through the governed command — a real
    # 'succeeded' job must satisfy the apply precheck, and engine rows
    # land with job provenance.
    st = client.get(f"/api/projects/{pid}/tracks").json()[0]
    _commit(client, pid, "track.results.apply",
            {"track_id": tid, "job_id": job["id"],
             "expected_track_revision": st["revision"],
             "proposal_sha256": body["proposal_sha256"]})
    st = client.get(f"/api/projects/{pid}/tracks").json()[0]
    frames = {o["frame"]: o for o in st["doc"]["observations"]}
    auto = [o for o in frames.values() if o["kind"] == "observed"]
    assert len(auto) >= 47
    assert all(o["provenance"]["job_id"] == job["id"] for o in auto)
    for n in (4, 20, 40):
        cx, cy = _center(frames[n])
        assert abs(cx - (24 + 2 * n)) <= TOL["position_abs"]
        assert abs(cy - 32) <= TOL["position_abs"]
