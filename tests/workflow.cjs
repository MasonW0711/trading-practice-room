const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const zlib = require('node:zlib');
const E = require('../src/engine.js');
const X = require('../src/execution.js');
const { build } = require('../src/performance.js');

const root = path.resolve(__dirname, '..');
const html = [path.join(root, 'index.html'), path.join(root, '手單練習室_v1_20261231.html')]
  .find(candidate => fs.existsSync(candidate));
if (!html) throw new Error('找不到打包成品 index.html');
const tmp = path.join(root, 'tmp');
const fileUrl = pathToFileURL(html).href;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const htmlSource = fs.readFileSync(html, 'utf8');
E.registerStocks(JSON.parse(htmlSource.match(/<script id="stock-catalog" type="application\/json">([^<]*)<\/script>/)[1]));
const marketManifest = JSON.parse(htmlSource.match(/<script id="market-data" type="application\/json">([^<]*)<\/script>/)[1]);
const marketData = Object.fromEntries(Object.entries(marketManifest).map(([symbol, entry]) => [
  symbol,
  Array.isArray(entry) ? entry : JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root, entry.file)))),
]));

function freshDrawDays(symbol, start, fixed) {
  const sessions = marketData[symbol] || [];
  const settings = { ...E.defaults(), symbol, start, fixed: fixed ?? E.defaults().fixed };
  const days = [];
  for (const candidate of sessions) {
    const index = E.startingIndex(candidate, settings);
    if (index < 0 || days.includes(candidate.day)) continue;
    if (E.practicePlan(E.defaultATM(symbol), E.productFor(symbol, candidate.day), sessions, candidate, index, symbol).sampleDays > 0) {
      days.push(candidate.day);
    }
  }
  return days;
}

function drawRandom(days, day) {
  const selected = days.indexOf(day);
  assert.ok(selected >= 0, `可抽日期沒有 ${day}`);
  return (selected + 0.5) / days.length;
}

function latestStockSession(symbol, predicate) {
  const session = [...(marketData[symbol] || [])].reverse().find(predicate);
  assert.ok(session, `${symbol} 沒有符合條件的時段`);
  return session;
}

async function until(check, label) {
  for (let i = 0; i < 75; i++) {
    if (await check()) return;
    await sleep(40);
  }
  throw new Error('未看見預期畫面：' + label);
}

async function workflow(d) {
  const text = (selector) => d.text(selector);
  const click = (selector) => d.click(selector);
  const set = (selector, value) => d.set(selector, value);
  await click('[data-page="settings"]');
  await set('#capitalTWD', '500000');
  await set('#capitalUSD', '20000');
  await click('#capitalForm button[type="submit"]');
  assert.match(await text('#notice'), /期初本金已儲存/);
  await set('#methods', '順勢拉回\n區間突破');
  await set('#n-ema', '7');
  await set('#on-sma', true);
  await set('#on-bb', true);
  await set('#vwapSource', 'close');
  await set('#vwapStart', 'main');
  await set('#exchangeClock', true);
  await set('#colors', 'red');
  await click('#preferences button[type="submit"]');
  assert.match(await text('#notice'), /已儲存顯示/);
  await set('#atmUnit', 'money');
  await set('#atmAuto', false);
  await set('#fee', '2');
  await set('#marginPerContract', '12500');
  await set('#autoBE', true);
  await set('#stop0', '30000');
  await set('#target0', '40000');
  await click('#addLeg');
  await set('#stop1', '32000');
  await set('#target1', '42000');
  await click('#atmForm button[type="submit"]');
  assert.match(await text('#notice'), /已儲存 ATM/);
  assert.match(await text('#coverage'), /臺灣期貨交易所/);

  await click('[data-page="practice"]');
  await set('#layout', 'stack');
  assert.equal(await d.attribute('#charts', 'data-layout'), 'stack');
  await set('#layout', 'single');
  assert.equal(await d.hidden('#chartBBox'), true);
  await set('#layout', 'side');
  await set('#periodA', '5');
  await set('#periodB', '1');
  await set('#speed', '30');
  await click('#draw');
  await until(async () => /5K/.test(await text('#chartALabel')) && /收/.test(await text('#chartAPrice')), '雙圖完成渲染');
  assert.equal(await text('#ticker'), 'NQ');
  const initialClock = await text('#displayClock');
  assert.match(initialClock, /^(21:31|22:31)$/);
  assert.match(await text('#exchangeTime'), /08:31 CT/);
  assert.doesNotMatch(await text('#exchangeTime'), /\d{4}-\d{2}-\d{2}/);
  assert.equal(await d.hidden('#chartBBox'), false);
  assert.match(await text('#chartBLabel'), /1K/);
  assert.match(await text('#legendA'), /EMA 7/);
  assert.match(await text('#legendA'), /布林通道 20/);
  assert.match(await text('#atmShort'), /2 口 · USD · 保本/);
  assert.match(await text('#orderRisk'), /第 1 口 30,000.*第 2 口 32,000.*合計 62,000 USD/);
  assert.match(await text('#orderRisk'), /保證金 25,000 USD.*餘額 20,000 USD.*310%.*停損風險超過餘額.*所需保證金超過餘額/);
  await d.key('#chartA', 'ArrowLeft');
  await until(async () => /歷史/.test(await text('#chartALabel')), '瀏覽暖機歷史');
  await d.key('#chartA', 'End');
  await until(async () => !/歷史/.test(await text('#chartALabel')), '返回目前 K 棒');

  await click('#play');
  await until(async () => (await text('#displayClock')) !== initialClock, '播放時鐘前進');
  await click('#pause');
  const paused = await text('#displayClock');
  await sleep(85);
  assert.equal(await text('#displayClock'), paused);
  await click('#next');
  assert.notEqual(await text('#displayClock'), paused);

  await click('#observe');
  assert.match(await text('#progressText'), /出手 0／100 · 觀望 1/);
  await click('#long');
  assert.match(await text('#orderState'), /進場待成交/);
  assert.match(await text('#orderFeedback'), /已送出買單|下一根/);
  assert.match(await text('#notice'), /所需保證金超過餘額|理由可事後補填/);
  assert.equal(await d.hidden('#pendingNext'), false);
  await d.reload();
  assert.match(await text('#orderState'), /進場待成交/);
  await click('#next');
  assert.match(await text('#orderState'), /持多單/);
  assert.equal((await text('#position')).includes('持有'), true);
  assert.match(await text('#atmShort'), /2 口/);
  assert.equal(await d.hidden('#flattenOne'), false);
  assert.match(await text('#flattenOne'), /平掉 1 口/);
  assert.match(await text('#flatten'), /全部平倉/);
  assert.equal(await d.disabled('#flatten'), false);
  await d.reload();
  assert.match(await text('#orderState'), /持多單/);
  assert.equal(await d.hidden('#flattenOne'), false);
  assert.match(await text('#runStatus'), /已暫停/);
  if (d.screenshot) await d.screenshot();
  assert.equal(await d.hidden('#reasonEditor'), false);
  assert.match(await text('#position'), /目前理由：未填/);
  await click('#reasonChips button'); // 突破
  await set('#reasonEdit', '區間突破後順勢拉回，守住均線。');
  await click('#saveReason');
  assert.match(await text('#orderFeedback'), /已更新理由/);
  await click('#next');
  await click('#flattenOne');
  assert.match(await text('#orderState'), /平倉待成交/);
  assert.match(await text('#orderFeedback'), /平倉單已送出（1 口）|下一根/);
  await click('#next');
  assert.match(await text('#orderState'), /持多單/);
  assert.match(await text('#position'), /手動/);
  assert.match(await text('#orderFeedback'), /已平掉 1 口/);
  assert.equal(await d.hidden('#flattenOne'), true);
  await d.reload();
  assert.match(await text('#orderState'), /持多單/);
  assert.match(await text('#position'), /手動/);
  assert.equal(await d.hidden('#flattenOne'), true);
  await click('#flatten');
  assert.match(await text('#orderState'), /平倉待成交/);
  await click('#next');
  assert.match(await text('#position'), /手動/);
  assert.match(await text('#progressText'), /出手 1／100 · 觀望 1/);

  await click('[data-page="review"]');
  assert.match(await text('#sample'), /NQ 出手 1／100 · 觀望 1 · 樣本不足/);
  assert.match(await text('#pnl'), /先停損.*先停利/);
  assert.match(await text('#reviewCards'), /至少一口手動 100%/);
  assert.match(await text('#reviewCards'), /突破/);
  assert.match(await text('#records'), /回合未揭露/);
  const unrevealed = await d.download('#quickExport');
  assert.doesNotMatch(unrevealed, /\d{4}-\d\d-\d\d|"minute":/);
  assert.equal(E.readBackup(unrevealed, 'csv').records.length, 2);
  assert.equal(E.readBackup(unrevealed, 'csv').rounds.length, 0);
  const maskedTrade = E.readBackup(unrevealed, 'csv').records.find(r => r.type === 'trade');
  assert.equal(maskedTrade.excursions.mae.moneyAt, null);
  assert.match(maskedTrade.bookedAt, /^\d{4}-\d{2}-\d{2}T/);
  const nextTrade = { ...maskedTrade, id: 'next', bookedAt: new Date(Date.parse(maskedTrade.bookedAt) + 1).toISOString() };
  assert.deepEqual(build([nextTrade, maskedTrade]).accounts.USD.curve.slice(1).map(point => point.id),
    [maskedTrade.id, nextTrade.id]);
  await click('[data-page="performance"]');
  assert.match(await text('#performanceAccounts'), /台幣期貨 TWD.*500,000.*美元期貨 USD.*20,000/);
  assert.match(await text('#performanceAccounts'), /每筆淨期望值.*扣費稅前（已含滑價）.*滑價成本.*1 筆 · 樣本不足/);
  assert.match(await text('#performanceAccounts'), /平均每做一筆.*已揭露 0 個交易日/);
  assert.match(await text('#performanceTrades'), /NQ · 做多.*手動.*MAE.*MFE.*展開分口/);
  assert.doesNotMatch(await text('#performanceTrades'), /\d{4}-\d\d-\d\d/);
  assert.match(await text('#performanceTrades details'), /第 1 口.*第 2 口/);
  await set('#performanceMethod', '突破');
  assert.match(await text('#performanceGroups'), /NQ · 突破/);
  assert.match(await text('#performanceGroups'), /每口 · 淨 · USD.*淨 R 期望值/);
  const maskedReport = await d.download('#performanceExport');
  assert.match(maskedReport, /期初本金.*MAE點數時間 UTC.*MFE金額時間 UTC/);
  assert.match(maskedReport, /分口.*NQ/);
  assert.doesNotMatch(maskedReport, /\d{4}-\d\d-\d\d/);
  await click('[data-page="practice"]');
  await click('#finish');
  assert.match(await text('#exchangeTime'), /\d{4}-\d{2}-\d{2}/);
  const firstDay = (await text('#exchangeTime')).slice(0, 10);
  await click('#draw');
  await set('#reason', '提前結束測試，取消尚未成交的進場。');
  await click('#short');
  assert.match(await text('#orderState'), /進場待成交/);
  await click('#finish');
  assert.match(await text('#notice'), /進場委託已取消/);
  assert.notEqual((await text('#exchangeTime')).slice(0, 10), firstDay);

  await click('[data-page="settings"]');
  const json = await d.download('#jsonExport');
  const csv = await d.download('#csvExport');
  const expected = E.readBackup(json, 'json');
  assert.deepEqual(E.readBackup(csv, 'csv'), expected);
  assert.equal(expected.records.length, 2);
  assert.equal(expected.rounds.length, 2);
  assert.equal(expected.rounds[1].trades, 0);
  assert.equal(expected.rounds[1].cancelledEntries[0].direction, -1);
  assert.equal(expected.settings.overlays.vwap.source, 'close');
  assert.deepEqual(expected.settings.capital, { TWD: 500000, USD: 20000, STOCK: 3000000 });
  assert.equal(expected.settings.marginBook.NQ, 12500);
  assert.equal(expected.records.filter(r => r.type === 'trade')[0].legs.length, 2);
  const trade = expected.records.find(r => r.type === 'trade');
  assert.equal(trade.quantity, 2);
  assert.equal(trade.entrySlippageTicks, 1);
  assert.equal(trade.cost, 8);
  assert.equal(trade.riskBasis.version, E.riskVersion);
  assert.equal(trade.excursionBasis, 'trade-gross');
  assert.ok(trade.riskBasis.sampleDays >= 1);
  assert.ok(trade.riskBasis.median > 0);
  assert.match(trade.excursions.mae.moneyAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(trade.legs[1].excursions.mfe.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(trade.entryAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(trade.legs[0].exit.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(expected.records[0].day, /^\d{4}-\d{2}-\d{2}$/);
  await click('[data-page="performance"]');
  const usdEquity = await d.attribute('#performanceAccounts [data-account="USD"] canvas', 'aria-label');
  const usdBalance = new Intl.NumberFormat('zh-TW').format(20000 + trade.net);
  assert.ok(usdEquity.includes('期末 ' + usdBalance), usdEquity);
  assert.match(await d.download('#performanceExport'), /\d{4}-\d\d-\d\dT/);

  await d.reload();
  assert.match(await text('#progressText'), /NQ 出手 1／100 · 觀望 1/);
  await click('[data-page="settings"]');
  await d.upload('#backupFile', 'backup.json', json);
  await until(async () => /新增 0 筆/.test(await text('#notice')), 'JSON 匯入去重');
  await d.upload('#backupFile', 'backup.csv', csv);
  await until(async () => /已還原設定/.test(await text('#notice')), 'CSV 匯入');
  const old = JSON.parse(json);
  old.version = 2;
  old.records = [];
  old.rounds = [];
  delete old.settings.capital;
  delete old.settings.marginBook;
  delete old.settings.winRateWarning;
  await d.upload('#backupFile', 'old.json', JSON.stringify(old));
  await until(async () => /已還原設定/.test(await text('#notice')), '舊版匯入');
  const afterLegacy = E.readBackup(await d.download('#jsonExport'), 'json').settings;
  assert.deepEqual(afterLegacy.capital, { TWD: 500000, USD: 20000, STOCK: 3000000 });
  assert.equal(afterLegacy.marginBook.NQ, 12500);
  assert.equal(afterLegacy.winRateWarning, 50);

  // 兩個測試交易日讓台幣正式樣本有歷史窗口及兩種分鐘成交順序。
  const txPaths = 'timestamp,open,high,low,close,volume\n' +
    Array.from({ length: 31 }, (_, index) => {
      const minute = String((45 + index) % 60).padStart(2, '0');
      return `2025-11-05T0${index < 15 ? 8 : 9}:${minute}+08:00,100,101,99,100,300\n`;
    }).join('') +
    '2025-11-06T08:45+08:00,100,100,100,100,300\n' +
    '2025-11-06T08:46+08:00,100,106,95,102,300\n' +
    '2025-11-06T08:47+08:00,102,103,101,102,300\n';
  await set('#csvSymbol', 'TX');
  await d.upload('#marketFile', 'tx-paths-test.csv', txPaths);
  await until(async () => /2025-11-06/.test(await text('#coverage')), '匯入 TX 雙情境測試行情');
  await click('[data-page="practice"]');
  await set('#symbol', 'TX');
  await click('[data-page="settings"]');
  await set('#atmAuto', false);
  await set('#slippage', '0');
  await set('#stop0', '2');
  await set('#target0', '4');
  await click('#atmForm button[type="submit"]');
  await click('[data-page="practice"]');
  await click('#draw');
  await set('#reason', '檢查台幣帳戶兩個 1 分 K 情境。');
  await click('#long');
  await click('#next');
  await click('#finish');
  await click('[data-page="performance"]');
  assert.match(await text('#performanceAccounts [data-account="TWD"]'), /未含手續費.*已揭露 1 個交易日、重複抽樣 0 筆.*只算首次抽到 1 筆.*順序對照.*先停損 -400／先停利 800/);
  assert.match(await text('#performanceTrades'), /TX · 做多 · 順序不明.*分鐘估計.*先停利對照/);
  const txReport = await d.download('#performanceExport');
  assert.match(txReport, /順序不明/);
  assert.match(txReport, /時間精度/);
  if (d.screenshot) await d.screenshot('績效報表');
  await click('[data-page="settings"]');

  // 測試用 CSV。正式行情包沒有這些資料。
  await set('#csvSymbol', 'NQ');
  const shadowFixture = 'timestamp,open,high,low,close,volume\n' +
    Array.from({ length: 31 }, (_, index) =>
      `2025-11-03T${index < 30 ? '09:' + (30 + index) : '10:00'}-05:00,100,101,99,100,300\n`).join('') +
    '2025-11-04T09:30-05:00,100,100,100,100,300\n' +
    '2025-11-04T09:31-05:00,100,107,99,106,300\n' +
    '2025-11-04T09:32-05:00,108,109,107,107.5,300\n' +
    '2025-11-04T09:33-05:00,110,111,109,110,300\n';
  await d.upload('#marketFile', 'shadow-test.csv', shadowFixture);
  await until(async () => /2025-11-04/.test(await text('#coverage')), '匯入兩種成交路徑測試行情');
  await click('[data-page="practice"]');
  await set('#symbol', 'NQ');
  await click('[data-page="settings"]');
  await set('#atmUnit', 'points');
  await set('#slippage', '0');
  await set('#fee', '0');
  await set('#stop0', '2');
  await set('#target0', '4');
  await set('#stop1', '4');
  await set('#target1', '10');
  await click('#atmForm button[type="submit"]');
  await click('[data-page="practice"]');
  await click('#draw');
  assert.match(await text('#dataHint'), /使用者匯入 CSV/);
  await set('#reason', '檢查提前結束時另一情境仍持倉。');
  await click('#long');
  await click('#next');
  assert.match(await text('#orderState'), /空手/);
  await click('#finish');
  await click('[data-page="settings"]');
  const shadowBackup = E.readBackup(await d.download('#jsonExport'), 'json');
  const alternate = shadowBackup.records.at(-1).alternate.legs[1].exit;
  assert.equal(alternate.price, 108);
  assert.equal(alternate.reason, 'manual');
  assert.equal(alternate.precision, 'open');
  assert.equal(shadowBackup.records.at(-1).legacy, false);
  await stockWorkflow(d);
  await d.peerWrite();
  assert.match(await text('#notice'), /唯讀/);
  assert.equal(await d.disabled('#atmForm button[type="submit"]'), true);
  await click('[data-page="practice"]');
  assert.equal(await text('#runStatus'), '唯讀');
  assert.equal(await d.disabled('#draw'), true);
  if (d.mobile) {
    await d.mobile();
    await click('[data-page="performance"]');
    await d.mobile();
  }
  assert.deepEqual(d.errors, []);
}

async function txTrialWorkflow(d) {
  const { click, set, text } = d;
  await click('[data-page="settings"]');
  await set('#capitalTWD', '500000');
  await click('#capitalForm button[type="submit"]');
  await set('#csvSymbol', 'TX');
  const fixture = 'timestamp,open,high,low,close,volume\n2025-11-03T08:45+08:00,20000,20001,19999,20000,3\n' +
    '2025-11-03T08:46+08:00,20000,20002,19999,20001,4\n';
  await d.upload('#marketFile', 'fixture.csv', fixture);
  await until(async () => /2025-11-03/.test(await text('#coverage')), '1 分 K CSV 匯入與日期顯示');
  await d.reload();
  await click('[data-page="settings"]');
  assert.match(await text('#coverage'), /使用者匯入 CSV/);

  await click('[data-page="practice"]');
  await set('#symbol', 'TX');
  assert.match(await text('#contractSpec'), /每點 200 TWD/);
  await click('#draw');
  assert.equal(await text('#displayClock'), '08:46');
  assert.match(await text('#dataHint'), /使用者匯入 CSV/);
  assert.match(await text('#planHint'), /歷史樣本不足.*試用/);
  await set('#reason', '反轉失敗，測試空單進場。');
  await click('#short');
  assert.match(await text('#orderState'), /進場待成交/);
  await click('#next');
  assert.match(await text('#runStatus'), /最後一根/);
  assert.match(await text('#position'), /收盤 20002/);
  assert.match(await text('#planHint'), /超過當根量/);
  assert.match(await text('#progressText'), /TX 出手 0／100 · 觀望 0/);
  assert.equal(await d.disabled('#short'), true);
  assert.equal(await d.disabled('#long'), true);
  assert.equal(await d.disabled('#observe'), false);
  await set('#reason', '最後一根只記觀望。');
  await click('#observe');
  await click('#finish');
  assert.match(await text('#runStatus'), /已結束/);
  assert.match(await text('#progressText'), /TX 出手 0／100 · 觀望 1/);
  await click('[data-page="settings"]');
  const txBackup = E.readBackup(await d.download('#jsonExport'), 'json');
  const txTrade = txBackup.records.find(r => r.symbol === 'TX' && r.type === 'trade');
  assert.equal(txTrade.tax, 160);
  assert.equal(txTrade.riskBasis.sampleDays, 0);
  assert.equal(txTrade.legacy, true);
  await click('[data-page="performance"]');
  await set('#performanceMethod', '');
  assert.match(await text('#performanceTrades'), /TX · 做空 · 試用/);
  assert.match(await d.attribute('#performanceAccounts [data-account="TWD"] canvas', 'aria-label'), /期初 500,000，期末 500,000/);
}

async function stockWorkflow(d) {
  const { click, set, text } = d;
  await click('[data-page="practice"]');
  await set('#market', 'stock');
  await set('#symbol', '6488');
  await set('#start', 'fixed');
  await set('#fixed', '13:23');
  const lateStart = { ...E.defaults(), symbol: '6488', start: 'fixed', fixed: '13:23' };
  const blocked = latestStockSession('6488', item => {
    if (item.shortAllowed === true || item.dayTrade !== true || !item.limits) return false;
    const index = E.startingIndex(item, lateStart);
    if (index < 0 || index + 2 !== item.rows.length) return false;
    return E.clock(item.rows[index + 1][0] + 1) === '13:25' && item.closeAuction?.available !== true;
  });
  await d.setRandom(drawRandom(freshDrawDays('6488', 'fixed', '13:23'), blocked.day));
  await click('#draw');
  assert.match(await text('#dataHint'), /Yahoo Finance.*6488/);
  assert.match(await text('#contractSpec'), /每張 1,000 股/);
  assert.match(await text('#planHint'), /漲停 .*跌停.*先賣後買未開放/);
  assert.doesNotMatch(await text('#planHint'), /漲跌停為估算/);
  const drawn6488 = marketData['6488'].find(item => item.id === JSON.parse(d.storage.get(E.storageKey)).active.key);
  assert.match(await text('#planHint'), new RegExp(`漲停 ${drawn6488.limits.up.toFixed(2)}`));
  assert.match(await text('#planHint'), new RegExp(`跌停 ${drawn6488.limits.down.toFixed(2)}`));
  assert.equal(await d.disabled('#short'), true);
  await click('#next');
  assert.match(await text('#planHint'), /缺 13:30 撮合資料/);
  assert.equal(await text('#displayClock'), '13:25');
  await set('#reason', '真實上櫃時段，確認尾端觀望。');
  await click('#observe');
  await click('#finish');
  assert.match(await text('#progressText'), /6488 出手 0／100 · 觀望 1/);

  await set('#symbol', '2330');
  await d.setRandom(.999);
  await click('#draw');
  assert.match(await text('#displayClock'), /^09:0[1-6]$/);
  assert.match(await text('#orderRisk'), /帳戶餘額 3,000,000 TWD/);
  await click('#finish');
  await click('[data-page="review"]');
  assert.match(await text('#roundRecords'), /2330 · 台股日盤商品首抽/);

  await click('[data-page="settings"]');
  await set('#capitalSTOCK', '0');
  await click('#capitalForm button[type="submit"]');
  // 明確存成 0 後，下次載入仍會再套用預設；此處先驗證風險字樣在有本金時正常
  await set('#capitalSTOCK', '350000');
  await click('#capitalForm button[type="submit"]');
  await set('#feeDiscount', '5');
  await set('#slippage', '0');
  await set('#atmAuto', false);
  await set('#stop0', '3');
  await set('#target0', '5');
  await click('#addLeg');
  await set('#stop1', '3');
  await set('#target1', '5');
  await click('#atmForm button[type="submit"]');
  const header = 'timestamp,open,high,low,close,volume,reference_price,day_trade,short_allowed\n';
  const csv = header +
    Array.from({ length: 31 }, (_, m) =>
      `2025-12-01 09:${String(m).padStart(2, '0')},100,101,99,100,300000,100,1,1\n`).join('') +
    '2025-12-02 09:00,100,100,100,100,300000,100,1,1\n' +
    '2025-12-02 09:01,100,101,99,100.5,300000,,,\n' +
    '2025-12-02 09:02,99,99.5,98,98.5,300000,,,\n';
  await d.upload('#marketFile', 'stock-test.csv', csv);
  await until(async () => /2025-12-02/.test(await text('#coverage')), '台股測試 CSV 匯入');
  await d.upload('#marketFile', 'stock-close-test.csv',
    header + '2025-12-02 13:30,98,98,98,98,300000,,,\n');
  await until(async () => /2025-12-02.*1／2/.test(await text('#coverage')), '分批匯入實際收盤撮合欄位');
  await click('[data-page="practice"]');
  await click('#draw');
  assert.match(await text('#dataHint'), /使用者匯入 CSV/);
  assert.match(await text('#orderRisk'), /名目成交額 200,000 TWD.*帳戶餘額 350,000 TWD/);
  await set('#reason', '測試台股分張當沖與收盤競價。');
  await click('#short');
  await click('#next');
  assert.match(await text('#orderState'), /持空單/);
  await click('#next');
  await click('#next');
  assert.match(await text('#planHint'), /13:30 收盤集合競價/);
  assert.equal(await text('#displayClock'), '13:30');
  await click('#finish');
  await click('[data-page="performance"]');
  await set('#performanceMarket', 'stock');
  assert.match(await text('#performanceAccounts'), /台股 TWD.*期末 353,418/);
  assert.doesNotMatch(await text('#performanceAccounts'), /美元期貨|台幣期貨/);
  assert.match(await text('#performanceTrades'), /2330 · 先賣後買.*2 張.*13:30:00.*展開分張/);
  assert.match(await text('#performanceGroups'), /2 張／1 筆 · 樣本不足/);
  const reportCsv = await d.download('#performanceExport');
  assert.match(reportCsv, /淨報酬率（%）/);
  if (d.screenshot) await d.screenshot('台股績效');
  await click('[data-page="settings"]');
  const json = await d.download('#jsonExport');
  const csvBackup = await d.download('#csvExport');
  const backup = E.readBackup(json, 'json');
  assert.deepEqual(E.readBackup(csvBackup, 'csv'), backup);
  const trade = backup.records.find(r => r.symbol === '2330' && r.type === 'trade');
  assert.equal(trade.quantity, 2);
  assert.equal(trade.net, 3418);
  assert.equal(trade.tax, 300);
  assert.equal(trade.fee, 282);
  assert.equal(trade.closeData, 'auction');
  assert.equal(trade.crossRevealed, false);
  assert.equal(trade.riskBasis.version, E.stockRiskVersion);
  assert.equal(backup.settings.capital.STOCK, 350000);
  console.log('台股 DOM：真實 TPEx 6488 禁先賣與尾端提示、測試 CSV 分張收盤、三市場分帳與備份均通過。');
}

async function realStockTrade(d) {
  const { click, set, text } = d;
  const stockStart = { ...E.defaults(), symbol: '2330', start: 'stock' };
  const sample = latestStockSession('2330', item =>
    item.dayTrade === true && item.limits && item.rows.length >= 3 && E.startingIndex(item, stockStart) === 0);
  const [opening, entry, exit] = sample.rows;
  const capital = 3_000_000;
  const costFloor = 10;
  await set('#market', 'stock');
  await set('#symbol', '2330');
  await click('[data-page="settings"]');
  await set('#capitalSTOCK', String(capital));
  await click('#capitalForm button[type="submit"]');
  await set('#atmUnit', 'points');
  await set('#atmAuto', true);
  await set('#costFloor', String(costFloor));
  await set('#slippage', '0');
  await set('#feeDiscount', '5');
  await set('#minimumFee', '20');
  await set('#stop0', '100');
  await set('#target0', '100');
  await click('#atmForm button[type="submit"]');
  assert.match(await text('#notice'), /已儲存 ATM/);
  await click('[data-page="practice"]');
  await set('#layout', 'side');
  await set('#periodA', '5');
  await set('#periodB', '1');
  const freshDays = freshDrawDays('2330', 'stock');
  assert.match(await text('#drawRemaining'), new RegExp(`剩餘 ${freshDays.length} 天`));
  await d.setRandom(drawRandom(freshDays, sample.day));
  await click('#draw');
  assert.match(await text('#dataHint'), /Yahoo Finance 2330\.TW/);
  assert.equal(await text('#displayClock'), E.clock(opening[0] + 1));
  if (opening[6] === 'volume-missing') assert.match(await text('#planHint'), /開盤第一根成交量未提供/);
  assert.match(await text('#planHint'), /按來回成本設定的停損下限/);
  assert.match(await text('#costPreview'), /來回成本.*停利淨損益.*停損淨賠.*打平勝率/);
  assert.equal(await text('#entryActions #long'), '做多');
  assert.doesNotMatch(await text('#costPreview'), /超過門檻/);
  if (d.checkCostLayout) await d.checkCostLayout();
  await click('[data-page="settings"]');
  await set('#winRateWarning', '25');
  await click('#preferences button[type="submit"]');
  await click('[data-page="practice"]');
  assert.match(await text('#costPreview'), /打平勝率 [\d.]+% 超過門檻 25%/);
  await until(async () => /5K/.test(await text('#chartALabel')) && /1K/.test(await text('#chartBLabel')) &&
    /收/.test(await text('#chartAPrice')), '台股雙圖');
  if (d.screenshot) await d.screenshot('台股雙圖');
  await set('#reason', '真實台積電內嵌行情，驗證次根開盤進出場。');
  await click('#long');
  assert.match(await text('#orderState'), /進場待成交/);
  assert.match(await text('#notice'), /打平勝率 [\d.]+% 超過門檻 25%/);
  await click('#next');
  assert.match(await text('#orderState'), /持多單/);
  await click('#flatten');
  assert.match(await text('#orderState'), /平倉待成交/);
  await click('#next');
  assert.match(await text('#position'), /手動/);
  await click('#finish');
  assert.match(await text('#planHint'), /官方日收盤.*結束回合時分 K 收/);
  const fee = [entry, exit].reduce((total, bar) => total + Math.max(20, Math.round(bar[1] * 1000 * .001425 * .5)), 0);
  const tax = Math.floor(exit[1] * 1000 * .0015);
  const gross = (exit[1] - entry[1]) * 1000;
  const net = gross - fee - tax;
  await click('[data-page="performance"]');
  await set('#performanceMarket', 'stock');
  assert.ok((await text('#performanceAccounts')).includes('期末 ' + (capital + net).toLocaleString('en-US')));
  assert.match(await text('#performanceTrades'), /2330 · 做多.*手動.*展開分張/);
  assert.match(await text('#performanceAccounts'), /首次抽到 1 筆（來自 1 個交易日）/);
  const performanceCSV = await d.download('#performanceExport');
  assert.match(performanceCSV, /成本下限倍數/);
  assert.match(performanceCSV, /淨報酬率（%）/);
  if (d.screenshot) await d.screenshot('真實台股績效');
  await click('[data-page="settings"]');
  const backup = E.readBackup(await d.download('#jsonExport'), 'json');
  assert.deepEqual(E.readBackup(await d.download('#csvExport'), 'csv'), backup);
  const [trade] = backup.records;
  const [round] = backup.rounds;
  assert.equal(backup.records.length, 1);
  assert.deepEqual([trade.day, trade.entry, trade.legs[0].exit.price, trade.legs[0].exit.reason,
    trade.gross, trade.fee, trade.tax, trade.net, trade.riskBasis.version, trade.warmupRevealed],
  [sample.day, entry[1], exit[1], 'manual', gross, fee, tax, net, E.stockCostRiskVersion, false]);
  assert.equal(backup.settings.winRateWarning, 25);
  assert.equal(Date.parse(trade.entryAt), entry[0] * 60_000);
  assert.equal(Date.parse(trade.legs[0].exit.at), exit[0] * 60_000);
  const atEntryFee = Math.max(20, Math.round(entry[1] * 1000 * .001425 * .5));
  const minimumRisk = (atEntryFee * 2 + Math.floor(entry[1] * 1000 * .0015)) * costFloor;
  assert.ok(trade.risk >= minimumRisk);
  assert.ok(trade.riskBasis.costFloorDistance * 1000 >= minimumRisk);
  assert.ok(round.warmupSeen.length > 0);
  const exposed = new Set([round.day, ...round.warmupSeen.map(item => item.day)]);
  await click('[data-page="practice"]');
  await set('#symbol', '2317');
  await d.setRandom(.999);
  const fresh = marketData['2317'].slice(1).filter(item => !exposed.has(item.day));
  assert.match(await text('#drawRemaining'), new RegExp(`剩餘 ${fresh.length} 天`));
  await click('#draw');
  await click('#finish');
  await click('[data-page="settings"]');
  const next = E.readBackup(await d.download('#jsonExport'), 'json').rounds.at(-1);
  assert.equal(next.day, fresh.at(-1).day);
  assert.equal(next.warmupRevealed, false);
  assert.deepEqual(d.errors, []);
  console.log('真實台股交易 ' + JSON.stringify({ symbol: '2330', day: sample.day, source: sample.source,
    entryTime: E.clock(entry[0]), entry: entry[1], exitTime: E.clock(exit[0]), exit: exit[1],
    quantity: 1, gross, fee, tax, net, balance: capital + net, warmupDays: round.warmupSeen.map(item => item.day),
    freshDaysIn2317: fresh.length, nextDay: next.day }));
}

function mockLiveQuote(symbol, overrides = {}) {
  const base = marketData['2330'][0];
  const settlement = Number(base.rows[0][1]);
  const session = {
    ...base,
    id: `${symbol}-live`,
    source: `Yahoo Finance ${symbol}.TW`,
    dayTrade: null,
    shortAllowed: null,
    dayTradeSource: null,
    limits: {
      up: settlement * 1.1,
      down: settlement * 0.9,
      settlement,
      referenceDay: '2026-11-30',
      source: 'Yahoo 日線估算',
    },
    estimated: ['limits', 'dayTrade', 'shortAllowed', 'closeAuction'],
    ...overrides.session,
  };
  return {
    symbol,
    catalog: { label: overrides.label || `${symbol} 測試股`, etf: false, exchange: 'TWSE', yahoo: `${symbol}.TW` },
    sessions: overrides.sessions || [session],
    estimated: true,
    notes: ['漲跌停、當沖與先賣後買資格由 Yahoo 資料估算，未經官方核對。未核實的交易日依既有規則僅供回放。'],
  };
}

async function domDriver(random = .999, source = htmlSource, options = {}) {
  const workerDelayMs = options.workerDelayMs || 0;
  const { JSDOM, VirtualConsole } = require(path.join(tmp, 'test-node/node_modules/jsdom'));
  const errors = [];
  const downloads = new Map();
  const saved = new Map();
  const failFiles = options.failFiles || [];
  const workerQuotes = options.workerQuotes || {};
  const workerCalls = [];
  const fixedNow = options.fixedNow ? Date.parse(options.fixedNow) : null;
  for (const [key, value] of Object.entries(options.storage || {})) {
    saved.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  let randomValue = random;
  let dom;
  let captured;
  const load = async () => {
    dom?.window.close();
    workerCalls.length = 0;
    const console = new VirtualConsole();
    console.on('jsdomError', error => errors.push(error.message));
    dom = new JSDOM(source, {
      url: fileUrl, runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console,
      beforeParse(window) {
        window.Math.random = () => randomValue;
        if (Number.isFinite(fixedNow)) {
          const RealDate = window.Date;
          window.Date = class extends RealDate {
            constructor(...args) {
              if (args.length) return Reflect.construct(RealDate, args, new.target);
              return Reflect.construct(RealDate, [fixedNow], new.target);
            }
            static now() { return fixedNow; }
            static parse = RealDate.parse;
            static UTC = RealDate.UTC;
          };
        }
        Object.defineProperty(window, 'localStorage', {
          configurable: true,
          value: {
            getItem: k => saved.get(k) ?? null,
            setItem: (k, v) => saved.set(k, v),
            removeItem: k => saved.delete(k),
            clear: () => saved.clear(),
          },
        });
        for (const [prop, value] of [['clientWidth', 460], ['clientHeight', 350]]) {
          Object.defineProperty(window.HTMLElement.prototype, prop, {
            configurable: true, get: () => value,
          });
        }
        window.HTMLCanvasElement.prototype.getContext = () => ({
          setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
          stroke() {}, fillText() {}, fillRect() {}, setLineDash() {},
        });
        window.ResizeObserver = class { observe() {} };
        window.TextDecoder = TextDecoder;
        window.Blob = Blob;
        Object.defineProperty(window, 'crypto', {
          configurable: true,
          value: require('crypto').webcrypto,
        });
        window.URL.createObjectURL = blob => {
          const link = 'blob:' + downloads.size;
          downloads.set(link, blob);
          return link;
        };
        window.URL.revokeObjectURL = () => {};
        window.HTMLAnchorElement.prototype.click = function () { captured = downloads.get(this.href); };
        window.Response = Response;
        window.Blob = Blob;
        window.DecompressionStream = DecompressionStream;
        window.fetch = async (input, init) => {
          const url = new URL(String(input), fileUrl);
          if (/\/quote(?:\?|$)/.test(url.pathname + url.search) || url.hostname.includes('workers.dev')) {
            workerCalls.push({ href: url.href, symbol: url.searchParams.get('symbol'), init });
            if (workerDelayMs) await new Promise(resolve => setTimeout(resolve, workerDelayMs));
            const symbol = url.searchParams.get('symbol');
            const mock = Object.prototype.hasOwnProperty.call(workerQuotes, symbol)
              ? workerQuotes[symbol]
              : null;
            if (!mock || mock === 'error') {
              return new Response(JSON.stringify({ error: 'mocked' }), {
                status: 502, headers: { 'Content-Type': 'application/json' },
              });
            }
            return new Response(JSON.stringify(mock), {
              status: 200, headers: { 'Content-Type': 'application/json' },
            });
          }
          if (failFiles.some(name => url.pathname.includes(name) || String(input).includes(name))) {
            throw new TypeError('Failed to fetch');
          }
          if (url.protocol !== 'file:') return globalThis.fetch(url);
          url.search = '';
          url.hash = '';
          const file = fileURLToPath(url);
          if (!fs.existsSync(file)) return new Response('missing', { status: 404 });
          return new Response(fs.readFileSync(file), { status: 200 });
        };
      },
    });
    await settled();
  };
  const settled = async () => {
    for (let i = 0; i < 150; i++) {
      const body = dom?.window.document.body;
      if (body?.dataset.ready === '1' && body.dataset.busy !== '1') return;
      await sleep(40);
    }
    throw new Error('畫面尚未完成載入');
  };
  await load();
  const q = s => {
    const el = dom.window.document.querySelector(s);
    assert.ok(el, '找不到 ' + s);
    return el;
  };
  return {
    errors, click: async s => { q(s).click(); await settled(); },
    clickNow: s => q(s).click(),
    exists: async s => Boolean(dom.window.document.querySelector(s)),
    busy: () => dom.window.document.body.dataset.busy,
    text: s => q(s).textContent, hidden: s => q(s).hidden,
    coverageMismatch: symbol => {
      const row = [...dom.window.document.querySelectorAll('#coverage tr')]
        .find(item => item.children[0]?.textContent === symbol);
      assert.ok(row, '涵蓋表沒有 ' + symbol);
      return row.children[row.children.length - 2].textContent;
    },
    disabled: s => q(s).disabled,
    value: s => q(s).value,
    key: (s, key) => q(s).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })),
    attribute: (s, name) => q(s).getAttribute(name),
    set: async (s, value) => {
      const el = q(s);
      el.focus();
      if (typeof value === 'boolean') el.checked = value;
      else el.value = value;
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await settled();
    },
    download: async s => {
      captured = null;
      q(s).click();
      assert.ok(captured, '未觸發備份下載');
      return captured.text();
    },
    upload: async (s, name, value) => {
      const bytes = new TextEncoder().encode(value);
      const file = {
        name, size: bytes.length,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
      Object.defineProperty(q(s), 'files', { configurable: true, value: [file] });
      q(s).dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await settled();
    },
    peerWrite: () => {
      const raw = JSON.parse(saved.get(E.storageKey));
      raw.writer = 'test-peer';
      const newValue = JSON.stringify(raw);
      saved.set(E.storageKey, newValue);
      dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: E.storageKey, newValue }));
    },
    setRandom: value => { randomValue = value; },
    storage: saved,
    workerCalls,
    reload: load, close: () => dom?.window.close(),
  };
}

function seedTradeRecord(symbol, run = 'seed-active', extra = {}) {
  const stock = E.isStock(symbol);
  return {
    id: 'seed-trade', run, symbol, type: 'trade', method: '未填', reason: '未填',
    time: '09:01', period: 1, market: {},
    decisionAt: '2026-12-01T01:01:00.000Z',
    riskBasis: {
      version: stock ? E.stockRiskVersion : E.riskVersion,
      sampleDays: 3, median: 1, mode: 'manual', costFloor: 0,
    },
    limitsEstimated: false,
    ...extra,
  };
}

function seedActiveState(symbol, session, extra = {}) {
  const stockLike = /^\d{4,6}[A-Z]?$/.test(symbol);
  const settings = {
    ...E.defaults(), symbol,
    capital: { TWD: 3000000, USD: 100000, STOCK: 3000000 },
    start: stockLike ? 'stock' : (symbol === 'TX' ? 'day' : 'us'),
    ...extra.settings,
  };
  settings.capital = {
    TWD: 3000000, USD: 100000, STOCK: 3000000,
    ...settings.capital,
  };
  if (stockLike && !['stock', 'fixed'].includes(settings.start)) settings.start = 'stock';
  const active = {
    id: 'seed-active', symbol, key: session.id, contract: session.contract || '',
    index: 0, cursor: session.rows[0][0],
    position: null, shadows: [], pending: null, ended: false,
  };
  const rounds = [{
    id: 'seed-active', symbol, day: session.day, section: session.section,
    drawNumber: 1, played: 1, trades: 0, ended: false, revision: 1,
    crossRevealed: false, warmupRevealed: false,
  }];
  return {
    version: E.backupVersion, settings, records: extra.records || [], rounds, active, writer: 'tester',
  };
}

async function loadFailureKeepsActiveWorkflow() {
  const session = marketData['2330'][0];
  const state = seedActiveState('2330', session);
  const d = await domDriver(.999, htmlSource, {
    storage: { [E.storageKey]: JSON.stringify(state) },
    failFiles: ['2330.json.gz'],
  });
  try {
    assert.match(await d.text('#notice'), /行情暫時讀不到/);
    assert.match(await d.text('#runStatus'), /讀取失敗/);
    const saved = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(saved.active.id, 'seed-active');
    assert.equal(saved.active.key, state.active.key);
    assert.deepEqual(saved.settings.capital, { TWD: 3000000, USD: 100000, STOCK: 3000000 });
    assert.deepEqual(d.errors, []);
    console.log('讀取失敗：保留進行中回合、不寫入清空、提示稍後再試。');
  } finally {
    await d.close();
  }
}

async function retiredActivePromptWorkflow() {
  const session = {
    id: '1101-retired', day: '2026-12-01', section: '台股日盤', start: 0, end: 10, contract: '',
    source: 'legacy', rows: [[0, 10, 11, 9, 10, 1], [1, 10, 11, 9, 10, 1]],
  };
  const state = seedActiveState('1101', session, {
    settings: { atm: E.defaultATM('2330'), atmBook: { 1101: E.defaultATM('2330') } },
  });
  const d = await domDriver(.999, htmlSource, {
    storage: { [E.storageKey]: JSON.stringify(state) },
  });
  try {
    assert.match(await d.text('#notice'), /這檔已不在清單/);
    assert.match(await d.text('#runStatus'), /待結束/);
    assert.equal(JSON.parse(d.storage.get(E.storageKey)).active?.id, 'seed-active');
    await d.click('#finish');
    assert.equal(JSON.parse(d.storage.get(E.storageKey)).active, null);
    assert.match(await d.text('#notice'), /已結束本回合/);
    assert.deepEqual(d.errors, []);
    console.log('已移除清單：未完成回合提示「這檔已不在清單」，可由使用者結束。');
  } finally {
    await d.close();
  }
}

async function liveCatalogPersistenceWorkflow() {
  const catalog = { '1102': { label: '亞泥', etf: false, exchange: 'TWSE', yahoo: '1102.TW' } };
  const settings = {
    ...E.defaults(), symbol: '1102', start: 'stock', atm: E.defaultATM('2330'),
    atmBook: { 1102: E.defaultATM('2330') },
  };
  const state = {
    version: E.backupVersion, settings, records: [], rounds: [], active: null, writer: 'tester',
  };
  const d = await domDriver(.999, htmlSource, {
    storage: {
      [E.storageKey]: JSON.stringify(state),
      'manual-futures-practice.live-catalog.v1': JSON.stringify(catalog),
    },
  });
  try {
    assert.equal(await d.text('#ticker'), '1102');
    assert.match(await d.text('#productName'), /亞泥/);
    assert.deepEqual(d.errors, []);
    const backup = {
      version: E.backupVersion,
      settings: {
        ...E.defaults(), symbol: '1216', start: 'stock', atm: E.defaultATM('2330'),
        atmBook: { 1216: E.defaultATM('2330') },
      },
      records: [],
      rounds: [],
    };
    await d.click('[data-page="settings"]');
    await d.upload('#backupFile', 'backup.json', JSON.stringify(backup));
    assert.match(await d.text('#notice'), /已還原設定/);
    await d.click('[data-page="practice"]');
    assert.equal(await d.text('#ticker'), '1216');
    const live = JSON.parse(d.storage.get('manual-futures-practice.live-catalog.v1'));
    assert.equal(live['1216'].label, '1216');
    assert.deepEqual(d.errors, []);
    console.log('即時商品目錄：重整前先註冊，匯入未知代號備份也可讀取。');
  } finally {
    await d.close();
  }
}

async function liveActiveRoundKeepsWorkflow() {
  const session = {
    id: '1102-live', day: '2026-12-01', section: '台股日盤', start: 0, end: 10, contract: '',
    source: 'live', rows: [[0, 20, 21, 19, 20, 1], [1, 20, 21, 19, 20, 1]],
  };
  const state = seedActiveState('1102', session, {
    settings: { atm: E.defaultATM('2330'), atmBook: { 1102: E.defaultATM('2330') } },
  });
  const d = await domDriver(.999, htmlSource, {
    storage: {
      [E.storageKey]: JSON.stringify(state),
      'manual-futures-practice.live-catalog.v1': JSON.stringify({
        '1102': { label: '亞泥', etf: false, exchange: 'TWSE', yahoo: '1102.TW' },
      }),
    },
  });
  try {
    assert.equal(await d.text('#ticker'), '1102');
    assert.match(await d.text('#notice'), /目前沒有可用行情/);
    assert.match(await d.text('#runStatus'), /待結束/);
    assert.equal(JSON.parse(d.storage.get(E.storageKey)).active?.id, 'seed-active');
    await d.click('#finish');
    assert.equal(JSON.parse(d.storage.get(E.storageKey)).active, null);
    assert.deepEqual(d.errors, []);
    console.log('清單外代號：重新整理後保留進行中回合，可由使用者結束。');
  } finally {
    await d.close();
  }
}

async function searchWorkflow() {
  const d = await domDriver();
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    assert.equal(await d.hidden('#stockSearchWrap'), false);
    await d.set('#stockSearch', '台積');
    assert.match(await d.text('#stockMatches'), /2330 · /);
    await d.click('#stockMatches button');
    assert.equal(await d.text('#ticker'), '2330');
    await d.click('#draw');
    assert.match(await d.text('#dataHint'), /Yahoo Finance 2330/);
    await d.click('#finish');
    await d.set('#stockSearch', '1101');
    assert.match(await d.text('#stockMatches'), /即時載入 1101/);
    assert.deepEqual(d.errors, []);
    console.log('搜尋：名稱篩選、選取台積電，以及清單外代號顯示即時載入。');
  } finally {
    await d.close();
  }
}

async function freshOrderFeedbackWorkflow() {
  const d = await domDriver(.999, htmlSource, { storage: {} });
  try {
    await d.click('[data-page="settings"]');
    assert.equal(d.value('#capitalTWD'), '3000000');
    assert.equal(d.value('#capitalUSD'), '100000');
    assert.equal(d.value('#capitalSTOCK'), '3000000');
    const stored = JSON.parse(d.storage.get(E.storageKey));
    assert.deepEqual(stored.settings.capital, { TWD: 3000000, USD: 100000, STOCK: 3000000 });
    await d.click('[data-page="practice"]');
    await d.set('#market', 'futures');
    await d.set('#symbol', 'NQ');
    await d.click('#draw');
    assert.equal(d.value('#reason'), '');
    await d.click('#long');
    assert.match(await d.text('#orderState'), /進場待成交/);
    assert.match(await d.text('#orderFeedback'), /已送出買|下一根/);
    assert.match(await d.text('#orderFeedback'), /理由可事後補填/);
    assert.equal(await d.hidden('#pendingNext'), false);
    await d.click('#orderNext');
    assert.match(await d.text('#orderState'), /持多單/);
    assert.equal(await d.hidden('#positionActions'), false);
    assert.equal(await d.hidden('#flattenOne'), true);
    assert.equal(await d.hidden('#reasonEditor'), false);
    assert.match(await d.text('#position'), /目前理由：未填/);
    await d.click('#reasonChips button');
    assert.match(await d.text('#orderFeedback'), /已更新理由：突破/);
    assert.match(await d.text('#flatten'), /全部平倉/);
    assert.equal(await d.disabled('#flatten'), false);
    await d.click('#moveBreakeven');
    assert.match(await d.text('#orderFeedback'), /保本/);
    await d.click('#flatten');
    assert.match(await d.text('#orderState'), /平倉待成交/);
    assert.match(await d.text('#orderFeedback'), /平倉單已送出|下一根/);
    await d.click('#orderNext');
    assert.match(await d.text('#position'), /手動/);
    assert.equal(await d.hidden('#reasonEditor'), false);
    await d.click('[data-page="performance"]');
    assert.match(await d.text('#performanceTrades'), /突破/);
    await d.click('#performanceTrades [data-reason-chip="回測"]');
    const afterReport = JSON.parse(d.storage.get('manual-futures-practice.v1'));
    assert.equal(afterReport.records.filter(item => item.type === 'trade').at(-1).method, '回測');
    await d.click('[data-page="practice"]');
    assert.equal(d.value('#reason'), '');
    await d.click('#observe');
    assert.match(await d.text('#orderFeedback'), /觀望/);
    assert.equal(await d.hidden('#reasonEditor'), false);
    await d.click('[data-page="review"]');
    assert.match(await d.text('#reviewCards'), /回測/);
    assert.match(await d.text('#reviewCards'), /未填/);
    await d.click('#records [data-reason-chip="順勢"]');
    const afterReview = JSON.parse(d.storage.get('manual-futures-practice.v1'));
    assert.equal(afterReview.records.filter(item => item.type === 'observe').at(-1).reason, '順勢');
    assert.deepEqual(d.errors, []);
    console.log('全新使用者：無理由可下單、事後補理由、預設本金與平倉均通過。');
  } finally {
    await d.close();
  }
}

async function liveWorkerReplayWorkflow() {
  const quote = mockLiveQuote('1785', { label: '魚躍' });
  const d = await domDriver(.999, htmlSource, { workerQuotes: { 1785: quote } });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '1785');
    assert.match(await d.text('#stockMatches'), /即時載入 1785/);
    await d.click('#stockMatches button');
    assert.equal(d.workerCalls.length, 1);
    assert.equal(d.workerCalls[0].symbol, '1785');
    assert.match(d.workerCalls[0].href, /\/quote\?symbol=1785/);
    assert.equal(await d.text('#ticker'), '1785');
    assert.match(await d.text('#productName'), /魚躍/);
    await d.click('#draw');
    assert.match(await d.text('#dataHint'), /Yahoo Finance 1785/);
    assert.match(await d.text('#dataHint'), /漲跌停為估算（±10%）/);
    assert.equal(await d.disabled('#long'), false);
    assert.equal(await d.disabled('#short'), true);
    assert.match(await d.text('#planHint'), /漲跌停為估算（±10%）/);
    assert.match(await d.text('#planHint'), /當沖資格無資料，依台股預設開放現股當沖練習/);
    assert.match(await d.text('#planHint'), /先賣後買資格無資料/);
    const live = JSON.parse(d.storage.get('manual-futures-practice.live-catalog.v1'));
    assert.equal(live['1785'].label, '魚躍');
    assert.deepEqual(d.errors, []);
    console.log('清單外代號：估算漲跌停可現股當沖，先賣後買無資料暫不開放。');
  } finally {
    await d.close();
  }
}

async function liveWorkerOrder1101Workflow() {
  const quote = mockLiveQuote('1101', { label: '台泥' });
  const d = await domDriver(.999, htmlSource, { workerQuotes: { 1101: quote } });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '1101');
    assert.match(await d.text('#stockMatches'), /即時載入 1101/);
    await d.click('#stockMatches button');
    assert.equal(await d.text('#ticker'), '1101');
    assert.match(await d.text('#productName'), /台泥/);
    await d.click('[data-page="settings"]');
    await d.set('#atmAuto', false);
    await d.set('#stop0', '50');
    await d.set('#target0', '80');
    await d.click('#atmForm button[type="submit"]');
    await d.click('[data-page="practice"]');
    assert.equal(await d.text('#ticker'), '1101');
    await d.click('#draw');
    assert.match(await d.text('#dataHint'), /漲跌停為估算（±10%）/);
    assert.match(await d.text('#planHint'), /漲跌停為估算（±10%）：漲停 2570\.00 · 跌停 2110\.00/);
    assert.equal(await d.disabled('#long'), false);
    await d.click('#long');
    assert.match(await d.text('#orderState'), /進場待成交/);
    assert.match(await d.text('#orderFeedback'), /已送出買|下一根/);
    await d.click('#orderNext');
    assert.match(await d.text('#orderState'), /持多單/);
    assert.equal(await d.hidden('#positionActions'), false);
    assert.equal(await d.hidden('#flattenOne'), true);
    await d.click('#flatten');
    assert.match(await d.text('#orderState'), /平倉待成交/);
    assert.match(await d.text('#orderFeedback'), /平倉單已送出|下一根/);
    await d.click('#orderNext');
    assert.match(await d.text('#position'), /手動/);
    assert.match(await d.text('#orderFeedback'), /已平掉 1 張/);
    const saved = JSON.parse(d.storage.get(E.storageKey));
    const trades = saved.records.filter(item => item.type === 'trade' && item.symbol === '1101');
    assert.equal(trades.length, 1);
    assert.equal(trades[0].complete, true);
    assert.equal(trades[0].limitsEstimated, true);
    assert.equal(trades[0].legs[0].exit.reason, 'manual');
    assert.match(await d.text('#progressText'), /出手/);
    assert.deepEqual(d.errors, []);
    console.log('Worker 1101：輸入→下單→成交→平倉通過。');
  } finally {
    await d.close();
  }
}

async function liveWorkerReplayOnlyWorkflow() {
  const base = marketData['2330'][0];
  const settlement = Number(base.rows[0][1]);
  const band = E.stockLimits(settlement, E.productFor('2330', base.day));
  const spiked = base.rows.map((row, index) => index === 3
    ? [row[0], row[1], band.up + 1, row[3], row[4], row[5]]
    : row.slice());
  const exceed = mockLiveQuote('1785', {
    label: '魚躍',
    session: { ...base, id: '1785-exceed', source: 'Yahoo Finance 1785.TW',
      dayTrade: null, shortAllowed: null,
      limits: { up: settlement * 1.1, down: settlement * 0.9, settlement, source: 'Yahoo 日線估算' },
      estimated: ['limits', 'dayTrade', 'shortAllowed'], rows: spiked },
  });
  const leveraged = mockLiveQuote('00631L', { label: '元大台灣50正2', session: {
    ...base, id: '00631L-live', source: 'Yahoo Finance 00631L.TW', dayTrade: null, shortAllowed: null,
    limits: { up: settlement * 1.2, down: settlement * 0.8, settlement, source: 'Yahoo 日線估算' },
    estimated: ['limits', 'dayTrade', 'shortAllowed'],
  } });
  const d = await domDriver(.999, htmlSource, { workerQuotes: { 1785: exceed, '00631L': leveraged } });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '1785');
    await d.click('#stockMatches button');
    await d.click('#draw');
    assert.equal(await d.disabled('#long'), true);
    assert.match(await d.text('#planHint'), /超出估算漲跌停|僅供回放/);
    await d.click('#finish');
    await d.set('#stockSearch', '00631L');
    await d.click('#stockMatches button');
    await d.click('#draw');
    assert.equal(await d.disabled('#long'), true);
    assert.match(await d.text('#dataHint') + await d.text('#planHint'), /L／R|僅供回放|槓桿/);
    assert.deepEqual(d.errors, []);
    console.log('Worker：超出估算範圍與 L／R 標的僅供回放。');
  } finally {
    await d.close();
  }
}

async function incompleteTodayExcludedWorkflow() {
  const base = marketData['2330'][0];
  const settlement = Number(base.rows[0][1]);
  const cut = base.rows.filter(row => E.clock(row[0]) < '11:00');
  assert.ok(cut.length > 10);
  // 最後一根停在 13:20 的歷史日仍應可抽（不再用最後一根時間判斷）。
  const earlyClose = base.rows.filter(row => E.clock(row[0]) <= '13:20');
  assert.ok(earlyClose.length > 10);
  assert.ok(E.clock(earlyClose.at(-1)[0]) <= '13:20');
  const limits = { up: settlement * 1.1, down: settlement * 0.9, settlement, source: 'Yahoo 日線估算' };
  const morningToday = {
    ...base,
    id: '1785-morning',
    day: '2099-06-15',
    source: 'Yahoo Finance 1785.TW',
    dayTrade: null, shortAllowed: null, limits,
    estimated: ['limits', 'dayTrade', 'shortAllowed'],
    rows: cut, closeAuction: { available: false }, end: cut.at(-1)[0],
  };
  const earlyHistory = {
    ...base,
    id: '1785-early',
    day: '2099-06-14',
    source: 'Yahoo Finance 1785.TW',
    dayTrade: null, shortAllowed: null, limits,
    estimated: ['limits', 'dayTrade', 'shortAllowed'],
    rows: earlyClose, closeAuction: { available: false }, end: earlyClose.at(-1)[0],
  };
  // 台北 2099-06-15 10:00 → 抓取當天且未到 13:30，應排除 morningToday。
  const d = await domDriver(.999, htmlSource, {
    fixedNow: '2099-06-15T02:00:00.000Z',
    workerQuotes: {
      1785: mockLiveQuote('1785', { label: '魚躍', sessions: [morningToday, earlyHistory] }),
    },
  });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '1785');
    await d.click('#stockMatches button');
    await d.click('#draw');
    assert.match(await d.text('#runStatus'), /已暫停|播放中|最後一根/);
    const saved = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(saved.rounds.at(-1).day, '2099-06-14');
    assert.deepEqual(d.errors, []);
    console.log('早上載入／午後抽取：抓取當日略過；13:20 歷史日仍可抽。');
  } finally {
    await d.close();
  }
}

async function liveWorkerPersistRetryWorkflow() {
  const base = marketData['2330'];
  assert.ok(base.length >= 3);
  const sessions = base.slice(0, 3).map((item, index) => ({
    ...item,
    id: `1101-hist-${index}`,
    source: `Yahoo Finance 1101.TW`,
    dayTrade: null,
    shortAllowed: null,
    limits: {
      up: Number(item.rows[0][1]) * 1.1,
      down: Number(item.rows[0][1]) * 0.9,
      settlement: Number(item.rows[0][1]),
      source: 'Yahoo 日線估算',
    },
    estimated: ['limits', 'dayTrade', 'shortAllowed'],
  }));
  const quote = mockLiveQuote('1101', { label: '台泥', sessions });
  const d = await domDriver(.999, htmlSource, { workerQuotes: { 1101: quote } });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '1101');
    await d.click('#stockMatches button');
    await d.click('[data-page="settings"]');
    await d.set('#atmAuto', false);
    await d.set('#stop0', '50');
    await d.set('#target0', '80');
    await d.click('#atmForm button[type="submit"]');
    await d.click('[data-page="practice"]');
    await d.click('#draw');
    const beforeHint = await d.text('#planHint');
    assert.match(beforeHint, /歷史 \d+ 日|樣本/);
    assert.doesNotMatch(beforeHint, /同時刻歷史樣本不足|列入試用/);
    await d.click('#long');
    assert.match(await d.text('#orderState'), /進場待成交/);
    await d.click('#orderNext');
    assert.match(await d.text('#orderState'), /持多單/);
    const key = 'manual-futures-practice.active-session.v1.1101';
    assert.ok(d.storage.get(key));
    await d.reload();
    assert.equal(await d.text('#ticker'), '1101');
    assert.match(await d.text('#orderState'), /持多單/);
    assert.equal(await d.hidden('#retryQuote'), true);
    assert.ok(d.storage.get(key));
    // 結束後再抽一天：若重整只剩本機一天，歷史樣本會變 0 並標試用。
    await d.click('#finish');
    if (/平倉待成交/.test(await d.text('#orderState'))) await d.click('#orderNext');
    await d.click('#draw');
    const afterHint = await d.text('#planHint');
    assert.match(afterHint, /歷史 \d+ 日|樣本/);
    assert.doesNotMatch(afterHint, /同時刻歷史樣本不足|列入試用/);
    const saved = JSON.parse(d.storage.get(E.storageKey));
    const last = saved.records.filter(item => item.type === 'trade' && item.symbol === '1101').at(-1);
    assert.ok(last?.riskBasis?.sampleDays >= 1);
    assert.deepEqual(d.errors, []);
    console.log('Worker：重整後歷史樣本仍在，本機當日只覆蓋同 id。');
  } finally {
    await d.close();
  }
}

async function loadFailSwitchKeepsRecordWorkflow() {
  const session = marketData['2330'][0];
  const entryBar = session.rows[0];
  const lastBar = session.rows[Math.min(30, session.rows.length - 1)];
  const product = E.productFor('2330', session.day);
  const position = X.enter('2330', product, 1, entryBar,
    { unit: 'points', be: false, legs: [{ stop: 5, target: 10 }] },
    { slippage: 0, feeDiscount: 0.6, minimumFee: 0 },
    session.limits);
  assert.ok(position);
  position.record = seedTradeRecord('2330', 'seed-active', { id: 'seed-trade-fail' });
  const state = seedActiveState('2330', session, {
    settings: { capital: { TWD: 0, USD: 0, STOCK: 3000000 } },
  });
  state.active.index = session.rows.indexOf(lastBar);
  state.active.cursor = lastBar[0];
  state.active.lastBar = lastBar.slice();
  state.active.lastDay = session.day;
  state.active.lastLimits = session.limits;
  state.active.position = position;
  state.rounds[0].trades = 1;
  const d = await domDriver(.999, htmlSource, {
    storage: { [E.storageKey]: JSON.stringify(state) },
    failFiles: ['2330.json.gz'],
  });
  try {
    assert.match(await d.text('#runStatus'), /讀取失敗/);
    assert.match(await d.text('#notice'), /行情暫時讀不到|重新抓取/);
    assert.equal(await d.hidden('#retryQuote'), false);
    // 讀取失敗時改選商品應被鎖住，不可無聲清掉持倉。
    assert.equal(await d.disabled('#market'), true);
    assert.equal(await d.disabled('#symbol'), true);
    const before = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(before.active?.position?.record?.id, 'seed-trade-fail');
    await d.click('#finish');
    const saved = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(saved.active, null);
    const trades = saved.records.filter(item => item.type === 'trade' && item.symbol === '2330');
    assert.equal(trades.length, 1);
    assert.equal(trades[0].id, 'seed-trade-fail');
    assert.ok(trades[0].mark || trades[0].complete, '結束後持倉應留在紀錄');
    assert.deepEqual(d.errors, []);
    console.log('讀取失敗／改選：未結束回合先鎖住，結束後持倉仍在紀錄。');
  } finally {
    await d.close();
  }
}

async function abandonValuesLossWorkflow() {
  const product = { kind: 'stock', etf: false, tick: 0.01, decimals: 2, point: 1000, currency: 'TWD' };
  const entry = 100;
  const lastBar = [30_000_010, 96, 97, 95, 96, 1000];
  const position = X.enter('1785', product, 1, [30_000_000, entry, entry, entry, entry, 1000],
    { unit: 'points', be: false, legs: [{ stop: 5, target: 10 }] },
    { slippage: 0, feeDiscount: 0.6, minimumFee: 0 },
    { down: 90, up: 110 });
  assert.ok(position);
  position.record = seedTradeRecord('1785', 'seed-active', { limitsEstimated: true });
  const session = {
    id: '1785-abandon', day: '2026-12-02', section: '台股日盤', start: 30_000_000, end: 30_000_010,
    contract: '', source: 'Yahoo Finance 1785.TW',
    rows: [[30_000_000, entry, entry, entry, entry, 1000], lastBar],
    limits: { down: 90, up: 110, settlement: 100, source: 'Yahoo 日線估算' },
    estimated: ['limits', 'dayTrade', 'shortAllowed'],
  };
  const state = seedActiveState('1785', session, {
    settings: {
      atm: E.defaultATM('2330'), atmBook: { 1785: E.defaultATM('2330') },
      capital: { TWD: 0, USD: 0, STOCK: 3000000 },
    },
  });
  state.active.index = 1;
  state.active.cursor = lastBar[0];
  state.active.lastBar = lastBar;
  state.active.lastDay = session.day;
  state.active.lastLimits = { down: 90, up: 110 };
  state.active.position = position;
  state.rounds[0].trades = 1;
  // Worker 回錯誤 → 無行情，但 lastBar 仍可估值。
  const d = await domDriver(.999, htmlSource, {
    storage: {
      [E.storageKey]: JSON.stringify(state),
      'manual-futures-practice.live-catalog.v1': JSON.stringify({
        1785: { label: '魚躍', etf: false, exchange: 'TWSE', yahoo: '1785.TW' },
      }),
    },
    workerQuotes: { 1785: 'error' },
  });
  try {
    assert.match(await d.text('#runStatus'), /待結束|讀取失敗/);
    assert.equal(await d.hidden('#retryQuote'), false);
    assert.equal(await d.disabled('#finish'), false);
    await d.click('#finish');
    const saved = JSON.parse(d.storage.get(E.storageKey));
    const trades = saved.records.filter(item => item.type === 'trade' && item.symbol === '1785');
    assert.equal(trades.length, 1);
    assert.ok(trades[0].mark, '應有鎖死／結束估值');
    assert.ok(trades[0].mark.net < 0);
    assert.equal(trades[0].complete, false);
    E.registerStocks({ 1785: { label: '魚躍', etf: false } });
    const report = build(saved.records, saved.settings.capital);
    const stock = report.accounts.STOCK;
    assert.ok(stock.balance < stock.capital, '虧損估值應計入餘額');
    await d.click('[data-page="performance"]');
    assert.match(await d.text('#performanceAccounts'), /餘額|期初|台股/);
    assert.match(await d.text('#performanceTrades') + await d.text('#performanceAccounts'),
      /鎖死|估值|1785/);
    assert.deepEqual(d.errors, []);
    console.log('抓不到行情結束：虧損估值仍記入紀錄／餘額。');
  } finally {
    await d.close();
  }
}

async function morningLoadAfternoonDrawWorkflow() {
  // 早上載入／抓取當日略過；13:20 歷史日仍可抽。
  await incompleteTodayExcludedWorkflow();
}

async function abandonFuturesValuesWorkflow(symbol) {
  const session = marketData[symbol][0];
  const entryBar = session.rows[0];
  const lastBar = session.rows[Math.min(20, session.rows.length - 1)].slice();
  // 製造相對進場價下跌／不利，方便驗證估值虧損。
  const entryPx = Number(entryBar[1]);
  lastBar[1] = entryPx * 0.99;
  lastBar[2] = entryPx * 0.99;
  lastBar[3] = entryPx * 0.98;
  lastBar[4] = entryPx * 0.985;
  const product = E.products[symbol];
  const limits = session.limits || null;
  const position = X.enter(symbol, product, 1, entryBar,
    { unit: 'points', be: false, legs: [{ stop: 20, target: 40 }] },
    symbol === 'TX' ? { slippage: 0, fee: 0 } : { slippage: 0, fee: 0 },
    limits);
  assert.ok(position, `${symbol} 進場失敗`);
  position.record = seedTradeRecord(symbol);
  const state = seedActiveState(symbol, session, {
    settings: {
      capital: { TWD: 3000000, USD: 100000, STOCK: 3000000 },
      start: symbol === 'TX' ? 'day' : 'us',
      atm: E.defaultATM(symbol),
      atmBook: { [symbol]: E.defaultATM(symbol) },
    },
  });
  state.active.index = Math.min(20, session.rows.length - 1);
  state.active.cursor = lastBar[0];
  state.active.lastBar = lastBar;
  state.active.lastDay = session.day;
  state.active.lastLimits = limits;
  state.active.position = position;
  state.rounds[0].trades = 1;
  const failName = `${symbol}.json.gz`;
  const d = await domDriver(.999, htmlSource, {
    storage: { [E.storageKey]: JSON.stringify(state) },
    failFiles: [failName],
  });
  try {
    assert.match(await d.text('#runStatus'), /讀取失敗|待結束/);
    assert.equal(await d.disabled('#finish'), false);
    await d.click('#finish');
    assert.match(await d.text('#notice'), /未平倉已按最後可得價估值|已結束本回合/);
    let saved = JSON.parse(d.storage.get(E.storageKey));
    const trades = saved.records.filter(item => item.type === 'trade' && item.symbol === symbol);
    assert.equal(trades.length, 1);
    assert.ok(trades[0].mark, `${symbol} 應有強制估值`);
    assert.ok(trades[0].mark.net < 0);
    assert.equal(trades[0].drawNumber, 1);
    assert.equal(typeof trades[0].crossRevealed, 'boolean');
    assert.equal(typeof trades[0].warmupRevealed, 'boolean');
    const backup = E.readBackup(JSON.stringify({
      version: E.backupVersion, settings: saved.settings, records: saved.records, rounds: saved.rounds,
    }), 'json');
    assert.equal(backup.records.length, saved.records.length);
    const accountKey = E.accountKey(product);
    const report = build(saved.records, saved.settings.capital);
    assert.ok(report.accounts[accountKey].balance < report.accounts[accountKey].capital);
    await d.reload();
    saved = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(saved.records.filter(item => item.symbol === symbol && item.mark).length, 1);
    assert.doesNotMatch(await d.text('#notice'), /原回合行情已更新/);
    assert.deepEqual(d.errors, []);
    console.log(`${symbol}：讀取失敗結束後估值入帳，重整後紀錄仍在且可 readBackup。`);
  } finally {
    await d.close();
  }
}

async function raisedStopSurvivesPartialFlattenWorkflow() {
  const session = marketData.NQ[0];
  const entryBar = session.rows[0];
  const product = E.products.NQ;
  const position = X.enter('NQ', product, 1, entryBar,
    { unit: 'points', be: true, legs: [{ stop: 2, target: 4 }, { stop: 3, target: 6 }, { stop: 4, target: 8 }] },
    { slippage: 0, fee: 0 });
  assert.ok(position);
  // 自製兩根續航 K 棒：先停利一口並保本，再在高位拉高停損後平一口。
  const tick = product.tick;
  const hit = [entryBar[0] + 1, position.entry, position.legs[0].target + tick,
    position.entry + tick, position.legs[0].target + tick, 1000];
  X.advance(position, hit);
  assert.equal(position.legs[0].exit?.reason, 'target');
  assert.ok(position.legs.filter(leg => !leg.exit).length >= 2);
  const raised = position.entry + 2 * tick;
  for (const branch of [position, position.alternate]) {
    for (const leg of branch.legs) {
      if (leg.exit) continue;
      leg.stop = raised;
      leg.target = position.entry + 100;
      leg.pendingExit = null;
    }
  }
  const hold = [entryBar[0] + 2, raised + tick, raised + 3 * tick, raised + tick, raised + 2 * tick, 1000];
  const tail = [entryBar[0] + 3, raised + tick, raised + 2 * tick, raised + tick, raised + tick, 1000];
  const customSession = {
    ...session,
    id: 'nq-be-test',
    rows: [entryBar, hit, hold, tail],
    start: entryBar[0],
    end: tail[0],
  };
  position.record = seedTradeRecord('NQ');
  const state = seedActiveState('NQ', customSession, {
    settings: {
      capital: { TWD: 3000000, USD: 100000, STOCK: 0 },
      start: 'us', atm: { ...E.defaultATM('NQ'), be: true, auto: false,
        legs: [{ stop: 2, target: 4 }, { stop: 3, target: 6 }, { stop: 4, target: 8 }] },
      atmBook: {},
    },
  });
  state.settings.atmBook.NQ = state.settings.atm;
  state.active.index = 1;
  state.active.cursor = hit[0];
  state.active.lastBar = hit.slice();
  state.active.lastDay = customSession.day;
  state.active.position = position;
  state.rounds[0].trades = 1;
  // 用 custom CSV 槽覆寫 NQ 行情，避免載入真實大波段。
  const d = await domDriver(.999, htmlSource, {
    storage: {
      [E.storageKey]: JSON.stringify(state),
      'manual-futures-practice.csv.v1': JSON.stringify({ NQ: [customSession] }),
    },
  });
  try {
    assert.match(await d.text('#orderState'), /持多單/);
    assert.equal(await d.hidden('#flattenOne'), false);
    await d.click('#flattenOne');
    assert.match(await d.text('#orderState'), /平倉待成交/);
    await d.click('#orderNext');
    const saved = JSON.parse(d.storage.get(E.storageKey));
    const pos = saved.active?.position;
    assert.ok(pos, `應仍有持倉；orderState=${await d.text('#orderState')} notice=${await d.text('#notice')}`);
    const openStops = pos.legs.filter(leg => !leg.exit).map(leg => leg.stop);
    assert.ok(openStops.length >= 1, '應仍有未平倉口');
    assert.ok(openStops.every(stop => stop === raised), '拉高後的停損不應被改回進場價');
    assert.deepEqual(d.errors, []);
    console.log('三口停利一口後拉高停損，再平一口：停損維持拉高值。');
  } finally {
    await d.close();
  }
}

async function endedRoundReloadQuietWorkflow() {
  const session = marketData.NQ[0];
  const state = seedActiveState('NQ', session, {
    settings: { start: 'us', capital: { TWD: 0, USD: 100000, STOCK: 0 } },
  });
  state.active.ended = true;
  state.rounds[0].ended = true;
  state.rounds[0].early = false;
  const d = await domDriver(.999, htmlSource, {
    storage: { [E.storageKey]: JSON.stringify(state) },
  });
  try {
    assert.doesNotMatch(await d.text('#notice'), /原回合行情已更新|沒有可用行情/);
    assert.deepEqual(d.errors, []);
    const saved = JSON.parse(d.storage.get(E.storageKey));
    assert.equal(saved.active?.ended, true);
    console.log('回合結束後重新整理：不出現錯誤警告。');
  } finally {
    await d.close();
  }
}

async function liveWorkerDrawRaceWorkflow() {
  const quote = mockLiveQuote('1785', { label: '魚躍' });
  const d = await domDriver(.999, htmlSource, { workerQuotes: { 1785: quote }, workerDelayMs: 80 });
  try {
    await d.click('[data-page="practice"]');
    await d.set('#market', 'stock');
    await d.set('#stockSearch', '2330');
    await d.click('#stockMatches button');
    await d.set('#stockSearch', '1785');
    d.clickNow('#stockMatches button');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(d.busy(), '1');
    assert.equal(await d.disabled('#draw'), true);
    d.clickNow('#draw');
    for (let i = 0; i < 40 && (await d.text('#ticker')) !== '1785'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await d.text('#ticker'), '1785');
    assert.equal(await d.disabled('#draw'), false);
    const saved = JSON.parse(d.storage.get('manual-futures-practice.v1') || '{}');
    assert.equal(saved.active, null);
    assert.equal((saved.rounds || []).some(round => !round.ended), false);
    await d.click('#draw');
    assert.equal(await d.disabled('#finish'), false);
    const after = JSON.parse(d.storage.get('manual-futures-practice.v1') || '{}');
    assert.equal(after.active != null, true);
    assert.equal(after.rounds.at(-1).symbol, '1785');
    assert.deepEqual(d.errors, []);
    console.log('Worker 載入期間：開始練習不會留下未結束回合，完成後可對新代號抽題。');
  } finally {
    await d.close();
  }
}

async function isolatedDataWorkflow() {
  const real = marketData['2330'].at(-1);
  const sourceOpen = real.openCheck?.sourceOpen ?? real.rows[0][1];
  const officialOpen = sourceOpen + 5;
  const openCheck = { ...real.openCheck, status: 'mismatch', officialOpen };
  const source = htmlSource.replace(/(<script id="market-data" type="application\/json">)[^<]*(<\/script>)/,
    (_, start, end) => start + JSON.stringify({ '2330': [{ ...real, openCheck }] }) + end);
  const d = await domDriver(.999, source);
  try {
    await d.set('#market', 'stock');
    await d.set('#symbol', '2330');
    assert.match(await d.text('#drawRemaining'), /剩餘 0 天/);
    await d.click('#draw');
    assert.match(await d.text('#planHint'), new RegExp(
      `開盤價與官方不符（來源 ${sourceOpen.toFixed(2)} 元，官方 ${officialOpen.toFixed(2)} 元）`));
    assert.match(await d.text('#planHint'), /歷史樣本不足/);
    await d.click('[data-page="settings"]');
    assert.equal(d.coverageMismatch('2330'), '1');
    assert.deepEqual(d.errors, []);
    console.log('DOM 開盤差異：練習提示與涵蓋計數一致，零歷史日期僅供一般抽取。');
    await d.click('[data-page="practice"]');
    await d.click('#finish');
    await d.set('#market', 'futures');
    await txTrialWorkflow(d);
  } finally { await d.close(); }
}

async function txLimitWorkflow() {
  const tx = marketData.TX;
  for (const entryBlocked of [true, false]) {
    const settings = { ...E.defaults(), start: entryBlocked ? 'fixed' : 'day', fixed: '12:00' };
    const candidates = tx.filter(session => {
      const index = E.startingIndex(session, settings);
      return index >= 0 && E.practicePlan(E.defaultATM('TX'), E.products.TX, tx, session, index, 'TX').sampleDays > 0;
    });
    const selected = candidates.findIndex(session => session.day === '2026-11-24');
    assert.ok(selected >= 0, '缺少真實 TX 日限案例');
    const session = candidates[selected];
    assert.equal(session.limits.up, 40324);
    assert.equal(session.limits.settlement, 36659);
    const d = await domDriver((selected + .5) / candidates.length);
    try {
      await d.set('#symbol', 'TX');
      await d.set('#start', settings.start);
      if (entryBlocked) await d.set('#fixed', settings.fixed);
      await d.click('[data-page="settings"]');
      await d.set('#capitalTWD', '500000');
      await d.click('#capitalForm button[type="submit"]');
      await d.set('#atmUnit', 'points');
      await d.set('#atmAuto', false);
      await d.set('#stop0', '1000');
      await d.set('#target0', '1000');
      await d.click('#atmForm button[type="submit"]');
      await d.click('[data-page="practice"]');
      await d.click('#draw');
      await d.set('#reason', '驗算 2026 年真實 TX 日盤漲停。');
      await d.click(entryBlocked ? '#long' : '#short');
      await d.click('#next');
      if (entryBlocked) {
        assert.match(await d.text('#notice'), /漲跌停未成交/);
        await d.reload();
      } else {
        assert.match(await d.text('#orderState'), /持空單/);
        const start = E.startingIndex(session, settings);
        for (let index = start + 2; index < session.rows.length; index++) await d.click('#next');
        assert.match(await d.text('#position'), /鎖死估值/);
      }
      await d.click('#finish');
      await d.click('[data-page="review"]');
      if (entryBlocked) assert.match(await d.text('#roundRecords'), /漲跌停未成交 1 筆/);
      await d.click('[data-page="settings"]');
      const backup = E.readBackup(await d.download('#jsonExport'), 'json');
      assert.equal(backup.rounds[0].day, '2026-11-24');
      if (entryBlocked) {
        assert.equal(backup.rounds[0].trades, 0);
        assert.equal(backup.rounds[0].cancelledEntries[0].outcome, '漲跌停未成交');
        assert.equal(backup.records.length, 0);
        console.log('真實 TX 11/24：漲停 40,324，進場委託未成交，重開後仍可查。');
      } else {
        const [trade] = backup.records;
        assert.equal(trade.entry, 40028);
        assert.equal(trade.legs[0].exit, null);
        assert.equal(trade.mark.net, -59521);
        assert.equal(trade.excursions.mae.money, 59200);
        const account = build(backup.records, backup.settings.capital).accounts.TWD;
        assert.equal(account.balance, 440479);
        assert.deepEqual(account.curve.map(point => [point.balance, point.estimated]), [[500000, false], [440479, true]]);
        await d.click('[data-page="performance"]');
        assert.match(await d.text('#performanceAccounts'), /含鎖死估值 1 筆.*期末 440,479/);
        assert.match(await d.text('#performanceTrades'), /鎖死未平倉（估值）.*440,479/);
        assert.match(await d.download('#performanceExport'), /鎖死未平倉（估值）.*-59521/);
        console.log('真實 TX 11/24：空單 40,028，估值 40,324，含費稅淨損 -59,521 TWD，期末 440,479 TWD。');
      }
      assert.deepEqual(d.errors, []);
    } finally {
      d.close();
    }
  }
}

async function browserDriver() {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE ||
    '/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/playwright');
  const bundled = path.join(tmp, 'headless/chrome-headless-shell-mac-arm64/chrome-headless-shell');
  const binaries = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    bundled,
  ].filter(bin => fs.existsSync(bin));
  let context;
  for (const executablePath of binaries) {
    try {
      context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(tmp, 'workflow-browser-')), {
        executablePath, chromiumSandbox: true, headless: true, timeout: 8000, offline: true,
        acceptDownloads: true, downloadsPath: tmp, viewport: { width: 1440, height: 900 },
        env: { PATH: process.env.PATH, TMPDIR: tmp, TZ: 'Asia/Taipei' },
        args: ['--disable-crash-reporter', '--disable-breakpad', '--disable-component-update',
          '--disable-background-networking', '--use-mock-keychain'],
      });
      console.log('已啟動', path.basename(executablePath));
      break;
    } catch (error) {
      const summary = String(error.message).split('\n').filter(line => /SIG|process did exit|EPERM|Timeout/.test(line));
      console.log(path.basename(executablePath) + '：' + (summary.join(' ') || error.message.split('\n')[0]));
    }
  }
  if (!context) return null;
  const page = context.pages()[0] || await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) errors.push('外部請求 ' + request.url()); });
  await page.addInitScript(() => {
    Math.random = () => (typeof window.__workflowRandom === 'number' ? window.__workflowRandom : .999);
  });
  await page.goto(fileUrl);
  const q = s => page.locator(s).first();
  return {
    errors, click: s => q(s).click({ timeout: 3000 }), text: s => q(s).textContent(),
    key: (s, key) => q(s).press(key),
    exists: s => page.locator(s).count().then(n => n > 0),
    attribute: (s, name) => q(s).getAttribute(name), hidden: s => q(s).isHidden(), disabled: s => q(s).isDisabled(),
    set: async (s, value) => {
      const locator = q(s);
      if (typeof value === 'boolean') await locator.setChecked(value);
      else if (await locator.evaluate(el => el.tagName === 'SELECT')) await locator.selectOption(value);
      else await locator.fill(value);
    },
    upload: (s, name, value) => q(s).setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(value) }),
    download: async s => {
      const [file] = await Promise.all([page.waitForEvent('download', { timeout: 3000 }), q(s).click()]);
      const parts = [];
      for await (const bytes of await file.createReadStream()) parts.push(bytes);
      return Buffer.concat(parts).toString('utf8');
    },
    screenshot: (name = '雙圖練習畫面') => page.screenshot({ path: path.join(tmp, `階段3_第二輪_${name}.png`) }),
    checkCostLayout: async () => {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await page.evaluate(() => {
          const preview = document.querySelector('#costPreview');
          const panel = preview.closest('aside');
          const buy = document.querySelector('#long');
          return preview.scrollWidth <= preview.clientWidth && panel.scrollWidth <= panel.clientWidth &&
            preview.getBoundingClientRect().bottom <= buy.getBoundingClientRect().top;
        }), `成本預覽超出下單面板或按鈕上方版面（${width}px）`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    },
    setRandom: value => page.evaluate(random => {
      window.__workflowRandom = random;
      Math.random = () => random;
    }, value),
    peerWrite: () => page.evaluate(key => {
      const raw = JSON.parse(localStorage.getItem(key));
      raw.writer = 'test-peer';
      const newValue = JSON.stringify(raw);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    }, E.storageKey),
    reload: () => page.reload(), close: () => context.close(),
    mobile: async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    },
  };
}

(async () => {
  const browser = process.argv.includes('--browser');
  const open = browser ? browserDriver : domDriver;
  const only = process.env.WORKFLOW_ONLY;
  if (only) {
    const selected = {
      search: searchWorkflow,
      loadfail: loadFailureKeepsActiveWorkflow,
      retired: retiredActivePromptWorkflow,
      live: liveCatalogPersistenceWorkflow,
      worker: liveWorkerReplayWorkflow,
      worker1101: liveWorkerOrder1101Workflow,
      workerReplay: liveWorkerReplayOnlyWorkflow,
      workerPersist: liveWorkerPersistRetryWorkflow,
      incompleteToday: incompleteTodayExcludedWorkflow,
      morningAfternoon: morningLoadAfternoonDrawWorkflow,
      loadFailSwitch: loadFailSwitchKeepsRecordWorkflow,
      abandonValue: abandonValuesLossWorkflow,
      abandonNQ: () => abandonFuturesValuesWorkflow('NQ'),
      abandonTX: () => abandonFuturesValuesWorkflow('TX'),
      raisedStop: raisedStopSurvivesPartialFlattenWorkflow,
      endedReload: endedRoundReloadQuietWorkflow,
      order: freshOrderFeedbackWorkflow,
    }[only];
    if (!selected) throw new Error('未知 WORKFLOW_ONLY=' + only);
    await selected();
    return;
  }
  for (const scenario of [realStockTrade, workflow]) {
    const driver = await open();
    if (!driver) { process.exitCode = 2; return; }
    try { await scenario(driver); }
    finally { await driver.close(); }
  }
  if (browser) console.log('無頭瀏覽器：完整練習、備份、CSV、重新開啟與手機寬度通過。');
  else {
    await searchWorkflow();
    await freshOrderFeedbackWorkflow();
    await liveWorkerReplayWorkflow();
    await liveWorkerOrder1101Workflow();
    await liveWorkerReplayOnlyWorkflow();
    await liveWorkerPersistRetryWorkflow();
    await morningLoadAfternoonDrawWorkflow();
    await loadFailSwitchKeepsRecordWorkflow();
    await abandonValuesLossWorkflow();
    await abandonFuturesValuesWorkflow('NQ');
    await abandonFuturesValuesWorkflow('TX');
    await raisedStopSurvivesPartialFlattenWorkflow();
    await endedRoundReloadQuietWorkflow();
    await liveWorkerDrawRaceWorkflow();

    await loadFailureKeepsActiveWorkflow();
    await retiredActivePromptWorkflow();
    await liveCatalogPersistenceWorkflow();
    await liveActiveRoundKeepsWorkflow();
    await txLimitWorkflow();
    await isolatedDataWorkflow();
    console.log('DOM 整合測試：設定、雙圖、練習、績效、鎖死估值、備份、CSV 與重新開啟通過。');
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
