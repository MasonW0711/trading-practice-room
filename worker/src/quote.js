const TAIPEI = 'Asia/Taipei';
const CODE = /^\d{4,6}[A-Z]?$/;
const SECTION = '台股日盤';

export function validSymbol(value) {
  return CODE.test(String(value || '').trim().toUpperCase());
}

export function taipeiParts(stampMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TAIPEI, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(new Date(stampMs));
  const get = type => parts.find(part => part.type === type)?.value;
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: get('weekday'),
  };
}

export function afterClose(now = Date.now()) {
  const parts = taipeiParts(now);
  const minutes = parts.hour * 60 + parts.minute;
  return ['Sat', 'Sun'].includes(parts.weekday) || minutes < 9 * 60 || minutes >= 13 * 60 + 30;
}

export function cacheSeconds(now = Date.now()) {
  return afterClose(now) ? 6 * 3600 : 60;
}

function tickSize(price, etf) {
  if (etf) return price < 50 ? 0.01 : 0.05;
  if (price < 10) return 0.01;
  if (price < 50) return 0.05;
  if (price < 100) return 0.1;
  if (price < 500) return 0.5;
  if (price < 1000) return 1;
  return 5;
}

function roundTick(price, etf, direction) {
  const tick = tickSize(price, etf);
  const scaled = price / tick;
  const units = direction < 0 ? Math.floor(scaled + 1e-8) : Math.ceil(scaled - 1e-8);
  return Math.round(units * tick * 100) / 100;
}

function clockMinute(day, hour, minute) {
  return Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`) / 60000;
}

function readChart(raw, symbol) {
  const chart = raw?.chart;
  if (!chart || chart.error || !chart.result?.[0]) {
    const detail = chart?.error?.description || 'Yahoo 沒有回傳行情';
    const error = new Error(detail);
    error.code = 'yahoo';
    throw error;
  }
  const result = chart.result[0];
  if (result.meta?.symbol !== symbol || result.meta?.currency !== 'TWD') {
    const error = new Error('Yahoo 代號或幣別不符');
    error.code = 'yahoo';
    throw error;
  }
  return result;
}

function dailyCloses(result) {
  const stamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const rows = [];
  for (let i = 0; i < stamps.length; i++) {
    const close = closes[i];
    if (!Number.isFinite(close) || close <= 0) continue;
    rows.push({ day: taipeiParts(stamps[i] * 1000).day, close: Math.round(close * 100) / 100 });
  }
  return rows;
}

function minuteDays(result, window) {
  const stamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const days = new Map();
  for (let i = 0; i < stamps.length; i++) {
    const stamp = stamps[i];
    const values = ['open', 'high', 'low', 'close', 'volume'].map(key => quote[key]?.[i]);
    if (!Number.isInteger(stamp) || stamp % 60 || stamp < window[0] || stamp >= window[1]) continue;
    if (values.some(value => !Number.isFinite(value))) continue;
    const [open, high, low, close, volume] = values;
    if (Math.min(open, high, low, close) <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || volume < 0) continue;
    const local = taipeiParts(stamp * 1000);
    const minute = Math.floor(stamp / 60);
    const start = clockMinute(local.day, 9, 0);
    const end = clockMinute(local.day, 13, 30);
    if (minute < start || minute > end) continue;
    if (minute >= end - 5 && minute < end) continue;
    const rows = days.get(local.day) || new Map();
    rows.set(minute, [minute, Math.round(open * 100) / 100, Math.round(high * 100) / 100,
      Math.round(low * 100) / 100, Math.round(close * 100) / 100, Math.round(volume)]);
    days.set(local.day, rows);
  }
  return days;
}

export function buildSessions(code, suffix, minuteResults, dailyResult) {
  const etf = code.startsWith('00');
  const closes = dailyCloses(dailyResult);
  const merged = new Map();
  for (const { result, window } of minuteResults) {
    for (const [day, rows] of minuteDays(result, window)) {
      const current = merged.get(day) || new Map();
      for (const [minute, row] of rows) {
        const previous = current.get(minute);
        if (!previous || (row[5] > 0 && previous[5] === 0)) current.set(minute, row);
      }
      merged.set(day, current);
    }
  }
  const sessions = [];
  for (const day of [...merged.keys()].sort()) {
    const start = clockMinute(day, 9, 0);
    const end = clockMinute(day, 13, 30);
    const rows = [...merged.get(day).values()].sort((a, b) => a[0] - b[0]).filter((row, index, all) => row[5] > 0 || index === 0);
    if (!rows.length) continue;
    const auction = rows.at(-1)[0] === end && rows.at(-1).slice(1, 5).every(price => price === rows.at(-1)[1]);
    if (rows.at(-1)[0] === end && !auction) rows.pop();
    if (!rows.length) continue;
    if (auction) rows[rows.length - 1] = [...rows.at(-1), 'auction'];
    if (rows[0][5] === 0) rows[0] = [...rows[0], 'volume-missing'];
    const previous = [...closes].reverse().find(item => item.day < day);
    const session = {
      id: `${day}/${SECTION}`, day, section: SECTION, start, end, contract: '',
      source: `Yahoo Finance ${code}.${suffix}`,
      rows, volumeUnit: '股', dayTrade: null, shortAllowed: null, dayTradeSource: null,
      closeAuction: { available: auction, officialClose: null, officialSource: null },
      estimated: ['limits', 'dayTrade', 'shortAllowed', 'closeAuction'],
    };
    if (previous) {
      const up = roundTick(previous.close * 1.1, etf, -1);
      const down = roundTick(previous.close * 0.9, etf, 1);
      if (down <= previous.close && previous.close <= up) {
        session.limits = {
          up, down, settlement: previous.close, referenceDay: previous.day,
          source: 'Yahoo 日線估算',
        };
      }
    }
    sessions.push(session);
  }
  return sessions;
}

export function yahooWindows(now = Date.now()) {
  const end = Math.floor(now / 1000);
  const earliest = end - 30 * 86400;
  const windows = [];
  let cursor = end;
  while (cursor > earliest) {
    const start = Math.max(cursor - 7 * 86400, earliest);
    windows.push([start, cursor]);
    cursor = start;
  }
  return windows;
}

async function yahooChart(fetchImpl, symbol, query) {
  const hosts = ['query1', 'query2'];
  let last = 'Yahoo 沒有回應';
  for (const host of hosts) {
    const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`;
    const response = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!response.ok) {
      last = `Yahoo HTTP ${response.status}`;
      continue;
    }
    return response.json();
  }
  const error = new Error(last);
  error.code = 'yahoo';
  throw error;
}

export async function loadQuote(code, fetchImpl, now = Date.now()) {
  const windows = yahooWindows(now);
  let chosen = null;
  for (const suffix of ['TW', 'TWO']) {
    const symbol = `${code}.${suffix}`;
    try {
      const probe = await yahooChart(fetchImpl, symbol, `interval=1m&period1=${windows[0][0]}&period2=${windows[0][1]}`);
      readChart(probe, symbol);
      chosen = { suffix, symbol, probe };
      break;
    } catch (error) {
      if (suffix === 'TWO') throw error;
    }
  }
  const dailyRaw = await yahooChart(fetchImpl, chosen.symbol, 'interval=1d&range=3mo');
  const daily = readChart(dailyRaw, chosen.symbol);
  const minuteResults = [];
  for (const [index, window] of windows.entries()) {
    try {
      const raw = index === 0 ? chosen.probe : await yahooChart(
        fetchImpl, chosen.symbol, `interval=1m&period1=${window[0]}&period2=${window[1]}`);
      minuteResults.push({ result: readChart(raw, chosen.symbol), window });
    } catch (error) {
      // Yahoo 1 分 K 只保留約 30 天，更早的分段會 422；已有近端資料就略過。
      if (index === 0) throw error;
    }
  }
  const sessions = buildSessions(code, chosen.suffix, minuteResults, daily);
  if (!sessions.length) {
    const error = new Error('沒有可用的已結束日盤分 K');
    error.code = 'empty';
    throw error;
  }
  const meta = daily.meta || {};
  return {
    symbol: code,
    catalog: {
      label: meta.shortName || meta.longName || code,
      etf: code.startsWith('00'),
      exchange: chosen.suffix === 'TW' ? 'TWSE' : 'TPEx',
      yahoo: chosen.symbol,
    },
    sessions,
    estimated: true,
    notes: ['漲跌停、當沖與先賣後買資格由 Yahoo 資料估算，未經官方核對。未核實的交易日依既有規則僅供回放。'],
  };
}
