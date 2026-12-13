# API 契約

前端報價工作台已移除，以下報價端點保留給既有資料、匯出流程與未來相容性使用；目前網站導覽不再提供報價頁面入口。原本的練習計時 API 也只保留讀取相容性，新的前端改用目標進度 API，完全不啟用計時器。

所有業務 API 以 `/api/v1` 開頭。請求驗證失敗使用 FastAPI 的 422；業務錯誤使用：

```json
{
  "error": {
    "code": "quote_number_conflict",
    "message": "報價單編號已存在，請換一個編號"
  }
}
```

## 分頁\n\n`works`、`todos`、`goals`、`portfolio` 的列表可帶 `limit`（1–10000）與 `offset`，回傳 `{items, total}`；`works` 另附整個篩選範圍的 `income` 與 `work_minutes`。不帶 `limit` 時回傳完整陣列。\n\n## 主要端點

| 方法 | 路徑 | 用途 |
| --- | --- | --- |
| GET | `/health` | 非敏感健康檢查 |
| GET | `/api/v1/dashboard?month=YYYY-MM&selected_date=YYYY-MM-DD` | 收入、工作、目標、完成率與指定日清單；目標依 `due_date` 納入 |
| GET/POST | `/api/v1/works` | 工作、志工、演出、比賽等日常紀錄列表與新增；`type` 可使用預設或自訂性質，`month` 必填、`day=0` 代表整月 |
| GET/PATCH/DELETE | `/api/v1/works/{id}` | 工作單筆操作 |
| GET/POST | `/api/v1/todos` | 待辦列表與新增；可用 `on_date` 篩選 |
| PATCH/DELETE | `/api/v1/todos/{id}` | 待辦更新與刪除 |
| GET/POST | `/api/v1/practice` | 練習列表與新增 |
| PATCH/DELETE | `/api/v1/practice/{id}` | 練習更新與刪除 |
| GET/POST | `/api/v1/goals` | 目標列表與建立 |
| PATCH/DELETE | `/api/v1/goals/{id}` | 目標資料更新與刪除 |
| POST | `/api/v1/goals/{id}/progress` | 手動寫入目前進度與備註 |
| GET/POST | `/api/v1/quotes` | 報價歷史與建立 |
| GET/PATCH/DELETE | `/api/v1/quotes/{id}` | 報價檢視、更新、刪除 |
| POST | `/api/v1/quotes/{id}/duplicate` | 複製報價並產生新編號 |
| GET | `/api/v1/quotes/{id}/export.pdf`、`.csv` | 後端最新資料下載 |
| GET/POST | `/api/v1/portfolio` | 作品列表與新增 |
| PATCH/DELETE | `/api/v1/portfolio/{id}` | 作品資訊更新與含媒體刪除 |
| GET | `/api/v1/portfolio/{id}` | 單件作品內容（含全部圖片）；前端上傳完一批後讀一次 |
| POST | `/api/v1/portfolio/{id}/media` | JPG、PNG、WebP 多檔上傳（不限邊長）；任一張不合格整批還原，圖片依送達順序接在後面。同一件作品裡內容完全相同的圖片只存一份。回傳 `{added, skipped}`：這次新增的圖片與略過張數 |
| GET | `/api/v1/media/{id}` | 以 media ID 讀取圖片；`?variant=thumb`、`card`、`view` 回傳 WebP 縮圖，省略時回傳原圖 |
| GET/POST | `/api/v1/gallery/albums` | 照片庫相簿列表（含 `photo_count` 與最新最多 6 張 `covers`）與新增；名稱不可重複（409 `album_exists`） |
| PATCH/DELETE | `/api/v1/gallery/albums/{id}` | 相簿改名與刪除；刪除會一併移除相簿內所有照片與縮圖 |
| GET | `/api/v1/gallery/albums/{id}/photos` | 相簿照片，依拍攝日期新到舊；`limit`（預設 60、最多 500）與 `offset`，回傳 `{items, total}` |
| POST | `/api/v1/gallery/albums/{id}/photos` | JPG、PNG、WebP 多檔上傳（一次最多 50 張，不限邊長，沒有檔案大小上限）；任一張失敗整批還原。拍攝日期讀 EXIF，沒有則用上傳當天。同一相簿裡內容完全相同的檔案只存一份。回傳 `{added, skipped, album}` |
| POST | `/api/v1/gallery/photos/delete` | 依 `{ids}`（1–500 個）刪除照片與縮圖，回傳 `{deleted}`；不存在的 ID 會略過 |
| GET | `/api/v1/gallery/album-names` | 相簿名稱的 JSON 字串陣列，給 iOS 捷徑挑選相簿；做法見 [ios-shortcut-google-photos.md](ios-shortcut-google-photos.md) |
| POST | `/api/v1/gallery/upload` | 依相簿名稱上傳：表單欄位 `album`（既有相簿名稱）與 `files`；檔案沒標明格式時改看內容判斷。回傳 `{album, added, skipped, photo_count}` |
| GET | `/api/v1/gallery/photos/{id}/file` | 以照片 ID 讀取圖片；`?variant=thumb`、`card`、`view` 同作品圖片 |
| GET | `/api/v1/analytics/summary` | 月度統計 |
| GET | `/api/v1/maintenance/export` | JSON 資料匯出 |
| POST | `/api/v1/maintenance/backup` | SQLite Online Backup + 媒體壓縮備份 |

目標頁面的建立表單只送出名稱、類別、日期與內容摘要（`description`）；`target_value`、`current_value`、`unit` 未提供時由後端使用 1、0、`項` 作為內部預設。前端以標記已達成或恢復進行中操作維持狀態，數值欄位仍保留給既有資料與 API 相容使用。

作品集頁面只輸入與顯示日期，不提供時間欄位；後端既有 `time` 欄位仍保留，供舊資料與 API 相容使用。

圖片上傳沒有單檔大小與邊長上限（超過約 1.78 億像素會被 Pillow 的解壓縮炸彈保護拒絕）；伺服器會驗證實際圖片內容，不接受 SVG 或任意路徑。下載使用 `Content-Disposition`。

