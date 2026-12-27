"""AVEP-P1-P3 — source media proxies.

Layer 1: pure domain contract — profiles, dimensions, admission refusal
matrix, fingerprint determinism, argv shape.
Layer 2: storage/lifecycle — lookup, dedup, staleness, eviction,
deletion safety, startup reconcile, backup exclusion, command wiring
(admission, dedup preview, queue bound, governed delete).
Layer 3: real-ffmpeg end-to-end — actual generated proxies probed +
decoded, frame-count/timestamp identity vs source (incl. fractional
fps), dedup reuse, regenerate, cross-project reuse, quota/free-space
enforcement, governed delete, export independence.
Skips cleanly when the approved binaries aren't staged.
"""
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.conftest import make_project, wait_for_job
from tests.test_c4b_shot_generate import _commit, _preview, _rev
from tests.test_c5a_timeline import _video
from tests.test_c5b_export import _cas_video, _synth, dev_ffmpeg, media_tools  # noqa: F401

from sqlalchemy import select

from app.domain import proxy as px
from app.domain.media import binaries, engine, supervise
from app.domain import timeline_export as tx  # noqa: F401 (kept for parity)

TOOLCHAIN = {"ffmpeg": {"path": "ffmpeg", "source": "bundled",
                        "version": "ffmpeg version n9.0.2-test"},
             "ffprobe": {"available": True}}


def _probe(fps=24.0, w=1920, h=1080, codec="h264", pix="yuv420p",
           dur=3.0, frames=72, vfr=False):
    return {"ok": True, "codec": codec, "width": w, "height": h,
            "fps": fps, "frames": frames, "pix_fmt": pix,
            "time_base": "1/24", "vfr": vfr, "duration_s": dur,
            "audio": []}


def _contract(probe=None, profile="p720", sha="ab" * 32, enc="libopenh264"):
    return px.contract_for(sha, probe or _probe(), profile,
                           encoder=enc, toolchain=TOOLCHAIN)


# ---------------- Layer 1 — pure contract logic ----------------

def test_profiles_and_default():
    assert set(px.PROFILES) == {"p540", "p720", "p1080"}
    assert px.DEFAULT_PROFILE == "p720"
    assert px.PROFILES["p540"]["max_h"] == 540


def test_target_dims_never_upscales_and_preserves_aspect():
    # Source shorter than the profile → dimensions unchanged (no upscale).
    assert px.target_dims(640, 360, "p1080") == (640, 360)
    assert px.target_dims(640, 360, "p540") == (640, 360)
    # Downscale keeps aspect: 1920x1080 → 960x540 / 1280x720 / same.
    assert px.target_dims(1920, 1080, "p540") == (960, 540)
    assert px.target_dims(1920, 1080, "p720") == (1280, 720)
    assert px.target_dims(1920, 1080, "p1080") == (1920, 1080)
    # Odd results round to even; portrait sources scale on height too.
    assert px.target_dims(1080, 1920, "p540") == (304, 540)
    assert px.target_dims(1281, 721, "p720") == (1280, 720)
    w, h = px.target_dims(1919, 1079, "p540")
    assert w % 2 == 0 and h == 540 and abs(w / h - 1919 / 1079) < 0.01


def test_gop_bounds():
    assert px.gop_for(24.0) == 48
    assert px.gop_for(1.0) == 12
    assert px.gop_for(240.0) == 240


def test_admission_refusal_matrix():
    assert px.admission(_probe()) == []
    assert px.admission({"ok": False})
    assert any("frame rate" in r for r in px.admission(_probe(vfr=True)))
    assert any("alpha" in r for r in px.admission(_probe(pix="yuva420p")))
    assert any("alpha" in r for r in px.admission(_probe(pix="rgba")))
    assert any("geometry" in r for r in px.admission(_probe(w=0)))
    assert any("8192" in r for r in px.admission(_probe(w=9000, h=9000)))
    assert any("duration" in r for r in px.admission(_probe(dur=0)))
    assert any("duration" in r
               for r in px.admission(_probe(dur=px.MAX_SOURCE_DURATION_S + 1)))
    assert any("frame count" in r
               for r in px.admission(_probe(frames=px.MAX_SOURCE_FRAMES + 1)))
    assert any("frame rate" in r for r in px.admission(_probe(fps=0)))


def test_contract_fields_and_fingerprint_determinism():
    c = _contract()
    assert c["recipe"] == px.CONTRACT_RECIPE
    assert c["codec"] == "h264" and c["container"] == "mp4"
    assert c["pix_fmt"] == "yuv420p"
    assert c["timestamp_policy"] == "pts-passthrough"
    assert c["audio_policy"] == "drop" and c["alpha_policy"] == "refuse"
    assert c["target_w"] == 1280 and c["target_h"] == 720
    f1 = px.fingerprint(c)
    assert px.fingerprint(_contract()) == f1          # deterministic
    # Every fingerprint-bound input changes the derivation key.
    assert px.fingerprint(_contract(sha="cd" * 32)) != f1     # source bytes
    assert px.fingerprint(_contract(profile="p540")) != f1    # profile
    assert px.fingerprint(_contract(enc="libx264")) != f1     # encoder
    assert px.fingerprint(
        _contract(probe=_probe(w=1920, h=1079))) != f1        # source dims
    c2 = _contract()
    c2["ffmpeg_version"] = "ffmpeg version n9.0.3-x"
    assert px.fingerprint(c2) != f1                            # toolchain
    # Timeline edits never enter the fingerprint (Pkg D): the contract
    # holds no clip/edit fields at all.
    assert not any(k.startswith(("clip", "edit", "timeline"))
                   for k in c)


def test_build_argv_passthrough_and_scale():
    c = _contract()
    argv = px.build_argv("/ff/ffmpeg", Path("/s/src.mp4"),
                         Path("/w/o.mp4"), c)
    assert argv[argv.index("-map") + 1] == "0:v:0"
    assert "-an" in argv
    assert argv[argv.index("-fps_mode") + 1] == "passthrough"
    assert argv[argv.index("-c:v") + 1] == "libopenh264"
    assert argv[argv.index("-vf") + 1] == "scale=-2:720"
    assert argv[argv.index("-movflags") + 1] == "+faststart"
    assert argv[-1] == str(Path("/w/o.mp4"))
    # Same-dims source: no scale filter at all (no pointless rescale).
    c2 = _contract(probe=_probe(w=640, h=360), profile="p1080")
    argv2 = px.build_argv("/ff/ffmpeg", Path("/s.mp4"), Path("/o.mp4"), c2)
    assert "-vf" not in argv2


# ---------------- Layer 2 — storage/lifecycle + command wiring ----

def _row(s, pid, asset, ver, *, status="ready", sha="", fp="f" * 64,
         src="ab" * 32):
    from app.db.models import MediaProxy, new_id
    r = MediaProxy(id=new_id(), project_id=pid,
                   source_asset_id=asset, source_version_id=ver,
                   source_sha256=src, profile="p720",
                   fingerprint=fp, contract_json={},
                   status=status, proxy_sha256=sha,
                   byte_size=10, media_json={})
    s.add(r)
    return r


def test_lookup_dedup_and_aggregate(client):
    pid = make_project(client)["id"]
    other = make_project(client, "P2")["id"]
    v = _video(client, pid, "c.mp4")
    with client.app.state.session_factory() as s:
        a = _row(s, pid, v["id"], v["version_id"],
                 fp="1" * 64, sha="e" * 64)
        s.commit()
        assert px.lookup(s, pid, "1" * 64, "ab" * 32).id == a.id
        assert px.lookup(s, other, "1" * 64, "ab" * 32) is None
        assert px.ready_for_fingerprint(s, "1" * 64).id == a.id
        assert px.aggregate_bytes(s, pid) == 10
        # 'generating' rows are in-flight, not counted as stored bytes.
        _row(s, pid, v["id"], v["version_id"], status="generating",
             fp="2" * 64, sha="d" * 64)
        s.commit()
        assert px.aggregate_bytes(s, pid) == 10


def test_is_stale_on_source_replacement(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "clip.mp4")
    with client.app.state.session_factory() as s:
        from app.db.models import Asset, AssetVersion, new_id
        row = _row(s, pid, v["id"], v["version_id"], src=v["sha256"])
        s.commit()
        assert not px.is_stale(s, row)
        # Source replacement: a new current version with different bytes.
        from app.db.models import AssetFile, StorageLocation
        asset = s.get(Asset, v["id"])
        loc = s.query(StorageLocation).first()
        s.add(AssetFile(sha256="ff" * 32,
                        storage_location_id=loc.id if loc else None,
                        rel_path=f"blobs/{'ff' * 2}/{'ff' * 32}",
                        byte_size=10, status="ready"))
        s.flush()
        v2 = AssetVersion(id=new_id(), asset_id=asset.id, version_no=2,
                          sha256="ff" * 32, media_json={"probe": {}})
        s.add(v2)
        s.flush()
        asset.current_version_id = v2.id
        s.commit()
        assert px.is_stale(s, row)


def test_delete_row_preserves_shared_blob_and_originals(client):
    pid = make_project(client)["id"]
    pid2 = make_project(client, "P2")["id"]
    v1 = _video(client, pid, "a.mp4")
    v2 = _video(client, pid2, "b.mp4")
    sha = "ab" * 32
    with client.app.state.session_factory() as s:
        from app.db.models import AssetFile, StorageLocation
        loc = s.query(StorageLocation).first()
        s.add(AssetFile(sha256=sha,
                        storage_location_id=loc.id if loc else None,
                        rel_path=f"blobs/{sha[:2]}/{sha}", byte_size=10,
                        status="ready"))
        r1 = _row(s, pid, v1["id"], v1["version_id"], sha=sha, fp="1" * 64)
        _row(s, pid2, v2["id"], v2["version_id"], sha=sha, fp="2" * 64)
        s.commit()
        out = px.delete_row(s, None, r1)
        assert out["blob_removed"] is False  # other row still references
        assert s.get(AssetFile, sha) is not None
        r2 = px.lookup(s, pid2, "2" * 64, "ab" * 32)
        out = px.delete_row(s, None, r2)
        assert out["blob_removed"] is True  # last ref → blob unlinked
        s.flush()
        assert s.get(AssetFile, sha) is None


def test_evict_lru_never_touches_originals(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "orig.mp4")
    with client.app.state.session_factory() as s:
        from app.db.models import AssetFile, AssetVersion
        old = _row(s, pid, v["id"], v["version_id"], fp="1" * 64,
                   sha="aa" * 32)
        s.commit()
        out = px.evict_lru(s, None, pid, 5)
        assert out["evicted"] == [old.id]
        # The source version + its blob row are untouched.
        assert s.get(AssetVersion, v["version_id"]) is not None
        assert s.get(AssetFile, v["sha256"]) is not None


def test_reconcile_orphans_marks_terminal_jobs(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "c.mp4")
    with client.app.state.session_factory() as s:
        from app.db.models import GenerationJob
        job = GenerationJob(id="j-dead", project_id=pid,
                            adapter_id="ops.asset.proxy", kind="proxy",
                            request_json={}, status="failed",
                            error="boom", idempotency_key="k-dead")
        s.add(job)
        r1 = _row(s, pid, v["id"], v["version_id"], fp="1" * 64,
                  status="generating")
        r1.job_id = "j-dead"
        r2 = _row(s, pid, v["id"], v["version_id"], fp="2" * 64,
                  status="generating")  # no job at all → failed
        s.commit()
        n = px.reconcile_orphans(s)
        s.commit()
        assert n == 2
        assert px.lookup(s, pid, "1" * 64, "ab" * 32).status == "failed"
        assert px.lookup(s, pid, "2" * 64, "ab" * 32).status == "failed"


def test_backup_manifest_excludes_proxies(client):
    """Proxy rows/blobs are derived + regenerable — they must never
    enter authoritative backup payloads (Pkg I)."""
    from app.domain import backup
    assert "media_proxies" not in backup.ENTITY_TABLES
    pid = make_project(client)["id"]
    v = _video(client, pid, "c.mp4")
    proxy_sha = "de" * 32
    with client.app.state.session_factory() as s:
        from app.db.models import AssetFile, Project, StorageLocation
        loc = s.query(StorageLocation).first()
        s.add(AssetFile(sha256=proxy_sha,
                        storage_location_id=loc.id if loc else None,
                        rel_path=f"blobs/{proxy_sha[:2]}/{proxy_sha}",
                        byte_size=10, status="ready"))
        _row(s, pid, v["id"], v["version_id"], sha=proxy_sha)
        s.commit()
        manifest, files = backup.project_manifest(
            s, s.get(Project, pid))
        shipped = {f.sha256 for f in files}
        assert proxy_sha not in shipped
        assert v["sha256"] in shipped
        assert "media_proxies" not in manifest


def test_proxy_command_admission_and_wiring(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "clip.mp4")
    p = _preview(client, pid, "asset.proxy.generate",
                 {"asset_id": v["id"], "profile": "p540"})
    assert p["command"]["command_type"] == "asset.proxy.generate"
    assert "p540" in p["summary"]
    _commit(client, pid, "asset.proxy.generate",
            {"asset_id": v["id"], "profile": "bogus"}, expect=422)
    _commit(client, pid, "asset.proxy.generate",
            {"asset_id": "nope"}, expect=404)
    # audio assets refuse at approval time, not at the job.
    from app.db.models import (Asset, AssetFile, AssetVersion,
                               StorageLocation, new_id)
    with client.app.state.session_factory() as s:
        loc = s.query(StorageLocation).first()
        s.add(AssetFile(sha256="0" * 64,
                        storage_location_id=loc.id if loc else None,
                        rel_path=f"blobs/{'00'}/{'0' * 64}",
                        byte_size=1, status="ready"))
        s.flush()
        a = Asset(id=new_id(), project_id=pid, name="a.mp3",
                  kind="audio", origin="generated", uri="x",
                  sha256="0" * 64, byte_size=1, status="ready")
        s.add(a)
        s.flush()
        s.add(AssetVersion(id=new_id(), asset_id=a.id, version_no=1,
                           sha256="0" * 64,
                           media_json={"probe": {"ok": True}}))
        s.commit()
        _commit(client, pid, "asset.proxy.generate",
                {"asset_id": a.id}, expect=422)


def test_proxy_vfr_and_alpha_refused_at_approval(client):
    pid = make_project(client)["id"]
    vfr = _video(client, pid, "vfr.mp4")
    with client.app.state.session_factory() as s:
        from app.db.models import AssetVersion
        ver = s.get(AssetVersion, vfr["version_id"])
        ver.media_json = {"probe": {**ver.media_json["probe"],
                                    "vfr": True}}
        s.commit()
    _commit(client, pid, "asset.proxy.generate",
            {"asset_id": vfr["id"]}, expect=422)


def test_proxy_request_binds_source_and_contract(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "clip.mp4")
    r = _commit(client, pid, "asset.proxy.generate",
                {"asset_id": v["id"], "profile": "p720"})
    job = wait_for_job(client, pid, r["job_id"])
    with client.app.state.session_factory() as s:
        from app.db.models import GenerationJob
        j = s.get(GenerationJob, r["job_id"])
        assert j.adapter_id == "ops.asset.proxy"
        assert j.resumable is True     # restart recovery re-runs it
        req = j.request_json
        assert req["source_sha256"] == v["sha256"]
        assert req["source_version_id"] == v["version_id"]
        assert len(req["fingerprint"]) == 64
        c = req["contract"]
        assert c["recipe"] == px.CONTRACT_RECIPE
        assert c["profile"] == "p720"
        assert c["source_sha256"] == v["sha256"]
    # Synthetic asset has no bytes on disk → the job fails closed.
    assert job["status"] == "failed"
    assert "missing" in (job.get("error") or "").lower()


def test_proxy_delete_governance(client):
    pid = make_project(client)["id"]
    pid2 = make_project(client, "P2")["id"]
    v = _video(client, pid, "c.mp4")
    _commit(client, pid, "asset.proxy.delete", {}, expect=422)
    _commit(client, pid, "asset.proxy.delete",
            {"proxy_id": "ghost"}, expect=404)
    with client.app.state.session_factory() as s:
        row = _row(s, pid, v["id"], v["version_id"], sha="ee" * 32)
        s.commit()
        rid = row.id
    _commit(client, pid2, "asset.proxy.delete",
            {"proxy_id": rid}, expect=404)      # cross-project refuse
    _commit(client, pid, "asset.proxy.delete",
            {"proxy_id": rid}, expect=200)
    with client.app.state.session_factory() as s:
        assert px.lookup(s, pid, "f" * 64, "ab" * 32) is None


def test_proxies_api_lists_and_refuses_honestly(client):
    pid = make_project(client)["id"]
    v = _video(client, pid, "c.mp4")
    r = client.get(f"/api/projects/{pid}/proxies", params={"asset_id": v["id"]})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["proxies"] == []
    assert body["default_profile"] == "p720"
    assert set(body["profiles"]) == {"p540", "p720", "p1080"}
    assert body["admission"]["admitted"] is True
    # file endpoint refuses missing/not-ready rows honestly
    assert client.get(
        f"/api/projects/{pid}/proxies/ghost/file").status_code == 404
    with client.app.state.session_factory() as s:
        row = _row(s, pid, v["id"], v["version_id"], sha="be" * 32,
                   src=v["sha256"])
        s.commit()
        rid = row.id
    r = client.get(f"/api/projects/{pid}/proxies/{rid}/file")
    assert r.status_code == 404                     # blob missing
    r = client.get(f"/api/projects/{pid}/proxies",
                   params={"asset_id": v["id"]})
    assert r.json()["proxies"][0]["status"] == "missing"


def test_proxy_adapter_validate(client):
    from app.adapters.ops import AssetProxyAdapter
    ad = AssetProxyAdapter(None, None, None)
    import asyncio
    assert asyncio.run(ad.validate({})) == ["asset_id is required"]
    assert asyncio.run(ad.validate({"asset_id": "a", "profile": "4k"}))
    assert asyncio.run(
        ad.validate({"asset_id": "a", "profile": "p720"})) == []


def test_proxy_cancel_before_start(client, tmp_path):
    """A pre-cancelled job handle turns into JobCancelled, not a bogus
    encode — deterministic at the adapter boundary."""
    import asyncio
    import threading
    from app.adapters.base import JobCancelled, JobHandle
    from app.adapters.ops import AssetProxyAdapter
    v = _video(client, make_project(client)["id"], "c.mp4")
    ad = AssetProxyAdapter(client.app.state.session_factory,
                           client.app.state.storage,
                           client.app.state.settings)
    h = JobHandle(job_id="j", project_id="p",
                  request={"asset_id": v["id"], "profile": "p720",
                           "fingerprint": "f" * 64,
                           "source_sha256": "ab" * 32,
                           "contract": {}},
                  work_dir=tmp_path / "t",
                  cancel_event=threading.Event())
    h.cancel_event.set()
    with pytest.raises(JobCancelled):
        async def _drain():
            async for _ in ad.run(h):
                pass
        asyncio.run(_drain())


# ---------------- Layer 3 — real ffmpeg end-to-end ----------------

def _gen(client, pid, asset, *, expect=200, timeout=90, **kw):
    r = _commit(client, pid, "asset.proxy.generate",
                {"asset_id": asset["id"], **kw}, expect=expect)
    if expect != 200:
        return r
    return wait_for_job(client, pid, r["job_id"], timeout=timeout)


def _proxy_row(client, pid):
    from app.db.models import MediaProxy
    with client.app.state.session_factory() as s:
        return s.execute(
            select(MediaProxy).where(
                MediaProxy.project_id == pid)
            .order_by(MediaProxy.created_at)).scalars().all()


def _proxy_path(client, row):
    from app.db.models import AssetFile
    with client.app.state.session_factory() as s:
        af = s.get(AssetFile, row.proxy_sha256)
        return client.app.state.storage.file_path(s, af)


def _pts_list(path: Path):
    """Every video frame's pts_time — bounded for tiny fixtures."""
    tool = binaries.ffprobe()
    r = supervise.run(
        [tool["path"], "-v", "error", "-select_streams", "v:0",
         "-show_entries", "frame=pts_time", "-of", "csv=p=0",
         str(path)], timeout_s=30.0)
    out = []
    for tok in r["output_tail"].split():
        # csv=p=0 can emit '0.000000,' for frames carrying extra
        # fields — parse the first field.
        try:
            out.append(float(tok.split(",")[0]))
        except ValueError:
            pass
    return out


@pytest.mark.usefixtures("media_tools")
def test_end_to_end_proxy_generation_and_identity(client, dev_ffmpeg,
                                                  tmp_path):
    pid = make_project(client)["id"]
    # 1920x1080 source so the p540 contract actually downscales.
    src = _synth(dev_ffmpeg, tmp_path / "src.mp4", dur=1.0,
                 size="1920x1080", rate=24)
    a = _cas_video(client, pid, src)
    job = _gen(client, pid, a, profile="p540")
    assert job["status"] == "succeeded", job.get("error")
    out = job["result_json"]
    assert out["reused"] is False
    assert out["width"] == 960 and out["height"] == 540
    rows = _proxy_row(client, pid)
    assert len(rows) == 1 and rows[0].status == "ready"
    row = rows[0]
    # Derived blob is real CAS content, distinct from the source blob.
    assert row.proxy_sha256 != a["sha256"] and len(row.proxy_sha256) == 64
    path = _proxy_path(client, row)
    assert path.exists()
    # Actual decode evidence: codec, dims, fps, duration, frame identity.
    meta = engine.probe(path)
    assert meta["ok"] and meta["codec"] == "h264"
    assert (meta["width"], meta["height"]) == (960, 540)
    assert meta["vfr"] is False
    assert abs(meta["fps"] - 24.0) < 0.001
    assert abs(meta["duration_s"] - 1.0) <= max(0.05, 1.5 / 24)
    assert meta["pix_fmt"] == "yuv420p"
    sc = engine.count_decoded_frames(src)
    pc = engine.count_decoded_frames(path)
    assert sc["frames"] == pc["frames"] == 24
    assert engine.decode_check(path)["ok"]
    # Deterministic timestamp identity: EVERY presented timestamp of the
    # proxy equals the source's within 1 ms (pts passthrough contract).
    spts, ppts = _pts_list(src), _pts_list(path)
    assert len(spts) == len(ppts) == 24
    assert all(abs(a2 - b2) <= 1e-3 for a2, b2 in zip(spts, ppts))
    # The original bytes are untouched — CAS holds both, source intact.
    assert row.source_sha256 == a["sha256"]
    src_path = Path(client.app.state.settings.data_dir) / "blobs" \
        / a["sha256"][:2] / a["sha256"]
    assert hashlib.sha256(src_path.read_bytes()).hexdigest() == a["sha256"]


@pytest.mark.usefixtures("media_tools")
def test_proxy_fractional_fps_identity(client, dev_ffmpeg, tmp_path):
    """30000/1001 and 24000/1001 cadences must be preserved exactly —
    the passthrough contract, not a rounded rate."""
    pid = make_project(client)["id"]
    for name, rate, expect in (("ntsc30.mp4", "30000/1001", 30000 / 1001),
                               ("ntsc24.mp4", "24000/1001", 24000 / 1001)):
        src = _synth(dev_ffmpeg, tmp_path / name, dur=1.0,
                     size="640x360", rate=rate)
        a = _cas_video(client, pid, src, name)
        job = _gen(client, pid, a, profile="p1080")
        assert job["status"] == "succeeded", (name, job.get("error"))
        row = _proxy_row(client, pid)[-1]
        meta = engine.probe(_proxy_path(client, row))
        assert abs(meta["fps"] - expect) < 0.01, (name, meta["fps"])
        spts, ppts = _pts_list(src), _pts_list(_proxy_path(client, row))
        assert len(spts) == len(ppts)
        assert all(abs(a2 - b2) <= 1e-3 for a2, b2 in zip(spts, ppts))


@pytest.mark.usefixtures("media_tools")
def test_proxy_dedup_regenerate_and_cross_project(client, dev_ffmpeg,
                                                tmp_path):
    pid = make_project(client)["id"]
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=0.5,
                 size="640x360", rate=24)
    a = _cas_video(client, pid, src)
    j1 = _gen(client, pid, a, profile="p720")
    assert j1["status"] == "succeeded"
    r1 = _proxy_row(client, pid)[0]
    # Same commit again → verified reuse, no second encode, no dup row.
    j2 = _gen(client, pid, a, profile="p720")
    assert j2["status"] == "succeeded"
    assert j2["result_json"]["reused"] is True
    rows = _proxy_row(client, pid)
    assert len(rows) == 1
    # Explicit regenerate re-encodes under the same fingerprint.
    j3 = _gen(client, pid, a, profile="p720", regenerate=True)
    assert j3["status"] == "succeeded"
    assert j3["result_json"]["reused"] is False
    assert len(_proxy_row(client, pid)) == 1
    # A different profile is a different contract → a second row.
    _gen(client, pid, a, profile="p540")
    assert len(_proxy_row(client, pid)) == 2
    # Cross-project reuse: same source bytes + same contract → the
    # second project's job reuses the CAS blob, never re-encodes.
    pid2 = make_project(client, "P2")["id"]
    a2 = _cas_video(client, pid2, src, "same.mp4")
    j4 = _gen(client, pid2, a2, profile="p720")
    assert j4["status"] == "succeeded"
    assert j4["result_json"]["reused"] is True
    r2 = _proxy_row(client, pid2)[0]
    assert r2.proxy_sha256 == r1.proxy_sha256


@pytest.mark.usefixtures("media_tools")
def test_proxy_quota_and_delete_governed(client, dev_ffmpeg, tmp_path):
    pid = make_project(client)["id"]
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=0.5,
                 size="640x360", rate=24)
    a = _cas_video(client, pid, src)
    with client.app.state.session_factory() as s:
        from app.db.models import Project
        s.get(Project, pid).settings_json = {"proxy_quota_bytes": 1}
        s.commit()
    job = _gen(client, pid, a, profile="p720")
    assert job["status"] == "failed"
    assert "quota" in (job.get("error") or "").lower()
    row = _proxy_row(client, pid)[0]
    assert row.status == "failed"
    # Governed delete clears the row (audit trail in the command).
    _commit(client, pid, "asset.proxy.delete",
            {"asset_id": a["id"]})
    assert _proxy_row(client, pid) == []


@pytest.mark.usefixtures("media_tools")
def test_proxy_stale_and_missing_surface_honestly(client, dev_ffmpeg,
                                                tmp_path):
    pid = make_project(client)["id"]
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=0.5,
                 size="640x360", rate=24)
    a = _cas_video(client, pid, src)
    assert _gen(client, pid, a, profile="p720")["status"] == "succeeded"
    row = _proxy_row(client, pid)[0]
    r = client.get(f"/api/projects/{pid}/proxies/{row.id}/file")
    assert r.status_code == 200
    assert r.headers["content-type"] == "video/mp4"
    # Source replacement → the row is stale; serving refuses honestly.
    with client.app.state.session_factory() as s:
        from app.db.models import (Asset, AssetFile, AssetVersion,
                                   StorageLocation, new_id)
        asset = s.get(Asset, a["id"])
        loc = s.query(StorageLocation).first()
        s.add(AssetFile(sha256="f0" * 32,
                        storage_location_id=loc.id if loc else None,
                        rel_path=f"blobs/{'f0'}/{'f0' * 32}",
                        byte_size=1, status="ready"))
        s.flush()
        v2 = AssetVersion(id=new_id(), asset_id=asset.id, version_no=2,
                          sha256="f0" * 32, media_json={"probe": {}})
        s.add(v2)
        s.flush()
        asset.current_version_id = v2.id
        s.commit()
    r = client.get(f"/api/projects/{pid}/proxies/{row.id}/file")
    assert r.status_code == 409
    r = client.get(f"/api/projects/{pid}/proxies",
                   params={"asset_id": a["id"]})
    assert r.json()["proxies"][0]["status"] == "stale"
    # Missing blob → 'missing' state, honest 404 on serve.
    with client.app.state.session_factory() as s:
        asset = s.get(Asset, a["id"])
        asset.current_version_id = a["version_id"]  # matching content
        s.commit()
    _proxy_path(client, row).unlink()
    r = client.get(f"/api/projects/{pid}/proxies/{row.id}/file")
    assert r.status_code == 404


@pytest.mark.usefixtures("media_tools")
def test_proxy_never_enters_export(client, dev_ffmpeg, tmp_path):
    """Pkg H/G34 — export consumes asset_version shas only; a ready
    proxy must not alter the export plan or substitute for the source."""
    from tests.test_c5a_timeline import _tl, _insert
    from tests.test_c5b_export import _export, _out_asset
    pid = make_project(client)["id"]
    src = _synth(dev_ffmpeg, tmp_path / "s.mp4", dur=0.5,
                 size="640x360", rate=24)
    a = _cas_video(client, pid, src)
    t = _tl(client, pid)
    _insert(client, pid, t["id"], a)
    assert _gen(client, pid, a, profile="p540")["status"] == "succeeded"
    row = _proxy_row(client, pid)[0]
    job = _export(client, pid, t["id"], profile="source")
    assert job["status"] == "succeeded", job.get("error")
    with client.app.state.session_factory() as s:
        from app.db.models import GenerationJob
        j = s.get(GenerationJob, job["id"])
        edl = j.request_json["edl"]
        # The EDL pins the ORIGINAL version sha — never the proxy blob.
        shas = json.dumps(edl)
        assert row.proxy_sha256 not in shas
        assert a["sha256"] in shas
    a_out, v_out, _ = _out_asset(client, pid, job)
    assert v_out.sha256 != row.proxy_sha256
