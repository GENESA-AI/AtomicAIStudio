"""AVEP-3-I4 — canonical camera-follow automation: camera_follows.

Additive + idempotent. One new table only; nothing existing is
touched.

camera_follows: project-scoped ``camerafollow/v1`` configurations —
one row binds one camera (UNIQUE + RESTRICT) to a deterministic
camera-follow spec: follow mode, ordered authored-clip targets with
weights/anchors, framing anchor, axis mask, temporal smoothing,
lead/lag, dead-zone, multi-target framing + adaptive zoom, path
constraint, manual override and the target fallback policy. Own
revision counter + entity_revisions trail; row-level enabled is the
master switch (created disabled — governed enable is a separate op).

Downgrade drops only this table. Lossy by construction: follow
configurations cannot be represented in the predecessor schema.
"""

import sqlalchemy as sa
from alembic import op

revision = "0037_i4"
down_revision = "0036_i3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("camera_follows"):
        op.create_table(
            "camera_follows",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("camera_id", sa.String(36),
                      sa.ForeignKey("cameras.id", ondelete="RESTRICT"),
                      nullable=False),
            sa.Column("contract", sa.String(30), nullable=False,
                      server_default="camerafollow/v1"),
            sa.Column("enabled", sa.Boolean(), nullable=False,
                      server_default="0"),
            sa.Column("spec_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("revision", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.UniqueConstraint("camera_id",
                                name="uq_camera_follow_camera"),
        )
        op.create_index("ix_camera_follows_project_id",
                        "camera_follows", ["project_id"])
        op.create_index("ix_camera_follows_camera_id",
                        "camera_follows", ["camera_id"])


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if insp.has_table("camera_follows"):
        for ix in ("ix_camera_follows_camera_id",
                   "ix_camera_follows_project_id"):
            op.drop_index(ix, table_name="camera_follows")
        op.drop_table("camera_follows")
