// AppDock 「Git 项目」插件：类似 GitHub Desktop 的本地 Git 仓库管理。
//
// 协议：每次 render / action 由宿主启动一次短进程，stdin 传入 JSON，stdout 输出一份 JSON。
// 输入框内容通过 request.state 传入，action 可用响应的 state 字段清空/更新宿主输入框。
// 插件自身配置保存在 APPDOCK_PLUGIN_DATA_DIR（宿主提供）或 %APPDATA%\AppDock\plugin-data\git.projects。
// 文件勾选采用 GitHub Desktop 模型：仅把「是否包含在本次提交」记录在插件配置里，不改 Git index；
// 提交时由宿主清空 index、按勾选文件重建 index 再 commit（冲突文件仍通过「标记已解决」写入 index）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const PLUGIN_ID = 'git.projects';
const MAX_FILES_PER_SECTION = 12;
const MAX_FILES_SHOWN = 40;
const MAX_BRANCHES_SHOWN = 8;
const MAX_HISTORY_SHOWN = 6;
const DIFF_MAX_LINES = 80;

/* ---------------- 配置持久化 ---------------- */

function dataDir() {
  const fromHost = process.env.APPDOCK_PLUGIN_DATA_DIR;
  if (fromHost && fromHost.trim()) return fromHost.trim();
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', 'plugin-data', PLUGIN_ID);
}

function configPath() {
  return path.join(dataDir(), 'config.json');
}

function cachePath() {
  return path.join(dataDir(), 'cache.json');
}

function loadCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        repos: parsed.repos && typeof parsed.repos === 'object' ? parsed.repos : {},
        branches: parsed.branches && typeof parsed.branches === 'object' ? parsed.branches : {},
        history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
        remotes: parsed.remotes && typeof parsed.remotes === 'object' ? parsed.remotes : {},
        diffs: parsed.diffs && typeof parsed.diffs === 'object' ? parsed.diffs : {},
        commitDiffs: parsed.commitDiffs && typeof parsed.commitDiffs === 'object' ? parsed.commitDiffs : {},
      };
    }
  } catch {
    // 缓存只用于加速界面切换，缺失或损坏时回退到实时读取 git。
  }
  return { repos: {}, branches: {}, history: {}, remotes: {}, diffs: {}, commitDiffs: {} };
}

function saveCache(cache) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(cache), 'utf8');
  } catch {
    // 缓存写入失败不影响功能，后续操作会继续实时读取 git。
  }
}

function defaultConfig() {
  return {
    repos: [],
    active: null,
    selectedFile: null,
    selectedCommit: null,
    excluded: {},
    showAdd: false,
    addMode: 'existing',
    confirmRemove: null,
    tab: 'changes',
    filePage: 0,
    branchPage: 0,
    historyPage: 0,
  };
}

const PAGES = ['changes', 'history', 'branches'];
const ADD_MODES = ['existing', 'init', 'clone'];

function loadConfig() {
  const file = configPath();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return defaultConfig();
    throw new Error(`读取插件配置失败（${file}）：${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`插件配置不是合法 JSON（${file}）：${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`插件配置格式错误（${file}）：顶层必须是对象`);
  }
  const cfg = defaultConfig();
  if (Array.isArray(parsed.repos)) {
    cfg.repos = parsed.repos
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => normalizePath(p));
    cfg.repos = cfg.repos.filter((p, idx) => cfg.repos.findIndex((q) => samePath(q, p)) === idx);
  }
  cfg.active = typeof parsed.active === 'string' && parsed.active.trim() ? normalizePath(parsed.active) : null;
  cfg.selectedFile = typeof parsed.selectedFile === 'string' && parsed.selectedFile ? parsed.selectedFile : null;
  cfg.selectedCommit = typeof parsed.selectedCommit === 'string' && parsed.selectedCommit ? parsed.selectedCommit : null;
  cfg.excluded = {};
  if (parsed.excluded && typeof parsed.excluded === 'object' && !Array.isArray(parsed.excluded)) {
    const repoKeys = new Set(cfg.repos.map(pathKey));
    for (const [key, list] of Object.entries(parsed.excluded)) {
      if (!repoKeys.has(key) || !Array.isArray(list)) continue;
      const unique = list.filter((p, idx) => typeof p === 'string' && p && list.indexOf(p) === idx);
      if (unique.length) cfg.excluded[key] = unique;
    }
  }
  cfg.showAdd = parsed.showAdd === true;
  cfg.addMode = ADD_MODES.includes(parsed.addMode) ? parsed.addMode : 'existing';
  cfg.confirmRemove = typeof parsed.confirmRemove === 'string' && parsed.confirmRemove.trim()
    ? normalizePath(parsed.confirmRemove)
    : null;
  cfg.tab = PAGES.includes(parsed.tab) ? parsed.tab : 'changes';
  for (const key of ['filePage', 'branchPage', 'historyPage']) {
    const value = parsed[key];
    cfg[key] = Number.isInteger(value) && value >= 0 ? value : 0;
  }
  return cfg;
}

function saveConfig(cfg) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

function normalizePath(p) {
  let s = String(p).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  const resolved = path.resolve(s);
  try {
    // 统一短路径 / 符号链接 / 盘符大小写，避免同一仓库被当成两个路径。
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function pathKey(p) {
  let n;
  try {
    n = fs.realpathSync.native(p);
  } catch {
    n = path.normalize(p);
  }
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

function resolveActive(cfg) {
  if (!cfg.repos.length) return null;
  if (cfg.active) {
    const hit = cfg.repos.find((r) => samePath(r, cfg.active));
    if (hit) return hit;
  }
  return cfg.repos[0];
}

/* ---------------- Git 命令封装 ---------------- */

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };
}

function cleanGitError(message) {
  const text = String(message || '').trim();
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.join('；').slice(0, 600);
}

function friendlyGitError(message) {
  const raw = cleanGitError(message);
  const lower = raw.toLowerCase();
  if (
    lower.includes('author identity unknown')
    || lower.includes('please tell me who you are')
    || lower.includes('unable to auto-detect email')
  ) {
    return 'Git 提交身份未配置：请先在终端执行 git config user.name 与 git config user.email 后重试。';
  }
  if (
    lower.includes('authentication failed')
    || lower.includes('could not read username')
    || lower.includes('could not read password')
    || lower.includes('terminal prompts disabled')
    || lower.includes('permission denied')
    || lower.includes('publickey')
  ) {
    return 'Git 认证失败：请先在系统终端完成该仓库的账号或 SSH 配置（AppDock 不保存凭据）。';
  }
  if (
    lower.includes('non-fast-forward')
    || lower.includes('fetch first')
    || lower.includes('not possible to fast-forward')
    || lower.includes('diverging branches')
    || (lower.includes('rejected') && lower.includes('push'))
  ) {
    return '远程有本地没有的新提交，且历史已分叉：请先拉取合并后再推送。';
  }
  if (
    lower.includes('your local changes')
    || lower.includes('would be overwritten')
    || lower.includes('please commit your changes')
    || lower.includes('stash them')
  ) {
    return '当前分支有未提交的修改：请先提交或暂存后再切换分支或拉取。';
  }
  if (
    lower.includes('could not resolve host')
    || lower.includes('failed to connect')
    || lower.includes('connection timed out')
    || lower.includes('unable to access')
    || lower.includes('network is unreachable')
  ) {
    return '无法连接远程仓库：请检查网络或代理设置后重试。';
  }
  if (lower.includes('index.lock') || lower.includes('another git process')) {
    return 'Git 仓库正被另一个 Git 操作占用，请稍后重试。';
  }
  if (lower.includes('not a git repository')) {
    return '该目录不是 Git 仓库。';
  }
  return raw || 'Git 操作失败';
}

function git(cwd, args, opts = {}) {
  const timeout = opts.timeout ?? 15000;
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    env: gitEnv(),
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      throw new Error('未找到 git 命令，请先安装 Git 并加入 PATH');
    }
    if (res.error.code === 'ETIMEDOUT') {
      const subcommand = args[0] === '-c' ? (args[2] || '') : (args[0] || '');
      throw new Error(`git ${subcommand} 执行超时（${Math.round(timeout / 1000)} 秒）：请检查网络、凭据或仓库大小后重试`);
    }
    throw new Error(`执行 git 失败：${res.error.message}`);
  }
  if (res.status !== 0 && !opts.allowFail) {
    const text = (res.stderr || '').trim() || (res.stdout || '').trim() || `退出码 ${res.status}`;
    throw new Error(friendlyGitError(text));
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function gitProbe(cwd, args, opts = {}) {
  try {
    return git(cwd, args, { ...opts, allowFail: true });
  } catch (err) {
    return { ok: false, status: -1, stdout: '', stderr: '', error: err.message };
  }
}

function getRemotes(repo) {
  const res = gitProbe(repo, ['remote'], { timeout: 8000 });
  if (!res.ok) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/* ---------------- 状态解析 ---------------- */

function parseStatus(raw) {
  const parts = raw.split('\0');
  const branch = {
    oid: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
  };
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i];
    if (!rec) continue;
    if (rec.startsWith('# branch.oid ')) {
      branch.oid = rec.slice('# branch.oid '.length).trim();
      branch.unborn = branch.oid === '(initial)';
    } else if (rec.startsWith('# branch.head ')) {
      const v = rec.slice('# branch.head '.length).trim();
      if (v === '(detached)') branch.detached = true;
      else branch.head = v;
    } else if (rec.startsWith('# branch.upstream ')) {
      branch.upstream = rec.slice('# branch.upstream '.length).trim();
    } else if (rec.startsWith('# branch.ab ')) {
      const m = rec.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        branch.ahead = Number.parseInt(m[1], 10);
        branch.behind = Number.parseInt(m[2], 10);
      }
    } else if (rec.startsWith('1 ')) {
      const sp = rec.slice(2).split(' ');
      const xy = sp[0] || '..';
      const filePath = sp.slice(7).join(' ');
      entries.push({
        path: filePath,
        origPath: null,
        xy,
        staged: xy[0] || '.',
        worktree: xy[1] || '.',
        untracked: false,
        unmerged: false,
      });
    } else if (rec.startsWith('2 ')) {
      const sp = rec.slice(2).split(' ');
      const xy = sp[0] || '..';
      const filePath = sp.slice(8).join(' ');
      const origPath = parts[i + 1] || null;
      i += 1;
      entries.push({
        path: filePath,
        origPath,
        xy,
        staged: xy[0] || '.',
        worktree: xy[1] || '.',
        untracked: false,
        unmerged: false,
      });
    } else if (rec.startsWith('u ')) {
      const sp = rec.slice(2).split(' ');
      const xy = sp[0] || 'UU';
      const filePath = sp.slice(9).join(' ');
      entries.push({
        path: filePath,
        origPath: null,
        xy,
        staged: '.',
        worktree: 'U',
        untracked: false,
        unmerged: true,
      });
    } else if (rec.startsWith('? ')) {
      entries.push({
        path: rec.slice(2),
        origPath: null,
        xy: '??',
        staged: '.',
        worktree: '?',
        untracked: true,
        unmerged: false,
      });
    }
  }
  if (branch.head && branch.unborn) branch.label = `${branch.head}（尚无提交）`;
  else if (branch.head) branch.label = branch.head;
  else if (branch.detached) branch.label = `分离 HEAD @${(branch.oid || '').slice(0, 7)}`;
  else branch.label = '未知分支';
  return { branch, entries };
}

function getStatus(repo) {
  const res = git(
    repo,
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
    { timeout: 12000, maxBuffer: 24 * 1024 * 1024 },
  );
  return parseStatus(res.stdout);
}

function readRepoSummary(repoPath) {
  const name = path.basename(repoPath) || repoPath;
  try {
    const st = getStatus(repoPath);
    return {
      ok: true,
      path: repoPath,
      name,
      branch: st.branch,
      entries: st.entries,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      path: repoPath,
      name,
      branch: null,
      entries: [],
      error: err.message,
    };
  }
}

function getBranches(repo) {
  const res = gitProbe(
    repo,
    ['for-each-ref', '--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(objectname:short)', 'refs/heads'],
    { timeout: 10000 },
  );
  if (!res.ok) return { ok: false, branches: [], error: cleanGitError(res.stderr || res.error || '读取分支失败') };
  const branches = res.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const [head, name, upstream, hash] = line.split('\t');
      return { current: head === '*', name: name || '', upstream: upstream || '', hash: hash || '' };
    })
    .filter((b) => b.name);
  return { ok: true, branches, error: null };
}

function getHistory(repo, limit = MAX_HISTORY_SHOWN) {
  const res = gitProbe(
    repo,
    ['-c', 'core.quotepath=false', 'log', '-n', String(limit), '--pretty=format:%h%x1f%s%x1f%an%x1f%ar'],
    { timeout: 12000 },
  );
  if (!res.ok) return { ok: false, commits: [], error: cleanGitError(res.stderr || res.error || '读取历史失败') };
  const commits = res.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const [hash, subject, author, when] = line.split('\x1f');
      return {
        hash: hash || '',
        subject: subject || '(无提交信息)',
        author: author || '',
        when: when || '',
      };
    })
    .filter((c) => c.hash);
  return { ok: true, commits, error: null };
}

/* ---------------- 差异读取 ---------------- */

function readFileHead(file, bytes = 64 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function untrackedPreview(repo, filePath) {
  const full = path.join(repo, filePath);
  let stat;
  try {
    stat = fs.statSync(full);
  } catch (err) {
    return `无法读取未跟踪文件：${err.message}`;
  }
  if (stat.isDirectory()) return '未跟踪目录，请直接暂存或展开查看。';
  if (stat.size === 0) return '空文件（未跟踪）。';
  const buf = readFileHead(full);
  if (buf.includes(0)) return '二进制文件（未跟踪），不显示文本预览。';
  const text = buf.toString('utf8');
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, DIFF_MAX_LINES).map((line) => `+${line}`);
  const note = stat.size > buf.length || lines.length > DIFF_MAX_LINES
    ? `# 未跟踪文件预览（仅前 ${Math.min(shown.length, DIFF_MAX_LINES)} 行）`
    : '# 未跟踪文件预览';
  return [note, ...shown].join('\n');
}

function getFileDiff(repo, entry, options = {}) {
  if (!entry) return '该文件已不在变更列表中。';
  if (entry.untracked) {
    return untrackedPreview(repo, entry.path);
  }
  // 勾选只是「是否包含在本次提交」的应用状态，不改变 Git index；
  // 这里统一展示工作区相对 HEAD 的完整差异（尚无提交时展示暂存区初始内容）。
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-color'];
  if (options.unborn === true) args.push('--cached');
  else args.push('HEAD');
  args.push('--');
  if (entry.origPath) args.push(entry.origPath);
  args.push(entry.path);
  const res = gitProbe(repo, args, { timeout: 12000 });
  if (!res.ok) return `读取差异失败：${cleanGitError(res.stderr || res.error || '')}`;
  const out = res.stdout.trimEnd();
  if (!out.trim()) return '没有可显示的文本差异（可能是二进制文件、空变更或模式变更）。';
  return out;
}

function getCommitDiff(repo, hash) {
  if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) return '提交哈希不合法。';
  const res = gitProbe(repo, ['-c', 'core.quotepath=false', 'show', '--no-color', '--format=', '--patch', '--first-parent', hash, '--'], {
    timeout: 15000,
  });
  if (!res.ok) return `读取提交差异失败：${cleanGitError(res.stderr || res.error || '')}`;
  const out = res.stdout.trimEnd();
  if (!out.trim()) return '该提交没有可显示的文本差异（可能是合并提交或空提交）。';
  return out;
}

/* ---------------- 声明式 UI 构造器 ---------------- */

function clip(value, max = 400) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function col(gap, children, extra = {}) {
  return { type: 'col', gap, children, ...extra };
}

function row(children, extra = {}) {
  return { type: 'row', gap: 6, align: 'center', children, ...extra };
}

function txt(text, extra = {}) {
  return { type: 'text', text: clip(text, 3000), ...extra };
}

function badge(text, tone = 'default', dot = false) {
  const node = { type: 'badge', text: clip(text, 60), tone };
  if (dot) node.dot = true;
  return node;
}

function btn(key, label, action, args = {}, extra = {}) {
  return {
    type: 'button',
    key: clip(key, 60),
    label,
    action,
    args,
    ...extra,
  };
}

function divider() {
  return { type: 'divider' };
}

function inputNode(key, placeholder, opts = {}) {
  const node = {
    type: 'input',
    key,
    value: '',
    placeholder: clip(placeholder, 160),
    label: clip(opts.label || placeholder || key, 80),
    grow: opts.grow === true,
  };
  if (opts.multiline) node.multiline = true;
  if (opts.submitAction) {
    node.submitAction = opts.submitAction;
    if (opts.submitArgs) node.submitArgs = opts.submitArgs;
  }
  return node;
}

function clearedCommitDraft() {
  return { commitSummary: '', commitDescription: '', commitMessage: '' };
}

function paginate(items, page, pageSize) {
  const list = Array.isArray(items) ? items : [];
  const total = Math.max(1, Math.ceil(list.length / pageSize));
  const current = Math.min(Math.max(0, Number.isInteger(page) ? page : 0), total - 1);
  const start = current * pageSize;
  return {
    items: list.slice(start, start + pageSize),
    page: current,
    total,
    count: list.length,
    start,
  };
}

function pager(section, info, label) {
  if (info.total <= 1) return [];
  return [
    row([
      btn(`page-${section}-prev`, '上一页', 'setPage', { section, page: info.page - 1 }, {
        tone: 'muted',
        disabled: info.page <= 0,
      }),
      txt(`${label} ${info.page + 1} / ${info.total}（共 ${info.count}）`, {
        size: 'micro',
        tone: 'muted',
        grow: true,
      }),
      btn(`page-${section}-next`, '下一页', 'setPage', { section, page: info.page + 1 }, {
        tone: 'muted',
        disabled: info.page >= info.total - 1,
      }),
    ], { gap: 6 }),
  ];
}

const CODE_INFO = {
  M: { short: 'M', tone: 'warn' },
  A: { short: 'A', tone: 'ok' },
  D: { short: 'D', tone: 'danger' },
  R: { short: 'R', tone: 'accent' },
  C: { short: 'C', tone: 'accent' },
  T: { short: 'T', tone: 'warn' },
  U: { short: 'U', tone: 'danger' },
  '?': { short: '?', tone: 'muted' },
};

function codeInfo(code) {
  return CODE_INFO[code] || { short: code || '?', tone: 'default' };
}

function diffStyle(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return { tone: 'muted', bg: null };
  if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file')
    || line.startsWith('similarity') || line.startsWith('rename ') || line.startsWith('Binary files') || line.startsWith('#')) {
    return { tone: 'muted', bg: null };
  }
  if (line.startsWith('@@')) return { tone: 'muted', bg: 'muted' };
  if (line.startsWith('+')) return { tone: 'default', bg: 'ok' };
  if (line.startsWith('-')) return { tone: 'default', bg: 'danger' };
  return { tone: 'default', bg: null };
}

function diffBlocks(raw, maxLines = DIFF_MAX_LINES) {
  const text = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, maxLines);
  const blocks = [];
  let style = null;
  let parts = [];
  let size = 0;
  const flush = () => {
    if (!parts.length) return;
    const extra = { size: 'micro', tone: style?.tone || 'default', mono: true, wrap: true };
    if (style?.bg) extra.background = style.bg;
    blocks.push(txt(parts.join('\n'), extra));
    parts = [];
    size = 0;
  };
  for (const rawLine of shown) {
    const line = rawLine.length > 220 ? `${rawLine.slice(0, 219)}…` : rawLine;
    const next = diffStyle(rawLine);
    if (!style || next.tone !== style.tone || next.bg !== style.bg || size + line.length + 1 > 2800) {
      flush();
      style = next;
    }
    parts.push(line);
    size += line.length + 1;
  }
  flush();
  if (lines.length > maxLines) {
    blocks.push(txt(`… 仅显示前 ${maxLines} 行差异（共 ${lines.length} 行）`, { size: 'micro', tone: 'muted' }));
  }
  if (!blocks.length) {
    blocks.push(txt('没有可显示的差异。', { size: 'micro', tone: 'muted' }));
  }
  return blocks;
}

/* ---------------- 通用区块 ---------------- */

function summaryFromCache(s) {
  if (!s) return null;
  return {
    ok: s.ok === true,
    path: s.path || '',
    name: s.name || '',
    branch: s.branch || null,
    entries: Array.isArray(s.entries) ? s.entries : [],
    error: s.error || null,
  };
}

function cacheSummary(cache, summary) {
  cache.repos[pathKey(summary.path)] = {
    ok: summary.ok,
    path: summary.path,
    name: summary.name,
    branch: summary.branch,
    entries: summary.entries,
    error: summary.error,
  };
}

function buildContext(cfg, options = {}) {
  const fresh = options.fresh !== false;
  const detailsFresh = options.detailsFresh !== false;
  const cache = loadCache();
  let cacheChanged = false;
  if (fresh) {
    cache.diffs = {};
    cache.commitDiffs = {};
    cacheChanged = true;
  }
  const activePath = resolveActive(cfg);
  const summaries = new Map();
  for (const repo of cfg.repos) {
    const cached = summaryFromCache(cache.repos[pathKey(repo)]);
    if (cached) summaries.set(pathKey(repo), cached);
  }
  let active = null;
  if (activePath) {
    const activeKey = pathKey(activePath);
    const cachedActive = summaryFromCache(cache.repos[activeKey]);
    if (options.useCachedSummary === true && cachedActive) {
      active = cachedActive;
    } else {
      active = readRepoSummary(activePath);
      cacheSummary(cache, active);
      cacheChanged = true;
    }
    summaries.set(activeKey, active);
    if (active.ok) {
      if (detailsFresh || !cache.branches[activeKey] || !cache.history[activeKey]) {
        cache.branches[activeKey] = getBranches(activePath);
        cache.history[activeKey] = active.branch.unborn
          ? { ok: true, commits: [], error: null }
          : getHistory(activePath, 50);
        cacheChanged = true;
      }
      active.branches = cache.branches[activeKey];
      active.history = cache.history[activeKey];
      if (detailsFresh || !Array.isArray(cache.remotes[activeKey])) {
        cache.remotes[activeKey] = getRemotes(activePath);
        cacheChanged = true;
      }
      active.remotes = cache.remotes[activeKey];
    }
  }
  if (cacheChanged) saveCache(cache);
  return { cfg, activePath, summaries, active, cache, fresh, state: options.state || {} };
}

/// 当前仓库被排除在本次提交之外的相对路径集合。
function excludedPaths(cfg, repo) {
  const list = cfg.excluded[pathKey(repo)];
  return new Set(Array.isArray(list) ? list : []);
}

/// 清理已不在改动列表（或已变成冲突）的旧排除项，避免文件再次改动时沿用过期勾选状态。
function pruneExcluded(cfg, repo, entries) {
  const key = pathKey(repo);
  const list = cfg.excluded[key];
  if (!Array.isArray(list) || !list.length) return false;
  const selectable = new Set(entries.filter((e) => !e.unmerged).map((e) => e.path));
  const kept = list.filter((p) => selectable.has(p));
  if (kept.length === list.length) return false;
  if (kept.length) cfg.excluded[key] = kept;
  else delete cfg.excluded[key];
  return true;
}

function clearExcluded(cfg, repo) {
  delete cfg.excluded[pathKey(repo)];
}

/// 勾选切换与全选/全不选只需要最近一次纳入缓存的状态条目；缓存缺失时回退实时 git status。
function selectionEntries(repo) {
  const cached = loadCache().repos[pathKey(repo)];
  if (cached && cached.ok === true && Array.isArray(cached.entries)) return cached.entries;
  return getStatus(repo).entries;
}

function cachedFileDiff(ctx, repo, entry, options = {}) {
  if (!entry) return '该文件已不在变更列表中。';
  const key = `${pathKey(repo)}|head|${entry.origPath || ''}|${entry.path}`;
  const existing = ctx.cache.diffs[key];
  if (typeof existing === 'string') return existing;
  const diff = getFileDiff(repo, entry, options);
  ctx.cache.diffs[key] = diff;
  saveCache(ctx.cache);
  return diff;
}

function cachedCommitDiff(ctx, repo, hash) {
  const key = `${pathKey(repo)}|${hash}`;
  const existing = ctx.cache.commitDiffs[key];
  if (typeof existing === 'string') return existing;
  const diff = getCommitDiff(repo, hash);
  ctx.cache.commitDiffs[key] = diff;
  saveCache(ctx.cache);
  return diff;
}

function icon(name, size, tone) {
  return { type: 'icon', name, size, tone };
}

function checkbox(key, checked, label, action, args = {}) {
  return { type: 'checkbox', key, checked: Boolean(checked), label, action, args };
}

function selectNode(key, value, options, action, args = {}, opts = {}) {
  const node = {
    type: 'select',
    key,
    value: value || '',
    placeholder: opts.placeholder || '请选择',
    action,
    args,
    options,
    grow: opts.grow !== false,
  };
  if (opts.disabled) node.disabled = true;
  return node;
}

function dialogNode(key, title, children, opts = {}) {
  const node = {
    type: 'dialog',
    key,
    title,
    tone: opts.tone || 'default',
    width: opts.width || 560,
    children,
  };
  if (opts.icon) node.icon = opts.icon;
  if (opts.dismissAction) {
    node.dismissAction = opts.dismissAction;
    node.dismissArgs = opts.dismissArgs || {};
  }
  return node;
}

/// 添加仓库使用宿主弹窗（宿主渲染遮罩、标题栏、关闭/取消与 Esc）。
function addRepoDialog(ctx) {
  const cfg = ctx.cfg;
  const mode = ADD_MODES.includes(cfg.addMode) ? cfg.addMode : 'existing';
  const modeRow = row([
    btn('add-mode-existing-btn', '已有仓库', 'setAddMode', { mode: 'existing' }, {
      tone: mode === 'existing' ? 'accent' : 'muted',
      grow: true,
    }),
    btn('add-mode-init-btn', '初始化', 'setAddMode', { mode: 'init' }, {
      tone: mode === 'init' ? 'accent' : 'muted',
      grow: true,
    }),
    btn('add-mode-clone-btn', '克隆远程', 'setAddMode', { mode: 'clone' }, {
      tone: mode === 'clone' ? 'accent' : 'muted',
      grow: true,
    }),
  ], { gap: 4 });
  const fields = [modeRow];
  let submit;
  if (mode === 'init') {
    fields.push(inputNode('repoPath', '要初始化的目录，例如 E:\\Projects\\new-repo', {
      label: '初始化目录',
      submitAction: 'initRepo',
    }));
    fields.push(txt('在指定目录执行 git init；新建目录或已有非 Git 目录均可，已是仓库的目录不会重复初始化。', {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
    submit = btn('init-repo-btn', '初始化仓库', 'initRepo', {}, {
      icon: 'plus',
      tone: 'accent',
      primary: true,
      grow: true,
    });
  } else if (mode === 'clone') {
    fields.push(inputNode('cloneUrl', '远程仓库地址，例如 https://github.com/owner/repo.git', {
      label: '克隆地址',
    }));
    fields.push(inputNode('clonePath', '克隆到本地目录，例如 E:\\Projects\\repo', {
      label: '克隆目标目录',
      submitAction: 'cloneRepo',
    }));
    fields.push(txt('目标目录需不存在或为空；网络较慢时可能超时，失败会自动清理未完成的目录。', {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
    submit = btn('clone-repo-btn', '克隆仓库', 'cloneRepo', {}, {
      icon: 'download',
      tone: 'accent',
      primary: true,
      grow: true,
    });
  } else {
    fields.push(inputNode('repoPath', '已有本地仓库路径，例如 E:\\Projects\\repo', {
      label: '本地仓库路径',
      submitAction: 'addRepo',
    }));
    fields.push(txt('把已有的本地 Git 仓库加入列表，不会移动或复制文件。', {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
    submit = btn('add-repo-btn', '添加仓库', 'addRepo', {}, {
      icon: 'plus',
      tone: 'accent',
      primary: true,
      grow: true,
    });
  }
  fields.push(row([
    btn('add-cancel-btn', '取消', 'toggleAdd', {}, { tone: 'muted' }),
    submit,
  ], { gap: 8, align: 'center' }));
  return dialogNode('add-repo-dialog', '添加仓库', fields, {
    icon: 'plus',
    tone: 'accent',
    width: 620,
    dismissAction: 'toggleAdd',
  });
}

function repoOptions(ctx) {
  const { cfg } = ctx;
  return cfg.repos.map((repo) => {
    const option = {
      value: repo,
      label: path.basename(repo) || repo,
      args: { path: repo },
    };
    const summary = ctx.summaries.get(pathKey(repo));
    if (!summary) return option;
    if (!summary.ok) {
      option.badge = '错误';
      option.tone = 'danger';
      return option;
    }
    const dirty = Array.isArray(summary.entries) ? summary.entries.length : 0;
    if (dirty > 0) {
      option.badge = `${dirty}`;
      option.tone = ctx.activePath && samePath(repo, ctx.activePath) ? 'accent' : 'muted';
    }
    return option;
  });
}

function repoSelectNode(ctx) {
  const options = repoOptions(ctx);
  return selectNode('repo-select', ctx.activePath || '', options, 'selectRepo', {}, {
    placeholder: '暂无仓库',
    disabled: options.length === 0,
  });
}

function repoActionsRow(a) {
  const caps = syncCapabilities(a);
  return row([
    btn('sync-fetch-btn', '获取', 'fetch', {}, {
      icon: 'download',
      tone: 'muted',
      disabled: !caps.canFetch,
    }),
    btn('open-folder-btn', '打开目录', 'openFolder', {}, {
      icon: 'folder',
      tone: 'muted',
    }),
    btn('page-refresh-btn', '刷新', 'refresh', {}, {
      icon: 'refresh',
      tone: 'muted',
    }),
    btn('ask-remove-btn', '移除', 'askRemove', { path: a.path }, {
      icon: 'trash',
      tone: 'danger',
    }),
  ], { gap: 4 });
}

function repoPanel(ctx) {
  const a = ctx.active;
  const children = [];
  if (a?.ok) {
    children.push(repoActionsRow(a));
    const caps = syncCapabilities(a);
    if (!caps.hasRemote) {
      children.push(txt('未配置远程仓库：先在终端 git remote add origin <地址>，再点「刷新」。', {
        size: 'micro',
        tone: 'muted',
        wrap: true,
      }));
    } else if (!caps.hasUpstream) {
      children.push(txt('当前分支未设置上游分支：首次推送会自动关联，拉取前需先推送一次。', {
        size: 'micro',
        tone: 'muted',
        wrap: true,
      }));
    }
  } else if (!ctx.cfg.repos.length) {
    children.push(txt('暂无仓库。点击上方「添加」选择已有仓库、初始化或克隆新仓库。', {
      size: 'small',
      tone: 'muted',
      wrap: true,
    }));
  }
  return col(8, children);
}

function buildChangedFiles(a, excluded = new Set()) {
  return (a.entries || []).map((entry) => {
    const hasStaged = !entry.untracked && !entry.unmerged && entry.staged !== '.';
    const hasUnstaged = entry.untracked || entry.unmerged || (entry.worktree !== '.' && entry.worktree !== '?');
    const code = hasUnstaged
      ? (entry.untracked ? '?' : (entry.unmerged ? 'U' : entry.worktree))
      : entry.staged;
    const included = !entry.unmerged && !excluded.has(entry.path);
    return { entry, code, included };
  });
}

function effectiveFile(cfg, files) {
  if (!files.length) return null;
  if (cfg.selectedFile) {
    const hit = files.find((f) => f.entry.path === cfg.selectedFile);
    if (hit) return hit;
  }
  return files[0];
}

function effectiveCommit(cfg, commits) {
  if (!commits.length) return null;
  if (cfg.selectedCommit) {
    const hit = commits.find((c) => c.hash === cfg.selectedCommit);
    if (hit) return hit;
  }
  return commits[0];
}

function fileListNodes(ctx, files, selectedPath) {
  const nodes = [];
  files.forEach((item, index) => {
    const entry = item.entry;
    const info = codeInfo(item.code);
    const label = entry.origPath ? `${entry.path} ← ${entry.origPath}` : entry.path;
    const selected = selectedPath === entry.path;
    if (entry.unmerged) {
      nodes.push(row([
        badge('U', 'danger'),
        btn(`file-open-${index}`, label, 'viewDiff', {
          path: entry.path,
        }, {
          grow: true,
          align: 'start',
          tone: selected ? 'accent' : 'default',
        }),
        btn(`file-resolve-${index}`, '标记已解决', 'markResolved', { path: entry.path }, {
          tone: 'default',
        }),
      ], { gap: 6, align: 'center' }));
      return;
    }
    nodes.push(row([
      checkbox(`file-check-${index}`, item.included, `包含在本次提交中 ${entry.path}`, 'toggleInclude', {
        path: entry.path,
      }),
      badge(info.short, info.tone),
      btn(`file-open-${index}`, label, 'viewDiff', {
        path: entry.path,
      }, {
        grow: true,
        align: 'start',
        tone: selected ? 'accent' : 'default',
      }),
    ], { gap: 6, align: 'center' }));
  });
  if (!nodes.length) {
    nodes.push(txt('工作区干净，没有待提交的改动。', { size: 'small', tone: 'muted', wrap: true }));
  }
  return nodes;
}

function selectionStats(files) {
  const conflicts = files.filter((item) => item.entry.unmerged).length;
  const selectable = files.filter((item) => !item.entry.unmerged);
  const included = selectable.filter((item) => item.included).length;
  return {
    conflicts,
    selectable: selectable.length,
    included,
    excluded: selectable.length - included,
  };
}

function commitBox(ctx) {
  const a = ctx.active;
  const stats = selectionStats(buildChangedFiles(a, ctx.excluded));
  const hasConflicts = stats.conflicts > 0;
  const disabled = hasConflicts || stats.included === 0;
  const children = [
    inputNode('commitSummary', '摘要（必填）', {
      label: '提交摘要',
    }),
    inputNode('commitDescription', '描述（可选）', {
      label: '提交描述',
      multiline: true,
    }),
    btn(
      'commit-btn',
      stats.included
        ? `提交 ${stats.included} 个文件到 ${a.branch.label}`
        : `提交到 ${a.branch.label}`,
      'commit',
      {},
      {
        icon: 'check',
        tone: 'accent',
        primary: true,
        grow: true,
        disabled,
      },
    ),
  ];
  if (hasConflicts) {
    children.push(txt(`有 ${stats.conflicts} 个冲突文件未解决，解决并「标记已解决」后才能提交。`, {
      size: 'micro',
      tone: 'danger',
      wrap: true,
    }));
  } else if (stats.included === 0) {
    children.push(txt(
      stats.selectable > 0 ? '勾选要包含在本次提交中的文件。' : '工作区没有待提交的改动。',
      { size: 'micro', tone: 'muted', wrap: true },
    ));
  }
  return col(6, children);
}

function branchListNodes(ctx) {
  const a = ctx.active;
  const info = a.branches || { ok: true, branches: [], error: null };
  const createRow = row([
    inputNode('newBranch', '新分支名', {
      label: '新分支名',
      grow: true,
      submitAction: 'createBranch',
    }),
    btn('create-branch-btn', '创建', 'createBranch', {}, {
      icon: 'plus',
      tone: 'default',
    }),
  ], { gap: 6 });
  if (!info.ok) {
    return [
      txt(`读取分支失败：${info.error}`, { size: 'small', tone: 'danger', wrap: true, maxLines: 3 }),
      btn('retry-branches-btn', '重试', 'refresh', {}, { icon: 'refresh', tone: 'muted' }),
      createRow,
    ];
  }
  const paged = paginate(info.branches, ctx.cfg.branchPage, MAX_BRANCHES_SHOWN);
  const children = [
    row([
      txt(`分支 · ${info.branches.length}`, { size: 'small', tone: 'muted', grow: true }),
    ]),
  ];
  paged.items.forEach((b, offset) => {
    const index = paged.start + offset;
    const rowChildren = [
      txt(b.name, { grow: true, truncate: true, size: 'small' }),
    ];
    if (b.upstream) rowChildren.push(badge(b.upstream, 'muted'));
    if (b.current) {
      rowChildren.push(badge('当前', 'accent', true));
    } else {
      rowChildren.push(btn(`branch-switch-${index}`, '切换', 'switchBranch', { branch: b.name }, {
        tone: 'default',
      }));
    }
    children.push(row(rowChildren, { gap: 6 }));
  });
  children.push(...pager('branches', paged, '分支'));
  if (!info.branches.length) {
    children.push(txt('当前仓库还没有本地分支（尚无提交时需先完成第一次提交）。', {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
  }
  children.push(createRow);
  return children;
}

function commitListNodes(ctx, commits, selectedHash) {
  const nodes = [];
  if (!commits.length) {
    nodes.push(txt(
      ctx.active.branch.unborn
        ? '当前分支还没有提交，完成第一次提交后会显示在这里。'
        : '没有读取到提交记录。',
      { size: 'small', tone: 'muted', wrap: true },
    ));
    return nodes;
  }
  commits.forEach((commit, index) => {
    const selected = selectedHash === commit.hash;
    nodes.push(col(2, [
      btn(`commit-open-${index}`, commit.subject, 'selectCommit', { hash: commit.hash }, {
        grow: true,
        align: 'start',
        tone: selected ? 'accent' : 'default',
      }),
      txt(`${commit.hash} · ${commit.author} · ${commit.when}`, {
        size: 'micro',
        tone: 'muted',
        truncate: true,
      }),
    ], { gap: 2 }));
  });
  return nodes;
}

function leftPane(ctx) {
  const { cfg } = ctx;
  const a = ctx.active;
  if (!PAGES.includes(cfg.tab)) cfg.tab = 'changes';
  const header = row([
    icon('folder', 14, 'header-muted'),
    repoSelectNode(ctx),
    btn('toggle-add-btn', cfg.showAdd ? '取消' : '添加', 'toggleAdd', {}, {
      icon: cfg.showAdd ? 'close' : 'plus',
      tone: cfg.showAdd ? 'muted' : 'accent',
    }),
  ], { gap: 6, align: 'center', padX: 14, padY: 10, surface: 'header' });
  const children = [repoPanel(ctx), divider()];

  if (!a?.ok) {
    return col(0, [
      header,
      col(12, children, { padX: 14, padY: 10, grow: true }),
    ], { width: 372, surface: 'panel' });
  }

  const files = buildChangedFiles(a, ctx.excluded);
  const selectedFile = effectiveFile(cfg, files);
  const stats = selectionStats(files);
  children.push(row([
    btn('tab-changes-btn', files.length ? `变更 · ${files.length}` : '变更', 'setTab', { tab: 'changes' }, {
      tone: cfg.tab === 'changes' ? 'accent' : 'muted',
      grow: true,
    }),
    btn('tab-history-btn', '历史', 'setTab', { tab: 'history' }, {
      tone: cfg.tab === 'history' ? 'accent' : 'muted',
      grow: true,
    }),
    btn('tab-branches-btn', '分支', 'setTab', { tab: 'branches' }, {
      tone: cfg.tab === 'branches' ? 'accent' : 'muted',
      grow: true,
    }),
  ], { gap: 4 }));

  if (cfg.tab === 'changes') {
    children.push(row([
      txt(
        `更改 ${files.length} 个文件${stats.conflicts ? ` · 冲突 ${stats.conflicts}` : ''}${stats.included !== files.length ? ` · 已选 ${stats.included}` : ''}`,
        { size: 'small', tone: 'muted', grow: true },
      ),
      btn('include-all-btn', '全选', 'includeAll', {}, {
        tone: 'muted',
        disabled: stats.selectable === 0 || stats.excluded === 0,
      }),
      btn('exclude-all-btn', '全不选', 'excludeAll', {}, {
        tone: 'muted',
        disabled: stats.included === 0,
      }),
    ], { gap: 6 }));
    if (stats.conflicts > 0) {
      children.push(txt(`有 ${stats.conflicts} 个冲突文件未解决：先在编辑器中处理，再点「标记已解决」；未解决前无法提交。`, {
        size: 'micro',
        tone: 'danger',
        wrap: true,
      }));
    }
    const pagedFiles = paginate(files, cfg.filePage, MAX_FILES_SHOWN);
    children.push(col(4, [
      ...fileListNodes(ctx, pagedFiles.items, selectedFile?.entry.path || null),
      ...pager('files', pagedFiles, '文件'),
    ], { grow: true, scroll: true, padY: 2 }));
    children.push(divider());
    children.push(commitBox(ctx));
  } else if (cfg.tab === 'history') {
    const info = a.history || { ok: true, commits: [], error: null };
    const commits = info.ok ? info.commits : [];
    const selected = effectiveCommit(cfg, commits);
    const pagedCommits = paginate(commits, cfg.historyPage, MAX_HISTORY_SHOWN);
    const list = [
      txt(`提交历史 · ${commits.length}`, { size: 'small', tone: 'muted' }),
    ];
    if (!info.ok) {
      list.push(txt(`读取提交历史失败：${info.error}`, {
        size: 'small',
        tone: 'danger',
        wrap: true,
        maxLines: 3,
      }));
      list.push(btn('retry-history-btn', '重试', 'refresh', {}, { icon: 'refresh', tone: 'muted' }));
    } else {
      list.push(...commitListNodes(ctx, pagedCommits.items, selected?.hash || null));
      list.push(...pager('history', pagedCommits, '提交'));
    }
    children.push(col(4, list, { grow: true, scroll: true, padY: 2 }));
  } else {
    children.push(col(4, branchListNodes(ctx), { grow: true, scroll: true, padY: 2 }));
  }
  return col(0, [
    header,
    col(12, children, { padX: 14, padY: 10, grow: true }),
  ], { width: 372, surface: 'panel' });
}

function rightHeader(ctx, selectedFile, selectedCommit) {
  const a = ctx.active;
  if (!a?.ok) return null;
  let contentHeader;
  if (ctx.cfg.tab === 'branches') {
    contentHeader = row([
      icon('code', 14, 'header-muted'),
      txt('分支', { size: 'small', tone: 'muted' }),
      txt(a.branch.label, { size: 'small', grow: true, truncate: true }),
      ...(a.branch.upstream ? [badge(a.branch.upstream, 'muted')] : []),
    ], { gap: 8, align: 'center' });
  } else if (ctx.cfg.tab === 'history') {
    if (selectedCommit) {
      contentHeader = row([
        txt(selectedCommit.hash, { size: 'micro', tone: 'muted', mono: true }),
        txt(selectedCommit.subject, { size: 'small', grow: true, truncate: true }),
        txt(`${selectedCommit.author} · ${selectedCommit.when}`, { size: 'micro', tone: 'muted', truncate: true }),
      ], { gap: 8, align: 'center' });
    } else {
      contentHeader = txt('没有可显示的提交', { size: 'small', tone: 'muted' });
    }
  } else if (selectedFile) {
    const info = codeInfo(selectedFile.code);
    contentHeader = row([
      badge(info.short, info.tone),
      txt(
        selectedFile.entry.origPath
          ? `${selectedFile.entry.path} ← ${selectedFile.entry.origPath}`
          : selectedFile.entry.path,
        { size: 'small', grow: true, truncate: true },
      ),
      txt(selectedFile.included ? '将包含在本次提交' : '不包含在本次提交', {
        size: 'micro',
        tone: 'muted',
      }),
    ], { gap: 8, align: 'center' });
  } else {
    contentHeader = txt('工作区干净', { size: 'small', tone: 'muted' });
  }

  return col(1, [
    contentHeader,
  ], { gap: 1 });
}

function rightPane(ctx) {
  const a = ctx.active;
  if (!ctx.activePath) {
    return col(10, [
      icon('code', 30, 'muted'),
      txt('开始管理你的 Git 仓库', { size: 'title' }),
      txt('添加、初始化或克隆一个本地仓库，然后在这里查看变更、提交、分支和远程同步。', {
        size: 'small',
        tone: 'muted',
        wrap: true,
      }),
      btn('onboarding-add-btn', '添加仓库', 'toggleAdd', {}, {
        icon: 'plus',
        tone: 'accent',
        primary: true,
      }),
    ], { gap: 8, padX: 18, padY: 22, grow: true, surface: 'panel' });
  }
  if (!a?.ok) {
    const errorChildren = [
      icon('info', 24, 'danger'),
      txt(a ? `${a.name} 无法读取` : '仓库信息不可用', { size: 'title', tone: 'danger' }),
      txt(a?.error || '', { size: 'small', tone: 'danger', wrap: true, maxLines: 4 }),
    ];
    if (a) {
      errorChildren.push(row([
        btn('retry-repo-btn', '重试', 'refresh', {}, { icon: 'refresh', tone: 'accent' }),
        btn('retry-remove-btn', '从列表移除', 'askRemove', { path: ctx.activePath }, { icon: 'trash', tone: 'danger' }),
      ], { gap: 8, align: 'center' }));
    }
    return col(10, errorChildren, { gap: 8, padX: 18, padY: 22, grow: true, surface: 'panel' });
  }

  const branch = a.branch;
  const branchMeta = [];
  if (branch.upstream) branchMeta.push(txt(branch.upstream, { size: 'micro', tone: 'header-muted' }));
  if (branch.ahead > 0) branchMeta.push(txt(`↑ ${branch.ahead}`, { size: 'micro', tone: 'header-muted' }));
  if (branch.behind > 0) branchMeta.push(txt(`↓ ${branch.behind}`, { size: 'micro', tone: 'header-muted' }));
  const topBar = row([
    icon('code', 14, 'header-muted'),
    col(2, [
      txt('当前分支', { size: 'micro', tone: 'header-muted' }),
      row([
        txt(branch.label, { size: 'body', tone: 'header' }),
        ...branchMeta,
      ], { gap: 8, align: 'center' }),
    ], { gap: 2, grow: true }),
    txt(a.name, { size: 'micro', tone: 'header-muted', truncate: true }),
  ], { gap: 8, align: 'center', padX: 14, padY: 9, surface: 'header' });

  const files = buildChangedFiles(a, ctx.excluded);
  const selectedFile = effectiveFile(ctx.cfg, files);
  let selectedCommit = null;
  if (ctx.cfg.tab === 'history') {
    const info = a.history || { ok: false, commits: [], error: '未读取历史' };
    const commits = info.ok ? info.commits : [];
    selectedCommit = effectiveCommit(ctx.cfg, commits);
  }
  const header = rightHeader(ctx, selectedFile, selectedCommit);
  let diffNodes = [];
  if (ctx.cfg.tab === 'branches') {
    const info = a.branches || { ok: false, branches: [], error: '未读取分支' };
    diffNodes = [
      txt('分支管理', { size: 'title' }),
      txt(`当前分支：${a.branch.label}`, { size: 'small' }),
      txt(
        a.branch.upstream
          ? `上游分支：${a.branch.upstream}`
          : '尚未设置上游分支（首次推送会自动设置）。',
        { size: 'small', tone: 'muted', wrap: true },
      ),
      txt(`本地分支共 ${info.ok ? info.branches.length : 0} 个，可在左侧切换或创建。`, {
        size: 'small',
        tone: 'muted',
        wrap: true,
      }),
      txt('切换分支前请先提交或暂存修改；如果本地修改会被覆盖，Git 会拒绝切换并在页面顶部提示原因。', {
        size: 'small',
        tone: 'muted',
        wrap: true,
      }),
    ];
    if (!info.ok) {
      diffNodes.push(txt(`读取分支失败：${info.error}`, { size: 'small', tone: 'danger', wrap: true }));
    }
  } else if (ctx.cfg.tab === 'history') {
    const info = a.history || { ok: false, commits: [], error: '未读取历史' };
    if (!info.ok) {
      diffNodes = [txt(`读取提交历史失败：${info.error}`, { size: 'small', tone: 'danger', wrap: true })];
    } else if (!selectedCommit) {
      diffNodes = [txt(a.branch.unborn ? '当前分支还没有提交。' : '没有可显示的提交。', {
        size: 'small',
        tone: 'muted',
        wrap: true,
      })];
    } else {
      diffNodes = diffBlocks(cachedCommitDiff(ctx, a.path, selectedCommit.hash));
    }
  } else if (!selectedFile) {
    diffNodes = [txt('工作区干净，没有待提交的改动。', { size: 'small', tone: 'muted', wrap: true })];
  } else {
    diffNodes = diffBlocks(cachedFileDiff(ctx, a.path, selectedFile.entry, { unborn: a.branch.unborn === true }));
  }

  return col(0, [
    topBar,
    col(10, [
      col(8, [
        header,
        txt(a.path, { size: 'micro', tone: 'muted', truncate: true }),
      ], { gap: 4, padX: 14, padY: 10 }),
      divider(),
      col(4, diffNodes, { grow: true, scroll: true, padX: 12, padY: 6 }),
    ], { gap: 0, grow: true }),
  ], { grow: true, surface: 'panel' });
}

function syncCapabilities(a) {
  if (!a?.ok) {
    return {
      hasRemote: false,
      hasUpstream: false,
      canFetch: false,
      canPull: false,
      canPush: false,
      remotes: [],
    };
  }
  const branch = a.branch || {};
  const remotes = Array.isArray(a.remotes) ? a.remotes : [];
  const hasRemote = remotes.length > 0;
  const hasUpstream = Boolean(branch.upstream);
  return {
    hasRemote,
    hasUpstream,
    remotes,
    canFetch: hasRemote,
    canPull: hasUpstream,
    canPush: !branch.unborn && !branch.detached && (hasUpstream || hasRemote),
  };
}

/// 移除确认使用宿主确认弹窗；只移除列表登记，不删除本地文件。
function confirmRemoveDialog(ctx) {
  const target = ctx.cfg.confirmRemove;
  const name = path.basename(target) || target;
  return dialogNode('confirm-remove-dialog', `从列表移除「${name}」？`, [
    txt('只会从 AppDock 的 Git 仓库列表移除，不会删除本地文件、提交历史或未提交改动；之后仍可重新添加该目录。', {
      size: 'small',
      tone: 'muted',
      wrap: true,
    }),
    txt(target, { size: 'micro', tone: 'muted', truncate: true }),
    row([
      btn('cancel-remove-btn', '取消', 'cancelRemove', {}, { tone: 'muted' }),
      btn('confirm-remove-btn', '确认移除', 'removeRepo', { path: target }, {
        icon: 'trash',
        tone: 'danger',
        primary: true,
        grow: true,
      }),
    ], { gap: 8, align: 'center' }),
  ], {
    icon: 'trash',
    tone: 'danger',
    width: 480,
    dismissAction: 'cancelRemove',
  });
}

function repoActionButtons(ctx) {
  const a = ctx.active;
  const caps = syncCapabilities(a);
  const buttons = [];
  if (a?.ok) {
    buttons.push(btn('sync-pull-btn', '拉取', 'pull', {}, {
      icon: 'arrow-left',
      tone: 'default',
      disabled: !caps.canPull,
    }));
    buttons.push(btn('sync-push-btn', '推送', 'push', {}, {
      icon: 'arrow-right',
      tone: 'default',
      disabled: !caps.canPush,
    }));
  }
  return buttons;
}

function renderPage(cfg, options = {}) {
  if (!PAGES.includes(cfg.tab)) cfg.tab = 'changes';
  const ctx = buildContext(cfg, options);
  if (ctx.active?.ok && ctx.activePath) {
    if (pruneExcluded(cfg, ctx.activePath, ctx.active.entries || [])) saveConfig(cfg);
    ctx.excluded = excludedPaths(cfg, ctx.activePath);
  } else {
    ctx.excluded = new Set();
  }
  if (ctx.fresh && options.detailsFresh !== false && ctx.active?.ok) {
    const info = ctx.active.history;
    const latest = info?.ok ? info.commits?.[0] : null;
    if (latest) cachedCommitDiff(ctx, ctx.activePath, latest.hash);
  }
  const topbar = row([
    ...repoActionButtons(ctx),
  ], { gap: 8, align: 'center' });
  const content = [
    row([leftPane(ctx), rightPane(ctx)], { gap: 20, grow: true, align: 'stretch' }),
  ];
  if (cfg.showAdd) content.push(addRepoDialog(ctx));
  if (cfg.confirmRemove) content.push(confirmRemoveDialog(ctx));
  const ui = col(12, content, { grow: true });
  return { ui, topbar };
}

/* ---------------- Git 操作 ---------------- */

function requireActive(cfg) {
  const repo = resolveActive(cfg);
  if (!repo) throw new Error('还没有选择 Git 仓库，请先添加本地仓库');
  if (!fs.existsSync(repo)) throw new Error(`仓库目录不存在：${repo}`);
  let stat;
  try {
    stat = fs.statSync(repo);
  } catch (err) {
    throw new Error(`无法访问仓库目录 ${repo}：${err.message}`);
  }
  if (!stat.isDirectory()) throw new Error(`仓库路径不是目录：${repo}`);
  return repo;
}

function findEntry(entries, filePath) {
  return entries.find((e) => e.path === filePath) || null;
}

function requireStringArg(args, key, label) {
  const value = args && typeof args[key] === 'string' ? args[key] : '';
  if (!value.trim()) throw new Error(`${label}不能为空`);
  return value;
}

function stateText(state, key) {
  return state && typeof state[key] === 'string' ? state[key] : '';
}

function normalizeRepoInput(raw, label) {
  const text = String(raw || '').trim();
  if (!text) throw new Error(`${label}不能为空`);
  if (text.length > 1000) throw new Error(`${label}过长`);
  return normalizePath(text);
}

function resolveRepoRoot(dir) {
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) throw new Error(`不是目录：${dir}`);
  } catch (err) {
    if (err.message && err.message.startsWith('不是目录')) throw err;
    throw new Error(`目录不存在或无法访问：${dir}（${err.message}）`);
  }
  const res = gitProbe(dir, ['rev-parse', '--show-toplevel'], { timeout: 8000 });
  if (!res.ok) {
    const detail = friendlyGitError(res.stderr || res.error || '');
    const extra = detail && detail !== '该目录不是 Git 仓库。' ? `（${detail}）` : '';
    throw new Error(`不是 Git 仓库：${dir}${extra}`);
  }
  const root = res.stdout.trim().split(/\r?\n/)[0].trim();
  if (!root) throw new Error(`无法解析仓库根目录：${dir}`);
  return normalizePath(root);
}

function addRepoToConfig(cfg, repoRaw) {
  const key = pathKey(repoRaw);
  if (!cfg.repos.some((r) => pathKey(r) === key)) cfg.repos.push(repoRaw);
  cfg.active = cfg.repos.find((r) => pathKey(r) === key) || repoRaw;
}

function resetSelection(cfg) {
  cfg.selectedFile = null;
  cfg.selectedCommit = null;
}

function openInFileManager(target) {
  const cmd = process.platform === 'win32' ? 'explorer.exe'
    : (process.platform === 'darwin' ? 'open' : 'xdg-open');
  const child = spawn(cmd, [target], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}

/* ---------------- action 处理 ---------------- */

const handlers = {
  refresh({ cfg }) {
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  setTab({ cfg, args }) {
    const tab = args && typeof args.tab === 'string' ? args.tab : '';
    if (!PAGES.includes(tab)) throw new Error(`未知标签页：${tab || '(空)'}`);
    cfg.tab = tab;
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  toggleAdd({ cfg }) {
    cfg.showAdd = !cfg.showAdd;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  setAddMode({ cfg, args }) {
    const mode = args && typeof args.mode === 'string' ? args.mode : '';
    if (!ADD_MODES.includes(mode)) throw new Error(`未知添加方式：${mode || '(空)'}`);
    cfg.addMode = mode;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  setPage({ cfg, args }) {
    const section = args && typeof args.section === 'string' ? args.section : '';
    const keyMap = { files: 'filePage', branches: 'branchPage', history: 'historyPage' };
    const key = keyMap[section];
    if (!key) throw new Error(`未知分页区域：${section || '(空)'}`);
    const page = args && Number.isInteger(args.page) ? args.page : NaN;
    if (!Number.isInteger(page) || page < 0) throw new Error('页码不合法');
    cfg[key] = page;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  askRemove({ cfg, args }) {
    const requested = requireStringArg(args, 'path', '仓库路径');
    const repo = cfg.repos.find((r) => samePath(r, requested));
    if (!repo) throw new Error(`仓库不在列表中：${requested}`);
    cfg.confirmRemove = repo;
    cfg.showAdd = false;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  cancelRemove({ cfg }) {
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  addRepo({ cfg, state }) {
    const dir = normalizeRepoInput(stateText(state, 'repoPath'), '仓库路径');
    const root = resolveRepoRoot(dir);
    addRepoToConfig(cfg, root);
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    cfg.tab = 'changes';
    cfg.filePage = 0;
    cfg.historyPage = 0;
    cfg.branchPage = 0;
    saveConfig(cfg);
    return {
      toast: `已添加仓库：${path.basename(root) || root}`,
      state: { repoPath: '', ...clearedCommitDraft() },
    };
  },

  initRepo({ cfg, state }) {
    const dir = normalizeRepoInput(stateText(state, 'repoPath'), '仓库路径');
    if (fs.existsSync(dir)) {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) throw new Error(`目标路径已存在且不是目录：${dir}`);
      const existing = gitProbe(dir, ['rev-parse', '--show-toplevel'], { timeout: 8000 });
      if (existing.ok) {
        throw new Error(`该目录已位于 Git 仓库 ${normalizePath(existing.stdout.trim())} 中，无需初始化`);
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    git(dir, ['init'], { timeout: 12000 });
    const root = resolveRepoRoot(dir);
    addRepoToConfig(cfg, root);
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    cfg.tab = 'changes';
    cfg.filePage = 0;
    cfg.historyPage = 0;
    cfg.branchPage = 0;
    saveConfig(cfg);
    return {
      toast: `已初始化仓库：${path.basename(root) || root}`,
      state: { repoPath: '', ...clearedCommitDraft() },
    };
  },

  cloneRepo({ cfg, state }) {
    const url = stateText(state, 'cloneUrl').trim();
    if (!url) throw new Error('克隆地址不能为空');
    if (url.length > 1000) throw new Error('克隆地址过长');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/^(https?|ssh|git|file):\/\//i.test(url)) {
      throw new Error('克隆地址协议不受支持（支持 https / ssh / git / file 或本地路径）');
    }
    const target = normalizeRepoInput(stateText(state, 'clonePath'), '克隆目标目录');
    let existed = false;
    let emptyBefore = false;
    if (fs.existsSync(target)) {
      const stat = fs.statSync(target);
      if (!stat.isDirectory()) throw new Error(`克隆目标路径已存在且不是目录：${target}`);
      let items = [];
      try {
        items = fs.readdirSync(target);
      } catch (err) {
        throw new Error(`无法读取克隆目标目录 ${target}：${err.message}`);
      }
      if (items.length) throw new Error(`克隆目标目录必须为空：${target}`);
      existed = true;
      emptyBefore = true;
    }
    try {
      git(path.dirname(target), ['clone', '--', url, target], { timeout: 25000 });
    } catch (err) {
      let cleaned = false;
      try {
        if (!existed && fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          cleaned = true;
        } else if (existed && emptyBefore && fs.existsSync(target)) {
          for (const name of fs.readdirSync(target)) {
            fs.rmSync(path.join(target, name), { recursive: true, force: true });
          }
          cleaned = true;
        }
      } catch {
        cleaned = false;
      }
      throw new Error(`${err.message}${cleaned ? '（已清理未完成的克隆目录，可重试）' : ''}`);
    }
    const root = resolveRepoRoot(target);
    addRepoToConfig(cfg, root);
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    cfg.tab = 'changes';
    cfg.filePage = 0;
    cfg.historyPage = 0;
    cfg.branchPage = 0;
    saveConfig(cfg);
    return {
      toast: `已克隆仓库：${path.basename(root) || root}`,
      state: { cloneUrl: '', clonePath: '', ...clearedCommitDraft() },
    };
  },

  selectRepo({ cfg, args }) {
    const requested = requireStringArg(args, 'path', '仓库路径');
    const repo = cfg.repos.find((r) => samePath(r, requested));
    if (!repo) throw new Error(`仓库不在列表中：${requested}`);
    cfg.active = repo;
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.tab = 'changes';
    cfg.confirmRemove = null;
    cfg.filePage = 0;
    cfg.historyPage = 0;
    cfg.branchPage = 0;
    saveConfig(cfg);
    return { toast: null, state: clearedCommitDraft() };
  },

  removeRepo({ cfg, args }) {
    const requested = requireStringArg(args, 'path', '仓库路径');
    if (!cfg.confirmRemove || !samePath(cfg.confirmRemove, requested)) {
      throw new Error('请先从仓库列表下方的「移除」发起确认');
    }
    const idx = cfg.repos.findIndex((r) => samePath(r, requested));
    if (idx < 0) throw new Error(`仓库不在列表中：${requested}`);
    const [removed] = cfg.repos.splice(idx, 1);
    if (cfg.active && samePath(cfg.active, removed)) {
      cfg.active = cfg.repos.length ? cfg.repos[0] : null;
    }
    resetSelection(cfg);
    cfg.confirmRemove = null;
    cfg.filePage = 0;
    cfg.historyPage = 0;
    cfg.branchPage = 0;
    clearExcluded(cfg, removed);
    saveConfig(cfg);
    return {
      toast: `已从列表移除 ${path.basename(removed) || removed}（未删除本地文件）`,
      state: clearedCommitDraft(),
    };
  },

  openFolder({ cfg }) {
    const repo = requireActive(cfg);
    openInFileManager(repo);
    return { toast: null, state: null };
  },

  /// 勾选只修改「本次提交是否包含该文件」的插件状态，不执行 git 命令（GitHub Desktop 模型）。
  toggleInclude({ cfg, args }) {
    const repo = requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const entries = selectionEntries(repo);
    const entry = findEntry(entries, filePath);
    if (!entry) throw new Error(`该文件已不在变更列表中：${filePath}`);
    if (entry.unmerged) throw new Error('冲突文件请在编辑器中解决后点击「标记已解决」');
    const key = pathKey(repo);
    const selectable = new Set(entries.filter((e) => !e.unmerged).map((e) => e.path));
    const next = new Set((cfg.excluded[key] || []).filter((p) => selectable.has(p)));
    if (next.has(filePath)) next.delete(filePath);
    else next.add(filePath);
    if (next.size) cfg.excluded[key] = [...next];
    else delete cfg.excluded[key];
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  includeAll({ cfg }) {
    const repo = requireActive(cfg);
    const entries = selectionEntries(repo);
    if (!entries.some((e) => !e.unmerged)) {
      throw new Error('没有可勾选的文件（冲突文件需先解决）');
    }
    const key = pathKey(repo);
    if (cfg.excluded[key]) {
      delete cfg.excluded[key];
      saveConfig(cfg);
    }
    return { toast: null, state: null };
  },

  excludeAll({ cfg }) {
    const repo = requireActive(cfg);
    const entries = selectionEntries(repo);
    const selectable = entries.filter((e) => !e.unmerged);
    if (!selectable.length) {
      throw new Error('没有可取消勾选的普通改动（冲突文件需先解决）');
    }
    const key = pathKey(repo);
    cfg.excluded[key] = selectable.map((e) => e.path);
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  markResolved({ cfg, args }) {
    const repo = requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const st = getStatus(repo);
    const entry = findEntry(st.entries, filePath);
    if (!entry) throw new Error(`该文件已不在变更列表中：${filePath}`);
    if (!entry.unmerged) throw new Error('该文件当前不是冲突状态');
    git(repo, ['add', '-A', '--', entry.path], { timeout: 12000 });
    // 解决冲突后默认包含在本次提交中。
    const key = pathKey(repo);
    if (Array.isArray(cfg.excluded[key])) {
      const next = cfg.excluded[key].filter((p) => p !== entry.path);
      if (next.length) cfg.excluded[key] = next;
      else delete cfg.excluded[key];
    }
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  viewDiff({ cfg, args }) {
    requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    cfg.selectedFile = filePath;
    cfg.selectedCommit = null;
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  commit({ cfg, state }) {
    const repo = requireActive(cfg);
    const summary = stateText(state, 'commitSummary').trim();
    const description = stateText(state, 'commitDescription').trim();
    const legacy = stateText(state, 'commitMessage').trim();
    const message = summary
      ? (description ? `${summary}\n\n${description}` : summary)
      : legacy;
    if (!message) throw new Error('请输入提交摘要');
    if (message.length > 5000) throw new Error('提交信息过长（最多 5000 字符）');
    const st = getStatus(repo);
    const conflicts = st.entries.filter((e) => e.unmerged).length;
    if (conflicts > 0) {
      throw new Error(`还有 ${conflicts} 个冲突文件未解决：请先解决并点击「标记已解决」后再提交`);
    }
    const key = pathKey(repo);
    const currentPaths = new Set(st.entries.map((e) => e.path));
    const excluded = new Set(
      (Array.isArray(cfg.excluded[key]) ? cfg.excluded[key] : []).filter((p) => currentPaths.has(p)),
    );
    const included = st.entries.filter((e) => !excluded.has(e.path));
    if (!included.length) {
      throw new Error(st.entries.length ? '没有勾选要提交的文件' : '没有可提交的改动');
    }
    // GitHub Desktop 模型：提交时清空 index，按本次勾选文件重建 index 后提交；
    // 未勾选的文件不会被提交，其工作区改动保持不变。
    git(repo, ['reset', '--', '.'], { timeout: 12000 });
    const oldRenamed = included.filter((e) => e.origPath).map((e) => e.origPath);
    for (let i = 0; i < oldRenamed.length; i += 100) {
      git(repo, ['update-index', '--force-remove', '--', ...oldRenamed.slice(i, i + 100)], { timeout: 12000 });
    }
    const paths = included.map((e) => e.path);
    for (let i = 0; i < paths.length; i += 100) {
      git(repo, ['add', '-A', '--', ...paths.slice(i, i + 100)], { timeout: 25000 });
    }
    const check = gitProbe(repo, ['diff', '--cached', '--name-only', '-z'], { timeout: 12000 });
    if (!check.ok) throw new Error(`检查暂存区失败：${cleanGitError(check.stderr || check.error || '')}`);
    if (!check.stdout.replace(/\0/g, '').trim()) {
      throw new Error('勾选的文件没有可提交的改动');
    }
    git(repo, ['commit', '-m', message], { timeout: 20000 });
    delete cfg.excluded[key];
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    const firstLine = clip(message.split(/\r?\n/)[0], 60);
    return {
      toast: `已提交：${firstLine}`,
      state: clearedCommitDraft(),
    };
  },

  switchBranch({ cfg, args }) {
    const repo = requireActive(cfg);
    const branch = requireStringArg(args, 'branch', '分支名').trim();
    const info = getBranches(repo);
    if (!info.ok) throw new Error(`读取分支失败：${info.error}`);
    if (!info.branches.some((b) => b.name === branch)) throw new Error(`本地没有分支：${branch}`);
    git(repo, ['switch', branch], { timeout: 15000 });
    resetSelection(cfg);
    clearExcluded(cfg, repo);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    cfg.filePage = 0;
    cfg.historyPage = 0;
    saveConfig(cfg);
    return { toast: null, state: clearedCommitDraft() };
  },

  createBranch({ cfg, state }) {
    const repo = requireActive(cfg);
    const branch = stateText(state, 'newBranch').trim();
    if (!branch) throw new Error('请输入新分支名');
    if (branch.length > 200) throw new Error('分支名过长');
    const check = gitProbe(repo, ['check-ref-format', '--branch', branch], { timeout: 8000 });
    if (!check.ok) throw new Error(`分支名不合法：${branch}`);
    git(repo, ['switch', '-c', branch], { timeout: 15000 });
    resetSelection(cfg);
    clearExcluded(cfg, repo);
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    cfg.filePage = 0;
    cfg.historyPage = 0;
    saveConfig(cfg);
    return {
      toast: null,
      state: { newBranch: '', ...clearedCommitDraft() },
    };
  },

  selectCommit({ cfg, args }) {
    const repo = requireActive(cfg);
    const hash = requireStringArg(args, 'hash', '提交哈希').trim();
    if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) throw new Error(`提交哈希不合法：${hash}`);
    const cached = loadCache().history[pathKey(repo)];
    const info = cached && cached.ok && Array.isArray(cached.commits)
      ? cached
      : getHistory(repo, 50);
    if (!info.ok) throw new Error(`读取历史失败：${info.error}`);
    if (!info.commits.some((c) => c.hash === hash)) throw new Error(`最近提交中找不到 ${hash}`);
    cfg.selectedCommit = hash;
    cfg.selectedFile = null;
    cfg.showAdd = false;
    cfg.confirmRemove = null;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  fetch({ cfg }) {
    const repo = requireActive(cfg);
    git(repo, ['fetch', '--prune'], { timeout: 25000 });
    return { toast: '已获取远程更新', state: null };
  },

  pull({ cfg }) {
    const repo = requireActive(cfg);
    const st = getStatus(repo);
    if (!st.branch.upstream) throw new Error('当前分支还没有设置上游分支，无法拉取');
    const res = gitProbe(repo, ['pull', '--ff-only'], { timeout: 25000 });
    if (!res.ok) {
      throw new Error(friendlyGitError(res.stderr || res.error || '拉取失败'));
    }
    return { toast: `已拉取 ${st.branch.upstream}`, state: null };
  },

  push({ cfg }) {
    const repo = requireActive(cfg);
    const st = getStatus(repo);
    if (st.branch.unborn) throw new Error('当前分支还没有提交，无法推送');
    if (st.branch.detached || !st.branch.head) throw new Error('当前处于分离 HEAD 状态，请先切换到分支再推送');
    const branch = st.branch.head;
    if (st.branch.upstream) {
      git(repo, ['push'], { timeout: 25000 });
      return { toast: `已推送 ${branch} 到 ${st.branch.upstream}`, state: null };
    }
    const remotes = getRemotes(repo);
    if (!remotes.length) throw new Error('当前仓库没有配置远程仓库（remote）');
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    git(repo, ['push', '-u', remote, branch], { timeout: 25000 });
    return { toast: `已推送并设置上游 ${remote}/${branch}`, state: null };
  },
};

/* ---------------- 入口 ---------------- */

// 纯界面操作只读缓存，不再重新跑 git 命令；修改仓库状态的动作则实时刷新。
const UI_ONLY_ACTIONS = new Set([
  'toggleAdd',
  'setAddMode',
  'setPage',
  'setTab',
  'selectRepo',
  'askRemove',
  'cancelRemove',
  'removeRepo',
  'viewDiff',
  'selectCommit',
  'openFolder',
]);
// 只切换「本次提交包含哪些文件」或当前查看的文件：复用缓存的 status / diff，不执行 git。
const CACHED_SUMMARY_ACTIONS = new Set([
  'toggleInclude',
  'includeAll',
  'excludeAll',
  'viewDiff',
]);
const DETAILS_ACTIONS = new Set([
  'addRepo',
  'initRepo',
  'cloneRepo',
  'commit',
  'switchBranch',
  'createBranch',
  'pull',
  'push',
  'refresh',
]);

function actionRenderOptions(action) {
  if (CACHED_SUMMARY_ACTIONS.has(action)) {
    return { fresh: false, detailsFresh: false, useCachedSummary: true };
  }
  if (UI_ONLY_ACTIONS.has(action)) return { fresh: false, detailsFresh: false };
  return { fresh: true, detailsFresh: DETAILS_ACTIONS.has(action) };
}

function respond(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  let request;
  try {
    request = JSON.parse(lines[lines.length - 1] || '{}');
  } catch (err) {
    respond({ ok: false, error: `请求不是合法 JSON：${err.message}` });
    return;
  }
  if (!request || typeof request !== 'object') {
    respond({ ok: false, error: '请求必须是 JSON 对象' });
    return;
  }
  const requestState = request.state && typeof request.state === 'object' && !Array.isArray(request.state)
    ? request.state
    : {};

  try {
    if (request.method === 'render' || request.method === 'action') {
      if (request.pageId !== 'git') {
        throw new Error(`未知页面：${request.pageId || '(空)'}`);
      }
      if (request.method === 'render') {
        const page = renderPage(loadConfig(), { fresh: true, detailsFresh: true, state: requestState });
        respond({ ok: true, ui: page.ui, topbar: page.topbar });
      } else {
        const action = typeof request.action === 'string' ? request.action : '';
        const handler = handlers[action];
        if (!handler) throw new Error(`未知 action：${action || '(空)'}`);
        const cfg = loadConfig();
        const result = await handler({
          cfg,
          args: request.args && typeof request.args === 'object' ? request.args : {},
          state: requestState,
        });
        const nextState = {
          ...requestState,
          ...(result && result.state && typeof result.state === 'object' ? result.state : {}),
        };
        const renderOptions = {
          ...actionRenderOptions(action),
          ...(result && result.renderOptions && typeof result.renderOptions === 'object'
            ? result.renderOptions
            : {}),
          state: nextState,
        };
        const page = renderPage(cfg, renderOptions);
        const response = { ok: true, ui: page.ui, topbar: page.topbar };
        if (result && result.toast) response.toast = result.toast;
        if (result && result.state && Object.keys(result.state).length) response.state = result.state;
        respond(response);
      }
    } else {
      respond({ ok: false, error: `不支持的方法：${request.method}` });
    }
  } catch (err) {
    respond({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

await main();
