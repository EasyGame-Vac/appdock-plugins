// AppDock 「加密行情」插件（只读、公共接口、无 API Key）
//
// 支持：
//   render  渲染自选行情列表或单币详情视图（优先读 45s 缓存，失败时保留缓存并显式标注）
//   action  refresh / add / remove / open-detail / close-detail
//   mcp     get_quotes(symbols, force?)
//
// 数据源优先级：
//   1. CoinGecko /coins/markets（含 7d sparkline、24h 涨跌/高低/成交额/市值）
//   2. Binance data-api.binance.vision /ticker/24hr（CoinGecko 失败或限流时的兜底）

import path from 'node:path';
import {
  PluginError,
  buildSparkline,
  changeTone,
  errorText,
  fail,
  formatCompactNumber,
  formatPercent,
  formatPrice,
  formatRelativeTime,
  httpJson,
  instanceDataDir,
  loadSettings,
  okResult,
  okUi,
  pluginDataDir,
  readCache,
  readJsonFile,
  runPlugin,
  writeCache,
  writeJsonAtomic,
} from './lib/kit.mjs';

const PLUGIN_ID = 'crypto.ticker';
const CACHE_TTL_MS = 45 * 1000;
const HTTP_TIMEOUT_MS = 6000;
const MAX_WATCHLIST = 12;
const MAX_SYMBOL_LEN = 24;

const DEFAULT_WATCHLIST = ['BTC', 'ETH', 'SOL'];

const COINGECKO_IDS = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  SOL: 'solana',
  BNB: 'binancecoin',
  XRP: 'ripple',
  ADA: 'cardano',
  DOGE: 'dogecoin',
  DOT: 'polkadot',
  AVAX: 'avalanche-2',
  TRX: 'tron',
  LINK: 'chainlink',
  LTC: 'litecoin',
  BCH: 'bitcoin-cash',
  SHIB: 'shiba-inu',
  TON: 'the-open-network',
  SUI: 'sui',
  ARB: 'arbitrum',
  OP: 'optimism',
  ATOM: 'cosmos',
  UNI: 'uniswap',
  XLM: 'stellar',
  NEAR: 'near',
  APT: 'aptos',
  FIL: 'filecoin',
  ETC: 'ethereum-classic',
  MATIC: 'matic-network',
  POL: 'polygon-ecosystem-token',
  PEPE: 'pepe',
  WIF: 'dogwifcoin',
  PENDLE: 'pendle',
};

const QUOTE_CURRENCIES = ['USDT', 'USDC'];

function watchlistFile(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'watchlist.json');
}

function viewStateFile(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'view.json');
}

function cacheFile(instanceId) {
  return instanceId
    ? path.join(instanceDataDir(PLUGIN_ID, instanceId), 'cache.json')
    : path.join(pluginDataDir(PLUGIN_ID), 'mcp-cache.json');
}

function normalizeSymbol(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function loadWatchlist(instanceId) {
  const saved = readJsonFile(watchlistFile(instanceId), null);
  if (Array.isArray(saved) && saved.every((x) => typeof x === 'string')) {
    const cleaned = [];
    for (const item of saved) {
      const sym = normalizeSymbol(item);
      if (sym && !cleaned.includes(sym) && cleaned.length < MAX_WATCHLIST) cleaned.push(sym);
    }
    if (cleaned.length > 0) return cleaned;
  }
  return [...DEFAULT_WATCHLIST];
}

function saveWatchlist(instanceId, list) {
  writeJsonAtomic(watchlistFile(instanceId), list);
}

function loadView(instanceId) {
  const saved = readJsonFile(viewStateFile(instanceId), null);
  return saved && typeof saved === 'object' ? saved : { detailSymbol: null };
}

function saveView(instanceId, view) {
  writeJsonAtomic(viewStateFile(instanceId), view);
}

/** 兼容旧版 cache.json（{ fetchedAt, quotes }）与新版 kit 缓存（{ fetchedAt, data: { quotes } }）。 */
function loadQuotesCache(instanceId, ttlMs) {
  const file = cacheFile(instanceId);
  const raw = readJsonFile(file, null);
  if (!raw || typeof raw !== 'object') return null;
  if (raw.data && typeof raw.data === 'object' && raw.data.quotes) {
    const entry = readCache(file, ttlMs);
    return entry ? { quotes: entry.data.quotes || {}, fetchedAt: entry.fetchedAt, fresh: entry.fresh } : null;
  }
  if (raw.quotes && typeof raw.quotes === 'object') {
    const fetchedAt = Number(raw.fetchedAt) || 0;
    return {
      quotes: raw.quotes,
      fetchedAt,
      fresh: Date.now() - fetchedAt < ttlMs,
    };
  }
  return null;
}

function saveQuotesCache(instanceId, quotes, fetchedAt = Date.now()) {
  writeCache(cacheFile(instanceId), { quotes }, fetchedAt);
}

function getSettings() {
  return loadSettings(PLUGIN_ID, { cacheTtlSecs: 45, timeoutMs: HTTP_TIMEOUT_MS });
}

async function fetchCoinGecko(symbols, timeoutMs) {
  const idBySymbol = new Map();
  const ids = [];
  for (const sym of symbols) {
    const id = COINGECKO_IDS[sym] || sym.toLowerCase();
    idBySymbol.set(id, sym);
    ids.push(id);
  }
  const url = new URL('https://api.coingecko.com/api/v3/coins/markets');
  url.searchParams.set('vs_currency', 'usd');
  url.searchParams.set('ids', ids.join(','));
  url.searchParams.set('price_change_percentage', '24h');
  url.searchParams.set('per_page', String(ids.length));
  url.searchParams.set('page', '1');
  url.searchParams.set('sparkline', 'true');

  const body = await httpJson(url.toString(), { timeoutMs, retries: 1 });
  if (!Array.isArray(body)) {
    throw new PluginError('CoinGecko 返回格式异常', 'invalid_response', { retryable: false });
  }

  const quotes = {};
  for (const item of body) {
    if (!item || typeof item !== 'object') continue;
    const sym = String(item.symbol || '').toUpperCase();
    const target = symbols.includes(sym) ? sym : idBySymbol.get(item.id);
    if (!target || target in quotes) continue;
    const price = Number(item.current_price);
    if (!Number.isFinite(price)) continue;
    const spark = Array.isArray(item.sparkline_in_7d?.price)
      ? item.sparkline_in_7d.price.map(Number).filter(Number.isFinite).slice(-48)
      : [];
    quotes[target] = {
      symbol: target,
      name: typeof item.name === 'string' ? item.name : target,
      price,
      change24h: Number.isFinite(Number(item.price_change_percentage_24h)) ? Number(item.price_change_percentage_24h) : null,
      high24h: Number.isFinite(Number(item.high_24h)) ? Number(item.high_24h) : null,
      low24h: Number.isFinite(Number(item.low_24h)) ? Number(item.low_24h) : null,
      volume24h: Number.isFinite(Number(item.total_volume)) ? Number(item.total_volume) : null,
      marketCap: Number.isFinite(Number(item.market_cap)) ? Number(item.market_cap) : null,
      sparkline: spark,
      source: 'CoinGecko',
      updatedAt: item.last_updated ? Date.parse(item.last_updated) || Date.now() : Date.now(),
    };
  }
  return { quotes, missing: symbols.filter((s) => !(s in quotes)) };
}

async function fetchBinanceOne(pair, timeoutMs) {
  const url = `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(pair)}`;
  const body = await httpJson(url, { timeoutMs, retries: 0 });
  if (!body || typeof body !== 'object' || !body.symbol) return null;
  const price = Number(body.lastPrice);
  if (!Number.isFinite(price)) return null;
  return {
    price,
    change24h: Number.isFinite(Number(body.priceChangePercent)) ? Number(body.priceChangePercent) : null,
    high24h: Number.isFinite(Number(body.highPrice)) ? Number(body.highPrice) : null,
    low24h: Number.isFinite(Number(body.lowPrice)) ? Number(body.lowPrice) : null,
    volume24h: Number.isFinite(Number(body.quoteVolume)) ? Number(body.quoteVolume) : null,
    marketCap: null,
    sparkline: [],
    source: 'Binance',
    updatedAt: Number.isFinite(Number(body.closeTime)) ? Number(body.closeTime) : Date.now(),
  };
}

async function fetchBinance(symbols, timeoutMs) {
  const quotes = {};
  const missing = [];
  let lastError = null;
  for (const sym of symbols) {
    let found = null;
    for (const quote of QUOTE_CURRENCIES) {
      try {
        const quoteData = await fetchBinanceOne(`${sym}${quote}`, timeoutMs);
        if (quoteData) {
          found = quoteData;
          break;
        }
      } catch (err) {
        // 400 表示交易对不存在，继续尝试下一个计价币
        if (err instanceof PluginError && err.code === 'http_400') continue;
        lastError = err;
      }
    }
    if (found) {
      quotes[sym] = { symbol: sym, name: sym, ...found };
    } else {
      missing.push(sym);
    }
  }
  if (Object.keys(quotes).length === 0 && lastError) throw lastError;
  return { quotes, missing };
}

async function fetchQuotes(symbols, timeoutMs = HTTP_TIMEOUT_MS) {
  let primaryError = null;
  try {
    return await fetchCoinGecko(symbols, timeoutMs);
  } catch (err) {
    primaryError = err;
  }
  try {
    return await fetchBinance(symbols, timeoutMs);
  } catch (err) {
    throw new PluginError(
      `行情获取失败：${errorText(primaryError, 90)}；备用源 ${errorText(err, 90)}`,
      'upstream',
      { retryable: true, details: { primary: primaryError?.code, fallback: err?.code } }
    );
  }
}

function quoteRow(quote) {
  // 统一列表行：代码（row 按钮，grow）· 迷你趋势 · 现价（mono 右）· 涨跌（mono 右）· 移除
  const spark = Array.isArray(quote.sparkline) ? buildSparkline(quote.sparkline, 14) : '';
  const rowChildren = [
    {
      type: 'button',
      key: `detail-${quote.symbol}`,
      label: quote.symbol,
      variant: 'row',
      align: 'start',
      grow: true,
      action: 'open-detail',
      args: { symbol: quote.symbol },
    },
    ...(spark ? [{ type: 'text', text: spark, size: 'micro', tone: changeTone(quote.change24h), mono: true, maxLines: 1 }] : []),
    { type: 'text', text: formatPrice(quote.price), size: 'body', mono: true, maxLines: 1 },
    { type: 'text', text: formatPercent(quote.change24h), size: 'body', mono: true, tone: changeTone(quote.change24h), maxLines: 1 },
    { type: 'button', key: `remove-${quote.symbol}`, label: `移除 ${quote.symbol}`, icon: 'close', iconOnly: true, action: 'remove', args: { symbol: quote.symbol } },
  ];
  const children = [{ type: 'row', gap: 6, align: 'center', children: rowChildren }];
  // 次要信息：名称 + 24h 高/低 + 成交额（弱化，单行截断）
  const detail = [];
  if (quote.name && quote.name !== quote.symbol) detail.push(quote.name);
  if (Number.isFinite(quote.high24h) || Number.isFinite(quote.low24h)) {
    detail.push(`高 ${formatPrice(quote.high24h)} / 低 ${formatPrice(quote.low24h)}`);
  }
  if (Number.isFinite(quote.volume24h)) detail.push(`成交额 ${formatCompactNumber(quote.volume24h, '$')}`);
  if (detail.length > 0) {
    children.push({ type: 'text', text: detail.join(' · '), size: 'micro', tone: 'muted', maxLines: 1, truncate: true });
  }
  return { type: 'col', gap: 2, children };
}

function buildDetailUi(quote, meta) {

  const spark = Array.isArray(quote.sparkline) ? buildSparkline(quote.sparkline, 24) : '';
  const rows = [
    ['现价 (USD)', `$${formatPrice(quote.price)}`, 'default'],
    ['24h 涨跌', formatPercent(quote.change24h), changeTone(quote.change24h)],
    ['24h 最高', Number.isFinite(quote.high24h) ? `$${formatPrice(quote.high24h)}` : '—', 'default'],
    ['24h 最低', Number.isFinite(quote.low24h) ? `$${formatPrice(quote.low24h)}` : '—', 'default'],
    ['24h 成交额', formatCompactNumber(quote.volume24h, '$'), 'default'],
    ['流通市值', Number.isFinite(quote.marketCap) ? formatCompactNumber(quote.marketCap, '$') : '—', 'default'],
    ['数据源', quote.source || '公共接口', 'muted'],
    ['更新时间', formatRelativeTime(quote.updatedAt || meta.fetchedAt), meta.stale ? 'warn' : 'muted'],
  ];

  return {
    type: 'col',
    gap: 8,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'button', key: 'back', label: '返回', icon: 'arrow-left', action: 'close-detail' },
          { type: 'text', text: `${quote.name || quote.symbol} (${quote.symbol})`, size: 'small', grow: true, maxLines: 1, truncate: true },
          { type: 'badge', text: meta.stale ? '缓存' : '详情', tone: meta.stale ? 'warn' : 'accent' },
        ],
      },
      ...(spark
        ? [{
            type: 'col',
            gap: 2,
            padX: 10,
            padY: 8,
            radius: 8,
            surface: 'panel',
            children: [
              { type: 'text', text: '7日走势（等宽趋势条）', size: 'micro', tone: 'muted' },
              { type: 'text', text: spark, size: 'body', mono: true, tone: changeTone(quote.change24h) },
            ],
          }]
        : []),
      {
        type: 'col',
        gap: 4,
        padX: 10,
        padY: 8,
        radius: 8,
        surface: 'muted',
        children: rows.map(([k, v, tone]) => ({
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: k, size: 'small', tone: 'muted', grow: true },
            { type: 'text', text: v, size: 'small', mono: true, tone },
          ],
        })),
      },
      {
        type: 'row',
        gap: 8,
        children: [
          { type: 'button', key: 'refresh-detail', label: '刷新', icon: 'refresh', action: 'refresh', grow: true },
          { type: 'button', key: 'remove-detail', label: '移出自选', icon: 'trash', tone: 'danger', action: 'remove', args: { symbol: quote.symbol } },
        ],
      },
    ],
  };
}

function buildListUi(symbols, quotes, meta, notice = '', editing = false) {
  const now = Date.now();
  const children = [];
  const rows = [];
  const missing = [];

  // 顶部：自选（muted）+ 更新时间 + 徽标 + 右上角刷新
  children.push({
    type: 'row',
    gap: 6,
    align: 'center',
    children: [
      { type: 'text', text: '自选', size: 'small', tone: 'muted', grow: true, maxLines: 1, truncate: true },
      ...(Number.isFinite(meta.fetchedAt) && meta.fetchedAt > 0
        ? [{ type: 'text', text: `更新于 ${formatRelativeTime(meta.fetchedAt, now)}`, size: 'micro', tone: meta.stale ? 'warn' : 'muted', maxLines: 1 }]
        : []),
      { type: 'badge', text: meta.stale ? '缓存' : 'USDT/USD', tone: meta.stale ? 'warn' : 'muted', dot: false },
      { type: 'button', key: 'refresh', label: '刷新', icon: 'refresh', iconOnly: true, action: 'refresh' },
    ],
  });

  if (notice) {
    children.push({ type: 'text', text: `刷新失败：${notice}`, size: 'micro', tone: 'warn', maxLines: 2 });
  }

  for (const sym of symbols) {
    const quote = quotes[sym];
    if (quote) rows.push(quoteRow(quote));
    else missing.push(sym);
  }

  if (rows.length > 0) children.push({ type: 'col', gap: 6, children: rows });
  else children.push({ type: 'text', text: '暂无自选币种，添加一个试试', size: 'small', tone: 'muted' });

  if (missing.length > 0 && missing.length < symbols.length) {
    children.push({ type: 'text', text: `未找到：${missing.join('、')}`, size: 'micro', tone: 'warn', maxLines: 2 });
  }

  // 添加币种：默认折叠为轻量入口，点击「添加币种」展开输入框
  if (editing) {
    children.push({
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'input', key: 'symbol', value: '', placeholder: '输入币种，如 BTC', grow: true, submitAction: 'add' },
        { type: 'button', key: 'add', label: '确认添加', icon: 'check', iconOnly: true, tone: 'accent', action: 'add' },
        { type: 'button', key: 'cancel-add', label: '取消', icon: 'close', iconOnly: true, action: 'cancel-add' },
      ],
    });
  } else {
    children.push({
      type: 'row',
      gap: 6,
      align: 'center',
      children: [
        { type: 'text', text: '添加币种', size: 'micro', tone: 'muted', grow: true, maxLines: 1, truncate: true },
        { type: 'button', key: 'open-add', label: '添加币种', icon: 'plus', iconOnly: true, action: 'open-add' },
      ],
    });
  }

  const footer = [];
  if (meta.stale) footer.push('数据源暂不可用，显示缓存');
  else footer.push('CoinGecko / Binance 公共行情');
  children.push({ type: 'text', text: footer.join(' · '), size: 'micro', tone: meta.stale ? 'warn' : 'muted', maxLines: 1, truncate: true });

  return { type: 'col', gap: 8, children };
}

function buildViewUi(instanceId, symbols, quotes, meta, notice = '') {
  const view = loadView(instanceId);
  if (view.detailSymbol && quotes[view.detailSymbol]) {
    return buildDetailUi(quotes[view.detailSymbol], meta);
  }
  return buildListUi(symbols, quotes, meta, notice, loadEditing(instanceId));
}

async function refreshCache(instanceId, symbols, force) {
  const settings = getSettings();
  const ttlMs = Math.max(10, Number(settings.cacheTtlSecs) || 45) * 1000;
  const cached = loadQuotesCache(instanceId, ttlMs);
  if (!force && cached && cached.fresh) {
    const allPresent = symbols.every((sym) => cached.quotes[sym]);
    if (allPresent) return { cache: cached, stale: false, error: null };
  }

  try {
    const result = await fetchQuotes(symbols, Number(settings.timeoutMs) || HTTP_TIMEOUT_MS);
    const merged = { ...(cached ? cached.quotes : {}) };
    for (const [sym, quote] of Object.entries(result.quotes)) merged[sym] = quote;
    const quotes = {};
    for (const sym of symbols) if (merged[sym]) quotes[sym] = merged[sym];
    const fetchedAt = Date.now();
    saveQuotesCache(instanceId, quotes, fetchedAt);
    return {
      cache: { quotes, fetchedAt, fresh: true },
      stale: false,
      error: result.missing.length > 0 && Object.keys(result.quotes).length === 0
        ? `未找到币种：${result.missing.join('、')}`
        : null,
      code: result.missing.length > 0 && Object.keys(result.quotes).length === 0 ? 'not_found' : null,
    };
  } catch (err) {
    const message = errorText(err, 120);
    if (cached && Object.keys(cached.quotes).length > 0) {
      return { cache: cached, stale: true, error: message, code: err instanceof PluginError ? err.code : 'upstream' };
    }
    return { cache: null, stale: false, error: message, code: err instanceof PluginError ? err.code : 'upstream' };
  }
}

function editingFile(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'editing.json');
}

function loadEditing(instanceId) {
  const saved = readJsonFile(editingFile(instanceId), null);
  return Boolean(saved && saved.editing === true);
}

function saveEditing(instanceId, editing) {
  writeJsonAtomic(editingFile(instanceId), { editing: Boolean(editing) });
}

runPlugin({
  pluginId: PLUGIN_ID,
  async render(req) {
    const instanceId = req.instanceId || 'default';
    const symbols = loadWatchlist(instanceId);
    const refreshed = await refreshCache(instanceId, symbols, false);
    if (!refreshed.cache) {
      return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
    }
    return okUi(buildViewUi(
      instanceId,
      symbols,
      refreshed.cache.quotes,
      { fetchedAt: refreshed.cache.fetchedAt, stale: refreshed.stale },
      refreshed.stale ? refreshed.error || '' : ''
    ));
  },
  async action(req) {
    const instanceId = req.instanceId || 'default';
    const args = req.args && typeof req.args === 'object' ? req.args : {};
    const state = req.state && typeof req.state === 'object' ? req.state : {};
    const symbols = loadWatchlist(instanceId);

    if (req.action === 'open-detail') {
      const symbol = normalizeSymbol(args.symbol);
      const cached = loadQuotesCache(instanceId, CACHE_TTL_MS);
      if (!symbol || !cached?.quotes?.[symbol]) {
        return fail(`暂无 ${symbol || '该币种'} 的行情数据`, 'not_found');
      }
      saveView(instanceId, { detailSymbol: symbol });
      return okUi(buildDetailUi(cached.quotes[symbol], { fetchedAt: cached.fetchedAt, stale: !cached.fresh }));
    }

    if (req.action === 'close-detail') {
      saveView(instanceId, { detailSymbol: null });
      const cached = loadQuotesCache(instanceId, CACHE_TTL_MS);
      if (!cached) {
        const refreshed = await refreshCache(instanceId, symbols, false);
        if (!refreshed.cache) return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
        return okUi(buildListUi(symbols, refreshed.cache.quotes, { fetchedAt: refreshed.cache.fetchedAt, stale: refreshed.stale }, '', loadEditing(instanceId)));
      }
      return okUi(buildListUi(symbols, cached.quotes, { fetchedAt: cached.fetchedAt, stale: !cached.fresh }, '', loadEditing(instanceId)));
    }

    if (req.action === 'open-add') {
      saveEditing(instanceId, true);
      const refreshed = await refreshCache(instanceId, symbols, false);
      const cached = refreshed.cache || loadQuotesCache(instanceId, CACHE_TTL_MS);
      if (!cached) return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
      return okUi(buildListUi(symbols, cached.quotes, { fetchedAt: cached.fetchedAt, stale: Boolean(refreshed.stale || cached.fresh === false) }, '', true));
    }

    if (req.action === 'cancel-add') {
      saveEditing(instanceId, false);
      const refreshed = await refreshCache(instanceId, symbols, false);
      const cached = refreshed.cache || loadQuotesCache(instanceId, CACHE_TTL_MS);
      if (!cached) return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
      return okUi(buildListUi(symbols, cached.quotes, { fetchedAt: cached.fetchedAt, stale: Boolean(refreshed.stale || cached.fresh === false) }, '', false));
    }

    if (req.action === 'add') {
      const raw = args.symbol !== undefined ? args.symbol : state.symbol;
      const symbol = normalizeSymbol(raw);
      if (!symbol) return fail('请输入币种代码，例如 BTC', 'invalid_symbol');
      if (symbol.length > MAX_SYMBOL_LEN) return fail(`币种代码过长（最多 ${MAX_SYMBOL_LEN} 个字符）`, 'invalid_symbol');
      if (symbols.includes(symbol)) return fail(`${symbol} 已在自选列表`, 'duplicate_symbol');
      if (symbols.length >= MAX_WATCHLIST) return fail(`自选列表最多 ${MAX_WATCHLIST} 个币种`, 'watchlist_full');

      const settings = getSettings();
      let quotesResult;
      try {
        quotesResult = await fetchQuotes([symbol], Number(settings.timeoutMs) || HTTP_TIMEOUT_MS);
      } catch (err) {
        return fail(`无法验证 ${symbol}：${errorText(err, 120)}`, 'add_failed', { retryable: true });
      }
      if (!quotesResult.quotes[symbol]) {
        return fail(`未找到币种 ${symbol}，请检查代码`, 'not_found');
      }
      const nextSymbols = [...symbols, symbol];
      saveWatchlist(instanceId, nextSymbols);
      const cached = loadQuotesCache(instanceId, CACHE_TTL_MS) || { quotes: {}, fetchedAt: Date.now() };
      const mergedQuotes = { ...cached.quotes, ...quotesResult.quotes };
      const fetchedAt = Date.now();
      saveQuotesCache(instanceId, mergedQuotes, fetchedAt);
      saveEditing(instanceId, false);
      return okUi(buildListUi(nextSymbols, mergedQuotes, { fetchedAt, stale: false }, '', false), {
        toast: `已添加 ${symbol}`,
        state: { symbol: '' },
      });
    }

    if (req.action === 'remove') {
      const symbol = normalizeSymbol(args.symbol);
      if (!symbol || !symbols.includes(symbol)) {
        return fail(`未在自选列表中找到 ${symbol || '该币种'}`, 'not_found');
      }
      const nextSymbols = symbols.filter((s) => s !== symbol);
      saveWatchlist(instanceId, nextSymbols);
      const cached = loadQuotesCache(instanceId, CACHE_TTL_MS) || { quotes: {}, fetchedAt: Date.now() };
      const mergedQuotes = { ...cached.quotes };
      delete mergedQuotes[symbol];
      saveQuotesCache(instanceId, mergedQuotes, cached.fetchedAt);
      saveView(instanceId, { detailSymbol: null });
      return okUi(buildListUi(nextSymbols, mergedQuotes, { fetchedAt: cached.fetchedAt, stale: false }, '', loadEditing(instanceId)), {
        toast: `已移除 ${symbol}`,
      });
    }

    if (req.action === 'refresh') {
      const refreshed = await refreshCache(instanceId, symbols, true);
      if (!refreshed.cache) {
        return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
      }
      return okUi(
        buildViewUi(
          instanceId,
          symbols,
          refreshed.cache.quotes,
          { fetchedAt: refreshed.cache.fetchedAt, stale: refreshed.stale },
          refreshed.stale ? refreshed.error || '' : ''
        ),
        { toast: refreshed.stale ? '刷新失败，显示缓存' : '已刷新' }
      );
    }

    return fail(`未知操作：${String(req.action)}`, 'unknown_action');
  },
  async mcp(req) {
    if (req.tool !== 'get_quotes') {
      return fail(`未知 MCP 工具：${String(req.tool)}`, 'unknown_tool');
    }
    const rawSymbols = Array.isArray(req.args?.symbols) && req.args.symbols.length > 0
      ? req.args.symbols
      : DEFAULT_WATCHLIST;
    const symbols = [...new Set(rawSymbols.map(normalizeSymbol).filter(Boolean))].slice(0, MAX_WATCHLIST);
    if (symbols.length === 0) {
      return fail('请提供至少一个有效币种代码', 'invalid_symbol');
    }
    const force = Boolean(req.args?.force);
    const refreshed = await refreshCache('', symbols, force);
    if (!refreshed.cache) {
      return fail(`行情获取失败：${refreshed.error}`, refreshed.code || 'upstream', { retryable: true });
    }
    return okResult({
      symbols,
      quotes: symbols.filter((s) => refreshed.cache.quotes[s]).map((s) => refreshed.cache.quotes[s]),
      missing: symbols.filter((s) => !refreshed.cache.quotes[s]),
      stale: refreshed.stale,
      error: refreshed.stale ? refreshed.error : null,
      fetchedAt: refreshed.cache.fetchedAt,
    });
  },
});
