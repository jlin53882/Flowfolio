# 備份與還原

## 備份內容

`backend/app/infrastructure/backup.py` 先用 SQLite `Connection.backup()` 建立一致的資料庫快照，再依「快照裡有紀錄的照片」逐張把原圖寫進 ZIP，邊寫邊算 SHA-256，不另外複製一份照片。manifest 記錄時間、檔案數、每個檔案的大小與 SHA-256，以及 `missing_files`（資料庫有紀錄、原圖卻不見的照片）。全部寫完才改成正式檔名，失敗不影響之前的備份。

- **照片庫的影片（`.mp4`、`.mov`）不放進 ZIP**，也不會跟著自動備份或另存；manifest 的 `excluded_videos` 列出每支影片的路徑與大小，影片封面照樣收錄。影片請見下面的「影片備份」。

- 備份期間網站可以照常使用。刪除照片會立刻生效，但原檔等備份結束才真的刪掉，所以備份裡的資料庫和照片一定對得起來。
- 同時只會有一個備份；磁碟至少要留 2 GB，不夠就不開始。
- `data/thumbnails` 是可重建的縮圖，不納入備份，還原後由服務自動補產。

```mermaid
flowchart LR
    Running[(運作中的 SQLite)] -->|Connection.backup| Snapshot[暫存 flowfolio.db]
    Snapshot -->|照片清單| Zip[建立暫存 ZIP]
    Media[(data/media)] -->|逐張寫入並計算 SHA-256| Zip
    Zip --> Atomic[改成正式檔名]
    Atomic --> Archive[(data/backups/*.zip)]
    Archive -->|選用| Copy[(FLOWFOLIO_BACKUP_COPY_DIR)]
```

## 建立備份

| 方式 | 說明 |
| --- | --- |
| 設定頁「建立完整備份」 | 網站沒有登入，任何人都能按，所以每天最多 5 次 |
| `.\scripts\windows\backup.ps1` | 手動執行，不限次數；結果記在 `reports\backup.log` |
| `.\scripts\windows\install-backup-task.ps1` | 安裝每日自動備份，預設 03:00，可加 `-At 22:30`；電腦當時沒開會補做。解除用 `uninstall-backup-task.ps1` |

結束碼：0 是完整成功；1 是沒有建立備份；2 是備份已建立，但有照片原檔遺失，或沒有成功另存。

## 影片備份

影片另外複製到第二顆硬碟（只新增與更新，不會刪除目的地的檔案）：

```powershell
.\scripts\windows\backup-videos.ps1 -Destination "D:\Flowfolio-videos"
```

複製後會依資料庫逐支核對，缺檔或大小不符時列出來並以非 0 結束。沒有執行過這一步，影片就沒有備份；每日自動備份也不包含影片。

## 保留與另存

- 當天的備份全留；之前每天留一份，連同今天共 14 天（`FLOWFOLIO_BACKUP_KEEP_DAYS`）。以天為單位，所以一天內備份再多次也不會擠掉前幾天的。
- 缺照片的備份檔名結尾是 `-incomplete.zip`。同一天有完整的就留完整的；最後一份完整備份不論多舊都不會自動刪除。
- 每次備份前也會先清一次過期的，空間不足時才有機會恢復。
- 只清理新檔名格式（`flowfolio-backup-年月日-時分秒-微秒.zip`）的檔案。舊格式（檔名含 `T` 與 `Z`）和自己放進去的檔案永遠不會自動刪除，需要時請手動整理。
- 原圖不壓縮，每份備份大約等於全部照片的大小，14 天就是約 14 倍，請確認磁碟放得下。
- 備份預設和資料在同一顆磁碟，磁碟壞掉會一起消失。在 `.env` 設定 `FLOWFOLIO_BACKUP_COPY_DIR` 可自動另存一份到別的磁碟或雲端同步資料夾，並套用相同的保留天數。

## 還原

1. 執行 `.\scripts\windows\stop-public-funnel.ps1 -Maintenance`。這會停止公開，並讓健康監控在維護期間不自動啟動任何服務。
2. 停止 Flowfolio 服務（關閉執行 `start-prod.ps1` 的視窗，或結束該程序），保留目前的資料目錄不動。
3. 把 ZIP 解壓縮到一個新的空資料夾，例如 `D:\FlowfolioRestore`。裡面會有 `flowfolio.db`、`media` 與 `manifest.json`。
4. 核對內容。三個數字分別是檔案數、內容不符的檔案數、備份當時就遺失的照片數；第一個要大於 0，後兩個都要是 0：

   ```powershell
   $restore = "D:\FlowfolioRestore"
   $manifest = Get-Content "$restore\manifest.json" -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
   $bad = @($manifest.files | Where-Object { (Get-FileHash -LiteralPath "$restore\$($_.path)" -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash -ne $_.sha256 })
   $manifest.file_count; $bad.Count; if ($manifest.PSObject.Properties['missing_files']) { $manifest.missing_files.Count } else { '舊版備份，沒有記錄' }
   ```

   有照片遺失時，`$manifest.missing_files` 會列出是哪些；可改用較早的完整備份。檔名含 `T` 與 `Z` 的舊版備份沒有這項記錄，請在第 6 步多看幾本相簿確認照片都在。

5. 有影片時，執行下面的指令，只從影片備份資料夾取回這份備份清單裡的影片（之前刪掉的不會跑回來）。列出來的是還缺的影片，沒有輸出代表齊全：

   ```powershell
   $videos = "D:\Flowfolio-videos"
   foreach ($item in $manifest.excluded_videos) {
       $target = Join-Path $restore $item.path
       New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
       Copy-Item -LiteralPath (Join-Path $videos ($item.path -replace '^media/gallery/', '')) -Destination $target -ErrorAction SilentlyContinue
       if ((Get-Item -LiteralPath $target -ErrorAction SilentlyContinue).Length -ne $item.size) { $item.path }
   }
   ```

6. 把 `.env` 的 `FLOWFOLIO_DATA_DIR` 改成新資料夾，**開一個新的 PowerShell 視窗**執行 `.\scripts\windows\start-prod.ps1`（先前自己設定的環境變數會優先於 `.env`）。確認畫面上的「資料目錄」是新資料夾，再到本機網站確認紀錄、相簿張數與照片都正確。
7. 確認無誤後執行 `.\scripts\windows\start-public-funnel.ps1` 恢復公開，維護模式同時結束。有問題就把 `FLOWFOLIO_DATA_DIR` 改回原本的資料夾。

不要直接覆蓋原本的資料目錄。

## 升級

Alembic schema 升級前先備份，再執行 `uv run alembic upgrade head`。若升級失敗，保留 log 與原狀備份，使用上一份資料目錄回退；不要自行刪除 migration 版本。

