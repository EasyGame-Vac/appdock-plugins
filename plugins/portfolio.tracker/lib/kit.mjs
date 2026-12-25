// AppDock 插件公共工具层（单源真值；通过 `node plugins/_shared/sync.mjs` 同步到各插件的 `lib/kit.mjs`）
// 设计原则：
// 1. 零第三方依赖，仅使用 Node.js 内置模块与全局 fetch。
// 2. 每个插件保持目录独立，不跨目录引用；同步脚本把本文件复制到各插件 `lib/kit.mjs`。
// 3. 失败明确返回 `{ ok: false, error, code, retryable, details }`，不把失败伪装成 0 或空数据。

import fs from 'node:fs';
import path from 'node:path';

export const MAX_ERROR_LEN = 200;

export class PluginError extends Error {
  constructor(message, code = 'plugin_error', { retryable = false, details = undefined } = {}) {
    super(String(message || '未知错误'));
    this.name = 'PluginError';
    this.code = sanitizeCode(code);
    this.retryable = Boolean(retryable);
    this.details = details;
  }
}

export function sanitizeCode(raw) {
  const cleaned = String(raw || 'plugin_error')
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 64);
  return cleaned || 'plugin_error';
}

export function errorText(err, maxLen = MAX_ERROR_LEN) {
  const message = err && typeof err.message === 'string' ? err.message : String(err ?? '未知错误');
  return message.length > maxLen ? `${message.slice(0, maxLen - 1)}…` : message;
}

export function fail(error, code = 'plugin_error', { retryable = false, details = undefined } = {}) {
  const out = {
    ok: false,
    error: errorText(error instanceof Error ? error : new Error(String(error))),
    code: sanitizeCode(code),
    retryable: Boolean(retryable),
  };
  if (details !== undefined) out.details = details;
  return out;
}

export function failFromError(err, fallbackCode = 'internal') {
  if (err instanceof PluginError) {
    return fail(err.message, err.code, { retryable: err.retryable, details: err.details });
  }
  return fail(errorText(err), fallbackCode, { retryable: false });
}

export function okUi(ui, extra = {}) {
  return { ok: true, ui, ...extra };
}

export function okResult(result) {
  return { ok: true, result };
}

export function pluginDataDir(pluginId) {
  const fromHost = process.env.APPDOCK_PLUGIN_DATA_DIR;
  const dir = fromHost && fromHost.trim()
    ? fromHost.trim()
    : path.join(process.env.APPDATA || process.env.LOCALAPPDATA || process.cwd(), 'AppDock', 'plugin-data', pluginId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeId(raw, fallback = 'default', maxLen = 80) {
  const cleaned = String(raw || '').trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, maxLen);
  return cleaned || fallback;
}

export function instanceDataDir(pluginId, instanceId) {
  const dir = path.join(pluginDataDir(pluginId), 'instances', safeId(instanceId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonFile(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function loadSettings(pluginId, defaults = {}) {
  const file = path.join(pluginDataDir(pluginId), 'settings.json');
  const saved = readJsonFile(file, null);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return { ...defaults };
  }
  return { ...defaults, ...saved };
}

export function saveSettings(pluginId, settings) {
  const file = path.join(pluginDataDir(pluginId), 'settings.json');
  writeJsonAtomic(file, settings);
  return settings;
}

export function readCache(file, ttlMs) {
  const entry = readJsonFile(file, null);
  if (!entry || typeof entry !== 'object' || !('data' in entry)) return null;
  const fetchedAt = Number(entry.fetchedAt);
  const fresh = Number.isFinite(fetchedAt) && Number.isFinite(ttlMs) && Date.now() - fetchedAt < ttlMs;
  return { data: entry.data, fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : 0, fresh };
}

export function writeCache(file, data, fetchedAt = Date.now()) {
  const payload = { fetchedAt, data };
  writeJsonAtomic(file, payload);
  return payload;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 统一 HTTP 请求封装：超时、指数退避重试与错误分类（network / timeout / rate_limit / http / invalid_json）。
 */
export async function httpRequest(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = 6000,
    retries = 1,
    retryDelayMs = 350,
    responseType = 'json',
  } = options;

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let resp;
    try {
      resp = await fetch(url, {
        method,
        headers: {
          Accept: responseType === 'json' ? 'application/json' : '*/*',
          'User-Agent': 'AppDock-Plugin/1.0',
          ...headers,
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      lastErr = new PluginError(
        `${isTimeout ? '请求超时' : '网络请求失败'}：${errorText(err, 120)}`,
        isTimeout ? 'timeout' : 'network',
        { retryable: true, details: { url: String(url), attempt: attempt + 1 } }
      );
      if (attempt < retries) {
        await sleep(retryDelayMs * (2 ** attempt));
        continue;
      }
      throw lastErr;
    }

    if (!resp.ok) {
      const status = resp.status;
      const isRateLimit = status === 429;
      const retryable = isRateLimit || status >= 500 || status === 408;
      lastErr = new PluginError(
        `HTTP ${status}${isRateLimit ? '（请求过于频繁/限流）' : ''}`,
        isRateLimit ? 'rate_limit' : `http_${status}`,
        { retryable, details: { url: String(url), status } }
      );
      if (retryable && attempt < retries) {
        await sleep(retryDelayMs * (2 ** attempt));
        continue;
      }
      throw lastErr;
    }

    if (responseType === 'text') {
      return resp.text();
    }
    try {
      return await resp.json();
    } catch {
      throw new PluginError('响应不是有效 JSON', 'invalid_json', {
        retryable: false,
        details: { url: String(url) },
      });
    }
  }
  throw lastErr || new PluginError('请求失败', 'network', { retryable: true });
}

export async function httpJson(url, options = {}) {
  return httpRequest(url, { ...options, responseType: 'json' });
}

export async function httpText(url, options = {}) {
  return httpRequest(url, { ...options, responseType: 'text' });
}

export function formatRelativeTime(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const diff = Math.max(0, Math.round((now - ms) / 1000));
  if (diff < 5) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatCompactNumber(value, prefix = '') {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const units = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [base, suffix] of units) {
    if (abs >= base) return `${prefix}${(value / base).toFixed(2)}${suffix}`;
  }
  return `${prefix}${value.toFixed(2)}`;
}

export function formatPrice(value) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8;
  const [intPart, fracPart] = value.toFixed(digits).split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (!fracPart) return grouped;
  const trimmed = fracPart.replace(/0+$/, '');
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

export function formatPercent(value, showSign = true) {
  if (!Number.isFinite(value)) return '—';
  const sign = showSign && value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function changeTone(value) {
  if (!Number.isFinite(value) || value === 0) return 'muted';
  return value > 0 ? 'ok' : 'danger';
}

const SPARK_BLOCKS = '▁▂▃▄▅▆▇█';

/** 把数值序列压缩成等宽 Unicode 字符迷你趋势条。 */
export function buildSparkline(values, maxPoints = 20) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite);
  if (nums.length < 2) return '';
  let sampled = nums;
  if (nums.length > maxPoints) {
    sampled = [];
    for (let i = 0; i < maxPoints; i += 1) {
      const idx = Math.round((i / (maxPoints - 1)) * (nums.length - 1));
      sampled.push(nums[idx]);
    }
  }
  const min = Math.min(...sampled);
  const max = Math.max(...sampled);
  const span = max - min;
  if (span <= 0) return SPARK_BLOCKS[3].repeat(sampled.length);
  return sampled
    .map((v) => {
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.max(0, Math.round(((v - min) / span) * (SPARK_BLOCKS.length - 1))));
      return SPARK_BLOCKS[idx];
    })
    .join('');
}

export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new PluginError('缺少请求 JSON', 'invalid_request');
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('根节点必须是对象');
    }
    return parsed;
  } catch (err) {
    throw new PluginError(`请求 JSON 非法：${errorText(err, 120)}`, 'invalid_request');
  }
}

export function emitJson(payload) {
  process.stdout.write(JSON.stringify(payload));
}

export function emitTaskEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/**
 * 标准插件主入口：自动分发 render / action / task / mcp 并捕获未处理异常。
 */
export async function runPlugin({ pluginId, render, action, task, mcp }) {
  let req;
  try {
    req = await readStdinJson();
  } catch (err) {
    emitJson(failFromError(err, 'invalid_request'));
    return;
  }

  try {
    if (req.method === 'task') {
      if (typeof task !== 'function') {
        emitTaskEvent({ event: 'error', error: '插件未实现 task 方法', code: 'unsupported_method', retryable: false });
        process.exitCode = 1;
        return;
      }
      await task(req, { emit: emitTaskEvent });
      return;
    }

    let response;
    if (req.method === 'render' && typeof render === 'function') {
      response = await render(req);
    } else if (req.method === 'action' && typeof action === 'function') {
      response = await action(req);
    } else if (req.method === 'mcp' && typeof mcp === 'function') {
      response = await mcp(req);
    } else {
      response = fail(`不支持的调用方法：${String(req.method)}`, 'unsupported_method');
    }
    emitJson(response);
  } catch (err) {
    process.stderr.write(`${pluginId} unexpected error: ${err && err.stack ? err.stack : String(err)}\n`);
    if (req.method === 'task') {
      emitTaskEvent({
        event: 'error',
        error: errorText(err),
        code: err instanceof PluginError ? err.code : 'internal',
        retryable: err instanceof PluginError ? err.retryable : false,
      });
      process.exitCode = 1;
    } else {
      emitJson(failFromError(err, 'internal'));
    }
  }
}

export function clampText(text, maxChars = 4000) {
  const s = String(text ?? '');
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s;
}

export function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => {
      const cp = Number(num);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    });
}
