"""AVEP-3-I5-QM — decoded final rendering qualification.

Focused decoded-output evidence the QM directive required: independent
expected geometry is RESTATED in this file (affine composition, cubic
de Casteljau evaluation, EMA/dead-zone semantics and audio-marker
positions are computed from the documented contract, never by invoking
the implementation under test).

Synthetic-render accounting: every ffmpeg invocation inside these
tests (fixture synthesis + export jobs incl. per-stage renders and the
final concat encode) counts against the focused synthetic-rendering
allocation. Fixture videos: 2 (scene + marker). WAV markers are
authored sample-exact in Python — no render.
"""
import hashlib
import math
import os
import shutil
import struct
import subprocess
import time
import wave
from fractions import Fraction
from pathlib import Path

import pytest

from app.domain import motion_render as mr
from app.domain import timeline_export as tx
from app.domain.media import binaries, engine, supervise
from tests.conftest import make_project, wait_for_job
from tests.test_avep1_i6_render import _qch, _set_anim, _quarters
from tests.test_avep3_i1_spatial import (_bind, _mkpath, _path_id,
                                        _supdate)
from tests.test_avep3_i3_camera import (_assign, _cam_id, _mkcam, _spec,
                                        _static)
from tests.test_avep3_i4_camera_follow import _mkfollow, _target_spec
from tests.test_c4b_shot_generate import _commit, _preview, _scene, _shot
from tests.test_c5a_timeline import (_detail, _insert, _tl, _video)
from tests.test_c5b_export import _cas_video, _export, _out_asset
from tests.test_n1a_tracks import _track
from tests.test_n2a_audio import _place

_FIXTURES = Path(os.environ.get("TEMP", "/tmp")) / "avep3-i5qm-fixtures"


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


# ── fixtures (synthetic-render invocations are counted) ─────────────

def _scene_src(ffmpeg: str) -> Path:
    """65 s 160x120@30 asymmetric quadrant plate (silent) — every v1
    clip trims a distinct source range from this one file."""
    _FIXTURES.mkdir(exist_ok=True)
    p = _FIXTURES / "scene65.mp4"
    if not p.exists():
        _quarters(ffmpeg, p, dur=65.0, size="160x120", rate=30)
    return p


def _marker_src(ffmpeg: str) -> Path:
    """65 s 40x30@30 solid-magenta marker — a uniquely identifiable
    overlay whose decoded bbox tracks transforms exactly."""
    _FIXTURES.mkdir(exist_ok=True)
    p = _FIXTURES / "marker65.mp4"
    if not p.exists():
        enc = tx.h264_encoder(ffmpeg, supervise.run)
        r = subprocess.run(
            [ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i",
             "color=c=magenta:s=40x30:r=30:d=65",
             "-c:v", enc, "-pix_fmt", "yuv420p", str(p)],
            capture_output=True, text=True, timeout=120)
        assert r.returncode == 0, r.stderr
    return p


def _beep_wav(path: Path, markers: list[float], *, dur_s: float,
              freq: float = 880.0, rate: int = 48000) -> Path:
    """Sample-exact mono PCM16 WAV: 250 ms sine bursts authored at the
    given absolute seconds — independent sync markers, no ffmpeg."""
    n = int(dur_s * rate)
    buf = bytearray(n * 2)
    for t0 in markers:
        i0 = int(t0 * rate)
        i1 = min(n, i0 + int(0.25 * rate))
        for i in range(i0, i1):
            v = int(14000 * math.sin(2 * math.pi * freq * i / rate))
            struct.pack_into("<h", buf, 2 * i, v)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(bytes(buf))
    return path


def _cas_audio(client, pid, src: Path, name="beeps.wav"):
    """Real WAV bytes → CAS + audio asset/version rows."""
    sha = hashlib.sha256(src.read_bytes()).hexdigest()
    data_dir = Path(client.app.state.settings.data_dir)
    rel = Path("blobs") / sha[:2] / sha
    dest = data_dir / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dest)
    meta = engine.probe_audio(dest)
    assert meta["ok"], meta.get("reason")
    from app.db.models import (Asset, AssetFile, AssetVersion,
                               StorageLocation, new_id)
    with client.app.state.session_factory() as s:
        loc = s.query(StorageLocation).first()
        if s.get(AssetFile, sha) is None:
            s.add(AssetFile(sha256=sha,
                            storage_location_id=loc.id if loc else None,
                            rel_path=str(rel).replace("\\", "/"),
                            byte_size=src.stat().st_size,
                            status="ready"))
        a = Asset(id=new_id(), project_id=pid, name=name, kind="audio",
                  origin="generated", uri=str(rel).replace("\\", "/"),
                  sha256=sha, byte_size=src.stat().st_size,
                  status="ready")
        s.add(a)
        s.flush()
        v = AssetVersion(id=new_id(), asset_id=a.id, version_no=1,
                         sha256=sha, media_json={"probe": meta})
        s.add(v)
        s.flush()
        a.current_version_id = v.id
        s.commit()
        return {"id": a.id, "version_id": v.id, "sha256": sha,
                "probe": meta}


# ── decoded measurement helpers ───────────────────────────────────

def _frame(path: Path, n: int):
    av = pytest.importorskip("av")
    with av.open(str(path)) as c:
        for i, f in enumerate(c.decode(video=0)):
            if i == n:
                return f.to_image().convert("RGB")
    raise AssertionError(f"decoded output has no frame {n}")


def _probe_out(path: Path) -> dict:
    meta = engine.probe(path)
    assert meta["ok"], meta.get("reason")
    return meta


def _count_video_frames(path: Path) -> int:
    av = pytest.importorskip("av")
    with av.open(str(path)) as c:
        return sum(1 for _ in c.decode(video=0))


def _blob(img, pred):
    """(cx, cy, w, h, n) of the predicate's pixel set, or None —
    measured over all 8-connected components of ≥16 px. Connectivity
    matters more than density: encoder chroma-bleed at the plate's
    hard red|green boundary can stack ≥4 loose predicate-matching
    pixels in one column — specks that never adjoin a real blob."""
    w, h = img.size
    cells = {(x, y)
             for y in range(h) for x in range(w)
             if pred(img.getpixel((x, y)))}
    px = []
    while cells:
        comp = [cells.pop()]
        stack = list(comp)
        while stack:
            x, y = stack.pop()
            for nx in (x - 1, x, x + 1):
                for ny in (y - 1, y, y + 1):
                    if (nx, ny) in cells:
                        cells.discard((nx, ny))
                        comp.append((nx, ny))
                        stack.append((nx, ny))
        if len(comp) >= 16:
            px.extend(comp)
    if not px:
        return None
    n = len(px)
    cx = sum(p[0] for p in px) / n
    cy = sum(p[1] for p in px) / n
    xs = [p[0] for p in px]
    ys = [p[1] for p in px]
    return (cx, cy, max(xs) - min(xs) + 1, max(ys) - min(ys) + 1, n)


def _is_magenta(p):
    r, g, b = p
    return r > 150 and b > 130 and g < 110 and r > g + 60


def _is_green_hi(p):
    r, g, b = p
    return g > 90 and g > r + 40 and g > b + 40


def _is_blue_hi(p):
    r, g, b = p
    return b > 90 and b > r + 40 and b > g + 40


def _marker_at(img):
    return _blob(img, _is_magenta)


def _audio_onsets(path: Path, *, thresh: float = 0.06,
                  win: int = 48) -> list[float]:
    """Onset times (s) where decoded PCM amplitude crosses `thresh`
    (float-scale) — win-sample RMS windows, edge-triggered (first
    sample of each hot run). Pure Python over the decoded channel-0
    plane (no numpy; PyAV's AudioResampler inserts per-call latency
    compensation — decoded frames are read DIRECTLY)."""
    av = pytest.importorskip("av")
    import array
    pcm = array.array("f")
    rate = 48000.0
    with av.open(str(path)) as c:
        st = c.streams.audio[0]
        rate = float(st.codec_context.sample_rate or 48000)
        for f in c.decode(audio=0):
            fmt = f.format.name
            # planar ("..p"): plane 0 is channel 0; packed: channel 0
            # is every n-th sample of the single plane. Plane buffers
            # are alignment-padded — slice to f.samples exactly.
            stride = 1 if fmt.endswith("p") else \
                len(f.layout.channels)
            raw = bytes(f.planes[0])
            n_s = f.samples * stride
            if fmt in ("fltp", "flt"):
                pcm.extend(array.array("f", raw)[:n_s:stride])
            elif fmt in ("dblp", "dbl"):
                pcm.extend(array.array("d", raw)[:n_s:stride])
            elif fmt in ("s16p", "s16"):
                pcm.extend(
                    v / 32768.0
                    for v in array.array("h", raw)[:n_s:stride])
            elif fmt in ("s32p", "s32"):
                pcm.extend(
                    v / 2147483648.0
                    for v in array.array("i", raw)[:n_s:stride])
            else:
                raise AssertionError(f"unhandled audio format {fmt}")
    n = len(pcm)
    if n == 0:
        return []
    sq = array.array("d", (s * s for s in pcm))
    half = win // 2
    acc = sum(sq[:half])
    lim = thresh * thresh * win
    onsets = []
    hot = False
    for i in range(n):
        lo = i - half - 1
        hi = i + half - 1
        if hi < n:
            acc += sq[hi]
        if lo >= 0:
            acc -= sq[lo]
        is_hot = acc > lim
        if is_hot and not hot:
            onsets.append(i / rate)
        hot = is_hot
    return onsets


def _job_residue(client, pid, jid) -> list:
    """Residual STAGE artifacts for job `jid` — intermediates, filter
    graphs and the concat manifest all carry the job id and must be
    gone after finalize (success, failure or cancel)."""
    d = Path(client.app.state.settings.data_dir) / "jobs" / pid
    if not d.is_dir():
        return []
    out = []
    for pat in (f"{jid}-stage*.mkv", f"{jid}-g*.txt",
                f"{jid}-concat.txt"):
        out.extend(d.glob(pat))
    return sorted(out)


# ── independent expected geometry (restated, not implementation) ──

def _decasteljau(p0, c1, c2, p3, t):
    """Cubic Bézier point — independent restatement."""
    u = 1.0 - t
    return (u ** 3 * p0[0] + 3 * u * u * t * c1[0]
            + 3 * u * t * t * c2[0] + t ** 3 * p3[0],
            u ** 3 * p0[1] + 3 * u * u * t * c1[1]
            + 3 * u * t * t * c2[1] + t ** 3 * p3[1])


def _decasteljau_tan(p0, c1, c2, p3, t):
    """Cubic first derivative — independent restatement."""
    u = 1.0 - t
    return (3 * u * u * (c1[0] - p0[0])
            + 6 * u * t * (c2[0] - c1[0])
            + 3 * t * t * (p3[0] - c2[0]),
            3 * u * u * (c1[1] - p0[1])
            + 6 * u * t * (c2[1] - c1[1])
            + 3 * t * t * (p3[1] - c2[1]))


def _cam_screen(px, py, *, cx=0.0, cy=0.0, zoom=1.0, rot=0.0,
                ax=0.0, ay=0.0, W=160, H=120):
    """Independent restatement of the comp→screen affine:
    screen(p) = C + z·R(−θ)·(p − P) + z·(P − L), L = C + (cx,cy),
    P = L + (ax,ay)."""
    lx, ly = W / 2 + cx, H / 2 + cy
    px_, py_ = lx + ax, ly + ay
    th = math.radians(rot)
    c, s = math.cos(th), math.sin(th)
    ux, uy = px - px_, py - py_
    return (W / 2 + zoom * (c * ux + s * uy) + zoom * (px_ - lx),
            H / 2 + zoom * (-s * ux + c * uy) + zoom * (py_ - ly))


def _track_id(track):
    return track["id"] if isinstance(track, dict) else track


def _mk_marker_clip(client, pid, tid, track, asset, *, start, frames,
                    in_frame=0, pos_x=None, pos_y=None, scale=0.25,
                    opacity=None, path_id=None, binding=None,
                    shot_id=None, scene_id=None):
    """Insert a scaled marker overlay clip + optional committed anim
    channels / spatial binding. Returns the clip id.

    `shot_id`/`scene_id` matter for camera driving: the TOPMOST clip
    covering a frame supplies the resolved camera (compositor draw
    order), so an overlay spanning a shot must carry that shot's id
    or it silently resolves the timeline-scope camera instead."""
    _insert(client, pid, tid, asset, track_id=_track_id(track),
            start_frames=start, in_frame=in_frame,
            out_frame=in_frame + frames, allow_duplicate=True,
            shot_id=shot_id, scene_id=scene_id)
    cid = next(c["id"] for c in _detail(client, pid, tid)["clips"]
               if c["start_frames"] == start
               and c["track_id"] == _track_id(track))
    chans = [_qch("scale_x", static=scale), _qch("scale_y", static=scale)]
    if pos_x is not None:
        chans.append(_qch("pos_x", **pos_x))
    if pos_y is not None:
        chans.append(_qch("pos_y", **pos_y))
    if opacity is not None:
        chans.append(_qch("opacity", **opacity))
    for ch in chans:  # anim_channels.id is globally unique
        ch["id"] = f"{ch['id']}-{cid[:8]}"
    _set_anim(client, cid, {"channels": chans})
    if path_id is not None:
        _bind(client, pid, tid, cid, path_id, **(binding or {}))
    return cid


# ── Package B — decoded spatial / camera / follow ─────────────────

@pytest.mark.usefixtures("media_tools")
class TestQMSpatialDecoded:

    def test_spatial_linear_cubic_tangent_offsets(self, client,
                                                dev_ffmpeg, tmp_path):
        """Decoded linear + cubic traversal, endpoints, tangent
        orientation, authored offsets and anim/spatial composition —
        expected positions are the path formulas restated here."""
        pid = make_project(client)["id"]
        t = _tl(client, pid, fps_num=30, fps_den=1)
        v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
        scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
        mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
        _insert(client, pid, t["id"], scene, track_id=v1,
                start_frames=0, in_frame=0, out_frame=120)
        v2 = _track(client, pid, t["id"], kind="video", name="V2")

        # LIN marker (frames 0-59): base offset (-40,-10), linear path
        # (0,0)→(60,40), progress 0→1 over its 60 clip-local frames.
        _mkpath(client, pid, name="PL", geo={
            "version": 1, "closed": False,
            "nodes": [{"id": "a", "x": 0.0, "y": 0.0},
                      {"id": "b", "x": 60.0, "y": 40.0}],
            "segments": [{"id": "s", "kind": "linear"}]})
        m_lin = _mk_marker_clip(
            client, pid, t["id"], v2, mark, start=0, frames=60,
            pos_x={"static": -40.0}, pos_y={"static": -10.0},
            path_id=_path_id(client, pid, "PL"))
        _supdate(client, pid, t["id"], m_lin, [
            {"op": "spatial.enable", "clip_id": m_lin,
             "enabled": True},
            {"op": "progress.set", "clip_id": m_lin, "frame": 0,
             "value": 0.0},
            {"op": "progress.set", "clip_id": m_lin, "frame": 59,
             "value": 1.0}])

        # CUB marker (frames 60-119): cubic (0,0)→(0,40) controls
        # (60,0),(60,40) — right-lobe arc staying on-canvas; tangent
        # orientation + authored pos_y ramp compose on top.
        _mkpath(client, pid, name="PC", geo={
            "version": 1, "closed": False,
            "nodes": [{"id": "a", "x": 0.0, "y": 0.0},
                      {"id": "b", "x": 0.0, "y": 40.0}],
            "segments": [{"id": "s", "kind": "cubic",
                          "c1": {"x": 60.0, "y": 0.0},
                          "c2": {"x": 60.0, "y": 40.0}}]})
        m_cub = _mk_marker_clip(
            client, pid, t["id"], v2, mark, start=60, frames=60,
            in_frame=60,
            pos_y={"keys": [{"frame": 0, "value": 0.0,
                             "interp": "linear"},
                            {"frame": 59, "value": 5.0,
                             "interp": "linear"}]},
            path_id=_path_id(client, pid, "PC"),
            binding={"orientation": "tangent"})
        _supdate(client, pid, t["id"], m_cub, [
            {"op": "spatial.enable", "clip_id": m_cub,
             "enabled": True},
            {"op": "progress.set", "clip_id": m_cub, "frame": 0,
             "value": 0.0},
            {"op": "progress.set", "clip_id": m_cub, "frame": 59,
             "value": 1.0}])

        job = _export(client, pid, t["id"], profile="source")
        assert job["status"] == "succeeded", job.get("error")
        a, _v, _j = _out_asset(client, pid, job)
        out = Path(client.app.state.settings.data_dir) / a.uri

        TOL = 4.0
        # LIN endpoints + midpoint (progress u = cf/59 → delta =
        # (60u, 40u); marker center = (40,50) + delta).
        for cf, (ex, ey) in ((0, (40.0, 50.0)),
                             (29, (40 + 60 * 29 / 59,
                                   50 + 40 * 29 / 59)),
                             (59, (100.0, 90.0))):
            b = _marker_at(_frame(out, cf))
            assert b is not None, f"frame {cf}: no marker"
            assert abs(b[0] - ex) <= TOL and abs(b[1] - ey) <= TOL, (
                f"LIN frame {cf}: centroid {b[:2]} vs expected "
                f"({ex:.2f},{ey:.2f})")

        # CUB midpoint: u = cf/59 → P = de Casteljau on the authored
        # controls; center = (80, 60) + P + authored pos_y ramp.
        for cf in (0, 29, 59):
            u = cf / 59.0
            px, py = _decasteljau((0.0, 0.0), (60.0, 0.0),
                                  (60.0, 40.0), (0.0, 40.0), u)
            ex = 80.0 + px
            ey = 60.0 + py + 5.0 * u  # anim pos_y 0→5 composed
            b = _marker_at(_frame(out, 60 + cf))
            assert b is not None, f"frame {60 + cf}: no marker"
            assert abs(b[0] - ex) <= TOL and abs(b[1] - ey) <= TOL, (
                f"CUB frame {60 + cf}: centroid {b[:2]} vs expected "
                f"({ex:.2f},{ey:.2f})")

        # Tangent orientation: cubic tangent at u≈0.49 is ~vertical →
        # the 40x30 marker's decoded bbox stands ~30x40 (h > w).
        tx_, ty_ = _decasteljau_tan((0, 0), (60, 0), (60, 40),
                                    (0, 40), 29 / 59.0)
        assert abs(math.degrees(math.atan2(ty_, tx_))) > 60.0
        img89 = _frame(out, 89)
        b_mid = _marker_at(img89)
        if b_mid is None or b_mid[3] <= b_mid[2]:
            import base64, io
            buf = io.BytesIO()
            img89.save(buf, format="PNG")
            rows = []
            for gy in range(0, 120, 4):
                rows.append("".join(
                    "#" if any(
                        _is_magenta(img89.getpixel((x, y)))
                        for y in range(gy, min(gy + 4, 120))
                        for x in range(gx, min(gx + 4, 160)))
                    else "."
                    for gx in range(0, 160, 4)))
            raise AssertionError(
                f"tangent orientation missing at u≈0.5: bbox {b_mid}"
                f" f88={_marker_at(_frame(out, 88))}"
                f" f90={_marker_at(_frame(out, 90))}"
                f"\n" + "\n".join(rows) +
                f"\npng64={base64.b64encode(buf.getvalue()).decode()}")


@pytest.mark.usefixtures("media_tools")
class TestQMCameraDecoded:

    def test_camera_transforms_anim_cuts_fallback(self, client,
                                                  dev_ffmpeg,
                                                  tmp_path):
        """Decoded virtual camera: zoom, rotation, off-center pivot,
        keyed camera animation, authored cuts and neutral fallback —
        all expected from the restated comp→screen affine."""
        pid = make_project(client)["id"]
        t = _tl(client, pid, fps_num=30, fps_den=1)
        v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
        scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
        mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
        # five shot-scoped v1 clips, 30 frames each
        shot_ids = []
        scene_ids = []
        for i in range(5):
            sc = _scene(client, pid, f"S{i}")["scene"]
            sh = _shot(client, pid, sc["id"], f"sh{i}")["shot"]
            shot_ids.append(sh["id"])
            scene_ids.append(sc["id"])
            _insert(client, pid, t["id"], scene, track_id=v1,
                    start_frames=i * 30, in_frame=i * 30,
                    out_frame=i * 30 + 30, shot_id=sh["id"],
                    scene_id=sc["id"], allow_duplicate=True)
        # marker overlay across the whole program (transform probe) —
        # one clip PER SHOT carrying the shot's id: the topmost
        # covering clip drives the camera resolution, so a bare
        # overlay would mask every shot-scoped assignment below it.
        v2 = _track(client, pid, t["id"], kind="video", name="V2")
        for i in range(5):
            _mk_marker_clip(client, pid, t["id"], v2, mark,
                            start=i * 30, frames=30,
                            shot_id=shot_ids[i],
                            scene_id=scene_ids[i])

        # shot cameras: zoom 2 / rot 90 / zoom+45° about off-center
        # pivot / keyed zoom ramp / disabled.
        _mkcam(client, pid, "Z2", spec=_spec(zoom=_static(2.0)),
               enabled=True)
        _assign(client, pid, t["id"], _cam_id(client, pid, "Z2"),
                shot_id=shot_ids[0])
        _mkcam(client, pid, "R90",
               spec=_spec(rotation_deg=_static(90.0)), enabled=True)
        _assign(client, pid, t["id"], _cam_id(client, pid, "R90"),
                shot_id=shot_ids[1])
        _mkcam(client, pid, "PV", spec=_spec(
            zoom=_static(1.5), rotation_deg=_static(45.0),
            anchor_x=_static(30.0)), enabled=True)
        _assign(client, pid, t["id"], _cam_id(client, pid, "PV"),
                shot_id=shot_ids[2])
        _mkcam(client, pid, "RA", spec=_spec(zoom={
            "static_value": None, "enabled": True,
            "keys": [{"id": "k0", "frame": 0, "value": 1.0,
                      "interp": "linear"},
                     {"id": "k1", "frame": 29, "value": 2.0,
                      "interp": "linear"}]}), enabled=True)
        _assign(client, pid, t["id"], _cam_id(client, pid, "RA"),
                shot_id=shot_ids[3])
        _mkcam(client, pid, "OFF", spec=_spec(zoom=_static(2.0)),
               enabled=False)
        _assign(client, pid, t["id"], _cam_id(client, pid, "OFF"),
                shot_id=shot_ids[4])

        job = _export(client, pid, t["id"], profile="source")
        assert job["status"] == "succeeded", job.get("error")
        a, _v, _j = _out_asset(client, pid, job)
        out = Path(client.app.state.settings.data_dir) / a.uri

        TOL = 5.0
        # shot1 zoom=2 about center: marker 40x30 → ~80x60, centered.
        b = _marker_at(_frame(out, 15))
        assert b and abs(b[0] - 80) <= TOL and abs(b[1] - 60) <= TOL
        assert 70 <= b[2] <= 90 and 50 <= b[3] <= 70, (
            f"zoom=2 marker size {b[2]}x{b[3]}")
        # shot2 rotation 90°: bbox aspect inverts (~30x40).
        b = _marker_at(_frame(out, 45))
        assert b and b[3] > b[2], f"rotation 90 expected tall: {b}"
        # shot3 pivot+zoom+rotation: expected = restated affine at
        # (80,60) with z=1.5, θ=45, anchor (30,0).
        ex, ey = _cam_screen(80, 60, zoom=1.5, rot=45.0, ax=30.0)
        b = _marker_at(_frame(out, 75))
        assert b and abs(b[0] - ex) <= TOL + 2 and \
            abs(b[1] - ey) <= TOL + 2, (
                f"pivot/rot expected ({ex:.1f},{ey:.1f}) got {b[:2]}")
        # shot4 keyed zoom: shot-local frame 15 → z ≈ 1.517 → w ≈ 61.
        b = _marker_at(_frame(out, 105))
        z_exp = 1.0 + (2.0 - 1.0) * 15 / 29
        assert b and abs(b[2] - 40 * z_exp) <= 12, (
            f"keyed-zoom marker width {b[2]} vs ~{40 * z_exp:.0f}")
        # shot5 disabled camera → neutral: marker back at authored
        # center, 40x30 — the fallback is identity, not stale state.
        b = _marker_at(_frame(out, 135))
        assert b and abs(b[0] - 80) <= TOL and abs(b[1] - 60) <= TOL
        assert abs(b[2] - 40) <= 10 and abs(b[3] - 30) <= 8, (
            f"neutral fallback expected 40x30: {b}")
        # camera CUT is an intentional discontinuity: adjacent frames
        # across a shot boundary differ far more than within it.
        from PIL import ImageChops
        d_cut = ImageChops.difference(
            _frame(out, 29), _frame(out, 30)).getextrema()
        d_in = ImageChops.difference(
            _frame(out, 27), _frame(out, 28)).getextrema()
        assert max(e[1] for e in d_cut) > max(e[1] for e in d_in)


@pytest.mark.usefixtures("media_tools")
class TestQMFollowDecoded:

    def _rig(self, client, pid, tid, mark, scene, v1, v2, v3, shots):
        """One shot-scoped camera + follow per region; marker clips on
        v2/v3 are the follow targets. Returns region marker ids."""
        ids = {}
        for i, cfg in enumerate(shots):
            sc = _scene(client, pid, f"F{i}")["scene"]
            sh = _shot(client, pid, sc["id"], f"sh{i}")["shot"]
            _insert(client, pid, tid, scene,
                    track_id=v1, start_frames=cfg["start"],
                    in_frame=cfg["start"],
                    out_frame=cfg["start"] + cfg["frames"],
                    shot_id=sh["id"], scene_id=sc["id"],
                    allow_duplicate=True)
            for j, mk in enumerate(cfg.get("markers", [])):
                ids[mk["key"]] = _mk_marker_clip(
                    client, pid, tid, v2 if j == 0 else v3,
                    mark, start=cfg["start"], frames=cfg["frames"],
                    in_frame=cfg["start"], pos_x=mk.get("pos_x"),
                    pos_y=mk.get("pos_y"), shot_id=sh["id"],
                    scene_id=sc["id"])
            name = f"C{i}"
            _mkcam(client, pid, name,
                   spec=_spec(zoom=_static(cfg.get("zoom", 1.0))),
                   enabled=True)
            cam = _cam_id(client, pid, name)
            _assign(client, pid, tid, cam, shot_id=sh["id"])
            if cfg.get("follow") is not None:
                _mkfollow(client, pid, cam, spec=_target_spec(
                    ids[cfg["targets"][0][0]],
                    **{**cfg["follow"],
                       "targets": [
                           {"kind": "clip",
                            "clip_id": ids[k], "weight": w,
                            "anchor": "center"}
                           for k, w in cfg["targets"]]}),
                    enabled=True)
        return ids

    def test_follow_modes_decode(self, client, dev_ffmpeg, tmp_path):
        """Decoded follow: locked, offset, axis-constrained, look-at
        anchor, multi-target adaptive zoom, path-constrained, manual
        override and lag — each measured against restated semantics."""
        pid = make_project(client)["id"]
        t = _tl(client, pid, fps_num=30, fps_den=1)
        v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
        v2 = _track(client, pid, t["id"], kind="video", name="V2")
        v3 = _track(client, pid, t["id"], kind="video", name="V3")
        scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
        mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
        _mkpath(client, pid, name="FC", geo={
            "version": 1, "closed": False,
            "nodes": [{"id": "a", "x": 0.0, "y": 100.0},
                      {"id": "b", "x": 160.0, "y": 100.0}],
            "segments": [{"id": "s", "kind": "linear"}]})
        path_id = _path_id(client, pid, "FC")

        S = 30  # frames per shot
        ramp = {"keys": [{"frame": 0, "value": -20.0,
                          "interp": "linear"},
                         {"frame": S - 1, "value": 20.0,
                          "interp": "linear"}]}
        ramp_y = {"keys": [{"frame": 0, "value": -10.0,
                            "interp": "linear"},
                           {"frame": S - 1, "value": 10.0,
                            "interp": "linear"}]}
        def hold_at(v):
            return {"keys": [{"frame": 0, "value": v,
                              "interp": "hold"}]}
        shots = [
            # s0 locked — moving marker pinned at center
            {"start": 0, "frames": S,
             "markers": [{"key": "m0", "pos_x": ramp}],
             "follow": {"mode": "locked", "fallback": "refuse"},
             "targets": [("m0", 1.0)]},
            # s1 locked + offset (+25,0) → marker left of center
            {"start": S, "frames": S,
             "markers": [{"key": "m1", "pos_x": ramp}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "offset": {"x": 25.0, "y": 0.0}},
             "targets": [("m1", 1.0)]},
            # s2 axes="x" on a diagonal mover — x centered, y drifts
            {"start": 2 * S, "frames": S,
             "markers": [{"key": "m2", "pos_x": ramp,
                          "pos_y": ramp_y}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "axes": "x"},
             "targets": [("m2", 1.0)]},
            # s3 look-at anchor (u=.25, v=.75) → target at (40,90)
            {"start": 3 * S, "frames": S,
             "markers": [{"key": "m3", "pos_x": ramp}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "anchor": {"u": 0.25, "v": 0.75}},
             "targets": [("m3", 1.0)]},
            # s4 multi-target + adaptive zoom: two static markers
            {"start": 4 * S, "frames": S,
             "markers": [
                 {"key": "m4a", "pos_x": hold_at(-45.0)},
                 {"key": "m4b", "pos_x": hold_at(45.0)}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "framing": {"adaptive_zoom": True,
                                    "margin": 10.0,
                                    "min_zoom": 1.0,
                                    "max_zoom": 4.0}},
             "targets": [("m4a", 1.0), ("m4b", 1.0)]},
            # s5 path-constrained: camera look-at projects onto y=100
            {"start": 5 * S, "frames": S,
             "markers": [{"key": "m5", "pos_y": ramp_y}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "path": {"path_id": path_id,
                                 "mode": "project"}},
             "targets": [("m5", 1.0)]},
            # s6 manual override dx=20, dy=10, zoom_scale=1.5
            {"start": 6 * S, "frames": S,
             "markers": [{"key": "m6", "pos_x": ramp}],
             "follow": {"mode": "locked", "fallback": "refuse",
                        "override": {"enabled": True, "dx": 20.0,
                                     "dy": 10.0, "zoom_scale": 1.5}},
             "targets": [("m6", 1.0)]},
            # s7 lag=8 on a fast mover → marker leads camera by v·lag
            {"start": 7 * S, "frames": S,
             "markers": [{"key": "m7", "pos_x": {"keys": [
                 {"frame": 0, "value": -60.0, "interp": "linear"},
                 {"frame": S - 1, "value": 60.0,
                  "interp": "linear"}]}}],
             "follow": {"mode": "lag", "fallback": "hold",
                        "temporal": {"lead_frames": 0,
                                     "lag_frames": 8}},
             "targets": [("m7", 1.0)]},
        ]
        self._rig(client, pid, t["id"], mark, scene, v1, v2, v3, shots)
        job = _export(client, pid, t["id"], profile="source")
        assert job["status"] == "succeeded", job.get("error")
        a, _v, _j = _out_asset(client, pid, job)
        out = Path(client.app.state.settings.data_dir) / a.uri

        TOL = 5.0
        # s0 locked: marker pinned at comp center through its move.
        for f in (3, 15, 26):
            b = _marker_at(_frame(out, f))
            assert b and abs(b[0] - 80) <= TOL and \
                abs(b[1] - 60) <= TOL, f"locked f{f}: {b}"
        # s1 offset +25: marker lands at (80-25, 60).
        b = _marker_at(_frame(out, S + 15))
        assert b and abs(b[0] - 55) <= TOL and abs(b[1] - 60) <= TOL, b
        # s2 axes x: x centered; y follows the authored ramp.
        b0 = _marker_at(_frame(out, 2 * S + 4))
        b1 = _marker_at(_frame(out, 2 * S + 25))
        assert b0 and b1
        assert abs(b0[0] - 80) <= TOL and abs(b1[0] - 80) <= TOL
        assert b1[1] - b0[1] > 5.0, (  # authored y drift survives
            f"axes=x should keep authored y: {b0} → {b1}")
        # s3 look-at anchor (.25,.75) → target at (40,90).
        b = _marker_at(_frame(out, 3 * S + 15))
        assert b and abs(b[0] - 40) <= TOL + 2 and \
            abs(b[1] - 90) <= TOL + 2, b
        # s4 multi-target adaptive zoom: bounds span the two markers
        # (35..125 → bw=90, bh=30) + margin 10 → 110x50 →
        # z=min(160/110, 120/50)≈1.45 (clamped [1,4]); midpoint centers.
        b = _marker_at(_frame(out, 4 * S + 15))
        assert b and abs(b[0] - 80) <= TOL + 5, b
        assert b[2] >= 95, f"adaptive zoom missing: {b}"
        # s5 path constraint: look_at projects onto y=100 → the comp
        # y=60 quadrant boundary lands at screen y ≈ 60-(100-60)=20.
        img = _frame(out, 5 * S + 15)
        g = _blob(img, _is_green_hi)
        bl = _blob(img, _is_blue_hi)
        assert g is not None and bl is not None
        assert 10 < (bl[1] - g[1]) < 60, (
            f"path-constrained camera shift missing: {g} {bl}")
        # s6 override dx=20,dy=10,zs=1.5: marker at C − z·(dx,dy) =
        # (80-30, 60-15) = (50,45), ~60px wide.
        b = _marker_at(_frame(out, 6 * S + 15))
        assert b and abs(b[0] - 50) <= TOL + 2 and \
            abs(b[1] - 45) <= TOL + 2, b
        assert b[2] >= 50, f"override zoom_scale missing: {b}"
        # s7 lag=8, marker vx = 120/29 ≈ 4.14 px/f → centroid ≈ 80+33
        # once the lead-out resolves (fallback hold covers head frames).
        b = _marker_at(_frame(out, 7 * S + 15))
        assert b and 80 + 15 < b[0] < 80 + 45, f"lag offset: {b}"

    def test_follow_refuse_unavailable_fails_closed(self, client,
                                                  dev_ffmpeg,
                                                  tmp_path):
        """Explicit unsupported-state refusal: fallback='refuse' + an
        unresolvable target fails the job at plan time — never a
        half-rendered or silently-inert output."""
        pid = make_project(client)["id"]
        t = _tl(client, pid, fps_num=30, fps_den=1)
        v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
        scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
        mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
        _insert(client, pid, t["id"], scene, in_frame=0, out_frame=30)
        v2 = _track(client, pid, t["id"], kind="video", name="V2")
        gone = _mk_marker_clip(client, pid, t["id"], v2, mark,
                               start=0, frames=30)
        _mkcam(client, pid, "R", spec=_spec(zoom=_static(1.0)),
               enabled=True)
        cam = _cam_id(client, pid, "R")
        _assign(client, pid, t["id"], cam)
        _mkfollow(client, pid, cam, spec=_target_spec(
            gone, mode="locked", fallback="refuse"), enabled=True)
        # the committed enabled follow's required target is deleted —
        # plan-time refusal, never a half-rendered/inert output.
        _commit(client, pid, "timeline.clip.remove",
                {"timeline_id": t["id"], "clip_id": gone})
        job = _export(client, pid, t["id"], profile="source")
        assert job["status"] == "failed"
        err = (job.get("error") or "").lower()
        assert "follow" in err and "refuse" in err, err


# ── Package C — actual 60s staged render + continuity ─────────────

BEEP_TIMES = [2.0, 8.0, 16.9, 17.3, 25.0, 34.0, 34.4, 45.0,
              51.0, 51.4, 58.0]


def _sixty_fixture(client, pid, dev_ffmpeg, tmp_path):
    """The 60 s/30 fps cinematic program: 7 shot-scoped scene clips on
    v1, follow targets m1/m2 on v2, a spatial-bound fading marker on
    v3, authored beeps on the audio lane. Camera-eval work stays under
    RENDER_CAMERA_WORK_MAX: ~600f·626 (smooth) + 250f·8194 (dz+hold)
    + 60f·8194 (locked+hold) + ~1k authored ≈ 2.95M < 4.19M."""
    t = _tl(client, pid, fps_num=30, fps_den=1)
    tracks = _detail(client, pid, t["id"])["tracks"]
    v1 = tracks[0]["id"]
    v2 = _track(client, pid, t["id"], kind="video", name="V2")
    v3 = _track(client, pid, t["id"], kind="video", name="V3")
    a1 = _track(client, pid, t["id"], kind="audio", name="A1")
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
    beeps = _cas_audio(client, pid,
                       _beep_wav(tmp_path / "beeps.wav", BEEP_TIMES,
                                 dur_s=60.0))
    spans = [(0, 600), (600, 900), (900, 1150), (1150, 1500),
             (1500, 1560), (1560, 1750), (1750, 1800)]
    shots = []
    scenes = []
    for i, (s0, s1) in enumerate(spans):
        sc = _scene(client, pid, f"C{i}")["scene"]
        sh = _shot(client, pid, sc["id"], f"sh{i}")["shot"]
        shots.append(sh)
        scenes.append(sc)
        _insert(client, pid, t["id"], scene, track_id=v1,
                start_frames=s0, in_frame=s0, out_frame=s1,
                shot_id=sh["id"], scene_id=sc["id"],
                allow_duplicate=True)
    _place(client, pid, t["id"], beeps, a1["id"], at=0)
    # m1 0-930: steady +x mover — smooth + lead target. Never the
    # topmost covering clip (m3's v3 lane outranks v2 through 1200),
    # so it drives no camera resolution and needs no shot provenance.
    m1 = _mk_marker_clip(
        client, pid, t["id"], v2, mark, start=0, frames=930,
        pos_x={"keys": [{"frame": 0, "value": -50.0,
                         "interp": "linear"},
                        {"frame": 929, "value": 50.0,
                         "interp": "linear"}]})
    # m2 splits at shot boundaries — the TOPMOST covering clip drives
    # the camera resolution (compositor draw order), so every piece
    # that outranks m3 must carry its shot's id to resolve the same
    # assignment the v1 clip below it resolves. Diagonal mover —
    # dead-zone + held target; pos keys restate the authored ramp
    # x(f) = -40 + 80f/599, y(f) = -15 + 30f/599 per segment.
    m2a = _mk_marker_clip(  # 930-1200 — masked by m3 on v3 (no shot)
        client, pid, t["id"], v2, mark, start=930, frames=270,
        in_frame=930,
        pos_x={"keys": [{"frame": 0, "value": -40.0,
                         "interp": "linear"},
                        {"frame": 269, "value": -4.07,
                         "interp": "linear"}]},
        pos_y={"keys": [{"frame": 0, "value": -15.0,
                         "interp": "linear"},
                        {"frame": 269, "value": -1.52,
                         "interp": "linear"}]})
    m2b = _mk_marker_clip(  # 1200-1500 — drives: shot s3 → AN
        client, pid, t["id"], v2, mark, start=1200, frames=300,
        in_frame=1200,
        pos_x={"keys": [{"frame": 0, "value": -3.94,
                         "interp": "linear"},
                        {"frame": 299, "value": 35.93,
                         "interp": "linear"}]},
        pos_y={"keys": [{"frame": 0, "value": -1.48,
                         "interp": "linear"},
                        {"frame": 299, "value": 13.49,
                         "interp": "linear"}]},
        shot_id=shots[3]["id"], scene_id=scenes[3]["id"])
    m2c = _mk_marker_clip(  # 1500-1530 — drives: shot s4 → HD
        client, pid, t["id"], v2, mark, start=1500, frames=30,
        in_frame=1500,
        pos_x={"keys": [{"frame": 0, "value": 36.06,
                         "interp": "linear"},
                        {"frame": 29, "value": 40.0,
                         "interp": "linear"}]},
        pos_y={"keys": [{"frame": 0, "value": 13.56,
                         "interp": "linear"},
                        {"frame": 29, "value": 15.0,
                         "interp": "linear"}]},
        shot_id=shots[4]["id"], scene_id=scenes[4]["id"])
    # m3: spatial-bound (linear + cubic), tangent orientation,
    # opacity fade — the multi-layer compositing element. Topmost on
    # v3 through frame 1199, so it splits at shot boundaries exactly
    # like m2 (u(f) = f/1199; o(f) ramps 1.0→0.3→1.0 as authored).
    _mkpath(client, pid, name="MO", geo={
        "version": 1, "closed": False,
        "nodes": [{"id": "a", "x": 10.0, "y": 10.0},
                  {"id": "b", "x": 50.0, "y": 50.0},
                  {"id": "c", "x": 30.0, "y": 20.0}],
        "segments": [{"id": "s1", "kind": "linear"},
                     {"id": "s2", "kind": "cubic",
                      "c1": {"x": 80.0, "y": 80.0},
                      "c2": {"x": -20.0, "y": 60.0}}]})
    mo = _path_id(client, pid, "MO")
    m3_segs = [  # (start, frames, shot idx, u0, u1, o0, o1)
        (0, 600, 0, 0.0, 0.4996, 1.0, 0.3012),
        (600, 300, 1, 0.5004, 0.7498, 0.3, 0.6497),
        (900, 250, 2, 0.7506, 0.9583, 0.6506, 0.9416),
        (1150, 50, 3, 0.9591, 1.0, 0.9424, 1.0)]
    for st_, nf, si, u0, u1, o0, o1 in m3_segs:
        m3 = _mk_marker_clip(
            client, pid, t["id"], v3, mark, start=st_, frames=nf,
            in_frame=st_,
            opacity={"keys": [{"frame": 0, "value": o0,
                               "interp": "linear"},
                              {"frame": nf - 1, "value": o1,
                               "interp": "linear"}]},
            path_id=mo, binding={"orientation": "tangent"},
            shot_id=shots[si]["id"], scene_id=scenes[si]["id"])
        _supdate(client, pid, t["id"], m3, [
            {"op": "spatial.enable", "clip_id": m3, "enabled": True},
            {"op": "progress.set", "clip_id": m3, "frame": 0,
             "value": u0},
            {"op": "progress.set", "clip_id": m3, "frame": nf - 1,
             "value": u1}])
    # cameras: T0 smooth follow on m1 (timeline fallback for s1)
    _mkcam(client, pid, "T0", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    t0 = _cam_id(client, pid, "T0")
    _assign(client, pid, t["id"], t0)
    _mkfollow(client, pid, t0, spec=_target_spec(
        m1, mode="smooth", fallback="refuse",
        smoothing={"tau_seconds": 0.5}), enabled=True)
    # s2: lead=30 on m1 (samples ahead — m1 covers to 930 ≥ 900+30)
    _mkcam(client, pid, "LD", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    c2 = _cam_id(client, pid, "LD")
    _assign(client, pid, t["id"], c2, shot_id=shots[1]["id"])
    _mkfollow(client, pid, c2, spec=_target_spec(
        m1, mode="lead", fallback="refuse",
        temporal={"lead_frames": 30, "lag_frames": 0}),
        enabled=True)
    # s3: dead-zone on m2's live segment, hold covers the 30f gap
    # before m2a starts
    _mkcam(client, pid, "DZ", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    c3 = _cam_id(client, pid, "DZ")
    _assign(client, pid, t["id"], c3, shot_id=shots[2]["id"])
    _mkfollow(client, pid, c3, spec=_target_spec(
        m2a, mode="dead_zone", fallback="hold",
        dead_zone={"w": 0.5, "h": 0.5}), enabled=True)
    # s4: authored camera animation — keyed zoom + rotation, no follow
    _mkcam(client, pid, "AN", spec=_spec(
        zoom={"static_value": None, "enabled": True,
              "keys": [{"id": "z0", "frame": 0, "value": 1.0,
                        "interp": "linear"},
                       {"id": "z1", "frame": 299, "value": 1.4,
                         "interp": "linear"}]},
        rotation_deg=_static(8.0)), enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "AN"),
            shot_id=shots[3]["id"])
    # s5: locked + hold on m2's live segment — m2c ends at 1530, held
    # frames 1530-1559 contribute nothing (authored passthrough)
    _mkcam(client, pid, "HD", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    c5 = _cam_id(client, pid, "HD")
    _assign(client, pid, t["id"], c5, shot_id=shots[4]["id"])
    _mkfollow(client, pid, c5, spec=_target_spec(
        m2c, mode="locked", fallback="hold"), enabled=True)
    # s6: authored static camera (zoom+rotation)
    _mkcam(client, pid, "ST", spec=_spec(
        zoom=_static(1.3), rotation_deg=_static(15.0)), enabled=True)
    _assign(client, pid, t["id"], _cam_id(client, pid, "ST"),
            shot_id=shots[5]["id"])
    # s7: DISABLED camera — explicit neutral fallback
    _mkcam(client, pid, "NU", spec=_spec(zoom=_static(2.5)),
           enabled=False)
    _assign(client, pid, t["id"], _cam_id(client, pid, "NU"),
            shot_id=shots[6]["id"])
    return t


@pytest.mark.usefixtures("media_tools")
def test_qm_60s_staged_cinematic(client, dev_ffmpeg, tmp_path,
                               monkeypatch):
    """QM-C1/C2/C6 — an actual completed 60 s 30 fps export: 1800
    decoded frames, 4 bounded stage windows + final encode, spatial +
    camera + history-dependent follow, authored cuts, decoded audio
    markers at authored timeline positions."""
    pid = make_project(client)["id"]
    t = _sixty_fixture(client, pid, dev_ffmpeg, tmp_path)
    # bounded windows: 256-frame cap → 8 windows on the absolute
    # domain (boundaries incl. 512/1024/1536 asserted below)
    monkeypatch.setattr(mr, "CAMERA_STAGE_MAX_FRAMES", 256)
    p = _preview(client, pid, "timeline.export",
                 {"timeline_id": t["id"], "profile": "source"})
    rt = p["resolved_timeline"]
    r = _commit(client, pid, "timeline.export",
                {"timeline_id": t["id"], "profile": "source",
                 "expected_timeline": {"id": t["id"],
                                       "revision": rt["revision"]},
                 "expected_edl_sha": rt["edl_sha256"]})
    job = wait_for_job(client, pid, r["job_id"], timeout=900)
    assert job["status"] == "succeeded", job.get("error")
    a, _v, j = _out_asset(client, pid, job)
    out = Path(client.app.state.settings.data_dir) / a.uri
    assert out.is_file() and out.stat().st_size > 0

    # C1 — actual completed output: exactly 1800 decoded frames.
    meta = _probe_out(out)
    n = _count_video_frames(out)
    assert n == 1800, f"decoded frame count {n} != 1800"
    fps = Fraction(float(meta.get("fps") or 0)).limit_denominator(1001)
    assert fps == 30, meta.get("fps")
    assert abs(float(meta["duration_s"]) - 60.0) < 0.2
    assert (meta.get("audio_streams") or 0) >= 1

    # C6 — decoded audio markers at authored positions (±~2 frames)
    onsets = _audio_onsets(out)
    exp = sorted(BEEP_TIMES)
    assert len(onsets) >= len(exp) - 1, (
        f"too few decoded markers: {onsets}")
    for t0 in exp:
        got = min((abs(o - t0) for o in onsets), default=9e9)
        assert got <= 0.08, (
            f"audio marker at {t0}s: nearest decoded onset "
            f"{got * 1000:.0f} ms away")

    TOL = 6.0
    # C2 — history-dependent continuity across stage boundaries.
    # Boundary 512 (mid smooth-follow): the EMA-lagged marker centroid
    # advances monotonically through the boundary — no window reset.
    xs = [(_marker_at(_frame(out, f)) or (0.0, 0.0, 0, 0, 0))[0]
          for f in (505, 510, 512, 514, 520)]
    assert all(x2 - x1 > -TOL for x1, x2 in zip(xs, xs[1:])), xs
    # steady-state lag: marker right-of-center while the target moves
    # right; expected lag ≈ v·(1−α)/α for τ=0.5 s @30 fps.
    alpha = 1.0 - math.exp(-1.0 / (0.5 * 30))
    lag_px = (100.0 / 929) * (1 - alpha) / alpha
    assert 79 < xs[2] < 80 + lag_px + TOL, (
        f"smooth lag: expected ≈{80 + lag_px:.1f}, got {xs}")
    # Boundary 1024 (mid dead-zone): the latched camera does not jump —
    # the decoded bg offset is identical before/at/after.
    def bg_off(img):
        g = _blob(img, _is_green_hi)
        return g[0] if g else None
    gA, gB = bg_off(_frame(out, 1022)), bg_off(_frame(out, 1026))
    assert gA is not None and gB is not None
    assert abs(gA - gB) <= TOL + 2, (
        f"dead-zone camera jumped at stage boundary: {gA}→{gB}")
    # Boundary 1536 (inside held target-unavailable region — m2 ended
    # at 1530): the held look-at is identical before/at/after.
    gA, gB, gC = (bg_off(_frame(out, f)) for f in (1534, 1536, 1540))
    assert None not in (gA, gB, gC)
    assert abs(gA - gB) <= TOL and abs(gB - gC) <= TOL, (
        f"held camera drifted at boundary: {gA},{gB},{gC}")
    # Authored CUTS are preserved discontinuities (600 lead-in,
    # 1500 hold-in).
    from PIL import ImageChops

    def diff(i, j):
        return max(e[1] for e in ImageChops.difference(
            _frame(out, i), _frame(out, j)).getextrema())
    # smooth→lead is a look-at step of ~v·(lead+lag) ≈ 4 px of the
    # whole composite — small but a real authored discontinuity vs
    # the interior frame pair.
    assert diff(599, 600) > 8 and diff(599, 600) > 2 * diff(597, 598), (
        f"camera cut at 600 lost: {diff(599, 600)} vs {diff(597, 598)}")
    assert diff(1499, 1500) > 10, "camera cut at 1500 lost"
    # Neutral fallback (1750-1800, disabled camera): identity region —
    # the quadrant plate decodes at authored scale (no marker left).
    assert _marker_at(_frame(out, 1790)) is None
    assert _probe_out(out)["width"] == 160

    # Spatial + opacity: m3's overlay mid-fade — a pinkish blob is
    # visible (alpha≈0.3 attenuates toward the plate, not invisible).
    mid = _frame(out, 600)
    bl = _blob(mid, lambda p: p[0] > 90 and p[2] > 70
               and p[0] > p[1] + 25)
    assert bl is not None, "faded spatial marker missing at 600"
    # dz shot coverage: marker m2 resolves inside 930-1500.
    assert _marker_at(_frame(out, 1100)) is not None

    # Staged lifecycle: intermediates are gone after completion — no
    # residual `{job_id}*` artifacts in the work dir.
    residue = _job_residue(client, pid, j.id)
    assert residue == [], f"stage intermediates leaked: {residue}"


@pytest.mark.usefixtures("media_tools")
def test_qm_direct_staged_follow_parity(client, dev_ffmpeg, tmp_path,
                                        monkeypatch):
    """C3 — the same history-dependent follow program rendered direct
    vs staged: decoded output is equivalent on the canonical
    global-frame authority (no window-local reset)."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30, fps_den=1)
    v1 = _detail(client, pid, t["id"])["tracks"][0]["id"]
    v2 = _track(client, pid, t["id"], kind="video", name="V2")
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
    _insert(client, pid, t["id"], scene, track_id=v1,
            start_frames=0, in_frame=0, out_frame=150)
    m = _mk_marker_clip(
        client, pid, t["id"], v2, mark, start=0, frames=150,
        pos_x={"keys": [{"frame": 0, "value": -40.0,
                         "interp": "linear"},
                        {"frame": 149, "value": 40.0,
                         "interp": "linear"}]})
    _mkcam(client, pid, "F", spec=_spec(zoom=_static(1.0)),
           enabled=True)
    cam = _cam_id(client, pid, "F")
    _assign(client, pid, t["id"], cam)
    _mkfollow(client, pid, cam, spec=_target_spec(
        m, mode="smooth", fallback="refuse",
        smoothing={"tau_seconds": 0.4}), enabled=True)

    direct = _export(client, pid, t["id"], profile="source")
    assert direct["status"] == "succeeded", direct.get("error")
    a, _v, _j = _out_asset(client, pid, direct)
    out_direct = Path(client.app.state.settings.data_dir) / a.uri

    # force the staged submix: 80-frame windows → two windows + final
    monkeypatch.setattr(mr, "CAMERA_STAGE_MAX_FRAMES", 80)
    staged = _export(client, pid, t["id"], profile="source")
    assert staged["status"] == "succeeded", staged.get("error")
    a, _v, _j = _out_asset(client, pid, staged)
    out_staged = Path(client.app.state.settings.data_dir) / a.uri

    assert _count_video_frames(out_direct) == \
        _count_video_frames(out_staged) == 150
    from PIL import ImageChops
    worst = 0
    worst_geo = 0.0
    for f in (0, 40, 78, 79, 80, 81, 110, 149):
        da, db = _frame(out_direct, f), _frame(out_staged, f)
        d = max(e[1] for e in ImageChops.difference(da, db).getextrema())
        worst = max(worst, d)
        ca, cb = _marker_at(da), _marker_at(db)
        if ca and cb:
            worst_geo = max(worst_geo, abs(ca[0] - cb[0]),
                            abs(ca[1] - cb[1]))
    # bounded equivalence: window-boundary frames carry the identical
    # follow trajectory — centroid parity is the semantic check; the
    # LSB bound covers only encoder noise between two encodes.
    assert worst_geo <= 2.0, (
        f"follow trajectory diverged {worst_geo}px at window boundary")
    assert worst <= 16, f"direct/staged pixel divergence {worst} LSB"


@pytest.mark.usefixtures("media_tools")
def test_qm_rational_fractional_rate(client, dev_ffmpeg, tmp_path):
    """C4 — a 30000/1001 timeline over a 30 fps source maps the exact
    rational frame count: 4 s → 119.88 tl frames → 120 decoded."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30000, fps_den=1001)
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    # 120 source frames @30 fps = 4 s → 119.88 timeline frames → 120
    _insert(client, pid, t["id"], scene, in_frame=0, out_frame=120)
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")
    a, _v, _j = _out_asset(client, pid, job)
    out = Path(client.app.state.settings.data_dir) / a.uri
    n = _count_video_frames(out)
    assert n == 120, n
    meta = _probe_out(out)
    assert 3.9 < float(meta["duration_s"]) < 4.1


@pytest.mark.usefixtures("media_tools")
def test_qm_original_media_authority_over_proxy(client, dev_ffmpeg,
                                              tmp_path):
    """C5 — final export renders ORIGINAL media while a ready P-3
    proxy row exists: distinguishable proxy bytes are never
    substituted."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30, fps_den=1)
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
    _insert(client, pid, t["id"], scene, in_frame=0, out_frame=60)
    # ready proxy row whose CAS bytes are the MAGENTA marker — a
    # wrong substitution decodes solid magenta instead of quadrants.
    from app.db.models import (AssetFile, MediaProxy, StorageLocation,
                               new_id)
    with client.app.state.session_factory() as s:
        loc = s.query(StorageLocation).first()
        if s.get(AssetFile, mark["sha256"]) is None:
            s.add(AssetFile(sha256=mark["sha256"],
                            storage_location_id=loc.id if loc else None,
                            rel_path=f"blobs/{mark['sha256'][:2]}/"
                                     f"{mark['sha256']}",
                            byte_size=1, status="ready"))
        s.add(MediaProxy(id=new_id(), project_id=pid,
                         source_asset_id=scene["id"],
                         source_version_id=scene["version_id"],
                         source_sha256=scene["sha256"],
                         profile="p720", fingerprint="qm-proxy",
                         proxy_sha256=mark["sha256"], status="ready"))
        s.commit()
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")
    a, _v, _j = _out_asset(client, pid, job)
    out = Path(client.app.state.settings.data_dir) / a.uri
    img = _frame(out, 10)
    assert _marker_at(img) is None, \
        "proxy bytes substituted — output is solid magenta"
    # original quadrants decoded (TL red at its authored position)
    r, g, b = img.getpixel((40, 30))
    assert r > 110 and r > g + 60 and r > b + 60, (r, g, b)


# ── Package D — lifecycle + refusal qualification ─────────────────

@pytest.mark.usefixtures("media_tools")
def test_qm_staged_cancel_cleans_intermediates(client, dev_ffmpeg,
                                             tmp_path, monkeypatch):
    """D2 — cancelling mid-render leaves no published output and no
    residual stage intermediates; sources are untouched."""
    pid = make_project(client)["id"]
    t = _tl(client, pid, fps_num=30, fps_den=1)
    scene = _cas_video(client, pid, _scene_src(dev_ffmpeg), "sc.mp4")
    mark = _cas_video(client, pid, _marker_src(dev_ffmpeg), "mk.mp4")
    _insert(client, pid, t["id"], scene, in_frame=0, out_frame=900)
    v2 = _track(client, pid, t["id"], kind="video", name="V2")
    m = _mk_marker_clip(client, pid, t["id"], v2, mark,
                        start=0, frames=900)
    _mkcam(client, pid, "F", spec=_spec(zoom=_static(1.2)),
           enabled=True)
    cam = _cam_id(client, pid, "F")
    _assign(client, pid, t["id"], cam)
    _mkfollow(client, pid, cam, spec=_target_spec(
        m, mode="smooth", fallback="refuse",
        smoothing={"tau_seconds": 0.3}), enabled=True)
    monkeypatch.setattr(mr, "CAMERA_STAGE_MAX_FRAMES", 200)
    r = _commit(client, pid, "timeline.export",
                {"timeline_id": t["id"], "profile": "source"})
    jid = r["job_id"]
    resp = None
    deadline = time.time() + 30
    while time.time() < deadline:
        st = next((x for x in client.get(
            f"/api/projects/{pid}/jobs").json() if x["id"] == jid),
            None)
        if st and st["status"] == "running":
            resp = client.post(f"/api/jobs/{jid}/cancel")
            break
        if st and st["status"] in ("succeeded", "failed", "cancelled"):
            pytest.fail(f"job reached {st['status']} before cancel")
        time.sleep(0.05)
    assert resp is not None and resp.status_code == 200
    job = wait_for_job(client, pid, jid, timeout=120)
    assert job["status"] == "cancelled"
    a, _v, j = _out_asset(client, pid, job)
    assert a is None  # never published
    residue = _job_residue(client, pid, jid)
    assert residue == [], f"cancel left residuals: {residue}"


# ── Package E — F02 neutral-routing regression coverage ───────────

def test_neutral_channels_keep_v1_document(client):
    """F02 correction: provably-neutral committed channels no longer
    force the lossy re-encode — the layout serializes as ade-edl/1
    (identity transform ⇒ copy path is byte-exact on ANY encoder)."""
    pid = make_project(client)["id"]
    t = _tl(client, pid)
    _insert(client, pid, t["id"], _video(client, pid))
    cid = _detail(client, pid, t["id"])["clips"][0]["id"]
    _set_anim(client, cid, {"channels": [
        _qch("pos_x", keys=[{"frame": 0, "value": 0.0,
                             "interp": "hold"}]),
        _qch("opacity", static=1.0)]})
    e = client.get(
        f"/api/projects/{pid}/timelines/{t['id']}/edl?version=1")
    assert e.status_code == 200, e.text
    assert e.json()["format"] == "ade-edl/1"


def test_nonneutral_channels_still_v2(client):
    """Provability boundary: a non-default static AND bezier-equal
    endpoints keep the v2 route — never a silent neutral flatten."""
    pid = make_project(client)["id"]
    t = _tl(client, pid)
    _insert(client, pid, t["id"], _video(client, pid))
    cid = _detail(client, pid, t["id"])["clips"][0]["id"]
    _set_anim(client, cid, {"channels": [
        _qch("pos_x", static=40.0)]})
    e = client.get(
        f"/api/projects/{pid}/timelines/{t['id']}/edl?version=1")
    assert e.status_code == 409
    _set_anim(client, cid, {"channels": [_qch(
        "pos_x", keys=[{"frame": 0, "value": 0.0, "interp": "bezier"},
                       {"frame": 24, "value": 0.0,
                        "interp": "bezier"}])]})
    e = client.get(
        f"/api/projects/{pid}/timelines/{t['id']}/edl?version=1")
    assert e.status_code == 409, e.text
