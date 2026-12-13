# 安全邊界

## 信任邊界圖

```mermaid
flowchart LR
    Device[使用者 Windows 主機] --> Loopback[預設 127.0.0.1:8000]
    Loopback --> App[Flowfolio FastAPI]
    App --> PrivateData[(SQLite、media、備份)]
    Tailnet[已驗證的 Tailscale tailnet] --> Serve[Tailscale Serve]
    Serve --> Loopback
    Internet[公開網際網路] --> Funnel[Tailscale Funnel\n使用者明確啟用]
    Funnel --> Loopback
    Browser[瀏覽器輸入／上傳] --> App
```

- 正式服務預設 bind `127.0.0.1:8000`；實際值由 `.env` 的 `FLOWFOLIO_HOST`、`FLOWFOLIO_PORT` 與 `FLOWFOLIO_FUNNEL_PORT` 控制。私人 HTTPS 由 Tailscale Serve 提供，公開 HTTPS 只有在使用者明確執行 Funnel 啟動腳本時才啟用；不要把 host 改成公開網卡而沒有另外建立存取控制。
- Funnel 會讓任何取得網址的人連線；Flowfolio 目前沒有登入驗證，因此不應把含私人資料的正式資料庫公開。停止公開連線請執行 `scripts/windows/stop-public-funnel.ps1`，不要使用會清除其他服務的 `tailscale funnel reset`。
- 不使用公開反向代理或路由器 Port Forwarding，也不將 SQLite、備份、`.env`、原始 JSON、圖片或報價資料提交到 Git。
- API 所有輸入由 Pydantic 驗證；業務錯誤統一為可理解的 JSON，不回傳 traceback。
- 因為任何取得網址的人都能操作，會耗用主機資源的功能都有上限：
  - 磁碟低於 2 GB 時拒絕上傳與備份（507），替系統和資料庫留空間；同時進行的上傳合計計算。
  - 一般請求內容上限 2 MB（413）；圖片單檔 512 MB，只擋異常檔案。
  - 圖片驗證與縮圖各自排隊，一次一張，不會同時解碼多張大圖用光記憶體。
  - 網頁備份每天最多 5 次（429），同時只有一個；舊備份依天數保留，不會被大量點擊擠掉。
  - 刪除相簿要帶使用者看過的內容版本，期間有人增減照片就不刪（409）。
- 圖片上傳只接受 JPG、PNG、WebP（依實際內容判斷，不看副檔名），限制大小與尺寸，使用 UUID storage key，檔案位於 Web root 外；讀取只能依資料庫 media ID，並再次檢查路徑邊界。
- 照片庫影片（MP4、MOV）：只有 Tailscale Serve 請求（帶 `Tailscale-User-Login`，Serve 會移除外來的同名標頭）與本機直接連線能上傳，Funnel 公開網路只能觀看；這個判斷的前提是服務只聽 `127.0.0.1`。單支上限、總量配額、硬碟保留空間、同時上傳數與每段大小都有限制，未完成的暫存一天後清除。
- 影片交給 `ffprobe`／`ffmpeg` 時強制用 MOV/MP4 解析器、只開 `file` 協定、限定解碼器、參數不經 shell、60 秒逾時、低優先權、一次一個。ffmpeg 不是沙箱，以執行服務的 Windows 帳號執行，請保持更新。
- CSV 以 UTF-8 BOM 下載，疑似試算表公式的開頭字元（包含前面有空白或定位字元的）會加上單引號，避免公式注入。
- PDF 不把 Windows 字型檔提交到 Git；可由 `FLOWFOLIO_PDF_FONT` 指定本機合法字型，否則使用 ReportLab 的 CJK CID 字型。
- log 與錯誤回應不寫入完整私人資料、憑證或環境變數。
- 單一使用者產品目前依賴本機邊界與 tailnet ACL，未虛構公開註冊或多使用者權限。若 tailnet 內有其他人，需另外收緊 ACL 或增加經審查的單人登入。

