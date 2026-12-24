// AppDock 「本地项目」插件：devctl 本地多项目启动管理。
//
// 宿主每次 render / action 启动一次短进程，stdin 传入 JSON、stdout 输出一行 JSON。
// render 每次调用 `devctl list --json` 获取项目状态，action 负责刷新、启停、打开地址与查看日志；
// start / stop / restart 通过 task 后台执行并写入 pending 标记，render 读取标记显示每行进度。
// devctl 仍负责登记表（~/.devctl/config.json）、PM2 进程树与日志，本插件只做状态聚合与 UI。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const PLUGIN_ID = 'dev.projects';
const MAX_PROJECTS = 20;
const LOG_LINES = 100;
const PENDING_STALE_MS = 10 * 60 * 1000;
const LIST_TIMEOUT_MS = 8000;
const ACTION_TIMEOUT_MS = 300000;
const LOGS_TIMEOUT_MS = 8000;

function errorMessage(err) {
  return err && typeof err.message === 'string' ? err.message : String(err);
}

function dataDir() {
  const fromHost = process.env.APPDOCK_PLUGIN_DATA_DIR;
  if (fromHost && fromHost.trim()) return fromHost.trim();
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', 'plugin-data', PLUGIN_ID);
}

function safeInstance(instanceId) {
  const raw = String(instanceId || '').trim();
  if (!raw) return 'default';
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function cachePath() {
  return path.join(dataDir(), 'cache.json');
}

function pendingDir() {
  return path.join(dataDir(), 'pending');
}

function stateDir() {
  return path.join(dataDir(), 'state');
}

function uiStatePath(instanceId) {
  return path.join(stateDir(), `${safeInstance(instanceId)}.json`);
}

function pendingFile(name) {
  return path.join(pendingDir(), `${Buffer.from(name, 'utf8').toString('hex')}.json`);
}

function loadJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw new Error(`读取状态文件失败（${file}）：${err.message}`);
  }
}

function saveJsonFile(file, value) {
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } catch (err) {
    throw new Error(`写入状态文件失败（${file}）：${err.message}`);
  }
}

function loadCache() {
  const value = loadJsonFile(cachePath(), { projects: [] });
  if (!value || typeof value !== 'object' || !Array.isArray(value.projects)) {
    throw new Error(`项目缓存格式错误（${cachePath()}）：缺少 projects 数组`);
  }
  return value.projects.filter((p) => p && typeof p.name === 'string' && p.name);
}

function saveCache(projects) {
  saveJsonFile(cachePath(), { projects });
}

function loadUiState(instanceId) {
  const value = loadJsonFile(uiStatePath(instanceId), {});
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`组件界面状态格式错误（${uiStatePath(instanceId)}）`);
  }
  const logs = value.logs && typeof value.logs === 'object' && typeof value.logs.name === 'string'
    ? value.logs
    : null;
  return {
    logs: logs && Array.isArray(logs.out) && Array.isArray(logs.err)
      ? {
          name: logs.name,
          out: logs.out.filter((line) => typeof line === 'string'),
          err: logs.err.filter((line) => typeof line === 'string'),
        }
      : null,
  };
}

function saveUiState(instanceId, state) {
  saveJsonFile(uiStatePath(instanceId), { logs: state.logs || null });
}

/* ---------------- pending 标记 ---------------- */

function writePending(name, op) {
  saveJsonFile(pendingFile(name), { name, op, startedAt: Date.now() });
}

function clearPending(name) {
  try {
    fs.unlinkSync(pendingFile(name));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // 任务已结束时清理失败标记不应吞掉；记录到 stderr，stdout 只输出协议 JSON。
      process.stderr.write(`[dev.projects] 清理 pending 标记失败：${errorMessage(err)}\n`);
    }
  }
}

function readPending() {
  const dir = pendingDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return new Map();
    throw new Error(`读取进行中操作失败（${dir}）：${err.message}`);
  }
  const now = Date.now();
  const map = new Map();
  for (const fileName of names) {
    if (!fileName.endsWith('.json')) continue;
    const file = path.join(dir, fileName);
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!value || typeof value.name !== 'string' || !value.name) continue;
    const op = typeof value.op === 'string' ? value.op : '';
    if (!['start', 'stop', 'restart'].includes(op)) continue;
    const startedAt = Number(value.startedAt) || 0;
    if (now - startedAt > PENDING_STALE_MS) {
      try {
        fs.unlinkSync(file);
      } catch {
        // 过期标记清理失败不影响当前渲染。
      }
      continue;
    }
    map.set(value.name, { op, startedAt });
  }
  return map;
}

/* ---------------- devctl 调用 ---------------- */

function findInPath(names) {
  const paths = process.env.PATH || '';
  const dirs = paths.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // 继续查找下一个路径。
      }
    }
  }
  return null;
}

function resolveInvocation() {
  let cliPath;
  const explicit = process.env.DEVCTL_CLI;
  if (explicit && explicit.trim()) {
    const text = explicit.trim();
    if (!fs.existsSync(text) || !fs.statSync(text).isFile()) {
      throw new Error(`DEVCTL_CLI 指向的 devctl 不存在：${text}`);
    }
    cliPath = text;
  } else {
    const known = [
      'D:\\Self\\YunServer\\projects\\tools\\devctl\\bin\\devctl.js',
      'D:\\Self\\YunServer\\tools\\devctl\\bin\\devctl.js',
    ];
    cliPath = known.find((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
    if (!cliPath) {
      cliPath = findInPath(
        process.platform === 'win32'
          ? ['devctl.cmd', 'devctl.exe', 'devctl.bat', 'devctl']
          : ['devctl', 'devctl.sh'],
      );
    }
    if (!cliPath) {
      throw new Error('未找到 devctl：请安装 devctl，或设置环境变量 DEVCTL_CLI 指向 bin/devctl.js');
    }
  }

  const ext = path.extname(cliPath).toLowerCase();
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    return [process.execPath, [cliPath]];
  }
  if (['.cmd', '.bat'].includes(ext)) {
    return [process.env.ComSpec || 'cmd.exe', ['/C', cliPath]];
  }
  return [cliPath, []];
}

function valueError(value) {
  if (!value || value.ok !== false) return null;
  if (typeof value.error === 'string' && value.error.trim()) return value.error;
  if (Array.isArray(value.failed) && value.failed.length) {
    const messages = value.failed
      .map((item) => {
        if (!item || typeof item.name !== 'string' || typeof item.error !== 'string') return null;
        return `${item.name}：${item.error}`;
      })
      .filter(Boolean);
    if (messages.length) return messages.join('；');
  }
  return 'devctl 返回失败';
}

function runDevctl(args, timeoutMs) {
  const [program, baseArgs] = resolveInvocation();
  const fullArgs = [...baseArgs, ...args, '--json'];
  const res = spawnSync(program, fullArgs, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: process.env,
  });
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      throw new Error(`devctl 执行超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(`无法启动 devctl 子进程：${res.error.message}`);
  }
  const stdout = String(res.stdout || '').trim();
  const stderr = String(res.stderr || '').trim();
  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }
  if (parsed) {
    const err = valueError(parsed);
    if (err) throw new Error(err);
    if (res.status !== 0) {
      throw new Error(stderr || `devctl 退出码 ${res.status == null ? -1 : res.status}`);
    }
    return parsed;
  }
  if (stderr) throw new Error(stderr);
  if (res.status !== 0) {
    throw new Error(`devctl 执行失败（退出码 ${res.status == null ? -1 : res.status}）`);
  }
  throw new Error(`devctl 没有返回合法 JSON：${stdout.slice(0, 160)}`);
}

function parseProjects(value) {
  if (!value || !Array.isArray(value.projects)) {
    throw new Error('devctl list 返回格式错误：缺少 projects 数组');
  }
  const projects = [];
  for (const item of value.projects) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) {
      throw new Error('devctl list 返回的项目缺少 name');
    }
    const portNumber = Number(item.port);
    projects.push({
      name: item.name,
      dir: typeof item.dir === 'string' ? item.dir : '',
      cmd: typeof item.cmd === 'string' ? item.cmd : '',
      port: Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? portNumber : null,
      url: typeof item.url === 'string' && item.url.trim() ? item.url : null,
      status: typeof item.status === 'string' && item.status ? item.status : 'unknown',
      managed: item.managed === true,
      ready: typeof item.ready === 'boolean' ? item.ready : null,
      pid: Number.isInteger(Number(item.pid)) && Number(item.pid) > 0 ? Number(item.pid) : null,
      uptimeMs: Number.isFinite(Number(item.uptimeMs)) && Number(item.uptimeMs) >= 0 ? Number(item.uptimeMs) : null,
      restarts: Number.isFinite(Number(item.restarts)) && Number(item.restarts) >= 0 ? Math.floor(Number(item.restarts)) : null,
      logOut: typeof item.logOut === 'string' ? item.logOut : null,
      logErr: typeof item.logErr === 'string' ? item.logErr : null,
    });
  }
  return projects;
}

function devctlList() {
  return parseProjects(runDevctl(['list'], LIST_TIMEOUT_MS));
}

function arrayContainsName(value, key, name) {
  const items = Array.isArray(value[key]) ? value[key] : [];
  return items.some((item) => item === name || (item && item.name === name));
}

function parseActionResult(op, name, value) {
  if (op === 'start') {
    if (arrayContainsName(value, 'started', name)) return `已启动 ${name}`;
    if (arrayContainsName(value, 'alreadyRunning', name)) return `${name} 已在运行`;
    throw new Error('devctl 返回结果缺少启动状态');
  }
  if (op === 'stop') {
    if (arrayContainsName(value, 'stopped', name)) return `已停止 ${name}`;
    if (Array.isArray(value.skipped)) {
      const entry = value.skipped.find((item) => item && item.name === name);
      if (entry) {
        const reason = typeof entry.reason === 'string' && entry.reason ? entry.reason : '已跳过';
        return `${name}：${reason}`;
      }
    }
    throw new Error('devctl 返回结果缺少停止状态');
  }
  if (op === 'restart') {
    if (arrayContainsName(value, 'restarted', name)) return `已重启 ${name}`;
    throw new Error('devctl 返回结果缺少重启状态');
  }
  throw new Error(`未知操作：${op}`);
}

function devctlAction(name, op) {
  const value = runDevctl([op, name], ACTION_TIMEOUT_MS);
  return parseActionResult(op, name, value);
}

function devctlLogs(name) {
  const value = runDevctl(['logs', name, '-n', String(LOG_LINES)], LOGS_TIMEOUT_MS);
  const read = (key) => {
    if (!Array.isArray(value[key])) {
      throw new Error(`devctl logs 返回格式错误：缺少 ${key} 数组`);
    }
    return value[key].map((line) => (typeof line === 'string' ? line : String(line ?? '')));
  };
  return { out: read('out'), err: read('err') };
}

function openExternal(url) {
  const text = String(url || '').trim();
  if (!/^https?:\/\//i.test(text)) {
    throw new Error('只允许打开 http / https 链接');
  }
  const program = process.platform === 'win32'
    ? 'rundll32.exe'
    : process.platform === 'darwin'
      ? 'open'
      : 'xdg-open';
  const args = process.platform === 'win32'
    ? ['url.dll,FileProtocolHandler', text]
    : [text];
  try {
    const child = spawn(program, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch (err) {
    throw new Error(`无法打开浏览器：${errorMessage(err)}`);
  }
}

/* ---------------- UI 渲染 ---------------- */

function formatUptime(ms) {
  const secs = Math.floor(Number(ms || 0) / 1000);
  if (secs < 60) return `运行 ${Math.max(1, secs)} 秒`;
  if (secs < 3600) return `运行 ${Math.floor(secs / 60)} 分钟`;
  if (secs < 86400) return `运行 ${Math.floor(secs / 3600)} 小时`;
  return `运行 ${Math.floor(secs / 86400)} 天`;
}

function statusInfo(project, pending) {
  if (pending) {
    const labels = { start: '启动中…', stop: '停止中…', restart: '重启中…' };
    return [labels[pending.op] || '处理中…', 'warn'];
  }
  switch (project.status) {
    case 'online':
      return project.ready === false ? ['在线 · 未就绪', 'warn'] : ['在线', 'ok'];
    case 'stopped':
      return ['已停止', 'muted'];
    case 'errored':
      return ['异常', 'danger'];
    case 'launching':
      return ['启动中', 'warn'];
    case 'stopping':
      return ['停止中', 'warn'];
    case 'waiting restart':
    case 'waiting_restart':
      return ['等待重启', 'warn'];
    default:
      return [project.status || '未知', 'default'];
  }
}

function operationLabel(op) {
  return op === 'start' ? '启动' : op === 'stop' ? '停止' : op === 'restart' ? '重启' : op;
}

function iconButton(key, label, icon, action, args, disabled, tone = 'default') {
  return {
    type: 'button',
    key,
    label,
    icon,
    iconOnly: true,
    tone,
    disabled: Boolean(disabled),
    action,
    args,
  };
}

function primaryButton(project, pending) {
  const name = project.name;
  if (pending) {
    return {
      type: 'button',
      key: `toggle-${name}`,
      label: statusInfo(project, pending)[0],
      icon: 'refresh',
      tone: 'warn',
      disabled: true,
      action: 'toggle',
      args: { name, op: pending.op },
    };
  }
  if (project.status === 'online') {
    return {
      type: 'button',
      key: `toggle-${name}`,
      label: '停止',
      icon: 'stop',
      tone: 'danger',
      action: 'toggle',
      args: { name, op: 'stop' },
    };
  }
  return {
    type: 'button',
    key: `toggle-${name}`,
    label: '启动',
    icon: 'play',
    tone: 'accent',
    action: 'toggle',
    args: { name, op: 'start' },
  };
}

function projectRow(project, pending) {
  const [statusText, statusTone] = statusInfo(project, pending);
  let meta = project.port != null
    ? `端口 ${project.port}`
    : project.cmd.trim()
      ? project.cmd
      : project.dir;
  if (project.status === 'online' && project.uptimeMs != null) {
    meta += ` · ${formatUptime(project.uptimeMs)}`;
  }
  if (project.restarts != null && project.restarts > 0) {
    meta += ` · 重启 ${project.restarts} 次`;
  }
  const busy = Boolean(pending);
  const name = project.name;
  return {
    type: 'row',
    height: 62,
    padX: 10,
    gap: 7,
    align: 'center',
    surface: 'card',
    radius: 10,
    children: [
      {
        type: 'col',
        grow: true,
        gap: 3,
        children: [
          {
            type: 'text',
            text: name,
            size: 'body',
            tone: 'default',
            truncate: true,
          },
          {
            type: 'row',
            gap: 4,
            align: 'center',
            children: [
              { type: 'text', text: '●', size: 'micro', tone: statusTone },
              { type: 'text', text: statusText, size: 'micro', tone: statusTone },
              {
                type: 'text',
                text: ` · ${meta}`,
                size: 'micro',
                tone: 'muted',
                grow: true,
                truncate: true,
              },
            ],
          },
        ],
      },
      primaryButton(project, pending),
      iconButton(
        `restart-${name}`,
        `重启 ${name}`,
        'refresh',
        'toggle',
        { name, op: 'restart' },
        busy,
      ),
      iconButton(
        `open-${name}`,
        `打开 ${name}`,
        'arrow-right',
        'open',
        { name, url: project.url || '' },
        !project.url,
      ),
      iconButton(
        `logs-${name}`,
        `查看 ${name} 日志`,
        'note',
        'openLogs',
        { name },
        !project.managed || busy,
      ),
    ],
  };
}

function errorState(message) {
  return {
    type: 'col',
    grow: true,
    align: 'center',
    justify: 'center',
    gap: 4,
    children: [
      { type: 'icon', name: 'shield', size: 16, tone: 'danger' },
      { type: 'text', text: '无法读取本地项目', size: 'body', tone: 'default' },
      { type: 'text', text: String(message || '').slice(0, 600), size: 'micro', tone: 'muted', wrap: true },
      {
        type: 'button',
        key: 'retry',
        label: '重新读取',
        icon: 'refresh',
        tone: 'default',
        action: 'refresh',
        args: {},
      },
    ],
  };
}

function emptyState() {
  return {
    type: 'col',
    grow: true,
    align: 'center',
    justify: 'center',
    gap: 6,
    children: [
      { type: 'icon', name: 'terminal', size: 20, tone: 'muted' },
      { type: 'text', text: '还没有登记项目', size: 'body', tone: 'default' },
      {
        type: 'button',
        key: 'refresh-empty',
        label: '刷新本地项目',
        icon: 'refresh',
        tone: 'default',
        action: 'refresh',
        args: {},
      },
    ],
  };
}

function renderLogsDialog(logs) {
  if (!logs) return null;
  const out = logs.out.slice(-LOG_LINES);
  const err = logs.err.slice(-LOG_LINES);
  const lineNode = (line, tone = 'default') => ({
    type: 'text',
    text: String(line).slice(0, 600),
    size: 'micro',
    tone,
    mono: true,
    wrap: true,
  });
  const content = [
    { type: 'text', text: '标准输出 OUT', size: 'micro', tone: 'muted' },
    ...(out.length ? out.map((line) => lineNode(line, 'default')) : [{ type: 'text', text: '（无标准输出）', size: 'micro', tone: 'muted' }]),
    { type: 'text', text: '错误输出 ERR', size: 'micro', tone: 'danger' },
    ...(err.length ? err.map((line) => lineNode(line, 'danger')) : [{ type: 'text', text: '（无错误输出）', size: 'micro', tone: 'muted' }]),
  ];
  return {
    type: 'dialog',
    key: 'dev-logs',
    title: `${logs.name} · 日志`,
    icon: 'note',
    tone: 'default',
    width: 720,
    dismissAction: 'closeLogs',
    dismissArgs: {},
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          {
            type: 'text',
            text: `最近 ${LOG_LINES} 行标准输出与错误输出（实际 ${out.length + err.length} 行）`,
            size: 'small',
            tone: 'muted',
            grow: true,
            truncate: true,
          },
          {
            type: 'button',
            key: 'logs-refresh',
            label: '刷新',
            icon: 'refresh',
            tone: 'default',
            action: 'refreshLogs',
            args: { name: logs.name },
          },
        ],
      },
      {
        type: 'col',
        height: 360,
        scroll: true,
        surface: 'muted',
        radius: 8,
        padX: 10,
        padY: 8,
        gap: 2,
        children: content,
      },
    ],
  };
}

function renderUi(instanceId, projects, pending, loadError, uiState) {
  const online = projects.filter((project) => project.status === 'online').length;
  const showError = Boolean(loadError) && projects.length === 0;
  const summary = showError
    ? '读取失败'
    : projects.length
      ? `${projects.length} 个项目 · ${online} 个在线`
      : '还没有项目';

  const header = {
    type: 'row',
    gap: 8,
    align: 'center',
    children: [
      {
        type: 'text',
        text: summary,
        size: 'micro',
        tone: 'muted',
        grow: true,
        truncate: true,
      },
      iconButton('dev-refresh', '刷新本地项目', 'refresh', 'refresh', {}, false),
    ],
  };

  let body;
  if (projects.length === 0) {
    body = showError ? errorState(loadError) : emptyState();
  } else {
    const rows = projects.slice(0, MAX_PROJECTS).map((project) => projectRow(project, pending.get(project.name) || null));
    const listChildren = [];
    if (loadError) {
      listChildren.push({
        type: 'row',
        surface: 'muted',
        radius: 8,
        padX: 8,
        padY: 5,
        gap: 6,
        align: 'center',
        children: [
          { type: 'icon', name: 'info', size: 12, tone: 'warn' },
          {
            type: 'text',
            text: `刷新失败：${loadError}（显示上次结果）`,
            size: 'micro',
            tone: 'warn',
            wrap: true,
            maxLines: 2,
            grow: true,
          },
        ],
      });
    }
    listChildren.push({
      type: 'col',
      grow: true,
      scroll: true,
      gap: 6,
      children: rows.length ? rows : [{ type: 'spacer' }],
    });
    if (projects.length > MAX_PROJECTS) {
      listChildren.push({
        type: 'text',
        text: `仅显示前 ${MAX_PROJECTS} 个项目，共 ${projects.length} 个项目`,
        size: 'micro',
        tone: 'muted',
        truncate: true,
      });
    }
    body = {
      type: 'col',
      grow: true,
      gap: 6,
      children: listChildren,
    };
  }

  const children = [header, body];
  const dialog = renderLogsDialog(uiState.logs);
  if (dialog) children.push(dialog);
  return { type: 'col', gap: 6, grow: true, children };
}

/* ---------------- render / action / task ---------------- */

function refreshRender(instanceId) {
  let projects;
  let loadError = null;
  try {
    projects = devctlList();
    saveCache(projects);
  } catch (err) {
    loadError = errorMessage(err);
    projects = loadCache();
  }
  return renderUi(instanceId, projects, readPending(), loadError, loadUiState(instanceId));
}

function cachedRender(instanceId) {
  let projects = loadCache();
  let loadError = null;
  if (projects.length === 0) {
    try {
      projects = devctlList();
      saveCache(projects);
    } catch (err) {
      loadError = errorMessage(err);
    }
  }
  return renderUi(instanceId, projects, readPending(), loadError, loadUiState(instanceId));
}

function handleRender(request) {
  const instanceId = request.instanceId || 'default';
  return { ok: true, ui: refreshRender(instanceId) };
}

function startOperation(instanceId, args) {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  const op = typeof args.op === 'string' ? args.op : '';
  if (!name) throw new Error('缺少项目名称');
  if (!['start', 'stop', 'restart'].includes(op)) {
    throw new Error(`未知操作：${op || '(空)'}`);
  }
  if (readPending().has(name)) {
    throw new Error(`${name} 正在执行其他操作`);
  }
  writePending(name, op);
  return {
    ok: true,
    ui: cachedRender(instanceId),
    task: {
      title: `${operationLabel(op)} ${name}`,
      subtitle: 'devctl 本地项目操作',
      action: 'run-op',
      args: { name, op },
      cancelable: false,
    },
  };
}

function readLogs(name) {
  if (!name) throw new Error('缺少项目名称');
  const logs = devctlLogs(name);
  return {
    name,
    out: logs.out,
    err: logs.err,
  };
}

function handleAction(request) {
  const instanceId = request.instanceId || 'default';
  const action = request.action || '';
  const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args)
    ? request.args
    : {};
  try {
    switch (action) {
      case 'refresh':
        return { ok: true, ui: refreshRender(instanceId) };
      case 'toggle':
        return startOperation(instanceId, args);
      case 'open':
        openExternal(args.url);
        return { ok: true, ui: cachedRender(instanceId) };
      case 'openLogs':
      case 'refreshLogs': {
        const logs = readLogs(typeof args.name === 'string' ? args.name.trim() : '');
        const state = loadUiState(instanceId);
        state.logs = logs;
        saveUiState(instanceId, state);
        return { ok: true, ui: cachedRender(instanceId) };
      }
      case 'closeLogs': {
        const state = loadUiState(instanceId);
        state.logs = null;
        saveUiState(instanceId, state);
        return { ok: true, ui: cachedRender(instanceId) };
      }
      default:
        return { ok: false, error: `未知 action：${action || '(空)'}` };
    }
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function handleTask(request) {
  if (request.action !== 'run-op') {
    console.log(JSON.stringify({ event: 'error', error: `未知任务 action：${request.action || '(空)'}` }));
    return;
  }
  const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args)
    ? request.args
    : {};
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  const op = typeof args.op === 'string' ? args.op : '';
  try {
    if (!name) throw new Error('缺少项目名称');
    if (!['start', 'stop', 'restart'].includes(op)) {
      throw new Error(`未知操作：${op || '(空)'}`);
    }
    const message = devctlAction(name, op);
    clearPending(name);
    console.log(JSON.stringify({ event: 'done', message, toast: message }));
  } catch (err) {
    if (name) clearPending(name);
    console.log(JSON.stringify({ event: 'error', error: errorMessage(err) }));
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const lines = raw.split(/\r?\n/).filter((line) => line.trim());
let request;
try {
  request = JSON.parse(lines[lines.length - 1] || '{}');
} catch (err) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: `请求不是合法 JSON：${err.message}` })}\n`);
  process.exit(0);
}

let response;
if (request && request.method === 'render') {
  try {
    response = handleRender(request);
  } catch (err) {
    response = { ok: false, error: errorMessage(err) };
  }
} else if (request && request.method === 'action') {
  response = handleAction(request);
} else if (request && request.method === 'task') {
  handleTask(request);
  response = null;
} else {
  response = { ok: false, error: `不支持的方法：${request && request.method}` };
}
if (response) {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}
