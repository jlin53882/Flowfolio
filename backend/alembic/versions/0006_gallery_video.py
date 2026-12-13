"""照片庫支援影片：photos 加上類型與影片資訊欄位。"""

import sqlalchemy as sa
from alembic import op

revision = "0006_gallery_video"
down_revision = "0005_photo_gallery"
branch_labels = None
depends_on = None

VIDEO_COLUMNS = ("duration_ms", "width", "height", "video_codec", "poster_key", "kind")


def upgrade() -> None:
    op.add_column(
        "photos", sa.Column("kind", sa.String(10), nullable=False, server_default="photo")
    )
    op.add_column("photos", sa.Column("duration_ms", sa.Integer(), nullable=True))
    op.add_column("photos", sa.Column("width", sa.Integer(), nullable=True))
    op.add_column("photos", sa.Column("height", sa.Integer(), nullable=True))
    op.add_column("photos", sa.Column("video_codec", sa.String(20), nullable=True))
    op.add_column("photos", sa.Column("poster_key", sa.String(200), nullable=True))


def downgrade() -> None:
    videos = op.get_bind().scalar(sa.text("SELECT COUNT(*) FROM photos WHERE kind = 'video'"))
    if videos:
        # 舊版程式會把影片當成壞掉的照片，寧可中止讓人先處理。
        raise RuntimeError(f"照片庫裡還有 {videos} 支影片，請先刪除或備份後再降版")
    for name in VIDEO_COLUMNS:
        op.drop_column("photos", name)
