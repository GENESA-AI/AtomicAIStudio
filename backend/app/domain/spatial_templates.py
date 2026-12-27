"""AVEP-3-I2 — durable user spatial path templates (spatialtemplate/v1).

A template row is a versioned creative asset: unit-box normalized path
geometry plus optional guided defaults, captured by the user and reused
to instantiate NEW ``spatialpath/v1`` paths with independent identity.
Templates never mutate existing paths, bindings or animation — the
instantiated path is the authoritative entity; the template is only a
recipe.

Scopes mirror anim_presets: project rows cascade/duplicate/backup with
their project; ``project_id`` NULL rows are the shared scope — visible
to every project on this install, never project-owned, never packaged.
Built-in recipes live in the frontend code registry, not rows.

Template document ``spatialtemplate/v1``:

    {"version": 1, "name": str, "closed": bool,
     "nodes":    [{"x": f64, "y": f64}, ...],          # normalized
     "segments": [{"kind": "linear"|"cubic",
                   "c1": [x,y], "c2": [x,y]?}, ...],
     "defaults": {"mode"?, "direction"?, "orientation"?,
                  "orientation_offset_deg"?, "easing"?,
                  "snap"?, "duration_frames"?}}

Normalized coordinates live in the unit box — node/control points in
[0, 1] with a small rendering slack — so a template can be re-placed at
any composition scale without carrying absolute pixels. Topology rules
mirror spatialpath/v1: 2..256 nodes, 1..256 segments, segment count =
nodes (closed) or nodes-1 (open), cubic segments carry both controls.
"""

import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import SpatialTemplate, new_id, utcnow
from app.domain import spatial as S
from app.domain.anim_store import AnimStoreError


CONTRACT_TEMPLATE = "spatialtemplate/v1"
TEMPLATE_VERSION = 1
USER_SCOPES = ("project", "shared")
MAX_TEMPLATES_PER_PROJECT = 128
MAX_NAME = 200
MAX_DESCRIPTION = 1000
MAX_TEMPLATE_BYTES = 64 * 1024
COORD_MIN, COORD_MAX = -0.25, 1.25       # unit box + rendering slack
_DEFAULT_KEYS = {"mode", "direction", "orientation",
                 "orientation_offset_deg", "easing", "snap",
                 "duration_frames"}
_MODES = {"parametric", "distance"}
_DIRECTIONS = {"forward", "reverse"}
_ORIENTATIONS = {"none", "tangent"}
_EASINGS = {"hold", "linear", "ease_in_out", "bezier"}


def _fail(msg: str) -> None:
    raise AnimStoreError(msg)


def _op_int(v: Any, name: str, lo: int, hi: int) -> int:
    if isinstance(v, bool) or not isinstance(v, int) or not (lo <= v <= hi):
        _fail(f"{name} must be an integer in [{lo}, {hi}]")
    return v


def _op_num(v: Any, name: str, lo: float, hi: float) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) \
            or not (lo <= v <= hi):
        _fail(f"{name} must be a number in [{lo}, {hi}]")
    return float(v)


def _op_str(v: Any, name: str, n: int = 200) -> str:
    if not isinstance(v, str) or not v.strip() or len(v) > n:
        _fail(f"{name} must be a non-empty string ≤ {n} chars")
    return v.strip()


def validate_template(raw: Any) -> dict:
    """Deep-validate a ``spatialtemplate/v1`` document; returns the
    canonical (sorted-key) template."""
    if not isinstance(raw, dict):
        _fail("template must be an object")
    if raw.get("version") != TEMPLATE_VERSION:
        _fail(f"template version must be {TEMPLATE_VERSION}")
    unknown = set(raw) - {"version", "name", "closed", "nodes",
                          "segments", "defaults", "created_from"}
    if unknown:
        _fail(f"template: unknown field(s) "
              f"{', '.join(sorted(unknown))}")
    name = raw.get("name")
    if name is not None:
        _op_str(name, "template.name", MAX_NAME)
    closed = raw.get("closed")
    if not isinstance(closed, bool):
        _fail("template.closed must be a boolean")
    nodes = raw.get("nodes")
    if not isinstance(nodes, list) \
            or not (2 <= len(nodes) <= S.MAX_NODES):
        _fail(f"template.nodes must be 2..{S.MAX_NODES} entries")
    out_nodes = []
    for i, n in enumerate(nodes):
        if not isinstance(n, dict) or set(n) != {"x", "y"}:
            _fail(f"nodes[{i}]: must be exactly {{x, y}}")
        out_nodes.append({
            "x": _op_num(n["x"], f"nodes[{i}].x", COORD_MIN, COORD_MAX),
            "y": _op_num(n["y"], f"nodes[{i}].y", COORD_MIN, COORD_MAX)})
    segs = raw.get("segments")
    want = len(out_nodes) if closed else len(out_nodes) - 1
    if not isinstance(segs, list) or len(segs) != want \
            or len(segs) > S.MAX_SEGMENTS:
        _fail(f"template.segments must be {want} entries for a "
              f"{'closed' if closed else 'open'} path")
    out_segs = []
    for i, s in enumerate(segs):
        if not isinstance(s, dict):
            _fail(f"segments[{i}]: must be an object")
        kind = s.get("kind")
        if kind not in ("linear", "cubic"):
            _fail(f"segments[{i}].kind must be linear|cubic")
        extra = set(s) - {"kind", "c1", "c2"}
        if extra:
            _fail(f"segments[{i}]: unknown field(s) "
                  f"{', '.join(sorted(extra))}")
        o: dict[str, Any] = {"kind": kind}
        if kind == "cubic":
            for c in ("c1", "c2"):
                p = s.get(c)
                if not (isinstance(p, (list, tuple)) and len(p) == 2):
                    _fail(f"segments[{i}].{c} must be [x, y]")
                o[c] = [_op_num(p[0], f"segments[{i}].{c}[0]",
                                COORD_MIN, COORD_MAX),
                        _op_num(p[1], f"segments[{i}].{c}[1]",
                                COORD_MIN, COORD_MAX)]
        elif s.get("c1") is not None or s.get("c2") is not None:
            _fail(f"segments[{i}]: linear segments carry no controls")
        out_segs.append(o)
    defaults = raw.get("defaults")
    if defaults is not None:
        if not isinstance(defaults, dict):
            _fail("template.defaults must be an object")
        extra = set(defaults) - _DEFAULT_KEYS
        if extra:
            _fail(f"defaults: unknown field(s) "
                  f"{', '.join(sorted(extra))}")
        if "mode" in defaults and defaults["mode"] not in _MODES:
            _fail(f"defaults.mode must be one of {sorted(_MODES)}")
        if ("direction" in defaults
                and defaults["direction"] not in _DIRECTIONS):
            _fail("defaults.direction must be forward|reverse")
        if ("orientation" in defaults
                and defaults["orientation"] not in _ORIENTATIONS):
            _fail("defaults.orientation must be none|tangent")
        if "orientation_offset_deg" in defaults:
            _op_num(defaults["orientation_offset_deg"],
                    "defaults.orientation_offset_deg", -360.0, 360.0)
        if "easing" in defaults \
                and defaults["easing"] not in _EASINGS:
            _fail(f"defaults.easing must be one of {sorted(_EASINGS)}")
        if "snap" in defaults:
            _op_num(defaults["snap"], "defaults.snap", 0.0, 1e4)
        if "duration_frames" in defaults:
            _op_int(defaults["duration_frames"],
                    "defaults.duration_frames", 1, 1 << 30)
    cf = raw.get("created_from")
    if cf is not None:
        _op_str(cf, "template.created_from", S.MAX_ID)
    return {"version": TEMPLATE_VERSION,
            **({"name": name.strip()} if name is not None else {}),
            "closed": closed, "nodes": out_nodes, "segments": out_segs,
            **({"defaults": defaults} if defaults is not None else {}),
            **({"created_from": cf.strip()} if cf is not None else {})}


def _row_state(row: SpatialTemplate) -> dict:
    return {"id": row.id, "scope": row.scope, "name": row.name,
            "description": row.description,
            "schema_version": row.schema_version,
            "contract": CONTRACT_TEMPLATE,
            "template": json.loads(row.template_json or "{}"),
            "provenance": json.loads(row.provenance_json or "{}"),
            "revision": row.revision,
            "created_at": row.created_at.isoformat()
            if row.created_at else None,
            "updated_at": row.updated_at.isoformat()
            if row.updated_at else None}


def _user_row(session: Session, project_id: str,
              template_id: str | None) -> SpatialTemplate | None:
    return session.execute(
        select(SpatialTemplate).where(
            SpatialTemplate.id == template_id,
            (SpatialTemplate.project_id == project_id)
            | (SpatialTemplate.scope == "shared"))).scalar()


def _require_user_row(session: Session, project_id: str,
                      template_id: Any) -> SpatialTemplate:
    tid = _op_str(template_id, "template_id", 36)
    row = _user_row(session, project_id, tid)
    if row is None:
        raise KeyError(tid)
    return row


def list_templates(session: Session, project_id: str) -> list[dict]:
    rows = session.execute(
        select(SpatialTemplate).where(
            (SpatialTemplate.project_id == project_id)
            | (SpatialTemplate.scope == "shared"))
        .order_by(SpatialTemplate.name)).scalars().all()
    return [_row_state(r) for r in rows]


def _check_revision(row: SpatialTemplate, payload: dict) -> None:
    rev = payload.get("expected_template_revision",
                      payload.get("revision"))
    if rev is None:
        _fail("expected_template_revision is required — pin the "
              "definition you reviewed")
    want = _op_int(rev, "expected_template_revision", 0, 1 << 30)
    if want != row.revision:
        _fail(f"template '{row.id}' is at revision {row.revision}, "
              f"not {want} — refresh and re-preview")


def create_template(session: Session, project, payload: dict) -> dict:
    """spatial.template.create — a new durable user definition from an
    explicit validated spatialtemplate/v1 document."""
    name = _op_str(payload.get("name"), "name", MAX_NAME)
    description = payload.get("description")
    if description is not None:
        if not isinstance(description, str) \
                or len(description) > MAX_DESCRIPTION:
            _fail(f"description must be a string ≤ {MAX_DESCRIPTION} "
                  "chars")
    else:
        description = ""
    scope = payload.get("scope", "project")
    if scope not in USER_SCOPES:
        _fail(f"scope must be one of {', '.join(USER_SCOPES)}")
    template = validate_template(payload.get("template"))
    provenance = {"source": "capture"}
    src = payload.get("provenance")
    if src is not None:
        if not isinstance(src, dict):
            _fail("provenance must be an object")
        if set(src) - {"source", "source_path_id", "note"}:
            _fail("provenance: unknown field(s)")
        if src.get("source_path_id") is not None:
            _op_str(src["source_path_id"],
                    "provenance.source_path_id", 36)
        provenance = {k: v for k, v in src.items() if v is not None}
        provenance.setdefault("source", "capture")
    text = json.dumps(template, sort_keys=True)
    if len(text.encode("utf-8")) > MAX_TEMPLATE_BYTES:
        _fail(f"template exceeds {MAX_TEMPLATE_BYTES} bytes")
    if scope == "project":
        n = session.execute(
            select(SpatialTemplate).where(
                SpatialTemplate.project_id == project.id
            )).scalars().all()
        if len(n) >= MAX_TEMPLATES_PER_PROJECT:
            _fail(f"at most {MAX_TEMPLATES_PER_PROJECT} project "
                  "templates")
    row = SpatialTemplate(
        id=new_id(), project_id=(project.id if scope == "project"
                                 else None),
        scope=scope, name=name, description=description,
        schema_version=TEMPLATE_VERSION, template_json=text,
        provenance_json=json.dumps(provenance, sort_keys=True),
        revision=1)
    session.add(row)
    session.flush()
    return _row_state(row)


def update_template(session: Session, project, payload: dict) -> dict:
    """spatial.template.update — metadata edits only (name,
    description). The compiled template is immutable per revision —
    a different recipe is a different template (duplicate + create)."""
    row = _require_user_row(session, project.id,
                            payload.get("template_id"))
    _check_revision(row, payload)
    changed = False
    if payload.get("name") is not None:
        row.name = _op_str(payload["name"], "name", MAX_NAME)
        changed = True
    if payload.get("description") is not None:
        d = payload["description"]
        if not isinstance(d, str) or len(d) > MAX_DESCRIPTION:
            _fail(f"description must be a string ≤ {MAX_DESCRIPTION} "
                  "chars")
        row.description = d
        changed = True
    if payload.get("template") is not None:
        row.template_json = json.dumps(
            validate_template(payload["template"]), sort_keys=True)
        changed = True
    if not changed:
        _fail("nothing to update — supply name, description or "
              "template")
    row.revision += 1
    row.updated_at = utcnow()
    session.flush()
    return _row_state(row)


def duplicate_template(session: Session, project, payload: dict) -> dict:
    """spatial.template.duplicate — a fresh independent definition;
    ``scope`` selects the destination ownership."""
    row = _require_user_row(session, project.id,
                            payload.get("template_id"))
    scope = payload.get("scope", "project")
    if scope not in USER_SCOPES:
        _fail(f"scope must be one of {', '.join(USER_SCOPES)}")
    name = payload.get("name")
    if name is not None and (not isinstance(name, str)
                             or not name.strip()):
        _fail("name may not be empty")
    name = (name.strip() if name else f"{row.name} copy")[:MAX_NAME]
    out = SpatialTemplate(
        id=new_id(), project_id=(project.id if scope == "project"
                                 else None),
        scope=scope, name=name, description=row.description,
        schema_version=row.schema_version,
        template_json=row.template_json,
        provenance_json=json.dumps(
            {"source": "duplicate", "duplicated_from": row.id},
            sort_keys=True),
        revision=1)
    session.add(out)
    session.flush()
    return _row_state(out)


def delete_template(session: Session, project, payload: dict) -> dict:
    """spatial.template.delete — governed hard delete of a user
    definition. Instantiated paths are independent — deleting the
    definition never alters committed geometry."""
    row = _require_user_row(session, project.id,
                            payload.get("template_id"))
    _check_revision(row, payload)
    out = {"id": row.id, "name": row.name, "deleted": True}
    session.delete(row)
    session.flush()
    return out


def copy_project_templates(session: Session, src_project_id: str,
                           dst_project_id: str) -> int:
    """project.duplicate — clone project-scoped templates to fresh
    independent identities (shared templates are global, untouched)."""
    n = 0
    for row in session.execute(
            select(SpatialTemplate).where(
                SpatialTemplate.project_id == src_project_id)).scalars():
        prov = dict(json.loads(row.provenance_json or "{}"))
        prov["duplicated_from"] = row.id
        session.add(SpatialTemplate(
            id=new_id(), project_id=dst_project_id, scope="project",
            name=row.name, description=row.description,
            schema_version=row.schema_version,
            template_json=row.template_json,
            provenance_json=json.dumps(prov, sort_keys=True),
            revision=row.revision))
        n += 1
    return n
