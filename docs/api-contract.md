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

## 分頁

`works`、`todos`、`goals`、`portfolio` 的列表可帶 `limit`（1–1000000）與 `offset`，回傳 `{items, total}`；`works` 另附整個篩選範圍的 `income` 與 `work_minutes`。不帶 `limit` 時回傳完整陣列。

## 主要端點

| 方法 | 路徑 | 用途 |
| --- | --- | --- |
| GET | `/health` | 健康檢查，`service` 固定為 `flowfolio`；資料庫讀不到時回 503 |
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
| GET | `/api/v1/portfolio/{id}` | 單件作品內容（含全部圖片） |
| POST | `/api/v1/portfolio/{id}/media` | JPG、PNG、WebP 多檔上傳（不限邊長）；任一張不合格整批還原，圖片依送達順序接在後面。同一件作品裡內容完全相同的圖片只存一份。回傳 `{id, added, skipped}`：只有這次新增的圖片與略過張數，不含整件作品 |
| GET | `/api/v1/media/{id}` | 以 media ID 讀取圖片；`?variant=thumb`、`card`、`view` 回傳 WebP 縮圖，省略時回傳原圖 |
| GET/POST | `/api/v1/gallery/albums` | 照片庫相簿列表（含 `photo_count` 與最新最多 6 張 `covers`）與新增；名稱不可重複（409 `album_exists`） |
| PATCH/DELETE | `/api/v1/gallery/albums/{id}` | 相簿改名與刪除；刪除會一併移除相簿內所有照片與縮圖。刪除必須帶 `?expected_version=`（照片列表回傳的 `version`），沒帶或和現況不同時回 409 `album_changed` 且不刪除 |
| GET | `/api/v1/gallery/albums/{id}/photos` | 相簿照片，依拍攝日期新到舊；`limit`（預設 60、最多 500）與 `offset`，回傳 `{items, total, version}`；照片有增減時 `version` 就會不同 |
| POST | `/api/v1/gallery/albums/{id}/photos` | JPG、PNG、WebP 多檔上傳（一次最多 50 張，不限邊長、單張檔案上限 512 MB）；任一張失敗整批還原。拍攝日期讀 EXIF，沒有則用上傳當天。同一相簿裡內容完全相同的檔案只存一份。回傳 `{added, skipped, album}` |
| POST | `/api/v1/gallery/photos/delete` | 依 `{ids}`（1–500 個）刪除照片與縮圖，回傳 `{deleted}`；不存在的 ID 會略過 |
| GET | `/api/v1/gallery/album-names` | 相簿名稱的 JSON 字串陣列，給 iOS 捷徑挑選相簿；做法見 [ios-shortcut-google-photos.md](ios-shortcut-google-photos.md) |
| POST | `/api/v1/gallery/upload` | 依相簿名稱上傳：表單欄位 `album`（既有相簿名稱）與 `files`；檔案沒標明格式時改看內容判斷。回傳 `{album, added, skipped, photo_count}` |
| GET | `/api/v1/gallery/photos/{id}/file` | 以照片 ID 讀取原檔（下載）；`?variant=thumb`、`card`、`view` 同作品圖片，影片則由封面產生；`?variant=play` 直接播放，支援 Range |
| GET | `/api/v1/gallery/video-upload` | 回傳 `{available, allowed, max_bytes}`：伺服器有沒有 ffmpeg、這個連線能不能傳影片、單支上限 |
| POST | `/api/v1/gallery/albums/{id}/video-uploads` | `{filename, size}` 建立影片上傳（MP4、MOV），回傳 `{upload_id, chunk_size, received}`。413 超過上限、429 同時太多、507 空間不足、503 沒有 ffmpeg |
| PUT | `/api/v1/gallery/video-uploads/{uid}?offset=N` | 本文是原始位元組，從 `offset` 接上，回傳 `{received}`；一段最多 16 MB。位置不符回 409 `upload_offset` |
| GET / DELETE | `/api/v1/gallery/video-uploads/{uid}` | 查詢已收到的位元組數／取消並刪除暫存。檢查影片期間仍可取消；開始存入相簿後或已存入時不能取消，回 409 `upload_finishing` |
| POST | `/api/v1/gallery/video-uploads/{uid}/complete` | 驗證、取封面、查重並收錄，回傳 `{added, skipped, album}`；重複呼叫回傳同樣結果 |

影片的照片物件多 `kind: "video"`、`duration_ms`、`width`、`height`、`video_codec`、`play_url`（照片的 `kind` 是 `"photo"`）。影片上傳相關端點只接受 Tailscale Serve 請求（帶 `Tailscale-User-Login`）與本機直接連線，其他回 403 `video_network`；`FLOWFOLIO_VIDEO_UPLOAD_NETWORK=any` 可解除。
| GET | `/api/v1/analytics/summary` | 月度統計 |
| GET | `/api/v1/maintenance/export` | JSON 資料匯出：工作、待辦、練習、目標（含完整進度紀錄）、報價、作品與照片庫的相簿和照片資料；不含圖片檔 |
| POST | `/api/v1/maintenance/backup` | 建立完整備份，每天最多 5 次（429 `backup_limit`），進行中再按回 409。回傳 `archive_name`、`missing_count`（原檔遺失的照片數）、`excluded_videos`（不放進 ZIP 的影片路徑與大小）與 `copy_failed`（另存是否失敗） |

目標頁面的建立表單只送出名稱、類別、日期與內容摘要（`description`）；`target_value`、`current_value`、`unit` 未提供時由後端使用 1、0、`項` 作為內部預設。前端以標記已達成或恢復進行中操作維持狀態，數值欄位仍保留給既有資料與 API 相容使用。

作品集頁面只輸入與顯示日期，不提供時間欄位；後端既有 `time` 欄位仍保留，供舊資料與 API 相容使用。

圖片單檔上限 512 MB（HEIC／HEIF 為 64 MB）、不限邊長也不設像素上限（改由記憶體預算保護，不足時回 422 `media_memory`），支援 JPG、PNG、WebP、HEIC／HEIF；HEIC 原檔照存、預覽與縮圖一律是 WebP（`variant=view|card|thumb`），預覽產生失敗時回 503 `preview_unavailable`；原檔不重新編碼；伺服器會驗證實際圖片內容並依內容決定格式，不接受 SVG、沒傳完的圖片或任意路徑。下載使用 `Content-Disposition`，檔名以 UTF-8 編碼，可使用中文。

## 輸入限制

- 單筆收入最多 1,000,000,000；時間格式為 `HH:MM`；目標值與報價數量最小 0.001。
- PATCH 只需要送出有改的欄位；不可空白的欄位送 `null` 視為不修改。
- `quote_id` 必須是存在的報價，否則回 422 `quote_not_found`。
- 一般請求內容上限 2 MB（413 `request_too_large`）；磁碟剩不到 2 GB 時，上傳與備份回 507 `storage_full`。

