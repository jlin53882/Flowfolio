# 全字庫正楷體（TW-Kai）子集

iPhone 沒有「標楷體」，網站原本指定的 `標楷體`／`DFKai-SB`／`BiauKai` 會落到系統黑體。
這裡放的是替代用的內嵌字型，**只在系統找不到標楷體時才會被下載**（Windows、Mac 仍用系統字型）。

- 來源：國家發展委員會「全字庫」正楷體 `TW-Kai-98_1.ttf`（Debian 套件 `fonts-cns11643-kai` 11403.01+20250325-3 內）
- 授權：政府資料開放授權條款 1.0（OGDL-TW-1.0），可複製、散布與改作，見 <https://data.gov.tw/license>
- 加工：以 `frontend/scripts/build-kai-font.py` 裁成 Big5 常用字＋次常用字＋標點與本專案用到的字元，轉成 woff2，並依字碼分成 18 塊（`unicode-range`），畫面用到哪一塊才下載哪一塊。
- 重新產生：依 script 開頭說明執行，會同時重寫 `src/styles/kai-font.css`。
