const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine.js');
const X = require('../src/execution.js');

const m = 30_000_000;
const bar = (minute, open, high, low, close, volume = 300) => [minute, open, high, low, close, volume];
const atm = (legs, be = false) => ({ unit: 'points', be, legs: legs.map(([stop, target]) => ({ stop, target })) });
const clean = { slippage: 0, fee: 0, touch: false };
const entry = (symbol, direction, row, plan, rules = clean, limits, seconds = null) =>
  X.enter(symbol, E.products[symbol], direction, row, plan, rules, limits, seconds);
const equityLimits = { down: 45, up: 55 };
const equity = (direction, price, plan, rules = clean, limits = equityLimits, etf = false) =>
  X.enter(etf ? '0050' : '2330', { kind: 'stock', etf, tick: 0.01, decimals: 2, point: 1000, currency: 'TWD' },
    direction, bar(m, price, price, price, price), plan, rules, limits);
const preview = (direction, price, plan, rules = clean, limits = equityLimits, etf = false) =>
  X.estimateOrder(etf ? '0050' : '2330', { kind: 'stock', etf, tick: 0.01, decimals: 2, point: 1000, currency: 'TWD' },
    direction, price, plan, rules, limits);

test('每口市價按次根開盤及實際滑價計費，淨 R 使用初始停損', () => {
  const position = entry('NQ', 1, bar(m, 100, 120, 90, 101), atm([[2, 3]]), { slippage: 1, fee: 2.50 });
  assert.equal(position.entry, 100.25);
  assert.equal(position.entryAt, m * 60_000);
  assert.equal(position.legs[0].initialStop, 98.25);
  assert.equal(X.unrealized(position, 101), 15);
  X.flatten(position, bar(m + 1, 104, 125, 100, 105), 'manual');
  const snapshot = X.snapshot(position);
  assert.equal(snapshot.exitAt, (m + 1) * 60_000);
  assert.deepEqual([snapshot.gross, snapshot.net, snapshot.cost, snapshot.slippageCost, snapshot.risk, snapshot.netR],
    [70, 65, 5, 10, 40, 1.625]);
});

test('逐筆成交落在第零秒仍標為逐筆，分 K 開盤另有精度', () => {
  const row = bar(m, 100, 100, 100, 100);
  const open = entry('TX', 1, row, atm([[2, 4]]));
  const tick = entry('TX', 1, row, atm([[2, 4]]), clean, undefined, 0);
  X.flatten(tick, bar(m + 1, 100, 100, 100, 100), 'manual', undefined, false, 0);
  assert.equal(tick.entryAt, open.entryAt);
  assert.equal(open.entryPrecision, 'open');
  assert.equal(tick.entryPrecision, 'tick');
  assert.equal(tick.legs[0].exit.precision, 'tick');
});

test('TX 每口每邊按成交金額十萬分之二，尾數四捨五入至元', () => {
  const position = entry('TX', 1, bar(m, 30125, 30400, 30000, 30130), atm([[5, 30], [8, 50]]),
    { slippage: 0, fee: 12 }, undefined, 2);
  assert.equal(position.entryAt, m * 60_000 + 2000);
  X.flatten(position, bar(m + 1, 30600, 30620, 30570, 30599), 'close', undefined, true);
  const snapshot = X.snapshot(position);
  assert.equal(snapshot.exitAt, (m + 2) * 60_000);
  assert.deepEqual([snapshot.fee, snapshot.tax, snapshot.gross, snapshot.net], [48, 486, 189600, 189066]);
  assert.equal(snapshot.legs[0].entryTax, 121);
  assert.equal(snapshot.legs[0].exit.tax, 122);
});

test('TX 逐筆同秒先後與同根保本，雙觸及且順序已知', () => {
  const position = entry('TX', 1, bar(m, 20000, 20000, 20000, 20000), atm([[10, 4], [15, 20]], true));
  X.advance(position, bar(m + 1, 20000, 20021, 19982, 20010),
    [[0, 20000], [2, 20005], [2, 20000], [2, 19982], [10, 20021], [55, 20010]]);
  const result = X.snapshot(position);
  assert.equal(result.ambiguous, false);
  assert.deepEqual(result.dualTouches, [{ minute: m + 1, legs: [1, 2], tickData: true }]);
  assert.deepEqual(result.legs.map(leg => [leg.exit.reason, leg.exit.price, leg.exit.at]),
    [['target', 20004, (m + 1) * 60_000 + 2000], ['breakeven', 20000, (m + 1) * 60_000 + 2000]]);
  assert.equal(result.excursionModel, 'quotes');
  assert.deepEqual(result.legs.map(leg => leg.mfe), [4, 5]);
  assert.deepEqual(result.legs.map(leg => leg.mae), [0, 0]);
  assert.equal(result.excursions.mfe.at, (m + 1) * 60_000 + 2000);
  assert.equal(result.excursions.mfe.precision, 'tick');
});

test('海外多空同根雙觸及保留兩種結果，OHLC 時刻以該分鐘結束記錄', () => {
  for (const direction of [1, -1]) {
    const position = entry('NQ', direction, bar(m, 100, 100, 100, 100), atm([[2, 4]]));
    X.advance(position, bar(m + 1, 100, 105, 95, 101));
    const result = X.snapshot(position);
    assert.equal(result.ambiguous, true);
    assert.equal(result.ambiguities[0].legs[0].kind, 'dual-touch');
    assert.equal(result.legs[0].exit.reason, 'stop');
    assert.equal(result.gross, -40);
    assert.equal(result.alternate.legs[0].exit.reason, 'target');
    assert.equal(result.alternate.gross, 80);
    assert.equal(result.exitAt, (m + 2) * 60_000);
    assert.equal(result.legs[0].exit.precision, 'minute');
    assert.deepEqual([result.excursions.mae.points, result.excursions.mfe.points], [2, 0]);
    assert.deepEqual([result.alternate.excursions.mae.points, result.alternate.excursions.mfe.points], [0, 4]);
    assert.equal(result.alternate.excursions.mfe.precision, 'minute');
    assert.equal(result.alternate.excursions.mfe.at, (m + 2) * 60_000);
  }
});

test('海外開盤越過停利時先成交，反向開盤跳空的停損有滑價', () => {
  const profit = entry('ES', 1, bar(m, 100, 100, 100, 100), atm([[2, 4]]));
  X.advance(profit, bar(m + 1, 105, 106, 95, 97));
  const result = X.snapshot(profit);
  assert.equal(result.ambiguous, false);
  assert.deepEqual([result.legs[0].exit.reason, result.legs[0].exit.price, result.exitAt],
    ['target', 104, (m + 1) * 60_000]);

  const loss = entry('ES', -1, bar(m, 100, 100, 100, 100), atm([[2, 4]]), { slippage: 1 });
  X.advance(loss, bar(m + 1, 104, 105, 95, 96));
  assert.deepEqual([loss.legs[0].exit.reason, loss.legs[0].exit.reference, loss.legs[0].exit.price], ['stop', 104, 104.25]);
  const stopped = X.snapshot(loss);
  assert.equal(stopped.ambiguous, false);
  assert.deepEqual(stopped.excursions.mae, {
    points: 4.5, money: 225, at: (m + 1) * 60_000, precision: 'open', quantity: 1,
    moneyAt: (m + 1) * 60_000, moneyPrecision: 'open', moneyQuantity: 1,
  });
  assert.equal(stopped.legs[0].excursions.mfe.points, 0);
});

test('停利限價預設穿越一跳，碰價選項仍在原限價成交', () => {
  const row = bar(m, 100, 100, 100, 100);
  const market = bar(m + 1, 100, 104, 100, 103);
  const wait = entry('NQ', 1, row, atm([[2, 4]]));
  X.advance(wait, market);
  assert.equal(X.done(wait), false);

  const touch = entry('NQ', 1, row, atm([[2, 4]]), { ...clean, touch: true });
  X.advance(touch, market);
  assert.deepEqual([touch.legs[0].exit.price, touch.legs[0].exit.slippageTicks], [104, 0]);
  X.advance(wait, bar(m + 2, 103, 104.25, 102, 103));
  assert.equal(wait.legs[0].exit.price, 104);
});

test('海外第一口停利後同根回到保本的歧義可保留未出場的對照情境', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4], [4, 10]], true));
  X.advance(position, bar(m + 1, 100, 105, 99, 103));
  let result = X.snapshot(position);
  assert.equal(result.legs[1].exit.reason, 'breakeven');
  assert.equal(result.alternate.legs[1].exit, null);
  assert.equal(X.alternativeDone(position), false);
  assert.equal(result.ambiguities[0].legs[0].kind, 'breakeven-sequence');
  assert.equal(result.alternate.netR, null);

  X.advance(position, bar(m + 2, 103, 111, 102, 110));
  result = X.snapshot(position);
  assert.equal(X.alternativeDone(position), true);
  assert.equal(result.alternate.legs[1].exit.reason, 'target');
  assert.equal(result.alternate.gross, 280);
  assert.equal(result.gross, 80);
  assert.equal(result.ambiguities.length, 1);
});

test('同根第二口停利價較遠，保守路徑可先到保本再到該根最高價', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4], [4, 6]], true));
  X.advance(position, bar(m + 1, 100, 107, 99, 106));
  const result = X.snapshot(position);
  assert.deepEqual(result.legs.map(leg => leg.exit.reason), ['target', 'breakeven']);
  assert.deepEqual(result.alternate.legs.map(leg => leg.exit.reason), ['target', 'target']);
});

test('TX 日限方向阻擋進場，鎖住的停損持續待成交直到解鎖', () => {
  const limits = { up: 11000, down: 9000 };
  const plan = atm([[10, 20]]);
  assert.equal(entry('TX', 1, bar(m, 11000, 11000, 11000, 11000), plan, clean, limits), null);
  assert.equal(entry('TX', -1, bar(m, 9000, 9000, 9000, 9000), plan, clean, limits), null);
  const position = entry('TX', 1, bar(m, 9015, 9015, 9015, 9015), plan, { slippage: 1 }, limits);
  X.advance(position, bar(m + 1, 9000, 9000, 9000, 9000), [[0, 9000]], limits);
  assert.equal(position.legs[0].pendingExit, 'stop');
  assert.equal(X.snapshot(position).excursions.mae.points, 16);
  X.flatten(position, bar(m + 1, 9000, 9000, 9000, 9000), 'close', limits, true);
  assert.equal(X.snapshot(position).complete, false);
  assert.equal(X.snapshot(position).net, null);
  X.advance(position, bar(m + 2, 9011, 9014, 9011, 9013), [[3, 9011], [20, 9014], [59, 9013]], limits);
  assert.deepEqual([position.legs[0].exit.reason, position.legs[0].exit.price], ['stop', 9010]);
  assert.equal(X.snapshot(position).excursions.mae.at, (m + 1) * 60_000);
});

test('逐筆分批後整筆峰值包含已實現毛損益，先出場口不吃後續極值', () => {
  const entered = entry('TX', 1, bar(m, 20000, 20000, 20000, 20000), atm([[10, 4], [20, 20]]));
  X.advance(entered, bar(m, 20000, 20005, 20000, 20005), [[0, 20000], [5, 20005]]);
  const position = JSON.parse(JSON.stringify(entered));
  X.advance(position, bar(m + 1, 20000, 20007, 19995, 20003),
    [[0, 20000], [20, 20007], [31, 19995], [43, 20003]]);
  X.flatten(position, bar(m + 1, 20000, 20007, 19995, 20003), 'close', undefined, true);
  const result = X.snapshot(position);
  const start = (m + 1) * 60_000;
  assert.equal(result.excursionBasis, 'trade-gross');
  assert.equal(result.alternate.excursionBasis, 'trade-gross');
  assert.deepEqual(result.excursions.mfe, {
    points: 5.5, money: 2200, at: start + 20_000, precision: 'tick', quantity: 2,
    moneyAt: start + 20_000, moneyPrecision: 'tick', moneyQuantity: 2,
  });
  assert.deepEqual(result.excursions.mae, {
    points: 0.5, money: 200, at: start + 31_000, precision: 'tick', quantity: 2,
    moneyAt: start + 31_000, moneyPrecision: 'tick', moneyQuantity: 2,
  });
  assert.equal(result.gross, 1400);
  assert.equal(result.excursions.mfe.money - result.gross, 800);
  assert.deepEqual(result.alternate.excursions, result.excursions);
  assert.deepEqual(result.legs.map(leg => [leg.excursions.mae.points, leg.excursions.mfe.points]), [[0, 4], [5, 7]]);
  assert.equal(result.legs[0].excursions.mfe.at, m * 60_000 + 5000);
  assert.equal(result.legs[0].excursions.mfe.money, 800);
});

test('分鐘分批全部停利或停損時，兩條路徑的整筆極值涵蓋最後成交', () => {
  const plan = atm([[10, 4], [20, 20]]);
  const row = bar(m, 20000, 20000, 20000, 20000);
  const profit = entry('TX', 1, row, plan);
  const loss = entry('TX', 1, row, plan);
  X.advance(profit, bar(m + 1, 20000, 20021, 20000, 20021));
  X.advance(loss, bar(m + 1, 20000, 20000, 19979, 19979));
  const profitable = X.snapshot(profit);
  const losing = X.snapshot(loss);
  for (const branch of [profitable, profitable.alternate]) {
    assert.deepEqual([branch.legs[0].exit.reason, branch.legs[1].exit.reason], ['target', 'target']);
    assert.deepEqual([branch.gross, branch.excursions.mfe.money, branch.excursions.mfe.points], [4800, 4800, 12]);
  }
  for (const branch of [losing, losing.alternate]) {
    assert.deepEqual([branch.legs[0].exit.reason, branch.legs[1].exit.reason], ['stop', 'stop']);
    assert.deepEqual([branch.gross, branch.excursions.mae.money, branch.excursions.mae.points], [-6000, 6000, 15]);
  }
});

test('逐筆跳空停損採實際模擬成交價並在同秒成交後停止累計', () => {
  const position = entry('TX', 1, bar(m, 20000, 20000, 20000, 20000), atm([[10, 20]]), { slippage: 2 });
  X.advance(position, bar(m + 1, 20001, 20080, 19950, 20045),
    [[0, 20001], [8, 20006], [8, 19987], [8, 19950], [9, 20080], [45, 20045]]);
  const result = X.snapshot(position);
  assert.equal(result.legs[0].exit.price, 19985);
  assert.deepEqual([result.excursions.mae.points, result.excursions.mae.money, result.excursions.mae.at],
    [17, 3400, (m + 1) * 60_000 + 8000]);
  assert.deepEqual([result.excursions.mfe.points, result.excursions.mfe.money, result.excursions.mfe.at],
    [4, 800, (m + 1) * 60_000 + 8000]);
});

test('分批停損只在已出場口計入成交滑價，剩餘口按當時行情估算', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4], [5, 8]]), { slippage: 1 });
  const next = bar(m + 1, 98.25, 98.25, 98.25, 98.25);
  X.advance(position, next, [[0, 98.25]]);
  const result = X.snapshot(position);
  assert.equal(result.legs[0].exit.price, 98);
  assert.equal(result.legs[1].exit, null);
  assert.equal(result.excursions.mae.money, 85);
});

test('舊版持倉可繼續模擬與正常出場，缺早期極值時不填造金額或時間', () => {
  const old = JSON.parse(JSON.stringify(entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4]]))));
  for (const branch of [old, old.alternate]) {
    delete branch.excursionBasis;
    delete branch.excursions;
    for (const leg of branch.legs) {
      delete leg.excursions;
      leg.mae = 1;
      leg.mfe = 3;
    }
  }
  X.advance(old, bar(m + 1, 100, 101, 97, 99));
  const result = X.snapshot(old);
  assert.equal(result.complete, true);
  assert.equal(result.excursionBasis, null);
  assert.equal(result.alternate.excursionBasis, null);
  assert.equal(result.excursions, null);
  assert.equal(result.alternate.excursions, null);
  assert.equal(result.legs[0].excursions, null);
  assert.deepEqual([result.legs[0].mae, result.legs[0].mfe], [2, 3]);
});

test('舊版持倉已有浮動極值時，續播沿用原口徑', () => {
  const position = entry('TX', 1, bar(m, 20000, 20000, 20000, 20000), atm([[10, 4], [20, 20]]));
  for (const branch of [position, position.alternate]) delete branch.excursionBasis;
  X.advance(position, bar(m + 1, 20000, 20007, 19995, 20003),
    [[0, 20000], [5, 20005], [20, 20007], [31, 19995], [43, 20003]]);
  const result = X.snapshot(position);
  for (const branch of [result, result.alternate]) {
    assert.equal(branch.excursionBasis, null);
    assert.deepEqual([branch.excursions.mfe.points, branch.excursions.mfe.money, branch.excursions.mfe.moneyQuantity],
      [7, 1600, 2]);
  }
});

test('末根開盤成交仍可收盤平倉，保留不同價格與時間', () => {
  const row = bar(m, 100, 110, 90, 102);
  const position = entry('NQ', 1, row, atm([[20, 20]]), { slippage: 1 });
  X.advance(position, row);
  assert.equal(position.entry, 100.25);
  assert.equal(position.entryAt, m * 60_000);
  assert.equal(position.legs[0].exit, null);
  X.flatten(position, row, 'close', undefined, true);
  assert.equal(X.snapshot(position).net, 30);
  assert.equal(X.snapshot(position).exitAt, (m + 1) * 60_000);
});

test('放棄回合可強制估值，不要求剛好鎖死在日限', () => {
  const limits = { up: 11000, down: 9000 };
  const position = entry('TX', 1, bar(m, 10000, 10000, 10000, 10000), atm([[10, 20]]),
    { slippage: 0, fee: 0 }, limits);
  const softClose = bar(m + 1, 9950, 9950, 9950, 9950);
  for (const leg of position.legs) leg.pendingExit = 'manual';
  for (const leg of position.alternate.legs) leg.pendingExit = 'manual';
  assert.equal(X.markLocked(position, softClose, limits), false);
  assert.equal(X.markLocked(position, softClose, limits, true), true);
  assert.ok(X.snapshot(position).mark.net < 0);
});

test('TX 回合結束的日限鎖死作價保留兩情境、已實現結果與未成交口', () => {
  const limits = { up: 11000, down: 9000 };
  const plan = atm([[10, 4], [20, 20]]);
  const position = entry('TX', 1, bar(m, 10000, 10000, 10000, 10000), plan,
    { slippage: 1, fee: 25.50 }, limits);
  X.advance(position, bar(m + 1, 10001, 10006, 9985, 10004), null, limits);
  const lockedClose = bar(m + 2, 9000, 9000, 9000, 9000);
  assert.equal(X.markLocked(position, lockedClose, limits), false);
  assert.equal(X.flatten(position, lockedClose, 'close', limits, true), false);
  assert.equal(X.markLocked(position, lockedClose, limits), true);
  const snapshot = X.snapshot(position);
  assert.equal(snapshot.complete, false);
  assert.equal(snapshot.alternate.complete, false);
  assert.equal(snapshot.net, null);
  assert.equal(snapshot.exitAt, null);
  assert.equal(snapshot.realizedNet, -2331);
  assert.equal(snapshot.legs[1].exit, null);
  assert.equal(snapshot.alternate.legs[1].exit, null);
  assert.deepEqual(snapshot.mark, {
    at: (m + 3) * 60_000, price: 9000, quantity: 1, closedQuantity: 1,
    gross: -202400, net: -202658, netR: -202658 / 6000, risk: 6000,
    fee: 102, tax: 156, cost: 258, estimatedExitFee: 25.50, estimatedExitTax: 36,
  });
  assert.deepEqual([snapshot.alternate.mark.gross, snapshot.alternate.mark.net, snapshot.alternate.mark.netR],
    [-199400, -199658, -199658 / 6000]);
  for (const branch of [snapshot, snapshot.alternate]) {
    assert.equal(branch.excursions.mae.money, -branch.mark.gross);
    assert.equal(branch.excursions.mae.quantity, 2);
  }

  const normalClose = bar(m + 3, 9050, 9050, 9050, 9050);
  assert.equal(X.markLocked(position, normalClose, limits), false);
  assert.equal(X.snapshot(position).mark, null);
  assert.equal(X.flatten(position, normalClose, 'manual', limits, true), true);
  assert.equal(X.markLocked(position, lockedClose, limits), false);
  assert.equal(X.snapshot(position).alternate.mark, null);

  const short = entry('TX', -1, bar(m, 10000, 10000, 10000, 10000), atm([[10, 20]]), clean, limits);
  const shortClose = bar(m + 1, 11000, 11000, 11000, 11000);
  X.flatten(short, shortClose, 'manual', limits, true);
  assert.equal(X.markLocked(short, shortClose, limits), true);
  assert.deepEqual([X.snapshot(short).mark.gross, X.snapshot(short).mark.net], [-200000, -200084]);

  const oneBranch = entry('TX', 1, bar(m, 10000, 10000, 10000, 10000),
    atm([[2, 4], [4, 10]], true), clean, limits);
  X.advance(oneBranch, bar(m + 1, 10000, 10005, 9999, 10003), null, limits);
  assert.equal(X.flatten(oneBranch, lockedClose, 'close', limits, true), true);
  assert.equal(X.markLocked(oneBranch, lockedClose, limits), true);
  const oneMark = X.snapshot(oneBranch);
  assert.equal(oneMark.mark, null);
  assert.equal(oneMark.alternate.complete, false);
  assert.equal(oneMark.alternate.mark.gross, -199200);
});

test('台股跨級距滑價按實際價差與張數計算，雙邊佣金打折、賣方才扣證交稅', () => {
  const position = equity(1, 49.9, atm([[0.12, 0.11], [0.3, 1]]), { slippage: 3, feeDiscount: 0.5 });
  assert.deepEqual([position.entry, position.entrySlippageTicks, position.entryFee, position.entryTax], [50.1, 3, 36, 0]);
  assert.deepEqual([position.legs[0].stop, position.legs[0].target, position.legs[0].risk], [50, 50.3, 100]);
  X.flatten(position, bar(m + 1, 50.1, 50.1, 50.1, 50.1), 'manual', equityLimits);
  const result = X.snapshot(position);
  assert.deepEqual([result.quantity, result.gross, result.fee, result.tax, result.net, result.slippageCost],
    [2, -400, 144, 148, -692, 800]);
  for (const branch of [result, result.alternate]) {
    assert.deepEqual(branch.legs.map(leg => [leg.exit.price, leg.exit.slippageTicks, leg.exit.tax, leg.slippageCost]),
      [[49.9, 3, 74, 400], [49.9, 3, 74, 400]]);
    assert.equal(branch.excursions.mae.money, 400);
  }
});

test('台股先賣後買在進場繳稅，ETF 跨級距用 ETF 跳動與稅率', () => {
  const etf = equity(-1, 50.05, atm([[0.2, 1]]), { slippage: 2 }, equityLimits, true);
  assert.deepEqual([etf.entry, etf.entrySlippageTicks, etf.entryTax], [49.99, 2, 49]);
  X.flatten(etf, bar(m + 1, 49.5, 49.5, 49.5, 49.5), 'manual', equityLimits);
  let result = X.snapshot(etf);
  assert.deepEqual([result.legs[0].exit.price, result.legs[0].exit.tax, result.gross, result.fee, result.net, result.slippageCost],
    [49.52, 0, 470, 142, 279, 80]);

  const stock = equity(-1, 50.1, atm([[1, 1]]), { slippage: 2, feeDiscount: 0 });
  X.flatten(stock, bar(m + 1, 49.5, 49.5, 49.5, 49.5), 'manual', equityLimits);
  result = X.snapshot(stock);
  assert.deepEqual([result.entry, result.legs[0].entryTax, result.legs[0].exit.tax, result.fee, result.net],
    [49.95, 74, 0, 0, 276]);
  assert.throws(() => equity(1, 50, atm([[1, 1]]), { feeDiscount: 1.1 }), /成交方向、費用或委託設定有誤/);
});

test('台股停利須跨過下一個合法跳動，分張成交後只剩未平倉張數浮動', () => {
  const position = equity(1, 49.95, atm([[0.1, 0.05], [1.5, 1]]));
  X.advance(position, bar(m + 1, 49.95, 50, 49.95, 50), null, equityLimits);
  assert.equal(position.legs[0].exit, null);
  X.advance(position, bar(m + 2, 50, 50.1, 50, 50.1), null, equityLimits);
  assert.equal(position.legs[0].exit.price, 50);
  X.advance(position, bar(m + 3, 50.5, 50.5, 49.5, 49.5), [[0, 50.5], [10, 49.5]], equityLimits);
  const result = X.snapshot(position);
  for (const branch of [result, result.alternate]) {
    assert.equal(branch.excursions.mfe.money, 600);
    assert.equal(branch.excursions.mae.money, 400);
    assert.equal(branch.legs[0].excursions.mfe.money, 50);
    assert.equal(branch.legs[1].excursions.mfe.money, 550);
  }
});

test('台股以合法價執行日限、鎖死未成交及跨級距解鎖，資料缺限時無成交', () => {
  const limits = { down: 49.981, up: 60.029 };
  const plan = atm([[0.1, 1]]);
  assert.equal(equity(1, 60, plan, clean, limits), null);
  assert.equal(equity(-1, 50, plan, clean, limits), null);
  assert.equal(equity(-1, 60, plan, clean, limits).entry, 60);
  assert.equal(equity(1, 50, plan, clean, limits).entry, 50);
  assert.equal(equity(1, 50, plan, clean, null), null);

  const position = equity(1, 50.02, plan, { slippage: 2 }, limits);
  assert.deepEqual([position.entryReference, position.entry, position.legs[0].stop], [50, 50.2, 50.1]);
  const lockedBar = bar(m + 1, 50, 50, 50, 50);
  X.advance(position, lockedBar, null, limits);
  assert.equal(position.legs[0].pendingExit, 'stop');
  assert.equal(X.flatten(position, lockedBar, 'close', null, true), false);
  assert.equal(X.markLocked(position, lockedBar, limits), true);
  X.advance(position, bar(m + 2, 50, 50.3, 50, 50.2), null, limits);
  assert.deepEqual([position.legs[0].exit.reference, position.legs[0].exit.price, position.legs[0].exit.slippageTicks],
    [50.1, 50, 1]);
  assert.equal(X.snapshot(position).slippageCost, 300);
});

test('台股鎖死時各情境獨立保留已實現部位、估值費稅與整筆極值', () => {
  const position = equity(1, 50, atm([[0.1, 0.1], [0.2, 0.5]], true));
  X.advance(position, bar(m + 1, 50, 50.2, 49.95, 50.1), null, equityLimits);
  const end = [...bar(m + 2, 45, 45, 45, 45), 'auction'];
  assert.equal(X.flatten(position, end, 'close', equityLimits, true), true);
  assert.equal(X.markLocked(position, end, equityLimits), true);
  const snapshot = X.snapshot(position);
  assert.equal(snapshot.mark, null);
  assert.equal(snapshot.alternate.legs[1].exit, null);
  assert.deepEqual(snapshot.alternate.mark, {
    at: (m + 2) * 60_000, price: 45, quantity: 1, closedQuantity: 1,
    gross: -4900, net: -5387, netR: -5387 / 300, risk: 300,
    fee: 277, tax: 210, cost: 487, estimatedExitFee: 64, estimatedExitTax: 135, precision: 'auction',
  });
  assert.equal(snapshot.alternate.excursions.mae.money, 4900);

  const short = equity(-1, 50, atm([[1, 1]]));
  const upper = bar(m + 1, 55, 55, 55, 55);
  assert.equal(X.flatten(short, upper, 'close', equityLimits, true), false);
  assert.equal(X.markLocked(short, upper, equityLimits), true);
  for (const branch of [X.snapshot(short), X.snapshot(short).alternate]) {
    assert.deepEqual([branch.mark.gross, branch.mark.tax, branch.mark.estimatedExitTax,
      branch.mark.estimatedEntryTaxAdjustment, branch.mark.uncoveredShort], [-5000, 150, 0, 75, true]);
  }
});

test('空單估值只補未回補張的原賣出稅差，ETF 稅率不變', () => {
  const plan = atm([[0.2, 0.1], [1, 1]]);
  for (const etf of [false, true]) {
    const position = equity(-1, 50, plan, clean, equityLimits, etf);
    X.advance(position, bar(m + 1, 50, 50, 49.8, 49.85), null, equityLimits);
    const end = bar(m + 2, 55, 55, 55, 55);
    X.flatten(position, end, 'close', equityLimits, true);
    assert.equal(X.markLocked(position, end, equityLimits), true);
    const { legs, mark } = X.snapshot(position);
    assert.equal(legs[0].exit.reason, 'target');
    assert.equal(legs[1].exit, null);
    assert.equal(legs[0].entryTax, etf ? 50 : 75);
    assert.deepEqual([mark.tax, mark.estimatedEntryTaxAdjustment, mark.uncoveredShort],
      etf ? [100, 0, true] : [225, 75, true]);
  }
  const etf = equity(1, 50, plan, clean, equityLimits, true);
  const lower = bar(m + 1, 45, 45, 45, 45);
  X.flatten(etf, lower, 'close', equityLimits, true);
  assert.equal(X.markLocked(etf, lower, equityLimits), true);
  assert.equal(X.snapshot(etf).mark.estimatedExitTax, 90);
});

test('日限停利碰價成交，超過日限則不成交，適用台股與有日限的期貨', () => {
  for (const direction of [1, -1]) {
    const border = direction > 0 ? 55 : 45;
    const quote = bar(m + 1, 50, Math.max(border, 50), Math.min(border, 50), border);
    for (const create of [
      plan => equity(direction, 50, plan),
      plan => entry('TX', direction, bar(m, 50, 50, 50, 50), plan, clean, equityLimits),
    ]) {
      const position = create(atm([[1, 5], [1, 6]]));
      X.advance(position, quote, null, equityLimits);
      for (const branch of [X.snapshot(position), X.snapshot(position).alternate]) {
        assert.deepEqual(branch.legs.map(leg => leg.exit?.price ?? null), [border, null]);
      }
    }
  }
});

test('最低佣金按整筆委託分配整元，停利停損分張，手動與收盤委託合計', () => {
  const limits = { down: 32.85, up: 40.15 };
  const plan = atm([[0.1, 0.2], [0.1, 0.2]]);
  const rules = { slippage: 1, feeDiscount: 0.28, minimumFee: 21 };
  const create = () => equity(1, 36.5, plan, rules, limits);
  const manual = create();
  assert.deepEqual(manual.legs.map(leg => leg.entryFee), [15, 14]);
  X.flatten(manual, bar(m + 1, 36.5, 36.5, 36.5, 36.5), 'manual', limits);
  assert.deepEqual(X.snapshot(manual).legs.map(leg => leg.exit.fee), [15, 14]);
  assert.equal(X.snapshot(manual).fee, 58);

  const target = create();
  X.advance(target, bar(m + 1, 36.55, 36.8, 36.55, 36.8), null, limits);
  assert.deepEqual(X.snapshot(target).legs.map(leg => leg.exit.fee), [21, 21]);
  const stop = create();
  X.advance(stop, bar(m + 1, 36.55, 36.55, 36.45, 36.45), null, limits);
  assert.deepEqual(X.snapshot(stop).legs.map(leg => leg.exit.fee), [21, 21]);

  const auction = [...bar(m + 1, 36.5, 36.5, 36.5, 36.5), 'auction'];
  const min = { ...rules, feeDiscount: 0 };
  const close = equity(1, 36.5, plan, min, limits);
  assert.deepEqual(close.legs.map(leg => leg.entryFee), [11, 10]);
  X.flatten(close, auction, 'close', limits, true);
  assert.deepEqual(X.snapshot(close).legs.map(leg => leg.exit.fee), [11, 10]);
  assert.throws(() => equity(1, 36.5, plan, { ...rules, minimumFee: 20.5 }, limits), /委託設定有誤/);

  const pending = equity(1, 36.5, plan, min, limits);
  const lower = bar(m + 1, 32.85, 32.85, 32.85, 32.85);
  assert.equal(X.flatten(pending, lower, 'manual', limits), false);
  assert.equal(X.markLocked(pending, lower, limits), true);
  assert.equal(X.snapshot(pending).mark.estimatedExitFee, 21);
  X.advance(pending, bar(m + 2, 32.9, 32.9, 32.9, 32.9), null, limits);
  assert.deepEqual(X.snapshot(pending).legs.map(leg => leg.exit.fee), [11, 10]);
});

test('成本預覽與實際整筆成交一致，停利停損是獨立情境', () => {
  const limits = { down: 32.85, up: 40.15 };
  const plan = atm([[0.1, 0.2]]);
  const estimate = preview(1, 36.5, plan, { slippage: 1 }, limits);
  assert.deepEqual(estimate, {
    entryPrice: 36.55, roundTripCost: 258, roundTripReachable: true,
    targetReachable: true, targetNet: 41, targetCost: 159,
    stopReachable: true, stopNet: -308, stopCost: 158, breakEvenWinRate: 308 / 349,
  });
  const multi = atm([[0.1, 0.2], [0.1, 0.2]]);
  const rules = { slippage: 1, feeDiscount: 0.28, minimumFee: 21 };
  const facts = preview(1, 36.5, multi, rules, limits);
  const [flat, target, stop] = Array.from({ length: 3 }, () => equity(1, 36.5, multi, rules, limits));
  X.flatten(flat, bar(m + 1, 36.5, 36.5, 36.5, 36.5), 'manual', limits);
  X.advance(target, bar(m + 1, 36.55, 36.8, 36.55, 36.8), null, limits);
  X.advance(stop, bar(m + 1, 36.55, 36.55, 36.45, 36.45), null, limits);
  assert.deepEqual([facts.roundTripCost, facts.targetNet, facts.targetCost, facts.stopNet, facts.stopCost], [
    -X.snapshot(flat).net, X.snapshot(target).net, X.snapshot(target).cost, X.snapshot(stop).net, X.snapshot(stop).cost,
  ]);
});

test('成本預覽使用合法跳動並判斷日限，不把鎖死停損列為可立即出場', () => {
  assert.equal(preview(1, 55, atm([[1, 1]])), null);
  assert.equal(preview(1, 45, atm([[1, 1]])).roundTripReachable, false);
  assert.equal(preview(1, 50, atm([[5, 5]])).targetReachable, true);
  assert.equal(preview(-1, 50, atm([[5, 5]])).targetReachable, true);
  assert.equal(preview(1, 50, atm([[5, 5]])).stopReachable, false);
  assert.equal(preview(-1, 50, atm([[5, 5]])).stopReachable, false);
  const outside = preview(1, 50, atm([[1, 5.01]]));
  assert.deepEqual([outside.targetReachable, outside.targetNet, outside.breakEvenWinRate], [false, null, null]);
  const acrossBands = preview(1, 49.9, atm([[0.12, 0.11]]), { slippage: 3, feeDiscount: 0.5 });
  assert.equal(acrossBands.entryPrice, 50.1);
  assert.equal(acrossBands.roundTripCost, 495);
});

test('台股確認的收盤集合競價按該分鐘成交，日內回退採用最後可用分 K 結束', () => {
  const plan = atm([[1, 1]]);
  const auction = [...bar(m + 1, 50.1, 50.1, 50.1, 50.1), 'auction'];
  const atAuction = equity(1, 50, plan, { slippage: 2 });
  const atFallback = equity(1, 50, plan, { slippage: 2 });
  X.flatten(atAuction, auction, 'close', equityLimits, true);
  X.flatten(atFallback, auction.slice(0, 6), 'close', equityLimits, true);
  assert.deepEqual([X.snapshot(atAuction).exitAt, X.snapshot(atFallback).exitAt], [(m + 1) * 60_000, (m + 2) * 60_000]);
  assert.deepEqual([atAuction.legs[0].exit.price, atAuction.legs[0].exit.slippageTicks], [50.1, 0]);
  assert.equal(atAuction.legs[0].exit.precision, 'auction');
  assert.deepEqual([atFallback.legs[0].exit.price, atFallback.legs[0].exit.slippageTicks], [49.95, 2]);
});

test('兩口先平 ATM 最近一口再全平，費用與各口損益各自正確', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4], [5, 20]]), { slippage: 1, fee: 2.5 });
  assert.equal(X.flatten(position, bar(m + 1, 104, 104, 104, 104), 'manual', undefined, false, null, 1), false);
  assert.equal(position.legs[0].exit.reason, 'manual');
  assert.equal(position.legs[0].exit.price, 103.75);
  assert.equal(position.legs[1].exit, null);
  assert.equal(X.snapshot(position).complete, false);
  assert.equal(X.snapshot(position).gross, null);
  assert.equal(X.flatten(position, bar(m + 2, 108, 108, 108, 108), 'manual'), true);
  const snap = X.snapshot(position);
  assert.equal(snap.complete, true);
  assert.deepEqual(snap.legs.map(leg => [leg.exit.reason, leg.exit.price, leg.exit.points, leg.exit.gross]), [
    ['manual', 103.75, 3.5, 70],
    ['manual', 107.75, 7.5, 150],
  ]);
  assert.deepEqual([snap.gross, snap.fee, snap.net], [220, 10, 210]);
  assert.equal(snap.legs[0].exit.fee, 2.5);
  assert.equal(snap.legs[1].exit.fee, 2.5);
});

test('先平一口後剩餘一口可打到停損，MAE／MFE 各自累計', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[3, 4], [6, 12]]), { slippage: 0, fee: 0 });
  assert.equal(X.flatten(position, bar(m + 1, 101, 101, 101, 101), 'manual', undefined, false, null, 1), false);
  assert.equal(position.legs[0].exit.reason, 'manual');
  X.advance(position, bar(m + 2, 100, 103, 93, 94));
  assert.equal(position.legs[1].exit.reason, 'stop');
  assert.equal(position.legs[1].exit.price, 94);
  const snap = X.snapshot(position);
  assert.equal(snap.complete, true);
  assert.deepEqual(snap.legs.map(leg => [leg.mae, leg.mfe, leg.exit.points, leg.exit.gross]), [
    [0, 1, 1, 20],
    [6, 0, -6, -120],
  ]);
  assert.deepEqual([snap.gross, snap.net], [-100, -100]);
});

test('三口先手動平第一口後，第二口停利觸發其餘保本', () => {
  const position = entry('NQ', 1, bar(m, 100, 100, 100, 100), atm([[2, 4], [3, 6], [4, 8]], true),
    { slippage: 0, fee: 0, touch: true });
  assert.equal(X.flatten(position, bar(m + 1, 101, 101, 101, 101), 'manual', undefined, false, null, 1), false);
  assert.equal(position.legs[0].exit.reason, 'manual');
  assert.equal(position.legs[2].stop, 96);
  // 低點高於進場價，避免同根移到保本後立刻觸發。
  X.advance(position, bar(m + 2, 101, 106, 100.5, 105));
  assert.equal(position.legs[1].exit.reason, 'target');
  assert.equal(position.legs[2].stop, 100);
  assert.equal(position.legs[2].exit, null);
});

test('flatten 區分價格無效與鎖死，已掛 pendingExit 的口不重送', () => {
  const limits = { down: 45, up: 55 };
  const locked = equity(1, 50, atm([[1, 2], [2, 4]]), { slippage: 0 }, limits);
  X.flatten(locked, bar(m + 1, 45, 45, 45, 45), 'manual', limits, false, null, 1);
  assert.equal(locked.flattenStatus, 'locked');
  assert.equal(locked.legs[0].pendingExit, 'manual');
  assert.equal(locked.legs[1].pendingExit, null);
  assert.equal(X.flatten(locked, bar(m + 2, 45, 45, 45, 45), 'manual', limits, false, null, 1), false);
  assert.equal(locked.legs[1].pendingExit, 'manual');
  assert.equal(locked.legs.filter(leg => !leg.exit && !leg.pendingExit).length, 0);

  const invalid = equity(1, 50, atm([[1, 2]]), { slippage: 0 }, limits);
  assert.equal(X.flatten(invalid, bar(m + 1, 40, 40, 40, 40), 'manual', limits), false);
  assert.equal(invalid.flattenStatus, 'invalid');
  assert.equal(invalid.legs[0].exit, null);
  assert.equal(invalid.legs[0].pendingExit, null);
  assert.equal(X.flatten(invalid, bar(m + 1, 40, 40, 40, 40), 'close', limits, true), false);
  assert.equal(invalid.legs[0].pendingExit, 'close');
  assert.equal(X.markLocked(invalid, bar(m + 1, 40, 40, 40, 40), limits), true);
  assert.ok(X.snapshot(invalid).mark);
});
