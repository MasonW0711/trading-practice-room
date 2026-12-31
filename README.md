# 手單練習室

期貨（NQ、ES、CL、GC、台指期）與台股的手動交易練習工具：隨機抽歷史交易日逐根回放，練習進出場，統計勝率、盈虧比、期望值與 MAE/MFE。

線上直接玩：https://masonw0711.github.io/trading-practice-room/

- 網頁本體是 `index.html`，各商品行情放在 `data/markets/`，選到哪一檔才載入哪一檔。
- 手機與電腦瀏覽器都能開。請用上面的網站，或在專案資料夾執行 `python3 -m http.server` 後再開啟；直接雙擊 HTML 讀不到分檔行情。
- 練習紀錄只存在你自己的瀏覽器，不會上傳；換裝置前請先匯出備份。
- 行情資料來源：Yahoo Finance、臺灣期貨交易所、臺灣證券交易所、證券櫃檯買賣中心，僅供練習。

## 台股清單與搜尋

預設清單是常見熱門股與 ETF，不是個人持股。挑選條件：

- 成交與市場關注度較高的權值股、金融股、航運與電子股
- 常見的市值型與高股息 ETF
- 保留既有上櫃練習標的 6488、8299
- 不含已移出的 1101、2618、3036、3231、6239、6278、00935

可用代號或名稱搜尋。清單上的股票讀網站上已排程更新的靜態檔。清單外的台股代號會向 Cloudflare Worker 即時查詢。

## 清單外股票的即時抓取

靜態網站不能放金鑰，也不走瀏覽器直連 Yahoo。清單外代號由 Worker 在伺服器端向 Yahoo 查詢，先試 `.TW`，再試 `.TWO`，回傳與網頁台股模組相同的分 K 格式。漲跌停、當沖與先賣後買若未經官方核對，會標成估算。

估算漲跌停以昨收 ±10%（依升降單位取整）為準，並可下單練習；若當日任一根 K 棒超出該範圍，整天改為僅供回放。代號結尾為 L／R 的槓桿／反向或無固定 10% 漲跌幅標的（例如 00631L）也不開放下單。進場後會把當日行情另存本機；重新整理時先還原完整歷史再覆蓋該日，抓不到時可按「重新抓取行情」。結束回合前會先寫入交易紀錄（含最後可得價估值）。台股抽取會略過「抓取當天且在 13:30 前抓到」的當日行情；歷史日不因最後一根較早而被排除。

Worker 程式在 `worker/`。目前 `WORKER_URL` 指向 `https://trading-practice-room-quotes.masonw-ipad.workers.dev`；打包會把這個來源寫進 CSP 的 `connect-src`（另保留 `'self'` 與本機）。Yahoo 失敗或查詢太頻繁時，畫面顯示「暫時抓不到，稍後再試」。

目前用 Cache API 做每 IP 限流，這是**最佳努力**的防護：沒有 Durable Object 時，限流狀態可能因邊緣節點不同而各自計算，無法保證全網嚴格一致。

### 你需要做的設定

1. 到 Cloudflare 建立 API Token。第一次部署、Worker 還不存在時，需要能建立 Worker：Workers 權限選 **Admin**（舊名稱 **Workers Scripts Edit** 若你的帳號仍提供建立權限也可以）。之後只更新既有 Worker，**Editor** 即可。另外勾選 **Account Settings Read**，讓 Wrangler 讀到帳號。
2. 在 GitHub 儲存庫 Settings → Secrets and variables → Actions 新增：
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
3. 合併後，`worker/` 有變更或到 Actions 手動執行 Deploy quote worker，就會部署。密鑰還沒設定時，這個流程會略過部署，不會讓檢查失敗。
4. 若要換 Worker 網址，改 `src/app.js` 的 `WORKER_URL` 後執行 `python3 update_data.py --build-only`。

本機可用 `npx wrangler@4.177.0 dev --config worker/wrangler.jsonc`，測試用 `node --test worker/test/quote.test.js`。部署 workflow 只在 `main` 執行，並鎖定同一版 Wrangler。

## 自動更新行情

GitHub Actions 會在雲端自動抓資料、增量寫入 `data/market.sqlite3`、重打包 `index.html` 與 `data/markets/`，**不依賴任何本機電腦**。

| 項目 | 說明 |
| --- | --- |
| Workflow | `.github/workflows/update-market-data.yml` |
| 排程（台灣時間） | 交易日約 **16:00**（台股／台指收盤後）、以及翌日約 **06:30**（美股電子盤收盤後） |
| 手動 | GitHub → Actions → Update market data → Run workflow |
| 資料來源 | Yahoo Finance 1 分 K（NQ/ES/CL/GC、台股）、期交所每日逐筆 ZIP、證交所／櫃買當沖與日行情 |
| SQLite 保留 | 各商品最近 **60** 個交易日（可用 `update_data.py --db-days` 調整） |
| 網頁資料 | 預設每檔最近 **45** 個交易日，各自 gzip 後放在 `data/markets/`。`index.html` 只保留程式與清單，需小於 **5 MB** |
| 失敗策略 | 抓取全面失敗或測試未過時不推送，保留現有網頁；沒有新資料則不產生空 commit |
| 寫回規則 | **程式／workflow 改動必須走 PR 審查**。合併後，排程只會自動 commit 資料檔（`index.html`、`data/markets/`、`data/market.sqlite3`、`data/coverage.json`、`data/stock_download.json`）到 `main`；PR 或非 main 分支的測試不會寫回 main |

Yahoo 1 分 K 大約只能回補一週到一個月，因此需要每天跑才能把歷史天數累積起來。原始抓檔快取 `data/raw/` 不進版控。已移出預設清單的代號，會在下次正式更新時從資料庫清掉，避免檔案一直變大。

本機重抓／重打包：

```sh
python3 update_data.py              # 抓資料 + 增量匯入 + 打包 index.html 與 data/markets/
python3 update_data.py --build-only # 只依現有資料庫打包，不匯入、不清理、不改資料庫
python3 update_data.py --db-days 60 --html-days 45
```

非投顧、僅供參考。
