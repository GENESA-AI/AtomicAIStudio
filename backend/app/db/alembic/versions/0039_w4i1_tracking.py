"""AVEP-4-I1 — canonical tracking foundation: tracking_tracks +
tracking_observations.

Additive + idempotent. Two new tables only; nothing existing is
touched.

tracking_tracks: project-scoped ``atomic-track/v1`` track identity —
one row per tracked target bound to a pinned source asset
(RESTRICT), optional timeline/clip association (SET NULL), contract
metadata in spec_json, own revision counter + entity_revisions
trail, row-level enabled master switch (created disabled).

tracking_observations: per-frame observation state — absolute
source-frame index, explicit kind vocabulary, source-pixel geometry,
confidence, provenance, correction linkage; CASCADE under its track,
one row per (track, frame, kind).

Downgrade drops only these tables. Lossy by construction: tracked
observations cannot be represented in the predecessor schema.
"""

import sqlalchemy as sa
from alembic import op

revision = "0039_w4i1"
down_revision = "0038_p4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("tracking_tracks"):
        op.create_table(
            "tracking_tracks",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("timeline_id", sa.String(36),
                      sa.ForeignKey("timelines.id", ondelete="SET NULL"),
                      nullable=True),
            sa.Column("clip_id", sa.String(36),
                      sa.ForeignKey("timeline_clips.id",
                                    ondelete="SET NULL"),
                      nullable=True),
            sa.Column("source_asset_id", sa.String(36),
                      sa.ForeignKey("assets.id", ondelete="RESTRICT"),
                      nullable=False),
            sa.Column("contract", sa.String(30), nullable=False,
                      server_default="atomic-track/v1"),
            sa.Column("kind", sa.String(10), nullable=False,
                      server_default="point"),
            sa.Column("name", sa.String(120), nullable=False,
                      server_default=""),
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
        )
        op.create_index("ix_tracking_tracks_project_id",
                        "tracking_tracks", ["project_id"])
        op.create_index("ix_tracking_tracks_timeline_id",
                        "tracking_tracks", ["timeline_id"])
        op.create_index("ix_tracking_tracks_clip_id",
                        "tracking_tracks", ["clip_id"])
        op.create_index("ix_tracking_tracks_source_asset_id",
                        "tracking_tracks", ["source_asset_id"])
    if not insp.has_table("tracking_observations"):
        op.create_table(
            "tracking_observations",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=False),
            sa.Column("track_id", sa.String(36),
                      sa.ForeignKey("tracking_tracks.id",
                                    ondelete="CASCADE"),
                      nullable=False),
            sa.Column("frame", sa.Integer(), nullable=False),
            sa.Column("kind", sa.String(14), nullable=False),
            sa.Column("visible", sa.Boolean(), nullable=False,
                      server_default="1"),
            sa.Column("confidence", sa.Float(), nullable=True),
            sa.Column("geom_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("provenance_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("correction_id", sa.String(36), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.UniqueConstraint("track_id", "frame", "kind",
                                name="uq_track_obs"),
        )
        op.create_index("ix_tracking_observations_project_id",
                        "tracking_observations", ["project_id"])
        op.create_index("ix_tracking_observations_track_id",
                        "tracking_observations", ["track_id"])
        op.create_index("ix_tracking_observations_correction_id",
                        "tracking_observations", ["correction_id"])


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if insp.has_table("tracking_observations"):
        for ix in ("ix_tracking_observations_correction_id",
                   "ix_tracking_observations_track_id",
                   "ix_tracking_observations_project_id"):
            op.drop_index(ix, table_name="tracking_observations")
        op.drop_table("tracking_observations")
    if insp.has_table("tracking_tracks"):
        for ix in ("ix_tracking_tracks_source_asset_id",
                   "ix_tracking_tracks_clip_id",
                   "ix_tracking_tracks_timeline_id",
                   "ix_tracking_tracks_project_id"):
            op.drop_index(ix, table_name="tracking_tracks")
        op.drop_table("tracking_tracks")
