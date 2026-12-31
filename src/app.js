(() => {
  'use strict';
  const E = Engine;
  const $ = id => document.getElementById(id);
  const WORKER_URL = 'https://trading-practice-room-quotes.masonw-ipad.workers.dev';
  const LOAD_TIMEOUT_MS = 15000;
  const liveCatalogKey = 'manual-futures-practice.live-catalog.v1';
  const manifest = JSON.parse($('market-data').textContent);
  const embedded = {};
  const stockCatalog = JSON.parse($('stock-catalog').textContent);
  const legacyCatalog = {
    '00935': { label: '野村臺灣新科技50', etf: true, exchange: 'TWSE', yahoo: '00935.TW' },
    '1101': { label: '台泥', etf: false, exchange: 'TWSE', yahoo: '1101.TW' },
    '2618': { label: '長榮航', etf: false, exchange: 'TWSE', yahoo: '2618.TW' },
    '3036': { label: '文曄', etf: false, exchange: 'TWSE', yahoo: '3036.TW' },
    '3231': { label: '緯創', etf: false, exchange: 'TWSE', yahoo: '3231.TW' },
    '6239': { label: '力成', etf: false, exchange: 'TWSE', yahoo: '6239.TW' },
    '6278': { label: '台表科', etf: false, exchange: 'TWSE', yahoo: '6278.TW' },
  };
  const listedStock = symbol => Boolean(stockCatalog[symbol]);
  const retiredStock = symbol => Boolean(legacyCatalog[symbol]) && !listedStock(symbol);
  const stockCode = value => {
    const match = String(value || '').trim().toUpperCase().match(/^(\d{4,6}[A-Z]?)$/);
    return match ? match[1] : '';
  };
  const stockSpec = (symbol, info = {}) => ({
    label: info.label || symbol,
    etf: typeof info.etf === 'boolean' ? info.etf : symbol.startsWith('00'),
    exchange: info.exchange || null,
    yahoo: info.yahoo || null,
  });
  const csvKey = 'manual-futures-practice.csv.v1';
  const count = new Intl.NumberFormat('zh-TW');
  const num = n => count.format(n);
  const shortMoney = n => new Intl.NumberFormat('zh-TW', {
    maximumFractionDigits: 2, minimumFractionDigits: 0,
  }).format(Math.round(n * 100) / 100);
  const action = r => r.type === 'observe' ? '觀望' : r.direction > 0 ? '做多' :
    E.isStock(r.symbol) ? '先賣後買' : '做空';
  const uid = () => Array.from(crypto.getRandomValues(new Uint32Array(4)),
    n => n.toString(16).padStart(8, '0')).join('');

  const CAPITAL_DEFAULTS = { TWD: 3000000, USD: 100000, STOCK: 3000000 };
  function withCapitalDefaults(capital = {}) {
    const next = { TWD: capital.TWD, USD: capital.USD, STOCK: capital.STOCK };
    for (const [key, value] of Object.entries(CAPITAL_DEFAULTS)) {
      if (!Number.isFinite(next[key]) || next[key] === 0) next[key] = value;
    }
    return next;
  }
  const writer = uid();
  let state = { settings: E.defaults(), records: [], rounds: [], active: null };
  state.settings.capital = withCapitalDefaults(state.settings.capital);
  let custom = {};
  let storage;
  let liveCatalog = {};
  let persistenceIssue = '';
  let dragLevel = null;
  let orderMessage = '';
  let orderMessageBad = false;
  E.registerStocks(stockCatalog);
  E.registerStocks(legacyCatalog);
  try {
    storage = window.localStorage;
    liveCatalog = JSON.parse(storage.getItem(liveCatalogKey) || '{}');
    if (liveCatalog && typeof liveCatalog === 'object' && !Array.isArray(liveCatalog)) {
      E.registerStocks(liveCatalog);
    } else {
      liveCatalog = {};
    }
    const rawState = storage.getItem(E.storageKey);
    if (rawState) {
      try {
        const found = collectBackupSymbols(JSON.parse(rawState));
        registerUnknownStocks(found.symbols, found.labels);
      } catch { /* 先註冊能辨識的代號，真正讀取仍交給 loadState */ }
    }
    state = E.loadState(storage);
    const priorCapital = { ...state.settings.capital };
    state.settings.capital = withCapitalDefaults(state.settings.capital);
    custom = JSON.parse(storage.getItem(csvKey) || '{}');
    if (JSON.stringify(priorCapital) !== JSON.stringify(state.settings.capital)) {
      try {
        storage.setItem(E.storageKey, JSON.stringify({
          ...state, settings: state.settings, writer, version: E.backupVersion,
        }));
      } catch { /* 本金預設寫入失敗時仍用記憶體值 */ }
    }
  } catch {
    persistenceIssue = '瀏覽器目前無法讀取本機儲存。請匯出本次紀錄，避免關頁後遺失。';
    storage = null;
    liveCatalog = {};
  }
  let readOnly = false;
  let lastWriter = state.writer ?? null;

  let page = 'practice';
  let method = '';
  const REASON_CHIPS = ['突破', '回測', '順勢', '反轉', '其他'];
  const BLANK_LABEL = '未填';
  let timer = null;
  let raf = 0;
  let coverage = [];
  const hovered = {};
  const chartOffsets = { A: 0, B: 0 };
  const chartMetrics = { A: null, B: null };
  let warmup = [];
  let warmKey;
  const chartCache = new Map();
  const performanceVersions = {};
  if (state.settings && E.isStock(state.settings.symbol) && !listedStock(state.settings.symbol)
      && !legacyCatalog[state.settings.symbol] && !liveCatalog[state.settings.symbol]) {
    state.settings.symbol = '2330';
    state.settings.start = 'stock';
  }
  const settings = () => state.settings;
  const showLoad = text => {
    $('loadStatus').hidden = !text;
    $('loadStatus').textContent = text || '';
  };
  function rememberLiveCatalog(symbol, info) {
    if (!stockCode(symbol)) return;
    const spec = stockSpec(symbol, info);
    E.registerStocks({ [symbol]: spec });
    liveCatalog = { ...liveCatalog, [symbol]: spec };
    try { storage?.setItem(liveCatalogKey, JSON.stringify(liveCatalog)); } catch { /* ignore quota */ }
  }
  function registerUnknownStocks(symbols, labels = {}) {
    for (const symbol of symbols) {
      if (!stockCode(symbol) || Object.hasOwn(E.products, symbol)) continue;
      rememberLiveCatalog(symbol, liveCatalog[symbol] || legacyCatalog[symbol] ||
        { label: labels[symbol] || symbol, etf: symbol.startsWith('00') });
    }
  }
  function collectBackupSymbols(value) {
    const symbols = new Set();
    const labels = {};
    if (value?.settings?.symbol) symbols.add(value.settings.symbol);
    for (const book of [value?.settings?.atmBook, value?.settings?.executionBook, value?.settings?.marginBook]) {
      Object.keys(book || {}).forEach(symbol => symbols.add(symbol));
    }
    for (const record of value?.records || []) {
      if (record?.symbol) {
        symbols.add(record.symbol);
        if (record.productName) labels[record.symbol] = record.productName;
      }
    }
    for (const round of value?.rounds || []) {
      if (round?.symbol) symbols.add(round.symbol);
    }
    if (value?.active?.symbol) symbols.add(value.active.symbol);
    return { symbols: [...symbols], labels };
  }
  async function sha256Hex(buffer) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function gunzipJson(url, expectedSha) {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal, cache: 'no-cache' });
      if (!response.ok) throw new Error('行情檔讀取失敗');
      const buffer = await response.arrayBuffer();
      if (expectedSha) {
        const digest = await sha256Hex(buffer);
        if (digest !== expectedSha) throw new Error('行情檔內容與清單不符');
      }
      const stream = new Response(buffer).body.pipeThrough(new DecompressionStream('gzip'));
      return JSON.parse(await new Response(stream).text());
    } finally {
      clearTimeout(timerId);
    }
  }
  function openQuoteDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) { resolve(null); return; }
      const request = indexedDB.open('practice-live-quotes', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('quotes');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function readQuoteCache(symbol) {
    try {
      const db = await openQuoteDb();
      if (!db) return null;
      const row = await new Promise((resolve, reject) => {
        const request = db.transaction('quotes').objectStore('quotes').get(symbol);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      db.close();
      if (!row) return null;
      const age = Date.now() - row.savedAt;
      const limit = row.afterClose ? 6 * 3600 * 1000 : 60 * 1000;
      if (age > limit) return null;
      return { ...row.payload, savedAt: row.savedAt };
    } catch {
      return null;
    }
  }
  async function writeQuoteCache(symbol, payload) {
    try {
      const db = await openQuoteDb();
      if (!db) return;
      const now = new Date();
      const taipei = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
      const minutes = taipei.getHours() * 60 + taipei.getMinutes();
      const weekday = taipei.getDay();
      const afterClose = weekday === 0 || weekday === 6 || minutes < 9 * 60 || minutes >= 13 * 60 + 30;
      await new Promise((resolve, reject) => {
        const request = db.transaction('quotes', 'readwrite').objectStore('quotes').put(
          { savedAt: Date.now(), afterClose, payload }, symbol);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      db.close();
    } catch { /* 快取失敗不影響這次練習 */ }
  }
  async function ensureLoaded(symbol) {
    if (!symbol) return { status: 'missing', sessions: [] };
    if (embedded[symbol]) return { status: 'ok', sessions: embedded[symbol] };
    const entry = manifest[symbol];
    if (Array.isArray(entry)) {
      embedded[symbol] = entry;
      return { status: 'ok', sessions: entry };
    }
    if (!entry?.file) return { status: 'missing', sessions: [] };
    showLoad('正在載入行情…');
    try {
      const url = `${entry.file}?h=${encodeURIComponent(entry.sha256 || '')}`;
      const sessions = await gunzipJson(url, entry.sha256);
      embedded[symbol] = sessions;
      return { status: 'ok', sessions };
    } catch {
      return { status: 'error', sessions: [] };
    } finally {
      showLoad('');
    }
  }
  const PRACTICE_SESSION_PREFIX = 'manual-futures-practice.active-session.v1.';

  function practiceSessionKey(symbol) {
    return PRACTICE_SESSION_PREFIX + symbol;
  }

  function persistPracticeSession() {
    const a = active();
    const source = session();
    if (!a || !source || !E.isStock(a.symbol) || listedStock(a.symbol) || manifest[a.symbol]) return;
    try {
      localStorage.setItem(practiceSessionKey(a.symbol), JSON.stringify({
        savedAt: Date.now(),
        day: source.day,
        catalog: liveCatalog[a.symbol] || { label: a.symbol },
        session: source,
      }));
    } catch { /* 本機空間不足時略過，不影響當下練習 */ }
  }

  function readPracticeSession(symbol) {
    try {
      const raw = localStorage.getItem(practiceSessionKey(symbol));
      if (!raw) return null;
      const payload = JSON.parse(raw);
      if (!payload?.session?.rows?.length) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function clearPracticeSession(symbol) {
    try { localStorage.removeItem(practiceSessionKey(symbol)); } catch { /* ignore */ }
  }

  function mergePracticeOverlay(symbol, sessions) {
    const practiced = readPracticeSession(symbol);
    if (!practiced?.session?.rows?.length) return sessions.slice();
    rememberLiveCatalog(symbol, practiced.catalog || liveCatalog[symbol] || { label: symbol });
    const list = sessions.slice();
    const index = list.findIndex(item => item.id === practiced.session.id);
    if (index >= 0) list[index] = practiced.session;
    else list.push(practiced.session);
    return list;
  }

  function usePracticeSessionOnly(symbol) {
    const practiced = readPracticeSession(symbol);
    if (!practiced?.session?.rows?.length) return null;
    rememberLiveCatalog(symbol, practiced.catalog || liveCatalog[symbol] || { label: symbol });
    // 單日備援加上標記，抽取前會重新抓取完整行情。
    embedded[symbol] = [{
      ...practiced.session,
      practiceFallback: true,
      fetchedAt: practiced.savedAt || Date.now(),
    }];
    return { status: 'ok', sessions: embedded[symbol] };
  }

  function stampFetchedSessions(sessions, fetchedAt = Date.now()) {
    return (sessions || []).map(session => ({ ...session, fetchedAt: session.fetchedAt ?? fetchedAt }));
  }

  async function restoreMarket(symbol) {
    if (!symbol) return { status: 'ok', sessions: [] };
    if (!E.isStock(symbol) || listedStock(symbol) || manifest[symbol]) return ensureLoaded(symbol);
    // 先取完整快取／Worker 行情，再用本機保存的當日覆蓋同 id；只有抓不到才單用本機那天。
    const cached = await readQuoteCache(symbol);
    if (cached?.sessions?.length) {
      rememberLiveCatalog(symbol, cached.catalog || liveCatalog[symbol] || { label: symbol });
      embedded[symbol] = mergePracticeOverlay(symbol, stampFetchedSessions(cached.sessions, cached.savedAt));
      return { status: 'ok', sessions: embedded[symbol] };
    }
    if (WORKER_URL) {
      const loaded = await loadLive(symbol, { quiet: true });
      if (loaded.status === 'ok' && loaded.sessions.length) return loaded;
      return usePracticeSessionOnly(symbol) || { status: 'missing', sessions: [] };
    }
    return usePracticeSessionOnly(symbol) || { status: 'missing', sessions: [] };
  }
  async function loadLive(symbol, { quiet = false } = {}) {
    if (listedStock(symbol) && manifest[symbol]) return ensureLoaded(symbol);
    if (!WORKER_URL) {
      if (!quiet) notice('即時抓取尚未啟用', true);
      return { status: 'missing', sessions: [] };
    }
    const cached = await readQuoteCache(symbol);
    if (cached?.sessions?.length) {
      rememberLiveCatalog(symbol, cached.catalog);
      embedded[symbol] = mergePracticeOverlay(symbol, stampFetchedSessions(cached.sessions, cached.savedAt));
      return { status: 'ok', sessions: embedded[symbol] };
    }
    showLoad('正在即時抓取…');
    try {
      const controller = new AbortController();
      const timerId = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(`${WORKER_URL.replace(/\/$/, '')}/quote?symbol=${encodeURIComponent(symbol)}`,
          { signal: controller.signal });
      } finally {
        clearTimeout(timerId);
      }
      const payload = await response.json();
      if (!response.ok || !payload?.sessions?.length || !payload.catalog) throw new Error('live');
      const fetchedAt = Date.now();
      payload.sessions = stampFetchedSessions(payload.sessions, fetchedAt);
      rememberLiveCatalog(symbol, payload.catalog);
      embedded[symbol] = mergePracticeOverlay(symbol, payload.sessions);
      await writeQuoteCache(symbol, payload);
      return { status: 'ok', sessions: embedded[symbol] };
    } catch {
      const fallback = usePracticeSessionOnly(symbol);
      if (fallback) return fallback;
      if (!quiet) notice('暫時抓不到，稍後再試', true);
      return { status: 'error', sessions: [] };
    } finally {
      showLoad('');
    }
  }
  function renderStockMatches(query) {
    const box = $('stockMatches');
    const text = String(query || '').trim();
    if (!text) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const needle = text.toUpperCase();
    const hits = Object.entries(stockCatalog).filter(([symbol, spec]) =>
      symbol.includes(needle) || spec.label.includes(text)).slice(0, 12);
    const buttons = hits.map(([symbol, spec]) => {
      const button = node('button', `${symbol} · ${spec.label}`);
      button.type = 'button';
      button.setAttribute('role', 'option');
      button.addEventListener('click', () => chooseStock(symbol));
      return button;
    });
    const code = stockCode(text);
    if (code && !stockCatalog[code]) {
      const button = node('button', WORKER_URL ? `即時載入 ${code}` : `${code} · 即時抓取尚未啟用`);
      button.type = 'button';
      button.addEventListener('click', () => chooseStock(code, true));
      buttons.push(button);
    }
    box.replaceChildren(...buttons);
    box.hidden = buttons.length === 0;
  }
  function hasUnfinishedActive() {
    const a = active();
    return Boolean(a && !a.ended);
  }

  async function chooseStock(symbol, live = false) {
    if (readOnly || document.body.dataset.busy === '1') return;
    if (hasUnfinishedActive()) {
      notice('請先結束目前回合，再改選商品。進行中的持倉不會無聲消失。', true);
      return;
    }
    document.body.dataset.busy = '1';
    $('draw').disabled = true;
    try {
      if (live || !listedStock(symbol)) {
        const loaded = await loadLive(symbol);
        if (loaded.status !== 'ok' || !loaded.sessions.length) return;
        $('symbol').dataset.market = '';
      } else {
        const loaded = await ensureLoaded(symbol);
        if (loaded.status === 'error') {
          notice('行情暫時讀不到，請稍後再試。', true);
          return;
        }
      }
      // 載入期間若已開始回合或被改成唯讀，不可清掉進行中狀態。
      if (readOnly || hasUnfinishedActive()) return;
      const s = settings();
      s.atmBook = { ...s.atmBook, [s.symbol]: s.atm };
      s.symbol = symbol;
      s.atm = s.atmBook[symbol] || E.defaultATM(symbol);
      s.start = 'stock';
      state.active = null;
      $('stockSearch').value = `${symbol} · ${E.products[symbol]?.label || ''}`.trim();
      $('stockMatches').hidden = true;
      save();
      syncToolbar();
      renderPractice();
      refreshRemaining();
    } finally {
      delete document.body.dataset.busy;
      if (!readOnly) {
        const a = active();
        $('draw').disabled = Boolean(a && !a.ended) || running();
      }
      renderPractice();
    }
  }
  const active = () => state.active;
  const available = symbol => [...(embedded[symbol] || []), ...(custom[symbol] || [])];
  const session = () => active() && available(active().symbol).find(s => s.id === active().key);
  const running = () => Boolean(session() && !active().ended);
  const latest = () => session()?.rows[active().index];
  const atFinalBar = () => {
    const current = session();
    return Boolean(current && active().index + 1 >= current.rows.length);
  };
  const currentSymbol = () => active()?.symbol || settings().symbol;
  const currentProduct = () => E.productFor(currentSymbol(), session()?.day);
  const barTime = row => row[0] + (row[6] === 'auction' ? 0 : 1);
  const price = (value, product = currentProduct()) => Number(value).toFixed(product.decimals);
  const round = () => state.rounds.find(item => item.id === active()?.id);
  const isNew = position => Boolean(position?.alternate);
  const cap = 0.1;

  function chartHistory() {
    const current = session();
    if (current !== warmKey) {
      warmKey = current;
      chartCache.clear();
      chartOffsets.A = chartOffsets.B = 0;
      warmup = current ? E.precedingSessions(available(currentSymbol()), current, currentSymbol()) : [];
    }
    return warmup;
  }

  function preparedPlan() {
    const symbol = currentSymbol();
    const product = currentProduct();
    const source = session();
    const quote = latest()[4];
    const rules = E.executionRules(settings(), symbol);
    const basis = E.practicePlan(settings().atm, product, available(symbol), source, active().index, symbol);
    if (atFinalBar()) return basis;
    const estimate = plan => [1, -1].filter(side => !stockOrderIssue(source, side)).map(direction => {
      const value = Execution.estimateOrder(symbol, product, direction, quote, plan, rules, sessionTradeLimits(source, product));
      return { direction, ...value };
    });
    const initial = estimate(basis.plan);
    const adjusted = E.applyCostFloor(basis.plan, product, initial.filter(item =>
      Number.isFinite(item.entryPrice) && Number.isFinite(item.roundTripCost)));
    return { ...basis, ...adjusted, basePlan: basis.plan,
      costs: adjusted.plan === basis.plan ? initial : estimate(adjusted.plan) };
  }

  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  function notice(text = '', bad = false) {
    if (readOnly) {
      text = '另一個分頁正在寫入，本分頁已改為唯讀。可檢視與匯出紀錄。';
      bad = true;
    }
    $('notice').textContent = [text, persistenceIssue].filter(Boolean).join(' ');
    $('notice').classList.toggle('bad', bad || Boolean(persistenceIssue));
    $('notice').hidden = !$('notice').textContent;
  }

  function save() {
    if (!storage || readOnly) return;
    try {
      const incoming = E.loadState(storage);
      if (incoming.writer && incoming.writer !== writer && incoming.writer !== lastWriter) {
        peerWrote(incoming);
        return;
      }
      state.writer = writer;
      E.saveState(storage, state, incoming);
      lastWriter = writer;
      if (persistenceIssue && !persistenceIssue.includes('行情')) persistenceIssue = '';
    } catch {
      persistenceIssue = '瀏覽器儲存失敗或容量已滿。請先匯出紀錄與設定。';
      notice();
    }
  }

  function peerWrote(incoming) {
    if (incoming.writer === writer) return;
    readOnly = true;
    state.records = E.mergeLedger(state.records, incoming.records);
    state.rounds = E.mergeLedger(state.rounds, incoming.rounds);
    stop();
    syncToolbar();
    if (page === 'settings') syncForms();
    if (page === 'review') renderReview();
    if (page === 'performance') renderPerformance();
    renderPractice();
    progress();
    notice();
  }

  function updateCoverage() {
    coverage = [];
    for (const symbol of Object.keys(E.products)) {
      const entry = manifest[symbol];
      if (E.isStock(symbol) && !listedStock(symbol) && !embedded[symbol] && !custom[symbol]?.length && !entry) continue;
      const batch = embedded[symbol] || (Array.isArray(entry) ? entry : []);
      const summary = entry && !Array.isArray(entry) ? entry : null;
      const stats = batch.length ? E.range(batch) : summary ? {
        first: summary.first, last: summary.last, days: summary.days || 0, bars: summary.bars || 0,
        missingOpen: summary.missingOpen || 0, missingIntraday: summary.missingIntraday || 0,
        openingVolumeMissing: summary.openingVolumeMissing || 0,
        openingMismatchDays: summary.openingMismatchDays || 0,
        missingAuctions: summary.missingAuctions || 0,
      } : E.range([]);
      coverage.push({ symbol, source: batch[0]?.source || summary?.source || '無真實資料', stats });
      if (custom[symbol]?.length) coverage.push({ symbol, source: '使用者匯入 CSV',
        stats: E.range(custom[symbol]) });
    }
  }

  function tableRow(values) {
    const tr = node('tr');
    for (const value of values) tr.append(node('td', value));
    return tr;
  }

  function renderCoverage() {
    $('coverage').replaceChildren(...coverage.map(({ symbol, source, stats: q }) => tableRow([
      symbol, source, !q.days ? '—' : running() ? '練習中隱藏' : `${q.first} ～ ${q.last}`,
      num(q.days), num(q.bars), num(q.missingOpen), num(q.missingIntraday),
      E.isStock(symbol) ? num(q.openingVolumeMissing) : '—',
      E.isStock(symbol) ? num(q.openingMismatchDays) : '—',
      E.isStock(symbol) ? `${q.missingAuctions}／${q.days}` : '—',
    ])));
  }

  function progress() {
    const symbol = currentSymbol();
    const rows = state.records.filter(record => record.symbol === symbol && E.isFormal(record));
    const trades = rows.filter(record => record.type === 'trade');
    const observations = rows.length - trades.length;
    const open = running() && active().position?.record;
    if (E.isFormal(open)) trades.push(open);
    const version = E.preferredRiskVersion(trades);
    const used = trades.filter(record => E.recordRiskVersion(record) === version).length;
    $('progress').value = Math.min(100, used);
    $('progressText').textContent = `${symbol} 出手 ${num(used)}／100 · 觀望 ${num(observations)}` +
      (trades.length > used ? ` · 另有 ${num(trades.length - used)} 筆其他規則紀錄未計入` : '');
  }

  async function show(nextPage) {
    if (nextPage !== 'practice') stop();
    page = nextPage;
    for (const name of ['practice', 'review', 'performance', 'settings']) $(name).hidden = name !== page;
    document.querySelectorAll('.tabs button').forEach(button => {
      if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    if (page === 'settings') {
      updateCoverage();
      syncForms();
      renderCoverage();
    }
    if (page === 'review') renderReview();
    if (page === 'performance') renderPerformance();
    if (page === 'practice') renderPractice();
  }

  function syncToolbar() {
    const s = settings();
    const market = E.marketOf(s.symbol);
    $('market').value = market;
    if ($('symbol').dataset.market !== market || (market === 'stock' && ![...$('symbol').options].some(option => option.value === s.symbol))) {
      $('symbol').dataset.market = market;
      const choices = market === 'stock'
        ? [...Object.keys(stockCatalog), ...(listedStock(s.symbol) ? [] : [s.symbol])]
          .filter(symbol => E.products[symbol])
          .map(symbol => [symbol, E.products[symbol]])
        : Object.entries(E.products).filter(([symbol]) => E.marketOf(symbol) === market);
      $('symbol').replaceChildren(...choices.map(([symbol, spec]) => new Option(`${symbol} · ${spec.label}`, symbol)));
    }
    $('stockSearchWrap').hidden = market !== 'stock';
    if (market !== 'stock') $('stockMatches').hidden = true;
    for (const id of ['symbol', 'start', 'fixed', 'layout', 'periodA', 'periodB', 'speed']) $(id).value = s[id];
    $('start').querySelector('[value="day"]').hidden = s.symbol !== 'TX';
    $('start').querySelector('[value="stock"]').hidden = market !== 'stock';
    $('start').querySelector('[value="us"]').hidden = market === 'stock';
    $('fixedWrap').hidden = s.start !== 'fixed';
    $('periodBWrap').hidden = s.layout === 'single';
    const lockProduct = readOnly || hasUnfinishedActive();
    $('symbol').disabled = lockProduct;
    $('market').disabled = lockProduct;
    $('start').disabled = lockProduct;
    $('fixed').disabled = lockProduct;
    if ($('stockSearch')) $('stockSearch').disabled = lockProduct;
    refreshRemaining();
    for (const id of ['layout', 'periodA', 'periodB', 'speed']) $(id).disabled = readOnly;
    $('charts').dataset.layout = s.layout;
    $('chartBBox').hidden = s.layout === 'single';
  }

  function methods() {
    if (!settings().methods.includes(method)) method = '';
  }

  function blankLabel(value) {
    const text = String(value || '').trim();
    return !text || text === BLANK_LABEL ? BLANK_LABEL : text;
  }

  function showOrderFeedback(text, bad = false) {
    orderMessage = text || '';
    orderMessageBad = Boolean(bad);
    const el = $('orderFeedback');
    el.textContent = orderMessage;
    el.hidden = !orderMessage;
    el.classList.toggle('bad', orderMessageBad);
  }

  function selectedReasonChip(record) {
    if (!record) return '';
    if (REASON_CHIPS.includes(record.method)) return record.method;
    if (REASON_CHIPS.includes(record.reason)) return record.reason;
    return '';
  }

  function reasonTargetRecord() {
    const a = active();
    if (a?.position?.record) return a.position.record;
    const observe = a?.lastObserve;
    const trade = a?.lastTrade;
    if (observe && (!trade || String(observe.decisionAt) >= String(trade.decisionAt))) return observe;
    return trade || observe || null;
  }

  function findLiveRecord(id) {
    if (!id) return null;
    if (active()?.position?.record?.id === id) return active().position.record;
    if (active()?.lastTrade?.id === id) return active().lastTrade;
    if (active()?.lastObserve?.id === id) return active().lastObserve;
    return state.records.find(item => item.id === id) || null;
  }

  function applyReasonToRecord(record, chip, note) {
    const selected = REASON_CHIPS.includes(chip) ? chip : '';
    const text = String(note || '').trim().slice(0, 500);
    if (record.type !== 'observe') record.method = selected || BLANK_LABEL;
    record.reason = blankLabel(text || selected);
    record.revision = (record.revision || 0) + 1;
  }

  function writeReason(record, chip, note) {
    if (!record || readOnly) return;
    const id = record.id;
    const targets = [
      record,
      state.records.find(item => item.id === id),
      active()?.position?.record,
      active()?.lastTrade,
      active()?.lastObserve,
    ].filter(item => item && item.id === id);
    for (const item of new Set(targets)) applyReasonToRecord(item, chip, note);
    const live = findLiveRecord(id) || record;
    save();
    showOrderFeedback(live.reason === BLANK_LABEL ? '理由仍是未填，可之後再補。' : `已更新理由：${live.method} · ${live.reason}`);
    if (page === 'practice') {
      renderPractice();
      return;
    }
    if (page === 'review') renderReview();
    if (page === 'performance') renderPerformance();
  }

  function reasonEditorBlock(record, compact = false) {
    const wrap = node('div', undefined, compact ? 'reason-inline' : undefined);
    wrap.dataset.recordId = record.id;
    const chips = node('div', undefined, 'method-buttons');
    const current = selectedReasonChip(record);
    const note = node('textarea');
    note.rows = 2;
    note.maxLength = 500;
    note.placeholder = '可再打字補充';
    note.value = record.reason === BLANK_LABEL ? '' : record.reason;
    note.setAttribute('aria-label', '補充說明（選填）');
    chips.replaceChildren(...REASON_CHIPS.map(label => {
      const button = node('button', label);
      button.type = 'button';
      button.dataset.reasonChip = label;
      button.setAttribute('aria-pressed', String(label === current));
      button.addEventListener('click', () => {
        if (record.reason === BLANK_LABEL || REASON_CHIPS.includes(record.reason)) {
          note.value = label === '其他' ? '' : label;
        }
        writeReason(record, label, note.value);
      });
      return button;
    }));
    const saveBtn = node('button', '儲存理由', 'primary');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', () => {
      const pressed = chips.querySelector('button[aria-pressed="true"]')?.textContent || current;
      writeReason(record, pressed, note.value);
    });
    wrap.append(chips, note, saveBtn);
    return wrap;
  }

  function renderReasonEditor() {
    const record = reasonTargetRecord();
    const editor = $('reasonEditor');
    if (!record || readOnly) {
      editor.hidden = true;
      return;
    }
    editor.hidden = false;
    const current = selectedReasonChip(record);
    $('reasonChips').replaceChildren(...REASON_CHIPS.map(label => {
      const button = node('button', label);
      button.type = 'button';
      button.dataset.reasonChip = label;
      button.setAttribute('aria-pressed', String(label === current));
      button.addEventListener('click', () => {
        $('reasonEdit').value = record.reason === BLANK_LABEL || REASON_CHIPS.includes(record.reason)
          ? (label === '其他' ? '' : label)
          : record.reason;
        $('reasonChips').querySelectorAll('button').forEach(item =>
          item.setAttribute('aria-pressed', String(item.textContent === label)));
        writeReason(record, label, $('reasonEdit').value);
      });
      return button;
    }));
    if (document.activeElement !== $('reasonEdit')) {
      $('reasonEdit').value = record.reason === BLANK_LABEL ? '' : record.reason;
    }
  }

  function applyReasonEdit(selectedMethod, note) {
    writeReason(reasonTargetRecord(), selectedMethod || method, note);
  }

  function statusTag(el, text, isActive) {
    el.textContent = text;
    el.classList.toggle('active', Boolean(isActive));
  }

  function estimatedFields(source) {
    return Array.isArray(source?.estimated) ? source.estimated : source?.estimated ? ['limits', 'dayTrade', 'shortAllowed'] : [];
  }

  function estimatedLimits(source) {
    return estimatedFields(source).includes('limits') || source?.estimated === true;
  }

  function leveragedOrUnlimitedSymbol(symbol = currentSymbol()) {
    // 常見 ±20% 槓桿／反向 ETF，或代號結尾 L／R 的無固定 10% 漲跌幅標的。
    return E.isStock(symbol) && /[LR]$/i.test(symbol);
  }

  function estimatedBand(source, product) {
    if (!estimatedLimits(source) || !product || product.kind !== 'stock') return null;
    const settlement = Number(source?.limits?.settlement);
    if (!Number.isFinite(settlement) || settlement <= 0) return null;
    return E.stockLimits(settlement, product);
  }

  function estimatedLimitsExceeded(source, product) {
    if (!estimatedLimits(source) || !Array.isArray(source?.rows)) return false;
    let band = estimatedBand(source, product);
    if (!band) {
      // stockLimits 無法取整時改用來源上下限；仍不可用則整天僅供回放。
      const up = Number(source.limits?.up);
      const down = Number(source.limits?.down);
      if (!Number.isFinite(up) || !Number.isFinite(down) || down <= 0 || up < down) return true;
      band = { up, down };
    }
    return source.rows.some(row => [1, 2, 3, 4].some(index => {
      const value = row[index];
      return Number.isFinite(value) && (value < band.down || value > band.up);
    }));
  }

  function snapSessionLimits(source, product) {
    if (!source?.limits || !product || product.kind !== 'stock') return source?.limits ?? null;
    if (leveragedOrUnlimitedSymbol(source.symbol || currentSymbol())) return null;
    if (estimatedLimitsExceeded(source, product)) return null;
    const settlement = Number(source.limits.settlement);
    const estimated = estimatedLimits(source);
    // 只有標成估算的來源才依昨收 ±10% 重算；官方漲跌停保留原值，只校正升降單位。
    if (estimated && Number.isFinite(settlement) && settlement > 0) {
      const computed = E.stockLimits(settlement, product);
      if (computed) {
        return { ...source.limits, up: computed.up, down: computed.down, settlement: computed.settlement };
      }
      // 估算卻算不出合法 ±10% 帶 → 僅供回放。
      return null;
    }
    const down = E.snapPrice(source.limits.down, 1, product);
    const up = E.snapPrice(source.limits.up, -1, product);
    if (Number.isFinite(down) && Number.isFinite(up) && down > 0 && up >= down) {
      return { ...source.limits, up, down };
    }
    return null;
  }

  function sessionTradeLimits(source = session(), product = currentProduct()) {
    return product?.kind === 'stock' ? snapSessionLimits(source, product) : source?.limits ?? null;
  }

  function stockOrderIssue(source, direction) {
    if (!E.isStock(currentSymbol()) || !source) return '';
    const product = currentProduct();
    if (leveragedOrUnlimitedSymbol()) {
      return '槓桿／反向或無固定漲跌幅標的（代號結尾 L／R）不開放下單，僅供回放';
    }
    if (estimatedLimitsExceeded(source, product)) {
      return '當日行情超出估算漲跌停（前收 ±10%）範圍，僅供回放';
    }
    const limits = snapSessionLimits(source, product);
    if (!limits) return '當日上下限缺可核對的基準，僅供回放';
    // 無當沖資料時依台股預設開放現股當沖練習；明確 false 才擋。
    if (source.dayTrade === false) return '當日現股當沖資格未開放，僅供回放';
    if (direction < 0) {
      if (source.shortAllowed === false) return '當日先賣後買未開放';
      if (source.shortAllowed !== true) return '當日先賣後買資格無資料，暫不開放';
    }
    return '';
  }

  function renderPractice() {
    if (page !== 'practice') return;
    const s = settings();
    const a = active();
    const current = latest();
    const source = session();
    const product = currentProduct();
    const symbol = currentSymbol();
    const stock = E.isStock(symbol);
    const unit = E.unitOf(symbol);
    const isRunning = running();
    const terminal = isRunning && atFinalBar();
    const position = a?.position;
    const pending = a?.pending;
    const flatRecord = a?.lastTrade;
    $('ticker').textContent = symbol;
    $('productName').textContent = product.label;
    $('contractSpec').textContent = stock ? `每張 1,000 股｜${product.etf ? 'ETF' : '股票'}價位分級跳動` :
      `最小跳動 ${product.tick}｜每點 ${shortMoney(product.point)} ${product.currency}`;
    const hasActive = Boolean(a && !a.ended);
    const loadFailed = hasActive && !source && Boolean(listedStock(a.symbol) || manifest[a.symbol]);
    const stranded = hasActive && !source && !loadFailed;
    statusTag($('runStatus'), readOnly ? '唯讀' : isRunning ?
      (terminal ? '最後一根' : timer ? '播放中' : '已暫停') :
      stranded ? '待結束' : loadFailed ? '讀取失敗' : source && a?.ended ? '已結束' : '尚未開始',
      (isRunning || stranded || loadFailed) && !readOnly);
    $('displayClock').textContent = current ? E.clock(barTime(current)) : '--:--';
    let timeLabel = current && a.ended ? `${source.day} · ${source.section}` : '台北時間';
    if (s.exchangeClock && current) {
      timeLabel += symbol === 'TX' || stock ? ` ／ ${E.clock(barTime(current))} TPE` :
        ` ／ ${E.clock(barTime(current), E.chicago)} CT`;
    }
    $('exchangeTime').textContent = timeLabel;
    $('play').disabled = readOnly || !isRunning || Boolean(timer) || terminal;
    $('pause').disabled = !timer;
    $('next').disabled = readOnly || !isRunning;
    $('finish').disabled = readOnly || (!isRunning && !stranded && !loadFailed);
    $('finish').textContent = terminal ? '完成回合' : position ? '結束並平倉' : '結束本回合';
    const showRetry = (stranded || loadFailed) && !readOnly;
    $('retryQuote').hidden = !showRetry;
    $('retryQuote').disabled = !showRetry;
    $('draw').disabled = readOnly || isRunning || hasActive;
    const orderDisabled = readOnly || !isRunning || Boolean(position || pending);
    $('long').disabled = orderDisabled || terminal || Boolean(stockOrderIssue(source, 1));
    $('short').disabled = orderDisabled || terminal || Boolean(stockOrderIssue(source, -1));
    $('short').textContent = stock ? '先賣後買' : '做空';
    $('next').hidden = terminal;
    $('observe').disabled = orderDisabled;
    $('entryActions').hidden = Boolean(position);
    $('positionActions').hidden = !position;
    const openLegs = position?.legs.filter(leg => !leg.exit) || [];
    const flattenable = openLegs.filter(leg => !leg.pendingExit);
    const waitingExits = Boolean(position) && openLegs.length > 0 && flattenable.length === 0;
    $('flatten').disabled = readOnly || !position || Boolean(pending) || waitingExits;
    const showFlattenOne = Boolean(position) && flattenable.length > 1;
    $('flattenOne').hidden = !showFlattenOne && !waitingExits;
    $('flattenOne').disabled = readOnly || !showFlattenOne || Boolean(pending) || waitingExits;
    $('moveBreakeven').disabled = readOnly || !position || Boolean(pending) ||
      openLegs.every(leg => leg.stop === position.entry);
    const oneLabel = stock
      ? (position?.direction < 0 ? '買回 1 張' : '平掉 1 張')
      : '平掉 1 口';
    if (waitingExits) {
      $('flatten').textContent = '全部平倉（待解鎖）';
      $('flattenOne').hidden = false;
      $('flattenOne').textContent = '各口／張已掛平倉，等待解鎖';
    } else if (position && current && isNew(position)) {
      const unreal = Execution.unrealized(position, current[4]);
      const sign = unreal > 0 ? '+' : '';
      const points = ((current[4] - position.entry) * position.direction);
      $('flatten').textContent = `全部平倉：現在 ${unreal >= 0 ? '獲利' : '虧損'} ${sign}${shortMoney(points)} ${stock ? '元' : '點'}／${sign}${shortMoney(unreal)} ${product.currency}`;
      if (showFlattenOne) {
        const oneMoney = Math.round(points * product.point * 100) / 100;
        $('flattenOne').textContent = `${oneLabel}：現在 ${oneMoney >= 0 ? '獲利' : '虧損'} ${sign}${shortMoney(points)} ${stock ? '元' : '點'}／${sign}${shortMoney(oneMoney)} ${product.currency}`;
      }
    } else {
      $('flatten').textContent = '全部平倉';
      if (showFlattenOne) $('flattenOne').textContent = oneLabel;
    }
    $('stopMinus').disabled = $('stopPlus').disabled = $('targetMinus').disabled =
      $('targetPlus').disabled = readOnly || !position || Boolean(pending) || !openLegs.length;
    if (position && openLegs[0]) {
      $('stopAdjustLabel').textContent = price(openLegs[0].stop, product);
      $('targetAdjustLabel').textContent = price(openLegs[0].target, product);
    } else {
      $('stopAdjustLabel').textContent = '—';
      $('targetAdjustLabel').textContent = '—';
    }
    $('reason').disabled = orderDisabled;
    const waitingFill = Boolean(pending);
    $('pendingNext').hidden = !waitingFill || terminal || readOnly;
    $('orderNext').disabled = readOnly || !waitingFill || !isRunning;
    statusTag($('orderState'), pending ? (pending.side ? '進場待成交' : '平倉待成交') :
      position ? (position.direction > 0 ? '持多單' : '持空單') : '空手', position || pending);
    const prepared = isRunning && !position && !pending ? preparedPlan() : null;
    const plan = position?.atm || pending?.atm || prepared?.plan || s.atm;
    const priceUnit = stock ? '價差' : '點數';
    $('atmShort').textContent = `${plan.auto ? '自動保護' : '手動保護'} · ${plan.legs.length} ${unit} · ${plan.unit === 'points' ? priceUnit : product.currency}${plan.be && plan.legs.length > 1 ? ' · 保本' : ''}${plan.auto ? ' · 自動' : ''}`;
    const stopDistance = plan.legs?.[0]?.stop;
    const targetDistance = plan.legs?.[0]?.target;
    const distanceUnit = plan.unit === 'money' ? product.currency : (stock ? '元' : '點');
    if (position && openLegs[0]) {
      $('stopPreviewLabel').textContent = '停損價';
      $('targetPreviewLabel').textContent = '停利價';
      $('stopPreview').textContent = price(openLegs[0].stop, product);
      $('targetPreview').textContent = price(openLegs[0].target, product);
    } else if (position) {
      $('stopPreviewLabel').textContent = '停損價';
      $('targetPreviewLabel').textContent = '停利價';
      $('stopPreview').textContent = '—';
      $('targetPreview').textContent = '—';
    } else {
      $('stopPreviewLabel').textContent = '停損距離';
      $('targetPreviewLabel').textContent = '停利距離';
      $('stopPreview').textContent = Number.isFinite(stopDistance)
        ? `${shortMoney(stopDistance)} ${distanceUnit}`
        : '—';
      $('targetPreview').textContent = Number.isFinite(targetDistance)
        ? `${shortMoney(targetDistance)} ${distanceUnit}`
        : '—';
    }
    const messages = [];
    if (prepared?.median != null) messages.push(`振幅基準 ${shortMoney(prepared.median)} ${stock ? '元' : '點'}（歷史 ${prepared.sampleDays} 日 · 近期 ${prepared.recentSampleBars} 根）`);
    if (!terminal && prepared?.sampleDays === 0) messages.push('同時刻歷史樣本不足，使用原設定，這筆列入試用');
    else if (prepared?.sampleDays > 0 && prepared.sampleDays <= 2) messages.push(`同時刻歷史僅 ${prepared.sampleDays} 日`);
    if (prepared?.historicalBackfillDays) messages.push(`收盤前向前補樣 ${prepared.historicalBackfillDays} 日`);
    if (prepared?.shortStop) messages.push('停損小於振幅基準');
    if (prepared?.plan.auto && prepared.median != null) messages.push(`自動首${unit}停損 ${shortMoney(plan.legs[0].stop)} ${stock ? '元' : '點'} · 停利 ${shortMoney(plan.legs[0].target)} ${stock ? '元' : '點'}`);
    if (prepared?.costFloorDistance) messages.push(`按來回成本設定的停損下限 ${shortMoney(prepared.costFloorDistance)} ${stock ? '元' : '點'}`);
    const tradeLimits = sessionTradeLimits(source, product);
    if (tradeLimits) {
      messages.push(estimatedLimits(source)
        ? `漲跌停為估算（±10%）：漲停 ${price(tradeLimits.up)} · 跌停 ${price(tradeLimits.down)}`
        : `漲停 ${price(tradeLimits.up)} · 跌停 ${price(tradeLimits.down)}`);
    } else if (stock && source) {
      const longIssue = stockOrderIssue(source, 1);
      if (longIssue) messages.push(longIssue);
    }
    if (waitingExits) messages.push('所有未平倉口／張已觸及日限待解鎖，暫不可再送平倉單');
    if (stock && source) {
      if (source.rows[0][0] > source.start) messages.push(`本日從 ${E.clock(source.rows[0][0])} 開始`);
      if (source.rows[0][6] === 'volume-missing') messages.push('開盤第一根成交量未提供');
      const opening = source.openCheck;
      if (opening?.status === 'mismatch') {
        messages.push(`開盤價與官方不符（來源 ${price(opening.sourceOpen)} 元，官方 ${price(opening.officialOpen)} 元）`);
      }
      if (source.dayTrade !== true && !stockOrderIssue(source, 1)) {
        messages.push(source.dayTrade === false
          ? '當日現股當沖資格未開放'
          : '當沖資格無資料，依台股預設開放現股當沖練習');
      }
      const issue = stockOrderIssue(source, -1);
      if (issue && issue !== stockOrderIssue(source, 1)) messages.push(issue);
      if (terminal || a.ended) {
        if (current?.[6] === 'auction') messages.push('13:30 收盤集合競價');
        else if (!source.closeAuction?.available) messages.push('缺 13:30 撮合資料，最晚可回放至最後可得行情');
      }
      if (a.ended && !source.closeAuction?.available && Number.isFinite(source.closeAuction?.officialClose)) {
        const label = atFinalBar() ? '最後可得分 K' : '結束回合時分 K';
        messages.push(`官方日收盤 ${price(source.closeAuction.officialClose)} 元 · ${label} 收價 ${price(current[4])} 元`);
      }
    }
    if (position?.atm) messages.push(`持倉計畫 · 市價滑價 ${position.rules.slippage} 跳 · ${stock ?
      '手續費 ' + shortMoney((position.rules.feeDiscount ?? 1) * 10) + ' 折' : '單邊手續費 ' + shortMoney(position.rules.fee)}`);
    const volumeFlag = (position?.record || flatRecord)?.liquidity?.at(-1);
    if (volumeFlag) messages.push(`${volumeFlag.action} ${volumeFlag.quantity} ${unit}超過當根量（${volumeFlag.volume} ${stock ? '股' : '口'}）的 10%`);
    $('planHint').textContent = messages.join('｜');
    const risk = !terminal && !position && !pending ? orderRisk(plan) : null;
    $('orderRisk').textContent = risk?.text ?? '';
    $('orderRisk').classList.toggle('risk-warning', Boolean(risk?.warning));
    $('riskPreview').textContent = risk
      ? `${shortMoney(risk.total ?? 0)} ${product.currency}`
      : (position ? '持倉中' : '—');
    const gate = $('orderGate');
    const longIssue = isRunning ? stockOrderIssue(source, 1) : '';
    if (!isRunning && !readOnly) {
      gate.hidden = false;
      gate.textContent = '請先按上方「開始練習」抽出一天行情，才能下單。';
      if (!orderMessage) showOrderFeedback('');
    } else if (isRunning && pending) {
      gate.hidden = false;
      const pendingText = pending.side
        ? `已送出${pending.side > 0 ? '買' : '賣'}單，下一根 K 棒開盤成交。可按下方「下一根」，或上面的播放／下一根。` +
          (blankLabel(pending.record?.reason) === BLANK_LABEL ? '理由可事後補填。' : '')
        : (Number.isInteger(pending.quantity)
          ? `平倉單已送出（1 ${unit}），下一根 K 棒開盤成交。可按下方「下一根」。`
          : '平倉單已送出，下一根 K 棒開盤成交。可按下方「下一根」。');
      gate.textContent = pendingText;
      showOrderFeedback(pendingText);
    } else if (isRunning && position) {
      gate.hidden = false;
      gate.textContent = openLegs.length > 1
        ? `目前有持倉。可用下方「全部平倉」或「${stock ? (position.direction < 0 ? '買回 1 張' : '平掉 1 張') : '平掉 1 口'}」，或等停損／停利自動出場。`
        : '目前有持倉。可用下方「全部平倉」，或等停損／停利自動出場；也可調整停損停利。';
      const el = $('orderFeedback');
      el.textContent = orderMessage;
      el.hidden = !orderMessage;
      el.classList.toggle('bad', orderMessageBad);
    } else if (isRunning && terminal) {
      gate.hidden = false;
      gate.textContent = '已到最後一根，無法再開新單。請按「完成回合」。';
      if (!orderMessage) showOrderFeedback('已到最後一根，不能再開新單。', true);
    } else if (isRunning && longIssue) {
      gate.hidden = false;
      gate.textContent = longIssue + '。若只是回放行情，仍可按播放／下一根查看。';
      if (!orderMessage) showOrderFeedback(gate.textContent, true);
    } else {
      gate.hidden = true;
      const el = $('orderFeedback');
      el.textContent = orderMessage;
      el.hidden = !orderMessage;
      el.classList.toggle('bad', orderMessageBad);
    }
    renderCostPreview(prepared?.costs, symbol, product.currency);
    const quote = position || flatRecord;
    if (quote) {
      const table = node('table');
      const header = node('thead');
      const tr = node('tr');
      for (const label of [`${unit}數`, '停損', '停利', '出場']) tr.append(node('th', label));
      header.append(tr);
      const body = node('tbody');
      quote.legs.forEach((leg, i) => body.append(tableRow([
        i + 1, price(leg.stop, product), price(leg.target, product),
        leg.exit ? `${E.exitLabels[leg.exit.reason]} ${price(leg.exit.price, product)}` :
          quote.mark ? '鎖死未平倉' : position ? '持有' : '未成交',
      ])));
      table.append(header, body);
      $('position').replaceChildren(node('strong', `${action({ symbol, direction: quote.direction })} · 進場 ${price(quote.entry, product)}`), table);
      if (quote.closeData === 'last-bar') $('position').append(node('p', '資料尾端模擬平倉 · 無 13:30 撮合資料', 'muted'));
      if (quote.mark) $('position').append(node('p', `鎖死估值 ${shortMoney(quote.mark.net)} ${product.currency} · 最後價 ${price(quote.mark.price)}`, 'muted'));
      if (quote.mark?.uncoveredShort) $('position').append(node('p', '未含借券與強制回補費用', 'muted'));
      if (isNew(position) && current) $('position').append(node('p',
        `浮動損益 ${shortMoney(Execution.unrealized(position, current[4]))} ${product.currency}（扣費前）`, 'muted'));
      const record = position?.record || flatRecord;
      if (record) {
        $('position').append(node('p',
          `目前理由：${blankLabel(record.method)} · ${blankLabel(record.reason)}`, 'muted'));
      }
    } else {
      $('position').replaceChildren();
    }
    renderReasonEditor();
    const entries = coverage.filter(row => row.symbol === symbol);
    $('dataHint').textContent = source ? `行情來源 · ${source.source}` :
      showRetry
        ? (loadFailed
          ? '行情讀取失敗。可按「重新抓取行情」，或結束本回合（會先保存已有交易）。'
          : '暫時抓不到行情。可按「重新抓取行情」；結束本回合會先保存已有交易。')
        : entries.map(({ source: label, stats }) => stats.days ? `${label} · ${stats.days} 個交易日` : label).join(' ／ ');
    if (source && (estimatedLimitsExceeded(source, product) || leveragedOrUnlimitedSymbol(symbol))) {
      $('dataHint').textContent += ' · ' + (stockOrderIssue(source, 1) || '僅供回放');
    } else if (source?.estimated) {
      $('dataHint').textContent += estimatedFields(source).includes('limits') || source.estimated === true
        ? ' · 漲跌停為估算（±10%）；當沖資格未經官方核對'
        : ' · 漲跌停與當沖資格未經官方核對';
    }
    progress();
    scheduleCharts();
  }

  function chartData(period) {
    const current = session();
    const a = active();
    const history = chartHistory();
    if (!current || !latest()) return [[], []];
    const overlays = settings().overlays;
    const cached = chartCache.get(period);
    if (cached?.index === a.index && cached.overlays === overlays) return cached.result;
    const bars = E.chartBars(history, current, a.index + 1, period, currentSymbol(), overlays.vwap);
    const result = [bars, E.overlayValues(bars, overlays)];
    chartCache.set(period, { index: a.index, overlays, result });
    return result;
  }

  function scheduleCharts() {
    if (raf || page !== 'practice') return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (page !== 'practice') return;
      const primary = paint('A', settings().periodA);
      const secondary = settings().layout !== 'single' && paint('B', settings().periodB);
      if (primary || secondary) {
        save();
        refreshRemaining();
      }
    });
  }

  function paint(slot, period) {
    const main = slot === 'A';
    const canvas = $('chart' + slot);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const scale = window.devicePixelRatio || 1;
    const width = Math.round(w * scale);
    const height = Math.round(h * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(width / w, 0, 0, height / h, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    const [bars, overlays] = chartData(period);
    const top = 12, left = 5, bottom = h - 28, right = w - 66;
    const grid = '#2a3a30';
    const text = '#a2b3a7';
    const shown = Math.min(Math.max(12, Math.floor((right - left) / 7)), main ? 80 : 105);
    const offset = Math.min(chartOffsets[slot], Math.max(0, bars.length - 1));
    const end = bars.length - offset;
    const first = Math.max(0, end - shown);
    const view = bars.slice(first, end);
    const points = overlays.slice(first, end);
    const last = view.at(-1);
    const lastOnScreen = view.length - 1;
    const step = (right - left - 5) / Math.max(Math.min(shown, 16), view.length);
    const x = i => right - 4 - (lastOnScreen - i + 0.5) * step;
    const colors = settings().redUp ? ['#fb918a', '#7fd9a7'] : ['#7fd9a7', '#fb918a'];
    const opts = settings().overlays;
    const series = [
      ['ema', 'ema'], ['sma', 'sma'], ['bb', 'up'], ['bb', 'mid'], ['bb', 'down'], ['vwap', 'vwap'],
    ].filter(([key]) => opts[key].on);
    const prices = [...view.flatMap(b => [b.l, b.h]), ...points.flatMap(p =>
      series.map(([, field]) => p[field]).filter(Number.isFinite))];
    const minimum = last ? Math.min(...prices) : 0;
    const maximum = last ? Math.max(...prices) : 1;
    const padding = Math.max((maximum - minimum) * .08, currentProduct().tick * 2);
    const low = minimum - padding, high = maximum + padding;
    const volTop = bottom - (bottom - top) * .14;
    const y = p => top + (high - p) / (high - low) * (volTop - top);
    const vMax = Math.max(1, ...view.map(b => b.v));
    const vY = v => bottom - v / vMax * (bottom - volTop - 3);
    const line = (x1, y1, x2, y2, color) => {
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    for (let i = 0; i <= 5; i++) {
      const py = top + (volTop - top) * i / 5;
      line(left, py, right, py, grid);
      ctx.fillStyle = text;
      if (last) ctx.fillText(price(high - (high - low) * i / 5), right + 5, py);
    }
    line(left, bottom, right, bottom, grid);
    line(right, top, right, bottom, grid);
    if (!last) {
      for (let i = 0; i < 6; i++) line(left + (right - left) * i / 5, top, left + (right - left) * i / 5, bottom, grid);
      ctx.fillStyle = text;
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('按「開始練習」後就會出現行情', (left + right) / 2, Math.round((top + volTop) / 2));
      ctx.textAlign = 'left';
    } else {
      const labelGap = Math.max(1, Math.ceil(56 / step));
      for (let i = lastOnScreen; i >= 0; i -= labelGap) {
        const px = x(i);
        const tx = Math.min(right - 36, Math.max(left, px - 15));
        line(px, top, px, bottom, grid);
        ctx.fillStyle = text;
        ctx.fillText(E.clock(view[i].t), tx, bottom + 13);
      }
      for (const [i, bar] of view.entries()) {
        const px = x(i);
        const color = bar.c >= bar.o ? colors[0] : colors[1];
        const body = Math.min(10, Math.max(2, step * .63));
        ctx.fillStyle = color;
        ctx.globalAlpha = .35;
        ctx.fillRect(px - body / 2, vY(bar.v), body, bottom - vY(bar.v));
        ctx.globalAlpha = 1;
        line(px, y(bar.h), px, y(bar.l), color);
        ctx.fillRect(px - body / 2, Math.min(y(bar.o), y(bar.c)), body, Math.max(1, Math.abs(y(bar.o) - y(bar.c))));
        if (bar.gap) {
          ctx.setLineDash([3, 4]);
          line(px, top, px, bottom, '#eac478');
          ctx.setLineDash([]);
          ctx.fillStyle = '#ffd991';
          ctx.fillText(`缺 ${bar.gap} 分`, Math.max(left, Math.min(right - 64, px + 4)), top + 9);
        }
      }
      for (const [key, field] of series) {
        ctx.beginPath();
        let joined = false;
        points.forEach((point, i) => {
          if (point[field] === null) { joined = false; return; }
          if (joined && !view[i].gap && !(key === 'vwap' && view[i].sessionStart)) ctx.lineTo(x(i), y(point[field]));
          else ctx.moveTo(x(i), y(point[field]));
          joined = true;
        });
        ctx.strokeStyle = E.indicators[key].color;
        ctx.globalAlpha = field === 'mid' ? .45 : .86;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      const latestY = y(last.c);
      const color = last.c >= last.o ? colors[0] : colors[1];
      ctx.setLineDash([3, 4]);
      line(left, latestY, right, latestY, color);
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillRect(right, latestY - 8, w - right, 16);
      ctx.fillStyle = '#112016';
      ctx.fillText(price(last.c), right + 5, latestY);

      const position = offset ? null : active()?.position;
      const pending = offset ? null : active()?.pending;
      const levels = new Map();
      if (position) {
        levels.set(position.entry, ['進場', '#9dbdfa']);
        position.legs.forEach((leg, i) => {
          if (!leg.exit) {
            levels.set(leg.stop, [leg.stop === position.entry ? '進場／保本' : `停損 ${i + 1}`, '#fb918a']);
            levels.set(leg.target, [`停利 ${i + 1}`, '#7fd9a7']);
          }
        });
      } else if (pending?.side && pending.atm && last) {
        const preview = E.enter(currentSymbol(), pending.side, { 0: last.t, 4: last.c }, pending.atm);
        if (preview) {
          levels.set(preview.entry, ['預計進場', '#9dbdfa']);
          preview.legs.forEach((leg, i) => {
            levels.set(leg.stop, [`預計停損 ${i + 1}`, '#fb918a']);
            levels.set(leg.target, [`預計停利 ${i + 1}`, '#7fd9a7']);
          });
        }
      }
      if (levels.size) {
        ctx.setLineDash([6, 3]);
        let above = 0, below = 0;
        for (const [level, [label, tint]] of levels) {
          const ordinate = level > high ? top + 7 + above++ * 13 :
            level < low ? volTop - 7 - below++ * 13 : y(level);
          line(left, ordinate, right, ordinate, tint);
          ctx.fillStyle = tint;
          ctx.fillText(`${level > high ? '↑ ' : level < low ? '↓ ' : ''}${label} ${price(level)}`, left + 3, ordinate - 6);
        }
        ctx.setLineDash([]);
      }
      chartMetrics[slot] = last ? {
        left, right, top, bottom, high, low,
        priceAt: py => high - (py - top) / (bottom - top) * (high - low),
        yAt: level => y(level),
        levels: [...levels.keys()],
      } : null;

      const pointer = hovered[slot];
      if (pointer && pointer.x >= left && pointer.x <= right && pointer.y <= bottom && pointer.y >= top) {
        const index = Math.round((pointer.x - x(0)) / step);
        if (view[index]) {
          line(x(index), top, x(index), bottom, '#96b09d');
          line(left, pointer.y, right, pointer.y, '#96b09d');
        }
      }
    }
    const pointer = hovered[slot];
    const focusIndex = pointer ? Math.round((pointer.x - x(0)) / step) : lastOnScreen;
    const selected = view[focusIndex] || last;
    const selectedValues = points[focusIndex] || points.at(-1);
    const partial = !offset && last && running() && latest()[0] < last.t + period - 1;
    $('chart' + slot + 'Label').textContent = `${main ? '主圖' : '副圖'} · ${period}K${partial ? ' · 形成中' : ''}${offset ? ' · 歷史' : ''}`;
    $('chart' + slot + 'Price').textContent = selected ?
      `開 ${price(selected.o)} 高 ${price(selected.h)} 低 ${price(selected.l)} 收 ${price(selected.c)}` +
      (selected.volumeMissing ? ' · 成交量未提供' : '') : '';
    canvas.setAttribute('aria-label', selected ?
      `${period} 分 K，台北 ${E.clock(selected.t)}，${$('chart' + slot + 'Price').textContent}` : `${period} 分 K，等待抽取行情`);
    $('legend' + slot).replaceChildren(...Object.entries(E.indicators).filter(([key]) => opts[key].on)
      .map(([key, spec]) => {
        const value = selectedValues?.[key === 'bb' ? 'mid' : key];
        const label = node('span', `${spec.label}${opts[key].period ? ' ' + opts[key].period : ''} ${Number.isFinite(value) ? price(value) : '—'}`);
        label.style.color = spec.color;
        return label;
      }));
    return noteWarmup(view);
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    renderPractice();
  }

  function startPlayback() {
    if (!readOnly && running() && !timer && !atFinalBar()) {
      timer = setInterval(step, 1000 / settings().speed);
      renderPractice();
    }
  }

  function roundSession(prior) {
    return available(prior.symbol).find(item => item.day === prior.day && item.section === prior.section);
  }

  function sessionWindow(item) {
    return { day: item.day, marketFrom: item.rows[0][0], marketTo: item.rows.at(-1)[0] };
  }

  function noteWarmup(view) {
    const entry = round();
    if (!entry || readOnly || !view.length) return false;
    const seen = entry.warmupSeen ?? [];
    const added = chartHistory().filter(item => view.some(bar => bar.t >= item.start && bar.t <= item.rows.at(-1)[0]))
      .map(sessionWindow).filter(window => !seen.some(item => item.marketFrom === window.marketFrom));
    if (!added.length) return false;
    entry.warmupSeen = [...seen, ...added];
    entry.revision++;
    return true;
  }

  function incompleteSessionData(candidate) {
    // 只排除「抓取當天且在 13:30 前抓到」的那一天；冷門股歷史日不因最後一根較早而被誤判。
    if (!candidate?.rows?.length) return true;
    if (!candidate.fetchedAt) return false;
    const when = new Date(candidate.fetchedAt);
    if (!Number.isFinite(when.getTime())) return false;
    const taipei = new Date(when.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
    const y = taipei.getFullYear();
    const m = String(taipei.getMonth() + 1).padStart(2, '0');
    const d = String(taipei.getDate()).padStart(2, '0');
    if (`${y}-${m}-${d}` !== candidate.day) return false;
    return taipei.getHours() * 60 + taipei.getMinutes() < 13 * 60 + 30;
  }

  function drawCandidates(s) {
    const groups = new Map();
    const seenDays = new Set();
    const viewed = [];
    const unknown = [];
    for (const prior of state.rounds) {
      if (prior.ended) seenDays.add(prior.day);
      if (prior.warmupSeen) viewed.push(...prior.warmupSeen);
      if (!prior.warmupTracking) {
        const item = roundSession(prior);
        if (item) unknown.push(...E.precedingSessions(available(prior.symbol), item, prior.symbol).map(sessionWindow));
      }
    }
    const fresh = new Map();
    const sessions = available(s.symbol);
    for (const candidate of sessions) {
      if (E.isStock(s.symbol) && incompleteSessionData(candidate)) continue;
      const index = E.startingIndex(candidate, s);
      if (index < 0) continue;
      if (!groups.has(candidate.day)) groups.set(candidate.day, []);
      const exposure = { symbol: s.symbol, section: candidate.section, ...sessionWindow(candidate),
        marketFrom: candidate.rows[index][0] };
      const warmupRevealed = E.warmupExposure(exposure, viewed, unknown);
      const crossRevealed = E.crossMarketReveal(state.rounds, exposure, prior => {
        const item = roundSession(prior);
        return item ? sessionWindow(item) : null;
      });
      const item = { candidate, index, exposure, crossRevealed, warmupRevealed };
      groups.get(candidate.day).push(item);
      if (!seenDays.has(candidate.day) && warmupRevealed === false && !crossRevealed &&
          E.practicePlan(s.atm, E.productFor(s.symbol, candidate.day), sessions, candidate, index, s.symbol).sampleDays > 0) {
        if (!fresh.has(candidate.day)) fresh.set(candidate.day, []);
        fresh.get(candidate.day).push(item);
      }
    }
    return { groups, fresh };
  }

  function refreshRemaining() {
    $('drawRemaining').textContent = running() ? '' :
      `未看過且有歷史樣本 · 剩餘 ${num(drawCandidates(settings()).fresh.size)} 天`;
  }

  async function draw() {
    if (readOnly || running()) return;
    const s = settings();
    // 僅有單日備援時，抽取前先重新抓取完整行情。
    if (E.isStock(s.symbol) && !listedStock(s.symbol) && !manifest[s.symbol] && WORKER_URL) {
      const current = available(s.symbol);
      if (current.length === 1 && current[0].practiceFallback) {
        delete embedded[s.symbol];
        await loadLive(s.symbol);
      }
    }
    const loaded = await ensureLoaded(settings().symbol);
    if (loaded.status === 'error') {
      notice('行情暫時讀不到，請稍後再試。', true);
      return;
    }
    if (!available(s.symbol).length) {
      notice(listedStock(s.symbol) || !E.isStock(s.symbol)
        ? '這個商品的行情還沒準備好。請稍後再試，或改選其他商品。'
        : (WORKER_URL ? '暫時抓不到，稍後再試' : '即時抓取尚未啟用'), true);
      return;
    }
    const choices = drawCandidates(s);
    const groups = choices.fresh.size ? choices.fresh : choices.groups;
    if (!groups.size) {
      notice('這個商品或起始時間沒有可用行情。請換起始時間，或匯入 1 分 K CSV。', true);
      return;
    }
    const seen = new Map();
    for (const item of state.rounds) {
      if (item.symbol === s.symbol) seen.set(item.day, (seen.get(item.day) || 0) + 1);
    }
    const days = [...groups.keys()];
    const fewest = Math.min(...days.map(day => seen.get(day) || 0));
    const leastSeen = days.filter(day => (seen.get(day) || 0) === fewest);
    const previous = session()?.day;
    const eligible = leastSeen.length > 1 ? leastSeen.filter(day => day !== previous) : leastSeen;
    const selected = groups.get(eligible[Math.floor(Math.random() * eligible.length)]);
    const { candidate, index, exposure, crossRevealed, warmupRevealed } = selected[Math.floor(Math.random() * selected.length)];
    const firstRow = candidate.rows[index];
    const firstMinute = firstRow[0];
    state.active = { id: uid(), symbol: s.symbol, key: candidate.id, contract: candidate.contract,
      index, cursor: firstMinute, lastBar: firstRow.slice(), lastDay: candidate.day,
      lastLimits: sessionTradeLimits(candidate, E.productFor(s.symbol, candidate.day)),
      position: null, shadows: [], pending: null, ended: false };
    state.rounds.push({ id: active().id, ...exposure, marketTo: firstMinute, crossRevealed, warmupRevealed,
      warmupTracking: true, warmupSeen: [],
      drawNumber: (seen.get(candidate.day) || 0) + 1, played: 1, trades: 0, ended: false, revision: 1 });
    persistPracticeSession();
    $('reason').value = '';
    method = '';
    methods();
    save();
    notice();
    syncToolbar();
    renderPractice();
  }

  function recordBase(type, reason, selected, basis) {
    const [bars, lines] = chartData(settings().periodA);
    const terminal = type === 'observe' && atFinalBar();
    const decisionMinute = barTime(latest());
    const stock = E.isStock(active().symbol);
    const costFloor = basis.plan.auto ? basis.plan.costFloor ?? 0 : 0;
    return {
      id: uid(), run: active().id, symbol: active().symbol, day: null,
      type, terminal, time: E.clock(decisionMinute), decisionAt: new Date(decisionMinute * 60000).toISOString(),
      section: session().section, reason, method: selected, legacy: basis.sampleDays === 0 && !terminal,
      riskBasis: { version: stock ? (costFloor > 0 ? E.stockCostRiskVersion : E.stockRiskVersion) :
        (costFloor > 0 ? E.costRiskVersion : E.riskVersion),
        sampleDays: basis.sampleDays, median: basis.median,
        historicalMedian: basis.historicalMedian, recentMedian: basis.recentMedian,
        recentSampleBars: basis.recentSampleBars, historicalBackfillDays: basis.historicalBackfillDays,
        costFloor, costFloorDistance: basis.costFloorDistance ?? 0,
        mode: settings().atm.auto ? (basis.median === null ? 'fallback' : 'auto') : 'manual' },
      period: settings().periodA, market: E.marketState(bars, lines, settings().overlays),
    };
  }

  function orderRisk(plan, direction) {
    const product = currentProduct();
    const { currency, point } = product;
    const stock = E.isStock(currentSymbol());
    const unit = E.unitOf(currentSymbol());
    const { capital, marginBook } = settings();
    const quote = latest()?.[4];
    const perLeg = plan.legs.map(leg => stock && quote ? Math.max(...(direction ? [direction] : [1, -1])
      .map(side => Math.abs(E.orderLevels(quote, side, leg, plan.unit, product).stop - quote) * point)) :
      E.distance(leg.stop, plan.unit, product, true) * point);
    const total = perLeg.reduce((sum, amount) => sum + amount, 0);
    const required = (stock ? (quote ?? 0) * point : marginBook[currentSymbol()] || 0) * perLeg.length;
    const requiredLabel = stock ? '估計名目成交額' : '所需保證金';
    let text = `初始停損風險 · ${perLeg.map((amount, i) => `第 ${i + 1} ${unit} ${shortMoney(amount)}`).join(' ／ ')} · 合計 ${shortMoney(total)} ${currency}（費稅與滑價另計）`;
    if (required) text += ` · ${requiredLabel} ${shortMoney(required)} ${currency}`;
    const account = E.accountKey(product);
    if (!capital[account]) {
      return { text: text + ' · 尚未設定本金，無法檢查資金是否足夠', warning: '', total };
    }
    const balance = Performance.accountBalance(state.records, capital, account);
    text += ` · 帳戶餘額 ${shortMoney(balance)} ${currency} · 風險占餘額 ${balance > 0 ? percent(total / balance) : '—'}`;
    const warnings = [];
    if (total > balance) warnings.push('停損風險超過餘額');
    if (required && required > balance) warnings.push(`${requiredLabel}超過餘額`);
    const warning = warnings.join('、');
    return { text: text + (warning ? ` · 警告：${warning}` : ''), warning, total };
  }

  function costWarnings(estimate) {
    if (!Number.isFinite(estimate?.entryPrice)) return '';
    if (!estimate.targetReachable) return '至少一個停利價今日無法成交';
    if (estimate.targetNet <= 0) return '停利扣成本後沒有淨利';
    if (!estimate.stopReachable) return '停損估計不可成交';
    const threshold = settings().winRateWarning / 100;
    if (estimate.breakEvenWinRate > threshold) return `打平勝率 ${percent(estimate.breakEvenWinRate)} 超過門檻 ${percent(threshold)}`;
    return '';
  }

  function renderCostPreview(estimates, symbol, currency) {
    const panel = $('costPreview');
    panel.replaceChildren();
    if (!estimates?.length) return;
    const sides = node('div', undefined, 'cost-sides');
    const money = amount => Number.isFinite(amount) ? shortMoney(amount) : '—';
    for (const estimate of estimates) {
      const direction = action({ symbol, direction: estimate.direction });
      const side = node('div', undefined, 'cost-side');
      side.append(node('strong', direction));
      sides.append(side);
      if (!Number.isFinite(estimate.entryPrice)) {
        side.append(node('p', '參考價無法估計進場'));
        continue;
      }
      const stats = node('dl');
      for (const [label, value] of [
        ['來回成本', estimate.roundTripReachable ? money(estimate.roundTripCost) : '日限不可成交'],
        ['停利淨損益', money(estimate.targetNet)],
        ['停損淨賠', Number.isFinite(estimate.stopNet) ? money(-estimate.stopNet) : '—'],
        ['打平勝率', percent(estimate.breakEvenWinRate)],
      ]) {
        stats.append(node('dt', label), node('dd', value));
      }
      side.append(stats);
      const warning = costWarnings(estimate);
      if (warning) side.append(node('p', warning, 'risk-warning'));
    }
    panel.append(node('p', `依目前收價預估 · ${E.isStock(symbol) ? '元' : currency}`, 'muted'), sides);
  }

  function decision(direction) {
    if (readOnly || !running() || active().position || active().pending) {
      if (!running()) {
        showOrderFeedback('請先按「開始練習」抽出一天行情，才能下單。', true);
        notice('請先按「開始練習」抽出一天行情，才能下單。', true);
      } else if (active()?.pending) {
        showOrderFeedback('上一筆委託還在等待下一根開盤成交。請先按「下一根」。', true);
        notice('上一筆委託還在等待成交。', true);
      } else if (active()?.position) {
        showOrderFeedback('目前已有持倉。要出場請按「全部平倉」，或等停損／停利。', true);
      }
      return;
    }
    if (direction && atFinalBar()) {
      showOrderFeedback('已到最後一根，不能再開新單。請按「完成回合」。', true);
      notice('已到最後一根，無法再開新單。', true);
      return;
    }
    const issue = direction && stockOrderIssue(session(), direction);
    if (issue) {
      showOrderFeedback(issue + '。可改回放，或換有資格的交易日／商品。', true);
      notice(issue, true);
      return;
    }
    const note = $('reason').value.trim();
    // engine 要求 method ≤ 24 字且非空；下單時一律先寫「未填」，常用標籤改事後補選。
    const selected = BLANK_LABEL;
    const reason = blankLabel(note);
    const prepared = preparedPlan();
    if (direction) {
      const warning = [orderRisk(prepared.plan, direction).warning,
        costWarnings(prepared.costs?.find(item => item.direction === direction))].filter(Boolean).join('、');
      const tradeRecord = recordBase('trade', reason, selected, prepared);
      tradeRecord.limitsEstimated = E.isStock(active().symbol) ? estimatedLimits(session()) : false;
      active().pending = { side: direction, atm: prepared.plan, rules: E.executionRules(settings(), currentSymbol()),
        record: tradeRecord };
      if (prepared.basePlan.auto && prepared.basePlan.costFloor) active().pending.basePlan = prepared.basePlan;
      active().lastTrade = null;
      active().lastObserve = null;
      const sideLabel = direction > 0 ? '買' : '賣';
      const message = `已送出${sideLabel}單，下一根 K 棒開盤成交。圖上會在成交後標出進場價、停損與停利。` +
        (reason === BLANK_LABEL ? '理由可事後補填。' : '') +
        (prepared.shortStop ? '停損低於振幅基準。' : '') +
        (prepared.sampleDays === 0 ? '同時刻歷史樣本不足，這筆列入試用。' : '') +
        (warning ? `警告：${warning}。` : '');
      notice(message, Boolean(warning));
      showOrderFeedback(message, Boolean(warning));
    } else {
      const observeRecord = recordBase('observe', reason, '觀望', prepared);
      state.records.push(observeRecord);
      active().lastObserve = observeRecord;
      notice('已記錄觀望。');
      showOrderFeedback(reason === BLANK_LABEL ? '已記下觀望（理由未填，可之後再補）。' : '已記下觀望。');
    }
    $('reason').value = '';
    method = '';
    save();
    renderPractice();
    if (direction) $('pendingNext').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }

  function queueFlatten(one = false) {
    if (readOnly || !running() || atFinalBar() || !active().position || active().pending) return;
    const open = active().position.legs.filter(leg => !leg.exit && !leg.pendingExit);
    if (!open.length) {
      showOrderFeedback('所有未平倉口／張已掛平倉等待解鎖，暫不可再送單。');
      return;
    }
    if (one && open.length <= 1) return;
    active().pending = { end: false, quantity: one ? 1 : null };
    const unit = E.unitOf(active().symbol);
    const message = one
      ? `平倉單已送出（1 ${unit}），下一根 K 棒開盤成交（含滑價）。`
      : '平倉單已送出，下一根 K 棒開盤成交（含滑價）。';
    notice(message);
    showOrderFeedback(message);
    save();
    renderPractice();
    $('pendingNext').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }

  function syncOpenLevels(position, mutate) {
    for (const branch of [position, position.alternate].filter(Boolean)) {
      for (const leg of branch.legs) {
        if (leg.exit) continue;
        mutate(leg);
      }
    }
  }

  function breakEvenArmed(position) {
    if (!position?.atm?.be) return false;
    return [position, position.alternate].filter(Boolean).some(branch => {
      const trigger = branch.legs.find(leg => !leg.exit || leg.exit?.reason !== 'manual');
      return trigger?.exit?.reason === 'target';
    });
  }

  function syncBreakEvenStops(position) {
    if (!position?.atm?.be) return;
    for (const branch of [position, position.alternate].filter(Boolean)) {
      const trigger = branch.legs.find(leg => !leg.exit || leg.exit?.reason !== 'manual');
      if (trigger?.exit?.reason !== 'target') continue;
      for (const leg of branch.legs) {
        if (leg.exit || leg.pendingExit) continue;
        // 只把較不利的停損移到進場價，不把已較有利的停損往回移。
        const improve = position.direction > 0 ? leg.stop < position.entry : leg.stop > position.entry;
        if (improve) leg.stop = position.entry;
      }
    }
  }

  function moveStopsToBreakeven() {
    const position = active()?.position;
    if (readOnly || !position || active().pending) return;
    let changed = 0;
    syncOpenLevels(position, leg => {
      if (leg.stop === position.entry) return;
      leg.stop = position.entry;
      changed++;
    });
    if (!changed) {
      showOrderFeedback('停損已在保本，不用再移。');
      return;
    }
    notice('已把未平倉的停損移到進場價（保本）。');
    showOrderFeedback('已移動停損到保本。下一根起依新停損判斷。');
    save();
    renderPractice();
    scheduleCharts();
  }

  function nudgeOpenLevel(kind, direction) {
    const position = active()?.position;
    if (readOnly || !position || active().pending) return;
    const product = currentProduct();
    const open = position.legs.filter(leg => !leg.exit);
    if (!open.length) return;
    syncOpenLevels(position, leg => {
      if (kind === 'stop') {
        const next = product.kind === 'stock'
          ? E.moveTicks(leg.stop, direction, product)
          : Number((leg.stop + direction * product.tick).toFixed(product.decimals));
        // 停損不可穿越進場價到獲利側反方向過頭；至少留在合理一側
        if (position.direction > 0 && next >= leg.target) return;
        if (position.direction < 0 && next <= leg.target) return;
        leg.stop = next;
      } else {
        const next = product.kind === 'stock'
          ? E.moveTicks(leg.target, direction, product)
          : Number((leg.target + direction * product.tick).toFixed(product.decimals));
        if (position.direction > 0 && next <= leg.stop) return;
        if (position.direction < 0 && next >= leg.stop) return;
        leg.target = next;
      }
    });
    save();
    renderPractice();
    scheduleCharts();
  }

  function liquidity(position, row, quantity, action) {
    const stock = E.isStock(position.symbol);
    if (row[6] === 'volume-missing' || quantity * (stock ? 1000 : 1) <= row[5] * cap) return '';
    (position.record.liquidity ||= []).push({ at: new Date(barTime(row) * 60000).toISOString(),
      quantity, volume: row[5], action });
    return ` 此筆${E.unitOf(position.symbol)}數超過成交分鐘交易量的 10%，流動性可能不足。`;
  }

  function executePending(row, ticks) {
    const a = active();
    const order = a.pending;
    if (!order) return;
    a.pending = null;
    const limits = sessionTradeLimits();
    const auction = row[6] === 'auction';
    if (order.side) {
      if (auction) {
        recordUnfilled(order, '收盤集合競價未成交', row[0] * 60000);
        notice('收盤集合競價僅接受限價，市價進場未成交。', true);
        return;
      }
      const product = currentProduct();
      if (order.basePlan) {
        const estimate = Execution.estimateOrder(a.symbol, product, order.side, row[1], order.basePlan, order.rules, limits);
        if (estimate) {
          const adjusted = E.applyCostFloor(order.basePlan, product, [{ direction: order.side, ...estimate }]);
          order.atm = adjusted.plan;
          order.record.riskBasis.costFloorDistance = adjusted.costFloorDistance;
        }
      }
      a.position = Execution.enter(a.symbol, product, order.side, row, order.atm, order.rules, limits,
        ticks?.[0]?.[0]);
      if (!a.position) {
        recordUnfilled(order, '漲跌停未成交', row[0] * 60000 + (ticks?.[0]?.[0] ?? 0) * 1000);
        notice('漲跌停未成交，已留在本回合的委託紀錄。', true);
        return;
      }
      a.position.record = order.record;
      const current = round();
      if (current) { current.trades++; current.revision++; }
      persistPracticeSession();
      notice('市價進場 ' + price(a.position.entry) + liquidity(a.position, row, a.position.legs.length, '進場'));
    } else if (a.position) {
      const flattenQty = Number.isInteger(order.quantity) ? order.quantity : null;
      const unit = E.unitOf(a.symbol);
      if (isNew(a.position)) {
        if (auction) a.position.record.closeData = 'auction';
        const before = a.position.legs.filter(leg => !leg.exit).length;
        const armedBefore = breakEvenArmed(a.position);
        const closed = Execution.flatten(a.position, row, 'manual', limits, auction, ticks?.[0]?.[0], flattenQty);
        const filled = before - a.position.legs.filter(leg => !leg.exit).length;
        const warning = liquidity(a.position, row, filled, '手動平倉');
        if (a.position.flattenStatus === 'invalid' && !filled) {
          // 價格無效：還原 pending，下一根再試，避免清掉委託後什麼都不做。
          a.pending = order;
          notice('這一根報價無效，平倉單保留到下一根再試。' + warning, true);
          showOrderFeedback('平倉單因報價無效暫未成交，已保留委託。');
          return;
        }
        if (closed) {
          commitTrade(true);
          notice('手動平倉已成交。' + warning);
          showOrderFeedback(`已平掉 ${before} ${unit}。` + warning);
        } else if (filled) {
          // 只有這次平倉讓保本條件從未成立變成成立時才移動停損。
          if (!armedBefore && breakEvenArmed(a.position)) syncBreakEvenStops(a.position);
          notice(`已平掉 ${filled} ${unit}，其餘繼續持倉。` + warning);
          showOrderFeedback(`已平掉 ${filled} ${unit}，其餘繼續持倉。` + warning);
        } else if (a.position.flattenStatus === 'locked') {
          notice('單向觸及日限，平倉委託等待解鎖。' + warning);
          showOrderFeedback('平倉單已掛出，等待日限解鎖。' + warning);
        } else notice('平倉單未成交。' + warning, true);
      } else {
        const before = a.position.legs.filter(leg => !leg.exit).length;
        const armedBefore = breakEvenArmed(a.position);
        E.flatten(a.position, row, 'manual', flattenQty);
        const filled = before - a.position.legs.filter(leg => !leg.exit).length;
        if (filled && !armedBefore && breakEvenArmed(a.position)) syncBreakEvenStops(a.position);
        if (a.position.legs.every(leg => leg.exit)) {
          commitTrade(true);
          showOrderFeedback(`已平掉 ${filled || before} ${unit}。`);
        } else if (filled) {
          notice(`已平掉 ${filled} ${unit}，其餘繼續持倉。`);
          showOrderFeedback(`已平掉 ${filled} ${unit}，其餘繼續持倉。`);
        }
      }
    }
    if (order.end) {
      for (const position of a.shadows) {
        if (auction) position.record.closeData = 'auction';
        Execution.flatten(position, row, 'manual', limits, auction, ticks?.[0]?.[0]);
      }
    }
  }

  function encodeExecution(value) {
    if (Array.isArray(value)) return value.map(encodeExecution);
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (['at', 'moneyAt', 'entryAt', 'exitAt'].includes(key) && Number.isFinite(item)) {
        result[key] = new Date(item).toISOString();
        if (key === 'at' && value.reason) result.time = E.clock(item / 60000);
      } else if (key === 'minute' && Number.isFinite(item)) {
        result.at ??= new Date(item * 60000).toISOString();
      } else result[key] = encodeExecution(item);
    }
    return result;
  }

  function writeTrade(position) {
    const previous = state.records.find(record => record.id === position.record.id);
    const details = isNew(position) ? {
      ...encodeExecution(Execution.snapshot(position)),
      time: E.clock(position.entryAt / 60000),
    } : {
      legacy: true, direction: position.direction, entry: position.entry,
      complete: position.legs.every(leg => leg.exit),
      legs: position.legs.map(({ exit, ...leg }) => {
        if (!exit) return { ...leg, exit: null };
        const { minute, ...fill } = exit;
        return { ...leg, exit: { ...fill, time: E.clock((minute ?? 0) + 1) } };
      }),
    };
    const source = session();
    const limitsEstimated = position.record?.limitsEstimated ?? previous?.limitsEstimated ??
      (E.isStock(position.symbol) ? estimatedLimits(source) : false);
    const record = { ...position.record, ...details, day: previous?.day ?? null,
      limitsEstimated: Boolean(limitsEstimated),
      legacy: !E.isFormal(position.record) || !isNew(position),
      bookedAt: previous?.bookedAt ?? new Date().toISOString(),
      revision: (previous?.revision || 0) + 1 };
    // 寫入前檢查，避免帶 mark 的海外期貨等紀錄之後整份讀取失敗。
    E.checkedRecord(E.isFormal(record) && record?.entryPrecision !== 'close'
      ? record : { ...record, legacy: true });
    state.records = E.mergeLedger(state.records, [record]);
    if (active()?.lastTrade?.id === record.id || active()?.position?.record.id === record.id) active().lastTrade = record;
  }

  function commitTrade(force = false) {
    const a = active();
    const position = a.position;
    if (!position || (!force && position.legs.some(leg => !leg.exit))) return false;
    writeTrade(position);
    if (isNew(position) && Execution.done(position) && !Execution.alternativeDone(position)) a.shadows.push(position);
    a.position = null;
    showOrderFeedback('出場已記入練習紀錄。');
    return true;
  }

  function liquidateAtClose(atEnd) {
    const a = active();
    const limits = sessionTradeLimits();
    const reason = atEnd ? 'close' : 'manual';
    const title = atEnd ? '收盤平倉' : '手動平倉';
    const closeData = E.isStock(a.symbol) && atEnd ? (latest()[6] === 'auction' ? 'auction' : 'last-bar') : null;
    cancelPendingEntry();
    a.pending = null;
    if (a.position) {
      if (isNew(a.position)) {
        if (closeData) a.position.record.closeData = closeData;
        const before = a.position.legs.filter(leg => !leg.exit).length;
        Execution.flatten(a.position, latest(), reason, limits, true);
        Execution.markLocked(a.position, latest(), limits);
        liquidity(a.position, latest(), before - a.position.legs.filter(leg => !leg.exit).length,
          title);
      } else E.flatten(a.position, latest(), reason);
      commitTrade(true);
    }
    for (const position of a.shadows) {
      if (closeData) position.record.closeData = closeData;
      Execution.flatten(position, latest(), reason, limits, true);
      Execution.markLocked(position, latest(), limits);
      writeTrade(position);
    }
    a.shadows = [];
  }

  function conclude(atEnd) {
    if (!running()) return;
    const a = active();
    const s = session();
    liquidateAtClose(atEnd);
    a.ended = true;
    const current = round();
    if (current) { current.ended = true; current.early = !atEnd; current.revision++; }
    for (const record of state.records) {
      if (record.run === a.id) {
        record.day = s.day;
        record.drawNumber = current?.drawNumber;
        record.crossRevealed = current?.crossRevealed;
        record.warmupRevealed = current?.warmupRevealed;
        record.revision = (record.revision || 0) + 1;
      }
    }
    clearPracticeSession(a.symbol);
    stop();
    save();
    syncToolbar();
    notice((atEnd ? '已播到時段最後一根 K 棒。' : '已結束本回合。') +
      (current?.cancelledEntries?.some(order => !order.outcome || order.outcome === '取消委託') ?
        ' 尚未成交的進場委託已取消並留在回合紀錄。' : '') +
      (a.lastTrade?.mark ? ' 鎖死未平倉已按最後價估值。' :
        a.lastTrade?.complete === false ? ' 未平倉部位沒有可用的結束估值。' : ''));
    renderPractice();
  }

  function reconcileActiveSession() {
    const a = active();
    if (!a) return { ok: false, reason: 'none' };
    // 已正常結束的回合跳過對位檢查，避免重整後誤報警告。
    if (a.ended) return { ok: true, reason: 'ended' };
    const current = Object.hasOwn(E.products, a.symbol) ? session() : null;
    if (!current || !latest()) return { ok: false, reason: 'missing' };
    if (a.contract != null && a.contract !== current.contract) return { ok: false, reason: 'contract' };
    if (a.cursor != null) {
      const index = current.rows.findIndex(row => row[0] === a.cursor);
      if (index < 0) return { ok: false, reason: 'cursor' };
      a.index = index;
    }
    if (a.lastBar?.[0] !== latest()[0]) {
      a.lastBar = latest().slice();
      a.lastDay = current.day;
      a.lastLimits = sessionTradeLimits(current);
    }
    if (persistenceIssue && /沒有可用行情|讀不到|重新抓取|暫時抓不到/.test(persistenceIssue)) {
      persistenceIssue = '';
    }
    return { ok: true, reason: 'ok' };
  }

  async function retryQuote() {
    const a = active();
    if (readOnly || !a || a.ended) return;
    const loaded = listedStock(a.symbol) || manifest[a.symbol]
      ? await ensureLoaded(a.symbol)
      : await loadLive(a.symbol);
    if (loaded.status === 'ok' && loaded.sessions.length) {
      const rebound = reconcileActiveSession();
      if (rebound.ok) {
        persistPracticeSession();
        notice('行情已恢復，可繼續練習。');
      } else {
        notice('已抓到行情，但找不到原本的時段，請結束本回合後重抽。', true);
      }
    } else {
      notice(listedStock(a.symbol) || manifest[a.symbol]
        ? '行情讀取失敗，可再按「重新抓取行情」，或結束本回合（會先保存已有交易）。'
        : '暫時抓不到，可再按「重新抓取行情」，或結束本回合（會先保存已有交易）。', true);
    }
    syncToolbar();
    renderPractice();
  }

  function recordUnfilled(queued, outcome, timestamp) {
    const current = round();
    if (current) {
      (current.cancelledEntries ||= []).push({
        direction: queued.side, method: queued.record.method, reason: queued.record.reason,
        decisionAt: queued.record.decisionAt, at: new Date(timestamp).toISOString(), outcome,
      });
      current.revision++;
    }
  }

  function cancelPendingEntry() {
    const queued = active().pending;
    if (!queued?.side) return;
    recordUnfilled(queued, '取消委託', barTime(latest()) * 60000);
    active().pending = null;
  }

  function valuationRow(a = active()) {
    return a?.lastBar || latest() || null;
  }

  function abandonActive() {
    const a = active();
    if (!a || a.ended) return { valued: false };
    let valued = false;
    // 行情抓不到而結束前，先把持倉／對照情境寫入帳本，避免交易消失。
    if (a.position) {
      if (isNew(a.position)) {
        const row = valuationRow(a);
        if (row) {
          for (const leg of a.position.legs) {
            if (!leg.exit) leg.pendingExit ??= 'manual';
          }
          for (const leg of a.position.alternate?.legs || []) {
            if (!leg.exit) leg.pendingExit ??= 'manual';
          }
          // 放棄回合強制估值，不要求剛好鎖死在日限。
          Execution.markLocked(a.position, row, sessionTradeLimits() || a.lastLimits || null, true);
        }
      }
      writeTrade(a.position);
      valued = Boolean(a.lastTrade?.mark);
      a.position = null;
    }
    for (const position of a.shadows || []) writeTrade(position);
    a.ended = true;
    a.pending = null;
    a.shadows = [];
    const current = round();
    if (current) {
      current.ended = true;
      current.early = true;
      current.revision = (current.revision || 0) + 1;
      if (!current.day && a.lastDay) current.day = a.lastDay;
    }
    for (const record of state.records) {
      if (record.run === a.id) {
        if (!record.day && a.lastDay) record.day = a.lastDay;
        record.drawNumber = current?.drawNumber;
        record.crossRevealed = current?.crossRevealed;
        record.warmupRevealed = current?.warmupRevealed;
        record.revision = (record.revision || 0) + 1;
      }
    }
    clearPracticeSession(a.symbol);
    state.active = null;
    stop();
    save();
    syncToolbar();
    renderPractice();
    return { valued };
  }

  function finishRound() {
    if (readOnly) return;
    if (active() && !active().ended && !session()) {
      const result = abandonActive();
      persistenceIssue = '';
      notice('已結束本回合。這檔目前沒有可用行情。' +
        (result?.valued ? ' 未平倉已按最後可得價估值並記入績效。' : ''));
      return;
    }
    if (!running()) return;
    cancelPendingEntry();
    if ((active().position || active().shadows.length) && active().index + 1 < session().rows.length) {
      active().pending = { end: true };
      step();
      return;
    }
    conclude(atFinalBar());
  }

  function step() {
    if (readOnly || !running()) { stop(); return; }
    const a = active();
    const current = session();
    if (a.index + 1 >= current.rows.length) { conclude(true); return; }
    const lastMinute = latest()[0];
    a.index++;
    const row = latest();
    a.cursor = row[0];
    a.lastBar = row.slice();
    a.lastDay = current.day;
    a.lastLimits = sessionTradeLimits(current);
    const item = round();
    if (item) { item.played++; item.marketTo = row[0]; item.marketFrom ??= lastMinute; item.revision++; }
    const ticks = E.tickPath(current, a.index);
    const missing = row[0] - lastMinute - 1;
    if (missing) notice('本次跳過 ' + missing + ' 個沒有行情的分鐘，期間未模擬成交。');
    const stopAtOpen = a.pending?.end;
    const shadows = a.shadows.slice();
    executePending(row, ticks);
    if (row[6] === 'auction') {
      liquidateAtClose(true);
      stop();
      if (!item?.cancelledEntries?.some(order => order.outcome === '收盤集合競價未成交')) {
        notice('已播到 13:30 收盤集合競價。可以記錄觀望或完成回合。');
      }
      save();
      renderPractice();
      return;
    }
    for (const position of shadows) {
      Execution.advance(position, row, ticks, sessionTradeLimits(current));
      if (Execution.alternativeDone(position)) {
        writeTrade(position);
        a.shadows = a.shadows.filter(other => other !== position);
      }
    }
    if (a.position) {
      let warning = '';
      if (isNew(a.position)) {
        const count = a.position.legs.filter(leg => !leg.exit).length;
        Execution.advance(a.position, row, ticks, sessionTradeLimits(current));
        warning = liquidity(a.position, row, count - a.position.legs.filter(leg => !leg.exit).length, '盤中出場');
      } else E.settle(a.position, row);
      if (commitTrade()) notice('保護線已全數出場，練習紀錄已保存。' + warning);
      else if (warning) notice(warning.trim());
    }
    if (stopAtOpen) { conclude(false); return; }
    if (a.index + 1 === current.rows.length) {
      liquidateAtClose(true);
      stop();
      notice('已播到最後一根。可以記錄觀望或完成回合。');
    }
    save();
    renderPractice();
  }

  async function changeToolbar(event) {
    if (readOnly) return;
    const { id, value } = event.target;
    const s = settings();
    if (['periodA', 'periodB', 'speed'].includes(id)) {
      s[id] = Number(value);
      if (id === 'periodA') chartOffsets.A = 0;
      if (id === 'periodB') chartOffsets.B = 0;
    } else if (id === 'symbol' || id === 'market') {
      if (hasUnfinishedActive()) {
        notice('請先結束目前回合，再改選商品。', true);
        syncToolbar();
        return;
      }
      const pool = value === 'stock' ? Object.keys(stockCatalog)
        : Object.keys(E.products).filter(code => E.marketOf(code) === value);
      const symbol = id === 'symbol' ? value :
        (value === 'stock' && stockCatalog['2330'] ? '2330' : null) ??
        pool.find(code => available(code).length) ?? pool[0];
      if (!symbol) { syncToolbar(); return; }
      const loaded = await ensureLoaded(symbol);
      if (loaded.status === 'error') {
        notice('行情暫時讀不到，請稍後再試。', true);
        syncToolbar();
        return;
      }
      s.atmBook = { ...s.atmBook, [s.symbol]: s.atm };
      s.symbol = symbol;
      s.atm = s.atmBook[symbol] || E.defaultATM(symbol);
      s.start = E.isStock(symbol) ? 'stock' : symbol === 'TX' ? 'day' : 'us';
      state.active = null;
    } else if (id === 'fixed' && !value) {
      syncToolbar();
      notice('請輸入有效的台北時間。', true);
      return;
    } else {
      s[id] = value;
    }
    if (id === 'speed' && timer) {
      stop();
      startPlayback();
    }
    save();
    syncToolbar();
    renderPractice();
  }

  function labeled(label, input) {
    const el = node('label', label);
    el.append(input);
    return el;
  }

  function numberInput(id, value, min, max, stepValue) {
    const input = node('input');
    input.id = id;
    input.type = 'number';
    input.required = true;
    input.value = value;
    input.min = min;
    input.step = stepValue;
    if (max !== undefined) input.max = max;
    return input;
  }

  function readLegs() {
    return [...$('legFields').querySelectorAll('.leg-row')].map(row => ({
      stop: row.querySelector('[data-stop]').value,
      target: row.querySelector('[data-target]').value,
    }));
  }

  function legForm(legs) {
    const unit = E.unitOf(settings().symbol);
    $('legFields').replaceChildren(...legs.map((leg, i) => {
      const row = node('div', undefined, 'leg-row');
      const stop = numberInput('stop' + i, leg.stop, 0, undefined, 'any');
      const target = numberInput('target' + i, leg.target, 0, undefined, 'any');
      stop.dataset.stop = '';
      target.dataset.target = '';
      const remove = node('button', '移除');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除第 ${i + 1} ${unit}`);
      remove.disabled = legs.length <= 1;
      remove.addEventListener('click', () => legForm(readLegs().filter((_, index) => index !== i)));
      row.append(node('strong', `第 ${i + 1} ${unit}`), labeled('停損', stop), labeled('停利', target), remove);
      return row;
    }));
    $('addLeg').disabled = legs.length >= 12;
  }

  function syncForms() {
    const s = settings();
    const product = E.products[s.symbol];
    const stock = E.isStock(s.symbol);
    $('csvSymbol').value = s.symbol;
    $('colors').value = s.redUp ? 'red' : 'green';
    $('exchangeClock').checked = s.exchangeClock;
    $('methods').value = s.methods.join('\n');
    $('indicatorFields').replaceChildren(...Object.entries(E.indicators).map(([key, spec]) => {
      const row = node('div', undefined, 'indicator-row');
      const check = node('input');
      check.id = 'on-' + key;
      check.type = 'checkbox';
      check.checked = s.overlays[key].on;
      const label = node('label', undefined, 'check');
      label.append(check, spec.label);
      row.append(label);
      if (spec.period) row.append(labeled('週期', numberInput('n-' + key, s.overlays[key].period, 1, 200, 1)));
      if (key === 'bb') row.append(labeled('標準差倍數', numberInput('bbSigma', s.overlays.bb.sigma, .1, 10, .1)));
      if (key === 'vwap') {
        const source = node('select');
        source.id = 'vwapSource';
        source.append(new Option('分 K 典型價 HLC3', 'typical'), new Option('分 K 收盤價', 'close'));
        source.value = s.overlays.vwap.source || 'typical';
        row.append(labeled('計價基礎', source));
        const start = node('select');
        start.id = 'vwapStart';
        start.append(new Option('各盤開盤', 'session'), new Option('主要開盤（美股 09:30／台指 08:45／台股 09:00）', 'main'));
        start.value = s.overlays.vwap.start || 'session';
        row.append(labeled('起算時間', start));
      }
      return row;
    }));
    $('atmUnit').value = s.atm.unit;
    $('atmUnit').querySelector('[value="points"]').textContent = stock ? '每股價差（元）' : '點數';
    $('atmUnitLabel').textContent = stock ? '每張計算單位' : '每口計算單位';
    $('autoBELabel').textContent = `第 1 ${E.unitOf(s.symbol)}停利後，其餘移到保本`;
    $('addLeg').textContent = `新增一${E.unitOf(s.symbol)}`;
    $('autoBE').checked = s.atm.be;
    $('atmAuto').checked = Boolean(s.atm.auto);
    $('costFloor').value = s.atm.costFloor ?? 0;
    $('winRateWarning').value = s.winRateWarning;
    $('capitalTWD').value = s.capital.TWD;
    $('capitalUSD').value = s.capital.USD;
    $('capitalSTOCK').value = s.capital.STOCK;
    const rules = E.executionRules(s, s.symbol);
    $('slippage').value = rules.slippage;
    $('fee').value = rules.fee;
    $('feeFutures').hidden = $('fee').disabled = stock;
    $('feeStock').hidden = $('feeDiscount').disabled = !stock;
    $('minimumFeeStock').hidden = $('minimumFee').disabled = !stock;
    $('minimumFee').value = rules.minimumFee ?? 0;
    $('feeDiscount').value = (rules.feeDiscount ?? 1) * 10;
    $('marginFutures').hidden = $('marginPerContract').disabled = stock;
    $('marginPerContract').value = s.marginBook[s.symbol] || '';
    $('profitTouch').checked = rules.touch;
    $('atmProduct').textContent = stock ? `${s.symbol} · ${product.label} · 每張 1,000 股` :
      `${s.symbol} · 每點 ${shortMoney(product.point)} ${product.currency} · 最小跳動 ${product.tick}`;
    legForm(s.atm.legs);
    $('backupImport').disabled = readOnly || running();
    $('marketImport').disabled = readOnly || running();
    if (readOnly) {
      for (const input of document.querySelectorAll('#preferences :is(input,select,textarea,button), #atmForm :is(input,select,button), #capitalForm :is(input,button)')) {
        input.disabled = true;
      }
    }
  }

  function savePreferences(event) {
    event.preventDefault();
    const next = { ...settings(), redUp: $('colors').value === 'red', exchangeClock: $('exchangeClock').checked,
      winRateWarning: Number($('winRateWarning').value),
      methods: [...new Set($('methods').value.split(/\r?\n/).map(item => item.trim()).filter(Boolean))],
      overlays: Object.fromEntries(Object.keys(E.indicators).map(key => [key, {
        on: $('on-' + key).checked, ...($('n-' + key) ? { period: Number($('n-' + key).value) } : {}),
        ...(key === 'bb' ? { sigma: Number($('bbSigma').value) } : {}),
        ...(key === 'vwap' ? { source: $('vwapSource').value, start: $('vwapStart').value } : {}),
      }])) };
    updateSettings(next, '已儲存顯示、指標、進場方式與警告門檻。');
  }

  function saveATM(event) {
    event.preventDefault();
    const atm = { unit: $('atmUnit').value, be: $('autoBE').checked, auto: $('atmAuto').checked,
      costFloor: Number($('costFloor').value),
      legs: readLegs().map(leg => ({ stop: Number(leg.stop), target: Number(leg.target) })) };
    const symbol = settings().symbol;
    const rules = { slippage: Number($('slippage').value), fee: Number($('fee').value), touch: $('profitTouch').checked };
    if (E.isStock(symbol)) {
      rules.feeDiscount = Number($('feeDiscount').value) / 10;
      rules.minimumFee = Number($('minimumFee').value);
    }
    updateSettings({ ...settings(), atm, atmBook: { ...settings().atmBook, [symbol]: atm },
      marginBook: { ...settings().marginBook, [symbol]: Number($('marginPerContract').value) },
      executionBook: { ...settings().executionBook, [symbol]: rules } }, '已儲存 ATM 保護線與成交成本。');
  }

  function saveCapital(event) {
    event.preventDefault();
    const capital = {
      TWD: Number($('capitalTWD').value),
      USD: Number($('capitalUSD').value),
      STOCK: Number($('capitalSTOCK').value),
    };
    updateSettings({ ...settings(), capital }, '台股及期貨的期初本金已儲存。');
  }

  function updateSettings(next, message) {
    if (readOnly) return;
    try {
      E.checkedSettings(next);
      state.settings = next;
      save();
      methods();
      notice(message);
    } catch (error) {
      notice(error.message, true);
    }
  }

  function distributions(pairs) {
    const counts = new Map();
    for (const key of pairs) counts.set(key, 1 + (counts.get(key) || 0));
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-TW'));
  }

  function card(title, pairs, empty = '尚無可分析資料') {
    const article = node('article', undefined, 'review-card panel');
    article.append(node('h3', title));
    if (!pairs.length) {
      article.append(node('p', empty, 'muted'));
      return article;
    }
    const max = Math.max(1, ...pairs.map(row => row[1]));
    const list = node('ul');
    for (const [label, amount] of pairs) {
      const item = node('li');
      const bar = node('i');
      bar.setAttribute('aria-hidden', 'true');
      bar.style.width = `${amount / max * 100}%`;
      item.append(node('span', label), node('strong', num(amount)), bar);
      list.append(item);
    }
    article.append(list);
    return article;
  }

  function renderReview() {
    const symbol = $('reviewSymbol').value;
    const records = state.records.filter(r => !symbol || r.symbol === symbol);
    const formal = records.filter(E.isFormal);
    const trades = formal.filter(r => r.type === 'trade');
    const manual = trades.filter(r => r.legs.some(l => l.exit?.reason === 'manual')).length;
    const planned = trades.filter(r => r.legs.every(l => ['stop', 'target', 'breakeven'].includes(l.exit?.reason))).length;
    const targets = (symbol ? [symbol] : Object.keys(E.products)).map(item => {
      const n = trades.filter(r => r.symbol === item).length;
      const o = formal.filter(r => r.symbol === item && r.type === 'observe').length;
      return `${item} 出手 ${num(n)}／100 · 觀望 ${num(o)}${n < 100 ? ' · 樣本不足' : ''}`;
    });
    $('sample').textContent = targets.join(' ｜ ') + (records.length > formal.length ?
      ` ｜ 試用紀錄 ${num(records.length - formal.length)} 筆` : '');
    const stopWords = new Set(['這個', '因為', '所以', '看到', '沒有', '目前', '已經', '可以', '一個', '我的', '我們', '未填']);
    const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh-Hant-TW', { granularity: 'word' }) : null;
    const tokens = r => {
      if (blankLabel(r.reason) === BLANK_LABEL) return [BLANK_LABEL];
      return [...new Set((segmenter ?
        [...segmenter.segment(r.reason)].filter(word => word.isWordLike).map(word => word.segment.toLowerCase()) :
        (r.reason.toLowerCase().match(/[\p{L}]{2,}/gu) || []))
        .filter(word => word.length > 1 && /\p{L}/u.test(word) && !stopWords.has(word)))];
    };
    const pct = n => trades.length ? `${(100 * n / trades.length).toFixed(0)}%` : '—';
    const empty = '完成一筆交易後顯示。';
    const hours = distributions(trades.map(r => r.time.slice(0, 2) + ':00')).sort((a, b) => a[0].localeCompare(b[0]));
    const market = trades.flatMap(r => Object.entries(r.market).map(([key, value]) =>
      `${r.period}K ${key} ${value} · ${action(r)}`));
    $('reviewCards').replaceChildren(
      card('進場方式分布', distributions(trades.map(r => blankLabel(r.method))), empty),
      card('進場時段 · 台北', hours, empty),
      card('理由關鍵詞 · 出手與觀望', distributions(formal.flatMap(tokens)).slice(0, 12)),
      card('依保護線出場 · 逐筆', trades.length ? [
        [`全部依計畫 ${pct(planned)}`, planned],
        [`至少一${E.isStock(symbol) ? '張' : '口'}手動 ${pct(manual)}`, manual],
        [`其餘含收盤或未平 ${pct(trades.length - planned - manual)}`, trades.length - planned - manual],
      ] : [], empty),
      card('實際出場 · 按成交單位', distributions(trades.flatMap(r => r.legs.map(l => E.exitLabels[l.exit?.reason] || '未平'))), empty),
      card('進場時的主圖趨勢／指標', distributions(market), empty),
    );
    const pnl = [node('p', '僅有分 K 時，先停損與先停利是兩種同根順序假設。先停利路徑可能在背景繼續，收益高低依後續行情。提前結束時，兩種持倉都按下一筆可用行情處理。', 'muted')];
    for (const code of [...new Set(trades.map(r => r.symbol))]) {
      const subset = trades.filter(r => r.symbol === code);
      const gross = subset.reduce((sum, record) => sum + (record.gross ?? record.realizedGross ?? 0), 0);
      const net = subset.reduce((sum, record) => sum + (record.net ?? record.realizedNet ?? 0), 0);
      const costs = subset.reduce((sum, record) => sum + (record.cost || 0), 0);
      pnl.push(node('p', `${code} · 毛損益 ${shortMoney(gross)} · 已實現淨損益 ${shortMoney(net)} · 費稅 ${shortMoney(costs)} ${E.products[code].currency}`));
      for (const version of E.riskVersions) {
        const cohort = subset.filter(r => E.recordRiskVersion(r) === version);
        if (!cohort.length) continue;
        for (const name of [null, ...new Set(cohort.map(r => r.method))]) {
          const group = name ? cohort.filter(r => r.method === name) : cohort;
          const result = E.expectancy(group);
          const repeated = group.filter(r => r.drawNumber > 1 || r.crossRevealed || r.warmupRevealed).length;
          const ambiguous = group.filter(r => r.ambiguous).length;
          const closed = E.expectancy(group, false);
          const marked = result.n - closed.n;
          const label = `${version} · ${name || '全部方式'}` +
            (group.some(r => E.isStock(r.symbol) ? !(r.rules?.feeDiscount > 0 || r.fee > 0) : !(r.rules?.fee > 0 || r.fee > 0)) ? ' · 未含手續費' : '');
          pnl.push(node('p', result.n ? `${label} · ${result.n} 筆（含鎖死估值 ${marked} 筆） · 順序不明 ${ambiguous} · 重複抽樣 ${repeated} · ` +
            `先停損 ${shortMoney(result.conservative.mean)}R／勝率 ${Math.round(result.conservative.win * 100)}% · ` +
            `先停利 ${shortMoney(result.optimistic.mean)}R／勝率 ${Math.round(result.optimistic.win * 100)}%` :
            `${label} · 尚無可計算期望值的完整成交。`));
          if (marked) pnl.push(node('p', closed.n
            ? `僅已平倉 ${closed.n} 筆 · 先停損 ${shortMoney(closed.conservative.mean)}R · 先停利 ${shortMoney(closed.optimistic.mean)}R`
            : '僅已平倉樣本 0 筆。', 'muted'));
        }
      }
    }
    if (!trades.length) pnl.push(node('p', empty));
    $('pnl').replaceChildren(...pnl);
    const completedRounds = state.rounds.filter(r => r.ended && (!symbol || r.symbol === symbol)).reverse();
    $('roundRecords').replaceChildren(...(completedRounds.length ? completedRounds.map(r => tableRow([
      r.day, `${r.symbol} · ${r.section}`, (r.drawNumber > 1 ? `第 ${r.drawNumber} 次（重複）` : '商品首抽') +
        (r.crossRevealed ? ' · 其他商品已揭露' : '') + (r.warmupRevealed ? ' · 曾在暖機圖出現' : ''),
      num(r.played), num(r.trades), (r.interrupted ? '中斷' : r.early ? '提前結束' : '播放結束') +
        distributions((r.cancelledEntries || []).map(order => order.outcome || '取消委託'))
          .map(([outcome, orders]) => ` · ${outcome} ${num(orders)} 筆`).join(''),
    ])) : [tableRow(['—', '—', '—', '—', '—', '尚無結束回合'])]));
    $('records').replaceChildren(...(records.length ? records.slice().reverse().map(r => {
      const row = tableRow([r.day || '回合未揭露', `${r.symbol} · ${r.time}`, action(r),
        r.type === 'trade' ? `${blankLabel(r.method)} · ${blankLabel(r.reason)}` : blankLabel(r.reason),
        r.legs?.map(l => l.exit ? `${E.exitLabels[l.exit.reason]} ${l.exit.time}` : r.mark ? '鎖死未平倉' : '未平').join('／') || '—',
        [E.scenarioR(r), ...(r.ambiguous && r.alternate ? [E.scenarioR(r.alternate)] : [])]
          .map(value => Number.isFinite(value) ? shortMoney(value) : '—').join('／'),
      ]);
      if (r.ambiguous) row.children[4].append(' · 順序不明');
      if (r.mark || r.alternate?.mark) row.lastChild.append(' · 含鎖死估值');
      if (!E.isFormal(r)) row.children[2].append(' · 試用');
      if (r.drawNumber > 1 || r.crossRevealed) row.children[0].append(r.crossRevealed ? ' · 其他商品已揭露' : ' · 重複');
      if (r.warmupRevealed) row.children[0].append(' · 曾在暖機圖出現');
      if (!readOnly) row.children[3].append(reasonEditorBlock(r, true));
      return row;
    }) : [tableRow(['—', '—', '—', '尚無練習紀錄', '—', '—'])]));
  }

  const reportValue = value => Number.isFinite(value) ? shortMoney(value) : '—';
  const pointsFormat = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 6 });
  const reportPoints = value => Number.isFinite(value) ? pointsFormat.format(value) : '—';
  const percent = value => Number.isFinite(value) ? shortMoney(value * 100) + '%' : '—';
  const timePrecision = {
    tick: '（逐筆秒數）', open: '（分 K 開盤）', minute: '（分鐘估計）',
    close: '（分 K 收盤）', mark: '（收盤估值）', auction: '（收盤集合競價）',
  };
  const taipeiReportTime = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });

  function reportTime(value, reveal, fallback = '—') {
    const instant = Date.parse(value ?? '');
    if (!Number.isFinite(instant)) return fallback;
    const local = taipeiReportTime.format(instant);
    return reveal ? local : local.slice(-8);
  }

  function performanceReport() {
    return Performance.build(state.records, settings().capital, {
      symbol: $('performanceSymbol').value, method: $('performanceMethod').value,
      currency: $('performanceCurrency').value, market: $('performanceMarket').value,
      limitsEstimated: $('performanceLimits')?.value || '',
      version: performanceVersions,
    });
  }

  function paintEquity(canvas, account) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const balances = account.curve.map(point => point.balance);
    const low = balances.reduce((value, balance) => Math.min(value, balance), account.capital);
    const high = balances.reduce((value, balance) => Math.max(value, balance), account.capital);
    const padding = Math.max(1, (high - low) * 0.12);
    const y = balance => 8 + (high + padding - balance) / (high - low + 2 * padding) * (height - 16);
    const x = i => 6 + i * (width - 12) / (balances.length - 1 || 1);
    ctx.strokeStyle = '#465a4d';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(account.capital));
    ctx.lineTo(width, y(account.capital));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = account.total >= 0 ? '#aeda78' : '#ff9a91';
    ctx.beginPath();
    ctx.moveTo(x(0), y(balances[0]));
    for (let i = 1; i < balances.length; i++) ctx.lineTo(x(i), y(balances[i]));
    ctx.stroke();
    ctx.fillStyle = '#ffd178';
    account.curve.forEach((point, i) => {
      if (point.estimated) ctx.fillRect(x(i) - 3, y(point.balance) - 3, 6, 6);
    });
  }

  function accountCard(group, account) {
    const { accountKey, currency, capital, balance, total, returnRate, estimatedCount } = account;
    const card = node('article', undefined, 'panel performance-account');
    card.dataset.account = accountKey;
    const metrics = group.net.money;
    const gross = group.gross.money;
    const { dayCount, repeatedCount, crossRepeatedCount, unknownCrossCount, warmupCount, unknownWarmupCount,
      firstDraw, firstDrawDayCount } = group.sampling;
    const versions = node('select');
    const riskLabel = (version) => ({
      'stage2-2': '期貨預設保護',
      'stage2-1': '期貨舊版保護',
      'stage3-futures-cost': '期貨（含成本下限）',
      'stage3-2': '台股預設保護',
      'stage3-1': '台股舊版保護',
      'stage3-stock-cost': '台股（含成本下限）',
    }[version] || version);
    versions.append(new Option('自動選樣本最多的規則', ''), ...E.riskVersions
      .filter(version => E.stockRiskVersions.includes(version) === (accountKey === 'STOCK'))
      .map(version => new Option(riskLabel(version), version)));
    versions.value = performanceVersions[accountKey] ?? '';
    versions.addEventListener('change', () => {
      performanceVersions[accountKey] = versions.value;
      renderPerformance();
      $('performanceAccounts').querySelector(`[data-account="${accountKey}"] select`)?.focus();
    });
    const value = node('strong', Number.isFinite(metrics.expectancy) ?
      reportValue(metrics.expectancy) + ' ' + currency : '—', 'expectancy-number');
    value.dataset.expense = String(metrics.expectancy < 0);
    card.append(node('h3', E.accountLabels[accountKey]), labeled('統計用的保護規則', versions),
      node('p', (group.version ? `使用「${riskLabel(group.version)}」` : '尚無適用規則紀錄') +
        (group.otherRuleCount ? ` · 另有 ${group.otherRuleCount} 筆其他規則紀錄未計入` : ''), 'muted'),
      node('p', '每筆淨期望值（平均每做一筆，長期下來會賺或賠多少）' +
        (group.missingFeeCount ? ` · ${group.missingFeeCount} 筆未含手續費` : ''), 'muted'), value,
      node('p', '扣費稅前（已含滑價） ' + reportValue(gross.expectancy) + ' ' + currency +
        ' · 勝 ' + metrics.wins + '／敗 ' + metrics.losses + '／平 ' + metrics.flats),
      node('p', '樣本滑價成本 ' + reportValue(group.slippageCost) + ' ' + currency +
        (group.slippageKnownCount < metrics.n ? `（${group.slippageKnownCount} 筆有紀錄）` : ''), 'muted'),
      node('p', metrics.n ? percent(metrics.winRate) + ' × ' + reportValue(metrics.avgWin ?? 0) + ' − ' +
        percent(metrics.lossRate) + ' × ' + reportValue(metrics.avgLoss ?? 0) + ' ＝ ' +
        reportValue(metrics.expectancy) + ' ' + currency : '完成一筆正式練習後顯示。', 'muted'),
      node('p', metrics.n + ' 筆' + (metrics.n < 100 ? ' · 樣本不足' : '') +
        (group.estimatedCount ? ' · 含鎖死估值 ' + group.estimatedCount + ' 筆' : ''), 'muted'));
    if (metrics.n) {
      const outcome = metrics.expectancy > 0 ? '賺' : metrics.expectancy < 0 ? '賠' : '損益';
      const threshold = metrics.breakEvenIncludingFlats;
      const interpretation = `平均每做一筆${outcome} ${reportValue(Math.abs(metrics.expectancy))} ${currency}。`;
      card.append(node('p', interpretation + (threshold == null ? '' :
        ` 以目前的盈虧比與平手比例，勝率要超過 ${percent(threshold)} 才會有正期望值。`)));
      card.append(node('p', `已揭露 ${dayCount} 個交易日、重複抽樣 ${repeatedCount} 筆` +
        (crossRepeatedCount ? `（跨商品 ${crossRepeatedCount} 筆）` : '') +
        ` · 只算首次抽到 ${firstDraw.net.money.n} 筆（來自 ${firstDrawDayCount} 個交易日），淨期望值 ${reportValue(firstDraw.net.money.expectancy)} ${currency}`, 'muted'));
      if (unknownCrossCount) card.append(node('p', `另有 ${unknownCrossCount} 筆首抽缺跨商品揭露資料`, 'muted'));
      if (warmupCount) card.append(node('p', `其中 ${warmupCount} 筆曾在暖機圖出現`, 'muted'));
      if (unknownWarmupCount) card.append(node('p', `另有 ${unknownWarmupCount} 筆首抽的暖機曝光未知`, 'muted'));
    }
    if (accountKey === 'USD') card.append(node('p', '不同商品可能為同一天，合計樣本可能受同日走勢影響。', 'muted'));
    if (accountKey === 'STOCK' && group.net.returns?.n) {
      card.append(node('p', `每筆平均淨報酬率 ${percent(group.net.returns.expectancy)}`));
    }
    if (group.ambiguousCount && group.alternate.net.money.n) {
      card.append(node('p', '同 ' + group.alternate.net.money.n + ' 筆的順序對照 · 先停損 ' +
        reportValue(group.paired.net.money.expectancy) + '／先停利 ' + reportValue(group.alternate.net.money.expectancy) +
        ' ' + currency + ' 每筆', 'muted'));
    }
    const canvas = node('canvas', undefined, 'equity-curve');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', currency + ' 權益曲線，期初 ' + reportValue(capital) + '，期末 ' +
      reportValue(balance) + '，含鎖死估值 ' + estimatedCount + ' 筆');
    card.append(node('p', '整體帳戶 · 期初 ' + reportValue(capital) + ' · 期末 ' + reportValue(balance)),
      node('p', '淨損益 ' + reportValue(total) + ' ' + currency + ' · 報酬率 ' + percent(returnRate), 'muted'),
      canvas, node('p', '虛線為期初本金' + (estimatedCount ? '，黃色點為鎖死估值' : '') + '。', 'muted'));
    return { card, canvas, account };
  }

  function reportGroupName(group) {
    return group.symbol ? group.symbol + (group.method ? ' · ' + group.method : '') : E.accountLabels[group.accountKey] + ' 合計';
  }

  function renderPerformance() {
    const availableMethods = new Set(state.records.filter(r => r.type === 'trade').map(r => r.method));
    const select = $('performanceMethod');
    const selectedMethod = select.value;
    select.replaceChildren(new Option('全部方式', ''), ...[...availableMethods].sort()
      .map(name => new Option(name, name)));
    select.value = availableMethods.has(selectedMethod) ? selectedMethod : '';
    const currency = $('performanceCurrency').value;
    const market = $('performanceMarket').value;
    const product = $('performanceSymbol');
    for (const option of product.options) {
      option.disabled = Boolean(option.value && ((currency && E.products[option.value].currency !== currency) ||
        (market && E.marketOf(option.value) !== market)));
    }
    if (product.selectedOptions[0]?.disabled) product.value = '';

    const report = performanceReport();
    const estimatedTrades = report.rows.filter(row => row.record.limitsEstimated === true).length;
    const officialTrades = report.rows.filter(row => row.record.limitsEstimated === false).length;
    $('performanceVersionLabel').textContent =
      `各帳戶的期望值按所選規則版本計算，權益依該帳戶的正式入帳紀錄。目前篩選：漲跌停估算 ${estimatedTrades} 筆／非估算 ${officialTrades} 筆。`;
    const accounts = report.groups.filter(group => group.kind === 'currency')
      .map(group => accountCard(group, report.accounts[group.accountKey]));
    $('performanceAccounts').replaceChildren(...accounts.map(item => item.card));
    requestAnimationFrame(() => accounts.forEach(({ canvas, account }) => paintEquity(canvas, account)));

    const metrics = [];
    const extremes = [];
    for (const group of report.groups) {
      const label = reportGroupName(group);
      const stock = group.market === 'stock';
      const unitLabel = stock ? '張' : '口';
      for (const [basis, name] of [['gross', '毛'], ['net', '淨']]) {
        for (const [unit, unitName] of [['money', group.currency], ['points', stock ? '元' : '點'], ['returns', '報酬率']]) {
          for (const [stats, perContract] of [[group[basis], false], [group.perContract[basis], true]]) {
            const stat = stats[unit];
            if (!stat) continue;
            const format = unit === 'returns' ? percent : unit === 'points' ? reportPoints : reportValue;
            const trades = group.net.money.n;
            const sample = perContract ? `${stat.n} ${unitLabel}／${trades} 筆` : `${stat.n} 筆`;
            const feeNotice = basis === 'net' && group.missingFeeCount ? ' · 未含手續費' : '';
            metrics.push(tableRow([label, `每${perContract ? unitLabel : '筆'} · ${name} · ${unitName}${feeNotice}`,
              sample + (trades < 100 ? ' · 樣本不足' : ''),
              stat.wins + '／' + stat.losses + '／' + stat.flats, percent(stat.winRate),
              format(stat.avgWin), format(stat.avgLoss), reportValue(stat.payoff),
              percent(stat.breakEvenIncludingFlats), format(stat.expectancy), unit === 'returns' ? '—' : format(stat.total)]));
          }
        }
      }
      const r = group.rExpectancy;
      if (r.n) {
        const feeNotice = group.missingFeeCount ? ' · 未含手續費' : '';
        const line = tableRow([`${label} · 淨 R 期望值 · ${r.n} 筆 · 先停損 ${reportValue(r.conservative.mean)}R／先停利 ${reportValue(r.optimistic.mean)}R${feeNotice}`]);
        line.firstChild.colSpan = 11;
        metrics.push(line);
      }
      const { mae, mfe, giveback, winningGiveback, n } = group.excursions;
      extremes.push(tableRow([label, group.currency, n, reportValue(mae.averageMoney), reportValue(mae.maxMoney),
        reportValue(mfe.averageMoney), reportValue(mfe.maxMoney), reportValue(giveback.averageMoney),
        reportValue(winningGiveback.averageMoney)]));
      if (group.symbol) extremes.push(tableRow([label, stock ? '每張等效價差（元）' : '每口等效價格點', n, reportPoints(mae.averagePoints), reportPoints(mae.maxPoints),
        reportPoints(mfe.averagePoints), reportPoints(mfe.maxPoints), reportPoints(giveback.averagePoints),
        reportPoints(winningGiveback.averagePoints)]));
    }
    $('performanceGroups').replaceChildren(...metrics);
    $('performanceExcursions').replaceChildren(...extremes);

    const rows = report.rows.slice().reverse().map(row => {
      const r = row.record;
      const revealed = Boolean(r.day);
      const stock = row.market === 'stock';
      const unit = E.unitOf(r.symbol);
      const describe = (kind, value, unit) => {
        if (!value) return kind + ' —';
        return kind + ' ' + reportPoints(value.points) + ' ' + unit + ' @ ' + reportTime(value.at, revealed) + (timePrecision[value.precision] ?? '') + ' · ' +
          reportValue(value.money) + ' ' + row.currency + ' @ ' +
          reportTime(value.moneyAt, revealed) + (timePrecision[value.moneyPrecision] ?? '');
      };
      const fill = (price, at, precision, fallback = '—') =>
        reportValue(price) + ' @ ' + reportTime(at, revealed, fallback) + (timePrecision[precision] ?? '');
      const detail = node('details');
      detail.append(node('summary', '展開分' + unit));
      for (const [index, leg] of row.legs.entries()) {
        const block = node('div', undefined, 'report-leg');
        block.append(node('strong', '第 ' + (index + 1) + ' ' + unit + ' · ' + leg.reason),
          node('p', '進 ' + fill(leg.entry, leg.entryAt, leg.entryPrecision, r.time) +
            ' · 出 ' + fill(leg.exitPrice, leg.exitAt, leg.exitPrecision, leg.exitTime || '—')),
          node('p', (stock ? '毛／淨價差（元） ' : '毛／淨點數 ') + reportPoints(leg.grossPoints) + '／' + reportPoints(leg.netPoints) +
            ' · 毛／淨金額 ' + reportValue(leg.gross) + '／' + reportValue(leg.net) + ' ' + row.currency +
            ' · 滑價成本 ' + reportValue(leg.slippageCost)),
          node('p', describe('MAE', leg.excursions?.mae, stock ? '元' : '價格點')),
          node('p', describe('MFE', leg.excursions?.mfe, stock ? '元' : '價格點')));
        if (stock) block.append(node('p', `毛／淨報酬率 ${percent(leg.grossReturn)}／${percent(leg.netReturn)}`));
        detail.append(block);
      }
      const status = E.isFormal(r) ? (row.estimated ? ' · 含鎖死估值' : '') : ' · 試用';
      const limitsNote = r.limitsEstimated ? ' · 漲跌停為估算' : '';
      const line = tableRow([r.symbol + ' · ' + action(r) + status + limitsNote + (r.ambiguous ? ' · 順序不明' : ''),
        [blankLabel(r.method), blankLabel(r.reason), row.version].filter(Boolean).join(' · '),
        `${row.legs.length} ${unit}`, fill(r.entry, r.entryAt, row.entryPrecision, r.time),
        fill(row.exitPrice, row.exitAt, row.exitPrecision) + ' · ' +
          [...new Set(row.legs.map(leg => leg.reason))].join('／') +
          (r.closeData === 'last-bar' ? ' · 資料尾端，缺收盤撮合' : '') +
          (r.mark?.uncoveredShort || r.alternate?.mark?.uncoveredShort ? ' · 未含借券與強制回補費用' : ''),
        reportPoints(row.grossPoints) + '／' + reportPoints(row.netPoints) + (stock ? ' 元' : ' 點'),
        reportValue(row.gross) + '／' + reportValue(row.net) + ' ' + row.currency + ' · 滑價成本 ' + reportValue(row.slippageCost) +
          (stock ? ` · ${percent(row.grossReturn)}／${percent(row.netReturn)}` : ''),
        reportValue(row.balance), '']);
      const basis = stock ? '元' : row.excursionBasis === 'trade-gross' ? '每口等效價格點' : '價格點';
      line.lastChild.append(node('p', describe('MAE', row.excursions?.mae, basis)),
        node('p', describe('MFE', row.excursions?.mfe, basis)), detail);
      if (row.excursions && row.excursionBasis !== 'trade-gross') {
        line.lastChild.append(node('p', '舊版持有部位浮動極值', 'muted'));
      }
      if (r.ambiguous && row.alternate?.settled) {
        line.lastChild.append(node('p', `先停利對照 · 淨損益 ${reportValue(row.alternate.net)} ${row.currency}`, 'muted'));
      }
      if (!readOnly) line.children[1].append(reasonEditorBlock(r, true));
      return line;
    });
    $('performanceTrades').replaceChildren(...(rows.length ? rows :
      [tableRow(['尚無操作紀錄', '—', '—', '—', '—', '—', '—', '—', '—'])]));
  }

  function downloadFile(format) {
    const { settings } = state;
    // 未揭露回合的匯出隱去足以反推交易日的明細。
    const records = state.records.map(record => record.day ? record :
      JSON.parse(JSON.stringify(record, (key, value) => {
        if (key === 'bookedAt' && typeof value === 'string') return Date.parse(value);
        return ['entryAt', 'exitAt', 'decisionAt', 'at', 'moneyAt'].includes(key) ? null : value;
      })));
    const rounds = state.rounds.filter(round => round.ended);
    const content = format === 'csv' ? E.backupCSV(settings, records, rounds) :
      JSON.stringify({ version: E.backupVersion, settings, records, rounds }, null, 2);
    offerDownload(content, '手單練習室_備份', format);
  }

  function offerDownload(content, name, format) {
    const url = URL.createObjectURL(new Blob([content], {
      type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
    }));
    const link = node('a');
    link.download = `${name}.${format}`;
    link.href = url;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importFile(event, type) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || readOnly) return;
    if (hasUnfinishedActive()) {
      notice('請先結束目前回合再匯入。進行中的持倉不會無聲消失。', true);
      return;
    }
    const target = $('csvSymbol').value;
    document.body.dataset.busy = '1';
    try {
      if (file.size > 15 * 1024 * 1024) throw new Error('檔案超過 15 MB，請按日期分批匯入。');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (readOnly) return;
      if (hasUnfinishedActive()) throw new Error('請先結束目前回合再匯入。');
      if (type === 'market') {
        const sessions = E.candlesFromCSV(text, target);
        const merged = new Map((custom[target] || []).map(s => [s.id, s]));
        for (const s of sessions) {
          merged.set(s.id, E.mergeCSVSession(merged.get(s.id), s));
        }
        custom = { ...custom, [target]: [...merged.values()] };
        let stored = false;
        try {
          if (storage) {
            storage.setItem(csvKey, JSON.stringify(custom));
            stored = true;
          }
        } catch {
          // 行情留在本次開啟的頁面，儲存空間不足時仍可使用。
        }
        updateCoverage();
        renderCoverage();
        notice(`已匯入 ${target} 的 ${sessions.length} 個時段。${stored ? '' : ' 瀏覽器未能保存行情，關頁後需重新匯入。'}`, !stored);
      } else {
        const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
        if (format === 'json') {
          const found = collectBackupSymbols(JSON.parse(text));
          registerUnknownStocks(found.symbols, found.labels);
        } else {
          registerUnknownStocks([...text.matchAll(/"symbol"\s*:\s*"(\d{4,6}[A-Z]?)"/g)].map(match => match[1]));
        }
        const parsed = E.readBackup(text, format, settings());
        const before = state.records.length;
        parsed.settings.capital = withCapitalDefaults(parsed.settings.capital);
        state = { settings: parsed.settings, records: E.mergeLedger(state.records, parsed.records),
          rounds: E.mergeLedger(state.rounds, parsed.rounds), active: null };
        save();
        syncToolbar();
        syncForms();
        methods();
        progress();
        notice(`已還原設定並新增 ${state.records.length - before} 筆紀錄。`);
      }
    } catch (error) {
      notice(`匯入失敗 · ${error.message}`, true);
    } finally {
      delete document.body.dataset.busy;
    }
  }

  for (const [symbol, spec] of Object.entries(E.products)) {
    for (const id of ['csvSymbol', 'reviewSymbol', 'performanceSymbol']) {
      $(id).append(new Option(E.isStock(symbol) ? `${symbol} · ${spec.label}` : symbol, symbol));
    }
  }
  for (const period of E.periods) {
    for (const id of ['periodA', 'periodB']) $(id).append(new Option(period + 'K', period));
  }
  for (const id of ['market', 'symbol', 'start', 'fixed', 'layout', 'periodA', 'periodB', 'speed']) {
    $(id).addEventListener('change', async event => {
      document.body.dataset.busy = '1';
      try { await changeToolbar(event); }
      finally { delete document.body.dataset.busy; }
    });
  }
  document.querySelectorAll('[data-page]').forEach(button =>
    button.addEventListener('click', () => show(button.dataset.page)));
  $('draw').addEventListener('click', async () => {
    if (document.body.dataset.busy === '1') return;
    document.body.dataset.busy = '1';
    try { await draw(); }
    finally { delete document.body.dataset.busy; }
  });
  $('stockSearch').addEventListener('input', event => renderStockMatches(event.target.value));
  $('stockSearch').addEventListener('change', event => renderStockMatches(event.target.value));
  $('play').addEventListener('click', startPlayback);
  $('pause').addEventListener('click', stop);
  $('next').addEventListener('click', step);
  $('finish').addEventListener('click', finishRound);
  $('retryQuote').addEventListener('click', () => { retryQuote(); });
  $('long').addEventListener('click', () => decision(1));
  $('short').addEventListener('click', () => decision(-1));
  $('observe').addEventListener('click', () => decision(0));
  $('flatten').addEventListener('click', () => queueFlatten(false));
  $('flattenOne').addEventListener('click', () => queueFlatten(true));
  $('moveBreakeven').addEventListener('click', moveStopsToBreakeven);
  $('stopMinus').addEventListener('click', () => nudgeOpenLevel('stop', -1));
  $('stopPlus').addEventListener('click', () => nudgeOpenLevel('stop', 1));
  $('targetMinus').addEventListener('click', () => nudgeOpenLevel('target', -1));
  $('targetPlus').addEventListener('click', () => nudgeOpenLevel('target', 1));
  $('orderNext').addEventListener('click', () => step());
  $('saveReason').addEventListener('click', () => {
    const pressed = [...$('reasonChips').querySelectorAll('button[aria-pressed="true"]')]
      .map(button => button.textContent)[0] || method;
    applyReasonEdit(pressed, $('reasonEdit').value);
  });
  $('preferences').addEventListener('submit', savePreferences);
  $('atmForm').addEventListener('submit', saveATM);
  $('capitalForm').addEventListener('submit', saveCapital);
  $('addLeg').addEventListener('click', () => {
    const legs = readLegs();
    legForm([...legs, { ...legs.at(-1) }]);
  });
  $('reviewSymbol').addEventListener('change', renderReview);
  for (const id of ['performanceMarket', 'performanceCurrency', 'performanceSymbol', 'performanceMethod', 'performanceLimits']) {
    $(id).addEventListener('change', renderPerformance);
  }
  $('performanceExport').addEventListener('click', () =>
    offerDownload(Performance.reportCSV(performanceReport()), '手單練習室_績效', 'csv'));
  $('jsonExport').addEventListener('click', () => downloadFile('json'));
  $('csvExport').addEventListener('click', () => downloadFile('csv'));
  $('quickExport').addEventListener('click', () => downloadFile('csv'));
  $('backupImport').addEventListener('click', () => $('backupFile').click());
  $('marketImport').addEventListener('click', () => $('marketFile').click());
  $('backupFile').addEventListener('change', event => importFile(event, 'backup'));
  $('marketFile').addEventListener('change', event => importFile(event, 'market'));
  window.addEventListener('storage', event => {
    if (event.key !== E.storageKey || !storage || !event.newValue) return;
    peerWrote(E.loadState(storage));
  });
  const observer = new ResizeObserver(scheduleCharts);
  for (const slot of ['A', 'B']) {
    const canvas = $('chart' + slot);
    observer.observe(canvas);
    const scroll = amount => {
      const bars = chartData(slot === 'A' ? settings().periodA : settings().periodB)[0];
      if (!bars.length) return false;
      chartOffsets[slot] = Math.min(Math.max(0, bars.length - 12),
        Math.max(0, chartOffsets[slot] + amount));
      scheduleCharts();
      return true;
    };
    canvas.addEventListener('wheel', event => {
      const delta = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      if (delta && scroll(delta < 0 ? 12 : -12)) event.preventDefault();
    }, { passive: false });
    canvas.addEventListener('keydown', event => {
      const amount = { ArrowLeft: 12, ArrowRight: -12, End: -Infinity }[event.key];
      if (amount !== undefined && scroll(amount)) event.preventDefault();
    });
    canvas.addEventListener('pointerdown', event => {
      const metrics = chartMetrics[slot];
      const position = active()?.position;
      if (!metrics || !position || active()?.pending || readOnly || event.button) return;
      let nearest = null;
      let best = 14;
      for (const level of metrics.levels) {
        if (level === position.entry) continue;
        const distance = Math.abs(metrics.yAt(level) - event.offsetY);
        if (distance < best) {
          best = distance;
          nearest = level;
        }
      }
      if (nearest == null) return;
      const open = position.legs.filter(leg => !leg.exit);
      const kind = open.some(leg => leg.stop === nearest) ? 'stop'
        : open.some(leg => leg.target === nearest) ? 'target' : null;
      if (!kind) return;
      dragLevel = { slot, kind };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    canvas.addEventListener('pointermove', event => {
      hovered[slot] = { x: event.offsetX, y: event.offsetY };
      if (dragLevel?.slot === slot) {
        const metrics = chartMetrics[slot];
        const position = active()?.position;
        if (metrics && position) {
          const product = currentProduct();
          const raw = metrics.priceAt(event.offsetY);
          const snapped = product.kind === 'stock'
            ? E.snapPrice(raw, 0, product)
            : Number((Math.round(raw / product.tick) * product.tick).toFixed(product.decimals));
          syncOpenLevels(position, leg => {
            if (dragLevel.kind === 'stop') {
              if (position.direction > 0 && snapped >= leg.target) return;
              if (position.direction < 0 && snapped <= leg.target) return;
              leg.stop = snapped;
            } else {
              if (position.direction > 0 && snapped <= leg.stop) return;
              if (position.direction < 0 && snapped >= leg.stop) return;
              leg.target = snapped;
            }
          });
          renderPractice();
        }
      }
      scheduleCharts();
    });
    canvas.addEventListener('pointerup', event => {
      if (dragLevel?.slot === slot) {
        dragLevel = null;
        save();
        renderPractice();
        scheduleCharts();
      }
    });
    canvas.addEventListener('pointerleave', () => {
      delete hovered[slot];
      scheduleCharts();
    });
  }

  async function boot() {
    const settingLoad = await restoreMarket(settings().symbol);
    const activeLoad = active() ? await restoreMarket(active().symbol) : { status: 'ok', sessions: [] };
    if (settingLoad.status === 'error' || activeLoad.status === 'error') {
      persistenceIssue = '行情暫時讀不到。可按「重新抓取行情」，或結束本回合（會先保存已有交易）。';
      updateCoverage();
      syncToolbar();
      methods();
      renderPractice();
      notice();
      document.body.dataset.ready = '1';
      return;
    }
    let invalidActive = false;
    if (active()) {
      const a = active();
      a.shadows ||= [];
      const rebound = reconcileActiveSession();
      const current = Object.hasOwn(E.products, a.symbol) ? session() : null;
      const contractChanged = a.contract != null && a.contract !== current?.contract;
      if (retiredStock(a.symbol) && (!current || !latest() || a.symbol !== settings().symbol)) {
        persistenceIssue = `${a.symbol} 這檔已不在清單。請自行按「結束本回合」結束進行中的練習。`;
      } else if (E.isStock(a.symbol) && !listedStock(a.symbol) && (!rebound.ok || !latest())) {
        persistenceIssue = `${a.symbol} 目前沒有可用行情。可按「重新抓取行情」，或結束本回合（會先保存已有交易）。`;
      } else if (!rebound.ok || contractChanged || a.symbol !== settings().symbol) {
        if (a.position) {
          if (isNew(a.position)) {
            const row = valuationRow(a);
            if (row) {
              for (const leg of a.position.legs) {
                if (!leg.exit) leg.pendingExit ??= 'manual';
              }
              for (const leg of a.position.alternate?.legs || []) {
                if (!leg.exit) leg.pendingExit ??= 'manual';
              }
              Execution.markLocked(a.position, row, a.lastLimits || null, true);
            }
          }
          writeTrade(a.position);
        }
        for (const position of a.shadows) writeTrade(position);
        state.active = null;
        invalidActive = true;
        persistenceIssue = '原回合行情已更新，已保留回合與尚未成交的紀錄。';
      } else if (!a.ended && !round()) {
        state.rounds.push({ id: a.id, symbol: a.symbol, day: current.day, section: current.section,
          drawNumber: 1, played: 1, trades: Number(Boolean(a.position)), ended: false, revision: 1 });
      }
    }
    if (E.interruptOrphanedRounds(state) || invalidActive) save();
    updateCoverage();
    syncToolbar();
    methods();
    renderPractice();
    notice();
    document.body.dataset.ready = '1';
  }
  boot();

  const guideKey = 'manual-futures-practice.guide.v1';
  const guide = $('onboarding');
  function openGuide() {
    if (typeof guide.showModal === 'function') guide.showModal();
    else guide.setAttribute('open', '');
  }
  function closeGuide(remember) {
    if (remember && storage) {
      try { storage.setItem(guideKey, '1'); } catch { /* ignore quota */ }
    }
    if (typeof guide.close === 'function') guide.close();
    else guide.removeAttribute('open');
  }
  $('helpOpen').addEventListener('click', () => openGuide());
  $('guideStart').addEventListener('click', () => closeGuide(true));
  $('guideSkip').addEventListener('click', () => closeGuide(true));
  let seenGuide = false;
  try { seenGuide = Boolean(storage?.getItem(guideKey)); } catch { seenGuide = false; }
  const isJsdom = /jsdom/i.test(navigator.userAgent || '');
  if (!seenGuide && !readOnly && !isJsdom) openGuide();
})();
