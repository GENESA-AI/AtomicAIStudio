"""AVEP-3-I2 — durable user spatial path templates: spatial_templates.

Additive + idempotent. One new table only; nothing existing is touched.

spatial_templates: durable user-captured ``spatialtemplate/v1``
definitions (unit-box normalized path geometry + optional guided
defaults). project_id nullable + CASCADE — project-scoped rows die with
the project; NULL means the shared scope (visible to every project,
never project-owned, never packaged). Built-in recipes are a frontend
code registry, never rows.

Downgrade drops only this table. Lossy by construction: durable user
template definitions cannot be represented in the predecessor schema.
"""

import sqlalchemy as sa
from alembic import op

revision = "0035_i2"
down_revision = "0034_i1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if not insp.has_table("spatial_templates"):
        op.create_table(
            "spatial_templates",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("project_id", sa.String(36),
                      sa.ForeignKey("projects.id", ondelete="CASCADE"),
                      nullable=True),
            sa.Column("scope", sa.String(10), nullable=False,
                      server_default="project"),
            sa.Column("name", sa.String(120), nullable=False),
            sa.Column("description", sa.Text(), nullable=False,
                      server_default=""),
            sa.Column("schema_version", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("template_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("provenance_json", sa.Text(), nullable=False,
                      server_default="{}"),
            sa.Column("revision", sa.Integer(), nullable=False,
                      server_default="1"),
            sa.Column("created_at", sa.DateTime(timezone=True),
                      nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True),
                      nullable=False),
        )
        op.create_index("ix_spatial_templates_project_id",
                        "spatial_templates", ["project_id"])
        op.create_index("ix_spatial_templates_scope",
                        "spatial_templates", ["scope"])


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    if insp.has_table("spatial_templates"):
        op.drop_index("ix_spatial_templates_scope",
                      table_name="spatial_templates")
        op.drop_index("ix_spatial_templates_project_id",
                      table_name="spatial_templates")
        op.drop_table("spatial_templates")
