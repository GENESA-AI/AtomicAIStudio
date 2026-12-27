"""AVEP-3-I1 — durable spatial-motion persistence + governed ops.

Two physical layers:

* ``spatial_paths`` rows — reusable ``spatialpath/v1`` geometry. Path
  CRUD here is the internal service the governed ``spatial.path.*``
  commands call; each mutation bumps the row's own ``revision`` and
  appends an ``entity_revisions`` trail entry (paths are project
  entities — like presets, they do not ride the timeline undo stack).

* ``spatial_bindings`` rows — ``spatialbind/v1`` per-clip bindings.
  Bindings are clip-scoped timeline state: snapshots capture them,
  ``_restore_snapshot`` reconciles them (undo/redo), and clip
  lifecycle hooks (trim/split/duplicate/delete) maintain them with
  exactly the anim_channels semantics — including the stable
  coordinate-origin rule (clip-local origins are never rewritten; a
  split's right fragment inherits ``origin - cut_off``).

The binding's temporal progress channel is stored on the row
(``static_progress`` + ``keys_json``) and validated/evaluated through
the canonical animation channel machinery on the [0,1] progress domain
(``spatial.PROGRESS_CARRIER_PARAM`` — identical bound semantics; the
transform PARAMS registry is untouched).

Governed editing mirrors anim_store: ops are staged on an in-memory
copy of the persisted binding state, validated end-to-end, then
written once — the preview path runs the identical planner so a
preview shows the real refusal.
"""

from __future__ import annotations

import copy
import json
from dataclasses import replace
from fractions import Fraction
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.db.models import (
    EntityRevision,
    SpatialBinding,
    SpatialPath,
    Timeline,
    TimelineClip,
    new_id,
    utcnow,
)
from app.domain import anim_store
from app.domain import animation as A
from app.domain import spatial as S
from app.domain.timeline import TimelineError


class SpatialStoreError(TimelineError):
    """Persistence-boundary violation — same 422 surface as
    TimelineError/AnimStoreError."""


def _fail(msg: str) -> None:
    raise SpatialStoreError(msg)


def _row_keys(row: SpatialBinding) -> list[dict]:
    try:
        keys = json.loads(row.keys_json or "[]")
    except (TypeError, ValueError) as exc:
        _fail(f"spatial binding {row.id}: malformed keys_json ({exc})")
    if not isinstance(keys, list):
        _fail(f"spatial binding {row.id}: keys_json must be a list")
    return keys


# ── spatialbind/v1 contract <-> row ──────────────────────────────────

def binding_contract(row: SpatialBinding) -> dict:
    """The spatialbind/v1 persisted state (no row identity)."""
    state = {"version": S.SCHEMA_VERSION,
             "path_id": row.path_id,
             "enabled": bool(row.enabled),
             "mode": row.mode,
             "direction": row.direction,
             "orientation": row.orientation,
             "orientation_offset_deg": row.orientation_offset_deg,
             "time_domain": row.time_domain,
             "origin_tl_frames": row.origin_tl_frames,
             "static_progress": row.static_progress,
             "keys": _row_keys(row)}
    try:
        return S.validate_binding_state(state)
    except S.SpatialError as exc:
        _fail(f"spatial binding {row.id}: {exc}")


def binding_state(row: SpatialBinding) -> dict:
    """API/snapshot shape — the contract state plus row identity."""
    return {**binding_contract(row), "id": row.id,
            "clip_id": row.clip_id, "revision": row.revision}


def _binding_row(session: Session, clip_id: str) -> SpatialBinding | None:
    return session.execute(
        select(SpatialBinding).where(
            SpatialBinding.clip_id == clip_id)).scalar_one_or_none()


def clip_spatial_state(session: Session, clip_id: str) -> dict:
    """Persisted spatial state for one clip — ``{version, binding}``
    where binding is null when the clip is unbound (inert)."""
    row = _binding_row(session, clip_id)
    return {"version": S.SCHEMA_VERSION,
            "binding": None if row is None else binding_state(row)}


def _stamp_state_key_ids(state: dict) -> None:
    """Every stored keyframe gets a stable identity (identity is
    assigned at write time — a preview reports provisional keys)."""
    for k in state["keys"]:
        if not k.get("id"):
            k["id"] = new_id()


def _write_binding(session: Session, clip: TimelineClip,
                   state: dict) -> SpatialBinding:
    """Update the clip's binding row from a validated contract state —
    keys are identity-stamped, revision bumps, timestamps refresh."""
    row = _binding_row(session, clip.id)
    if row is None:
        _fail(f"clip '{clip.id}' has no spatial binding")
    st = S.validate_binding_state(state)
    _stamp_state_key_ids(st)
    row.path_id = st["path_id"]
    row.enabled = st["enabled"]
    row.mode = st["mode"]
    row.direction = st["direction"]
    row.orientation = st["orientation"]
    row.orientation_offset_deg = st["orientation_offset_deg"]
    row.time_domain = st["time_domain"]
    row.origin_tl_frames = st["origin_tl_frames"]
    row.static_progress = st["static_progress"]
    row.keys_json = A.canonical_json(st["keys"])
    row.revision += 1
    row.updated_at = utcnow()
    session.flush()
    return row


def bind_clip(session: Session, clip: TimelineClip, path: SpatialPath,
              fields: dict | None = None) -> SpatialBinding:
    """Create the clip's binding row (one binding per clip)."""
    if _binding_row(session, clip.id) is not None:
        _fail(f"clip '{clip.id}' already has a spatial binding — "
              "update or unbind it instead")
    state = dict(S.BINDING_DEFAULTS)
    state["path_id"] = path.id
    if fields:
        for k in S.BINDING_DEFAULTS:
            if k in fields and k not in ("version",):
                state[k] = fields[k]
    try:
        st = S.validate_binding_state(state)
    except S.SpatialError as exc:
        _fail(str(exc))
    _stamp_state_key_ids(st)
    row = SpatialBinding(
        project_id=clip.project_id, clip_id=clip.id, path_id=path.id,
        enabled=st["enabled"], mode=st["mode"],
        direction=st["direction"], orientation=st["orientation"],
        orientation_offset_deg=st["orientation_offset_deg"],
        time_domain=st["time_domain"],
        origin_tl_frames=st["origin_tl_frames"],
        static_progress=st["static_progress"],
        keys_json=A.canonical_json(st["keys"]))
    session.add(row)
    session.flush()
    return row


def unbind_clip(session: Session, clip: TimelineClip) -> bool:
    return bool(session.execute(
        delete(SpatialBinding).where(
            SpatialBinding.clip_id == clip.id)).rowcount)


def delete_clip_spatial(session: Session, clip_id: str) -> None:
    session.execute(delete(SpatialBinding).where(
        SpatialBinding.clip_id == clip_id))


# ── spatialpath/v1 path rows ─────────────────────────────────────────

def _path_row(session: Session, project_id: str, path_id: str
              ) -> SpatialPath:
    row = session.execute(
        select(SpatialPath).where(
            SpatialPath.id == (path_id or ""),
            SpatialPath.project_id == project_id)).scalar_one_or_none()
    if row is None:
        raise KeyError(f"spatial path '{path_id}' not found")
    return row


def path_doc(row: SpatialPath) -> S.SpatialPathDoc:
    try:
        return S.parse_path_geometry(row.geometry_json)
    except S.SpatialError as exc:
        _fail(f"spatial path {row.id}: {exc}")


def path_state(row: SpatialPath) -> dict:
    return {"id": row.id, "name": row.name, "contract": row.contract,
            "closed": bool(row.closed),
            "geometry": json.loads(row.geometry_json),
            "revision": row.revision,
            "created_at": str(row.created_at),
            "updated_at": str(row.updated_at)}


def list_paths(session: Session, project_id: str) -> list[dict]:
    rows = session.execute(
        select(SpatialPath).where(SpatialPath.project_id == project_id)
        .order_by(SpatialPath.name, SpatialPath.id)).scalars().all()
    return [path_state(r) for r in rows]


def create_path(session: Session, project_id: str, name: str,
                geometry: Any) -> SpatialPath:
    name = (name or "").strip()
    if not name or len(name) > S.MAX_NAME:
        _fail(f"path name is required (≤ {S.MAX_NAME} chars)")
    try:
        doc = S.parse_path_geometry(geometry)
    except S.SpatialError as exc:
        _fail(str(exc))
    n = session.execute(
        select(SpatialPath).where(
            SpatialPath.project_id == project_id)).scalars().all()
    if len(n) >= S.MAX_PATHS_PER_PROJECT:
        _fail(f"at most {S.MAX_PATHS_PER_PROJECT} spatial paths per "
              "project")
    text = S.geometry_json_text(doc)
    if len(text.encode("utf-8")) > S.GEOMETRY_MAX_BYTES:
        _fail(f"path geometry exceeds {S.GEOMETRY_MAX_BYTES} bytes")
    row = SpatialPath(project_id=project_id, name=name,
                      contract=S.CONTRACT_PATH, closed=doc.closed,
                      geometry_json=text)
    session.add(row)
    session.flush()
    _write_path_revision(session, row)
    return row


def _write_path_revision(session: Session, row: SpatialPath) -> None:
    session.add(EntityRevision(
        entity_type="spatial_path", entity_id=row.id,
        project_id=row.project_id, revision=row.revision,
        snapshot_json=path_state(row)))


def update_path(session: Session, row: SpatialPath, *,
                name: str | None = None,
                geometry: Any = None) -> SpatialPath:
    if name is not None:
        name = name.strip()
        if not name or len(name) > S.MAX_NAME:
            _fail(f"path name is required (≤ {S.MAX_NAME} chars)")
        row.name = name
    if geometry is not None:
        try:
            doc = S.parse_path_geometry(geometry)
        except S.SpatialError as exc:
            _fail(str(exc))
        text = S.geometry_json_text(doc)
        if len(text.encode("utf-8")) > S.GEOMETRY_MAX_BYTES:
            _fail(f"path geometry exceeds {S.GEOMETRY_MAX_BYTES} bytes")
        row.geometry_json = text
        row.closed = doc.closed
    row.revision += 1
    row.updated_at = utcnow()
    session.flush()
    _write_path_revision(session, row)
    return row


def duplicate_path(session: Session, row: SpatialPath,
                   name: str | None = None) -> SpatialPath:
    """Independent copy — new path identity; the geometry document is
    carried verbatim (node/segment ids are path-local)."""
    n = session.execute(
        select(SpatialPath).where(
            SpatialPath.project_id == row.project_id)).scalars().all()
    if len(n) >= S.MAX_PATHS_PER_PROJECT:
        _fail(f"at most {S.MAX_PATHS_PER_PROJECT} spatial paths per "
              "project")
    new_name = ((name or "").strip()
                or f"{row.name} copy")[:S.MAX_NAME]
    dup = SpatialPath(project_id=row.project_id, name=new_name,
                      contract=row.contract, closed=row.closed,
                      geometry_json=row.geometry_json)
    session.add(dup)
    session.flush()
    _write_path_revision(session, dup)
    return dup


def delete_path(session: Session, row: SpatialPath) -> None:
    """Refuse while any binding references the path — bindings must be
    unbound first (referential integrity at the domain boundary, the
    RESTRICT FK is the last line)."""
    bound = session.execute(
        select(SpatialBinding.clip_id).where(
            SpatialBinding.path_id == row.id)).scalars().all()
    if bound:
        _fail(f"spatial path '{row.id}' is bound to "
              f"{len(bound)} clip(s) — unbind before deleting")
    session.delete(row)
    session.flush()


def copy_project_paths(session: Session, src_project_id: str,
                       dst_project_id: str) -> dict[str, str]:
    """Project duplication — every path is copied independently; the
    clip-binding copy remaps path_id through the returned map."""
    idmap: dict[str, str] = {}
    for r in session.execute(
            select(SpatialPath).where(
                SpatialPath.project_id == src_project_id)
            .order_by(SpatialPath.name, SpatialPath.id)).scalars().all():
        nid = new_id()
        idmap[r.id] = nid
        session.add(SpatialPath(
            id=nid, project_id=dst_project_id, name=r.name,
            contract=r.contract, closed=r.closed,
            geometry_json=r.geometry_json, revision=r.revision))
    session.flush()
    return idmap


def remap_binding_paths(session: Session, project_id: str,
                        idmap: dict[str, str]) -> None:
    """After project duplication, point copied bindings at the copied
    paths. A binding whose path was not copied is dropped — partial
    copies never leave dangling references."""
    for r in session.execute(
            select(SpatialBinding).where(
                SpatialBinding.project_id == project_id)).scalars().all():
        if r.path_id in idmap:
            r.path_id = idmap[r.path_id]
        else:
            session.delete(r)
    session.flush()


# ── lifecycle hooks (called from domain.timeline / commands) ────────

def _binding_channel(row: SpatialBinding) -> A.Channel:
    """The row's progress channel as a contract Channel on the [0,1]
    carrier — identical bound semantics (validation, boundary-key
    insertion, tangent metadata all reuse animation.py machinery)."""
    keys = tuple(A.Keyframe(frame=k["frame"], value=k["value"],
                            interp=k.get("interp", "linear"),
                            curve=k.get("curve"), id=k.get("id"))
                 for k in _row_keys(row))
    return A.Channel(
        param=S.PROGRESS_CARRIER_PARAM, time_domain=row.time_domain,
        enabled=True, keys=keys,
        static_value=(S.PROGRESS_MIN if row.static_progress is None
                      else row.static_progress), id=row.id)


def _channel_to_keys_json(ch: A.Channel) -> str:
    return A.canonical_json([anim_store._key_to_json(k)
                             for k in ch.keys])


def on_trim(session: Session, tl_fps: Fraction, clip: TimelineClip,
            *, new_in: int, new_out: int) -> None:
    """Trim continuity for the progress channel — identical semantics
    to anim_store.on_trim: keys are never rewritten; boundary keys are
    inserted at the retained edges (clip-local edges via the origin,
    source-content edges verbatim)."""
    row = _binding_row(session, clip.id)
    if row is None:
        return
    ch = _binding_channel(row)
    src_fps = Fraction(clip.src_fps_num, clip.src_fps_den)
    new_extent = Fraction(new_out - new_in) * tl_fps / src_fps
    if ch.time_domain == "clip_local":
        in_f = anim_store._as_int(Fraction(-row.origin_tl_frames))
        out_f = anim_store._as_int(new_extent - row.origin_tl_frames)
    elif ch.time_domain == "source_content":
        in_f, out_f = new_in, new_out
    else:
        return
    new_ch = A.trim_channel(
        ch, in_f if in_f is not None and in_f > 0 else None,
        out_f if out_f is not None and out_f > 0 else None)
    row.keys_json = _channel_to_keys_json(
        anim_store._stamp_key_ids(new_ch))
    row.revision += 1
    session.flush()


def on_split(session: Session, clip: TimelineClip, right: TimelineClip,
             tl_fps: Fraction, *, at_tl: int, src_at: int) -> None:
    """Split continuity — both fragments keep ALL original keys plus
    the contract boundary key; the right fragment is a new binding row
    (new identity + fresh key ids) sharing the same path, with the
    inherited origin -cut_off for clip_local channels."""
    row = _binding_row(session, clip.id)
    if row is None:
        return
    ch = _binding_channel(row)
    cut_off = at_tl - clip.start_frames
    if ch.time_domain == "clip_local":
        at_chan = cut_off - row.origin_tl_frames
        if at_chan > 0:
            left, right_ch = A.split_channel(
                ch, at_chan, right_id=new_id())
        else:
            left = ch
            right_ch = A.duplicate_channel(ch, new_id=new_id())
        right_origin = row.origin_tl_frames - cut_off
    elif ch.time_domain == "source_content":
        left, right_ch = A.split_channel(ch, src_at, right_id=new_id())
        right_origin = 0
    else:
        left, right_ch = ch, A.duplicate_channel(ch, new_id=new_id())
        right_origin = 0
    right_ch = replace(
        right_ch, keys=tuple(
            A.Keyframe(frame=k.frame, value=k.value,
                       interp=k.interp, curve=k.curve, id=new_id())
            for k in right_ch.keys))
    row.keys_json = _channel_to_keys_json(
        anim_store._stamp_key_ids(left))
    row.revision += 1
    session.add(SpatialBinding(
        project_id=clip.project_id, clip_id=right.id,
        path_id=row.path_id, enabled=row.enabled, mode=row.mode,
        direction=row.direction, orientation=row.orientation,
        orientation_offset_deg=row.orientation_offset_deg,
        time_domain=row.time_domain, origin_tl_frames=right_origin,
        static_progress=row.static_progress,
        keys_json=_channel_to_keys_json(
            anim_store._stamp_key_ids(right_ch))))
    session.flush()


def copy_clip_spatial(session: Session, project_id: str,
                      src_clip_id: str, dst_clip_id: str,
                      path_idmap: dict[str, str] | None = None) -> None:
    """Identity-creating copy — new binding + keyframe ids; the SAME
    path row is shared (clip duplication shares geometry; project
    duplication remaps through path_idmap)."""
    row = _binding_row(session, src_clip_id)
    if row is None:
        return
    pid = row.path_id
    if path_idmap is not None:
        pid = path_idmap.get(pid)
        if pid is None:
            return  # source path not copied — no dangling binding
    keys = [{"id": new_id(), "frame": k["frame"], "value": k["value"],
             "interp": k.get("interp", "linear"),
             **({"curve": k["curve"]} if k.get("curve") else {})}
            for k in _row_keys(row)]
    session.add(SpatialBinding(
        project_id=project_id, clip_id=dst_clip_id, path_id=pid,
        enabled=row.enabled, mode=row.mode, direction=row.direction,
        orientation=row.orientation,
        orientation_offset_deg=row.orientation_offset_deg,
        time_domain=row.time_domain,
        origin_tl_frames=row.origin_tl_frames,
        static_progress=row.static_progress,
        keys_json=A.canonical_json(keys)))
    session.flush()


def restore_clip_spatial(session: Session, clip: TimelineClip,
                         snap: Any) -> None:
    """Revision-restore: reconcile the clip's binding to the snapshot's
    exact state (identity-preserving). None restores the unbound state.
    A snapshot referencing a path that no longer exists restores the
    unbound state — a snapshot can never resurrect a dangling
    reference."""
    if snap is None:
        delete_clip_spatial(session, clip.id)
        return
    snapd = dict(snap)
    snapd.pop("id", None)
    snapd.pop("clip_id", None)
    snapd.pop("revision", None)
    path_row = session.execute(
        select(SpatialPath).where(
            SpatialPath.id == (snapd.get("path_id") or ""),
            SpatialPath.project_id == clip.project_id)
        ).scalar_one_or_none()
    if path_row is None:
        delete_clip_spatial(session, clip.id)
        return
    try:
        st = S.validate_binding_state(snapd)
    except S.SpatialError as exc:
        _fail(f"snapshot binding: {exc}")
    row = _binding_row(session, clip.id)
    _stamp_state_key_ids(st)
    fields = {
        "path_id": st["path_id"], "enabled": st["enabled"],
        "mode": st["mode"], "direction": st["direction"],
        "orientation": st["orientation"],
        "orientation_offset_deg": st["orientation_offset_deg"],
        "time_domain": st["time_domain"],
        "origin_tl_frames": st["origin_tl_frames"],
        "static_progress": st["static_progress"],
        "keys_json": A.canonical_json(st["keys"])}
    if row is None:
        session.add(SpatialBinding(
            project_id=clip.project_id, clip_id=clip.id, **fields))
    else:
        for k, v in fields.items():
            setattr(row, k, v)
        row.revision += 1
    session.flush()


# ── evaluation (shared by render/export diagnostics) ─────────────────

def eval_clip_spatial(session: Session, clip: TimelineClip,
                      tl_fps: Fraction, clip_local_frame: int
                      ) -> dict | None:
    """The clip's spatial transform delta at a clip-local TIMELINE
    frame — same domain routing as eval_clip_transform (clip_local →
    frame − origin; source_content → integral source frame, fractional
    refuses; reserved domains → static progress). Returns None when the
    clip is unbound or the binding is disabled (inert)."""
    row = _binding_row(session, clip.id)
    if row is None or not row.enabled:
        return None
    st = binding_contract(row)
    path = path_doc(_path_row(session, clip.project_id, row.path_id))
    if st["time_domain"] == "clip_local":
        cf = clip_local_frame - st["origin_tl_frames"]
    elif st["time_domain"] == "source_content":
        src_fps = Fraction(clip.src_fps_num, clip.src_fps_den)
        sf = (Fraction(clip.in_frame)
              + Fraction(clip_local_frame) * src_fps / tl_fps)
        if sf.denominator != 1:
            _fail(f"spatial binding: clip-local frame "
                  f"{clip_local_frame} maps to a fractional source "
                  f"frame — quantize at the render boundary instead")
        cf = int(sf)
    else:
        # Reserved domains: only the static progress is defined.
        cf = st["origin_tl_frames"]
        st = dict(st)
        st["keys"] = []
    return S.binding_effect(path, st, cf)


# ── governed binding operations (UCC surface) ───────────────────────
#
# Ops staged on a copy of the persisted binding state — the same
# preview→approval→commit semantics as anim_store.plan_ops. Op names:
SPATIAL_OP_NAMES = (
    "spatial.enable", "spatial.mode", "spatial.direction",
    "spatial.orientation", "spatial.static",
    "progress.set", "progress.delete", "progress.move",
    "progress.interp", "progress.curve", "progress.reset")

_SPATIAL_OP_FIELDS: dict[str, frozenset] = {
    "spatial.enable": frozenset({"op", "clip_id", "enabled"}),
    "spatial.mode": frozenset({"op", "clip_id", "mode"}),
    "spatial.direction": frozenset({"op", "clip_id", "direction"}),
    "spatial.orientation": frozenset(
        {"op", "clip_id", "orientation", "offset_deg"}),
    "spatial.static": frozenset({"op", "clip_id", "value"}),
    "progress.set": frozenset(
        {"op", "clip_id", "key_id", "frame", "frame_domain", "value",
         "interp", "curve", "replace"}),
    "progress.delete": frozenset({"op", "clip_id", "key_id"}),
    "progress.move": frozenset(
        {"op", "clip_id", "key_id", "frame", "frame_domain", "value",
         "interp", "curve", "replace"}),
    "progress.interp": frozenset({"op", "clip_id", "key_id", "interp"}),
    "progress.curve": frozenset(
        {"op", "clip_id", "key_id", "in", "out", "easing", "link",
         "reset"}),
    "progress.reset": frozenset(
        {"op", "clip_id", "clear_keys", "reset_static"}),
}

BATCH_MAX_OPS = 64


def _op_str(v: Any, name: str) -> str:
    return anim_store._op_str(v, name)


def _op_int(v: Any, name: str, lo: int, hi: int) -> int:
    return anim_store._op_int(v, name, lo, hi)


def _progress_value(v: Any) -> float:
    f = anim_store._finite(v)
    if not S.PROGRESS_MIN <= f <= S.PROGRESS_MAX:
        _fail(f"progress value {f} outside "
              f"[{S.PROGRESS_MIN}, {S.PROGRESS_MAX}]")
    return f


def _normalize_spatial_op(raw: Any, idx: int) -> dict:
    """Envelope + field validation for one staged binding operation."""
    if not isinstance(raw, dict):
        _fail(f"operation {idx} must be an object")
    name = raw.get("op")
    if name not in SPATIAL_OP_NAMES:
        _fail(f"operation {idx}: unknown spatial operation '{name}'")
    extra = set(raw) - _SPATIAL_OP_FIELDS[name]
    if extra:
        _fail(f"operation {idx}: unknown field(s) "
              + ", ".join(sorted(extra)))
    o: dict[str, Any] = {"op": name,
                         "clip_id": _op_str(raw.get("clip_id"), "clip_id")}
    if name == "spatial.enable":
        o["enabled"] = anim_store._op_bool(raw.get("enabled"), "enabled")
    elif name == "spatial.mode":
        v = raw.get("mode")
        if v not in S.PROGRESS_MODES:
            _fail("mode must be one of " + ", ".join(S.PROGRESS_MODES))
        o["mode"] = v
    elif name == "spatial.direction":
        v = raw.get("direction")
        if v not in S.DIRECTIONS:
            _fail("direction must be one of " + ", ".join(S.DIRECTIONS))
        o["direction"] = v
    elif name == "spatial.orientation":
        v = raw.get("orientation")
        if v not in S.ORIENTATIONS:
            _fail("orientation must be one of "
                  + ", ".join(S.ORIENTATIONS))
        o["orientation"] = v
        if raw.get("offset_deg") is not None:
            o["offset_deg"] = anim_store._finite(raw["offset_deg"])
    elif name == "spatial.static":
        v = raw.get("value")
        o["value"] = None if v is None else _progress_value(v)
    elif name == "progress.set":
        o["key_id"] = (None if raw.get("key_id") is None
                       else _op_str(raw["key_id"], "key_id"))
        if "frame" in raw:
            o["frame"] = _op_int(raw["frame"], "frame", 0, 1 << 30)
        o["frame_domain"] = (
            anim_store._op_frame_domain(raw["frame_domain"])
            if raw.get("frame_domain") is not None else None)
        if "value" in raw:
            o["value"] = _progress_value(raw["value"])
        if raw.get("interp") is not None:
            o["interp"] = anim_store._op_interp(raw["interp"])
        if raw.get("curve") is not None:
            o["curve"] = anim_store._op_curve(raw["curve"])
        o["replace"] = raw.get("replace")
        if o["replace"] is not None and not isinstance(o["replace"], bool):
            _fail("replace must be a boolean")
        if o["key_id"] is None:
            if "frame" not in o or "value" not in o:
                _fail("progress.set without key_id requires frame and "
                      "value")
        elif not any(f in o for f in ("frame", "value", "interp",
                                      "curve")):
            _fail("progress.set with key_id must change frame, value, "
                  "interp or curve")
    elif name == "progress.delete":
        o["key_id"] = _op_str(raw.get("key_id"), "key_id")
    elif name == "progress.move":
        o["key_id"] = _op_str(raw.get("key_id"), "key_id")
        o["frame"] = _op_int(raw.get("frame"), "frame", 0, 1 << 30)
        o["frame_domain"] = (
            anim_store._op_frame_domain(raw["frame_domain"])
            if raw.get("frame_domain") is not None else None)
        if "value" in raw:
            o["value"] = _progress_value(raw["value"])
        if raw.get("interp") is not None:
            o["interp"] = anim_store._op_interp(raw["interp"])
        if raw.get("curve") is not None:
            o["curve"] = anim_store._op_curve(raw["curve"])
        o["replace"] = raw.get("replace")
        if o["replace"] is not None and not isinstance(o["replace"], bool):
            _fail("replace must be a boolean")
    elif name == "progress.interp":
        o["interp"] = anim_store._op_interp(raw.get("interp"))
        if raw.get("key_id") is not None:
            o["key_id"] = _op_str(raw["key_id"], "key_id")
    elif name == "progress.curve":
        o["key_id"] = _op_str(raw.get("key_id"), "key_id")
        if raw.get("in") is not None:
            o["in"] = anim_store._op_tangent_side(raw["in"], "in")
        if raw.get("out") is not None:
            o["out"] = anim_store._op_tangent_side(raw["out"], "out")
        if raw.get("easing") is not None:
            e = _op_str(raw["easing"], "easing")
            if e not in A.EASINGS:
                _fail("easing must be one of "
                      + ", ".join(sorted(A.EASINGS)))
            o["easing"] = e
        for f in ("reset", "link"):
            if raw.get(f) is not None:
                o[f] = anim_store._op_bool(raw[f], f)
        n_actions = sum(1 for f in ("easing", "reset", "link") if f in o)
        if n_actions > 1 or (n_actions and ("in" in o or "out" in o)):
            _fail("progress.curve takes exactly one action — in/out "
                  "side edits, easing, link or reset")
        if n_actions == 0 and "in" not in o and "out" not in o:
            _fail("progress.curve requires an action — in/out, easing, "
                  "link or reset")
    elif name == "progress.reset":
        for f in ("clear_keys", "reset_static"):
            if raw.get(f) is not None:
                o[f] = anim_store._op_bool(raw[f], f)
    return o


def _chd_view(state: dict) -> dict:
    """Channel-shaped view of the binding's progress channel — the
    keys list is shared by reference so staged key mutations land in
    the binding state."""
    return {"id": state.get("id") or "progress",
            "param": S.PROGRESS_CARRIER_PARAM,
            "time_domain": state["time_domain"],
            "enabled": True,
            "static_value": state["static_progress"],
            "origin_tl_frames": state["origin_tl_frames"],
            "keys": state["keys"]}


def _stage_spatial_op(state: dict, clip: TimelineClip, tl_fps: Fraction,
                      o: dict) -> dict:
    """Apply one normalized op to the staged binding state; return the
    structured effect (mirrors anim_store._stage_op semantics)."""
    name = o["op"]
    eff: dict[str, Any] = {"op": name, "clip_id": clip.id}
    ch = _chd_view(state)

    def _validate_channel() -> None:
        try:
            A.Channel(param=ch["param"], time_domain=ch["time_domain"],
                      enabled=True, static_value=ch["static_value"],
                      id=ch["id"],
                      keys=anim_store._contract_keys(ch))
        except A.AnimError as exc:
            _fail(f"progress: {exc}")

    if name == "spatial.enable":
        before = state["enabled"]
        state["enabled"] = o["enabled"]
        eff.update(action="enable", before=before, after=o["enabled"],
                   note=("committed enabled spatial motion is "
                         "unsupported for preview/export — it will "
                         "refuse honestly (AVEP-3-I5 scope)"
                         if o["enabled"] else
                         "binding disabled — spatial evaluation is "
                         "inert"))
        return eff
    if name == "spatial.mode":
        before = state["mode"]
        state["mode"] = o["mode"]
        eff.update(action="mode", before=before, after=o["mode"],
                   note=("distance-normalized progress maps u to arc "
                         "length" if o["mode"] == "distance"
                         else "raw parameterized progress maps u "
                              "uniformly across segments"))
        return eff
    if name == "spatial.direction":
        before = state["direction"]
        state["direction"] = o["direction"]
        eff.update(action="direction", before=before,
                   after=o["direction"])
        return eff
    if name == "spatial.orientation":
        before = {"orientation": state["orientation"],
                  "offset_deg": state["orientation_offset_deg"]}
        state["orientation"] = o["orientation"]
        if "offset_deg" in o:
            state["orientation_offset_deg"] = o["offset_deg"]
        eff.update(action="orientation", before=before,
                   after={"orientation": state["orientation"],
                          "offset_deg":
                          state["orientation_offset_deg"]})
        return eff
    if name == "spatial.static":
        before = state["static_progress"]
        state["static_progress"] = o["value"]
        eff.update(action="static", before=before,
                   after=(S.PROGRESS_MIN if o["value"] is None
                          else o["value"]),
                   note=("static progress is the channel's evaluated "
                         "value while no keys are present"))
        return eff

    # progress.* — channel semantics on the [0,1] domain.
    pre_tan = anim_store._derived_tangents(ch)

    def _finish() -> dict:
        _validate_channel()
        rec = anim_store._tangent_recompute(
            pre_tan, anim_store._derived_tangents(ch), ch)
        if rec:
            eff["auto_recomputed"] = rec
        return eff

    def _resolved(frame, domain):
        return anim_store._resolve_frame(
            clip, tl_fps, ch, frame, domain)

    if name == "progress.set":
        if o["key_id"] is not None:
            key = anim_store._find_key(ch, o["key_id"])
            if key is None:
                _fail(f"keyframe '{o['key_id']}' not found on the "
                      "progress channel")
            before = dict(key)
            if "frame" in o:
                new_f = _resolved(o["frame"], o.get("frame_domain"))
                displaced = None
                if new_f != key["frame"]:
                    other = next(
                        (k for k in ch["keys"]
                         if k is not key and k["frame"] == new_f), None)
                    if other is not None:
                        if not o.get("replace"):
                            _fail(f"keyframe collision at channel "
                                  f"frame {new_f} — pass replace=true "
                                  f"to displace '{other.get('id')}'")
                        ch["keys"].remove(other)
                        displaced = other.get("id")
                key["frame"] = new_f
                eff["displaced_key_id"] = displaced
            if "value" in o:
                key["value"] = o["value"]
            if "interp" in o:
                key["interp"] = o["interp"]
            if "curve" in o:
                key["curve"] = o["curve"]
            ch["keys"].sort(key=lambda k: k["frame"])
            eff.update(action="update_key", key_id=key["id"],
                       resolved_frame=key["frame"],
                       resolved_frame_domain=ch["time_domain"],
                       before=before, after=dict(key))
            return _finish()
        stored = _resolved(o["frame"], o.get("frame_domain"))
        displaced = None
        existing = next((k for k in ch["keys"] if k["frame"] == stored),
                        None)
        if existing is not None:
            if not o.get("replace"):
                _fail(f"keyframe collision at channel frame {stored} "
                      f"— pass replace=true to displace "
                      f"'{existing.get('id')}'")
            ch["keys"].remove(existing)
            displaced = existing.get("id")
        key = {"frame": stored, "value": o["value"],
               "interp": o.get("interp", "linear")}
        if "curve" in o:
            key["curve"] = o["curve"]
        ch["keys"].append(key)
        ch["keys"].sort(key=lambda k: k["frame"])
        eff.update(action="create_key", key_id=None,
                   provisional_key=True, resolved_frame=stored,
                   resolved_frame_domain=ch["time_domain"],
                   displaced_key_id=displaced,
                   after={"frame": stored, "value": o["value"],
                          "interp": key["interp"],
                          **({"curve": key["curve"]}
                             if "curve" in key else {})})
        return _finish()

    if name == "progress.delete":
        key = anim_store._find_key(ch, o["key_id"])
        if key is None:
            _fail(f"keyframe '{o['key_id']}' not found on the progress "
                  "channel")
        ch["keys"].remove(key)
        eff.update(action="delete_key", key_id=o["key_id"],
                   destructive=True, before=dict(key),
                   after={"key_count": len(ch["keys"]),
                          "static_progress": state["static_progress"]})
        return _finish()

    if name == "progress.move":
        key = anim_store._find_key(ch, o["key_id"])
        if key is None:
            _fail(f"keyframe '{o['key_id']}' not found on the progress "
                  "channel")
        before = dict(key)
        new_f = _resolved(o["frame"], o.get("frame_domain"))
        displaced = None
        if new_f != key["frame"]:
            other = next((k for k in ch["keys"]
                          if k is not key and k["frame"] == new_f), None)
            if other is not None:
                if not o.get("replace"):
                    _fail(f"keyframe collision at channel frame "
                          f"{new_f} — pass replace=true to displace "
                          f"'{other.get('id')}'")
                ch["keys"].remove(other)
                displaced = other.get("id")
        key["frame"] = new_f
        if "value" in o:
            key["value"] = o["value"]
        if "interp" in o:
            key["interp"] = o["interp"]
        if "curve" in o:
            key["curve"] = o["curve"]
        ch["keys"].sort(key=lambda k: k["frame"])
        eff.update(action="move_key", key_id=key["id"],
                   resolved_frame=key["frame"],
                   resolved_frame_domain=ch["time_domain"],
                   displaced_key_id=displaced,
                   before=before, after=dict(key))
        return _finish()

    if name == "progress.interp":
        eff["interp"] = o["interp"]
        targets = ([k for k in ch["keys"]
                    if k["frame"] < (ch["keys"][-1]["frame"]
                                     if ch["keys"] else 0)]
                   if o.get("key_id") is None else [])
        if o.get("key_id") is not None:
            key = anim_store._find_key(ch, o["key_id"])
            if key is None:
                _fail(f"keyframe '{o['key_id']}' not found on the "
                      "progress channel")
            before = {"interp": key["interp"]}
            key["interp"] = o["interp"]
            eff.update(action="set_interp", key_id=key["id"],
                       before=before, after={"interp": o["interp"]})
            return _finish()
        for k in targets:
            k["interp"] = o["interp"]
        eff.update(action="set_interp", key_id=None,
                   affected_keys=len(targets),
                   note="interp applies to the segment LEAVING each "
                        "key; the last key's interp is inert")
        return _finish()

    if name == "progress.curve":
        key = anim_store._find_key(ch, o["key_id"])
        if key is None:
            _fail(f"keyframe '{o['key_id']}' not found on the "
                  "progress channel")
        before_curve = copy.deepcopy(key.get("curve"))
        curve = dict(key.get("curve") or {})
        keys = anim_store._contract_keys(ch)
        idx = next(i for i, k in enumerate(ch["keys"]) if k is key)
        if o.get("reset"):
            key.pop("curve", None)
            eff.update(action="reset_tangent", key_id=key.get("id"),
                       before_curve=before_curve)
            return _finish()
        if o.get("link"):
            si = (curve.get("in") or {})
            so = (curve.get("out") or {})
            base = si if si.get("mode") != "auto" else so
            s_val = base.get("s")
            if s_val is None:
                s_val = A.resolve_tangent(keys, idx, "in")[0]
            w_in = (curve.get("in") or {}).get("w", 0.5)
            w_out = (curve.get("out") or {}).get("w", 0.5)
            key["curve"] = {"in": {"mode": "unified", "s": s_val,
                                   "w": w_in},
                            "out": {"mode": "unified", "s": s_val,
                                    "w": w_out}}
            eff.update(action="link_tangent", key_id=key.get("id"),
                       before_curve=before_curve,
                       after_curve=copy.deepcopy(key["curve"]))
            return _finish()
        if o.get("easing"):
            nxt = (ch["keys"][idx + 1]
                   if idx + 1 < len(ch["keys"]) else None)
            if nxt is None:
                _fail("easing applies to the segment LEAVING a key — "
                      "the last key has no outgoing segment")
            tin, tout = A.easing_tangents(
                o["easing"], key["value"], nxt["value"],
                nxt["frame"] - key["frame"])
            curve["in"], curve["out"] = None, None
            key["curve"] = {"out": tout}
            nxt_c = dict(nxt.get("curve") or {})
            nxt_c["in"] = tin
            nxt["curve"] = nxt_c
            eff.update(action="apply_easing", easing=o["easing"],
                       key_id=key.get("id"),
                       before_curve=before_curve,
                       after_curve=copy.deepcopy(key.get("curve")),
                       next_key_id=nxt.get("id"),
                       next_after_curve=copy.deepcopy(nxt_c))
            return _finish()
        for side_name in ("in", "out"):
            sd = o.get(side_name)
            if sd is None:
                continue
            side = dict(curve.get(side_name) or {})
            if "mode" in sd:
                side["mode"] = sd["mode"]
                if sd["mode"] in ("auto", "flat", "linear"):
                    side.pop("s", None)
                    side.pop("w", None)
            if "s" in sd:
                side["s"] = sd["s"]
            if "w" in sd:
                side["w"] = sd["w"]
            curve[side_name] = side or None
        key["curve"] = {k2: v for k2, v in curve.items()
                        if v is not None} or None
        eff.update(action="set_tangent", key_id=key.get("id"),
                   before_curve=before_curve,
                   after_curve=copy.deepcopy(key.get("curve")))
        return _finish()

    if name == "progress.reset":
        removed = 0
        if o.get("clear_keys"):
            removed = len(ch["keys"])
            ch["keys"].clear()
        if o.get("reset_static"):
            state["static_progress"] = None
        eff.update(action="reset", removed_keyframes=removed,
                   static_progress=state["static_progress"])
        return _finish()

    _fail(f"unknown operation '{name}'")


def plan_binding_ops(session: Session, tl: Timeline, clip_id: str,
                     ops: list) -> dict:
    """Stage normalized-form spatial ops against one bound clip.
    Returns the proposed state + effects; nothing writes (the preview
    path discards ``state``; commit persists it)."""
    from app.domain import timeline as tld
    if not isinstance(ops, list) or not ops:
        _fail("operations must be a non-empty list")
    if len(ops) > BATCH_MAX_OPS:
        _fail(f"at most {BATCH_MAX_OPS} spatial operations per batch "
              f"(got {len(ops)})")
    clip = tld.get_clip(session, tl, clip_id)
    row = _binding_row(session, clip.id)
    if row is None:
        _fail(f"clip '{clip_id}' has no spatial binding — "
              "timeline.spatial.bind first")
    state = copy.deepcopy(binding_contract(row))
    tl_fps = Fraction(tl.fps_num, tl.fps_den)
    effects = [_stage_spatial_op(state, clip, tl_fps,
                                 _normalize_spatial_op(raw, idx))
               for idx, raw in enumerate(ops)]
    try:
        S.validate_binding_state(state)
    except S.SpatialError as exc:
        _fail(str(exc))
    return {"clip": clip, "state": state, "effects": effects}


def commit_binding_ops(session: Session, tl: Timeline, clip_id: str,
                       ops: list, *, command_id: str | None,
                       summary: str) -> list[dict]:
    """Validate, stage and persist binding ops in the caller's
    transaction, then push ONE coherent timeline revision."""
    from app.domain import timeline as tld
    if tl.status != "active":
        _fail("timeline is archived")
    plan = plan_binding_ops(session, tl, clip_id, ops)
    _write_binding(session, plan["clip"], plan["state"])
    tld._touch(session, tl, command_id=command_id, summary=summary)
    return plan["effects"]
