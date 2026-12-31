import assert from 'node:assert/strict';
import test from 'node:test';
import { handleRequest } from '../src/index.js';
import { buildSessions, validSymbol } from '../src/quote.js';

function memoryCache() {
  const store = new Map();
  return {
    async match(request) {
      const hit = store.get(request.url);
      return hit ? new Response(hit) : undefined;
    },
    async put(request, response) {
      store.set(request.url, await response.text());
    },
  };
}

function chart(symbol, interval, stamps, closes) {
  return {
    chart: {
      result: [{
        meta: { symbol, currency: 'TWD', shortName: symbol, dataGranularity: interval },
        timestamp: stamps,
        indicators: { quote: [{
          open: closes, high: closes, low: closes, close: closes,
          volume: closes.map(() => 1000),
        }] },
      }],
    },
  };
}

test('只接受台股代號格式', () => {
  assert.equal(validSymbol('2330'), true);
  assert.equal(validSymbol('0050'), true);
  assert.equal(validSymbol('6488'), true);
  assert.equal(validSymbol('2330.TW'), false);
  assert.equal(validSymbol('AAPL'), false);
});

test('上市代號先試 TW，並標成估算', async () => {
  const day = Date.parse('2026-12-30T09:00:00+08:00') / 1000;
  const previous = Date.parse('2026-12-29T00:00:00+08:00') / 1000;
  const fetchImpl = async url => {
    const body = url.includes('interval=1d')
      ? chart('2330.TW', '1d', [previous, day], [100, 101])
      : chart('2330.TW', '1m', [day, day + 60], [100, 101]);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const response = await handleRequest(new Request('https://quotes.local/quote?symbol=2330', {
    headers: { Origin: 'https://masonw0711.github.io' },
  }), { fetchImpl, cache: memoryCache(), now: Date.parse('2026-12-30T16:00:00+08:00') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://masonw0711.github.io');
  const payload = await response.json();
  assert.equal(payload.catalog.yahoo, '2330.TW');
  assert.equal(payload.sessions[0].dayTrade, null);
  assert.ok(payload.sessions[0].limits);
  assert.equal(payload.estimated, true);
});

test('上市沒有資料時改試上櫃', async () => {
  const day = Date.parse('2026-12-30T09:00:00+08:00') / 1000;
  const fetchImpl = async url => {
    if (url.includes('/6488.TW?')) return new Response(JSON.stringify({ chart: { result: null, error: { description: 'No data' } } }), { status: 200 });
    const body = url.includes('interval=1d')
      ? chart('6488.TWO', '1d', [day - 86400, day], [50, 51])
      : chart('6488.TWO', '1m', [day], [51]);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const response = await handleRequest(new Request('https://quotes.local/quote?symbol=6488', {
    headers: { Origin: 'http://127.0.0.1:8765' },
  }), { fetchImpl, cache: memoryCache(), now: day * 1000 + 6 * 3600 * 1000 });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).catalog.exchange, 'TPEx');
});

test('拒絕其他網站來源，並在 Yahoo 失敗時回清楚錯誤', async () => {
  const denied = await handleRequest(new Request('https://quotes.local/quote?symbol=2330', {
    headers: { Origin: 'https://example.com' },
  }), { fetchImpl: async () => new Response('no', { status: 500 }), cache: memoryCache() });
  assert.equal(denied.status, 403);

  const failed = await handleRequest(new Request('https://quotes.local/quote?symbol=1101', {
    headers: { Origin: 'https://masonw0711.github.io' },
  }), { fetchImpl: async () => new Response('no', { status: 503 }), cache: memoryCache() });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error, '暫時抓不到，稍後再試');
});

test('同一來源每分鐘超過次數會被限制', async () => {
  const cache = memoryCache();
  const request = () => new Request('https://quotes.local/quote?symbol=2330', {
    headers: { Origin: 'https://masonw0711.github.io', 'CF-Connecting-IP': '203.0.113.8' },
  });
  const fetchImpl = async () => new Response('no', { status: 503 });
  for (let i = 0; i < 30; i++) {
    const response = await handleRequest(request(), { fetchImpl, cache });
    assert.equal(response.status, 502);
  }
  const limited = await handleRequest(request(), { fetchImpl, cache });
  assert.equal(limited.status, 429);
});

test('估算漲跌停會依升降單位取整', () => {
  const day = '2026-12-30';
  const start = Date.parse(`${day}T09:00:00+08:00`) / 60000;
  const sessions = buildSessions('2330', 'TW', [{
    window: [start * 60, start * 60 + 3600],
    result: {
      timestamp: [start * 60],
      indicators: { quote: [{ open: [100], high: [100], low: [100], close: [100], volume: [10] }] },
    },
  }], {
    timestamp: [Date.parse('2026-12-29T00:00:00+08:00') / 1000],
    indicators: { quote: [{ close: [100] }] },
  });
  assert.equal(sessions[0].limits.up, 110);
  assert.equal(sessions[0].limits.down, 90);
  assert.equal(sessions[0].dayTrade, null);
});
