// AppDock 「股票行情」插件（A 股 / 港股 / 美股自选只读行情）
// 说明：免费公开源普遍存在延迟、限流与接口变更风险，支持在 settings.json 配置自定义代理/apiBaseUrl。

import path from 'node:path';
import {
  PluginError,
  changeTone,
  errorText,
  fail,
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

const PLUGIN_ID = 'stock.ticker';
const DEFAULT_WATCHLIST = ['AAPL', '0700.HK', '600519.SH'];
const MAX_WATCHLIST = 12;

function getSettings() {
  return loadSettings(PLUGIN_ID, {
    cacheTtlSecs: 60,
    timeoutMs: 6000,
    apiBaseUrl: 'https://query1.finance.yahoo.com',
    delayMinutes: 15,
  });
}

function watchlistFile(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'watchlist.json');
}

function cacheFile(instanceId) {
  return instanceId
    ? path.join(instanceDataDir(PLUGIN_ID, instanceId), 'cache.json')
    : path.join(pluginDataDir(PLUGIN_ID), 'mcp-cache.json');
}

function normalizeSymbol(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '');
  if (!s) return '';
  if (/^\d{6}$/.test(s)) return s.startsWith('6') ? `${s}.SH` : `${s}.SZ`;
  return s;
}

function detectMarket(symbol) {
  if (symbol.endsWith('.SH') || symbol.endsWith('.SS') || symbol.endsWith('.SZ')) return 'CN';
  if (symbol.endsWith('.HK')) return 'HK';
  return 'US';
}

function toProviderSymbol(symbol) {
  if (symbol.endsWith('.SH')) return `${symbol.slice(0, -3)}.SS`;
  return symbol;
}

function marketLabel(market) {
  if (market === 'CN') return 'A股';
  if (market === 'HK') return '港股';
  return '美股';
}

/** 按 UTC 时间估算各市场交易时段（盘前/盘中/盘后/休市）。 */
function marketSession(market, now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return '休市';
  const utcMins = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (market === 'CN') {
    const cst = (utcMins + 8 * 60) % 1440;
    if ((cst >= 570 && cst <= 690) || (cst >= 780 && cst <= 900)) return '盘中';
    if (cst >= 555 && cst < 570) return '盘前';
    return '休市';
  }
  if (market === 'HK') {
    const hkt = (utcMins + 8 * 60) % 1440;
    if ((hkt >= 570 && hkt <= 720) || (hkt >= 780 && hkt <= 960)) return '盘中';
    if (hkt >= 540 && hkt < 570) return '盘前';
    return '休市';
  }
  // 美股按美东夏/冬令时近似（EDT -4: 3月-11月，EST -5）
  const month = now.getUTCMonth() + 1;
  const offset = month >= 3 && month <= 10 ? -4 : -5;
  const et = (utcMins + offset * 60 + 1440) % 1440;
  if (et >= 240 && et < 570) return '盘前';
  if (et >= 570 && et < 960) return '盘中';
  if (et >= 960 && et < 1200) return '盘后';
  return '休市';
}

function loadWatchlist(instanceId) {
  const saved = readJsonFile(watchlistFile(instanceId), null);
  if (Array.isArray(saved) && saved.every((x) => typeof x === 'string')) {
    const cleaned = [...new Set(saved.map(normalizeSymbol).filter(Boolean))].slice(0, MAX_WATCHLIST);
    if (cleaned.length > 0) return cleaned;
  }
  return [...DEFAULT_WATCHLIST];
}

function saveWatchlist(instanceId, list) {
  writeJsonAtomic(watchlistFile(instanceId), list);
}

async function fetchYahooOne(symbol, settings) {
  const base = String(settings.apiBaseUrl || 'https://query1.finance.yahoo.com').replace(/\/+$/, '');
  const providerSym = toProviderSymbol(symbol);
  const url = `${base}/v8/finance/chart/${encodeURIComponent(providerSym)}?interval=1d&range=5d`;
  const data = await httpJson(url, { timeoutMs: Number(settings.timeoutMs) || 6000, retries: 1 });
  const result = data?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta || !Number.isFinite(Number(meta.regularMarketPrice))) {
    throw new PluginError(`未找到 ${symbol} 的有效行情`, 'not_found', { retryable: false });
  }
  const price = Number(meta.regularMarketPrice);
  const prevClose = Number(meta.chartPreviousClose ?? meta.previousClose);
  const changePct = Number.isFinite(prevClose) && prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : null;
  const market = detectMarket(symbol);
  return {
    symbol,
    name: String(meta.shortName || meta.longName || symbol),
    market,
    currency: String(meta.currency || (market === 'CN' ? 'CNY' : market === 'HK' ? 'HKD' : 'USD')),
    price,
    changePct,
    session: marketSession(market),
    delayed: true,
    updatedAt: Number.isFinite(Number(meta.regularMarketTime)) ? Number(meta.regularMarketTime) * 1000 : Date.now(),
    source: 'Yahoo Finance',
  };
}

async function refreshQuotes(instanceId, symbols, force) {
  const settings = getSettings();
  const ttlMs = Math.max(15, Number(settings.cacheTtlSecs) || 60) * 1000;
  const file = cacheFile(instanceId);
  const cached = readCache(file, ttlMs);
  const cachedQuotes = cached?.data?.quotes && typeof cached.data.quotes === 'object' ? cached.data.quotes : null;
  if (!force && cached?.fresh && cachedQuotes && symbols.every((s) => cachedQuotes[s])) {
    return { quotes: cachedQuotes, fetchedAt: cached.fetchedAt, stale: false, error: null };
  }

  const next = {};
  const errors = [];
  for (const sym of symbols) {
    try {
      next[sym] = await fetchYahooOne(sym, settings);
    } catch (err) {
      errors.push(`${sym}: ${errorText(err, 60)}`);
      if (cachedQuotes?.[sym]) next[sym] = cachedQuotes[sym];
    }
  }
  if (Object.keys(next).length === 0) {
    return {
      quotes: null,
      fetchedAt: 0,
      stale: false,
      error: errors.join('；') || '行情源不可用',
      code: 'upstream',
    };
  }
  const stale = errors.length > 0;
  const fetchedAt = Date.now();
  if (errors.length < symbols.length) writeCache(file, { quotes: next }, fetchedAt);
  return {
    quotes: next,
    fetchedAt: stale && cached ? cached.fetchedAt : fetchedAt,
    stale,
    error: stale ? errors.join('；') : null,
  };
}

function currencySymbol(cur) {
  if (cur === 'CNY') return '¥';
  if (cur === 'HKD') return 'HK$';
  if (cur === 'USD') return '$';
  return `${cur} `;
}

function buildUi(symbols, quotes, meta, notice = '', editing = false) {
  // 顶部：自选（muted）+ 更新时间 + 延迟/缓存徽标 + 右上角刷新
  const children = [
    {
      type: 'row',
      gap: 6,
      align: 'center',
      children: [
        { type: 'text', text: '自选', size: 'small', tone: 'muted', grow: true, maxLines: 1, truncate: true },
        { type: 'text', text: `更新于 ${formatRelativeTime(meta.fetchedAt)}`, size: 'micro', tone: meta.stale ? 'warn' : 'muted', maxLines: 1 },
        { type: 'badge', text: '延迟', tone: 'warn' },
        { type: 'badge', text: meta.stale ? '缓存' : 'A/港/美', tone: meta.stale ? 'warn' : 'muted' },
        { type: 'button', key: 'refresh', label: '刷新', icon: 'refresh', iconOnly: true, action: 'refresh' },
      ],
    },
  ];
  if (notice) {
    children.push({ type: 'text', text: `部分失败：${notice}`, size: 'micro', tone: 'warn', maxLines: 2 });
  }

  const rows = [];
  for (const sym of symbols) {
    const q = quotes[sym];
    if (!q) continue;
    rows.push({
      type: 'col',
      gap: 2,
      children: [
        {
          type: 'row',
          gap: 6,
          align: 'center',
          children: [
            { type: 'text', text: sym, size: 'body', mono: true, maxLines: 1 },
            { type: 'badge', text: `${marketLabel(q.market)}·${q.session || marketSession(q.market)}`, tone: q.session === '盘中' ? 'ok' : 'muted' },
            { type: 'spacer' },
            { type: 'text', text: `${currencySymbol(q.currency)}${formatPrice(q.price)}`, size: 'body', mono: true },
            { type: 'text', text: formatPercent(q.changePct), size: 'body', mono: true, tone: changeTone(q.changePct) },
            { type: 'button', key: `rm-${sym}`, label: `移除 ${sym}`, icon: 'close', iconOnly: true, action: 'remove', args: { symbol: sym } },
          ],
        },
        { type: 'text', text: `${q.name} · 延迟行情 · ${q.source}`, size: 'micro', tone: 'muted', maxLines: 1, truncate: true },
      ],
    });
  }
  if (rows.length > 0) children.push({ type: 'col', gap: 6, children: rows });
  else children.push({ type: 'text', text: '暂无自选股票，请添加代码', size: 'small', tone: 'muted' });

  // 添加代码：默认折叠为轻量入口
  if (editing) {
    children.push({
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'input', key: 'symbol', value: '', placeholder: '输入代码，如 AAPL / 0700.HK', grow: true, submitAction: 'add' },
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
        { type: 'text', text: '添加代码', size: 'micro', tone: 'muted', grow: true, maxLines: 1, truncate: true },
        { type: 'button', key: 'open-add', label: '添加代码', icon: 'plus', iconOnly: true, action: 'open-add' },
      ],
    });
  }

  children.push({ type: 'text', text: '仅作展示，不构成投资建议', size: 'micro', tone: 'muted', maxLines: 1, truncate: true });

  return { type: 'col', gap: 8, children };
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
    const res = await refreshQuotes(instanceId, symbols, false);
    if (!res.quotes) return fail(`股票行情获取失败：${res.error}`, res.code || 'upstream', { retryable: true });
    return okUi(buildUi(symbols, res.quotes, { fetchedAt: res.fetchedAt, stale: res.stale }, res.error || '', loadEditing(instanceId)));
  },
  async action(req) {
    const instanceId = req.instanceId || 'default';
    const symbols = loadWatchlist(instanceId);
    const args = req.args || {};
    const state = req.state || {};

    if (req.action === 'open-add') {
      saveEditing(instanceId, true);
      const res = await refreshQuotes(instanceId, symbols, false);
      if (!res.quotes) return fail(`股票行情获取失败：${res.error}`, res.code || 'upstream', { retryable: true });
      return okUi(buildUi(symbols, res.quotes, { fetchedAt: res.fetchedAt, stale: res.stale }, res.error || '', true));
    }

    if (req.action === 'cancel-add') {
      saveEditing(instanceId, false);
      const res = await refreshQuotes(instanceId, symbols, false);
      if (!res.quotes) return fail(`股票行情获取失败：${res.error}`, res.code || 'upstream', { retryable: true });
      return okUi(buildUi(symbols, res.quotes, { fetchedAt: res.fetchedAt, stale: res.stale }, res.error || '', false));
    }

    if (req.action === 'add') {
      const sym = normalizeSymbol(args.symbol ?? state.symbol);
      if (!sym) return fail('请输入有效股票代码，如 AAPL / 0700.HK / 600519.SH', 'invalid_symbol');
      if (symbols.includes(sym)) return fail(`${sym} 已在自选列表`, 'duplicate_symbol');
      if (symbols.length >= MAX_WATCHLIST) return fail(`自选列表最多 ${MAX_WATCHLIST} 只股票`, 'watchlist_full');
      let quote;
      try {
        quote = await fetchYahooOne(sym, getSettings());
      } catch (err) {
        return fail(`无法获取 ${sym}：${errorText(err, 120)}`, err instanceof PluginError ? err.code : 'upstream', { retryable: true });
      }
      const nextSymbols = [...symbols, sym];
      saveWatchlist(instanceId, nextSymbols);
      const cached = readCache(cacheFile(instanceId), 60000);
      const nextQuotes = { ...(cached?.data?.quotes || {}), [sym]: quote };
      const fetchedAt = Date.now();
      writeCache(cacheFile(instanceId), { quotes: nextQuotes }, fetchedAt);
      saveEditing(instanceId, false);
      return okUi(buildUi(nextSymbols, nextQuotes, { fetchedAt, stale: false }, '', false), {
        toast: `已添加 ${sym}`,
        state: { symbol: '' },
      });
    }

    if (req.action === 'remove') {
      const sym = normalizeSymbol(args.symbol);
      if (!sym || !symbols.includes(sym)) return fail(`未找到 ${sym}`, 'not_found');
      const nextSymbols = symbols.filter((s) => s !== sym);
      saveWatchlist(instanceId, nextSymbols);
      const cached = readCache(cacheFile(instanceId), 60000);
      const nextQuotes = { ...(cached?.data?.quotes || {}) };
      delete nextQuotes[sym];
      writeCache(cacheFile(instanceId), { quotes: nextQuotes }, cached?.fetchedAt || Date.now());
      return okUi(buildUi(nextSymbols, nextQuotes, { fetchedAt: cached?.fetchedAt || Date.now(), stale: false }, '', loadEditing(instanceId)), {
        toast: `已移除 ${sym}`,
      });
    }

    if (req.action === 'refresh') {
      const res = await refreshQuotes(instanceId, symbols, true);
      if (!res.quotes) return fail(`股票行情获取失败：${res.error}`, res.code || 'upstream', { retryable: true });
      return okUi(buildUi(symbols, res.quotes, { fetchedAt: res.fetchedAt, stale: res.stale }, res.error || '', loadEditing(instanceId)), {
        toast: res.stale ? '部分失败，已保留缓存' : '已刷新',
      });
    }

    return fail(`未知操作：${String(req.action)}`, 'unknown_action');
  },
  async mcp(req) {
    if (req.tool !== 'get_quotes') return fail(`未知 MCP 工具：${String(req.tool)}`, 'unknown_tool');
    const raw = Array.isArray(req.args?.symbols) && req.args.symbols.length > 0 ? req.args.symbols : DEFAULT_WATCHLIST;
    const symbols = [...new Set(raw.map(normalizeSymbol).filter(Boolean))].slice(0, MAX_WATCHLIST);
    if (symbols.length === 0) return fail('请提供至少一个股票代码', 'invalid_symbol');
    const res = await refreshQuotes('', symbols, Boolean(req.args?.force));
    if (!res.quotes) return fail(`股票行情获取失败：${res.error}`, res.code || 'upstream', { retryable: true });
    return okResult({
      symbols,
      quotes: symbols.filter((s) => res.quotes[s]).map((s) => res.quotes[s]),
      missing: symbols.filter((s) => !res.quotes[s]),
      delayed: true,
      stale: res.stale,
      error: res.error,
      fetchedAt: res.fetchedAt,
    });
  },
});
