"""新增照片庫：相簿與照片資料表。"""

import sqlalchemy as sa
from alembic import op

revision = "0005_photo_gallery"
down_revision = "0004_portfolio_media_position"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "photo_albums",
        sa.Column("id", sa.String(36), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_photo_albums"),
        sa.UniqueConstraint("name", name="uq_photo_albums_name"),
    )
    op.create_table(
        "photos",
        sa.Column("id", sa.String(36), nullable=False),
        sa.Column("album_id", sa.String(36), nullable=False),
        sa.Column("storage_key", sa.String(200), nullable=False),
        sa.Column("original_name", sa.String(255), nullable=False),
        sa.Column("mime_type", sa.String(100), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("taken_date", sa.Date(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["album_id"],
            ["photo_albums.id"],
            name="fk_photos_album_id_photo_albums",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_photos"),
        sa.UniqueConstraint("storage_key", name="uq_photos_storage_key"),
    )
    op.create_index("ix_photos_album_id", "photos", ["album_id"], unique=False)
    op.create_index("ix_photos_taken_date", "photos", ["taken_date"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_photos_taken_date", table_name="photos")
    op.drop_index("ix_photos_album_id", table_name="photos")
    op.drop_table("photos")
    op.drop_table("photo_albums")
