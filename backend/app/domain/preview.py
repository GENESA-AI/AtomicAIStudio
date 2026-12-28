"""P-4 — rendered preview segments (derived media for interactive preview).

A preview segment is an H.264/MP4 render of a committed timeline's
bounded half-open global-frame interval, produced by the canonical
`i5render/v1` engine under a deterministic, versioned contract.
Identity = `previewsegment-fingerprint/v1` over {project, timeline,
pinned EDL sha, interval, output geometry, profile, codec/settings,
toolchain and contract/engine versions}.

Invalidation is conservative and honest: the fingerprint pins the full
canonical EDL sha256, so any material timeline change invalidates every
segment of that timeline — history-dependent follow state is evaluated
on the absolute timeline domain, so a whole-timeline invalidation is the
correct granularity; fine-grained dependency localization is not
claimed. Unrelated metadata edits that leave the EDL byte-identical
preserve cached segments — independence is established by sha equality,
not assumed.

Segments are video-only: timeline audio keeps its existing authoritative
transport path, so no secondary playback clock exists and audio can
never double-play. Segment bytes are ordinary CAS blobs (deduped,
location-relative, atomic publish); rows in `preview_segments` are the
lifecycle records. Segment blobs never appear in `asset_versions`, so
export plans and backup file payloads only ever reference original
media. A cached segment is derived media, not authoritative content.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.models import AssetFile, PreviewSegment, utcnow

CONTRACT_RECIPE = "previewsegment/v1"
FINGERPRINT_RECIPE = "previewsegment-fingerprint/v1"
#: Canonical rendering contract the segment is produced under (I5).
ENGINE_CONTRACT = "i5render/v1"

# --- quality profiles (Package E) --------------------------------------------
# Profile heights are MAXIMUM target heights subject to aspect ratio and
# never upscaled; width follows aspect (even-rounded). CRF is preview-only
# — it never touches final-export settings.
PROFILES: dict[str, dict[str, Any]] = {
    "p540": {"label": "Fast — 540p", "max_h": 540, "crf": 30},
    "p720": {"label": "Balanced — 720p", "max_h": 720, "crf": 26},
    "p1080": {"label": "High — 1080p", "max_h": 1080, "crf": 21},
}
DEFAULT_PROFILE = "p720"  # recommended initial profile

# --- bounded scheduling / storage limits (Package D) --------------------------
# A single request is one bounded interval. 512 tl frames keeps an
# active-camera interval inside two I5 camera-expression windows
# (2 × CAMERA_STAGE_MAX_FRAMES = 2 × 256); longer coverage is assembled
# client-side from multiple segments.
MAX_SEGMENT_FRAMES = 512
MIN_SEGMENT_FRAMES = 1
# Output geometry cap — the High profile box.
MAX_WIDTH = 1920
MAX_HEIGHT = 1080
MAX_PIXELS = MAX_WIDTH * MAX_HEIGHT
# Queue + concurrency: preview jobs are interactive bursts. Queue depth
# and aggregate admitted work are bounded per project; the preview lane
# itself serializes at one concurrent job (jobs engine lane capacity).
MAX_QUEUED_JOBS = 8              # queued preview jobs per project
MAX_PENDING_FRAMES = 4 * MAX_SEGMENT_FRAMES  # aggregate queued frames
MAX_JOB_BYTES = 256 * 1024 ** 2  # one segment's produced bytes bound
AGGREGATE_CAP_BYTES = 4 * 1024 ** 3   # per-project preview cache ceiling
RESERVE_BYTES = 512 * 1024 ** 2       # free-space reservation
MAX_REQUEST_BYTES = 8 * 1024 ** 2     # embedded EDL + request payload cap
# Execution deadline: same 8×-duration heuristic as final export,
# floored for tiny segments.
TIMEOUT_MIN_S = 120.0
TEMP_SUFFIX = ".p4.tmp"          # temp marker; never published unvalidated


def profiles_doc() -> dict[str, Any]:
    return {k: dict(v) for k, v in PROFILES.items()}


def edl_for(session: Session, tl) -> dict[str, Any]:
    """The canonical preview render document: always `ade-edl/2` —
    the full-fidelity multitrack doc the `i5render/v1` composite path
    consumes (lane placement, spatial/anim/camera state). A v1 doc
    would route the render off the canonical engine, so the preview
    never renders v1 — v2 is always expressible for committed state."""
    from app.domain import timeline as tld
    return tld.edl_json_v2(session, tl)


def edl_sha(session: Session, tl) -> str:
    """Deterministic sha of the canonical preview doc — the staleness
    identity. Same timeline state → byte-identical v2 doc → equal sha
    (the doc generator documents that invariant)."""
    return hashlib.sha256(json.dumps(
        edl_for(session, tl), sort_keys=True).encode()).hexdigest()


def gop_for(fps_num: int, fps_den: int) -> int:
    """Fixed GOP ~2 s of cadence, bounded — seek correctness never
    depends on keyframe distance (CFR decode reaches exact frames)."""
    fps = fps_num / max(1, fps_den)
    return min(240, max(12, round(fps * 2)))


def target_dims(canvas_w: int, canvas_h: int,
                profile: str) -> tuple[int, int]:
    """Exact preview output dims: fit the authoritative export canvas
    inside the profile box, aspect preserved, even-rounded, NEVER
    upscaled beyond the source/canvas geometry."""
    max_h = PROFILES[profile]["max_h"]
    # 16:9-profile width bound mirrors the proxy/export profile family.
    box_w = max_h * 16 // 9
    if canvas_w <= box_w and canvas_h <= max_h:
        w, h = canvas_w, canvas_h
    else:
        s = min(box_w / canvas_w, max_h / canvas_h)
        w, h = canvas_w * s, canvas_h * s
    w = max(2, round(w / 2) * 2)
    h = max(2, round(h / 2) * 2)
    return w, h


def admission(edl: dict[str, Any], start: int, end: int) -> list[str]:
    """Refusal reasons for a requested interval (empty = admissible).
    Refuse malformed, nonfinite, out-of-bounds and unsupported requests
    at admission — never silently at execution."""
    reasons: list[str] = []
    if not isinstance(start, int) or not isinstance(end, int):
        return ["frame interval must be integer global frames"]
    if start < 0:
        reasons.append(f"start_frame {start} is negative")
    if end <= start:
        reasons.append(
            f"empty interval [{start}, {end}) — end must exceed start")
    if end - start > MAX_SEGMENT_FRAMES:
        reasons.append(
            f"interval {end - start} frames exceeds the "
            f"{MAX_SEGMENT_FRAMES}-frame segment bound — request a "
            "shorter range")
    tb = edl.get("timebase") or {}
    if int(tb.get("num") or 0) <= 0 or int(tb.get("den") or 0) <= 0:
        reasons.append("timeline frame rate is not positive")
    track_kind = {t.get("id"): t.get("kind")
                  for t in edl.get("tracks") or []}
    track_vis = {t.get("id"): t.get("visible")
                 for t in edl.get("tracks") or []}
    visible_overlap = False
    program_end = 0
    # (occ_start, occ_end, source sha) per visible clip — the same
    # unique-source-per-window bound `stage_windows` enforces runs at
    # admission: a window whose overlapping sources exceed stage
    # capacity would refuse at execution anyway.
    spans: list[tuple[int, int, str]] = []
    for c in edl.get("clips") or []:
        if track_kind.get(c.get("track_id")) == "audio" \
                or track_vis.get(c.get("track_id")) is False:
            continue
        s = int(c.get("start_frames") or 0)
        src = c.get("source") or {}
        fps = ((int(src.get("fps_num") or 0))
               / max(1, int(src.get("fps_den") or 1)))
        tl_fps = int(tb.get("num") or 1) / max(1, int(tb.get("den") or 1))
        # Lane occupancy: ceil(start + source-range extent in tl frames)
        ext = (int(c.get("out_frame") or 0)
               - int(c.get("in_frame") or 0)) * (tl_fps / fps if fps else 0)
        import math
        occ_end = math.ceil(s + ext)
        program_end = max(program_end, occ_end)
        if s < end and occ_end > start:
            visible_overlap = True
            spans.append((s, occ_end,
                          str(c.get("sha256") or c["clip_id"])))
    if program_end and end > program_end:
        reasons.append(
            f"end_frame {end} exceeds the timeline program end "
            f"({program_end} frames)")
    if not visible_overlap:
        reasons.append(
            "no visible-lane clip covers the requested interval — "
            "nothing to render")
    from app.domain import timeline_export as _tx
    f = start
    while f < end and spans:
        m = min(end, f + MAX_SEGMENT_FRAMES)
        active = {sha for s0, e0, sha in spans if s0 < m and e0 > f}
        if len(active) > _tx.STAGE_MAX_INPUTS:
            reasons.append(
                f"{len(active)} unique sources overlap inside "
                f"[{f}, {m}) — exceeds the {_tx.STAGE_MAX_INPUTS}-input "
                "stage capacity; split the preview request")
            break
        f = m
    return reasons


def contract_for(*, project_id: str, timeline_id: str,
                 timeline_revision: int, edl_sha256: str,
                 start_frame: int, end_frame: int,
                 fps_num: int, fps_den: int,
                 width: int, height: int, profile: str,
                 encoder: str, toolchain: dict[str, Any],
                 media_sha256s: list[str]) -> dict[str, Any]:
    """The versioned preview-segment contract — every field that could
    change the produced bytes or their interpretation lands in the
    fingerprint."""
    ff = (toolchain.get("ffmpeg") or {})
    return {
        "recipe": CONTRACT_RECIPE,
        "engine": ENGINE_CONTRACT,
        "profile": profile,
        "codec": "h264",
        "encoder": encoder,
        "container": "mp4",
        "pix_fmt": "yuv420p",
        "gop": gop_for(fps_num, fps_den),
        # Deterministic temporal contract: segment frame i is global
        # timeline frame start_frame + i (absolute-domain evaluation —
        # history-dependent follow never resets at the boundary).
        "timestamp_policy": "tl-frame-indexed",
        "audio_policy": "drop",
        "start_frame": int(start_frame),
        "end_frame": int(end_frame),
        "fps_num": int(fps_num),
        "fps_den": int(fps_den),
        "target_w": int(width),
        "target_h": int(height),
        "project_id": project_id,
        "timeline_id": timeline_id,
        "timeline_revision": int(timeline_revision),
        "edl_sha256": edl_sha256,
        "media_sha256s": sorted(set(media_sha256s)),
        "ffmpeg_version": " ".join(
            (ff.get("version") or "").split()[:3]),
        "ffmpeg_source": ff.get("source"),
    }


def fingerprint(contract: dict[str, Any]) -> str:
    """Versioned derivation fingerprint — the dedup/lookup key. Binds
    project + timeline + pinned content so segments can never collide
    across projects, timelines, revisions or render configurations."""
    canon = {
        "recipe": FINGERPRINT_RECIPE,
        **{k: contract[k] for k in (
            "engine", "profile", "codec", "encoder", "container",
            "pix_fmt", "gop", "timestamp_policy", "audio_policy",
            "start_frame", "end_frame", "fps_num", "fps_den",
            "target_w", "target_h", "project_id", "timeline_id",
            "timeline_revision", "edl_sha256", "media_sha256s",
            "ffmpeg_version")},
    }
    return hashlib.sha256(
        json.dumps(canon, sort_keys=True, separators=(",", ":"))
        .encode()).hexdigest()


def lookup(session: Session, project_id: str, timeline_id: str,
           fingerprint_: str) -> PreviewSegment | None:
    return session.execute(
        select(PreviewSegment).where(
            PreviewSegment.project_id == project_id,
            PreviewSegment.timeline_id == timeline_id,
            PreviewSegment.fingerprint == fingerprint_)
    ).scalar_one_or_none()


def in_flight_count(session: Session, project_id: str) -> int:
    from app.db.models import GenerationJob
    return int(session.execute(
        select(func.count()).select_from(GenerationJob).where(
            GenerationJob.project_id == project_id,
            GenerationJob.adapter_id == "ops.preview.render",
            GenerationJob.status.in_(("queued", "running")))
    ).scalar() or 0)


def pending_frames(session: Session, project_id: str) -> int:
    """Aggregate admitted work: sum of requested frames across the
    project's in-flight preview jobs."""
    from app.db.models import GenerationJob
    total = 0
    for job in session.execute(
            select(GenerationJob).where(
                GenerationJob.project_id == project_id,
                GenerationJob.adapter_id == "ops.preview.render",
                GenerationJob.status.in_(("queued", "running")))
    ).scalars().all():
        req = job.request_json or {}
        total += max(0, int(req.get("end_frame") or 0)
                     - int(req.get("start_frame") or 0))
    return total


def aggregate_bytes(session: Session, project_id: str) -> int:
    return int(session.execute(
        select(func.coalesce(func.sum(PreviewSegment.byte_size), 0))
        .where(PreviewSegment.project_id == project_id,
               PreviewSegment.status == "ready")).scalar() or 0)


def project_quota(session: Session, project) -> int:
    try:
        return int((project.settings_json or {}).get(
            "preview_quota_bytes") or AGGREGATE_CAP_BYTES)
    except (TypeError, ValueError):
        return AGGREGATE_CAP_BYTES


def verify_blob(session: Session, storage, segment_sha256: str) -> str:
    """Content verification against the CAS address: 'ok' | 'missing' |
    'corrupt'. A content-addressed blob is verified only when its bytes
    hash back to the address — an existing file with foreign bytes is
    'corrupt', never servable."""
    af = session.get(AssetFile, segment_sha256) if segment_sha256 else None
    if af is None:
        return "missing"
    try:
        path = storage.file_path(session, af)
        if not path.exists():
            return "missing"
        from app.domain.storage import hash_file
        actual, _ = hash_file(path)
    except (FileNotFoundError, ValueError):
        return "missing"
    return "ok" if actual == segment_sha256 else "corrupt"


def is_stale(row: PreviewSegment, current_edl_sha256: str) -> bool:
    """Ready row whose pinned EDL sha no longer matches the committed
    timeline — conservative whole-timeline invalidation (history-
    dependent state is absolute-domain; nothing finer is claimed)."""
    return row.edl_sha256 != current_edl_sha256


def refcount(session: Session, sha256: str) -> int:
    """Live references to a CAS blob held by preview rows — combined
    with the source/proxy counters when deciding blob deletion."""
    return int(session.execute(
        select(func.count()).select_from(PreviewSegment).where(
            PreviewSegment.segment_sha256 == sha256)).scalar() or 0)


def delete_row(session: Session, storage, row: PreviewSegment,
               location=None) -> dict:
    """Drop the lifecycle row; unlink the blob only when NOTHING
    references it — asset versions, proxies, other segment rows and
    derived manifests all count (never original media)."""
    from app.db.models import StorageLocation
    from app.domain import proxy as pxd
    from app.domain.storage import safe_join
    sha = row.segment_sha256
    row_id = row.id
    session.delete(row)
    session.flush()
    removed_blob = False
    if sha and pxd.refcount(session, sha) + refcount(session, sha) == 0:
        af = session.get(AssetFile, sha)
        if af is not None:
            try:
                if storage is not None:
                    p = storage.file_path(session, af)
                else:
                    loc = session.get(StorageLocation,
                                      af.storage_location_id)
                    p = safe_join(loc.root_path, af.rel_path) \
                        if loc else None
                if p is not None:
                    p.unlink(missing_ok=True)
                    removed_blob = True
            except (FileNotFoundError, ValueError, OSError):
                pass
            session.delete(af)
    return {"deleted_row": row_id, "blob_removed": removed_blob}


def evict_lru(session: Session, storage, project_id: str,
              needed_bytes: int) -> dict:
    """Free `needed_bytes` under the aggregate cap by dropping the least
    recently used READY segments. Only preview rows/blobs — original
    media is never touched."""
    evicted: list[str] = []
    freed = 0
    rows = session.execute(
        select(PreviewSegment).where(
            PreviewSegment.project_id == project_id,
            PreviewSegment.status == "ready")
        .order_by(PreviewSegment.last_used_at.asc().nullsfirst(),
                  PreviewSegment.created_at.asc())).scalars().all()
    for row in rows:
        if freed >= needed_bytes:
            break
        freed += row.byte_size or 0
        evicted.append(row.id)
        delete_row(session, storage, row)
    return {"evicted": evicted, "freed_bytes": freed}


def reconcile_orphans(session: Session) -> int:
    """Startup sweep: 'generating' rows whose job is terminal were left
    mid-flight — mark them failed honestly (the job row holds the real
    error). Re-queued jobs stay 'generating' for the adapter to finish."""
    from app.db.models import GenerationJob
    n = 0
    for row in session.execute(
            select(PreviewSegment).where(
                PreviewSegment.status == "generating")).scalars().all():
        job = session.get(GenerationJob, row.job_id) if row.job_id else None
        if job is None:
            row.status = "failed"
            row.error = "generation job record missing"
            n += 1
        elif job.status in ("failed", "cancelled"):
            row.status = "failed" if job.status == "failed" else "stale"
            row.error = job.error or f"generation job {job.status}"
            n += 1
    return n


def out_dict(row: PreviewSegment, *, stale: bool = False) -> dict[str, Any]:
    m = row.media_json or {}
    return {
        "id": row.id,
        "timeline_id": row.timeline_id,
        "timeline_revision": row.timeline_revision,
        "edl_sha256": row.edl_sha256,
        "start_frame": row.start_frame,
        "end_frame": row.end_frame,
        "fps_num": row.fps_num,
        "fps_den": row.fps_den,
        "profile": row.profile,
        "fingerprint": row.fingerprint,
        "status": "stale" if stale and row.status == "ready" else row.status,
        "segment_sha256": row.segment_sha256,
        "byte_size": row.byte_size,
        "width": m.get("width"), "height": m.get("height"),
        "fps": m.get("fps"), "duration_s": m.get("duration_s"),
        "codec": m.get("codec"), "frames": m.get("frames"),
        "job_id": row.job_id,
        "error": row.error,
        "contract": {k: row.contract_json.get(k) for k in (
            "recipe", "engine", "codec", "encoder", "container",
            "pix_fmt", "gop", "timestamp_policy", "audio_policy",
            "target_w", "target_h", "start_frame", "end_frame")},
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }
