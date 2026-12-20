# 上傳圖片限制一覽

最後更新：HEIC 支援與「移除像素上限」（見 [ADR 006](decisions/006-heic-and-memory-budget.md)）。位置欄的行號會隨程式移動，請以符號名稱搜尋。

## 前端

| 項目 | 值 | 位置 | 可調整 | 建議 |
|---|---|---|---|---|
| 接受的圖片類型 | `image/jpeg、png、webp、heic、heif、heic-sequence、heif-sequence`；空類型或 `application/octet-stream` 時看最後副檔名（`.jpg .jpeg .png .webp .heic .heif .hif .heics .heifs`），完全沒有副檔名則交伺服器 | `frontend/src/uploads.js`（`PHOTO_TYPES`、`PHOTO_EXTENSIONS`、`isPhotoFile`） | 是 | 只是省得白傳；伺服器一律以內容為準 |
| 檔案選擇器 `accept` | 同上（MIME＋副檔名） | `PHOTO_ACCEPT`，用於 `main.js`（新增／補圖）、`gallery.js` | 是 | Android 不認 `image/heic` 時靠副檔名 |
| 單批張數 | 無上限；一張一個請求 | `uploads.js` `send` | — | 後端相簿單請求另有 50 張（見下） |
| 同時上傳張數 | 照片庫 3、作品集 1（保留順序） | `gallery.js` `UPLOAD_PARALLEL`、`main.js` `parallel: 1` | 是 | 手機網路差可降為 2 |
| 斷線重試 | 2 次（800 ms、1600 ms 退避）；伺服器回應的錯誤不重試 | `uploads.js` `RETRIES` | 是 | — |
| 圖片大小 | 前端不檢查（交後端） | — | — | — |
| 影片 | 僅照片庫；需伺服器開放（預設只限 Tailscale／本機）；單支上限由伺服器回報（預設 2 GB）；`video/mp4`、`video/quicktime`（或無類型的 `.mp4 .mov`） | `video-upload.js` | 後端設定 | — |
| 預覽 | 瀏覽器解不開的格式（HEIC）顯示格式標籤，仍可上傳 | `picker.js` | — | — |

## 後端

| 項目 | 值 | 位置 | 可調整 | 建議 |
|---|---|---|---|---|
| 格式白名單（依內容） | JPEG（含 MPO）、PNG、WebP、HEIC／HEIF（`heic heix heim heis hevc hevx hevm hevs mif1 msf1`）；AVIF、MP4／MOV 品牌拒絕 | `uploads.py` `ALLOWED_TYPES`、`FORMAT_TO_TYPE`；`heif.py` 品牌表 | 改程式 | 新格式要同步加縮圖、備份、測試 |
| 宣告類型初篩 | 不在白名單且非空／octet-stream 回 422 `invalid_media_type` | `store_images` | — | — |
| 單檔大小 | 512 MB（413 `file_too_large`），以 `file.size` 判斷 | `uploads.py` `MAX_FILE_BYTES` | 改程式 | 正常照片遠小於此 |
| HEIC 單檔大小 | 64 MB（413），以實際位元組數判斷 | `heif.py` `HEIF_MAX_BYTES` | 改程式 | `open_heif` 會整份讀進記憶體，不建議放寬 |
| 像素／邊長 | **無固定上限**；Pillow 的炸彈保護已關（`Image.MAX_IMAGE_PIXELS = None`） | `images.py` | — | 見下一列 |
| 記憶體預算 | 估計用量 > 可用實體記憶體（含 cgroup）的 50% 時：WebP／HEIC 上傳回 422 `media_memory`、縮圖降級；取不到可用量時預算 1 GB；每像素估計 WebP 16（另加壓縮檔大小 × 2）、HEIC 8、PNG 8（縮圖另加副本）、漸進式 JPEG 6 | `memory.py` | 常數可改 | 伺服器記憶體小時預算會自動變小 |
| 一次只解一張 | 大圖（>6400 萬像素 JPEG／PNG）、所有 WebP、所有 HEIC 共用一把鎖；上傳驗證單執行緒 | `images.py` `decode_slot`、`LARGE_PIXELS`；`uploads.py` `_inspector` | 改程式 | 必須維持單一 uvicorn worker |
| HEIC 容器圖片數 | 最多 32 張（只用主圖） | `heif.py` `HEIF_MAX_IMAGES` | 改程式 | — |
| 縮圖降級 | 解不開或預算不足：JPEG／PNG／WebP 回原圖（`no-store`）；HEIC 回 503 `preview_unavailable` | `api/image_response.py` | — | — |
| 縮圖尺寸 | view 1600、card 800、thumb 160（長邊，WebP q80），存 `data/thumbnails`，不進備份，缺少時自動補產 | `images.py` `VARIANT_SIZES` | 改程式 | — |
| 相簿單請求張數 | 50 張（422 `too_many_files`）；作品集沒有張數上限（Starlette 預設最多 1000 個檔案欄位） | `gallery.py` `MAX_FILES_PER_UPLOAD` | 改程式 | — |
| 批次全有全無 | 同一個請求有一張驗證失敗，整批丟棄、不留檔案 | `store_images` | — | 前端一張一個請求，所以實際是逐張成敗 |
| 磁碟剩餘空間 | 永遠留 2 GB；接收中每 16 MB 檢查一次（含暫存與正式存檔兩份，所有上傳合計），不足回 507 `storage_full` | `storage.py` `MIN_FREE_BYTES`、`RequestGuard`、`ensure_free_space` | 改程式 | — |
| JSON 請求 | 2 MB（413 `request_too_large`） | `storage.py` `MAX_JSON_BYTES` | 改程式 | — |
| multipart 欄位 | Starlette 預設：非檔案欄位單個 1 MB、檔案與欄位各最多 1000 | 框架預設 | — | — |
| 重複圖片 | 同大小且內容逐位元組相同視為同一張，略過（不算失敗） | `files.py` `split_identical` | — | — |
| 驗證失敗訊息 | 「檔案不完整」「無法辨識格式」「內容無法驗證」「記憶體不足」「超過大小」；例外類型與檔頭前 16 位元組寫進伺服器 log（`圖片驗證失敗：`） | `uploads.py` `inspect_image` | — | — |
| 儲存位置 | `data/media/<作品ID 或 gallery/相簿ID>/<圖片ID>.<副檔名>`；副檔名依實際格式（`.jpg .png .webp .heic .heif .heics .heifs`） | `uploads.py` | — | — |
| 備份 | 原檔全進 ZIP（圖片 `ZIP_STORED` 不再壓縮）、縮圖不進；影片原檔另外處理 | `backup.py` | — | — |
| 影片（對照） | 單支 2 GB、總配額 100 GB、保留 20 GB 空間、分段 8 MB（最大 16 MB） | `core/config.py`、`video_uploads.py` | 環境變數 `FLOWFOLIO_VIDEO_*` | — |
| 伺服器 | `uvicorn --workers 1` | `scripts/windows/start-*.ps1` | — | 解碼名額與記憶體預算都假設單一行程 |
| 反向代理 | 專案內沒有設定；若前面加 nginx／Tailscale Funnel／Cloudflare，需自行確認請求大小與逾時 | — | — | 單張 512 MB 要把 `client_max_body_size` 一併調大 |
