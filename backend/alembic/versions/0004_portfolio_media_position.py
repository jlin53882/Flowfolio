"""回填作品圖片排序：舊版上傳讓同一作品的圖片 position 重複。"""

from alembic import op

revision = "0004_portfolio_media_position"
down_revision = "0003_work_record_month_day"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 只重排有重複值的作品；順序依原 position，相同時依插入順序（rowid）。
    # 先算進暫存表再回寫，避免 UPDATE 途中讀到已改過的值。
    op.execute(
        "CREATE TEMPORARY TABLE media_order AS "
        "SELECT id, ROW_NUMBER() OVER ("
        "PARTITION BY portfolio_item_id ORDER BY position, rowid) - 1 AS new_position "
        "FROM portfolio_media WHERE portfolio_item_id IN ("
        "SELECT portfolio_item_id FROM portfolio_media "
        "GROUP BY portfolio_item_id, position HAVING COUNT(*) > 1)"
    )
    op.execute(
        "UPDATE portfolio_media SET position = ("
        "SELECT new_position FROM media_order WHERE media_order.id = portfolio_media.id) "
        "WHERE id IN (SELECT id FROM media_order)"
    )
    op.execute("DROP TABLE media_order")


def downgrade() -> None:
    # 原本重複的排序值沒有意義，降版時保留回填結果。
    pass
