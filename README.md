# 手單練習室

期貨（NQ、ES、CL、GC、台指期）與台股的手動交易練習工具：隨機抽歷史交易日逐根回放，練習進出場，統計勝率、盈虧比、期望值與 MAE/MFE。

線上直接玩：https://masonw0711.github.io/trading-practice-room/

- 單一離線 HTML，手機與電腦瀏覽器都能開。
- 練習紀錄只存在你自己的瀏覽器，不會上傳；換裝置前請先匯出備份。
- 行情資料來源：Yahoo Finance、臺灣期貨交易所、臺灣證券交易所、證券櫃檯買賣中心，僅供練習。

## 自動更新行情

GitHub Actions 會在雲端自動抓資料、增量寫入 `data/market.sqlite3`、重打包 `index.html`，**不依賴任何本機電腦**。

| 項目 | 說明 |
| --- | --- |
| Workflow | `.github/workflows/update-market-data.yml` |
| 排程（台灣時間） | 交易日約 **16:00**（台股／台指收盤後）、以及翌日約 **06:30**（美股電子盤收盤後） |
| 手動 | GitHub → Actions → Update market data → Run workflow |
| 資料來源 | Yahoo Finance 1 分 K（NQ/ES/CL/GC、台股）、期交所每日逐筆 ZIP、證交所／櫃買當沖與日行情 |
| SQLite 保留 | 各商品最近 **60** 個交易日（可用 `update_data.py --db-days` 調整） |
| 網頁內嵌 | 預設最近 **45** 個交易日，且單一 HTML 盡量維持 **20 MB** 以下 |
| 失敗策略 | 抓取全面失敗或測試未過時不推送，保留現有網頁；沒有新資料則不產生空 commit |
| 寫回規則 | **程式／workflow 改動必須走 PR 審查**。合併後，排程只會自動 commit 資料檔（`index.html`、`data/market.sqlite3`、`data/coverage.json`、`data/stock_download.json`）到 `main`；PR 或非 main 分支的測試不會寫回 main |

Yahoo 1 分 K 大約只能回補一週，因此需要每天跑才能把歷史天數累積起來。原始抓檔快取 `data/raw/` 不進版控。

本機重抓／重打包：

```sh
python3 update_data.py              # 抓資料 + 增量匯入 + 打包 index.html
python3 update_data.py --build-only # 只依現有資料庫打包，不匯入、不清理、不改資料庫
python3 update_data.py --db-days 60 --html-days 45
```

非投顧、僅供參考。
