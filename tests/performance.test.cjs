const { test } = require('node:test');
const assert = require('node:assert/strict');
const Performance = require('../src/performance.js');
const { products, riskVersion, stockRiskVersion, stockCostRiskVersion, costRiskVersion, registerStocks } = require('../src/engine.js');

registerStocks({ '2330': { label: '台積電', etf: false }, '2317': { label: '鴻海', etf: false } });

function trade(id, symbol, gross, net, extra = {}) {
  const quantity = extra.quantity ?? 1;
  const point = products[symbol].point;
  return {
    id, symbol, type: 'trade', method: '突破', reason: '練習', direction: 1, day: '2026-12-28',
    riskBasis: { version: 'stage2-1', sampleDays: 5, median: 10 },
    bookedAt: '2026-12-31T01:00:00.000Z', entry: 100, entryAt: '2026-12-28T13:00:00.000Z',
    exitAt: '2026-12-28T13:03:00.000Z', quantity, complete: true, gross, net, cost: gross - net,
    legs: Array.from({ length: quantity }, () => ({
      entry: 100, exit: { reason: 'manual', price: 100 + gross / quantity / point,
        points: gross / quantity / point, gross: gross / quantity, net: net / quantity,
        cost: (gross - net) / quantity, at: '2026-12-28T13:03:00.000Z' },
    })), ...extra,
  };
}

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, [actual, expected].join(' ≠ '));

function csvObjects(csv) {
  const [header, ...lines] = csv.slice(1).trimEnd().split('\r\n')
    .map(line => line.slice(1, -1).split('","'));
  return lines.map(line => Object.fromEntries(header.map((key, index) => [key, line[index]])));
}

test('本金與期末餘額按練習順序及幣別分開，篩選不重算整體帳本', () => {
  const rows = [
    trade('usdNext', 'ES', 10, 8, { bookedAt: '2026-12-31T01:10:00.000Z', day: '2026-12-21' }),
    trade('twd', 'TX', 100, 90),
    trade('usdFirst', 'NQ', 50, 40, { bookedAt: '2026-12-31T01:03:00.000Z', gross: null, net: null }),
  ];
  const report = Performance.build(rows, { USD: 1_000, TWD: 5_000 }, { symbol: 'ES' });
  assert.deepEqual(report.rows.map(row => [row.record.id, row.balance]), [['usdNext', 1048]]);
  assert.deepEqual(report.accounts.USD.curve.map(point => [point.id, point.balance]), [
    [null, 1000], ['usdFirst', 1040], ['usdNext', 1048],
  ]);
  assert.equal(report.accounts.USD.total, 48);
  near(report.accounts.USD.returnRate, 0.048);
  assert.equal(report.accounts.TWD.balance, 5090);
  assert.equal(Performance.accountBalance(rows, { USD: 1_000, TWD: 5_000 }, 'USD'), 1048);
  const withoutCapital = Performance.build([trade('zero', 'ES', -10, -20)]);
  assert.equal(withoutCapital.accounts.USD.balance, -20);
  assert.equal(withoutCapital.accounts.USD.returnRate, null);
});

test('毛淨各自分類，勝敗平共用全樣本分母，平均虧損用正值且點數限同商品', () => {
  const records = [
    trade('profit', 'NQ', 80, 60),
    trade('loss', 'NQ', -15, -20),
    trade('flat', 'NQ', 10, 0),
    trade('turned', 'NQ', 5, -10, { method: '反轉' }),
    trade('es', 'ES', 30, 26),
  ];
  const report = Performance.build(records);
  assert.equal(report.groups.find(group => group.kind === 'currency' && group.currency === 'USD').net.points, null);
  const nq = report.groups.find(group => group.kind === 'product' && group.symbol === 'NQ');
  const stats = nq.net.money;
  assert.deepEqual([stats.n, stats.wins, stats.losses, stats.flats, stats.avgWin, stats.avgLoss, stats.total],
    [4, 1, 2, 1, 60, 15, 30]);
  near(stats.winRate, 0.25);
  near(stats.lossRate, 0.5);
  near(stats.expectancy, stats.winRate * stats.avgWin - stats.lossRate * stats.avgLoss);
  near(stats.payoff, 4);
  near(stats.breakEven, 0.2);
  near(stats.breakEvenIncludingFlats, 0.15);
  near(nq.net.points.expectancy, 0.375);
  assert.deepEqual([nq.gross.money.wins, nq.gross.money.losses, nq.gross.money.flats], [3, 1, 0]);
  const filtered = Performance.build(records, {}, { method: '反轉' });
  assert.deepEqual(filtered.rows.map(row => row.record.id), ['turned']);
  assert.equal(filtered.groups.find(group => group.kind === 'method').net.money.expectancy, -10);
  const empty = report.groups.find(group => group.currency === 'TWD');
  assert.equal(empty.net.money.expectancy, null);
});

test('分口先手動平再停損結案只計一筆，期望值不重複', () => {
  const record = trade('partial', 'NQ', -100, -110, {
    quantity: 2, netR: -1.25,
    legs: [
      { entry: 100, exit: { reason: 'manual', price: 101, points: 1, gross: 20, net: 15, cost: 5,
        at: '2026-12-28T13:01:00.000Z' } },
      { entry: 100, exit: { reason: 'stop', price: 94, points: -6, gross: -120, net: -125, cost: 5,
        at: '2026-12-28T13:02:00.000Z' } },
    ],
  });
  const report = Performance.build([record], { USD: 1_000 });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].settled, true);
  assert.deepEqual([report.rows[0].gross, report.rows[0].net], [-100, -110]);
  assert.deepEqual(report.rows[0].legs.map(leg => [leg.gross, leg.net, leg.exitReason || leg.leg.exit.reason]),
    [[20, 15, 'manual'], [-120, -125, 'stop']]);
  assert.equal(report.accounts.USD.balance, 890);
  const nq = report.groups.find(group => group.kind === 'product' && group.symbol === 'NQ');
  assert.equal(nq.net.money.n, 1);
  assert.equal(nq.net.money.expectancy, -110);
});

test('不同停損版本的期望值分開，正式損益仍入同一份幣別帳本', () => {
  const old = trade('old', 'NQ', 50, 40, { netR: 2 });
  const current = trade('current', 'NQ', -10, -20, {
    netR: -1, riskBasis: { version: riskVersion, sampleDays: 3, historicalBackfillDays: 1 },
  });
  const records = [old, current];
  for (const [version, profit, r] of [['', -20, -1], ['stage2-1', 40, 2]]) {
    const report = Performance.build(records, { USD: 1000 }, { version });
    const group = report.groups.find(row => row.kind === 'currency' && row.currency === 'USD');
    assert.equal(group.net.money.n, 1);
    assert.equal(group.net.money.expectancy, profit);
    assert.equal(group.rExpectancy.conservative.mean, r);
    assert.equal(report.accounts.USD.balance, 1020);
    assert.equal(report.rows.length, 2);
  }
});

test('鎖死估值保留未成交分口並入權益，毛淨與分支對照都有對應樣本', () => {
  const live = trade('locked', 'TX', 0, 0, {
    entry: 40_000, complete: false, gross: null, net: null, exitAt: null, quantity: 2,
    legs: [
      { entry: 40_000, entryFee: 10, entryTax: 160,
        exit: { reason: 'target', price: 39_990, gross: 2000, net: 1660, cost: 340 } },
      { entry: 40_000, entryFee: 10, entryTax: 160, pendingExit: 'stop', exit: null },
    ],
    mark: { at: '2026-12-28T05:45:00.000Z', price: 40_050, quantity: 1,
      gross: -8000, net: -8680, cost: 680, estimatedExitFee: 10, estimatedExitTax: 160 },
    direction: -1, ambiguous: true,
  });
  live.alternate = trade('alternative', 'TX', 2000, 1660);
  const pending = trade('unsettled', 'TX', 0, 0, {
    complete: false, gross: null, net: null, exitAt: null, legs: [{ exit: null }],
  });
  const records = [live, pending,
    trade('earlier-rule', 'TX', 2000, 1800, { riskBasis: { version: 'stage1-r2' } }),
    trade('main-only', 'TX', 4000, 3650, { alternate: pending }),
  ];
  const report = Performance.build(records, { TWD: 10_000 });
  const [first, unresolved, old] = report.rows;
  assert.equal(first.estimated, true);
  assert.equal(first.exitAt, '2026-12-28T05:45:00.000Z');
  assert.equal(first.exitPrice, 40020);
  assert.equal(first.balance, 1320);
  assert.equal(first.legs[1].leg.exit, null);
  assert.deepEqual([first.legs[1].gross, first.legs[1].net], [-10_000, -10_340]);
  assert.equal(unresolved.balance, null);
  assert.equal(old.formal, false);
  assert.equal(report.accounts.TWD.balance, 4970);
  assert.equal(Performance.accountBalance(records, { TWD: 10_000 }, 'TWD'), 4970);
  assert.equal(report.accounts.TWD.estimatedCount, 1);
  const tx = report.groups.find(group => group.kind === 'product' && group.symbol === 'TX');
  assert.equal(tx.net.money.n, 2);
  assert.equal(tx.alternate.net.money.n, 1);
  assert.equal(tx.paired.net.money.total, -8680);
  assert.equal(tx.alternate.net.money.total, 1660);
});

test('分口及舊整筆 MAE/MFE 原樣保留，新版極值與獲利單回吐以整筆毛損益為準', () => {
  const excursion = {
    mae: { points: 4, money: 160, at: '2026-12-28T13:01:00.000Z', moneyAt: '2026-12-28T13:00:55.000Z' },
    mfe: { points: 6, money: 240, at: '2026-12-28T13:02:00.000Z', moneyAt: '2026-12-28T13:01:30.000Z' },
  };
  const first = trade('has', 'NQ', 100, -10, { quantity: 2, excursions: excursion, excursionBasis: 'trade-gross' });
  const legExcursion = { mae: { points: 5, money: 100 }, mfe: { points: 9, money: 180 } };
  first.legs[0].excursions = legExcursion;
  const second = trade('has-too', 'NQ', -60, -70, { excursionBasis: 'trade-gross', excursions: {
    mae: { points: 4, money: 80 }, mfe: { points: 0, money: 0 },
  } });
  const old = trade('old-measures', 'NQ', 10, 8, { excursions: {
    mae: { points: 60, money: 1200 }, mfe: { points: 40, money: 800 },
  } });
  const report = Performance.build([first, second, old, trade('unknown', 'NQ', 10, 8)]);
  assert.deepEqual(report.rows[0].legs[0].excursions, legExcursion);
  assert.equal(report.rows[0].legs[1].excursions, null);
  assert.deepEqual(report.rows[2].excursions, old.excursions);
  const stats = report.groups.find(group => group.symbol === 'NQ').excursions;
  assert.equal(stats.n, 2);
  assert.equal(stats.legacyCount, 1);
  assert.deepEqual(stats.mae, { averagePoints: 4, maxPoints: 4, averageMoney: 120, maxMoney: 160 });
  assert.deepEqual(stats.mfe, { averagePoints: 3, maxPoints: 6, averageMoney: 120, maxMoney: 240 });
  assert.deepEqual(stats.giveback, { averageMoney: 100, averagePoints: 3.25 });
  assert.deepEqual(stats.winningGiveback, { n: 1, averageMoney: 140, averagePoints: 3.5 });
});

test('4 勝 4 敗 2 平時，含平手的兩平勝率與每筆期望值使用相同分母', () => {
  const nets = [110, 110, 110, 110, -100, -100, -100, -100, 0, 0];
  const report = Performance.build(nets.map((net, index) => trade(String(index), 'ES', net, net)));
  const stats = report.groups.find(group => group.symbol === 'ES').net.money;
  assert.equal(stats.winRate, 0.4);
  assert.equal(stats.expectancy, 4);
  near(stats.breakEven, 1 / 2.1);
  near(stats.breakEvenIncludingFlats, 0.8 / 2.1);
});

test('分口毛淨平均、淨R、未含手續費、滑價及已揭露抽樣來源分別統計', () => {
  const records = [
    trade('first', 'NQ', 200, 180, { rules: { fee: 10 }, slippageCost: 5, drawNumber: 1, crossRevealed: false, warmupRevealed: false, netR: 1 }),
    trade('repeat', 'NQ', -300, -300, { quantity: 3, rules: { fee: 0 }, slippageCost: 0, drawNumber: 2, netR: -1 }),
  ];
  const mixed = Performance.build(records).groups.find(group => group.symbol === 'NQ');
  assert.equal(mixed.gross.points.expectancy, -2.5);
  assert.equal(mixed.perContract.gross.points.expectancy, -1.25);
  assert.deepEqual([
    mixed.perContract.net.money.avgWin, mixed.perContract.net.money.avgLoss, mixed.perContract.net.money.expectancy,
  ], [180, 100, -30]);
  assert.deepEqual(mixed.rExpectancy, { n: 2, conservative: { mean: 0, win: 0.5 }, optimistic: { mean: 0, win: 0.5 } });
  records.push(
    trade('unrecorded-draw', 'NQ', 60, 55, { day: '2026-12-29', fee: 5 }),
    trade('unrevealed', 'NQ', 80, 80, { day: null, drawNumber: 1 }),
  );
  const group = Performance.build(records).groups.find(group => group.symbol === 'NQ');
  assert.equal(group.missingFeeCount, 2);
  assert.equal(group.slippageCost, 5);
  assert.equal(group.slippageKnownCount, 2);
  assert.equal(group.sampling.dayCount, 2);
  assert.equal(group.sampling.repeatedCount, 1);
  assert.equal(group.sampling.firstDraw.net.money.n, 1);
  assert.equal(group.sampling.firstDraw.net.money.expectancy, 180);
});

test('台股與台幣期貨分帳，跨股報酬率按每筆名目本金計算', () => {
  const stockRisk = { version: stockRiskVersion, sampleDays: 5, median: 10 };
  const firstStock = trade('lot', '2330', 40_000, 36_000, { quantity: 2, riskBasis: stockRisk, rules: { feeDiscount: 0.6 } });
  firstStock.legs[1].entry = 300;
  firstStock.legs[1].exit.price = 320;
  const otherStock = trade('other', '2317', -50_000, -55_000, { riskBasis: stockRisk, fee: 100 });
  otherStock.entry = otherStock.legs[0].entry = 1_000;
  otherStock.legs[0].exit.price = 950;
  const rows = [firstStock, otherStock, trade('tx', 'TX', 100, 90), trade('nq', 'NQ', 10, 8)];
  const capital = { STOCK: 500_000, TWD: 20_000, USD: 1_000 };
  const report = Performance.build(rows, capital);
  assert.deepEqual(Object.values(report.accounts).map(account => [account.accountKey, account.currency, account.balance]),
    [['STOCK', 'TWD', 481_000], ['TWD', 'TWD', 20_090], ['USD', 'USD', 1008]]);
  assert.equal(Performance.accountBalance(rows, capital, 'STOCK'), 481_000);
  assert.equal(Performance.accountBalance(rows, capital, 'TWD'), 20_090);
  assert.deepEqual(report.accounts.STOCK.curve.map(point => point.id), [null, 'lot', 'other']);
  const stock = report.groups.find(group => group.kind === 'currency' && group.accountKey === 'STOCK');
  assert.equal(stock.net.points, null);
  assert.equal(stock.excursions.mae.averagePoints, null);
  assert.equal(stock.missingFeeCount, 0);
  assert.equal(stock.net.returns.n, 2);
  near(stock.net.returns.expectancy, (0.09 - 0.055) / 2);
  near(stock.gross.returns.expectancy, (0.1 - 0.05) / 2);
  near(stock.perContract.net.returns.expectancy, (0.18 + 0.06 - 0.055) / 3);
  assert.equal(report.groups.find(group => group.symbol === '2330').gross.points.expectancy, 20);
  near(report.rows[0].netReturn, 0.09);
  near(report.rows[0].legs[1].netReturn, 0.06);
  assert.equal(report.rows[2].netReturn, null);
  assert.deepEqual(Performance.build(rows, capital, { market: 'stock' }).rows.map(row => row.record.id), ['lot', 'other']);
  assert.deepEqual(Performance.build(rows, capital, { market: 'futures' }).rows.map(row => row.record.id), ['tx', 'nq']);
  assert.deepEqual(Performance.build(rows, capital, { currency: 'TWD' }).rows.map(row => row.record.id), ['lot', 'other', 'tx']);
  assert.deepEqual(Performance.build(rows, capital, { market: 'futures', symbol: '2330' }).groups, []);
  const csv = csvObjects(Performance.reportCSV(report));
  const detail = csv.find(row => row.種類 === '操作' && row.商品 === '2330');
  assert.deepEqual([detail.市場, detail.帳戶類別, detail.下單單位, detail['毛報酬率（%）'], detail['淨報酬率（%）']],
    ['台股', '台股 TWD', '張', '10', '9']);
  const average = csv.find(row => row.種類 === '統計' && row.市場 === '台股' && !row.商品 &&
    row.統計口徑 === '淨' && row.計算單位 === '報酬率（%）' && row.統計對象 === '每筆');
  assert.equal(average.期望值, '1.75');
  assert.equal(average.總損益, '');
});

test('各帳戶依樣本數選規則，同筆數採最近入帳，其他規則仍入帳', () => {
  const current = { version: riskVersion, sampleDays: 3 };
  const rows = [trade('usd-old', 'NQ', 60, 50),
    trade('usd-new', 'NQ', 30, 20, { riskBasis: current, bookedAt: '2026-12-31T02:00:00.000Z' }),
    trade('twd-old', 'TX', 300, 200, { quantity: 12 })];
  const report = Performance.build(rows);
  assert.equal(report.riskVersionsByAccount.USD, riskVersion);
  assert.equal(report.riskVersionsByAccount.TWD, 'stage2-1');
  assert.equal(report.riskVersion, undefined);
  const usd = report.groups.find(group => group.kind === 'currency' && group.accountKey === 'USD');
  assert.deepEqual([usd.version, usd.otherRuleCount, usd.net.money.n], [riskVersion, 1, 1]);
  assert.equal(report.accounts.USD.balance, 70);
  const explicit = Performance.build(rows, {}, { version: { USD: 'stage2-1' } });
  const earlier = explicit.groups.find(group => group.kind === 'currency' && group.accountKey === 'USD');
  assert.deepEqual([earlier.version, earlier.otherRuleCount, earlier.net.money.expectancy], ['stage2-1', 1, 50]);
  const larger = Performance.build([...rows, trade('usd-more', 'NQ', 40, 30)], {}, { currency: 'USD' });
  assert.equal(larger.riskVersionsByAccount.USD, 'stage2-1');
  assert.ok(csvObjects(Performance.reportCSV(report)).some(row => row.商品 === 'TX' && row.統計對象 === '每口' && row.樣本數 === '12' &&
    row.交易筆數 === '1' && row.停損規則版本 === 'stage2-1'));
});

test('台股成本下限分版，舊自動單適用新統計規則，手動單仍用一般規則', () => {
  const manual = { version: stockRiskVersion, sampleDays: 3, mode: 'manual', costFloor: 3 };
  const automatic = { ...manual, mode: 'auto' };
  const rows = [
    trade('manual', '2330', 25, 20, { riskBasis: manual }),
    trade('legacy-floor', '2330', 45, 40, { riskBasis: automatic }),
    trade('new-floor', '2330', 65, 60, { riskBasis: { ...automatic, version: stockCostRiskVersion, costFloor: 5 } }),
    trade('normal-1', 'NQ', 15, 10, { riskBasis: { version: riskVersion, sampleDays: 3 } }),
    trade('normal-2', 'NQ', 25, 20, { riskBasis: { version: riskVersion, sampleDays: 3 } }),
    trade('cl-floor', 'CL', 10, 5, { riskBasis: { version: costRiskVersion, sampleDays: 3, costFloor: 2 } }),
  ];
  const report = Performance.build(rows);
  assert.equal(report.riskVersionsByAccount.STOCK, stockCostRiskVersion);
  assert.equal(report.riskVersionsByAccount.USD, riskVersion);
  const stock = report.groups.find(group => group.kind === 'currency' && group.accountKey === 'STOCK');
  assert.deepEqual([stock.net.money.n, stock.net.money.expectancy, stock.otherRuleCount, report.accounts.STOCK.balance],
    [2, 50, 1, 120]);
  const csv = csvObjects(Performance.reportCSV(report)).filter(row => row.種類 === '操作' && row.商品 === '2330');
  assert.deepEqual(csv.map(row => [row.停損規則版本, row.成本下限倍數]),
    [[stockRiskVersion, '0'], [stockCostRiskVersion, '3'], [stockCostRiskVersion, '5']]);
});

test('首次抽樣按通過揭露篩選的交易日去重，CSV 並列交易筆數及日期數', () => {
  const first = { drawNumber: 1, crossRevealed: false, warmupRevealed: false };
  const records = [
    trade('a', 'NQ', 110, 100, first), trade('b', 'NQ', 110, 100, first),
    trade('c', 'NQ', 110, 100, { ...first, day: '2026-12-29' }),
    trade('d', 'NQ', 5, 0, { ...first, day: '2026-12-30', warmupRevealed: true }),
  ];
  const report = Performance.build(records);
  const group = report.groups.find(group => group.symbol === 'NQ');
  assert.deepEqual([group.sampling.firstDraw.net.money.n, group.sampling.firstDrawDayCount], [3, 2]);
  const csv = csvObjects(Performance.reportCSV(report));
  assert.ok(csv.some(row => row.商品 === 'NQ' && row.首次抽樣筆數 === '3' && row.首次抽樣交易日數 === '2'));
});

test('跨商品與同商品重複合併計數，舊紀錄的跨商品未知另計', () => {
  const rows = [trade('first', 'NQ', 100, 90, { drawNumber: 1, crossRevealed: false, warmupRevealed: false }),
    trade('cross', 'ES', 100, 80, { drawNumber: 1, crossRevealed: true }),
    trade('both', 'ES', 100, 70, { drawNumber: 2, crossRevealed: true }),
    trade('old', 'ES', 100, 60, { drawNumber: 1, crossRevealed: null }),
    trade('night', 'TX', 100, 50, { drawNumber: 1, crossRevealed: true }),
    trade('hidden', 'CL', 100, 40, { day: null, drawNumber: 1, crossRevealed: false, warmupRevealed: false }),
    trade('warm', 'CL', 100, 30, { drawNumber: 1, crossRevealed: false, warmupRevealed: true }),
    trade('old-warm', 'CL', 100, 20, { drawNumber: 1, crossRevealed: false })];
  const report = Performance.build(rows);
  const usd = report.groups.find(group => group.kind === 'currency' && group.accountKey === 'USD').sampling;
  assert.deepEqual([usd.dayCount, usd.repeatedCount, usd.crossRepeatedCount, usd.unknownCrossCount], [1, 3, 2, 1]);
  assert.deepEqual([usd.warmupCount, usd.unknownWarmupCount], [1, 1]);
  assert.deepEqual([usd.firstDraw.net.money.n, usd.firstDraw.net.money.expectancy], [1, 90]);
  const tx = report.groups.find(group => group.symbol === 'TX').sampling;
  assert.deepEqual([tx.repeatedCount, tx.firstDraw.net.money.n], [1, 0]);
  assert.equal(report.accounts.USD.balance, 390);
});

test('台股滑價用成交與參考價之差，鎖死估值只包含已發生的滑價', () => {
  const riskBasis = { version: stockRiskVersion, sampleDays: 5 };
  const stock = trade('variable-tick', '2330', 1000, 900, { riskBasis, entry: 100.5, entryReference: 99.9, rules: { feeDiscount: 0 } });
  Object.assign(stock.legs[0], { entry: 100.5, entrySlippageTicks: 2 });
  Object.assign(stock.legs[0].exit, { price: 101.5, reference: 102, slippageTicks: 1 });
  const locked = trade('open', '2330', null, null, {
    riskBasis, complete: false, entry: 100.5, rules: { feeDiscount: 0.6 },
    legs: [{ entry: 100.5, entrySlippageCost: 600, exit: null }],
    mark: { price: 90, quantity: 1, gross: -10_500, net: -10_700, estimatedExitFee: 100, estimatedExitTax: 100 },
  });
  const report = Performance.build([stock, locked]);
  assert.deepEqual(report.rows.map(row => [row.slippageCost, row.legs[0].slippageCost]), [[1100, 1100], [600, 600]]);
  assert.deepEqual(report.rows.map(row => row.missingFee), [true, false]);
  near(report.rows[1].netReturn, -10_700 / 100_500);
});

test('CSV 含帳戶、勝敗平、逐筆及分口峰值時刻，遮蔽未揭露日期與試算表公式', () => {
  const first = trade('hidden', 'ES', 20, 10, { day: null, reason: '=2+2', ambiguous: true,
    entryPrecision: 'open', excursionBasis: 'trade-gross', slippageCost: 12.5, excursions: {
    mae: { points: 1, money: 50, at: '2026-12-28T13:01:00.000Z', precision: 'minute' },
    mfe: { points: 1.8, money: 90, at: '2026-12-28T13:02:00.000Z', precision: 'minute',
      moneyAt: '2026-12-28T13:01:40.000Z', moneyPrecision: 'tick' },
  } });
  first.legs[0].exit.precision = 'close';
  first.legs[0].excursions = first.excursions;
  first.alternate = trade('other', 'ES', -10, -20, { excursions: first.excursions });
  const csv = Performance.reportCSV(Performance.build([first], { USD: 5000 }));
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv, /鎖死估值|估值筆數/);
  assert.match(csv, /期初本金/);
  assert.match(csv, /損益兩平勝率/);
  assert.match(csv, /"分口"/);
  assert.match(csv, /MFE金額時間 UTC/);
  assert.match(csv, /"13:01:40"/);
  assert.match(csv, /"'=2\+2"/);
  assert.doesNotMatch(csv, /2026-12/);
  const objects = csvObjects(csv);
  const main = objects.find(row => row.種類 === '操作' && row.情境 === '主要情境');
  assert.deepEqual([
    main.順序不明, main.進場時間精度, main.出場或估值時間精度, main.MAE點數時間精度, main.MAE金額時間精度,
    main.MFE點數時間精度, main.MFE金額時間精度, main['MAE／MFE點數單位'], main.毛損益口徑, main.滑價金額,
  ], ['是', '開盤時刻', '分 K 收盤時刻', '分鐘估計', '分鐘估計', '分鐘估計', '逐筆（秒）', '等效每口價格點', '已含滑價', '12.5']);
  assert.equal(objects.find(row => row.種類 === '操作' && row.情境 === '另一情境')['MAE／MFE點數單位'], '價格點（舊口徑）');
  assert.equal(objects.find(row => row.種類 === '分口')['MAE／MFE點數單位'], '每口價格點');
  assert.ok(objects.some(row => row.統計對象 === '每筆' && row.計算單位 === '合計契約點' &&
    row['MAE／MFE點數單位'] === '等效每口價格點'));
  assert.ok(objects.some(row => row.統計對象 === '每口' && row.計算單位 === '每口價格點'));
  const revealed = Performance.reportCSV(Performance.build([trade('dated', 'ES', 20, 10)]));
  assert.match(revealed, /2026-12-28T13:03:00.000Z/);
});

test('績效 CSV 輸出 limitsEstimated 漲跌停估算標記', () => {
  const estimated = trade('est', '2330', 1000, 800, { limitsEstimated: true });
  const official = trade('off', '2330', 500, 400, { limitsEstimated: false });
  const csv = csvObjects(Performance.reportCSV(Performance.build([estimated, official])));
  const rows = csv.filter(row => row.種類 === '操作' && row.商品 === '2330');
  assert.deepEqual(rows.map(row => row.漲跌停為估算).sort(), ['否', '是']);
});

test('績效能依 limitsEstimated 篩選估算／非估算筆數', () => {
  const estimated = trade('est', '2330', 1000, 800, { limitsEstimated: true });
  const official = trade('off', '2330', 500, 400, { limitsEstimated: false });
  const yes = Performance.build([estimated, official], {}, { limitsEstimated: 'yes' });
  const no = Performance.build([estimated, official], {}, { limitsEstimated: 'no' });
  assert.equal(yes.rows.length, 1);
  assert.equal(yes.rows[0].record.limitsEstimated, true);
  assert.equal(no.rows.length, 1);
  assert.equal(no.rows[0].record.limitsEstimated, false);
});
