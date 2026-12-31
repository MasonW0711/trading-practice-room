const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine.js');
E.registerStocks({ '2330': { label: '台積電', etf: false }, '0050': { label: '元大台灣50', etf: true } });

const bar = (m, o, h, l, c, v = 1) => [m, o, h, l, c, v];
const at = s => Date.parse(s) / 60000;
const plan = (legs, be = false, unit = 'points') => ({ legs, be, unit });
const leg = (stop, target) => ({ stop, target });
const closeEnough = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);

test('自動停損成本下限依每張或每口換算，台股跨級距仍達指定價差', () => {
  const stock = E.productFor('2330', '2026-12-30');
  const settings = { ...plan([leg(0.1, 0.2), leg(0.2, 0.4)]), auto: true, costFloor: 2 };
  const scenarios = [{ direction: 1, entryPrice: 50.1, roundTripCost: 250 },
    { direction: -1, entryPrice: 49.95, roundTripCost: 250 }];
  const result = E.applyCostFloor(settings, stock, scenarios);
  assert.deepEqual(result.plan.legs, [leg(.25, .5), leg(.5, 1)]);
  for (const side of scenarios) {
    const { stop } = E.orderLevels(side.entryPrice, side.direction, result.plan.legs[0], 'points', stock);
    assert.ok(Math.abs(stop - side.entryPrice) >= .25 - 1e-8);
  }
  const nq = E.applyCostFloor({ ...settings, legs: [leg(.25, .5)] }, E.products.NQ,
    [{ direction: 1, entryPrice: 100, roundTripCost: 12 }]);
  assert.deepEqual(nq.plan.legs, [leg(1.25, 2.5)]);
  const off = { ...settings, costFloor: 0 };
  assert.equal(E.applyCostFloor(off, stock, scenarios).plan, off);
});

test('暖機曝光計同一交易日及重疊時段，區分已看過、未知與未看過', () => {
  const current = { day: '2026-12-30', marketFrom: 100, marketTo: 200 };
  const sameDay = { day: current.day, marketFrom: 201, marketTo: 300 };
  const overlap = { day: '2026-12-29', marketFrom: 80, marketTo: 100 };
  assert.equal(E.warmupExposure(current, [], []), false);
  assert.equal(E.warmupExposure(current, [], [sameDay]), null);
  assert.equal(E.warmupExposure(current, [overlap], [sameDay]), true);
  assert.equal(E.warmupExposure(current, [sameDay], []), true);
});

test('五項商品點值、跳動與金額換算，停損下取整、停利上取整', () => {
  const values = { NQ: [0.25, 20, 5], ES: [0.25, 50, 12.5], CL: [0.01, 1000, 10], GC: [0.1, 100, 10], TX: [1, 200, 200] };
  for (const [symbol, [tick, point, cash]] of Object.entries(values)) {
    const product = E.products[symbol];
    assert.deepEqual([product.tick, product.point, product.currency], [tick, point, symbol === 'TX' ? 'TWD' : 'USD']);
    assert.equal(E.distance(cash * 1.6, 'money', product, true), tick);
    assert.equal(E.distance(cash * 1.6, 'money', product, false), 2 * tick);
    assert.equal(E.distance(tick, 'points', product, true), tick);
    assert.throws(() => E.distance(cash / 2, 'money', product, true), /最小跳動/);
  }
});

test('做多分口停利，第 1 口停利後下一根開始保本', () => {
  const p = E.enter('NQ', 1, bar(1, 100, 180, 50, 100), plan([leg(1, 2), leg(3, 4)], true));
  assert.deepEqual(p.legs.map(l => [l.stop, l.target]), [[99, 102], [97, 104]]);
  E.settle(p, bar(1, 100, 180, 50, 100));
  assert.equal(p.legs[0].exit, null, '不可回頭使用進場 K 的高低');
  E.settle(p, bar(2, 101, 102, 99.5, 101));
  assert.deepEqual([p.legs[0].exit.price, p.legs[0].exit.reason, p.legs[0].exit.money], [102, 'target', 40]);
  assert.equal(p.legs[1].stop, 100);
  assert.equal(p.legs[1].exit, null, '本根的低點不觸發剛移動的停損');
  E.settle(p, bar(3, 101, 102, 100, 101));
  assert.deepEqual([p.legs[1].exit.reason, p.legs[1].exit.points], ['breakeven', 0]);
});

test('做空金額 ATM 分口、保本跳空與多空同根優先停損', () => {
  const p = E.enter('ES', -1, bar(10, 5000, 5000, 5000, 5000), plan([leg(50, 100), leg(150, 200)], true, 'money'));
  assert.deepEqual(p.legs.map(l => [l.stop, l.target]), [[5001, 4998], [5003, 4996]]);
  E.settle(p, bar(11, 5000, 5000.5, 4998, 4999));
  assert.equal(p.legs[0].exit.money, 100);
  E.settle(p, bar(12, 5001, 5002, 4995, 4998));
  assert.deepEqual([p.legs[1].exit.reason, p.legs[1].exit.price, p.legs[1].exit.money], ['breakeven', 5001, -50]);
  for (const dir of [1, -1]) {
    const ambiguous = E.enter('NQ', dir, bar(1, 100, 100, 100, 100), plan([leg(1, 2)]));
    E.settle(ambiguous, bar(2, 100, 103, 97, 100));
    assert.deepEqual([ambiguous.legs[0].exit.reason, ambiguous.legs[0].exit.points], ['stop', -1]);
  }
});

test('手動或收盤平倉只沖掉剩餘口數，保留先前成交與方向損益', () => {
  for (const dir of [1, -1]) {
    for (const why of ['manual', 'close']) {
      const p = E.enter('TX', dir, bar(1, 100, 100, 100, 100), plan([leg(3, 1), leg(6, 8)]));
      E.settle(p, bar(2, 100, 101, 99, 100));
      E.flatten(p, bar(3, 102, 102, 102, 102), why);
      assert.equal(p.legs[0].exit.reason, 'target');
      assert.deepEqual([p.legs[1].exit.reason, p.legs[1].exit.price, p.legs[1].exit.money], [why, 102, 400 * dir]);
    }
  }
});

test('舊版部位可先平 ATM 最近一口，剩餘口可再全平或打停損', () => {
  const p = E.enter('TX', 1, bar(1, 100, 100, 100, 100), plan([leg(3, 2), leg(6, 8)]));
  E.flatten(p, bar(2, 101, 101, 101, 101), 'manual', 1);
  assert.equal(p.legs[0].exit.reason, 'manual');
  assert.equal(p.legs[0].exit.price, 101);
  assert.equal(p.legs[1].exit, null);
  E.settle(p, bar(3, 100, 100, 93, 94));
  assert.equal(p.legs[1].exit.reason, 'stop');
  assert.deepEqual([p.legs[0].exit.money, p.legs[1].exit.money], [200, -1200]);

  const stock = E.enter('2330', 1, bar(10, 500, 500, 500, 500), plan([leg(5, 3), leg(10, 20)]));
  E.flatten(stock, bar(11, 502, 502, 502, 502), 'manual', 1);
  assert.equal(stock.legs[0].exit.reason, 'manual');
  assert.equal(stock.legs[1].exit, null);
  E.flatten(stock, bar(12, 505, 505, 505, 505), 'manual');
  assert.equal(stock.legs[1].exit.reason, 'manual');
  assert.equal(E.unitOf('2330'), '張');
});

test('舊版手動平倉用開盤價，收盤平倉用收盤價', () => {
  const manual = E.enter('TX', 1, bar(1, 100, 100, 100, 100), plan([leg(3, 6)]));
  E.flatten(manual, bar(2, 101, 110, 95, 108), 'manual');
  assert.equal(manual.legs[0].exit.price, 101);
  assert.equal(manual.legs[0].exit.reason, 'manual');

  const close = E.enter('TX', 1, bar(1, 100, 100, 100, 100), plan([leg(3, 6)]));
  E.flatten(close, bar(2, 101, 110, 95, 108), 'close');
  assert.equal(close.legs[0].exit.price, 108);
  assert.equal(close.legs[0].exit.reason, 'close');
});

test('海外期貨帶 mark 的紀錄可通過 checkedRecord／readBackup', () => {
  const mark = {
    at: '2026-12-01T01:02:00.000Z', price: 96, quantity: 1,
    gross: -80, net: -85, cost: 5, netR: -0.5,
  };
  const record = {
    id: 'nq-mark', run: 'run', symbol: 'NQ', type: 'trade', method: '未填', reason: '未填',
    time: '09:01', period: 1, market: {}, complete: false, direction: 1, entry: 100,
    legs: [{ initialStop: 98, stop: 98, target: 104, exit: null }],
    mark, riskBasis: { version: E.riskVersion, sampleDays: 2, median: 1, mode: 'manual', costFloor: 0 },
  };
  assert.equal(E.checkedRecord({ ...record, legacy: true }).mark.price, 96);
  const backup = { version: E.backupVersion, settings: E.defaults(), records: [record], rounds: [] };
  assert.equal(E.readBackup(JSON.stringify(backup), 'json').records[0].mark.net, -85);
});

test('舊版未平倉紀錄需標 complete:false 才能通過檢查', () => {
  const open = {
    id: 'legacy-open', run: 'run', symbol: 'TX', type: 'trade', method: '未填', reason: '未填',
    time: '09:01', period: 1, market: {}, direction: 1, entry: 100, legacy: true,
    legs: [{ initialStop: 95, stop: 95, target: 110, exit: null }],
    riskBasis: { version: E.riskVersion, sampleDays: 0, median: null, mode: 'manual', costFloor: 0 },
  };
  assert.throws(() => E.checkedRecord(open), /成交紀錄/);
  assert.equal(E.checkedRecord({ ...open, complete: false }).complete, false);
});

test('三口先手動平第一口後，第二口停利才觸發其餘保本', () => {
  const p = E.enter('NQ', 1, bar(1, 100, 100, 100, 100), plan([leg(2, 4), leg(3, 6), leg(4, 8)], true));
  E.flatten(p, bar(2, 101, 110, 90, 105), 'manual', 1);
  assert.equal(p.legs[0].exit.reason, 'manual');
  assert.equal(p.legs[1].exit, null);
  assert.equal(p.legs[2].stop, 96);
  E.settle(p, bar(3, 101, 106, 99, 105));
  assert.equal(p.legs[1].exit.reason, 'target');
  assert.equal(p.legs[2].stop, 100);
  assert.equal(p.legs[2].exit, null);
});

test('1、3、5、15、60 分 K 採同一已播前綴，合成 OHLCV 與時間錨點', () => {
  const rows = [
    bar(100, 10, 13, 9, 12, 2), bar(101, 12, 14, 11, 13, 3),
    bar(103, 13, 15, 8, 9, 4), bar(104, 9, 17, 8, 15, 5),
    bar(105, 15, 99, 1, 88, 100), bar(160, 88, 89, 70, 81, 100),
  ];
  for (const period of E.periods) {
    const result = E.aggregate(rows, 4, period, 100);
    const altered = [...rows.slice(0, 4), bar(105, 3, 99999, -99, 99, 2000)];
    assert.deepEqual(result, E.aggregate(altered, 4, period, 100));
    assert.deepEqual(E.overlayValues(result, E.defaults().overlays),
      E.overlayValues(E.aggregate(altered, 4, period, 100), E.defaults().overlays));
  }
  const five = E.aggregate(rows, 5, 5, 100);
  assert.deepEqual(five.map(({ t, o, h, l, c, v }) => [t, o, h, l, c, v]),
    [[100, 10, 17, 8, 15, 14], [105, 15, 99, 1, 88, 100]]);
  assert.deepEqual(E.aggregate(rows, 6, 60, 100).map(x => x.t), [100, 160]);
});

test('EMA、SMA、布林母體標準差與兩種分 K VWAP 比對已知值', () => {
  const rows = [bar(100, 10, 11, 9, 10, 2), bar(101, 12, 13, 11, 12, 3), bar(102, 14, 18, 12, 14, 5)];
  const options = E.defaults().overlays;
  for (const key of ['ema', 'sma', 'bb']) options[key].period = key === 'ema' ? 3 : 2;
  const bars = E.aggregate(rows, 3, 1, 100);
  const values = E.overlayValues(bars, options);
  assert.deepEqual(values.map(v => v.ema), [10, 11, 12.5]);
  assert.deepEqual(values.map(v => v.sma), [null, 11, 13]);
  assert.deepEqual(values.map(v => [v.down, v.mid, v.up]), [[null, null, null], [9, 11, 13], [11, 13, 15]]);
  closeEnough(values[2].vwap, (2 * 10 + 3 * 12 + 5 * (44 / 3)) / 10);
  closeEnough(E.aggregate(rows, 3, 5, 100, 'close')[0].vwap, 12.6);
  assert.equal(E.aggregate([bar(100, 1, 1, 1, 1, 0)], 1, 1, 100)[0].vwap, null);
});

function session(start, shown, end) {
  return { start: at(start), end: at(end), section: '電子盤',
    rows: shown.map(t => bar(at(t), 100, 100, 100, 100)) };
}

test('美股夏令、冬令、Good Friday 及固定時間大缺口', () => {
  const cases = [
    ['2026-03-08T18:00-04:00', '2026-03-09T09:30-04:00', '2026-03-09T09:31-04:00', '21:30'],
    ['2026-11-01T18:00-05:00', '2026-11-02T09:30-05:00', '2026-11-02T09:31-05:00', '22:30'],
  ];
  const s = E.defaults();
  for (const [start, a, b, taipei] of cases) {
    const set = session(start, [a, b], b);
    assert.equal(E.startingIndex(set, s), 0);
    assert.equal(E.clock(set.rows[0][0]), taipei);
    assert.equal(E.clock(set.rows[0][0], E.chicago), '08:30');
  }
  const gap = session('2026-12-23T18:00-05:00', ['2026-12-23T23:58-05:00', '2026-12-24T09:30-05:00',
    '2026-12-24T09:31-05:00'], '2026-12-24T16:59-05:00');
  assert.equal(E.startingIndex(gap, { ...s, start: 'fixed', fixed: '15:00' }), -1);
  assert.equal(E.startingIndex(gap, { ...s, start: 'fixed', fixed: '22:27' }), 1);
  const holiday = session('2026-04-02T18:00-04:00', ['2026-04-03T09:30-04:00', '2026-04-03T09:31-04:00'],
    '2026-04-03T09:31-04:00');
  assert.equal(E.startingIndex(holiday, s), -1);
});

test('台指日盤、夜盤交易日，匯入 CSV 排序、缺分鐘與來源', () => {
  const csv = '\ufefftimestamp,open,high,low,close,volume,session_date\r\n' +
    '2026-12-29 08:46:00,20000,20001,19999,20001,6,\r\n' +
    '2026-12-29T08:45:00+08:00,19998,20002,19997,20000,9,\r\n' +
    '2026-12-29T15:01:00+08:00,20001,20002,19999,20000,3,2026-12-30\r\n' +
    '2026-12-30T00:01:00+08:00,20000,20002,19999,20001,4,2026-12-30';
  const [day, night] = E.candlesFromCSV(csv, 'TX');
  assert.equal(day.source, '使用者匯入 CSV');
  assert.equal(day.rows[0][1], 19998);
  assert.equal(E.startingIndex(day, { ...E.defaults(), symbol: 'TX', start: 'day' }), 0);
  assert.equal(E.startingIndex(night, { ...E.defaults(), symbol: 'TX', start: 'day' }), -1);
  assert.deepEqual([night.section, night.day], ['夜盤', '2026-12-30']);
  assert.equal(E.range([day, night]).between, 539);
  assert.throws(() => E.candlesFromCSV(csv.replace('20000,20001', '20000.25,20001'), 'TX'), /最小跳動/);
  assert.throws(() => E.candlesFromCSV(csv.replace('08:46:00', '08:45:00'), 'TX'), /重複/);
  assert.throws(() => E.candlesFromCSV(csv.replace('12-29 08', '12-32 08'), 'TX'), /整分鐘/);
});

function backupFixture() {
  const settings = E.defaults();
  settings.methods = ['順勢回拉', '開盤突破'];
  settings.capital = { TWD: 250000, USD: 18000 };
  const record = { id: 'r', run: 'test', symbol: 'NQ', day: null, type: 'observe', time: '22:31',
    method: '觀望', reason: '=公式前綴，理由含 "報價"\n以及換行', period: 5, market: { 趨勢: '向上' } };
  return { version: 1, settings, records: [record] };
}

test('設定、練習與進行中進度保存，JSON／UTF-8 CSV 往返', () => {
  const original = backupFixture();
  const map = new Map();
  const storage = { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) };
  const current = original.records.map(record => ({ ...record,
    riskBasis: { version: E.riskVersion, sampleDays: 2, median: 3 } }));
  const state = { settings: original.settings, records: current, active: { index: 4 } };
  E.saveState(storage, state);
  assert.deepEqual(E.loadState(storage), { ...state,
    settings: { ...state.settings, capital: { ...state.settings.capital, STOCK: 0 } }, writer: null });
  const migrated = E.readBackup(JSON.stringify(original), 'json');
  assert.equal(migrated.version, 3);
  assert.equal(migrated.records[0].legacy, true);
  assert.equal(migrated.settings.atm.auto, true);
  assert.deepEqual(migrated.settings.capital, { ...original.settings.capital, STOCK: 0 });
  const csv = E.backupCSV(original.settings, current);
  assert.ok(csv.includes("'=公式前綴"));
  assert.deepEqual(E.readBackup(csv, 'csv'), { ...migrated, records: current });
});

test('暖機限於前期同合約，VWAP 依時段重置，斷點標記不讀未播行情', () => {
  const old = { start: 50, end: 99, source: '官方', contract: '202611', section: '日盤', rows: [[50, 7, 7, 7, 7, 1]] };
  const prior = { ...old, start: 100, end: 199, contract: '202612', rows: [[100, 10, 12, 8, 10, 2]] };
  const current = { ...prior, start: 200, end: 299, rows: [[220, 20, 24, 18, 22, 3], [221, 50, 50, 50, 50, 9]] };
  const future = { ...current, start: 300, rows: [[300, 201, 202, 198, 200, 55]] };
  const previous = E.precedingSessions([old, prior, current, future], current, 'TX');
  assert.deepEqual(previous, [prior]);
  const bars = E.chartBars(previous, current, 1, 1, 'TX', { source: 'close', start: 'session' });
  assert.deepEqual(bars.map(x => [x.c, x.vwap, x.gap ?? 0]), [[10, 10, 0], [22, 22, 20]]);
  assert.equal(E.chartBars([], { ...current, section: '夜盤' }, 1, 1, 'TX',
    { start: 'main' })[0].vwap, null);
  const plan = E.practicePlan(E.defaultATM('TX'), E.products.TX, [], current, 0, 'TX');
  assert.deepEqual([plan.median, plan.recentSampleBars, plan.plan.legs[0]], [null, 0, { stop: 20, target: 40 }]);
  const minute = at('2026-12-30T08:45+08:00');
  const today = { ...current, day: '2026-12-30', start: minute, end: minute + 299,
    rows: [[minute, 100, 104, 98, 100, 3], [minute + 1, 100, 200, 25, 150, 9]] };
  const yesterday = { ...today, day: '2026-12-29', start: minute - 1440, end: minute - 1141,
    rows: Array.from({ length: 30 }, (_, n) => [minute - 1439 + n, 100, 110, 98, 100, 3]) };
  const twoLegs = { ...E.defaultATM('TX'), legs: [{ stop: 10, target: 20 }, { stop: 5, target: 30 }] };
  const mixed = E.practicePlan(twoLegs, E.products.TX, [today, yesterday], today, 0, 'TX');
  assert.deepEqual([mixed.historicalMedian, mixed.recentMedian, mixed.median, mixed.sampleDays], [12, null, 12, 1]);
  assert.deepEqual(mixed.plan.legs, [{ stop: 24, target: 48 }, { stop: 12, target: 24 }]);
  assert.deepEqual(E.practicePlan(twoLegs, E.products.TX, [yesterday],
    { ...today, rows: today.rows.slice(0, 1) }, 0, 'TX'), mixed);
  assert.ok(E.practicePlan({ ...twoLegs, auto: false }, E.products.TX, [yesterday], today, 0, 'TX').shortStop);
  const higher = E.practicePlan(twoLegs, E.products.TX, [yesterday],
    { ...today, rows: [[minute, 100, 121, 100, 100, 3]] }, 0, 'TX');
  assert.equal(higher.plan.legs[0].stop, 24);
});

test('風險試用、近期少於十根與歷史基準的 1.5 倍上限', () => {
  const min = at('2026-12-30T08:45+08:00');
  const rows = [[min, 100, 300, 100, 100, 1],
    ...Array.from({length: 11}, (_, index) => [min + index + 1, 100, 150, 100, 100, 1])];
  const current = {start: min, end: min + 299, day: '2026-12-30', source: '官方', section: '日盤', rows};
  const prior = {...current, day: '2026-12-29', start: min - 1440, end: min - 1141,
    rows: Array.from({length: 60}, (_, index) => [min - 1440 + index, 100, 110, 100, 100, 1])};
  const plan = (index, sheet = current, history = [prior]) =>
    E.practicePlan(E.defaultATM('TX'), E.products.TX, history, sheet, index, 'TX');
  assert.equal(plan(0).plan.legs[0].stop, 20);
  assert.deepEqual([plan(9).recentSampleBars, plan(9).recentMedian, plan(9).median], [9, null, 10]);
  assert.deepEqual([plan(10).recentSampleBars, plan(10).recentMedian, plan(10).median], [10, 50, 15]);
  assert.deepEqual(plan(10).plan.legs[0], {stop: 30, target: 60});
  const recentBeforeGap = rows.slice(0, 10);
  const afterGap = {...current, rows: [...recentBeforeGap, [min + 40, 100, 160, 100, 100, 1]]};
  assert.deepEqual([plan(10, afterGap).recentSampleBars, plan(10, afterGap).recentMedian], [1, null]);
  const trial = plan(10, current, []);
  assert.deepEqual([trial.median, trial.sampleDays, trial.plan.legs[0].stop], [null, 0, 20]);
  assert.equal(E.isFormal({riskBasis: {version: E.riskVersion, sampleDays: 0}}), false);
});

test('收盤前窗口不足時補先前交易日末段 30 分鐘，盤中缺口與當天未來資料不補入', () => {
  const start = at('2026-12-30T08:45+08:00');
  const session = (day, start, swing) => ({
    day, start, end: start + 299, source: '官方', section: '日盤',
    rows: Array.from({ length: 300 }, (_, i) => bar(start + i, 100, 100 + swing, 100, 100)),
  });
  const today = session('2026-12-30', start, 1);
  const prior = session('2026-12-29', start - 1440, 12);
  prior.rows[269] = bar(prior.start + 269, 100, 900, 100, 100);
  const future = session('2026-12-31', start + 1440, 1000);
  const plan = (index, history = [future, prior], current = today) =>
    E.practicePlan(E.defaultATM('TX'), E.products.TX, history, current, index, 'TX');
  const close = plan(295);
  assert.deepEqual([close.historicalMedian, close.sampleDays, close.historicalBackfillDays, close.plan.legs[0].stop],
    [12, 1, 1, 24]);
  assert.deepEqual(plan(295, [prior], { ...today, rows: today.rows.slice(0, 296) }), close);
  assert.equal(plan(1).historicalBackfillDays, 0);
  const missingMidday = { ...prior, rows: prior.rows.filter(row => row[0] < prior.start + 120 || row[0] >= prior.start + 150) };
  assert.equal(plan(119, [missingMidday]).sampleDays, 0);
  assert.equal(plan(295, [{ ...prior, rows: prior.rows.slice(0, 270) }]).sampleDays, 0);
});

test('舊備份省略本金或保證金時保留現值，明訂零值則還原零值', () => {
  const current = { capital: { TWD: 500000, USD: 20000, STOCK: 150000 }, marginBook: { TX: 180000, NQ: 12500 } };
  const backup = backupFixture();
  delete backup.settings.capital;
  delete backup.settings.marginBook;
  for (const [data, format] of [[JSON.stringify(backup), 'json'], [E.backupCSV(backup.settings, backup.records), 'csv']]) {
    const { settings } = E.readBackup(data, format, current);
    assert.deepEqual(settings.capital, current.capital);
    assert.deepEqual(settings.marginBook, current.marginBook);
  }
  backup.settings.capital = { TWD: 0, USD: 0 };
  backup.settings.marginBook = { TX: 0 };
  const restored = E.readBackup(JSON.stringify(backup), 'json', current).settings;
  assert.deepEqual(restored.capital, { TWD: 0, USD: 0, STOCK: 150000 });
  assert.deepEqual(restored.marginBook, { TX: 0 });
  assert.throws(() => E.checkedSettings({ ...restored, marginBook: { TX: -1 } }), /每口保證金/);
});

test('台股、ETF 報價階梯與日期版規則可雙向跨級距', () => {
  const share = E.productFor('2330', '2026-12-30');
  const etf = E.productFor('0050', '2026-12-30');
  for (const [below, exact, above] of [[9.99, 10, 10.05], [49.95, 50, 50.1],
    [99.9, 100, 100.5], [499.5, 500, 501], [999, 1000, 1005]]) {
    assert.equal(E.moveTicks(exact, -1, share), below);
    assert.equal(E.moveTicks(exact, 1, share), above);
    assert.equal(E.tickDistance(above, below, share), -2);
  }
  assert.equal(E.moveTicks(1000, 1, E.productFor('2330', '2027-07-05')), 1001);
  assert.equal(E.moveTicks(50, -1, etf), 49.99);
  assert.equal(E.moveTicks(50, 1, etf), 50.05);
  assert.deepEqual(E.stockLimits(100.5, share), { up: 110.5, down: 90.5, settlement: 100.5 });
  assert.deepEqual(E.orderLevels(100, 1, { stop: 0.05, target: 0.2 }, 'points', share), { stop: 99.9, target: 100.5 });
});

test('台股 CSV 保存 09:00、股數、開盤競價基準及真實 13:30 單價撮合列', () => {
  const csv = 'timestamp,open,high,low,close,volume,reference_price,day_trade,short_allowed\n' +
    '2026-12-30 09:00,100,101,99,100,1250,100,1,0\n' +
    '2026-12-30 13:30,103,103,103,103,20000,,,\n';
  const [session] = E.candlesFromCSV(csv, '2330');
  assert.equal(E.startingIndex(session, { start: 'stock' }), 0);
  assert.deepEqual([session.dayTrade, session.shortAllowed, session.volumeUnit, session.closeAuction], [true, false, '股', true]);
  assert.deepEqual(session.rows.at(-1).slice(1), [103, 103, 103, 103, 20000, 'auction']);
  assert.throws(() => E.candlesFromCSV(csv.replace('103,103,103,103', '103,104,103,103'), '2330'), /單一成交價/);
  assert.throws(() => E.candlesFromCSV(csv.replace('100,101,99,100', '100,120,99,100'), '2330'), /上下限/);
  assert.throws(() => E.candlesFromCSV(csv.replace('13:30,', '13:26,'), '2330'), /集合競價等候/);
  assert.throws(() => E.candlesFromCSV(csv.replace('13:30,', '13:31,'), '2330'), /交易時段/);
});

test('同日分批匯入台股 CSV 保留資格、重算收盤標記並拒絕矛盾資料', () => {
  const head = 'timestamp,open,high,low,close,volume,reference_price,day_trade,short_allowed\n';
  const [first] = E.candlesFromCSV(head + '2026-12-30 09:00,100,101,99,100,10000,100,1,0\n', '2330');
  const [last] = E.candlesFromCSV(head + '2026-12-30 13:30,103,103,103,103,20000,,,\n', '2330');
  const merged = E.mergeCSVSession(first, last);
  assert.equal(merged.rows.length, 2);
  assert.deepEqual([merged.limits, merged.dayTrade, merged.shortAllowed, merged.closeAuction], [first.limits, true, false, true]);
  assert.throws(() => E.mergeCSVSession(first, { ...last, shortAllowed: true }), /不一致/);
  assert.throws(() => E.mergeCSVSession(first, { ...last, rows: [[last.end, 120, 120, 120, 120, 1500, 'auction']] }), /上下限/);
});

test('跨商品揭露依法定交易日與夜盤重疊時間判斷，末根觀望仍正式', () => {
  const ny = { day: '2026-12-29', symbol: 'NQ', section: '電子盤', ended: true,
    marketFrom: at('2026-12-29T22:30+08:00'), marketTo: at('2026-12-29T23:00+08:00') };
  const night = { day: '2026-12-30', symbol: 'TX', section: '夜盤',
    marketFrom: at('2026-12-29T15:00+08:00'), marketTo: at('2026-12-30T04:59+08:00') };
  assert.equal(E.crossMarketReveal([ny], night, () => null), true);
  assert.equal(E.crossMarketReveal([{ ...ny, ended: false }], night, () => null), false);
  assert.equal(E.crossMarketReveal([ny], { ...night, marketFrom: night.marketTo }, () => null), false);
  assert.equal(E.crossMarketReveal([ny], { ...ny, symbol: 'ES' }, () => null), true);
  const obs = { type: 'observe', terminal: true, riskBasis: { version: E.riskVersion, sampleDays: 0 } };
  assert.equal(E.isFormal(obs), true);
  assert.equal(E.isFormal({ ...obs, terminal: false }), false);
});

test('長 EMA 斜率可與目前 EMA 上下方相反', () => {
  const bars = [...Array.from({ length: 30 }, (_, i) => ({ c: 100 - i })), { c: 85 }];
  const options = E.defaults().overlays;
  const market = E.marketState(bars, E.overlayValues(bars, options), options);
  assert.equal(market.趨勢, '向下');
  assert.equal(market.EMA, '上方');
});

test('逐筆解碼保留同秒順序，無官方逐筆時明確使用 OHLC', () => {
  const data = { rows: [[100, 20, 21, 19, 19, 1]], ticks: [Buffer.from([0, 0, 0, 2, 3, 3]).toString('base64')] };
  assert.deepEqual(E.tickPath(data, 0), [[0, 20], [0, 21], [3, 19]]);
  assert.equal(E.tickPath({ rows: data.rows }, 0), null);
});

test('多分頁依 ID 合併與中斷遺留回合，期望值可納入鎖死估值', () => {
  const map = new Map();
  const storage = { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) };
  const original = backupFixture();
  const first = { settings: original.settings, records: [original.records[0]], rounds: [], active: null };
  const stale = { ...first, records: [{ ...original.records[0], id: 'other' }] };
  E.saveState(storage, first);
  E.saveState(storage, stale);
  assert.equal(E.loadState(storage).records.length, 2);
  assert.equal(E.mergeLedger([{ id: 'r', revision: 2, day: '2026-12-31' }],
    [{ id: 'r', revision: 1, day: null }])[0].day, '2026-12-31');
  const riskBasis = {version: E.riskVersion, sampleDays: 2};
  const result = E.expectancy([
    { complete: true, riskBasis, netR: -1, alternate: { complete: true, netR: 2 } },
    { complete: true, riskBasis, legacy: true, netR: 1000 },
    { complete: true, riskBasis, netR: 1, alternate: { complete: false } },
  ]);
  assert.deepEqual(result, { n: 1, conservative: { mean: -1, win: 0 }, optimistic: { mean: 2, win: 1 } });
  const locked = { complete: false, riskBasis, netR: null, mark: { netR: -4 }, alternate: { complete: true, netR: 1 } };
  assert.deepEqual(E.expectancy([locked]), { n: 1, conservative: { mean: -4, win: 0 }, optimistic: { mean: 1, win: 1 } });
  assert.equal(E.expectancy([locked], false).n, 0);
  const abandoned = { id: 'abandoned', ended: false, revision: 2, day: '2026-12-31', drawNumber: 2 };
  const active = { id: 'active', ended: false };
  const resume = { rounds: [abandoned, active], active, records: [{ run: 'abandoned', day: null }] };
  assert.equal(E.interruptOrphanedRounds(resume), true);
  assert.deepEqual([abandoned.ended, abandoned.early, abandoned.interrupted, abandoned.revision], [true, true, true, 3]);
  assert.equal(active.ended, false);
  assert.equal(resume.records[0].day, '2026-12-31');
  assert.equal(E.interruptOrphanedRounds(resume), false);
  const terminalTrade = { ...original.records[0], type: 'trade', direction: 1, entry: 100,
    entryPrecision: 'close', legs: [{ initialStop: 99, stop: 99, target: 102,
      exit: { price: 100, points: 0, money: 0, time: '22:31', reason: 'close' } }] };
  const imported = E.readBackup(JSON.stringify({ ...original, version: 2, records: [terminalTrade] }), 'json');
  assert.equal(imported.records[0].legacy, true);
});

test('備份拒絕錯誤商品 ATM 與觀望的偽造出場欄位', () => {
  const corrupt = backupFixture();
  corrupt.settings.atmBook.ES = {};
  assert.throws(() => E.readBackup(JSON.stringify(corrupt), 'json'), /ATM/);
  const corruptRecord = backupFixture();
  corruptRecord.records[0].legs = 'invalid';
  assert.throws(() => E.readBackup(JSON.stringify(corruptRecord), 'json'), /觀望/);
  delete corruptRecord.records[0].legs;
  corruptRecord.records[0].section = '=INVALID()';
  assert.throws(() => E.readBackup(JSON.stringify(corruptRecord), 'json'), /欄位/);
});
