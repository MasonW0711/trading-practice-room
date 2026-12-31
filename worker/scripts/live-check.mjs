import { loadQuote } from '../src/quote.js';

const symbols = process.argv.slice(2);
if (!symbols.length) symbols.push('2330', '6488', '1101');

for (const symbol of symbols) {
  const payload = await loadQuote(symbol, (url, init) => fetch(url, {
    ...init,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', ...(init?.headers || {}) },
  }));
  const days = [...new Set(payload.sessions.map(session => session.day))];
  console.log(JSON.stringify({
    symbol,
    yahoo: payload.catalog.yahoo,
    exchange: payload.catalog.exchange,
    label: payload.catalog.label,
    days: days.length,
    first: days[0],
    last: days.at(-1),
    bars: payload.sessions.reduce((sum, session) => sum + session.rows.length, 0),
    estimated: payload.estimated,
  }));
}
