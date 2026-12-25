// AppDock 「持仓 / 资产组合」插件页
// 声明：不做券商自动同步，不提供投资建议，仅作本地记账与分布展示。

import path from 'node:path';
import {
  PluginError,
  changeTone,
  errorText,
  fail,
  formatPercent,
  formatPrice,
  httpJson,
  okUi,
  pluginDataDir,
  readJsonFile,
  runPlugin,
  writeJsonAtomic,
} from './lib/kit.mjs';

const PLUGIN_ID = 'portfolio.tracker';

// 基准货币折算为 USD 的离线默认值（用户可在 settings.json 的 fxRates 覆盖）
const DEFAULT_FX_TO_USD = {
  USD: 1,
  CNY: 0.138,
  HKD: 0.1285,
  EUR: 1.087,
  JPY: 0.00645,
};

function dataFile() {
  return path.join(pluginDataDir(PLUGIN_ID), 'portfolio.json');
}

function loadData() {
  return readJsonFile(dataFile(), {
    tab: 'holdings',
    baseCurrency: 'USD',
    fxToUsd: { ...DEFAULT_FX_TO_USD },
    showCsvDialog: false,
    positions: [],
    wallets: [],
    lastError: null,
  });
}

function saveData(data) {
  writeJsonAtomic(dataFile(), data);
}

function toNum(v, fallback = NaN) {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function fxFactor(data, fromCur, toCur) {
  const map = { ...DEFAULT_FX_TO_USD, ...(data.fxToUsd || {}) };
  const from = map[fromCur] ?? 1;
  const to = map[toCur] ?? 1;
  return to > 0 ? from / to : 1;
}

function summarize(data) {
  const base = data.baseCurrency || 'USD';
  let totalCost = 0;
  let totalValue = 0;
  let totalDayPnl = 0;
  const byMarket = {};

  const rows = (data.positions || []).map((p) => {
    const qty = Number(p.qty) || 0;
    const cost = Number(p.costPrice) || 0;
    const curPrice = Number.isFinite(Number(p.currentPrice)) ? Number(p.currentPrice) : cost;
    const dayPct = Number.isFinite(Number(p.dayChangePct)) ? Number(p.dayChangePct) : 0;
    const factor = fxFactor(data, p.currency || 'USD', base);

    const costBase = qty * cost * factor;
    const valueBase = qty * curPrice * factor;
    const pnlBase = valueBase - costBase;
    const pnlPct = costBase > 0 ? (pnlBase / costBase) * 100 : 0;
    const dayPnlBase = valueBase * (dayPct / 100);

    totalCost += costBase;
    totalValue += valueBase;
    totalDayPnl += dayPnlBase;
    const mk = p.market || 'Other';
    byMarket[mk] = (byMarket[mk] || 0) + valueBase;

    return { ...p, curPrice, costBase, valueBase, pnlBase, pnlPct, dayPnlBase, factor };
  });

  for (const r of rows) {
    r.weight = totalValue > 0 ? (r.valueBase / totalValue) * 100 : 0;
  }

  const totalPnl = totalValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;
  const allocation = Object.entries(byMarket)
    .sort((a, b) => b[1] - a[1])
    .map(([market, val]) => ({ market, value: val, pct: totalValue > 0 ? (val / totalValue) * 100 : 0 }));

  return { base, totalCost, totalValue, totalPnl, totalPnlPct, totalDayPnl, rows, allocation };
}

function parseCsvLines(csvText) {
  const lines = String(csvText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const added = [];
  const errors = [];
  lines.forEach((line, idx) => {
    if (idx === 0 && /^symbol[,;\t]/i.test(line)) return;
    const cols = line.split(/[,;\t]/).map((c) => c.trim());
    if (cols.length < 3) {
      errors.push(`第 ${idx + 1} 行列数不足（需 symbol,qty,costPrice[,currency,market,currentPrice,dayChangePct]）`);
      return;
    }
    const [symbol, qtyStr, costStr, curStr, marketStr, priceStr, dayStr] = cols;
    const qty = toNum(qtyStr);
    const cost = toNum(costStr);
    if (!symbol || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
      errors.push(`第 ${idx + 1} 行数值非法：${line}`);
      return;
    }
    const currentPrice = priceStr ? toNum(priceStr) : cost;
    const dayChangePct = dayStr ? toNum(dayStr, 0) : 0;
    added.push({
      id: `pos-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      symbol: symbol.toUpperCase(),
      qty,
      costPrice: cost,
      currency: (curStr || 'USD').toUpperCase(),
      market: (marketStr || 'Crypto').trim(),
      currentPrice: Number.isFinite(currentPrice) ? currentPrice : cost,
      dayChangePct: Number.isFinite(dayChangePct) ? dayChangePct : 0,
    });
  });
  return { added, errors };
}

async function fetchWalletBalance(chain, address) {
  const addr = String(address || '').trim();
  if (!addr) throw new PluginError('请输入钱包地址', 'invalid_address');
  if (chain === 'BTC') {
    const data = await httpJson(`https://mempool.space/api/address/${encodeURIComponent(addr)}`, { timeoutMs: 7000, retries: 1 });
    const funded = Number(data?.chain_stats?.funded_txo_sum || 0);
    const spent = Number(data?.chain_stats?.spent_txo_sum || 0);
    const sats = funded - spent;
    if (!Number.isFinite(sats)) throw new PluginError('无法解析 BTC 余额响应', 'invalid_response');
    return { chain: 'BTC', address: addr, balance: sats / 1e8, unit: 'BTC', checkedAt: Date.now() };
  }
  if (chain === 'ETH') {
    const data = await httpJson(`https://api.blockcypher.com/v1/eth/main/addrs/${encodeURIComponent(addr)}/balance`, { timeoutMs: 7000, retries: 1 });
    const wei = Number(data?.balance);
    if (!Number.isFinite(wei)) throw new PluginError('无法解析 ETH 余额响应', 'invalid_response');
    return { chain: 'ETH', address: addr, balance: wei / 1e18, unit: 'ETH', checkedAt: Date.now() };
  }
  throw new PluginError(`不支持的链：${chain}`, 'unsupported_chain');
}

function renderSummaryBar(sum) {
  return {
    type: 'row',
    gap: 10,
    wrap: true,
    padX: 14,
    padY: 12,
    radius: 10,
    surface: 'panel',
    children: [
      {
        type: 'col',
        gap: 2,
        grow: true,
        children: [
          { type: 'text', text: `总市值 (${sum.base})`, size: 'micro', tone: 'muted' },
          { type: 'text', text: formatPrice(sum.totalValue), size: 'title', mono: true },
        ],
      },
      {
        type: 'col',
        gap: 2,
        grow: true,
        children: [
          { type: 'text', text: '总浮盈', size: 'micro', tone: 'muted' },
          { type: 'text', text: `${sum.totalPnl >= 0 ? '+' : ''}${formatPrice(sum.totalPnl)} (${formatPercent(sum.totalPnlPct)})`, size: 'body', mono: true, tone: changeTone(sum.totalPnl) },
        ],
      },
      {
        type: 'col',
        gap: 2,
        grow: true,
        children: [
          { type: 'text', text: '当日盈亏（估算）', size: 'micro', tone: 'muted' },
          { type: 'text', text: `${sum.totalDayPnl >= 0 ? '+' : ''}${formatPrice(sum.totalDayPnl)}`, size: 'body', mono: true, tone: changeTone(sum.totalDayPnl) },
        ],
      },
    ],
  };
}

function renderHoldingsTab(data, sum) {
  const children = [
    renderSummaryBar(sum),
    {
      type: 'row',
      gap: 8,
      wrap: true,
      align: 'center',
      children: [
        { type: 'input', key: 'symbol', placeholder: '代码 (如 BTC / AAPL)', value: '', grow: true },
        { type: 'input', key: 'qty', placeholder: '数量', value: '', grow: true },
        { type: 'input', key: 'costPrice', placeholder: '成本价', value: '', grow: true },
        { type: 'input', key: 'currentPrice', placeholder: '现价(可选)', value: '', grow: true },
        {
          type: 'select',
          key: 'currency',
          value: 'USD',
          action: 'noop-cur',
          options: Object.keys(DEFAULT_FX_TO_USD).map((c) => ({ value: c, label: c })),
        },
        {
          type: 'select',
          key: 'market',
          value: 'Crypto',
          action: 'noop-mkt',
          options: [
            { value: 'Crypto', label: '加密' },
            { value: 'US', label: '美股' },
            { value: 'HK', label: '港股' },
            { value: 'CN', label: 'A股' },
            { value: 'Cash', label: '现金' },
          ],
        },
        { type: 'button', key: 'add-pos', label: '添加持仓', icon: 'plus', tone: 'accent', action: 'add-position' },
        { type: 'button', key: 'open-csv', label: 'CSV 导入', icon: 'download', action: 'open-csv' },
      ],
    },
  ];

  if (sum.rows.length === 0) {
    children.push({
      type: 'text',
      text: '暂无持仓记录。可在上方手动录入，或点击「CSV 导入」批量导入。',
      size: 'small',
      tone: 'muted',
    });
  } else {
    children.push({
      type: 'col',
      gap: 6,
      children: sum.rows.map((r) => ({
        type: 'row',
        gap: 8,
        align: 'center',
        padX: 10,
        padY: 8,
        radius: 8,
        surface: 'card',
        children: [
          { type: 'badge', text: r.market || 'Asset', tone: 'muted' },
          { type: 'text', text: r.symbol, size: 'body', mono: true, grow: true, maxLines: 1 },
          { type: 'text', text: `数量 ${r.qty}`, size: 'small', mono: true, tone: 'muted' },
          { type: 'text', text: `成本 ${formatPrice(r.costPrice)} ${r.currency}`, size: 'small', mono: true },
          { type: 'text', text: `现价 ${formatPrice(r.curPrice)}`, size: 'small', mono: true },
          { type: 'text', text: `浮盈 ${r.pnlBase >= 0 ? '+' : ''}${formatPrice(r.pnlBase)} (${formatPercent(r.pnlPct)})`, size: 'small', mono: true, tone: changeTone(r.pnlBase) },
          { type: 'badge', text: `${r.weight.toFixed(1)}%`, tone: 'accent' },
          { type: 'button', key: `del-${r.id}`, label: `删除 ${r.symbol}`, icon: 'trash', iconOnly: true, action: 'delete-position', args: { id: r.id } },
        ],
      })),
    });
  }

  return { type: 'col', gap: 10, children };
}

function renderAllocationTab(sum) {
  if (sum.allocation.length === 0) {
    return { type: 'text', text: '录入持仓后自动生成资产分布占比。', size: 'small', tone: 'muted' };
  }
  return {
    type: 'col',
    gap: 8,
    children: sum.allocation.map((a) => ({
      type: 'col',
      gap: 4,
      padX: 12,
      padY: 10,
      radius: 8,
      surface: 'panel',
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: a.market, size: 'body', grow: true },
            { type: 'text', text: `${formatPrice(a.value)} ${sum.base}`, size: 'small', mono: true },
            { type: 'badge', text: `${a.pct.toFixed(1)}%`, tone: 'accent' },
          ],
        },
        { type: 'progress', value: Math.max(0, Math.min(1, a.pct / 100)), tone: 'accent' },
      ],
    })),
  };
}

function renderWalletsTab(data) {
  const children = [
    { type: 'text', text: '链上钱包只读余额查询（BTC / ETH 公共只读接口，不请求私钥或助记词）', size: 'small', tone: 'muted' },
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        {
          type: 'select',
          key: 'walletChain',
          value: 'BTC',
          action: 'noop-chain',
          options: [
            { value: 'BTC', label: 'Bitcoin (BTC)' },
            { value: 'ETH', label: 'Ethereum (ETH)' },
          ],
        },
        { type: 'input', key: 'walletAddress', placeholder: '输入公开钱包地址…', value: '', grow: true, submitAction: 'add-wallet' },
        { type: 'button', key: 'add-wallet', label: '查询并保存', icon: 'search', tone: 'accent', action: 'add-wallet' },
      ],
    },
  ];
  if (!data.wallets || data.wallets.length === 0) {
    children.push({ type: 'text', text: '尚未添加只读钱包地址。', size: 'small', tone: 'muted' });
  } else {
    for (const w of data.wallets) {
      children.push({
        type: 'row',
        gap: 8,
        align: 'center',
        padX: 10,
        padY: 8,
        radius: 8,
        surface: w.error ? 'danger-tint' : 'card',
        children: [
          { type: 'badge', text: w.chain, tone: 'accent' },
          { type: 'text', text: w.address, size: 'small', mono: true, grow: true, maxLines: 1, truncate: true },
          { type: 'text', text: w.error ? `失败：${w.error}` : `${Number(w.balance).toFixed(6)} ${w.unit}`, size: 'small', mono: true, tone: w.error ? 'danger' : 'ok' },
          { type: 'button', key: `rm-w-${w.id}`, label: '删除', icon: 'trash', iconOnly: true, action: 'delete-wallet', args: { id: w.id } },
        ],
      });
    }
  }
  return { type: 'col', gap: 10, children };
}

function buildUi(data) {
  const sum = summarize(data);
  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: '持仓与资产组合', size: 'title', grow: true },
        {
          type: 'select',
          key: 'baseCurrency',
          value: data.baseCurrency || 'USD',
          action: 'set-base-currency',
          options: Object.keys(DEFAULT_FX_TO_USD).map((c) => ({ value: c, label: `计价: ${c}` })),
        },
        { type: 'badge', text: '仅作记账展示', tone: 'muted' },
      ],
    },
    {
      type: 'row',
      gap: 6,
      children: [
        ['holdings', '持仓明细'],
        ['allocation', '资产分布'],
        ['wallets', '只读钱包'],
      ].map(([id, label]) => ({
        type: 'button',
        key: `tab-${id}`,
        label,
        variant: 'tab',
        tone: data.tab === id ? 'accent' : 'muted',
        action: 'switch-tab',
        args: { tab: id },
      })),
    },
    { type: 'divider' },
    data.tab === 'allocation'
      ? renderAllocationTab(sum)
      : data.tab === 'wallets'
        ? renderWalletsTab(data)
        : renderHoldingsTab(data, sum),
    {
      type: 'text',
      text: '免责声明：本插件不做券商自动同步，不提供任何投资建议，所有数据仅保存在本地数据目录用于记账展示。',
      size: 'micro',
      tone: 'muted',
    },
  ];

  if (data.showCsvDialog) {
    children.push({
      type: 'dialog',
      key: 'csv-dialog',
      title: 'CSV 批量导入持仓',
      icon: 'download',
      width: 600,
      dismissAction: 'close-csv',
      children: [
        { type: 'text', text: '格式：symbol,qty,costPrice,currency,market,currentPrice,dayChangePct（后四列可选）', size: 'micro', tone: 'muted' },
        {
          type: 'input',
          key: 'csvInput',
          multiline: true,
          value: '',
          placeholder: 'BTC,0.5,62000,USD,Crypto,65000,2.3\nAAPL,10,185,USD,US,192,-0.5',
        },
        {
          type: 'row',
          gap: 8,
          justify: 'end',
          children: [
            { type: 'button', key: 'cancel-csv', label: '取消', action: 'close-csv' },
            { type: 'button', key: 'do-csv', label: '确认导入', icon: 'check', tone: 'accent', primary: true, action: 'import-csv' },
          ],
        },
      ],
    });
  }

  return { type: 'col', gap: 12, padX: 16, padY: 14, grow: true, scroll: true, children };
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
      case 'switch-tab':
        data.tab = String(args.tab || 'holdings');
        saveData(data);
        return okUi(buildUi(data));
      case 'set-base-currency':
        data.baseCurrency = String(args.value || 'USD').toUpperCase();
        saveData(data);
        return okUi(buildUi(data), { toast: `计价货币已切换为 ${data.baseCurrency}` });
      case 'noop-cur':
        data.draftCurrency = String(args.value || 'USD');
        saveData(data);
        return okUi(buildUi(data));
      case 'noop-mkt':
        data.draftMarket = String(args.value || 'Crypto');
        saveData(data);
        return okUi(buildUi(data));
      case 'noop-chain':
        data.draftChain = String(args.value || 'BTC');
        saveData(data);
        return okUi(buildUi(data));
      case 'add-position': {
        const symbol = String(state.symbol || '').trim().toUpperCase();
        const qty = toNum(state.qty);
        const costPrice = toNum(state.costPrice);
        const currentPrice = String(state.currentPrice || '').trim() ? toNum(state.currentPrice) : costPrice;
        if (!symbol) return fail('请输入标的代码', 'invalid_symbol');
        if (!Number.isFinite(qty) || qty <= 0) return fail('数量必须是大于 0 的数字', 'invalid_qty');
        if (!Number.isFinite(costPrice) || costPrice < 0) return fail('成本价必须是非负数字', 'invalid_price');
        if (!Number.isFinite(currentPrice) || currentPrice < 0) return fail('现价必须是非负数字', 'invalid_price');
        data.positions.push({
          id: `pos-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          symbol,
          qty,
          costPrice,
          currentPrice,
          dayChangePct: 0,
          currency: data.draftCurrency || 'USD',
          market: data.draftMarket || 'Crypto',
        });
        saveData(data);
        return okUi(buildUi(data), {
          toast: `已添加 ${symbol}`,
          state: { symbol: '', qty: '', costPrice: '', currentPrice: '' },
        });
      }
      case 'delete-position': {
        data.positions = (data.positions || []).filter((p) => p.id !== args.id);
        saveData(data);
        return okUi(buildUi(data), { toast: '已删除持仓' });
      }
      case 'open-csv':
        data.showCsvDialog = true;
        saveData(data);
        return okUi(buildUi(data));
      case 'close-csv':
        data.showCsvDialog = false;
        saveData(data);
        return okUi(buildUi(data));
      case 'import-csv': {
        const { added, errors } = parseCsvLines(state.csvInput);
        if (added.length === 0) {
          return fail(errors[0] || '未解析到有效 CSV 行', 'invalid_csv', { details: { errors } });
        }
        data.positions.push(...added);
        data.showCsvDialog = false;
        saveData(data);
        return okUi(buildUi(data), {
          toast: `已导入 ${added.length} 条持仓${errors.length > 0 ? `（跳过 ${errors.length} 行错误）` : ''}`,
          state: { csvInput: '' },
        });
      }
      case 'add-wallet': {
        const chain = data.draftChain || 'BTC';
        const address = String(state.walletAddress || '').trim();
        if (!address) return fail('请输入公开钱包地址', 'invalid_address');
        let info;
        try {
          info = await fetchWalletBalance(chain, address);
        } catch (err) {
          return fail(`查询钱包余额失败：${errorText(err, 120)}`, err instanceof PluginError ? err.code : 'upstream', { retryable: true });
        }
        data.wallets.push({ id: `w-${Date.now()}`, ...info });
        saveData(data);
        return okUi(buildUi(data), { toast: `已添加 ${chain} 钱包`, state: { walletAddress: '' } });
      }
      case 'delete-wallet':
        data.wallets = (data.wallets || []).filter((w) => w.id !== args.id);
        saveData(data);
        return okUi(buildUi(data), { toast: '已删除钱包' });
      default:
        return fail(`未知操作：${String(req.action)}`, 'unknown_action');
    }
  },
});
