// AppDock 「价格提醒」插件页
// 支持：上限 / 下限 / 24h 涨跌幅阈值；触发后通过 messages 写入活动中心并进入静默去重状态，直至条件复位或用户确认。

import path from 'node:path';
import {
  errorText,
  fail,
  formatPercent,
  formatPrice,
  formatRelativeTime,
  httpJson,
  okUi,
  pluginDataDir,
  readJsonFile,
  runPlugin,
  writeJsonAtomic,
} from './lib/kit.mjs';

const PLUGIN_ID = 'price.alerts';

const COINGECKO_IDS = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  SOL: 'solana',
  BNB: 'binancecoin',
  XRP: 'ripple',
  ADA: 'cardano',
  DOGE: 'dogecoin',
  SUI: 'sui',
  ARB: 'arbitrum',
  OP: 'optimism',
};

function dataFile() {
  return path.join(pluginDataDir(PLUGIN_ID), 'alerts.json');
}

function loadData() {
  return readJsonFile(dataFile(), {
    draftCondition: 'above',
    lastCheckedAt: 0,
    rules: [],
  });
}

function saveData(data) {
  writeJsonAtomic(dataFile(), data);
}

function conditionLabel(cond, threshold) {
  if (cond === 'above') return `≥ $${formatPrice(threshold)}`;
  if (cond === 'below') return `≤ $${formatPrice(threshold)}`;
  if (cond === 'change_abs') return `|24h 涨跌| ≥ ${Number(threshold).toFixed(2)}%`;
  return `${cond} ${threshold}`;
}

function ruleMatches(rule, quote) {
  const th = Number(rule.threshold);
  if (!Number.isFinite(th) || !quote) return false;
  if (rule.condition === 'above') return quote.price >= th;
  if (rule.condition === 'below') return quote.price <= th;
  if (rule.condition === 'change_abs') return Number.isFinite(quote.change24h) && Math.abs(quote.change24h) >= th;
  return false;
}

async function fetchQuotesMap(symbols) {
  const unique = [...new Set(symbols.map((s) => String(s || '').toUpperCase()).filter(Boolean))];
  if (unique.length === 0) return {};
  const ids = unique.map((s) => COINGECKO_IDS[s] || s.toLowerCase());
  const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.join(','))}&price_change_percentage=24h`;
  const body = await httpJson(url, { timeoutMs: 6000, retries: 1 });
  const map = {};
  if (Array.isArray(body)) {
    for (const item of body) {
      const sym = String(item?.symbol || '').toUpperCase();
      if (!sym || !Number.isFinite(Number(item.current_price))) continue;
      map[sym] = {
        price: Number(item.current_price),
        change24h: Number.isFinite(Number(item.price_change_percentage_24h)) ? Number(item.price_change_percentage_24h) : null,
      };
    }
  }
  return map;
}

function evaluateRules(data, quotesMap) {
  const messages = [];
  let triggeredCount = 0;
  let resetCount = 0;
  for (const rule of data.rules) {
    if (!rule.enabled) continue;
    const q = quotesMap[rule.symbol];
    if (!q) continue;
    rule.lastPrice = q.price;
    rule.lastChange24h = q.change24h;
    const hit = ruleMatches(rule, q);
    if (hit && !rule.silenced) {
      rule.silenced = true;
      rule.triggeredAt = Date.now();
      triggeredCount += 1;
      if (messages.length < 8) {
        messages.push({
          key: `alert-${rule.id}`,
          level: 'warn',
          title: `价格提醒：${rule.symbol} 触发 ${conditionLabel(rule.condition, rule.threshold)}`,
          body: `当前价格 $${formatPrice(q.price)}（24h ${formatPercent(q.change24h)}）。已进入静默去重，条件复位或确认后可再次提醒。`,
          actions: [{ label: '确认复位', action: 'ack-rule', args: { id: rule.id } }],
        });
      }
    } else if (!hit && rule.silenced) {
      rule.silenced = false;
      resetCount += 1;
    }
  }
  data.lastCheckedAt = Date.now();
  return { messages, triggeredCount, resetCount };
}

function buildUi(data) {
  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: '价格提醒（去重静默）', size: 'title', grow: true },
        { type: 'badge', text: `共 ${(data.rules || []).length} 条`, tone: 'muted' },
        { type: 'button', key: 'check-now', label: '立即检查', icon: 'refresh', tone: 'accent', action: 'check-now' },
        { type: 'button', key: 'run-task', label: '后台任务检查', icon: 'play', action: 'start-check-task' },
      ],
    },
    {
      type: 'row',
      gap: 8,
      align: 'center',
      wrap: true,
      children: [
        { type: 'input', key: 'symbol', placeholder: '币种，如 BTC', value: '', grow: true },
        {
          type: 'select',
          key: 'condition',
          value: data.draftCondition || 'above',
          action: 'set-condition',
          options: [
            { value: 'above', label: '价格上限 (≥)' },
            { value: 'below', label: '价格下限 (≤)' },
            { value: 'change_abs', label: '24h 涨跌幅 (|% ≥)' },
          ],
        },
        { type: 'input', key: 'threshold', placeholder: '阈值数字', value: '', grow: true, submitAction: 'add-rule' },
        { type: 'button', key: 'add-rule', label: '添加规则', icon: 'plus', tone: 'accent', action: 'add-rule' },
      ],
    },
    { type: 'divider' },
  ];

  if (!data.rules || data.rules.length === 0) {
    children.push({ type: 'text', text: '暂无提醒规则。添加上限/下限/涨跌幅规则后，触发时会自动写入活动中心。', size: 'small', tone: 'muted' });
  } else {
    for (const rule of data.rules) {
      const statusBadge = !rule.enabled
        ? { text: '已停用', tone: 'muted' }
        : rule.silenced
          ? { text: '已触发·静默', tone: 'warn' }
          : { text: '监控中', tone: 'ok' };
      children.push({
        type: 'row',
        gap: 8,
        align: 'center',
        padX: 10,
        padY: 8,
        radius: 8,
        surface: rule.silenced ? 'danger-tint' : 'card',
        children: [
          { type: 'checkbox', key: `en-${rule.id}`, checked: Boolean(rule.enabled), label: rule.symbol, action: 'toggle-rule', args: { id: rule.id } },
          { type: 'text', text: conditionLabel(rule.condition, rule.threshold), size: 'body', mono: true, grow: true },
          { type: 'text', text: Number.isFinite(rule.lastPrice) ? `最新 $${formatPrice(rule.lastPrice)}` : '未检查', size: 'small', mono: true, tone: 'muted' },
          { type: 'badge', ...statusBadge, dot: true },
          ...(rule.silenced ? [{ type: 'button', key: `ack-${rule.id}`, label: '确认复位', icon: 'check', action: 'ack-rule', args: { id: rule.id } }] : []),
          { type: 'button', key: `del-${rule.id}`, label: '删除', icon: 'trash', iconOnly: true, action: 'delete-rule', args: { id: rule.id } },
        ],
      });
    }
  }

  children.push({
    type: 'text',
    text: `上次检查：${formatRelativeTime(data.lastCheckedAt)} · 同一阈值触发后会静默，直到价格复位或手动确认`,
    size: 'micro',
    tone: 'muted',
  });

  return { type: 'col', gap: 10, padX: 16, padY: 14, grow: true, scroll: true, children };
}

runPlugin({
  pluginId: PLUGIN_ID,
  async render() {
    return okUi(buildUi(loadData()));
  },
  async action(req) {
    const data = loadData();
    const args = req.args || {};
    const state = req.state || {};

    switch (req.action) {
      case 'set-condition':
        data.draftCondition = ['above', 'below', 'change_abs'].includes(args.value) ? args.value : 'above';
        saveData(data);
        return okUi(buildUi(data));
      case 'add-rule': {
        const symbol = String(state.symbol || '').trim().toUpperCase();
        const threshold = Number(String(state.threshold || '').trim());
        const condition = data.draftCondition || 'above';
        if (!symbol) return fail('请输入币种代码，如 BTC', 'invalid_symbol');
        if (!Number.isFinite(threshold) || threshold <= 0) return fail('阈值必须是大于 0 的数字', 'invalid_threshold');
        data.rules.push({
          id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          symbol,
          condition,
          threshold,
          enabled: true,
          silenced: false,
          lastPrice: null,
          lastChange24h: null,
          triggeredAt: null,
        });
        saveData(data);
        return okUi(buildUi(data), { toast: `已添加 ${symbol} 提醒`, state: { symbol: '', threshold: '' } });
      }
      case 'toggle-rule': {
        const rule = data.rules.find((r) => r.id === args.id);
        if (!rule) return fail('未找到该规则', 'not_found');
        rule.enabled = !rule.enabled;
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'ack-rule': {
        const rule = data.rules.find((r) => r.id === args.id);
        if (!rule) return fail('未找到该规则', 'not_found');
        rule.silenced = false;
        saveData(data);
        return okUi(buildUi(data), { toast: `${rule.symbol} 提醒已复位` });
      }
      case 'delete-rule':
        data.rules = data.rules.filter((r) => r.id !== args.id);
        saveData(data);
        return okUi(buildUi(data), { toast: '已删除规则' });
      case 'check-now': {
        const activeSymbols = data.rules.filter((r) => r.enabled).map((r) => r.symbol);
        if (activeSymbols.length === 0) return okUi(buildUi(data), { toast: '没有启用的提醒规则' });
        let quotes;
        try {
          quotes = await fetchQuotesMap(activeSymbols);
        } catch (err) {
          return fail(`拉取行情失败：${errorText(err, 120)}`, 'upstream', { retryable: true });
        }
        const result = evaluateRules(data, quotes);
        saveData(data);
        return okUi(buildUi(data), {
          toast: result.triggeredCount > 0 ? `触发 ${result.triggeredCount} 条提醒` : '检查完成，暂无新触发',
          ...(result.messages.length > 0 ? { messages: result.messages } : {}),
        });
      }
      case 'start-check-task':
        return okUi(buildUi(data), {
          task: { title: '批量检查价格提醒', subtitle: '拉取公共行情并评估阈值', action: 'check-task', cancelable: true },
        });
      default:
        return fail(`未知操作：${String(req.action)}`, 'unknown_action');
    }
  },
  async task(req, { emit }) {
    if (req.action !== 'check-task') {
      emit({ event: 'error', error: `未知任务：${String(req.action)}`, code: 'unknown_task', retryable: false });
      process.exitCode = 1;
      return;
    }
    const data = loadData();
    const active = data.rules.filter((r) => r.enabled);
    emit({ event: 'progress', progress: 0.2, message: `准备检查 ${active.length} 条启用规则…` });
    if (active.length === 0) {
      emit({ event: 'done', message: '无启用规则', toast: '暂无启用规则需要检查' });
      return;
    }
    let quotes;
    try {
      quotes = await fetchQuotesMap(active.map((r) => r.symbol));
    } catch (err) {
      emit({ event: 'error', error: `行情拉取失败：${errorText(err, 120)}`, code: 'upstream', retryable: true });
      process.exitCode = 1;
      return;
    }
    emit({ event: 'progress', progress: 0.8, message: '评估阈值与去重状态…' });
    const res = evaluateRules(data, quotes);
    saveData(data);
    emit({ event: 'log', text: `新触发 ${res.triggeredCount} 条，复位 ${res.resetCount} 条` });
    emit({ event: 'done', message: `检查完成：触发 ${res.triggeredCount} 条`, toast: res.triggeredCount > 0 ? `触发 ${res.triggeredCount} 条提醒` : '检查完成' });
  },
});
