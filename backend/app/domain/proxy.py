"""P-3 — source media proxies (derived media for interactive preview).

A proxy is an H.264/MP4 re-encode of one immutable asset version's first
video stream, produced by the approved bundled FFmpeg under a
deterministic, versioned contract. Identity = `sourceproxy-fingerprint/
v1` over {source sha256, selected stream, timestamp policy, profile,
codec/settings, color/orientation policy, toolchain identity}. Timeline
edits never enter the fingerprint — they don't alter proxy inputs, so
they never invalidate a proxy (Pkg D).

The contract binds temporal semantics: `-fps_mode passthrough` preserves
each input frame's PTS exactly (proxy frame N == source frame N, no
dup/drop, no CFR conversion). VFR sources are refused rather than
silently retimed; the preview admission already refuses them anyway.

Proxy bytes are ordinary CAS blobs (deduped, location-relative, atomic
publish). Rows in `media_proxies` are the lifecycle records; proxy blobs
never appear in `asset_versions`, so export plans and backup payloads
only ever reference original media.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.models import Asset, AssetFile, AssetVersion, MediaProxy, utcnow

CONTRACT_RECIPE = "sourceproxy/v1"
FINGERPRINT_RECIPE = "sourceproxy-fingerprint/v1"

# --- quality profiles (Pkg A) ------------------------------------------------
# Profile heights are MAXIMUM target heights: subject to the source's
# aspect ratio and never upscaled. Width follows the aspect ratio (even).
PROFILES: dict[str, dict[str, Any]] = {
    "p540": {"label": "540p", "max_h": 540},
    "p720": {"label": "720p", "max_h": 720},
    "p1080": {"label": "1080p", "max_h": 1080},
}
DEFAULT_PROFILE = "p720"  # Guided default; professionals may override.

# --- bounded generation / storage limits (Pkg I) ------------------------------
MAX_SOURCE_DURATION_S = 4 * 3600      # refuse sources beyond 4 h
MAX_SOURCE_FRAMES = 4 * 3600 * 240    # refuse absurd frame counts
MAX_SOURCE_DIM = 8192                 # refuse >8K geometry
MAX_PROXY_JOB_BYTES = 2 * 1024 ** 3   # refuse a proxy output over 2 GiB
AGGREGATE_CAP_BYTES = 4 * 1024 ** 3   # per-project proxy bytes ceiling
RESERVE_BYTES = 512 * 1024 ** 2       # free-space reservation beyond estimate
MAX_QUEUED_JOBS = 3                   # queued+running proxy jobs per project
TEMP_SUFFIX = ".p3.tmp"               # temp marker; never published unvalidated

# Source pixel formats that carry an alpha plane — re-encoding them to
# opaque yuv420p would silently lose semantics, so they are refused.
_ALPHA_PIX_FMTS = frozenset({
    "yuva420p", "yuva422p", "yuva444p", "yuva420p9le", "yuva420p10le",
    "yuva422p10le", "yuva444p10le", "yuva444p16le", "rgba", "bgra",
    "argb", "abgr", "gbrap", "gbrap10le", "gbrap16le", "ya8", "ya16le",
    "vuya", "avuy", "bayer_rggb8",
})


def profiles_doc() -> dict[str, Any]:
    return {k: dict(v) for k, v in PROFILES.items()}


def target_dims(src_w: int, src_h: int, profile: str) -> tuple[int, int]:
    """Exact proxy coded dims: max profile height subject to aspect ratio,
    rounded even, never upscaled."""
    max_h = PROFILES[profile]["max_h"]
    h = min(src_h, max_h)
    if h == src_h:
        return src_w, src_h
    w = max(2, round(src_w * h / src_h / 2) * 2)
    return w, h


def gop_for(fps: float) -> int:
    """Fixed GOP ~2 s of source cadence, bounded. -sc_threshold 0 makes
    the cadence deterministic (no scene-cut drift)."""
    return min(240, max(12, round(fps * 2)))


def admission(probe: dict[str, Any]) -> list[str]:
    """Refusal reasons for a source probe (empty = admissible). Refuse
    rather than silently lose required semantics (Pkg A/C)."""
    reasons: list[str] = []
    if not probe.get("ok"):
        return ["source has no usable probe — import/unprobeable media "
                "cannot be proxied"]
    if probe.get("vfr"):
        reasons.append(
            "variable frame rate source — no deterministic frame mapping "
            "under the CFR preview contract; refused rather than retimed")
    pf = (probe.get("pix_fmt") or "").lower()
    if pf in _ALPHA_PIX_FMTS:
        reasons.append(
            f"source pixel format '{pf}' carries an alpha plane — "
            "opaque proxy encoding would lose it")
    w, h = int(probe.get("width") or 0), int(probe.get("height") or 0)
    if w <= 0 or h <= 0:
        reasons.append("source probe reports no video geometry")
    elif max(w, h) > MAX_SOURCE_DIM:
        reasons.append(
            f"source geometry {w}×{h} exceeds the {MAX_SOURCE_DIM}px "
            "proxy bound")
    dur = float(probe.get("duration_s") or 0)
    if dur <= 0:
        reasons.append("source probe reports no duration")
    elif dur > MAX_SOURCE_DURATION_S:
        reasons.append(
            f"source duration {dur}s exceeds the "
            f"{MAX_SOURCE_DURATION_S}s proxy bound")
    frames = int(probe.get("frames") or 0)
    if frames and frames > MAX_SOURCE_FRAMES:
        reasons.append(
            f"source frame count {frames} exceeds the "
            f"{MAX_SOURCE_FRAMES} proxy bound")
    if float(probe.get("fps") or 0) <= 0:
        reasons.append("source probe reports no frame rate")
    return reasons


def contract_for(source_sha256: str, probe: dict[str, Any], profile: str,
                 *, encoder: str, toolchain: dict[str, Any]) -> dict[str, Any]:
    """The versioned generation contract — every field that could change
    the produced bytes or their interpretation lands in the fingerprint."""
    fps = float(probe.get("fps") or 0)
    w, h = target_dims(int(probe["width"]), int(probe["height"]), profile)
    ff = (toolchain.get("ffmpeg") or {})
    return {
        "recipe": CONTRACT_RECIPE,
        "profile": profile,
        "codec": "h264",
        "encoder": encoder,
        "container": "mp4",
        "pix_fmt": "yuv420p",
        "gop": gop_for(fps),
        # Deterministic temporal contract: index-preserving PTS
        # passthrough — proxy frame i is source frame i, same timestamps.
        "timestamp_policy": "pts-passthrough",
        "orientation_policy": "bake-display-rotation",
        "color_policy": "passthrough",
        "alpha_policy": "refuse",
        "audio_policy": "drop",
        "stream": "v:0",
        "target_w": w,
        "target_h": h,
        "source_sha256": source_sha256,
        "source_fps": fps,
        "source_w": int(probe["width"]),
        "source_h": int(probe["height"]),
        "ffmpeg_version": " ".join(
            (ff.get("version") or "").split()[:3]),
        "ffmpeg_source": ff.get("source"),
    }


def fingerprint(contract: dict[str, Any]) -> str:
    """Versioned derivation fingerprint — the dedup/lookup key."""
    canon = {
        "recipe": FINGERPRINT_RECIPE,
        **{k: contract[k] for k in (
            "profile", "codec", "encoder", "container", "pix_fmt", "gop",
            "timestamp_policy", "orientation_policy", "color_policy",
            "alpha_policy", "audio_policy", "stream", "target_w",
            "target_h", "source_sha256", "source_fps", "source_w",
            "source_h", "ffmpeg_version")},
    }
    return hashlib.sha256(
        json.dumps(canon, sort_keys=True, separators=(",", ":"))
        .encode()).hexdigest()


def build_argv(ffmpeg: str, src: Path, dst: Path, contract: dict) -> list[str]:
    """Deterministic encode argv. Passthrough timestamps; fixed GOP;
    faststart; video-only; temp output validated before publication."""
    args = [
        ffmpeg, "-nostdin", "-v", "error", "-xerror", "-y",
        "-i", str(src),
        "-map", "0:v:0",
        "-an",
        "-fps_mode", "passthrough",
    ]
    if contract["target_w"] != contract.get("source_w") or \
            contract["target_h"] != contract.get("source_h"):
        args += ["-vf", f"scale=-2:{contract['target_h']}"]
    args += [
        "-c:v", contract["encoder"],
        "-pix_fmt", "yuv420p",
        "-g", str(contract["gop"]),
        "-movflags", "+faststart",
        "-f", "mp4", str(dst),
    ]
    return args


def lookup(session: Session, project_id: str, fingerprint_: str,
           source_sha256: str) -> MediaProxy | None:
    return session.execute(
        select(MediaProxy).where(
            MediaProxy.project_id == project_id,
            MediaProxy.source_sha256 == source_sha256,
            MediaProxy.fingerprint == fingerprint_)).scalar_one_or_none()


def ready_for_fingerprint(session: Session, fingerprint_: str) -> MediaProxy | None:
    """Any project's ready row for this fingerprint — the blob is shared
    CAS content; reusing it across projects is the dedup contract."""
    return session.execute(
        select(MediaProxy).where(
            MediaProxy.fingerprint == fingerprint_,
            MediaProxy.status == "ready",
            MediaProxy.proxy_sha256 != "")).scalars().first()


def aggregate_bytes(session: Session, project_id: str) -> int:
    return int(session.execute(
        select(func.coalesce(func.sum(MediaProxy.byte_size), 0)).where(
            MediaProxy.project_id == project_id,
            MediaProxy.status == "ready")).scalar() or 0)


def project_quota(session: Session, project) -> int:
    try:
        return int((project.settings_json or {}).get(
            "proxy_quota_bytes") or AGGREGATE_CAP_BYTES)
    except (TypeError, ValueError):
        return AGGREGATE_CAP_BYTES


def verify_blob(session: Session, storage, proxy_sha256: str) -> str:
    """cheap existence check first; 'ok' | 'missing'."""
    af = session.get(AssetFile, proxy_sha256) if proxy_sha256 else None
    if af is None:
        return "missing"
    try:
        return "ok" if storage.file_path(session, af).exists() else "missing"
    except (FileNotFoundError, ValueError):
        return "missing"


def is_stale(session: Session, row: MediaProxy) -> bool:
    """Ready row whose bound source sha no longer matches the asset's
    current version — the fingerprint binds old content."""
    ver = session.get(AssetVersion, row.source_version_id)
    asset = session.get(Asset, row.source_asset_id)
    if asset is None or asset.status == "deleted":
        return True
    cur = session.get(AssetVersion, asset.current_version_id) \
        if asset.current_version_id else ver
    return cur is not None and cur.sha256 != row.source_sha256


def refcount(session: Session, sha256: str) -> int:
    """Live references to a CAS blob: asset versions + proxy rows +
    preview-segment rows + derived manifests (waveform levels inside
    asset_versions.media_json)."""
    from app.db.models import PreviewSegment
    n = session.execute(
        select(func.count()).select_from(AssetVersion).where(
            AssetVersion.sha256 == sha256)).scalar() or 0
    n += session.execute(
        select(func.count()).select_from(MediaProxy).where(
            MediaProxy.proxy_sha256 == sha256)).scalar() or 0
    n += session.execute(
        select(func.count()).select_from(PreviewSegment).where(
            PreviewSegment.segment_sha256 == sha256)).scalar() or 0
    n += _media_json_refcount(session, sha256)
    return n


def _media_json_refcount(session: Session, sha256: str) -> int:
    """Derived blobs referenced inside version media_json (waveform level
    shas etc.) — a LIKE scan is bounded by the version-row count."""
    from sqlalchemy import cast, String
    return int(session.execute(
        select(func.count()).select_from(AssetVersion).where(
            cast(AssetVersion.media_json, String).like(f"%{sha256}%"))
    ).scalar() or 0)


def delete_row(session: Session, storage, row: MediaProxy,
               location=None) -> dict:
    """Drop the lifecycle row; unlink the blob only when nothing else
    references it (never original assets — originals live in
    asset_versions, always counted by refcount). `storage` may be None —
    the blob path then resolves via the location row directly."""
    from app.db.models import StorageLocation
    from app.domain.storage import safe_join
    sha = row.proxy_sha256
    row_id = row.id
    session.delete(row)
    session.flush()
    removed_blob = False
    if sha and refcount(session, sha) == 0:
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
    recently used READY proxies. Only proxy rows/blobs — original media
    is never touched."""
    evicted: list[str] = []
    freed = 0
    rows = session.execute(
        select(MediaProxy).where(
            MediaProxy.project_id == project_id,
            MediaProxy.status == "ready")
        .order_by(MediaProxy.last_used_at.asc().nullsfirst(),
                  MediaProxy.created_at.asc())).scalars().all()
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
            select(MediaProxy).where(MediaProxy.status == "generating")
            ).scalars().all():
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


def out_dict(row: MediaProxy, *, stale: bool = False) -> dict[str, Any]:
    m = row.media_json or {}
    return {
        "id": row.id,
        "asset_id": row.source_asset_id,
        "source_version_id": row.source_version_id,
        "source_sha256": row.source_sha256,
        "profile": row.profile,
        "fingerprint": row.fingerprint,
        "status": "stale" if stale and row.status == "ready" else row.status,
        "proxy_sha256": row.proxy_sha256,
        "byte_size": row.byte_size,
        "width": m.get("width"), "height": m.get("height"),
        "fps": m.get("fps"), "duration_s": m.get("duration_s"),
        "codec": m.get("codec"), "frames": m.get("frames"),
        "job_id": row.job_id,
        "error": row.error,
        "contract": {k: row.contract_json.get(k) for k in (
            "recipe", "codec", "encoder", "container", "pix_fmt", "gop",
            "timestamp_policy", "orientation_policy", "color_policy",
            "audio_policy", "alpha_policy", "target_w", "target_h")},
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }
