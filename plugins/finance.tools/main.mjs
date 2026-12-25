import path from 'node:path';
import {
  fail,
  formatCompactNumber,
  okUi,
  pluginDataDir,
  readJsonFile,
  runPlugin,
  writeJsonAtomic,
} from './lib/kit.mjs';

const PLUGIN_ID = 'finance.tools';

const DEFAULT_RATES_USD = {
  USD: 1,
  CNY: 7.25,
  HKD: 7.78,
  EUR: 0.92,
  JPY: 155.0,
  GBP: 0.79,
  SGD: 1.34,
};

const DEFAULT_EVENTS = [
  { id: 'btc-halving-2028', date: '2028-04-17', title: 'BTC 第 5 次减半（估算）', category: 'Crypto' },
  { id: 'fomc-q1', date: '2027-01-27', title: '美联储 FOMC 议息会议（示例节点）', category: 'Macro' },
  { id: 'earnings-q4', date: '2027-01-29', title: '美股科技股财报季窗口（示例节点）', category: 'Equity' },
];

// 比特币减半参数：第 5 次减半区块高度为 1,050,000；参考锚点 2024-04-20T00:09:27Z (区块 840,000)，平均出块约 10 分钟
const NEXT_HALVING_BLOCK = 1050000;
const ANCHOR_BLOCK = 840000;
const ANCHOR_TIME_MS = Date.parse('2024-04-20T00:09:27Z');
const AVG_BLOCK_SECS = 600;

function dataFile() {
  return path.join(pluginDataDir(PLUGIN_ID), 'state.json');
}

function loadData() {
  return readJsonFile(dataFile(), {
    tab: 'dca',
    dca: { initial: '10000', monthly: '2000', years: '10', annualRate: '8' },
    compound: { mode: 'fv', principal: '100000', rate: '6', years: '10', target: '200000' },
    fx: { amount: '100', from: 'USD', to: 'CNY', rates: { ...DEFAULT_RATES_USD } },
    halving: { currentBlock: '' },
    events: [...DEFAULT_EVENTS],
  });
}

function saveData(data) {
  writeJsonAtomic(dataFile(), data);
}

function num(val, fallback = 0) {
  const n = Number(String(val ?? '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function fmtMoney(n) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function calcDca(dca) {
  const initial = Math.max(0, num(dca.initial, 0));
  const monthly = Math.max(0, num(dca.monthly, 0));
  const years = Math.max(0, Math.min(100, num(dca.years, 0)));
  const annual = num(dca.annualRate, 0) / 100;
  const months = Math.round(years * 12);
  const r = annual / 12;
  const totalInvested = initial + monthly * months;
  let fv;
  if (Math.abs(r) < 1e-12) {
    fv = totalInvested;
  } else {
    fv = initial * ((1 + r) ** months) + monthly * ((((1 + r) ** months) - 1) / r);
  }
  const profit = fv - totalInvested;
  const roi = totalInvested > 0 ? (profit / totalInvested) * 100 : 0;
  const principalRatio = fv > 0 ? Math.min(1, Math.max(0, totalInvested / fv)) : 0;
  return { months, totalInvested, fv, profit, roi, principalRatio };
}

function calcCompound(c) {
  const principal = Math.max(0.0001, num(c.principal, 1));
  const years = Math.max(0.01, Math.min(100, num(c.years, 1)));
  if (c.mode === 'cagr') {
    const target = Math.max(0, num(c.target, 0));
    const cagr = target > 0 ? (((target / principal) ** (1 / years)) - 1) * 100 : -100;
    const totalReturn = ((target - principal) / principal) * 100;
    return { mode: 'cagr', cagr, totalReturn, diff: target - principal, target };
  }
  const rate = num(c.rate, 0) / 100;
  const fv = principal * ((1 + rate) ** years);
  const profit = fv - principal;
  const rule72 = rate > 0 ? 72 / (rate * 100) : null;
  return { mode: 'fv', fv, profit, totalReturn: (profit / principal) * 100, rule72 };
}

function renderTabs(active) {
  const tabs = [
    ['dca', '定投计算'],
    ['compound', '复利 / 年化'],
    ['fx', '汇率换算'],
    ['calendar', '减半 & 日历'],
  ];
  return {
    type: 'row',
    gap: 6,
    children: tabs.map(([id, label]) => ({
      type: 'button',
      key: `tab-${id}`,
      label,
      variant: 'tab',
      tone: active === id ? 'accent' : 'muted',
      action: 'switch-tab',
      args: { tab: id },
    })),
  };
}

function renderDca(data) {
  const d = data.dca;
  const res = calcDca(d);
  return {
    type: 'col',
    gap: 10,
    children: [
      {
        type: 'row',
        gap: 8,
        children: [
          { type: 'input', key: 'dcaInitial', label: '初始本金', value: d.initial, changeAction: 'update-dca', changeDelayMs: 250, grow: true },
          { type: 'input', key: 'dcaMonthly', label: '每月定投', value: d.monthly, changeAction: 'update-dca', changeDelayMs: 250, grow: true },
          { type: 'input', key: 'dcaYears', label: '年数', value: d.years, changeAction: 'update-dca', changeDelayMs: 250, grow: true },
          { type: 'input', key: 'dcaRate', label: '预期年化 (%)', value: d.annualRate, changeAction: 'update-dca', changeDelayMs: 250, grow: true },
        ],
      },
      {
        type: 'col',
        gap: 8,
        padX: 14,
        padY: 12,
        radius: 10,
        surface: 'panel',
        children: [
          { type: 'text', text: `${res.months} 期定投测算结果`, size: 'small', tone: 'muted' },
          {
            type: 'row',
            gap: 16,
            wrap: true,
            children: [
              { type: 'text', text: `总投入：${fmtMoney(res.totalInvested)}`, size: 'body', mono: true },
              { type: 'text', text: `期末终值：${fmtMoney(res.fv)}`, size: 'body', tone: 'accent', mono: true },
              { type: 'text', text: `总收益：${fmtMoney(res.profit)} (${res.roi.toFixed(2)}%)`, size: 'body', tone: res.profit >= 0 ? 'ok' : 'danger', mono: true },
            ],
          },
          { type: 'text', text: `本金占比 ${(res.principalRatio * 100).toFixed(1)}% / 复利收益占比 ${((1 - res.principalRatio) * 100).toFixed(1)}%`, size: 'micro', tone: 'muted' },
          { type: 'progress', value: res.principalRatio, tone: 'accent' },
        ],
      },
      { type: 'text', text: '提示：纯离线数学测算，不构成任何投资收益承诺。', size: 'micro', tone: 'muted' },
    ],
  };
}

function renderCompound(data) {
  const c = data.compound;
  const res = calcCompound(c);
  return {
    type: 'col',
    gap: 10,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          {
            type: 'select',
            key: 'compoundMode',
            value: c.mode,
            action: 'set-compound-mode',
            grow: false,
            options: [
              { value: 'fv', label: '已知年化算终值' },
              { value: 'cagr', label: '已知终值反算年化 (CAGR)' },
            ],
          },
          { type: 'text', text: '按年复利计算', size: 'micro', tone: 'muted' },
        ],
      },
      {
        type: 'row',
        gap: 8,
        children: [
          { type: 'input', key: 'compPrincipal', label: '初始本金', value: c.principal, changeAction: 'update-compound', changeDelayMs: 250, grow: true },
          { type: 'input', key: 'compYears', label: '年数', value: c.years, changeAction: 'update-compound', changeDelayMs: 250, grow: true },
          c.mode === 'fv'
            ? { type: 'input', key: 'compRate', label: '年化收益率 (%)', value: c.rate, changeAction: 'update-compound', changeDelayMs: 250, grow: true }
            : { type: 'input', key: 'compTarget', label: '期末金额', value: c.target, changeAction: 'update-compound', changeDelayMs: 250, grow: true },
        ],
      },
      {
        type: 'col',
        gap: 8,
        padX: 14,
        padY: 12,
        radius: 10,
        surface: 'panel',
        children: res.mode === 'fv'
          ? [
              { type: 'text', text: `期末终值：${fmtMoney(res.fv)}`, size: 'title', tone: 'accent', mono: true },
              { type: 'text', text: `净收益：${fmtMoney(res.profit)}（累计 ${res.totalReturn.toFixed(2)}%）`, size: 'body', tone: res.profit >= 0 ? 'ok' : 'danger', mono: true },
              { type: 'text', text: res.rule72 ? `72 法则翻倍参考：约 ${res.rule72.toFixed(1)} 年` : '收益率需大于 0 才计算翻倍年限', size: 'micro', tone: 'muted' },
            ]
          : [
              { type: 'text', text: `复合年化收益率 (CAGR)：${res.cagr.toFixed(2)}%`, size: 'title', tone: res.cagr >= 0 ? 'ok' : 'danger', mono: true },
              { type: 'text', text: `总盈亏：${fmtMoney(res.diff)}（累计 ${res.totalReturn.toFixed(2)}%）`, size: 'body', mono: true },
            ],
      },
    ],
  };
}

function renderFx(data) {
  const fx = data.fx;
  const rates = { ...DEFAULT_RATES_USD, ...(fx.rates || {}) };
  const currencies = Object.keys(rates);
  const amount = num(fx.amount, 0);
  const fromRate = num(rates[fx.from], 1);
  const toRate = num(rates[fx.to], 1);
  const usdVal = fromRate > 0 ? amount / fromRate : 0;
  const result = usdVal * toRate;
  const unitRate = fromRate > 0 ? toRate / fromRate : 0;

  return {
    type: 'col',
    gap: 10,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'input', key: 'fxAmount', label: '金额', value: fx.amount, changeAction: 'update-fx', changeDelayMs: 250, grow: true },
          {
            type: 'select',
            key: 'fxFrom',
            value: fx.from,
            action: 'set-fx-pair',
            args: { side: 'from' },
            grow: false,
            options: currencies.map((c) => ({ value: c, label: c })),
          },
          { type: 'button', key: 'fxSwap', label: '互换', icon: 'arrow-right', action: 'swap-fx' },
          {
            type: 'select',
            key: 'fxTo',
            value: fx.to,
            action: 'set-fx-pair',
            args: { side: 'to' },
            grow: false,
            options: currencies.map((c) => ({ value: c, label: c })),
          },
        ],
      },
      {
        type: 'col',
        gap: 6,
        padX: 14,
        padY: 12,
        radius: 10,
        surface: 'panel',
        children: [
          { type: 'text', text: `${fmtMoney(amount)} ${fx.from} = ${fmtMoney(result)} ${fx.to}`, size: 'title', tone: 'accent', mono: true },
          { type: 'text', text: `当前离线参考汇率：1 ${fx.from} ≈ ${unitRate.toFixed(6)} ${fx.to}（零网络请求）`, size: 'micro', tone: 'muted' },
        ],
      },
      {
        type: 'col',
        gap: 6,
        padX: 12,
        padY: 10,
        radius: 8,
        surface: 'muted',
        children: [
          { type: 'text', text: '全币种对照（基于 1 USD 基准汇率）', size: 'small', tone: 'muted' },
          {
            type: 'row',
            gap: 12,
            wrap: true,
            children: currencies.map((code) => ({
              type: 'text',
              text: `${code}: ${formatCompactNumber(usdVal * rates[code])}`,
              size: 'small',
              mono: true,
              tone: code === fx.to ? 'accent' : 'default',
            })),
          },
        ],
      },
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'input', key: 'fxCustomRate', label: `覆盖 1 USD = ? ${fx.to}`, value: String(rates[fx.to]), grow: true, submitAction: 'set-custom-rate' },
          { type: 'button', key: 'applyRate', label: '保存汇率', action: 'set-custom-rate', tone: 'accent' },
          { type: 'button', key: 'resetRates', label: '恢复基准', icon: 'refresh', action: 'reset-rates' },
        ],
      },
    ],
  };
}

function renderCalendar(data) {
  const now = Date.now();
  const estCurrentBlock = data.halving?.currentBlock && Number.isFinite(Number(data.halving.currentBlock))
    ? Number(data.halving.currentBlock)
    : Math.floor(ANCHOR_BLOCK + (now - ANCHOR_TIME_MS) / (AVG_BLOCK_SECS * 1000));
  const blocksLeft = Math.max(0, NEXT_HALVING_BLOCK - estCurrentBlock);
  const secsLeft = blocksLeft * AVG_BLOCK_SECS;
  const daysLeft = secsLeft / 86400;
  const estDate = new Date(now + secsLeft * 1000).toISOString().slice(0, 10);
  const progress = Math.max(0, Math.min(1, (estCurrentBlock - ANCHOR_BLOCK) / (NEXT_HALVING_BLOCK - ANCHOR_BLOCK)));

  const sortedEvents = [...(data.events || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));

  return {
    type: 'col',
    gap: 10,
    children: [
      {
        type: 'col',
        gap: 6,
        padX: 14,
        padY: 12,
        radius: 10,
        surface: 'panel',
        children: [
          {
            type: 'row',
            gap: 8,
            align: 'center',
            children: [
              { type: 'text', text: '比特币第 5 次减半倒计时（区块 #1,050,000）', size: 'body', grow: true },
              { type: 'badge', text: `约 ${Math.round(daysLeft)} 天`, tone: 'accent', dot: true },
            ],
          },
          { type: 'text', text: `当前估算区块：#${estCurrentBlock.toLocaleString('en-US')} · 剩余 ${blocksLeft.toLocaleString('en-US')} 块 · 预计 ${estDate}`, size: 'small', mono: true },
          { type: 'progress', value: progress, tone: 'accent' },
          {
            type: 'row',
            gap: 8,
            align: 'center',
            children: [
              { type: 'input', key: 'blockHeight', placeholder: '手动校准当前区块高度（留空用时间估算）', value: data.halving?.currentBlock || '', grow: true, submitAction: 'set-block' },
              { type: 'button', key: 'saveBlock', label: '校准', action: 'set-block' },
            ],
          },
        ],
      },
      { type: 'text', text: '行情日历（宏观 / 财报 / 加密节点）', size: 'small', tone: 'muted' },
      {
        type: 'col',
        gap: 6,
        children: sortedEvents.map((ev) => {
          const dDays = Math.ceil((Date.parse(`${ev.date}T00:00:00Z`) - now) / 86400000);
          const tag = Number.isFinite(dDays) ? (dDays >= 0 ? `${dDays} 天后` : `${Math.abs(dDays)} 天前`) : ev.date;
          return {
            type: 'row',
            gap: 8,
            align: 'center',
            padX: 10,
            padY: 8,
            radius: 8,
            surface: 'card',
            children: [
              { type: 'badge', text: ev.category || 'Event', tone: ev.category === 'Crypto' ? 'accent' : 'muted' },
              { type: 'text', text: ev.date, size: 'small', mono: true },
              { type: 'text', text: ev.title, size: 'body', grow: true, maxLines: 1, truncate: true },
              { type: 'text', text: tag, size: 'micro', tone: dDays >= 0 ? 'ok' : 'muted', mono: true },
              { type: 'button', key: `del-${ev.id}`, label: `删除 ${ev.title}`, icon: 'trash', iconOnly: true, action: 'delete-event', args: { id: ev.id } },
            ],
          };
        }),
      },
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'input', key: 'evDate', placeholder: 'YYYY-MM-DD', value: '', width: 140 },
          { type: 'input', key: 'evTitle', placeholder: '新增日历事件标题…', value: '', grow: true, submitAction: 'add-event' },
          { type: 'button', key: 'addEv', label: '添加事件', icon: 'plus', tone: 'accent', action: 'add-event' },
        ],
      },
    ],
  };
}

function buildUi(data) {
  const body = data.tab === 'compound'
    ? renderCompound(data)
    : data.tab === 'fx'
      ? renderFx(data)
      : data.tab === 'calendar'
        ? renderCalendar(data)
        : renderDca(data);
  return {
    type: 'col',
    gap: 12,
    padX: 16,
    padY: 14,
    grow: true,
    scroll: true,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'text', text: '金融小工具（离线零依赖）', size: 'title', grow: true },
          { type: 'badge', text: '无网络', tone: 'ok', dot: true },
        ],
      },
      renderTabs(data.tab),
      { type: 'divider' },
      body,
    ],
  };
}

runPlugin({
  pluginId: PLUGIN_ID,
  async render() {
    return okUi(buildUi(loadData()));
  },
  async action(req) {
    const data = loadData();
    const state = req.state || {};
    const args = req.args || {};

    switch (req.action) {
      case 'switch-tab': {
        data.tab = String(args.tab || 'dca');
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'update-dca': {
        data.dca = {
          initial: state.dcaInitial !== undefined ? String(state.dcaInitial) : data.dca.initial,
          monthly: state.dcaMonthly !== undefined ? String(state.dcaMonthly) : data.dca.monthly,
          years: state.dcaYears !== undefined ? String(state.dcaYears) : data.dca.years,
          annualRate: state.dcaRate !== undefined ? String(state.dcaRate) : data.dca.annualRate,
        };
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'set-compound-mode': {
        data.compound.mode = args.value === 'cagr' ? 'cagr' : 'fv';
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'update-compound': {
        data.compound = {
          ...data.compound,
          principal: state.compPrincipal !== undefined ? String(state.compPrincipal) : data.compound.principal,
          years: state.compYears !== undefined ? String(state.compYears) : data.compound.years,
          rate: state.compRate !== undefined ? String(state.compRate) : data.compound.rate,
          target: state.compTarget !== undefined ? String(state.compTarget) : data.compound.target,
        };
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'update-fx': {
        data.fx.amount = state.fxAmount !== undefined ? String(state.fxAmount) : data.fx.amount;
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'set-fx-pair': {
        const next = String(args.value || '').trim();
        if (next && Object.prototype.hasOwnProperty.call({ ...DEFAULT_RATES_USD, ...(data.fx.rates || {}) }, next)) {
          if (args.side === 'from') data.fx.from = next;
          else if (args.side === 'to') data.fx.to = next;
          else return fail('缺少有效的币种方向参数', 'invalid_args');
        } else {
          return fail(`不支持的币种：${next}`, 'invalid_currency');
        }
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'swap-fx': {
        const tmp = data.fx.from;
        data.fx.from = data.fx.to;
        data.fx.to = tmp;
        saveData(data);
        return okUi(buildUi(data));
      }
      case 'set-custom-rate': {
        const v = num(state.fxCustomRate, NaN);
        if (!Number.isFinite(v) || v <= 0) {
          return fail('汇率必须是大于 0 的数字', 'invalid_rate');
        }
        data.fx.rates = { ...DEFAULT_RATES_USD, ...(data.fx.rates || {}), [data.fx.to]: v };
        saveData(data);
        return okUi(buildUi(data), { toast: `已更新 1 USD = ${v} ${data.fx.to}` });
      }
      case 'reset-rates': {
        data.fx.rates = { ...DEFAULT_RATES_USD };
        saveData(data);
        return okUi(buildUi(data), { toast: '已恢复离线基准汇率' });
      }
      case 'set-block': {
        const raw = String(state.blockHeight ?? '').trim();
        if (raw && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) {
          return fail('区块高度必须是非负整数', 'invalid_block');
        }
        data.halving = { currentBlock: raw };
        saveData(data);
        return okUi(buildUi(data), { toast: raw ? `已校准至区块 #${raw}` : '已恢复自动时间估算' });
      }
      case 'add-event': {
        const date = String(state.evDate ?? '').trim();
        const title = String(state.evTitle ?? '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return fail('日期格式必须为 YYYY-MM-DD', 'invalid_date');
        }
        if (!title) return fail('请输入事件标题', 'empty_title');
        data.events.push({ id: `ev-${Date.now()}`, date, title: title.slice(0, 80), category: 'Custom' });
        saveData(data);
        return okUi(buildUi(data), { toast: '已添加日程事件', state: { evDate: '', evTitle: '' } });
      }
      case 'delete-event': {
        const id = String(args.id || '');
        data.events = (data.events || []).filter((e) => e.id !== id);
        saveData(data);
        return okUi(buildUi(data), { toast: '已删除事件' });
      }
      default:
        return fail(`未知操作：${String(req.action)}`, 'unknown_action');
    }
  },
});
