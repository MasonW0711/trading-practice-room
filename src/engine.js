const Engine = (() => {
  'use strict';
  const products = {
    NQ: { label: '那斯達克 100 期貨', tick: 0.25, point: 20, decimals: 2, currency: 'USD' },
    ES: { label: '標普 500 期貨', tick: 0.25, point: 50, decimals: 2, currency: 'USD' },
    CL: { label: 'WTI 原油期貨', tick: 0.01, point: 1000, decimals: 2, currency: 'USD' },
    GC: { label: '黃金期貨', tick: 0.1, point: 100, decimals: 1, currency: 'USD' },
    TX: { label: '臺股期貨', tick: 1, point: 200, decimals: 0, currency: 'TWD' },
  };
  const accountLabels = { STOCK: '台股 TWD', TWD: '台幣期貨 TWD', USD: '美元期貨 USD' };
  const accountKey = product => product.kind === 'stock' ? 'STOCK' : product.currency;
  const isStock = symbol => products[symbol]?.kind === 'stock';
  const marketOf = symbol => isStock(symbol) ? 'stock' : 'futures';
  const localProduct = symbol => symbol === 'TX' || isStock(symbol);
  const unitOf = symbol => isStock(symbol) ? '張' : '口';
  const stockSection = '台股日盤';
  const stockBands = [[0, 1], [1000, 5], [5000, 10], [10000, 50], [50000, 100], [100000, 500]];
  const etfBands = [[0, 1], [5000, 5]];
  const laterStockBands = [...stockBands.slice(0, -1), [100000, 100]];
  const bandsOf = product => product.etf ? etfBands : product.day >= '2027-07-05' ? laterStockBands : stockBands;
  const productFor = (symbol, day) => isStock(symbol) ? { ...products[symbol], day } : products[symbol];

  function registerStocks(catalog) {
    for (const [symbol, spec] of Object.entries(catalog || {})) {
      if (!/^\d{4,6}[A-Z]?$/.test(symbol) || typeof spec?.label !== 'string' || typeof spec.etf !== 'boolean') continue;
      products[symbol] = {
        label: spec.label, etf: spec.etf, exchange: spec.exchange, kind: 'stock',
        tick: 0.01, point: 1000, decimals: 2, currency: 'TWD',
      };
    }
  }

  function snapPrice(price, direction, product) {
    const rounding = direction < 0 ? Math.floor : direction > 0 ? Math.ceil : Math.round;
    const epsilon = direction < 0 ? 1e-8 : direction > 0 ? -1e-8 : 0;
    if (product.kind !== 'stock') {
      return Number((rounding(price / product.tick + epsilon) * product.tick).toFixed(product.decimals));
    }
    const cents = price * 100;
    const [low, step] = bandsOf(product).findLast(([edge]) => cents + 1e-8 >= edge) || [0, 1];
    return Math.max(1, low + rounding((cents - low) / step + epsilon) * step) / 100;
  }

  function stockTickIndex(price, product) {
    const cents = Math.round(snapPrice(price, 0, product) * 100);
    const bands = bandsOf(product);
    let ticks = 0;
    for (const [i, [low, step]] of bands.entries()) {
      const end = bands[i + 1]?.[0] ?? Infinity;
      ticks += (Math.min(cents, end) - low) / step;
      if (cents <= end) break;
    }
    return ticks;
  }

  function moveTicks(price, steps, product) {
    if (product.kind !== 'stock') return snapPrice(price + steps * product.tick, 0, product);
    let index = Math.max(1, stockTickIndex(price, product) + steps);
    const bands = bandsOf(product);
    for (const [i, [low, step]] of bands.entries()) {
      const width = ((bands[i + 1]?.[0] ?? Infinity) - low) / step;
      if (index <= width) return (low + index * step) / 100;
      index -= width;
    }
  }

  function tickDistance(from, to, product) {
    return product.kind === 'stock' ? stockTickIndex(to, product) - stockTickIndex(from, product) :
      Math.round((to - from) / product.tick);
  }
  const periods = [1, 3, 5, 15, 60];
  const indicators = {
    ema: { label: 'EMA', color: '#ffd178', period: 9 },
    sma: { label: 'SMA', color: '#82b5ff', period: 20 },
    bb: { label: '布林通道', color: '#c19cff', period: 20 },
    vwap: { label: 'VWAP', color: '#53ddd2' },
  };
  const exitLabels = { stop: '停損', target: '停利', breakeven: '保本', manual: '手動', close: '收盤' };
  const taipei = 'Asia/Taipei';
  const newYork = 'America/New_York';
  const chicago = 'America/Chicago';
  const formatters = new Map();
  const storageKey = 'manual-futures-practice.v1';
  const riskVersion = 'stage2-2';
  const stockRiskVersion = 'stage3-2';
  const stockCostRiskVersion = 'stage3-stock-cost';
  const stockRiskVersions = [stockCostRiskVersion, stockRiskVersion, 'stage3-1'];
  const costRiskVersion = 'stage3-futures-cost';
  const riskVersions = [...stockRiskVersions, costRiskVersion, riskVersion, 'stage2-1'];
  const backupVersion = 3;
  const base = {
    symbol: 'NQ', layout: 'side', periodA: 5, periodB: 1, redUp: false, exchangeClock: false,
    start: 'us', fixed: '21:30', speed: 4, winRateWarning: 50,
    methods: ['突破', '拉回', '反轉'], capital: { TWD: 0, USD: 0, STOCK: 0 }, marginBook: {},
    atm: { unit: 'points', be: false, auto: true, legs: [{ stop: 10, target: 20 }] }, atmBook: {}, executionBook: {},
    overlays: {
      ema: { on: true, period: 9 }, sma: { on: false, period: 20 },
      bb: { on: false, period: 20, sigma: 2 }, vwap: { on: true, source: 'typical', start: 'session' },
    },
  };

  function defaultATM(symbol) {
    const stop = isStock(symbol) ? 0.5 : { NQ: 10, ES: 4, CL: 0.2, GC: 2, TX: 20 }[symbol];
    return { unit: 'points', be: false, auto: true, legs: [{ stop, target: stop * 2 }] };
  }

  function defaults() {
    return JSON.parse(JSON.stringify(base));
  }

  function clock(minute, zone = taipei) {
    if (!formatters.has(zone)) {
      formatters.set(zone, new Intl.DateTimeFormat('en-GB', {
        timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }));
    }
    return formatters.get(zone).format(minute * 60000);
  }

  function range(sessions) {
    const days = [...new Set(sessions.map(x => x.day))].sort();
    return {
      first: days[0], last: days.at(-1), days: days.length,
      bars: sessions.reduce((n, s) => n + s.rows.length, 0),
      missing: sessions.reduce((n, s) => n + s.end - s.start + 1 - s.rows.length, 0),
      between: sessions.reduce((n, s) => n + s.rows.at(-1)[0] - s.rows[0][0] + 1 - s.rows.length, 0),
      zero: sessions.reduce((n, s) => n + s.rows.filter(bar => !bar[5]).length, 0),
      missingOpen: sessions.reduce((n, s) => n + s.rows[0][0] - s.start, 0),
      missingIntraday: sessions.reduce((n, s) => {
        if (s.section !== stockSection) return n + s.rows.at(-1)[0] - s.rows[0][0] + 1 - s.rows.length;
        const continuous = s.rows.filter(row => row[0] < s.end - 5);
        return n + Math.max(0, s.end - 5 - Math.min(s.rows[0][0], s.end - 5) - continuous.length);
      }, 0),
      missingAuctions: sessions.filter(s => s.section === stockSection && s.rows.at(-1)[6] !== 'auction').length,
      openingVolumeMissing: sessions.filter(s => s.rows[0][6] === 'volume-missing').length,
      openingMismatchDays: sessions.filter(s => s.openCheck?.status === 'mismatch').length,
    };
  }

  function startingIndex(session, settings) {
    if (settings.start === 'day' && session.section !== '日盤') return -1;
    if (settings.start === 'stock' && session.section !== stockSection) return -1;
    const zone = settings.start === 'us' ? newYork : taipei;
    const wanted = settings.start === 'us' ? '09:30' : settings.start === 'day' ? '08:45' :
      settings.start === 'stock' ? '09:00' : settings.fixed;
    const target = timeInSession(session, wanted, zone);
    const rows = session.rows;
    if (target === null || (settings.start === 'us' && !cashTradingDay(dateAt(target, newYork))) ||
        target < rows[0][0] - 5 || target >= rows.at(-1)[0]) return -1;
    const index = rows.findIndex(row => row[0] >= target);
    return index >= 0 && index < rows.length - 1 && rows[index][0] - target <= 5 ? index : -1;
  }

  function timeInSession(session, wanted, zone) {
    const [h, m] = wanted.split(':').map(Number);
    const start = session.start;
    const startClock = clock(start, zone).split(':').map(Number);
    const offset = (h * 60 + m - startClock[0] * 60 - startClock[1] + 1440) % 1440;
    const target = start + offset;
    return target <= session.end && clock(target, zone) === wanted ? target : null;
  }

  function aggregate(rows, count, period, anchor, vwapSource = 'typical', vwapStart = anchor) {
    const bars = [];
    let value = 0;
    let volume = 0;
    let previous = anchor - 1;
    for (let i = 0; i < count; i++) {
      const [t, o, h, l, c, v] = rows[i];
      const slot = anchor + Math.floor((t - anchor) / period) * period;
      const gap = t - previous - 1;
      previous = t;
      if (t >= vwapStart) {
        value += (vwapSource === 'close' ? c : (h + l + c) / 3) * v;
        volume += v;
      }
      const vwap = volume ? value / volume : null;
      const last = bars.at(-1);
      if (last?.t === slot) {
        last.h = Math.max(last.h, h);
        last.l = Math.min(last.l, l);
        last.c = c;
        last.v += v;
        last.vwap = vwap;
      } else {
        bars.push({ t: slot, o, h, l, c, v, vwap });
      }
      if (rows[i][6] === 'volume-missing') bars.at(-1).volumeMissing = true;
      if (gap >= 15) bars.at(-1).gap = Math.max(bars.at(-1).gap || 0, gap);
    }
    return bars;
  }

  function precedingSessions(sessions, current, symbol) {
    const previous = sessions.filter(item => item.source === current.source && item.rows.at(-1)[0] < current.start)
      .sort((a, b) => b.start - a.start);
    const view = [];
    for (const item of previous) {
      if (symbol === 'TX' && item.contract !== current.contract) break;
      view.unshift(item);
      if (view.length === 6) break;
    }
    return view;
  }

  function chartBars(previous, current, count, period, symbol, vwap) {
    return [...previous, current].flatMap(item => {
      let from = item.start;
      if (vwap.start === 'main') {
        const target = isStock(symbol) ? item.start : symbol === 'TX'
          ? (item.section === '日盤' ? item.start : null)
          : timeInSession(item, '09:30', newYork);
        from = target !== null && (localProduct(symbol) || cashTradingDay(dateAt(target, newYork))) ? target : Infinity;
      }
      const bars = aggregate(item.rows, item === current ? count : item.rows.length,
        period, item.start, vwap.source, from);
      if (bars.length) bars[0].sessionStart = true;
      return bars;
    });
  }

  function executionRules(settings, symbol) {
    return settings.executionBook?.[symbol] || (isStock(symbol) ?
      { slippage: 1, fee: 0, feeDiscount: 1, touch: false } : { slippage: 1, fee: 0, touch: false });
  }

  function practicePlan(atm, product, sessions, current, index, symbol) {
    const zone = localProduct(symbol) ? taipei : newYork;
    const decisionAt = current.rows[index][0] + (isStock(symbol) && current.rows[index][0] === current.end ? 0 : 1);
    const wanted = clock(decisionAt, zone);
    const similar = [];
    let sampleDays = 0;
    let historicalBackfillDays = 0;
    const history = sessions.filter(item => item.day < current.day && item.section === current.section &&
      item.source === current.source && item.rows.at(-1)[0] < current.start)
      .sort((left, right) => right.start - left.start);
    for (const item of history) {
      const target = timeInSession(item, wanted, zone);
      if (target === null) continue;
      const start = item.rows.findIndex(row => row[0] >= target);
      let window = start < 0 ? [] : item.rows.slice(start, start + 30).filter(row => row[0] < target + 30);
      const nearClose = target > item.end - 30;
      if (window.length < 15 && nearClose) {
        window = item.rows.slice(-30).filter(row => row[0] >= item.end - 29);
        if (window.length >= 15) historicalBackfillDays++;
      }
      if (window.length < 15) continue;
      similar.push(...window);
      if (++sampleDays >= 5) break;
    }
    const recent = current.rows.slice(Math.max(1, index - 19), index + 1).filter(row => row[0] >= decisionAt - 20);
    const rangeMedian = rows => {
      const ranges = rows.map(row => row[2] - row[3]).sort((a, b) => a - b);
      return ranges.length ? (ranges[Math.floor((ranges.length - 1) / 2)] +
        ranges[Math.floor(ranges.length / 2)]) / 2 : null;
    };
    const historicalMedian = rangeMedian(similar);
    const recentMedian = recent.length >= 10 ? rangeMedian(recent) : null;
    const median = historicalMedian === null ? null :
      Math.max(historicalMedian, Math.min(recentMedian ?? historicalMedian, historicalMedian * 1.5));
    let plan = atm;
    if (atm.auto && median !== null) {
      const stop = distance(Math.max(product.tick, 2 * median), 'points', product, false);
      const scale = stop / atm.legs[0].stop;
      plan = { ...atm, unit: 'points', legs: atm.legs.map(leg => {
        const stop = distance(Math.max(product.tick, leg.stop * scale), 'points', product, true);
        return { stop, target: stop * 2 };
      }) };
    }
    return { plan, median, historicalMedian, recentMedian, sampleDays, historicalBackfillDays, recentSampleBars: recent.length,
      shortStop: median !== null && plan.legs.some(leg => distance(leg.stop, plan.unit, product, true) < median) };
  }

  function tickPath(session, index) {
    const encoded = session.ticks?.[index];
    if (!encoded) return null;
    const raw = atob(encoded);
    let cursor = 0, second = 0, price = session.rows[index][1];
    const read = () => {
      let value = 0;
      for (let bit = 0; bit <= 28 && cursor < raw.length; bit += 7) {
        const byte = raw.charCodeAt(cursor++);
        value += (byte & 127) * 2 ** bit;
        if (byte < 128) return value;
      }
      throw new Error('台指期逐筆時間或價格資料異常。');
    };
    const path = [];
    while (cursor < raw.length) {
      second += read();
      const change = read();
      price += change % 2 ? -(change + 1) / 2 : change / 2;
      path.push([second, price]);
    }
    return path;
  }

  function overlayValues(bars, options) {
    const emaN = options.ema.period;
    const smaN = options.sma.period;
    const bbN = options.bb.period;
    const sum = (values) => values.reduce((a, b) => a + b, 0);
    const closes = [];
    let ema = null, trend = null;
    return bars.map(bar => {
      closes.push(bar.c);
      ema = ema === null ? bar.c : ema + (bar.c - ema) * (2 / (emaN + 1));
      trend = trend === null ? bar.c : trend + (bar.c - trend) * (2 / 21);
      const sma = closes.length < smaN ? null : sum(closes.slice(-smaN)) / smaN;
      const window = closes.slice(-bbN);
      const mid = window.length < bbN ? null : sum(window) / bbN;
      const deviation = mid === null ? null : Math.sqrt(sum(window.map(x => (x - mid) ** 2)) / bbN);
      return {
        ema, trend, sma, mid, up: mid === null ? null : mid + deviation * options.bb.sigma,
        down: mid === null ? null : mid - deviation * options.bb.sigma, vwap: bar.vwap,
      };
    });
  }

  function marketState(bars, values, overlays) {
    const current = values.at(-1);
    const previous = values.length >= 25 ? values.at(-6) : null;
    const close = bars.at(-1).c;
    const compare = (x, y) => x === y ? '持平' : x > y ? '上方' : '下方';
    const result = { 趨勢: !previous ? '資料不足' :
      current.trend === previous.trend ? '走平' : current.trend > previous.trend ? '向上' : '向下' };
    for (const [key, spec] of Object.entries(indicators)) {
      if (!overlays[key].on) continue;
      const value = current[key === 'bb' ? 'mid' : key];
      result[spec.label] = value === null ? '資料不足' :
        key !== 'bb' ? compare(close, value) :
        close > current.up ? '上軌外' : close < current.down ? '下軌外' :
        close >= current.mid ? '通道上半' : '通道下半';
    }
    return result;
  }

  function distance(value, unit, product, isStop) {
    const quantity = product.kind === 'stock' ? '張' : '口';
    if (!Number.isFinite(value) || value <= 0) throw new Error(`每${quantity}停損與停利都必須大於 0。`);
    const points = unit === 'money' ? value / product.point : value;
    const ticks = points / product.tick;
    if (ticks < 1 - 1e-8) throw new Error(`每${quantity}停損與停利至少要有一個最小跳動。`);
    if (!Number.isSafeInteger(Math.ceil(ticks))) throw new Error('停損或停利超出可計算範圍。');
    const rounded = isStop ? Math.floor(ticks + 1e-8) : Math.ceil(ticks - 1e-8);
    return Number((rounded * product.tick).toFixed(product.decimals));
  }

  function orderLevels(entry, direction, plan, unit, product) {
    const loss = distance(plan.stop, unit, product, true);
    const profit = distance(plan.target, unit, product, false);
    let stop = snapPrice(entry - direction * loss, direction, product);
    const target = snapPrice(entry + direction * profit, direction, product);
    if (stop === entry) stop = moveTicks(entry, -direction, product);
    return { stop, target };
  }

  function applyCostFloor(plan, product, scenarios) {
    if (!plan.auto || !plan.costFloor || !scenarios.length) return { plan, costFloorDistance: 0 };
    const costFloorDistance = Math.max(product.tick, ...scenarios.map(({ direction, entryPrice, roundTripCost }) => {
      const amount = roundTripCost * plan.costFloor / (product.point * plan.legs.length);
      const level = snapPrice(entryPrice - direction * amount, -direction, product);
      // 低價股下方沒有更低的合法價時，保留要求距離供預估風險提示。
      return Math.max(amount, Math.abs(entryPrice - level));
    }));
    const floor = distance(costFloorDistance, 'points', product, false);
    const legs = plan.legs.map(leg => distance(leg.stop, plan.unit, product, true));
    const scale = floor / Math.min(...legs);
    if (scale <= 1 + 1e-8) return { plan, costFloorDistance: floor };
    return { plan: { ...plan, unit: 'points', legs: legs.map(value => {
      const stop = distance(value * scale, 'points', product, false);
      return { stop, target: stop * 2 };
    }) }, costFloorDistance: floor };
  }

  function stockLimits(reference, product) {
    if (!Number.isFinite(reference) || reference <= 0 || snapPrice(reference, 0, product) !== reference) return null;
    return { up: snapPrice(reference * 1.1, -1, product), down: snapPrice(reference * 0.9, 1, product), settlement: reference };
  }

  function crossMarketReveal(rounds, current, windows) {
    return rounds.some(prior => {
      if (!prior.ended || prior.symbol === current.symbol) return false;
      const bothOverseas = !localProduct(prior.symbol) && !localProduct(current.symbol);
      const daySession = item => item.section === stockSection || item.section === '日盤';
      if (prior.day === current.day && (bothOverseas || (daySession(prior) && daySession(current)))) return true;
      const previous = [prior.marketFrom, prior.marketTo].every(Number.isInteger) ?
        prior : windows(prior);
      return previous && Math.max(previous.marketFrom, current.marketFrom) <= Math.min(previous.marketTo, current.marketTo);
    });
  }

  function warmupExposure(current, viewed, unknown) {
    const match = item => item.day === current.day ||
      Math.max(item.marketFrom, current.marketFrom) <= Math.min(item.marketTo, current.marketTo);
    return viewed.some(match) ? true : unknown.some(match) ? null : false;
  }

  function enter(symbol, direction, bar, atm) {
    const product = products[symbol];
    const entry = bar[4];
    return {
      symbol, direction, entry, minute: bar[0], be: atm.be,
      legs: atm.legs.map(leg => {
        const stop = Number((entry - direction * distance(leg.stop, atm.unit, product, true)).toFixed(product.decimals));
        const target = Number((entry + direction * distance(leg.target, atm.unit, product, false)).toFixed(product.decimals));
        return { initialStop: stop, stop, target, exit: null };
      }),
    };
  }

  function fill(position, leg, price, reason, minute) {
    const product = products[position.symbol];
    const points = Number(((price - position.entry) * position.direction).toFixed(product.decimals));
    leg.exit = { price, reason, minute, points, money: Number((points * product.point).toFixed(2)) };
  }

  function firstNonManualLeg(legs) {
    return legs.find(leg => !leg.exit || leg.exit.reason !== 'manual') ?? null;
  }

  function settle(position, bar) {
    const [minute, open, high, low] = bar;
    if (minute <= position.minute) return;
    const long = position.direction > 0;
    const trigger = firstNonManualLeg(position.legs);
    const awaitingBreakEven = position.be && trigger && !trigger.exit;
    for (const leg of position.legs) {
      if (leg.exit) continue;
      const stopHit = long ? low <= leg.stop : high >= leg.stop;
      const targetHit = long ? high >= leg.target : low <= leg.target;
      if (stopHit) {
        const price = long ? Math.min(open, leg.stop) : Math.max(open, leg.stop);
        fill(position, leg, price, leg.stop === position.entry ? 'breakeven' : 'stop', minute);
      } else if (targetHit) {
        fill(position, leg, leg.target, 'target', minute);
      }
    }
    if (awaitingBreakEven && trigger.exit?.reason === 'target') {
      for (const leg of position.legs) {
        if (!leg.exit) leg.stop = position.entry;
      }
    }
  }

  function flatten(position, bar, reason, quantity = null) {
    const open = position.legs.map((leg, index) => ({ leg, index })).filter(item => !item.leg.exit);
    // 舊版：手動平倉用下一根開盤價；收盤平倉用該根收盤價。
    const fillPrice = reason === 'close' ? bar[4] : bar[1];
    const selected = quantity == null || quantity >= open.length ? open : open.slice()
      .sort((a, b) => Math.abs(a.leg.target - fillPrice) - Math.abs(b.leg.target - fillPrice) || a.index - b.index)
      .slice(0, Math.max(0, quantity));
    for (const { leg } of selected) fill(position, leg, fillPrice, reason, bar[0]);
  }

  function csvRows(input) {
    const rows = [];
    let line = [];
    let field = '';
    let quoted = false;
    let closed = false;
    const text = input.replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch !== '"') field += ch;
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (ch === ',' || ch === '\n' || ch === '\r') {
        line.push(field);
        field = '';
        closed = false;
        if (ch !== ',') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          if (line.some(Boolean)) rows.push(line);
          line = [];
        }
      } else if (ch === '"' && field === '' && !closed) {
        quoted = true;
      } else {
        if (closed || ch === '"') throw new Error('CSV 引號或分隔符號錯誤。');
        field += ch;
      }
    }
    if (quoted) throw new Error('CSV 有未結束的引號。');
    if (field || line.length || closed) rows.push([...line, field]);
    return rows;
  }

  function csvText(rows) {
    return '\uFEFF' + rows.map(row => row.map(value =>
      '"' + String(value ?? '').replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n';
  }

  function dateAt(minute, zone) {
    if (!formatters.has(zone + '/date')) {
      formatters.set(zone + '/date', new Intl.DateTimeFormat('en-CA', {
        timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      }));
    }
    const parts = formatters.get(zone + '/date').formatToParts(minute * 60000);
    return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
  }

  function shiftDate(day, delta) {
    return new Date(Date.parse(day + 'T00:00Z') + delta * 86400000).toISOString().slice(0, 10);
  }

  function weekday(day) {
    return new Date(day + 'T00:00Z').getUTCDay();
  }

  function cashTradingDay(day) {
    const year = Number(day.slice(0, 4));
    const monday = weekday(day) === 1;
    const [, month, date] = day.split('-').map(Number);
    if ([0, 6].includes(weekday(day))) return false;
    if (monday && ((month === 1 || month === 2) && date >= 15 && date <= 21 ||
      month === 5 && date >= 25 || month === 9 && date <= 7)) return false;
    if (month === 11 && weekday(day) === 4 && date >= 22 && date <= 28) return false;
    const fixed = ['01-01', '07-04', '12-25', ...(year >= 2022 ? ['06-19'] : [])];
    for (const item of fixed) {
      const holiday = year + '-' + item;
      const observed = weekday(holiday) === 0 ? shiftDate(holiday, 1) :
        weekday(holiday) === 6 && item !== '01-01' ? shiftDate(holiday, -1) : holiday;
      if (day === observed) return false;
    }
    // 公曆復活節日期減兩天為 Good Friday。
    const a = year % 19, b = Math.floor(year / 100), c = year % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const l = (32 + 2 * e + 2 * Math.floor(c / 4) - h - c % 4) % 7;
    const correction = Math.floor((a + 11 * h + 22 * l) / 451);
    const ordinal = h + l - 7 * correction + 114;
    const easter = new Date(Date.UTC(year, Math.floor(ordinal / 31) - 1, ordinal % 31 + 1)).toISOString().slice(0, 10);
    return day !== shiftDate(easter, -2);
  }

  function localMinute(day, hhmm, zone) {
    const nominal = Date.parse(day + 'T' + hhmm + 'Z') / 60000;
    const [h, m] = clock(nominal, zone).split(':').map(Number);
    const [targetH, targetM] = hhmm.split(':').map(Number);
    const diff = (Date.parse(day + 'T00:00Z') - Date.parse(dateAt(nominal, zone) + 'T00:00Z')) / 60000;
    return nominal + diff + targetH * 60 + targetM - h * 60 - m;
  }

  function candlesFromCSV(text, symbol) {
    const rows = csvRows(text);
    const headers = (rows.shift() || []).map(x => x.trim().toLowerCase());
    const fields = ['timestamp', 'open', 'high', 'low', 'close', 'volume'];
    const columns = fields.map(name => headers.indexOf(name));
    if (!rows.length || columns.some(i => i < 0) || new Set(headers).size !== headers.length) {
      throw new Error('CSV 需要 timestamp,open,high,low,close,volume 六欄及至少一筆行情。');
    }
    if (!Object.hasOwn(products, symbol)) throw new Error('請選擇已載入的商品。');
    const zone = localProduct(symbol) ? taipei : newYork;
    const groups = new Map();
    const timestamps = new Set();
    for (const [i, row] of rows.entries()) {
      const [stamp, ...values] = columns.map(col => row[col]?.trim() ?? '');
      const match = stamp.match(/^(\d{4}-\d\d-\d\d)[ T](\d\d):(\d\d)(?::00)?(Z|[+-]\d\d:\d\d)?$/i);
      const prices = values.map(Number);
      const [o, h, l, c, v] = prices;
      const fail = (reason) => { throw new Error(`CSV 第 ${i + 2} 列：${reason}`); };
      if (!match || !validDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 ||
          values.some(x => !x || !Number.isFinite(Number(x))) ||
          l > Math.min(o, c) || h < Math.max(o, c) || !Number.isSafeInteger(v) || v < 0) {
        fail('請檢查整分鐘時間、OHLC、商品最小跳動及成交量。');
      }
      const [, date, hour, min, offset = '+08:00'] = match;
      const minute = Date.parse(`${date}T${hour}:${min}:00${offset}`) / 60000;
      if (!Number.isSafeInteger(minute) || timestamps.has(minute)) fail('時間無效或重複。');
      timestamps.add(minute);
      const wall = clock(minute, zone);
      const calendar = dateAt(minute, zone);
      const product = productFor(symbol, calendar);
      if (prices.slice(0, 4).some(p => Math.abs(p - snapPrice(p, 0, product)) > product.tick * 1e-6)) {
        fail('價格不符合商品最小跳動。');
      }
      let section = '電子盤';
      let day = wall >= '18:00' ? shiftDate(calendar, 1) : calendar;
      let start = localMinute(shiftDate(day, -1), '18:00', zone);
      let end = localMinute(day, '17:00', zone) - 1;
      if (isStock(symbol)) {
        if (wall >= '13:25' && wall < '13:30') fail('13:25–13:29 為收盤集合競價等候，請只匯入實際撮合列。');
        section = stockSection;
        day = calendar;
        start = localMinute(day, '09:00', zone);
        end = localMinute(day, '13:30', zone);
      } else if (symbol === 'TX') {
        if (wall >= '08:45' && wall < '13:45') {
          section = '日盤';
          day = calendar;
          start = localMinute(day, '08:45', zone);
          end = localMinute(day, '13:45', zone) - 1;
        } else if (wall >= '15:00' || wall < '05:00') {
          section = '夜盤';
          const evening = wall >= '15:00' ? calendar : shiftDate(calendar, -1);
          day = shiftDate(evening, 1);
          while ([0, 6].includes(weekday(day))) day = shiftDate(day, 1);
          const reported = row[headers.indexOf('session_date')]?.trim();
          if (reported) {
            if (!validDate(reported) || reported < day) fail('session_date 交易日格式或日期無效。');
            day = reported;
          }
          start = localMinute(evening, '15:00', zone);
          end = localMinute(shiftDate(evening, 1), '05:00', zone) - 1;
        } else {
          fail('時間超出台指期日盤或夜盤。');
        }
      }
      if (minute < start || minute > end || [0, 6].includes(weekday(day))) fail('時間超出商品交易時段。');
      const id = `csv/${day}/${section}/${start}`;
      if (!groups.has(id)) groups.set(id, { id, day, section, start, end, source: '使用者匯入 CSV', rows: [] });
      const session = groups.get(id);
      const bar = [minute, o, h, l, c, v];
      if (isStock(symbol)) {
        const column = name => row[headers.indexOf(name)]?.trim();
        const reference = column('reference_price');
        if (reference) {
          const limits = stockLimits(Number(reference), product);
          if (!limits || (session.limits && session.limits.settlement !== limits.settlement)) {
            fail('同日開盤競價基準價須一致且符合跳動。');
          }
          session.limits = limits;
        }
        for (const [name, field] of [['day_trade', 'dayTrade'], ['short_allowed', 'shortAllowed']]) {
          const flag = column(name);
          if (!flag) continue;
          if (!['0', '1'].includes(flag) || (session[field] != null && session[field] !== (flag === '1'))) {
            fail(`同日 ${name} 只接受一致的 0 或 1。`);
          }
          session[field] = flag === '1';
        }
        if (minute === end) {
          if (o !== h || o !== l || o !== c || !v) fail('13:30 收盤撮合須為單一成交價及實際成交股數。');
          bar.push('auction');
        }
      }
      session.rows.push(bar);
    }
    const sessions = [...groups.values()];
    for (const session of sessions) {
      session.rows.sort((a, b) => a[0] - b[0]);
      if (isStock(symbol)) checkStockSession(session);
    }
    return sessions.sort((a, b) => a.start - b.start);
  }

  function checkStockSession(session) {
    session.volumeUnit = '股';
    session.closeAuction = session.rows.at(-1)[6] === 'auction';
    if (session.limits && session.rows.some(row => row[2] > session.limits.up || row[3] < session.limits.down)) {
      throw new Error(`CSV ${session.day} 的成交價格超出填寫的開盤競價基準所算上下限。`);
    }
  }

  function mergeCSVSession(previous, received) {
    if (!previous) return received;
    const rows = new Map(previous.rows.map(row => [row[0], row]));
    for (const row of received.rows) rows.set(row[0], row);
    const merged = { ...previous, ...received, rows: [...rows.values()].sort((a, b) => a[0] - b[0]) };
    if (received.section === stockSection) {
      const references = [previous.limits?.settlement, received.limits?.settlement];
      const conflictingFlags = ['dayTrade', 'shortAllowed'].some(flag =>
        previous[flag] != null && received[flag] != null && previous[flag] !== received[flag]);
      if (conflictingFlags || (references.every(Number.isFinite) && references[0] !== references[1])) {
        throw new Error(`CSV ${received.day} 的開盤競價基準或當沖資格與既有資料不一致。`);
      }
      checkStockSession(merged);
    }
    return merged;
  }

  function validDate(value) {
    return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  }

  function checkedSettings(x) {
    if (!x || !Object.hasOwn(products, x.symbol) || !['side', 'stack', 'single'].includes(x.layout) ||
        !periods.includes(x.periodA) || !periods.includes(x.periodB) ||
        typeof x.redUp !== 'boolean' || typeof x.exchangeClock !== 'boolean' ||
        !(isStock(x.symbol) ? ['stock', 'fixed'] : x.symbol === 'TX' ? ['day', 'us', 'fixed'] : ['us', 'fixed']).includes(x.start) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.fixed) || ![1, 2, 4, 10, 30].includes(x.speed) ||
        !Array.isArray(x.methods) || !x.methods.length || x.methods.length > 12 ||
        new Set(x.methods).size !== x.methods.length ||
        x.methods.some(v => typeof v !== 'string' || !v.trim() || v.length > 24) ||
        (!x.overlays || typeof x.overlays !== 'object') ||
        (x.atmBook != null && (typeof x.atmBook !== 'object' || Array.isArray(x.atmBook)))) {
      throw new Error('設定格式不正確。');
    }
    if (x.capital != null && (typeof x.capital !== 'object' ||
        ['TWD', 'USD'].some(code => !Number.isFinite(x.capital[code]) ||
          x.capital[code] < 0 || x.capital[code] > 100000000000) ||
        (x.capital.STOCK != null && (!Number.isFinite(x.capital.STOCK) ||
          x.capital.STOCK < 0 || x.capital.STOCK > 100000000000)))) {
      throw new Error('各市場期初本金須介於 0 至 100,000,000,000。');
    }
    if (x.winRateWarning != null && (!Number.isFinite(x.winRateWarning) ||
        x.winRateWarning < 0 || x.winRateWarning > 100)) {
      throw new Error('打平勝率警告門檻須介於 0% 至 100%。');
    }
    if (x.marginBook != null && (typeof x.marginBook !== 'object' || Array.isArray(x.marginBook) ||
        Object.entries(x.marginBook).some(([symbol, margin]) => !Object.hasOwn(products, symbol) ||
          !Number.isFinite(margin) || margin < 0 || margin > 100000000000))) {
      throw new Error('每口保證金須介於 0 至 100,000,000,000，並按商品設定。');
    }
    for (const [symbol, atm] of [...Object.entries(x.atmBook || {}), [x.symbol, x.atm]]) {
      if (!Object.hasOwn(products, symbol) || !atm || !['money', 'points'].includes(atm.unit) ||
          typeof atm.be !== 'boolean' || (atm.auto != null && typeof atm.auto !== 'boolean') ||
          (atm.costFloor != null && (!Number.isFinite(atm.costFloor) || atm.costFloor < 0 || atm.costFloor > 20)) ||
          !Array.isArray(atm.legs) || !atm.legs.length || atm.legs.length > 12) {
        throw new Error('ATM 設定格式不正確。');
      }
      for (const leg of atm.legs) {
        distance(leg?.stop, atm.unit, products[symbol], true);
        distance(leg?.target, atm.unit, products[symbol], false);
      }
    }
    if (x.executionBook != null && (typeof x.executionBook !== 'object' || Array.isArray(x.executionBook))) {
      throw new Error('成交設定格式不正確。');
    }
    for (const [symbol, rules] of Object.entries(x.executionBook || {})) {
      if (!Object.hasOwn(products, symbol) || !rules || !Number.isInteger(rules.slippage) ||
          rules.slippage < 0 || rules.slippage > 100 || !Number.isFinite(rules.fee) ||
          rules.fee < 0 || rules.fee > 100000 || typeof rules.touch !== 'boolean' ||
          (rules.feeDiscount != null && (!Number.isFinite(rules.feeDiscount) || rules.feeDiscount < 0 || rules.feeDiscount > 1)) ||
          (rules.minimumFee != null && (!Number.isInteger(rules.minimumFee) || rules.minimumFee < 0 || rules.minimumFee > 100000))) {
        throw new Error('滑價須為 0～100 跳，期貨單邊手續費須為 0～100,000，台股手續費折數須為 0～10 折。');
      }
    }
    for (const key of Object.keys(indicators)) {
      const config = x.overlays[key];
      if (!config || typeof config.on !== 'boolean' ||
          (key !== 'vwap' && (!Number.isInteger(config.period) || config.period < 1 || config.period > 200)) ||
          (key === 'bb' && (!Number.isFinite(config.sigma) || config.sigma < 0.1 || config.sigma > 10)) ||
          (key === 'vwap' && ((config.source != null && !['typical', 'close'].includes(config.source)) ||
            (config.start != null && !['session', 'main'].includes(config.start))))) {
        throw new Error('指標週期需介於 1～200，布林倍數需介於 0.1～10。');
      }
    }
    return x;
  }

  function checkedRecord(r) {
    const time = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    const instant = value => value == null || (typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)));
    if (!r || typeof r.id !== 'string' || !r.id || typeof r.run !== 'string' ||
        !Object.hasOwn(products, r.symbol) || !['observe', 'trade'].includes(r.type) ||
        (r.day != null && !validDate(r.day)) || !time(r.time) ||
        (r.section != null && !['日盤', '夜盤', '電子盤', stockSection].includes(r.section)) ||
        (r.crossRevealed != null && typeof r.crossRevealed !== 'boolean') ||
        (r.warmupRevealed != null && typeof r.warmupRevealed !== 'boolean') ||
        ![r.decisionAt, r.entryAt, r.exitAt, r.bookedAt].every(instant) ||
        typeof r.method !== 'string' || !r.method || r.method.length > 24 ||
        typeof r.reason !== 'string' || !r.reason.trim() || r.reason.length > 500 ||
        !periods.includes(r.period) || !r.market || Array.isArray(r.market) || typeof r.market !== 'object' ||
        Object.keys(r.market).length > 5 || Object.values(r.market).some(v => typeof v !== 'string' || v.length > 12)) {
      throw new Error('練習紀錄欄位不正確。');
    }
    if (r.type === 'observe' && r.legs != null) throw new Error('觀望紀錄沒有出場欄位。');
    const legsValid = (legs, requireExit) => Array.isArray(legs) && legs.length && legs.length <= 12 &&
      legs.every(leg => leg && [leg.initialStop, leg.stop, leg.target].every(Number.isFinite) &&
        (leg.exit == null ? !requireExit : Object.hasOwn(exitLabels, leg.exit.reason) &&
          [leg.exit.price, leg.exit.points, leg.exit.money].every(Number.isFinite) &&
          time(leg.exit.time) && instant(leg.exit.at)));
    // 所有商品皆可帶 mark（含海外期貨放棄回合估值）；否則舊備份會整份讀取失敗。
    const markValid = mark => mark == null || (instant(mark.at) &&
      [mark.price, mark.gross, mark.net, mark.cost, mark.netR].every(Number.isFinite) &&
      Number.isInteger(mark.quantity) && mark.quantity > 0 && mark.quantity <= r.legs?.length);
    if (r.type === 'trade' && (![1, -1].includes(r.direction) || !Number.isFinite(r.entry) ||
        !legsValid(r.legs, r.complete !== false) ||
        (r.quantity != null && r.quantity !== r.legs.length) ||
        !markValid(r.mark) ||
        (r.alternate != null && (!legsValid(r.alternate.legs, r.alternate.complete === true) ||
          r.alternate.legs.length !== r.legs.length || !markValid(r.alternate.mark))) ||
        (r.gross != null && ![r.gross, r.net, r.cost].every(Number.isFinite)))) {
      throw new Error('成交紀錄欄位不正確。');
    }
    return r;
  }

  function checkedRound(round) {
    if (!round || typeof round.id !== 'string' || !round.id || !Object.hasOwn(products, round.symbol) ||
        !validDate(round.day) || !['日盤', '夜盤', '電子盤', stockSection].includes(round.section) ||
        (round.crossRevealed != null && typeof round.crossRevealed !== 'boolean') ||
        (round.warmupRevealed != null && typeof round.warmupRevealed !== 'boolean') ||
        (round.warmupSeen != null && (!Array.isArray(round.warmupSeen) || round.warmupSeen.length > 12 ||
          round.warmupSeen.some(item => !item || !validDate(item.day) ||
            ![item.marketFrom, item.marketTo].every(Number.isSafeInteger) || item.marketFrom > item.marketTo))) ||
        (round.warmupTracking != null && typeof round.warmupTracking !== 'boolean') ||
        ((round.marketFrom != null || round.marketTo != null) &&
          (![round.marketFrom, round.marketTo].every(Number.isSafeInteger) || round.marketFrom > round.marketTo)) ||
        !Number.isInteger(round.drawNumber) || round.drawNumber < 1 ||
        !Number.isInteger(round.played) || round.played < 0 ||
        !Number.isInteger(round.trades) || round.trades < 0 ||
        typeof round.ended !== 'boolean' || (round.ended && typeof round.early !== 'boolean') ||
        (round.interrupted != null && typeof round.interrupted !== 'boolean') ||
        (round.cancelledEntries != null && (!Array.isArray(round.cancelledEntries) ||
          round.cancelledEntries.some(order => !order || ![1, -1].includes(order.direction) ||
            typeof order.method !== 'string' || typeof order.reason !== 'string' ||
            (order.outcome != null && !['取消委託', '漲跌停未成交', '收盤集合競價未成交'].includes(order.outcome)))))) {
      throw new Error('回合紀錄欄位不正確。');
    }
  }

  function migrateSettings(settings) {
    const auto = (symbol, atm) => {
      if (atm.auto != null) return atm;
      const initial = defaultATM(symbol).legs[0];
      return { ...atm, auto: atm.unit === 'points' && atm.legs.length === 1 &&
        atm.legs[0].stop === initial.stop && atm.legs[0].target === initial.target };
    };
    return {
      ...settings, atm: auto(settings.symbol, settings.atm),
      atmBook: Object.fromEntries(Object.entries(settings.atmBook || {}).map(([symbol, atm]) => [symbol, auto(symbol, atm)])),
      executionBook: settings.executionBook || {}, capital: { ...base.capital, ...settings.capital },
      overlays: { ...settings.overlays, vwap: { start: 'session', ...settings.overlays.vwap } },
    };
  }

  function readBackup(text, format, current = base) {
    let value;
    if (format === 'csv') {
      const [header, ...rows] = csvRows(text);
      const at = header?.indexOf('可還原資料') ?? -1;
      const type = header?.indexOf('種類') ?? -1;
      const settings = rows.filter(row => row[type] === '設定');
      if (at < 0 || type < 0 || settings.length !== 1) throw new Error('請使用本工具匯出的紀錄 CSV。');
      const config = JSON.parse(settings[0][at]);
      value = {
        version: config?.version ?? 1, settings: config?.settings ?? config,
        records: rows.filter(row => row[type] === '練習').map(row => JSON.parse(row[at])),
        rounds: rows.filter(row => row[type] === '回合').map(row => JSON.parse(row[at])),
      };
      if (rows.length !== value.records.length + value.rounds.length + 1) throw new Error('紀錄 CSV 有無法識別的列。');
    } else {
      value = JSON.parse(text);
    }
    if (![1, 2, backupVersion].includes(value?.version) || !Array.isArray(value.records) ||
        (value.rounds != null && !Array.isArray(value.rounds))) throw new Error('備份版本無法讀取。');
    checkedSettings(value.settings);
    const records = value.records.map(record => {
      const epoch = record?.bookedAt;
      if (Number.isSafeInteger(epoch) && Math.abs(epoch) <= 8640000000000000) {
        record = { ...record, bookedAt: new Date(epoch).toISOString() };
      }
      return checkedRecord(isFormal(record) && record?.entryPrecision !== 'close' ?
        record : { ...record, legacy: true });
    });
    const rounds = value.rounds || [];
    rounds.forEach(checkedRound);
    const settings = migrateSettings(value.settings);
    settings.winRateWarning = value.settings.winRateWarning ?? current.winRateWarning ?? base.winRateWarning;
    settings.capital = { ...base.capital, ...current.capital, ...value.settings.capital };
    settings.marginBook = { ...(value.settings.marginBook ?? current.marginBook ?? base.marginBook) };
    return { version: backupVersion, settings, records, rounds };
  }

  function backupCSV(settings, records, rounds = []) {
    const safe = (s) => /^[\s]*[=+\-@]/.test(s) ? "'" + s : s;
    return csvText([
      ['種類', '交易日', '商品', '台北時間', '方向', '進場方式', '理由', '出場', '損益', '幣別', '可還原資料',
        '時段', '進場完整時間 (UTC)', '數量（口／張）', '毛損益', '淨損益', '費用與稅', '淨R', '順序不明', '鎖死估值淨損益', '鎖死估值淨R',
        '停損規則版本', '歷史樣本日數', '振幅基準點數',
        'MAE 點', 'MAE 點數時間 (UTC)', 'MAE 原幣', 'MAE 金額時間 (UTC)',
        'MFE 點', 'MFE 點數時間 (UTC)', 'MFE 原幣', 'MFE 金額時間 (UTC)', '其他商品已揭露', '暖機圖已揭露', '價差單位'],
      ['設定', '', '', '', '', '', '', '', '', '', JSON.stringify({ version: backupVersion, settings })],
      ...records.map(r => [
        '練習', r.day ?? '', r.symbol, r.time, r.type === 'observe' ? '觀望' : r.direction > 0 ? '多' : '空',
        safe(r.method), safe(r.reason), r.legs?.map(l => l.exit ? exitLabels[l.exit.reason] : r.mark ? '鎖死未平倉' : '未平').join('／') ?? '',
        r.net ?? r.legs?.reduce((n, l) => n + (l.exit?.money || 0), 0) ?? '', products[r.symbol].currency, JSON.stringify(r),
        r.section, r.entryAt, r.quantity, r.gross, r.net, r.cost, r.netR, r.ambiguous ? '是' : '',
        r.mark?.net ?? r.alternate?.mark?.net, r.mark?.netR ?? r.alternate?.mark?.netR,
        recordRiskVersion(r), r.riskBasis?.sampleDays, r.riskBasis?.median,
        ...['mae', 'mfe'].flatMap(kind => {
          const peak = r.excursions?.[kind];
          return [peak?.points, peak?.at, peak?.money, peak?.moneyAt];
        }),
        r.day && typeof r.crossRevealed === 'boolean' ? r.crossRevealed ? '是' : '否' : '',
        r.day && typeof r.warmupRevealed === 'boolean' ? r.warmupRevealed ? '是' : '否' : '',
        isStock(r.symbol) ? '元' : '點',
      ]),
      ...rounds.map(r => ['回合', r.day, r.symbol, '', '', '', '', '', '', '', JSON.stringify(r), r.section]),
    ]);
  }

  function mergeLedger(first, second) {
    const joined = new Map(first.map(item => [item.id, item]));
    for (const item of second) {
      const previous = joined.get(item.id);
      if (!previous || (item.revision || 0) > (previous.revision || 0) ||
          ((item.revision || 0) === (previous.revision || 0) && item.day && !previous.day)) joined.set(item.id, item);
    }
    return [...joined.values()];
  }

  function loadState(storage) {
    const raw = storage.getItem(storageKey);
    if (!raw) return { settings: defaults(), records: [], rounds: [], active: null, writer: null };
    const saved = JSON.parse(raw);
    const { settings, records, rounds } = readBackup(raw, 'json');
    return { settings, records, rounds, active: saved.active ?? null, writer: saved.writer ?? null };
  }

  function saveState(storage, state, current = loadState(storage)) {
    state.records = mergeLedger(state.records, current.records);
    state.rounds = mergeLedger(state.rounds || [], current.rounds);
    storage.setItem(storageKey, JSON.stringify({ ...state, version: backupVersion }));
  }

  function interruptOrphanedRounds(state) {
    let changed = false;
    for (const round of state.rounds) {
      if (round.ended || (state.active?.id === round.id && !state.active.ended)) continue;
      Object.assign(round, { ended: true, early: true, interrupted: true, revision: (round.revision || 0) + 1 });
      for (const record of state.records) {
        if (record.run !== round.id) continue;
        Object.assign(record, { day: round.day, drawNumber: round.drawNumber,
          crossRevealed: round.crossRevealed, warmupRevealed: round.warmupRevealed,
          revision: (record.revision || 0) + 1 });
      }
      changed = true;
    }
    return changed;
  }

  function scenarioR(scenario, includeMarked = true) {
    return scenario.complete ? scenario.netR : includeMarked ? (scenario.mark?.netR ?? null) : null;
  }

  function isFormal(record) {
    const basis = record?.riskBasis;
    return !record?.legacy && riskVersions.includes(basis?.version) &&
      ((record.type === 'observe' && record.terminal === true) ||
        (Number.isInteger(basis.sampleDays) && basis.sampleDays >= 1 && basis.sampleDays <= 5));
  }

  function recordRiskVersion(record) {
    const basis = record.riskBasis;
    // 第一輪將已開啟成本下限的自動台股單記為一般台股規則。
    if (basis?.version === stockRiskVersion && isStock(record.symbol) && basis.costFloor > 0 &&
        (basis.mode === 'auto' || basis.mode === 'fallback')) return stockCostRiskVersion;
    return basis?.version;
  }

  function preferredRiskVersion(records) {
    const counts = new Map();
    const newest = records.slice().reverse().sort((a, b) => (Date.parse(b.bookedAt) || 0) - (Date.parse(a.bookedAt) || 0));
    for (const record of newest) {
      const version = recordRiskVersion(record);
      counts.set(version, (counts.get(version) || 0) + 1);
    }
    return [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a))[0];
  }

  function expectancy(records, includeMarked = true) {
    const formal = records.filter(isFormal);
    const version = preferredRiskVersion(formal);
    const eligible = formal.filter(r => recordRiskVersion(r) === version && Number.isFinite(scenarioR(r, includeMarked)) &&
      Number.isFinite(scenarioR(r.alternate || r, includeMarked)));
    const summarize = (results) => {
      if (!results.length) return null;
      const mean = results.reduce((total, n) => total + n, 0) / results.length;
      return { mean, win: results.filter(n => n > 0).length / results.length };
    };
    return { n: eligible.length, conservative: summarize(eligible.map(r => scenarioR(r, includeMarked))),
      optimistic: summarize(eligible.map(r => scenarioR(r.alternate || r, includeMarked))) };
  }

  return {
    products, periods, indicators, exitLabels, newYork, chicago, defaults, defaultATM, clock, range,
    startingIndex, aggregate, chartBars, precedingSessions, tickPath, executionRules, practicePlan,
    overlayValues, marketState, distance, enter, settle, flatten, candlesFromCSV,
    checkedSettings, readBackup, backupCSV, loadState, saveState, storageKey, mergeLedger,
    interruptOrphanedRounds, scenarioR, expectancy, isFormal, riskVersion, stockRiskVersion, stockRiskVersions, costRiskVersion,
    riskVersions, stockCostRiskVersion, recordRiskVersion, preferredRiskVersion, backupVersion, csvText,
    accountKey, accountLabels, marketOf, isStock, productFor, unitOf, registerStocks, stockLimits,
    orderLevels, moveTicks, snapPrice, tickDistance, crossMarketReveal, mergeCSVSession, applyCostFloor, warmupExposure,
    checkedRecord,
  };
})();

if (typeof module !== 'undefined') module.exports = Engine;
