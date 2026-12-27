"""Local operation adapters — durable jobs for file/project operations.

These are NOT AI providers. They reuse the job engine so long-running
filesystem work (large-media ingest, package export/import, integrity
scans) gets progress, persistence, and restart reconciliation for free.
Each returns a final output marked no_asset where nothing new should be
registered as a project asset.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from sqlalchemy import select

from app.adapters.base import CapabilityProfile, JobCancelled, JobHandle
from app.db.models import (Asset, AssetFile, AssetVersion, BackupRun,
                           MediaProxy, Project, new_id, utcnow)
from app.domain import backup as backup_mod
from app.domain import backup_dest
from app.domain import proxy as proxy_mod


def _is_bridge_tmp(src: Path) -> bool:
    from app.domain import bridge
    return bridge.is_bridge_tmp(src)


def _validate_external_source(ext: Any) -> list[str]:
    """C1.5 §4 ProvenanceTagger — the user asserts where a file came from;
    the provider/strategy/method must be real catalog entries so the tag is
    honest. We record the claim as user_reported — never assert it."""
    if not isinstance(ext, dict):
        return ["external_source must be an object"]
    from app.domain.providers import catalog
    key = (ext.get("provider_key") or "").strip()
    prov = catalog.get_provider(key)
    if not key or prov is None:
        return [f"external_source.provider_key '{key}' is not a catalog provider"]
    sid = ext.get("strategy_id")
    if sid is not None:
        if not any(s.get("strategy_id") == sid for s in prov.get("strategies") or []):
            return [f"strategy_id '{sid}' is not a strategy of provider '{key}'"]
    method = ext.get("method")
    if method is not None and method not in catalog.METHODS:
        return [f"external_source.method '{method}' is not a known access method"]
    if ext.get("note") is not None and not isinstance(ext["note"], str):
        return ["external_source.note must be a string"]
    return []


class _OpsBase:
    def __init__(self, session_factory, storage, settings):
        self._sf = session_factory
        self._storage = storage
        self._settings = settings

    async def validate(self, request: dict[str, Any]) -> list[str]:
        return []

    def _mark_run(self, run_id: str, status: str, **fields) -> None:
        """Update a BackupRun created at job start (its own short txn)."""
        with self._sf() as session:
            run = session.get(BackupRun, run_id)
            if run is not None:
                run.status = status
                for k, v in fields.items():
                    setattr(run, k, v)
                if status in ("succeeded", "failed", "cancelled"):
                    run.completed_at = utcnow()
                session.commit()


class AssetImportAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.asset.import",
        display_name="Import file",
        adapter_kind="local",
        tasks=("import",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Local filesystem ingest into content-addressed storage. Not an AI adapter.",
    )

    async def validate(self, request):
        if not (request.get("source_path") or "").strip():
            return ["source_path is required"]
        if not Path(request["source_path"]).is_file():
            return [f"file not found: {request['source_path']}"]
        ext = request.get("external_source")
        if ext is not None:
            errs = _validate_external_source(ext)
            if errs:
                return errs
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        src = Path(handle.request["source_path"])
        yield {"progress": 0.05, "message": f"Reading {src.name}"}
        await asyncio.sleep(0)

        with self._sf() as session:
            project = session.get(Project, handle.project_id)
            loc = self._storage.get_location(session, project.storage_location_id if project else None)
            try:
                af = self._storage.ingest(session, src, location=loc,
                                          cancel_check=handle.check_cancel)
                session.commit()
            finally:
                # Only files the bridge workflow itself materialized are
                # ever deleted — ownership is proven by tempdir + prefix,
                # never by a caller-supplied flag alone. Cleanup runs on
                # failure too: bridge temps are ephemeral prompt content
                # that must never litter the temp dir (test_c15_bridge).
                if handle.request.get("delete_source_after") and _is_bridge_tmp(src):
                    src.unlink(missing_ok=True)
            out_path = self._storage.file_path(session, af)
            yield {"progress": 0.9, "message": "Registered in library"}
            ext = handle.request.get("external_source")
            output = {
                "path": str(out_path),
                "rel_path": af.rel_path,
                "sha256": af.sha256,
                "kind": handle.request.get("kind", "other"),
                "name": handle.request.get("name") or src.name,
                "byte_size": af.byte_size,
                "origin": "external" if ext else "imported",
            }
            # S3 — record image dimensions at ingestion so asset-list
            # media_json carries width/height like generated assets do.
            if output["kind"] == "image":
                try:
                    from app.domain import image_safety
                    info = image_safety.inspect_image(out_path.read_bytes())
                    output["media"] = {**info.to_dict(), "source": "import"}
                except Exception as exc:
                    output["media"] = {"inspect": {"ok": False},
                                       "source": "import"}
                    output.setdefault("warnings", []).append(
                        f"image inspection failed: {exc}")
            # C5-B — imported video must carry measured duration/fps/
            # geometry so timeline trims and exports have real source
            # metadata; probe failure leaves the asset usable but
            # untrimmable, matching the image path's non-fatal stance.
            elif output["kind"] == "video":
                try:
                    from app.domain.media import engine
                    info = await asyncio.to_thread(
                        engine.probe, out_path,
                        cancel=handle.cancel_event)
                    output["media"] = {"probe": info, "source": "import"}
                    # S-C5 — a failed probe must be visible: the file is
                    # registered (CAS ingest is legitimate), but the job
                    # output warns and media.probe.ok stays false so the
                    # UI can flag the asset as unusable for timelines.
                    if not info.get("ok"):
                        warn = ("media probe failed — file registered "
                                "but not usable as video")
                        output["media"]["warning"] = warn
                        output.setdefault("warnings", []).append(warn)
                except Exception as exc:
                    output["media"] = {"probe": {"ok": False},
                                       "source": "import"}
                    output.setdefault("warnings", []).append(
                        f"media probe error: {exc}")
            # N2-A — audio imports probe the audio stream(s): sample
            # rate, channels, layout, duration, sample count — then a
            # real decode check: a header ffprobe can parse is NOT proof
            # the payload decodes (corrupt tail, codec without a
            # decoder). Either failure leaves the asset registered but
            # unusable on audio lanes (same fail-closed stance as video).
            elif output["kind"] == "audio":
                try:
                    from app.domain.media import engine
                    info = await asyncio.to_thread(
                        engine.probe_audio, out_path,
                        cancel=handle.cancel_event)
                    output["media"] = {"probe": info, "source": "import"}
                    if info.get("ok"):
                        dec = await asyncio.to_thread(
                            engine.decode_check_audio, out_path,
                            cancel=handle.cancel_event)
                        info["decode"] = dec
                        if not dec.get("ok"):
                            info["ok"] = False
                            info["reason"] = (
                                dec.get("reason")
                                or "audio stream does not decode")
                    if not info.get("ok"):
                        warn = ("audio probe failed — file registered "
                                "but not usable as audio")
                        output["media"]["warning"] = warn
                        output.setdefault("warnings", []).append(warn)
                except Exception as exc:
                    output["media"] = {"probe": {"ok": False},
                                       "source": "import"}
                    output.setdefault("warnings", []).append(
                        f"audio probe error: {exc}")
            if ext:
                output["external_source"] = {
                    "provider_key": ext.get("provider_key"),
                    "strategy_id": ext.get("strategy_id"),
                    "method": ext.get("method"),
                    "note": (ext.get("note") or "")[:200],
                }
            yield {"done": True, "output": output}


class AssetRelinkAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.asset.relink",
        display_name="Relink asset file",
        adapter_kind="local",
        tasks=("relink",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Re-associate an asset with bytes on disk; different content becomes a new version.",
    )

    async def validate(self, request):
        if not (request.get("source_path") or "").strip():
            return ["source_path is required"]
        if not Path(request["source_path"]).is_file():
            return [f"file not found: {request['source_path']}"]
        if not request.get("asset_id"):
            return ["asset_id is required"]
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        src = Path(handle.request["source_path"])
        asset_id = handle.request["asset_id"]
        yield {"progress": 0.1, "message": "Hashing file"}
        await asyncio.sleep(0)

        with self._sf() as session:
            asset = session.get(Asset, asset_id)
            if asset is None or asset.project_id != handle.project_id:
                raise ValueError("asset not found in this project")
            loc = self._storage.get_location(session, None)
            af = self._storage.ingest(session, src, location=loc)
            session.flush()
            if af.sha256 == asset.sha256:
                # Same bytes — just confirm presence.
                af.status = "ready"
                asset.status = "ready"
                result = {"relinked": "existing", "asset_id": asset.id}
            else:
                maxv = max(
                    (v.version_no for v in self._storage.project_versions(session, asset.id)),
                    default=0,
                )
                v = AssetVersion(
                    id=new_id(), asset_id=asset.id, version_no=maxv + 1,
                    sha256=af.sha256,
                    media_json={"relinked_from": str(src)},
                )
                session.add(v)
                session.flush()
                asset.current_version_id = v.id
                asset.sha256 = af.sha256
                asset.uri = af.rel_path
                asset.byte_size = af.byte_size
                asset.status = "ready"
                result = {"relinked": "new_version", "asset_id": asset.id, "version_no": v.version_no}
            session.commit()
            yield {"done": True, "output": {"no_asset": True, "result": result}}


class AssetsVerifyAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.assets.verify",
        display_name="Verify asset files",
        adapter_kind="local",
        tasks=("verify",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Scans asset blob existence on disk and marks missing files.",
    )

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        yield {"progress": 0.1, "message": "Scanning asset files"}
        await asyncio.sleep(0)
        with self._sf() as session:
            counts = self._storage.verify_project(session, handle.project_id)
            session.commit()
        yield {"done": True, "output": {"no_asset": True, "result": counts}}


class AssetWaveformAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.asset.waveform",
        display_name="Build waveform",
        adapter_kind="local",
        tasks=("waveform",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="N2-B — derived min/max envelope levels stored in CAS, "
              "pinned to the source version's sha. Not an AI adapter.",
    )

    async def validate(self, request):
        if not request.get("asset_id"):
            return ["asset_id is required"]
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        from app.domain.media import waveform
        asset_id = handle.request["asset_id"]
        yield {"progress": 0.05, "message": "Resolving source"}
        await asyncio.sleep(0)

        with self._sf() as session:
            asset = session.get(Asset, asset_id)
            if asset is None or asset.project_id != handle.project_id:
                raise ValueError("asset not found in this project")
            if asset.kind != "audio":
                raise ValueError(
                    f"waveform needs an audio asset — '{asset.name}' "
                    f"is kind '{asset.kind}'")
            ver = session.get(AssetVersion, asset.current_version_id)
            if ver is None:
                raise ValueError("asset has no current version")
            media = ver.media_json or {}
            probe = media.get("probe") or {}
            existing = media.get("waveform") or {}
            if (existing.get("built_sha256") == ver.sha256
                    and existing.get("levels")):
                # Source bytes unchanged → the CAS blobs are already
                # the deterministic product. Never regenerate.
                yield {"done": True, "output": {
                    "no_asset": True,
                    "result": {"skipped": "waveform up to date",
                               "asset_id": asset.id}}}
                return
            rate = probe.get("sample_rate")
            channels = probe.get("channels") or 0
            samples = probe.get("samples")
            if not probe.get("ok") or not isinstance(rate, int) \
                    or rate <= 0 or not isinstance(samples, int) \
                    or samples <= 0 or channels <= 0:
                raise ValueError(
                    "audio asset has no usable probe — cannot build "
                    "a waveform for unmeasured or undecodable audio")
            path = self._storage.asset_path(session, asset)
            if path is None or not path.exists():
                raise ValueError("source bytes missing on disk")
            project = session.get(Project, handle.project_id)
            loc = self._storage.get_location(
                session,
                project.storage_location_id if project else None)
            if loc is None:
                raise ValueError("no storage location configured")

        yield {"progress": 0.2, "message": "Decoding audio"}
        await asyncio.sleep(0)
        built = await asyncio.to_thread(
            waveform.build_waveform, path,
            rate=rate, channels=channels, samples=samples,
            work_dir=Path(handle.work_dir),
            source_sha256=ver.sha256,
            stem=f"{handle.job_id}-wave",
            cancel=handle.cancel_event)
        if not built.get("ok"):
            if built.get("cancelled"):
                # Re-check so the job is recorded as cancelled, not
                # failed — same outcome as a mid-adapter check_cancel.
                handle.check_cancel()
            raise ValueError(
                built.get("reason") or "waveform build failed")

        yield {"progress": 0.8, "message": "Storing envelope levels"}
        await asyncio.sleep(0)
        levels_manifest = []
        with self._sf() as session:
            for lvl in built["levels"]:
                tmp = Path(handle.work_dir) / \
                    f"{handle.job_id}-lvl-{lvl['spb']}.json"
                tmp.write_bytes(lvl["data"])
                af = self._storage.ingest(session, tmp, location=loc)
                levels_manifest.append({
                    "spb": lvl["spb"], "buckets": lvl["buckets"],
                    "sha256": af.sha256})
            manifest = {
                "format": "ade-wave/1",
                "built_sha256": ver.sha256,
                "sample_rate": rate,
                "channels": channels,
                "samples": samples,
                "levels": levels_manifest,
            }
            ver = session.get(AssetVersion, ver.id)
            ver.media_json = {**(ver.media_json or {}),
                              "waveform": manifest}
            session.commit()
        yield {"done": True, "output": {
            "no_asset": True,
            "result": {"asset_id": asset_id,
                       "levels": len(levels_manifest),
                       "finest_spb": levels_manifest[0]["spb"]
                       if levels_manifest else None}}}


class AssetProxyAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.asset.proxy",
        display_name="Generate source proxy",
        adapter_kind="local",
        tasks=("proxy",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="P-3 — bounded local FFmpeg re-encode of one asset version "
              "into an H.264/MP4 proxy for interactive preview. Derived, "
              "regenerable media in CAS — never a project asset, never "
              "referenced by exports or backups' file payloads.",
    )

    async def validate(self, request):
        if not request.get("asset_id"):
            return ["asset_id is required"]
        if request.get("profile") not in proxy_mod.PROFILES:
            return ["profile must be one of "
                    + ", ".join(sorted(proxy_mod.PROFILES))]
        return []

    # --- helpers -------------------------------------------------

    def _mark_row(self, project_id: str, request: dict, status: str,
                  reason: str) -> None:
        with self._sf() as session:
            row = proxy_mod.lookup(
                session, project_id,
                request["fingerprint"], request["source_sha256"])
            if row is not None:
                row.status = status
                row.error = reason[:400]
                session.commit()

    def _fail_row(self, project_id: str, request: dict,
                  reason: str) -> None:
        self._mark_row(project_id, request, "failed", reason)

    # --- the job --------------------------------------------------

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        from app.domain.media import binaries, engine, supervise
        req = handle.request
        asset_id = req["asset_id"]
        profile_name = req["profile"]
        fp = req["fingerprint"]
        contract = req["contract"]
        work = Path(handle.work_dir)
        work.mkdir(parents=True, exist_ok=True)

        yield {"progress": 0.02, "message": "Resolving source"}
        await asyncio.sleep(0)
        handle.check_cancel()

        with self._sf() as session:
            asset = session.get(Asset, asset_id)
            if asset is None or asset.project_id != handle.project_id:
                raise ValueError("asset not found in this project")
            if asset.kind != "video":
                raise ValueError(
                    f"proxies need a video asset — '{asset.name}' is "
                    f"kind '{asset.kind}'")
            ver = session.get(AssetVersion, req["source_version_id"]) \
                or session.get(AssetVersion, asset.current_version_id)
            if ver is None:
                raise ValueError("asset has no current version")
            if req.get("source_sha256") and \
                    ver.sha256 != req["source_sha256"]:
                raise ValueError(
                    "source version changed since commit — the "
                    "approved proxy bound different bytes; re-run "
                    "asset.proxy.generate")
            probe = (ver.media_json or {}).get("probe") or {}
            if not probe.get("ok"):
                # A relink can refresh bytes without refreshing the
                # stored probe — measure live before refusing.
                src_path_probe = self._storage.asset_path(session, asset)
                if src_path_probe and src_path_probe.exists():
                    probe = await asyncio.to_thread(
                        engine.probe, src_path_probe,
                        cancel=handle.cancel_event)
            reasons = proxy_mod.admission(probe)
            if reasons:
                raise ValueError("; ".join(reasons))
            path = self._storage.asset_path(session, asset)
            if path is None or not path.exists():
                raise ValueError("source bytes missing on disk")
            project = session.get(Project, handle.project_id)
            loc = self._storage.get_location(
                session,
                project.storage_location_id if project else None)
            if loc is None:
                raise ValueError("no storage location configured")

        # Verified reuse — a ready row for this exact fingerprint (any
        # project) means the CAS blob is already the deterministic
        # product. Checked BEFORE the upsert marks anything generating:
        # the same project's own ready row is the common dedup hit.
        # Never re-encode (Pkg E); explicit regenerate skips this.
        if not req.get("regenerate"):
            with self._sf() as session:
                shared = proxy_mod.ready_for_fingerprint(session, fp)
                if shared is not None and \
                        proxy_mod.verify_blob(
                            session, self._storage,
                            shared.proxy_sha256) == "ok":
                    af = session.get(AssetFile, shared.proxy_sha256)
                    row = proxy_mod.lookup(
                        session, handle.project_id, fp,
                        req["source_sha256"])
                    if row is None:
                        row = MediaProxy(
                            id=new_id(), project_id=handle.project_id,
                            source_asset_id=asset_id,
                            source_version_id=req.get("source_version_id"),
                            source_sha256=req["source_sha256"],
                            profile=profile_name, fingerprint=fp,
                            contract_json=contract)
                        session.add(row)
                    row.proxy_sha256 = shared.proxy_sha256
                    row.byte_size = af.byte_size if af else 0
                    row.media_json = dict(shared.media_json or {})
                    row.status = "ready"
                    row.error = None
                    row.job_id = handle.job_id
                    row_id = row.id
                    session.commit()
                    yield {"done": True, "output": {
                        "no_asset": True,
                        "result": {"proxy_id": row_id, "reused": True,
                                   "sha256": shared.proxy_sha256}}}
                    return

        try:
            with self._sf() as session:
                # upsert this project's lifecycle row (status=generating)
                row = proxy_mod.lookup(
                    session, handle.project_id, fp, req["source_sha256"])
                if row is None:
                    row = MediaProxy(
                        id=new_id(), project_id=handle.project_id,
                        source_asset_id=asset_id,
                        source_version_id=req.get("source_version_id"),
                        source_sha256=req["source_sha256"],
                        profile=profile_name,
                        fingerprint=fp, contract_json=contract,
                        status="generating", job_id=handle.job_id)
                    session.add(row)
                else:
                    row.status = "generating"
                    row.error = None
                    row.job_id = handle.job_id
                row_id = row.id
                session.commit()
                # Preflight: quota headroom — evict LRU if needed.
                needed = max(16 << 20,
                             int(asset.byte_size or 0) // 4)
                quota = proxy_mod.project_quota(session, project)
                used = proxy_mod.aggregate_bytes(session, project.id)
                if needed > proxy_mod.MAX_PROXY_JOB_BYTES:
                    raise ValueError(
                        f"estimated proxy size {needed} exceeds the "
                        f"{proxy_mod.MAX_PROXY_JOB_BYTES}-byte job bound")
                if used + needed > quota:
                    proxy_mod.evict_lru(
                        session, self._storage, project.id,
                        used + needed - quota)
                    session.commit()
                    used = proxy_mod.aggregate_bytes(session, project.id)
                    if used + needed > quota:
                        raise ValueError(
                            f"proxy storage quota exhausted "
                            f"({used + needed} > {quota} bytes) — delete "
                            "or evict existing proxies")
                # Free-space preflight with a conservative reservation.
                import shutil as _sh
                free = _sh.disk_usage(
                    self._storage.root_for(loc)).free
                if free < needed + proxy_mod.RESERVE_BYTES:
                    raise ValueError(
                        "insufficient free space for proxy generation "
                        f"({free} free < "
                        f"{needed + proxy_mod.RESERVE_BYTES} required)")

            yield {"progress": 0.05, "message": "Encoding proxy"}
            await asyncio.sleep(0)
            handle.check_cancel()

            ff = binaries.ffmpeg()
            if ff is None:
                raise ValueError(
                    "ffmpeg unavailable — cannot generate proxy")
            tmp = work / f"{handle.job_id}.proxy.mp4"
            prog_file = work / f"{handle.job_id}.progress"
            argv = proxy_mod.build_argv(ff["path"], path, tmp, contract)
            argv += ["-progress", str(prog_file), "-nostats"]
            dur_s = float(probe.get("duration_s") or 0)

            def _encode():
                return supervise.run(
                    argv, timeout_s=max(600.0, dur_s * 2),
                    cancel=handle.cancel_event)

            task = asyncio.ensure_future(asyncio.to_thread(_encode))
            while not task.done():
                handle.check_cancel()
                frac = _read_ffmpeg_progress(prog_file, dur_s)
                yield {"progress": 0.05 + 0.7 * frac,
                       "message": f"Encoding proxy ({int(frac * 100)}%)"}
                try:
                    await asyncio.wait_for(asyncio.shield(task), 1.5)
                except asyncio.TimeoutError:
                    pass
            r = task.result()
            if r["cancelled"]:
                tmp.unlink(missing_ok=True)
                prog_file.unlink(missing_ok=True)
                handle.check_cancel()  # converts to JobCancelled
                raise ValueError("proxy encode cancelled")
            if r["timed_out"]:
                tmp.unlink(missing_ok=True)
                raise ValueError("proxy encode timed out")
            if r["exit"] != 0:
                tail = (r["output_tail"] or "").strip()[-300:]
                tmp.unlink(missing_ok=True)
                raise ValueError(
                    f"proxy encode failed (exit {r['exit']}): {tail}")
            prog_file.unlink(missing_ok=True)

            yield {"progress": 0.8, "message": "Validating proxy"}
            await asyncio.sleep(0)
            handle.check_cancel()

            problems = await asyncio.to_thread(
                _validate_proxy_bytes, tmp, contract, probe, path,
                handle.cancel_event)
            if problems:
                tmp.unlink(missing_ok=True)
                raise ValueError("; ".join(problems))
            size = tmp.stat().st_size
            if size > proxy_mod.MAX_PROXY_JOB_BYTES:
                tmp.unlink(missing_ok=True)
                raise ValueError(
                    f"proxy {size} bytes exceeds the "
                    f"{proxy_mod.MAX_PROXY_JOB_BYTES}-byte bound")

            yield {"progress": 0.9, "message": "Publishing proxy"}
            await asyncio.sleep(0)
            pmeta = await asyncio.to_thread(engine.probe, tmp)
            with self._sf() as session:
                af = self._storage.ingest(
                    session, tmp, location=loc,
                    cancel_check=handle.check_cancel)
                row = session.get(MediaProxy, row_id)
                row.proxy_sha256 = af.sha256
                row.byte_size = af.byte_size
                row.media_json = pmeta
                row.status = "ready"
                row.error = None
                session.commit()
                # Aggregate cap — evict LRU AFTER the new proxy lands
                # (never the row we just published; oldest first).
                used = proxy_mod.aggregate_bytes(
                    session, handle.project_id)
                quota = proxy_mod.project_quota(
                    session, session.get(Project, handle.project_id))
                if used > quota:
                    rows = session.execute(
                        select(MediaProxy).where(
                            MediaProxy.project_id == handle.project_id,
                            MediaProxy.status == "ready",
                            MediaProxy.id != row.id)).scalars().all()
                    over = used - quota
                    rows.sort(
                        key=lambda r2: (r2.last_used_at or r2.created_at))
                    for old in rows:
                        if over <= 0:
                            break
                        over -= old.byte_size or 0
                        proxy_mod.delete_row(session, self._storage, old)
                    session.commit()
        except JobCancelled:
            # Cancelled generation is not a failed artifact — 'stale'
            # says nothing trustworthy was produced.
            self._mark_row(handle.project_id, req, "stale", "cancelled")
            raise
        except Exception as exc:
            self._fail_row(handle.project_id, req, str(exc))
            raise

        yield {"done": True, "output": {
            "no_asset": True,
            "result": {"proxy_id": row_id, "reused": False,
                       "sha256": af.sha256, "byte_size": af.byte_size,
                       "width": contract["target_w"],
                       "height": contract["target_h"],
                       "profile": profile_name,
                       "fingerprint": fp}}}


def _read_ffmpeg_progress(prog_file: Path, dur_s: float) -> float:
    """Parse the newest out_time line of `ffmpeg -progress` output."""
    try:
        text = prog_file.read_text()
    except OSError:
        return 0.0
    out_us = 0
    for line in text.splitlines():
        if line.startswith("out_time_us="):
            try:
                out_us = max(out_us, int(line.split("=", 1)[1]))
            except ValueError:
                pass
        elif line.startswith("out_time_ms="):
            try:
                out_us = max(out_us, int(line.split("=", 1)[1]))
            except ValueError:
                pass
    if dur_s <= 0:
        return 0.0
    return min(1.0, out_us / 1e6 / dur_s)


def _validate_proxy_bytes(tmp: Path, contract: dict, src_probe: dict,
                          src_path: Path, cancel) -> list[str]:
    """Actual-output validation before publication (Pkg B): probe +
    full decode + frame count + temporal identity vs the source."""
    from app.domain.media import engine
    problems: list[str] = []
    p = engine.probe(tmp, cancel=cancel)
    if not p.get("ok"):
        return [f"proxy probe failed — {p.get('reason')}"]
    if p.get("codec") != "h264":
        problems.append(f"proxy codec {p.get('codec')!r} != h264")
    if (p.get("width"), p.get("height")) != (
            contract["target_w"], contract["target_h"]):
        problems.append(
            f"proxy dims {p.get('width')}×{p.get('height')} != "
            f"contract {contract['target_w']}×{contract['target_h']}")
    if p.get("vfr"):
        problems.append("proxy reports VFR — passthrough must preserve "
                        "the source cadence")
    sfps = float(src_probe.get("fps") or 0)
    pfps = float(p.get("fps") or 0)
    if sfps and abs(pfps - sfps) > 0.001:
        problems.append(f"proxy fps {pfps} != source {sfps}")
    sdur = float(src_probe.get("duration_s") or 0)
    if sdur:
        tol = max(0.05, 1.5 / max(sfps, 1.0))
        if abs(float(p.get("duration_s") or 0) - sdur) > tol:
            problems.append(
                f"proxy duration {p.get('duration_s')}s outside "
                f"source {sdur}±{tol:.3f}s")
    # Frame identity — the passthrough contract is 1:1 frames.
    want = int(src_probe.get("frames") or 0)
    got = int(p.get("frames") or 0)
    if want and got and got != want:
        problems.append(f"proxy frame count {got} != source {want}")
    d = engine.decode_check(tmp, cancel=cancel)
    if not d.get("ok"):
        problems.append(f"proxy does not decode — {d.get('reason')}")
        return problems
    fc = engine.count_decoded_frames(tmp, cancel=cancel)
    if fc.get("ok") and want and fc["frames"] != want:
        problems.append(
            f"proxy decoded frames {fc['frames']} != source {want}")
    # First presented timestamp must match — pts passthrough evidence.
    t0s = _first_pts(engine, src_path, cancel)
    t0p = _first_pts(engine, tmp, cancel)
    if t0s is not None and t0p is not None and abs(t0s - t0p) > 1e-3:
        problems.append(
            f"proxy first pts {t0p} != source {t0s} — timestamp "
            "mapping broken")
    return problems


def _first_pts(engine, path: Path, cancel) -> float | None:
    """First video frame's pts_time via a bounded ffprobe interval."""
    from app.domain.media import binaries, supervise
    tool = binaries.ffprobe()
    if tool is None:
        return None
    r = supervise.run(
        [tool["path"], "-v", "error", "-select_streams", "v:0",
         "-read_intervals", "%+#1",
         "-show_entries", "frame=pts_time", "-of", "csv=p=0", str(path)],
        timeout_s=30.0, cancel=cancel)
    if r["exit"] != 0:
        return None
    for tok in (r["output_tail"] or "").strip().split():
        # csv=p=0 emits bare values, but a frame carrying extra fields
        # can arrive as '0.000000,' — take the first field.
        try:
            return float(tok.split(",")[0])
        except ValueError:
            continue
    return None


class BackupExportAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.backup.export",
        display_name="Export project package",
        adapter_kind="local",
        tasks=("backup", "export"),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Streams a verified .atomicpkg; never buffers whole files.",
    )

    async def validate(self, request):
        kind = request.get("kind", "backup")
        if kind not in ("backup", "export"):
            return ["kind must be 'backup' or 'export'"]
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        kind = handle.request.get("kind", "backup")

        # Resolve destination NOW (project override → app default → built-in)
        # — never fall back silently when a configured dir is unreachable.
        with self._sf() as session:
            project = session.get(Project, handle.project_id)
            dest_dir = Path(handle.request["dest_path"]).parent \
                if handle.request.get("dest_path") \
                else backup_dest.resolve_dir(session, self._settings, project)
            needed = backup_dest.estimate_package_bytes(session, handle.project_id)

        stamp = utcnow().strftime("%Y%m%d-%H%M%S")
        dest = Path(handle.request["dest_path"]) if handle.request.get("dest_path") \
            else dest_dir / f"{kind}-{stamp}.atomicpkg"

        # Run row exists from the START (even before preflight): a crash
        # leaves it 'running' and startup reconciliation marks it honestly
        # interrupted; a rejected destination is recorded as a failed run
        # so the history shows the attempt.
        with self._sf() as session:
            project = session.get(Project, handle.project_id)
            run = BackupRun(
                id=new_id(), project_id=handle.project_id,
                project_name=project.name if project else "",
                kind=kind, status="running", package_path=str(dest),
                destination_dir=str(dest.parent), bytes_total=needed,
                stats_json={}, job_id=handle.job_id,
            )
            session.add(run)
            session.commit()
            run_id = run.id

        try:
            backup_dest.require_writable_destination(dest_dir, needed_bytes=needed)
        except Exception as exc:
            self._mark_run(run_id, "failed", error=str(exc))
            raise

        state = {"p": 0.0, "m": "starting"}
        detail_box: dict[str, Any] = {"d": None}

        def progress(p, m):
            state["p"], state["m"] = p, m

        def on_detail(d):
            detail_box["d"] = d

        try:
            reporter = backup_mod.ProgressReporter(needed, on_detail)
            task = asyncio.create_task(asyncio.to_thread(
                backup_mod.export_package,
                self._sf, handle.project_id, dest, self._storage,
                progress=progress, cancel_check=handle.check_cancel,
                reporter=reporter,
            ))
            while not task.done():
                yield {"progress": state["p"], "message": state["m"], "detail": detail_box["d"]}
                await asyncio.sleep(0.3)
            manifest, sha, size = await task
            # Guaranteed final detail — even for exports too fast to emit.
            yield {"progress": 0.95, "message": "Finalizing",
                   "detail": detail_box["d"] or reporter.snapshot()}
        except JobCancelled:
            self._mark_run(run_id, "cancelled", error="cancelled by user")
            raise
        except Exception as exc:
            self._mark_run(run_id, "failed", error=str(exc))
            raise

        with self._sf() as session:
            run = session.get(BackupRun, run_id)
            run.status = "succeeded"
            run.package_sha256 = sha
            run.byte_size = size
            run.stats_json = {
                "assets": len(manifest.get("assets", [])),
                "files": len(manifest.get("files", [])),
                "characters": len(manifest["entities"].get("characters", [])),
                "worlds": len(manifest["entities"].get("worlds", [])),
                "locations": len(manifest["entities"].get("locations", [])),
            }
            run.completed_at = utcnow()
            session.commit()
        yield {
            "done": True,
            "output": {"no_asset": True,
                       "result": {"backup_run_id": run_id, "package_path": str(dest), "byte_size": size}},
        }


class BackupImportAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.backup.import",
        display_name="Import project package",
        adapter_kind="local",
        tasks=("import",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Validates + imports an .atomicpkg into this project (id-remapped, hash-verified).",
    )

    async def validate(self, request):
        if not (request.get("package_path") or "").strip():
            return ["package_path is required"]
        if not Path(request["package_path"]).is_file():
            return [f"package not found: {request['package_path']}"]
        try:
            backup_mod.read_manifest(Path(request["package_path"]))
        except backup_mod.PackageError as exc:
            return [str(exc)]
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        pkg = Path(handle.request["package_path"])
        total_bytes = 0
        try:
            manifest = backup_mod.read_manifest(pkg)
            total_bytes = sum(f["byte_size"] for f in manifest.get("files", []))
        except backup_mod.PackageError:
            pass  # validate() already checked; re-raised in the worker

        with self._sf() as session:
            stub = session.get(Project, handle.project_id)
            run = BackupRun(
                id=new_id(), project_id=handle.project_id,
                project_name=stub.name if stub else "",
                kind="import", status="running", package_path=str(pkg),
                bytes_total=total_bytes, stats_json={}, job_id=handle.job_id,
            )
            session.add(run)
            session.commit()
            run_id = run.id

        state = {"p": 0.05, "m": "Reading manifest"}
        detail_box: dict[str, Any] = {"d": None}

        def progress(p, m):
            state["p"], state["m"] = p, m

        def on_detail(d):
            detail_box["d"] = d

        try:
            reporter = backup_mod.ProgressReporter(total_bytes or 1, on_detail)
            task = asyncio.create_task(asyncio.to_thread(
                backup_mod.import_package,
                self._sf, pkg, self._storage,
                project_id_override=handle.project_id, name_suffix="",
                progress=progress, cancel_check=handle.check_cancel,
                reporter=reporter,
            ))
            while not task.done():
                yield {"progress": state["p"], "message": state["m"], "detail": detail_box["d"]}
                await asyncio.sleep(0.3)
            stats = await task
            yield {"progress": 0.95, "message": "Committing project",
                   "detail": detail_box["d"] or reporter.snapshot()}
        except JobCancelled:
            self._mark_run(run_id, "cancelled", error="cancelled by user")
            raise
        except Exception as exc:
            self._mark_run(run_id, "failed", error=str(exc))
            raise

        # import_package fills the stub project this job is scoped to.
        with self._sf() as session:
            stub = session.get(Project, handle.project_id)
            if stub is not None and stub.status == "importing":
                stub.status = "active"
            run = session.get(BackupRun, run_id)
            run.status = "succeeded"
            run.stats_json = stats
            run.completed_at = utcnow()
            session.commit()
            yield {"done": True, "output": {"no_asset": True, "result": {**stats, "backup_run_id": run_id}}}


class BackupRestoreAdapter(_OpsBase):
    profile = CapabilityProfile(
        adapter_id="ops.backup.restore",
        display_name="Restore project from backup",
        adapter_kind="local",
        tasks=("restore",),
        supports={},
        limits={},
        requires_cloud=False,
        cost_model="free",
        notes="Creates a NEW project from a verified backup; never mutates the live project.",
    )

    async def validate(self, request):
        if not request.get("backup_run_id"):
            return ["backup_run_id is required"]
        return []

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        src_run_id = handle.request["backup_run_id"]
        with self._sf() as session:
            src_run = session.get(BackupRun, src_run_id)
            if src_run is None or src_run.status != "succeeded":
                raise ValueError("successful backup run not found")
            pkg = Path(src_run.package_path)
            project_name = src_run.project_name
            bytes_total = src_run.bytes_total or 0
        if not pkg.is_file():
            raise ValueError(
                f"backup package is missing: {pkg} — it may have been moved "
                "or the drive disconnected. Restore from another backup."
            )

        with self._sf() as session:
            new_run = BackupRun(
                id=new_id(), project_id=handle.project_id,
                project_name=project_name, kind="restore", status="running",
                package_path=str(pkg), bytes_total=bytes_total,
                stats_json={}, job_id=handle.job_id,
            )
            session.add(new_run)
            session.commit()
            new_run_id = new_run.id

        state = {"p": 0.05, "m": "Loading backup"}
        detail_box: dict[str, Any] = {"d": None}

        def progress(p, m):
            state["p"], state["m"] = p, m

        def on_detail(d):
            detail_box["d"] = d

        try:
            reporter = backup_mod.ProgressReporter(bytes_total or 1, on_detail)
            task = asyncio.create_task(asyncio.to_thread(
                backup_mod.import_package,
                self._sf, pkg, self._storage,
                project_id_override=None, name_suffix=" (restored)",
                progress=progress, cancel_check=handle.check_cancel,
                reporter=reporter,
            ))
            while not task.done():
                yield {"progress": state["p"], "message": state["m"], "detail": detail_box["d"]}
                await asyncio.sleep(0.3)
            stats = await task
            yield {"progress": 0.95, "message": "Committing project",
                   "detail": detail_box["d"] or reporter.snapshot()}
        except JobCancelled:
            self._mark_run(new_run_id, "cancelled", error="cancelled by user")
            raise
        except Exception as exc:
            self._mark_run(new_run_id, "failed", error=str(exc))
            raise

        self._mark_run(new_run_id, "succeeded", stats_json=stats)
        yield {
            "done": True,
            "output": {"no_asset": True,
                       "result": {**stats, "restored_project_id": stats["project_id"]}},
        }
