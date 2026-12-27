"""AVEP-P1-P3 — media_proxies: derived source-proxy lifecycle rows.

Additive + idempotent. One new table only; nothing existing is touched.
project_id/source_asset_id cascade on deletion — a deleted project or
asset takes its proxy rows with it (the shared CAS blob survives while
other rows reference it; proxy blobs are regenerable derived data).

Downgrade drops only this table. Lossy by construction: proxy lifecycle
rows cannot be represented in the predecessor schema; the derived blobs
in CAS are left in place and become unreferenced.
"""

import sqlalchemy as sa
from alembic import op

revision = "0033_p3"
down_revision = "0032_i4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("media_proxies"):
        op.create_table(
            "media_proxies",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("source_asset_id", sa.String(36),
                      sa.ForeignKey("assets.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("source_version_id", sa.String(36), nullable=True),
            sa.Column("source_sha256", sa.String(64), nullable=False),
            sa.Column("profile", sa.String(10), nullable=False),
            sa.Column("fingerprint", sa.String(64), nullable=False),
            sa.Column("contract_json", sa.JSON(), nullable=False,
                      server_default="{}"),
            sa.Column("status", sa.String(20), nullable=False,
                      server_default="generating"),
            sa.Column("proxy_sha256", sa.String(64), nullable=False,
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
            sa.UniqueConstraint("project_id", "source_sha256",
                                "fingerprint", name="uq_media_proxy"),
        )
        op.create_index("ix_media_proxies_project_id", "media_proxies",
                        ["project_id"])
        op.create_index("ix_media_proxies_source_asset_id",
                        "media_proxies", ["source_asset_id"])
        op.create_index("ix_media_proxies_source_sha256", "media_proxies",
                        ["source_sha256"])
        op.create_index("ix_media_proxies_fingerprint", "media_proxies",
                        ["fingerprint"])
        op.create_index("ix_media_proxies_status", "media_proxies",
                        ["status"])
        op.create_index("ix_media_proxies_proxy_sha256", "media_proxies",
                        ["proxy_sha256"])


def downgrade() -> None:
    op.drop_table("media_proxies")
