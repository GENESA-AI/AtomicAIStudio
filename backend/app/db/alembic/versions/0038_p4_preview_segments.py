"""AVEP-P4 — preview_segments: rendered preview-segment lifecycle rows.

Additive + idempotent. One new table only; nothing existing is touched.
project_id/timeline_id cascade on deletion — a deleted project or
timeline takes its segment rows with it (the shared CAS blob survives
while other rows reference it; segment blobs are regenerable derived
data).

Downgrade drops only this table. Lossy by construction: segment
lifecycle rows cannot be represented in the predecessor schema; the
derived blobs in CAS are left in place and become unreferenced.
"""

import sqlalchemy as sa
from alembic import op

revision = "0038_p4"
down_revision = "0037_i4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("preview_segments"):
        op.create_table(
            "preview_segments",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("timeline_id", sa.String(36),
                      sa.ForeignKey("timelines.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("timeline_revision", sa.Integer(), nullable=False,
                      server_default="0"),
            sa.Column("edl_sha256", sa.String(64), nullable=False),
            sa.Column("start_frame", sa.Integer(), nullable=False),
            sa.Column("end_frame", sa.Integer(), nullable=False),
            sa.Column("fps_num", sa.Integer(), nullable=False),
            sa.Column("fps_den", sa.Integer(), nullable=False),
            sa.Column("profile", sa.String(10), nullable=False),
            sa.Column("fingerprint", sa.String(64), nullable=False),
            sa.Column("contract_json", sa.JSON(), nullable=False,
                      server_default="{}"),
            sa.Column("status", sa.String(20), nullable=False,
                      server_default="generating"),
            sa.Column("segment_sha256", sa.String(64), nullable=False,
                      server_default=""),
            sa.Column("byte_size", sa.Integer(), nullable=False,
                      server_default="0"),
            sa.Column("media_json", sa.JSON(), nullable=False,
                      server_default="{}"),
            sa.Column("error", sa.Text(), nullable=True),
            sa.Column("job_id", sa.String(36), nullable=True),
            sa.Column("last_used_at", sa.DateTime(timezone=True),
                      nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.UniqueConstraint("project_id", "timeline_id",
                                "fingerprint", name="uq_preview_segment"),
        )
        op.create_index("ix_preview_segments_project_id",
                        "preview_segments", ["project_id"])
        op.create_index("ix_preview_segments_timeline_id",
                        "preview_segments", ["timeline_id"])
        op.create_index("ix_preview_segments_fingerprint",
                        "preview_segments", ["fingerprint"])
        op.create_index("ix_preview_segments_status",
                        "preview_segments", ["status"])
        op.create_index("ix_preview_segments_segment_sha256",
                        "preview_segments", ["segment_sha256"])


def downgrade() -> None:
    op.drop_table("preview_segments")
