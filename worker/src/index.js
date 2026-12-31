import { cacheSeconds, loadQuote, validSymbol } from './quote.js';

const PAGE_ORIGIN = 'https://masonw0711.github.io';
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export function allowedOrigin(origin) {
  if (!origin) return '';
  if (origin === PAGE_ORIGIN || LOCAL_ORIGIN.test(origin)) return origin;
  return '';
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function rateLimited(request, cache) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const minute = Math.floor(Date.now() / 60000);
  const key = new Request(`https://quotes.local/rate/${encodeURIComponent(ip)}/${minute}`);
  const hit = await cache.match(key);
  const count = hit ? Number(await hit.text()) || 0 : 0;
  if (count >= 30) return true;
  await cache.put(key, new Response(String(count + 1), { headers: { 'Cache-Control': 'max-age=60' } }));
  return false;
}

export async function handleRequest(request, deps = {}) {
  const origin = allowedOrigin(request.headers.get('Origin'));
  const fetchImpl = deps.fetchImpl || fetch;
  const cache = deps.cache || caches.default;
  const now = deps.now || Date.now();
  if (request.method === 'OPTIONS') {
    if (!origin) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== 'GET') return json({ error: '只接受 GET' }, 405, origin);
  const url = new URL(request.url);
  if (url.pathname !== '/quote') return json({ error: '找不到這個路徑' }, 404, origin);
  if (request.headers.get('Origin') && !origin) return json({ error: '不允許的來源' }, 403, '');
  const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
  if (!validSymbol(symbol)) return json({ error: '代號格式不正確' }, 400, origin);
  if (await rateLimited(request, cache)) return json({ error: '查詢太頻繁，請稍後再試' }, 429, origin);

  const cacheKey = new Request(`https://quotes.local/quote/${symbol}`);
  const cached = await cache.match(cacheKey);
  if (cached) {
    const body = await cached.text();
    return new Response(body, { status: 200, headers: { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8', 'X-Quote-Cache': 'hit' } });
  }
  try {
    const payload = await loadQuote(symbol, fetchImpl, now);
    const body = JSON.stringify(payload);
    await cache.put(cacheKey, new Response(body, {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `max-age=${cacheSeconds(now)}` },
    }));
    return new Response(body, {
      status: 200,
      headers: { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8', 'X-Quote-Cache': 'miss' },
    });
  } catch (error) {
    console.log(JSON.stringify({ message: 'quote failed', symbol, detail: String(error?.message || error) }));
    const status = error?.code === 'empty' ? 404 : 502;
    return json({ error: '暫時抓不到，稍後再試' }, status, origin);
  }
}

export default {
  fetch(request) {
    return handleRequest(request);
  },
};
