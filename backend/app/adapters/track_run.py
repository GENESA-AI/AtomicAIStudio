"""AVEP-4-I1 — automatic tracking run adapter (durable job).

Consumes the pinned request composed by ``track.run``/``track.retrack``
commit: per-target base revision + anchor + method, the bounded
interval, the common source pin and the versioned
``atomic-track-run/v1`` contract. Decodes source frames through the
existing supervised ffmpeg toolchain (rawvideo gray pipe, ``-v quiet``
so the byte stream is never contaminated), runs the deterministic
NCC engine, and lands a per-track PROPOSAL document in the job
result — observations are committed only by the governed
``track.results.apply`` command, never by this job.

Stale-at-execution: each target's ``base_revision`` is rechecked
against the committed row before decoding — a track edited since
commit makes the run obsolete work and it refuses rather than
producing a proposal nobody can apply.

Scheduling: dedicated ``track`` lane (one concurrent job).
"""
from __future__ import annotations

import asyncio
import hashlib
import subprocess
import threading
from pathlib import Path
from queue import Empty, Queue
from typing import Any, AsyncIterator, Iterator

from app.adapters.base import CapabilityProfile, JobCancelled, JobHandle
from app.db.models import AssetFile
from app.domain import track_engine
from app.domain import tracking as T
from app.domain.media import binaries, engine
from app.domain import proc_guard

# Bounded in-memory frame buffering for chunked decode — a backward
# pass replays each chunk in reverse; chunk × frame-bytes is the
# declared memory bound.
CHUNK_FRAMES = 32
_DECODE_TIMEOUT_S = 600.0


def _ordinary(msg: str) -> ValueError:
    exc = ValueError(msg)
    exc.ordinary_failure = True
    return exc


def _integrity(msg: str) -> ValueError:
    exc = ValueError(msg)
    exc.integrity_failure = True
    return exc


def _decode_frames(path: Path, *, w: int, h: int, f0: int, f1: int,
                   cancel: threading.Event | None
                   ) -> Iterator[tuple[int, tuple[int, int, bytes]]]:
    """Yield (source_frame, gray-frame) for [f0, f1) via the
    supervised ffmpeg pipe. Exact frame indexing (select=between);
    count-verified — a short or long stream is an integrity failure,
    never a partial answer."""
    ffmpeg = binaries.ffmpeg()
    if ffmpeg is None:
        raise _ordinary("ffmpeg unavailable — tracking needs the "
                        "bundled toolchain")
    frame_bytes = w * h
    argv = [
        ffmpeg["path"], "-v", "quiet", "-nostats",
        "-i", str(path),
        "-vf", f"select='between(n,{f0},{f1 - 1})'",
        "-fps_mode", "passthrough",
        "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ]
    proc = proc_guard.spawn_supervised(argv, stdout=subprocess.PIPE)
    q: Queue = Queue(maxsize=CHUNK_FRAMES * 2)
    done = threading.Event()
    err: list[str] = []

    def _reader() -> None:
        try:
            while True:
                if cancel is not None and cancel.is_set():
                    proc_guard.terminate_tree(proc.pid, grace_s=1.0)
                    return
                buf = proc.stdout.read(frame_bytes) \
                    if proc.stdout is not None else b""
                if not buf:
                    return
                if len(buf) != frame_bytes:
                    err.append(
                        f"partial frame ({len(buf)}/{frame_bytes} "
                        "bytes) — decode stream misaligned")
                    return
                q.put(buf)
        except Exception as exc:  # noqa: BLE001 — surfaced verbatim
            err.append(f"decode read failed: {exc}")
        finally:
            done.set()

    reader = threading.Thread(target=_reader, daemon=True)
    reader.start()
    idx = f0
    produced = 0
    try:
        while idx < f1:
            if cancel is not None and cancel.is_set():
                proc_guard.terminate_tree(proc.pid, grace_s=1.0)
                raise JobCancelled()
            try:
                buf = q.get(timeout=0.25)
            except Empty:
                if done.is_set() and q.empty():
                    break
                continue
            produced += 1
            yield idx, (w, h, buf)
            idx += 1
        reader.join(timeout=5.0)
        proc.wait(timeout=10.0)
    finally:
        if proc.poll() is None:
            proc_guard.terminate_tree(proc.pid, grace_s=1.0)
        proc_guard.unsupervise(proc.pid)
    if err:
        raise _integrity("; ".join(err))
    if proc.returncode not in (0, None):
        raise _integrity(f"ffmpeg decode exited {proc.returncode} — "
                         "the source stream did not decode cleanly")
    if produced != f1 - f0:
        raise _integrity(
            f"decoded {produced} frames for [{f0}, {f1}) — expected "
            f"{f1 - f0}; refusing partial frame authority")


def _chunks(seq: list, n: int) -> Iterator[list]:
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def _backward_frames(path: Path, *, w: int, h: int, f0: int, f1: int,
                     cancel: threading.Event | None
                     ) -> Iterator[tuple[int, tuple[int, int, bytes]]]:
    """Descending-order frame stream for [f0, f1): decode in
    ascending CHUNK_FRAMES chunks and replay each chunk reversed —
    bounded memory, exact order."""
    for c0 in range(f0, f1, CHUNK_FRAMES):
        c1 = min(f1, c0 + CHUNK_FRAMES)
        buf = list(_decode_frames(path, w=w, h=h, f0=c0, f1=c1,
                                  cancel=cancel))
        yield from reversed(buf)


class TrackRunAdapter:
    cancel_preempts_at_commit = True
    profile = CapabilityProfile(
        adapter_id="ops.track.run",
        display_name="Automatic tracking run",
        adapter_kind="local",
        tasks=("track",),
        supports={"directions": ("both", "forward", "backward")},
        limits={
            "max_job_frames": T.MAX_JOB_FRAMES,
            "max_targets": T.MAX_TARGETS_PER_JOB,
            "max_source_pixels": T.MAX_SOURCE_PIXELS,
            "chunk_frames": CHUNK_FRAMES,
        },
        lane="track",
        resumable=False,
        requires_cloud=False,
        cost_model="free",
        notes="AVEP-4-I1 — deterministic NCC template tracking over "
              "supervised-ffmpeg-decoded frames. Produces proposal "
              "documents only; governed track.results.apply commits "
              "them.",
    )

    def __init__(self, session_factory, storage, settings):
        self._sf = session_factory
        self._storage = storage
        self._settings = settings

    async def validate(self, request: dict[str, Any]) -> list[str]:
        errs: list[str] = []
        contract = request.get("contract") or {}
        if contract.get("schema") != "atomic-track-run/v1":
            errs.append("contract must be an atomic-track-run/v1 "
                        "document")
        interval = request.get("interval") or {}
        f0, f1 = interval.get("from_frame"), interval.get("to_frame")
        if not isinstance(f0, int) or not isinstance(f1, int) \
                or f1 <= f0:
            errs.append("interval must be a proper [from_frame, "
                        "to_frame) range")
        elif f1 - f0 > T.MAX_JOB_FRAMES:
            errs.append(f"interval exceeds the {T.MAX_JOB_FRAMES}-frame"
                        " job bound")
        targets = request.get("targets") or []
        if not targets or len(targets) > T.MAX_TARGETS_PER_JOB:
            errs.append("targets must be 1.."
                        f"{T.MAX_TARGETS_PER_JOB}")
        if not request.get("fingerprint"):
            errs.append("fingerprint is required")
        return errs

    def _source_path(self, session, sha: str) -> Path:
        af = session.get(AssetFile, sha)
        if af is None:
            raise _integrity("source bytes are missing from storage")
        p = self._storage.file_path(session, af)
        if not p.is_file():
            raise _integrity(f"source file is unavailable ({p.name})")
        return p

    async def run(self, handle: JobHandle) -> AsyncIterator[dict[str, Any]]:
        req = handle.request
        contract = req["contract"]
        src = contract["source"]
        interval = req["interval"]
        f0, f1 = int(interval["from_frame"]), int(interval["to_frame"])
        direction = int(req["direction"])
        targets = req["targets"]

        # Stale-at-execution: every target's pinned base revision and
        # anchor must still equal committed state — obsolete work
        # refuses rather than producing an unapplyable proposal.
        with self._sf() as session:
            from app.domain import tracking_store as ts
            for t in targets:
                try:
                    row = ts._track_row(session, handle.project_id,
                                        t["track_id"])
                except KeyError:
                    raise _ordinary(
                        f"track '{t['track_id']}' was deleted since "
                        "commit — the run is obsolete")
                if row.revision != int(t["base_revision"]):
                    raise _ordinary(
                        f"track '{t['track_id']}' changed since commit "
                        f"(revision {row.revision} ≠ "
                        f"{t['base_revision']}) — superseded work "
                        "never decodes; re-run tracking")
                meta = ts._spec_meta(row)
                if (meta.get("anchor") or {}) != t["anchor"]:
                    raise _ordinary(
                        f"track '{t['track_id']}' anchor changed since "
                        "commit — re-run tracking")

        yield {"progress": 0.05, "stage": "resolving source"}
        sha = src.get("sha256") or ""
        with self._sf() as session:
            path = self._source_path(session, sha)
        actual, _ = await asyncio.to_thread(
            _hash_file, path)
        if actual != sha:
            raise _integrity(
                "source bytes do not match the pinned sha256 — "
                "refusing to track unverified input")

        yield {"progress": 0.1, "stage": "probing source"}
        meta = await asyncio.to_thread(
            engine.probe, path, cancel=handle.cancel_event)
        if not meta.get("ok"):
            raise _ordinary(
                f"source probe failed: {meta.get('reason')}")
        if meta.get("vfr"):
            raise _ordinary(
                "variable-frame-rate sources are not trackable — "
                "frame identity needs a constant-rate stream")
        w, h = int(src["width"]), int(src["height"])
        if (int(meta.get("width") or 0), int(meta.get("height") or 0),
                int(meta.get("frames") or 0)) \
                != (w, h, int(src["frames"])):
            raise _integrity(
                "probed source geometry differs from the pinned "
                "contract — refusing off-contract input")
        if w * h > T.MAX_SOURCE_PIXELS:
            raise _ordinary(
                f"source {w}×{h} exceeds the "
                f"{T.MAX_SOURCE_PIXELS}-pixel bound")

        proposals: dict[str, dict] = {}
        n_pass = 2 if direction == 0 else 1
        done_passes = 0

        for t in targets:
            handle.check_cancel()
            anchor = t["anchor"]
            aframe = int(anchor["frame"])
            method = dict(t["method"])
            kind = t["kind"]
            ag = {k: anchor[k] for k in ("point", "rect") if k in anchor}
            merged: list[dict] = []
            stats_acc = {"frames": 0, "iters": 0, "observed": 0,
                         "occluded": 0, "lost": 0, "reacquired": 0}
            passes: list[tuple[int, int, int]] = []
            # (direction, lo, hi): stream covers [lo, hi) in tracking
            # order; the anchor frame leads each pass.
            if direction in (0, 1) and aframe < f1:
                passes.append((1, aframe, f1))
            if direction in (0, -1) and aframe >= f0 and aframe > f0:
                passes.append((-1, f0, aframe + 1))
            for d, lo, hi in passes:
                handle.check_cancel()
                yield {"progress":
                       0.15 + 0.7 * done_passes
                       / (n_pass * len(targets)),
                       "stage": f"tracking {t['track_id'][:8]} "
                                f"{'forward' if d > 0 else 'backward'} "
                                f"[{lo}, {hi})"}

                def _stream() -> Iterator:
                    if d > 0:
                        yield from _decode_frames(
                            path, w=w, h=h, f0=lo, f1=hi,
                            cancel=handle.cancel_event)
                    else:
                        yield from _backward_frames(
                            path, w=w, h=h, f0=lo, f1=hi,
                            cancel=handle.cancel_event)

                prog: list[int] = [0]

                def _progress(done: int, _total: int,
                              _prog=prog) -> None:
                    _prog[0] = done

                def _check() -> None:
                    handle.check_cancel()

                result = await asyncio.to_thread(
                    track_engine.track_frames,
                    _stream(),
                    targets=[{"target_id": t["track_id"],
                              "kind": kind, "geometry": ag}],
                    method=method,
                    anchor_frame=aframe,
                    direction=d,
                    check_cancel=_check,
                    progress=_progress,
                    max_iters=T.MAX_JOB_FRAMES + 1)
                rows = result["observations"][t["track_id"]]
                for k in stats_acc:
                    stats_acc[k] += result["stats"][k]
                seen = {(o["frame"], o["kind"]) for o in merged}
                for o in rows:
                    key = (o["frame"], o["kind"])
                    if key in seen:
                        continue  # shared anchor frame between passes
                    seen.add(key)
                    merged.append(o)
                done_passes += 1
            merged.sort(key=lambda o: o["frame"])
            body = {
                "schema": "atomic-track-proposal/v1",
                "track_id": t["track_id"],
                "base_revision": int(t["base_revision"]),
                "interval": {
                    "from_frame": (min((o["frame"] for o in merged),
                                       default=aframe)),
                    "to_frame": (max((o["frame"] for o in merged),
                                     default=aframe))},
                "observations": merged,
                "stats": stats_acc,
                "method": method,
            }
            body["proposal_sha256"] = hashlib.sha256(
                T.canonical_json(body).encode("utf-8")).hexdigest()
            proposals[t["track_id"]] = body

        yield {"progress": 0.95, "stage": "proposal ready"}
        yield {
            "done": True,
            "output": {
                "no_asset": True,
                "result": {
                    "proposals": proposals,
                    "contract_fingerprint": req["fingerprint"],
                    "interval": {"from_frame": f0, "to_frame": f1},
                    "direction": direction,
                    "note": "proposals are uncommitted — governed "
                            "track.results.apply writes observations",
                },
            },
        }


def _hash_file(path: Path) -> tuple[str, int]:
    from app.domain.storage import hash_file
    return hash_file(path)
