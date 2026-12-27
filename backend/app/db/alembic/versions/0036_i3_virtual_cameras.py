"""AVEP-3-I3 — canonical virtual camera engine: cameras + camera_assignments.

Additive + idempotent. Two new tables only; nothing existing is
touched.

cameras: project-scoped ``cameraspec/v1`` definitions — six
channel-keyed scalar parameters (cx/cy framing-center offset, zoom,
rotation_deg roll, anchor_x/anchor_y pivot) plus an optional embedded
motion-path binding (spatialbind/v1 field shape) in spec_json. Own
revision counter + entity_revisions trail; row-level enabled is the
master switch.

camera_assignments: shot-level camera activation per timeline —
(timeline_id, shot_id) → camera_id, with the NULL-shot_id row acting
as the timeline-wide fallback (SQL NULL never participates in
uniqueness; the single-default invariant is enforced by the store).
Assignments ride the timeline snapshot/undo stack and CASCADE with the
timeline or the shot; camera_id is RESTRICT so an assigned camera is
never deleted out from under a shot.

Downgrade drops only these tables. Lossy by construction: camera
definitions and shot activations cannot be represented in the
predecessor schema.
"""

import sqlalchemy as sa
from alembic import op

revision = "0036_i3"
down_revision = "0035_i2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("cameras"):
        op.create_table(
            "cameras",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("name", sa.String(120), nullable=False),
            sa.Column("contract", sa.String(30), nullable=False,
                      server_default="cameraspec/v1"),
            sa.Column("enabled", sa.Boolean(), nullable=False,
                      server_default="1"),
            sa.Column("spec_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("revision", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
        )
        op.create_index("ix_cameras_project_id", "cameras",
                        ["project_id"])
    if not insp.has_table("camera_assignments"):
        op.create_table(
            "camera_assignments",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("timeline_id", sa.String(36),
                      sa.ForeignKey("timelines.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("shot_id", sa.String(36),
                      sa.ForeignKey("shots.id", ondelete="CASCADE"),
                      nullable=True),
            sa.Column("camera_id", sa.String(36),
                      sa.ForeignKey("cameras.id", ondelete="RESTRICT"),
                      nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.UniqueConstraint("timeline_id", "shot_id",
                                name="uq_camera_assignment"),
        )
        op.create_index("ix_camera_assignments_project_id",
                        "camera_assignments", ["project_id"])
        op.create_index("ix_camera_assignments_timeline_id",
                        "camera_assignments", ["timeline_id"])
        op.create_index("ix_camera_assignments_shot_id",
                        "camera_assignments", ["shot_id"])
        op.create_index("ix_camera_assignments_camera_id",
                        "camera_assignments", ["camera_id"])


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if insp.has_table("camera_assignments"):
        for ix in ("ix_camera_assignments_camera_id",
                   "ix_camera_assignments_shot_id",
                   "ix_camera_assignments_timeline_id",
                   "ix_camera_assignments_project_id"):
            op.drop_index(ix, table_name="camera_assignments")
        op.drop_table("camera_assignments")
    if insp.has_table("cameras"):
        op.drop_index("ix_cameras_project_id", table_name="cameras")
        op.drop_table("cameras")
