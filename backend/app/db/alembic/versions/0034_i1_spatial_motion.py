"""AVEP-3-I1 — spatial motion: spatial_paths + spatial_bindings.

Additive + idempotent. Two new tables only; nothing existing is touched.

spatial_paths: versioned reusable path geometry (spatialpath/v1), project
cascade — a deleted project takes its paths with it. spatial_bindings:
per-clip motion bindings (spatialbind/v1); clip_id unique + CASCADE so a
deleted clip drops its binding; path_id RESTRICT so a bound path refuses
deletion while bindings reference it.

Downgrade drops only these tables. Lossy by construction: spatial path
geometry and bindings cannot be represented in the predecessor schema.
"""

import sqlalchemy as sa
from alembic import op

revision = "0034_i1"
down_revision = "0033_p3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("spatial_paths"):
        op.create_table(
            "spatial_paths",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("name", sa.String(120), nullable=False),
            sa.Column("contract", sa.String(30), nullable=False,
                      server_default="spatialpath/v1"),
            sa.Column("closed", sa.Boolean(), nullable=False,
                      server_default="0"),
            sa.Column("geometry_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("revision", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
        )
        op.create_index("ix_spatial_paths_project_id", "spatial_paths",
                        ["project_id"])
    if not insp.has_table("spatial_bindings"):
        op.create_table(
            "spatial_bindings",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("clip_id", sa.String(36),
                      sa.ForeignKey("timeline_clips.id",
                                    ondelete="CASCADE"),
                      nullable=False),
            sa.Column("path_id", sa.String(36),
                      sa.ForeignKey("spatial_paths.id",
                                    ondelete="RESTRICT"),
                      nullable=False),
            sa.Column("enabled", sa.Boolean(), nullable=False,
                      server_default="0"),
            sa.Column("mode", sa.String(20), nullable=False,
                      server_default="parametric"),
            sa.Column("direction", sa.String(10), nullable=False,
                      server_default="forward"),
            sa.Column("orientation", sa.String(10), nullable=False,
                      server_default="none"),
            sa.Column("orientation_offset_deg", sa.Float(), nullable=False,
                      server_default="0"),
            sa.Column("time_domain", sa.String(20), nullable=False,
                      server_default="clip_local"),
            sa.Column("origin_tl_frames", sa.Integer(), nullable=False,
                      server_default="0"),
            sa.Column("static_progress", sa.Float(), nullable=True),
            sa.Column("keys_json", sa.Text(), nullable=False,
                      server_default="[]"),
            sa.Column("revision", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.UniqueConstraint("clip_id", name="uq_spatial_binding_clip"),
        )
        op.create_index("ix_spatial_bindings_project_id",
                        "spatial_bindings", ["project_id"])
        op.create_index("ix_spatial_bindings_path_id", "spatial_bindings",
                        ["path_id"])


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if insp.has_table("spatial_bindings"):
        op.drop_table("spatial_bindings")
    if insp.has_table("spatial_paths"):
        op.drop_table("spatial_paths")
