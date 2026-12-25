// AppDock 「天气」插件（Open-Meteo 公开接口，无 API Key）
//
// 协议：宿主每次请求启动一次短进程，stdin 传一行 JSON，stdout 返回一份 JSON。
// 支持：
//   render  当前天气 + 未来 3 天预报（优先读缓存，超过 TTL 才拉网络）
//   action  refresh 手动刷新 / add 搜索并添加城市 / remove 移除城市
//   mcp     get_weather(city, days) 供 AI 查询
// 数据：APPDOCK_PLUGIN_DATA_DIR/instances/<instanceId>/cities.json 与 cache.json
//
// 数据源：
//   1. https://geocoding-api.open-meteo.com/v1/search 城市 → 经纬度
//   2. https://api.open-meteo.com/v1/forecast 当前天气与逐日预报
// 失败时：有缓存展示缓存并标注「缓存」与失败原因；无缓存返回明确错误，不把失败显示成 0。

import {
  fail,
  formatRelativeTime,
  httpJson,
  instanceDataDir,
  okResult,
  okUi,
  readCache,
  readJsonFile,
  runPlugin,
  writeCache,
  writeJsonAtomic,
} from './lib/kit.mjs';
import path from 'node:path';

const PLUGIN_ID = 'weather.forecast';
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CITIES = 8;
const FORECAST_DAYS = 3;
const HTTP_TIMEOUT_MS = 8000;

// WMO 天气代码 → 中文 / 图标提示
const WMO = [
  [0, '晴', 'sun'],
  [1, '大部晴朗', 'sun'],
  [2, '多云', 'sun'],
  [3, '阴', 'sun'],
  [45, '雾', 'sun'],
  [48, '雾凇', 'sun'],
  [51, '小毛毛雨', 'sun'],
  [53, '毛毛雨', 'sun'],
  [55, '强毛毛雨', 'sun'],
  [61, '小雨', 'sun'],
  [63, '中雨', 'sun'],
  [65, '大雨', 'sun'],
  [71, '小雪', 'sun'],
  [73, '中雪', 'sun'],
  [75, '大雪', 'sun'],
  [77, '雪粒', 'sun'],
  [80, '阵雨', 'sun'],
  [81, '强阵雨', 'sun'],
  [82, '暴雨', 'sun'],
  [85, '阵雪', 'sun'],
  [86, '强阵雪', 'sun'],
  [95, '雷阵雨', 'sun'],
  [96, '雷阵雨伴冰雹', 'sun'],
  [99, '强雷阵雨伴冰雹', 'sun'],
];

const DEFAULT_CITIES = [
  { name: '北京', latitude: 39.9042, longitude: 116.4074, country: '中国' },
];

function weatherLabel(code) {
  const n = Number(code);
  for (const [c, label] of WMO) if (c === n) return label;
  return '未知';
}

function citiesPath(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'cities.json');
}

function cachePath(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'cache.json');
}

function loadCities(instanceId) {
  const saved = readJsonFile(citiesPath(instanceId), null);
  if (Array.isArray(saved)) {
    const out = saved
      .filter((c) => c && typeof c.name === 'string' && Number.isFinite(c.latitude) && Number.isFinite(c.longitude))
      .slice(0, MAX_CITIES)
      .map((c) => ({
        name: c.name,
        latitude: Number(c.latitude),
        longitude: Number(c.longitude),
        country: typeof c.country === 'string' ? c.country : '',
      }));
    if (out.length > 0) return out;
  }
  return DEFAULT_CITIES.map((c) => ({ ...c }));
}

function saveCities(instanceId, cities) {
  writeJsonAtomic(citiesPath(instanceId), cities);
}

async function searchCity(query) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=1&language=zh&format=json`;
  const data = await httpJson(url, { timeoutMs: HTTP_TIMEOUT_MS });
  const first = data && Array.isArray(data.results) ? data.results[0] : null;
  if (!first || !Number.isFinite(Number(first.latitude)) || !Number.isFinite(Number(first.longitude))) {
    return null;
  }
  return {
    name: String(first.name || query),
    latitude: Number(first.latitude),
    longitude: Number(first.longitude),
    country: typeof first.country === 'string' ? first.country : '',
  };
}

async function fetchForecast(city) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${city.latitude}&longitude=${city.longitude}`
    + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m'
    + `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=${FORECAST_DAYS}`;
  const data = await httpJson(url, { timeoutMs: HTTP_TIMEOUT_MS });
  const cur = data && data.current;
  const daily = data && data.daily;
  if (!cur || !Number.isFinite(Number(cur.temperature_2m))) {
    throw new Error('天气接口返回格式异常');
  }
  const days = [];
  if (daily && Array.isArray(daily.time)) {
    for (let i = 0; i < daily.time.length; i++) {
      days.push({
        date: String(daily.time[i] || ''),
        code: Number(daily.weather_code?.[i]),
        max: Number(daily.temperature_2m_max?.[i]),
        min: Number(daily.temperature_2m_min?.[i]),
      });
    }
  }
  return {
    city: city.name,
    country: city.country,
    updatedAt: Date.now(),
    current: {
      temp: Number(cur.temperature_2m),
      humidity: Number.isFinite(Number(cur.relative_humidity_2m)) ? Number(cur.relative_humidity_2m) : null,
      code: Number(cur.weather_code),
      wind: Number.isFinite(Number(cur.wind_speed_10m)) ? Number(cur.wind_speed_10m) : null,
    },
    days,
  };
}

function todayLabel(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const now = new Date();
  const diff = Math.round((d.setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  const week = ['日', '一', '二', '三', '四', '五', '六'];
  return `周${week[d.getDay()]}`;
}

function tempText(v) {
  return Number.isFinite(v) ? `${Math.round(v)}°` : '—';
}

function buildUi(cities, forecast, meta, editing = false) {
  const current = forecast && forecast.current ? forecast.current : { temp: null, code: 0, humidity: null, wind: null };
  const forecastDays = forecast && Array.isArray(forecast.days) ? forecast.days : [];
  const forecastCity = (forecast && forecast.city) || (cities[0] && cities[0].name) || '';

  // 自绘标题行（hideHeader: true）：左「天气」标题，右「+ / ↻」按钮 —— 真正位于卡片右上角。
  // 编辑态：标题行右侧改为「输入框 + ✓ + ✕」，输入框原地替换 + 的位置（不新增行）。
  const titleChildren = [
    { type: 'icon', name: 'sun', size: 14, tone: 'accent' },
    { type: 'text', text: '天气', size: 'small', tone: 'default', grow: true, maxLines: 1, truncate: true },
  ];
  if (editing) {
    titleChildren.push(
      { type: 'input', key: 'city', value: '', placeholder: '城市名', grow: true, compact: true, submitAction: 'add' },
      { type: 'button', key: 'add', label: '确认添加', icon: 'check', iconOnly: true, tone: 'accent', action: 'add' },
      { type: 'button', key: 'cancel-add', label: '取消添加', icon: 'close', iconOnly: true, action: 'cancel-add' }
    );
  } else {
    titleChildren.push(
      { type: 'button', key: 'open-add', label: '添加城市', icon: 'plus', iconOnly: true, action: 'open-add' },
      { type: 'button', key: 'refresh', label: '刷新', icon: 'refresh', iconOnly: true, action: 'refresh' }
    );
  }
  const titleRow = { type: 'row', gap: 6, align: 'center', children: titleChildren };

  // 城市 + 更新时间 + 状态徽标
  const metaRow = {
    type: 'row',
    gap: 6,
    align: 'center',
    children: [
      { type: 'text', text: forecastCity, size: 'small', tone: 'muted', grow: true, maxLines: 1, truncate: true },
      ...(meta.fetchedAt
        ? [{ type: 'text', text: `更新于 ${formatRelativeTime(meta.fetchedAt)}`, size: 'micro', tone: meta.stale ? 'warn' : 'muted', maxLines: 1 }]
        : []),
      { type: 'badge', text: meta.stale ? '缓存' : weatherLabel(current.code), tone: meta.stale ? 'warn' : 'accent' },
    ],
  };

  const main = [];
  if (meta.notice) {
    main.push({ type: 'text', text: meta.notice, size: 'micro', tone: 'warn', maxLines: 2 });
  }

  // 主视觉：大温度 + 天气现象 / 湿度·风速
  main.push({
    type: 'row',
    gap: 10,
    align: 'center',
    children: [
      { type: 'text', text: tempText(current.temp), size: 'title', mono: true, tone: 'default' },
      {
        type: 'col',
        gap: 2,
        grow: true,
        children: [
          { type: 'text', text: weatherLabel(current.code), size: 'body', tone: 'default', maxLines: 1, truncate: true },
          {
            type: 'text',
            text: [
              current.humidity !== null ? `湿度 ${current.humidity}%` : '',
              current.wind !== null ? `风速 ${Math.round(current.wind)} km/h` : '',
            ].filter(Boolean).join(' · ') || '—',
            size: 'micro',
            tone: 'muted',
            maxLines: 1,
            truncate: true,
          },
        ],
      },
    ],
  });

  // 未来几天：日期（muted 固定宽）· 天气 · 温度（mono 右）
  if (forecastDays.length > 0) {
    const dayRows = forecastDays.map((d) => ({
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: todayLabel(d.date), size: 'small', tone: 'muted', width: 36, maxLines: 1 },
        { type: 'text', text: weatherLabel(d.code), size: 'small', tone: 'default', grow: true, maxLines: 1, truncate: true },
        { type: 'text', text: `${tempText(d.max)} / ${tempText(d.min)}`, size: 'small', mono: true, tone: 'default', maxLines: 1 },
      ],
    }));
    main.push({ type: 'col', gap: 4, children: dayRows });
  }

  // 城市管理（仅多城市时）
  if (cities.length > 1) {
    const cityRows = cities.map((c) => {
      const active = c.name === forecastCity;
      const rowChildren = [
        { type: 'text', text: c.name, size: 'small', grow: true, maxLines: 1, truncate: true },
        { type: 'badge', text: active ? '当前' : (c.country || ''), tone: active ? 'accent' : 'muted' },
      ];
      if (!active) {
        rowChildren.push({ type: 'button', key: `select-${c.name}`, label: `查看 ${c.name}`, icon: 'sun', iconOnly: true, action: 'select', args: { city: c.name } });
        rowChildren.push({ type: 'button', key: `remove-${c.name}`, label: `移除 ${c.name}`, icon: 'close', iconOnly: true, action: 'remove', args: { city: c.name } });
      }
      return { type: 'row', gap: 6, align: 'center', children: rowChildren };
    });
    main.push({ type: 'col', gap: 4, children: cityRows });
  }

  // 标题行固定；元信息行；主内容块用 spacer 弹性占位撑满卡片，空白分散而非堆在底部。
  return {
    type: 'col',
    gap: 8,
    grow: true,
    children: [
      titleRow,
      metaRow,
      { type: 'col', gap: 8, grow: true, children: [...main, { type: 'spacer' }] },
    ],
  };
}

async function loadForecast(instanceId, city, force, cities) {
  // readCache 返回 { data, fetchedAt, fresh }；fresh=false 时说明缓存过期但数据仍在，
  // 拉取失败时可以降级展示过期缓存并标注「缓存」。
  const entry = readCache(cachePath(instanceId), CACHE_TTL_MS);
  const cache = entry && entry.data && entry.data.city ? { ...entry.data, fetchedAt: entry.fetchedAt } : null;
  const fresh = Boolean(entry && entry.fresh);
  const cachedCity = cache && cache.city;
  const targetCity = city || (cachedCity && cachedCity.name) || cities[0].name;
  const target = cities.find((c) => c.name === targetCity) || cities[0];
  if (!force && fresh && cache.city.name === target.name) {
    return { ok: true, cache };
  }
  try {
    const forecast = await fetchForecast(target);
    const next = {
      city: { name: target.name, latitude: target.latitude, longitude: target.longitude, country: target.country },
      forecast,
    };
    const fetchedAt = Date.now();
    writeCache(cachePath(instanceId), next, fetchedAt);
    return { ok: true, cache: { ...next, fetchedAt } };
  } catch (err) {
    if (cache && cache.city && cache.city.name === target.name) {
      return { ok: true, cache, stale: true, error: err && err.message ? err.message : String(err) };
    }
    return { ok: false, error: err && err.message ? err.message : String(err) };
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
    const cities = loadCities(instanceId);
    const result = await loadForecast(instanceId, null, false, cities);
    if (!result.ok) {
      return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
    }
    const c = result.cache;
    const stale = Boolean(result.stale);
    return okUi(
      buildUi(cities, c.forecast, {
        fetchedAt: c.fetchedAt,
        stale,
        notice: stale && result.error ? `刷新失败，显示缓存：${result.error}` : '',
      }, loadEditing(instanceId))
    );
  },
  async action(req) {
    const instanceId = req.instanceId || 'default';
    const cities = loadCities(instanceId);
    const editing = loadEditing(instanceId);
    const uiFor = (c, forecast, stale, notice = '') => okUi(buildUi(cities, forecast, { fetchedAt: c.fetchedAt, stale, notice }, false));

    if (req.action === 'refresh') {
      const result = await loadForecast(instanceId, null, true, cities);
      if (!result.ok) {
        return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
      }
      const stale = Boolean(result.stale);
      return {
        ...okUi(buildUi(cities, result.cache.forecast, { fetchedAt: result.cache.fetchedAt, stale, notice: stale && result.error ? `刷新失败，显示缓存：${result.error}` : '' }, editing)),
        toast: stale ? '刷新失败，显示缓存' : '已刷新',
      };
    }
    if (req.action === 'open-add') {
      saveEditing(instanceId, true);
      const result = await loadForecast(instanceId, null, false, cities);
      if (!result.ok) return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
      return okUi(buildUi(cities, result.cache.forecast, { fetchedAt: result.cache.fetchedAt, stale: Boolean(result.stale) }, true));
    }
    if (req.action === 'cancel-add') {
      saveEditing(instanceId, false);
      const result = await loadForecast(instanceId, null, false, cities);
      if (!result.ok) return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
      return okUi(buildUi(cities, result.cache.forecast, { fetchedAt: result.cache.fetchedAt, stale: Boolean(result.stale) }, false));
    }
    if (req.action === 'add') {
      const raw = String(req.args?.city ?? req.state?.city ?? '').trim();
      if (!raw) return fail('请输入城市名，例如 上海', 'invalid_city');
      if (raw.length > 40) return fail('城市名过长', 'invalid_city');
      if (cities.some((c) => c.name.toLowerCase() === raw.toLowerCase())) {
        return fail(`${raw} 已在城市列表中`, 'duplicate_city');
      }
      if (cities.length >= MAX_CITIES) return fail(`最多添加 ${MAX_CITIES} 个城市`, 'cities_full');
      let found;
      try {
        found = await searchCity(raw);
      } catch (err) {
        return fail(`搜索城市失败：${err && err.message ? err.message : String(err)}`, 'search_failed', { retryable: true });
      }
      if (!found) return fail(`未找到城市 ${raw}`, 'city_not_found');
      const nextCities = [...cities, found];
      saveCities(instanceId, nextCities);
      saveEditing(instanceId, false);
      let forecast;
      try {
        forecast = await fetchForecast(found);
        writeCache(cachePath(instanceId), { fetchedAt: Date.now(), city: found, forecast });
      } catch (err) {
        forecast = null;
      }
      if (!forecast) {
        const result = await loadForecast(instanceId, null, false, nextCities);
        const c = result.ok ? result.cache : { fetchedAt: Date.now(), forecast: { city: found.name, current: { temp: null, code: 0, humidity: null, wind: null }, days: [] } };
        return { ...okUi(buildUi(nextCities, c.forecast, { fetchedAt: c.fetchedAt, stale: true, notice: '已添加城市，但天气暂时无法获取' }, false)), toast: `已添加 ${found.name}`, state: { city: '' } };
      }
      return {
        ...okUi(buildUi(nextCities, forecast, { fetchedAt: Date.now(), stale: false }, false)),
        toast: `已添加 ${found.name}`,
        state: { city: '' },
      };
    }
    if (req.action === 'select') {
      const name = String(req.args?.city || '').trim();
      const target = cities.find((c) => c.name === name);
      if (!target) return fail(`未找到城市 ${name}`, 'city_not_found');
      const result = await loadForecast(instanceId, target.name, false, cities);
      if (!result.ok) return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
      return okUi(buildUi(cities, result.cache.forecast, { fetchedAt: result.cache.fetchedAt, stale: Boolean(result.stale), notice: result.stale && result.error ? `刷新失败，显示缓存：${result.error}` : '' }, false));
    }
    if (req.action === 'remove') {
      const name = String(req.args?.city || '').trim();
      const nextCities = cities.filter((c) => c.name !== name);
      if (nextCities.length === cities.length) return fail(`未找到城市 ${name}`, 'city_not_found');
      if (nextCities.length === 0) return fail('至少保留一个城市', 'last_city');
      saveCities(instanceId, nextCities);
      const result = await loadForecast(instanceId, null, false, nextCities);
      if (!result.ok) return fail(`天气获取失败：${result.error}`, 'weather_failed', { retryable: true });
      return { ...okUi(buildUi(nextCities, result.cache.forecast, { fetchedAt: result.cache.fetchedAt, stale: Boolean(result.stale) }, false)), toast: `已移除 ${name}` };
    }
    return fail(`未知操作：${String(req.action)}`, 'unknown_action');
  },
  async mcp(req) {
    if (req.tool !== 'get_weather') return fail(`未知 MCP 工具：${String(req.tool)}`, 'unknown_tool');
    const cityQuery = String(req.args?.city || '').trim();
    if (!cityQuery) return fail('缺少 city 参数', 'invalid_city');
    const days = Math.max(1, Math.min(7, Number(req.args?.days) || FORECAST_DAYS));
    const found = await searchCity(cityQuery);
    if (!found) return fail(`未找到城市 ${cityQuery}`, 'city_not_found');
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${found.latitude}&longitude=${found.longitude}`
      + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m'
      + `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=${days}`;
    const data = await httpJson(url, { timeoutMs: HTTP_TIMEOUT_MS });
    const cur = data && data.current;
    if (!cur || !Number.isFinite(Number(cur.temperature_2m))) {
      return fail('天气接口返回格式异常', 'weather_failed', { retryable: true });
    }
    const daily = data.daily || {};
    const forecastDays = (daily.time || []).map((t, i) => ({
      date: t,
      weather: weatherLabel(daily.weather_code?.[i]),
      max: daily.temperature_2m_max?.[i],
      min: daily.temperature_2m_min?.[i],
    }));
    return okResult({
      city: found.name,
      country: found.country,
      current: {
        temperature: cur.temperature_2m,
        humidity: cur.relative_humidity_2m,
        weather: weatherLabel(cur.weather_code),
        wind_kmh: cur.wind_speed_10m,
      },
      forecast: forecastDays,
    });
  },
});
