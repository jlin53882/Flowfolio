# 006 HEIC 支援與記憶體預算（取代固定像素上限）

## 背景

- iPhone 照片是 HEIC／HEIF，原本被前後端擋掉。
- 固定的像素上限（Pillow 解壓縮炸彈保護，約 1.78 億像素）會把少數超大圖拒絕在門外。

## 決定

- **HEIC／HEIF 原檔照存（方案 B）。** 副檔名與 MIME 依檔案內容（ftyp 品牌）決定：`.heic`／`.heif`／`.heics`／`.heifs`，
  不看用戶端宣告或原檔名（`IMG_4984.HEIC.heif` 保留在 `original_name`）。
  縮圖（1600／800／160）與預覽都是 WebP，由 pillow-heif 解出主圖產生；下載給原檔。
  AVIF、MP4／MOV 等品牌一律拒絕；只取主圖，內嵌縮圖、深度圖、輔助圖不載入；HDR 轉 8-bit（不做 tone mapping）。
- **驗證必須完整解碼主圖**：pillow-heif 的 `verify()` 是空的、`draft()` 會改用內嵌縮圖，所以不使用。
- **解碼入口獨立**（`infrastructure/heif.py`）：不全域註冊給 Pillow，其他地方的 `Image.open(formats=...)` 白名單不變。
- **不設像素上限，改用記憶體預算**（`infrastructure/memory.py`）：
  估計用量（宣告像素 × 每像素位元組：WebP 16、HEIC 8、PNG 8，JPEG 依是否漸進式）若超過「可用實體記憶體（含 cgroup）的一半」才拒絕；
  抓不到可用量時預算為 1 GB。上傳驗證超出回 422 `media_memory`；縮圖改為不解碼並降級（JPEG／PNG／WebP 回原圖，HEIC 回 503 `preview_unavailable`）。
  JPEG 驗證用 1/8 解析度解碼、PNG 驗證只核對檢查碼，所以不受像素數影響。
- **保留**：解碼名額（大圖、WebP、所有 HEIC 一次只解一張）、單檔 512 MB（HEIC 64 MB，因 `open_heif` 會整份讀進記憶體）、
  libheif 原生安全限制（`DISABLE_SECURITY_LIMITS` 維持 False，測試檢查）、批次全有全無。
- **驗證失敗留紀錄**：例外類型與檔頭前 16 位元組寫進伺服器 log；訊息分「檔案不完整」「無法辨識格式」「內容無法驗證」。

## 已知殘留風險（後續）

- `MemoryError` 擋不住作業系統的 OOM 終止；預算是估計值。若要「任何圖片都不能拖垮服務」，需把 HEIC／WebP 解碼移到有記憶體硬上限的子行程（Windows Job Object）。
- 解碼名額只在單一行程內有效；請維持單一 uvicorn worker。
- 縮圖失敗沒有負快取：同一張壞圖每次請求都會重試一次解碼（JPEG 現況也一樣）。
- 8-bit 轉換不保證 HDR／Display P3 的觀感完全一致（縮圖帶原 ICC，≤512 KB）。
