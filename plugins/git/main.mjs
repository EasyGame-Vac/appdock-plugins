// AppDock 「Git 项目」插件：类似 GitHub Desktop 的本地 Git 仓库管理。
//
// 协议：每次 render / action 由宿主启动一次短进程，stdin 传入 JSON，stdout 输出一份 JSON。
// 输入框内容通过 request.state 传入，action 可用响应的 state 字段清空/更新宿主输入框。
// 插件自身配置保存在 APPDOCK_PLUGIN_DATA_DIR（宿主提供）或 %APPDATA%\AppDock\plugin-data\git.projects。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const PLUGIN_ID = 'git.projects';
const MAX_REPOS_SHOWN = 12;
const MAX_FILES_PER_SECTION = 12;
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
        diffs: parsed.diffs && typeof parsed.diffs === 'object' ? parsed.diffs : {},
        commitDiffs: parsed.commitDiffs && typeof parsed.commitDiffs === 'object' ? parsed.commitDiffs : {},
      };
    }
  } catch {
    // 缓存只用于加速界面切换，缺失或损坏时回退到实时读取 git。
  }
  return { repos: {}, branches: {}, history: {}, diffs: {}, commitDiffs: {} };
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
    selectedStaged: false,
    selectedCommit: null,
    showClone: false,
    showAdd: false,
    tab: 'changes',
  };
}

const PAGES = ['changes', 'history'];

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
  cfg.selectedStaged = parsed.selectedStaged === true;
  cfg.selectedCommit = typeof parsed.selectedCommit === 'string' && parsed.selectedCommit ? parsed.selectedCommit : null;
  cfg.showClone = parsed.showClone === true;
  cfg.showAdd = parsed.showAdd === true;
  cfg.tab = PAGES.includes(parsed.tab) ? parsed.tab : 'changes';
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
      throw new Error(`git ${subcommand} 执行超时（${Math.round(timeout / 1000)} 秒）`);
    }
    throw new Error(`执行 git 失败：${res.error.message}`);
  }
  if (res.status !== 0 && !opts.allowFail) {
    const text = (res.stderr || '').trim() || (res.stdout || '').trim() || `退出码 ${res.status}`;
    throw new Error(cleanGitError(text));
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

function hasHead(repo) {
  return gitProbe(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 8000 }).ok;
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

function stagedEntries(entries) {
  return entries.filter((e) => !e.untracked && !e.unmerged && e.staged !== '.');
}

function unstagedEntries(entries) {
  return entries.filter((e) => e.untracked || e.unmerged || (e.worktree !== '.' && e.worktree !== '?'));
}

function readRepoSummary(repoPath) {
  const name = path.basename(repoPath) || repoPath;
  try {
    const st = getStatus(repoPath);
    const staged = stagedEntries(st.entries);
    const unstaged = unstagedEntries(st.entries);
    return {
      ok: true,
      path: repoPath,
      name,
      branch: st.branch,
      entries: st.entries,
      staged,
      unstaged,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      path: repoPath,
      name,
      branch: null,
      entries: [],
      staged: [],
      unstaged: [],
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

function getFileDiff(repo, entry, staged) {
  if (!entry) return '该文件已不在变更列表中。';
  if (!staged && entry.untracked) {
    return untrackedPreview(repo, entry.path);
  }
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-color'];
  if (staged) args.push('--cached');
  args.push('--', entry.path);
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
    staged: s.ok === true ? stagedEntries(s.entries || []) : [],
    unstaged: s.ok === true ? unstagedEntries(s.entries || []) : [],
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
  const toSummarize = cfg.repos.slice(0, MAX_REPOS_SHOWN);
  if (activePath && !toSummarize.some((r) => samePath(r, activePath))) toSummarize.push(activePath);
  for (const repo of toSummarize) {
    const key = pathKey(repo);
    const cached = !fresh ? summaryFromCache(cache.repos[key]) : null;
    if (cached) {
      summaries.set(key, cached);
    } else {
      const summary = readRepoSummary(repo);
      summaries.set(key, summary);
      cacheSummary(cache, summary);
      cacheChanged = true;
    }
  }
  const active = activePath ? (summaries.get(pathKey(activePath)) || null) : null;
  if (active && active.ok) {
    const activeKey = pathKey(activePath);
    if (detailsFresh || !cache.branches[activeKey] || !cache.history[activeKey]) {
      cache.branches[activeKey] = getBranches(activePath);
      cache.history[activeKey] = active.branch.unborn
        ? { ok: true, commits: [], error: null }
        : getHistory(activePath);
      cacheChanged = true;
    }
    active.branches = cache.branches[activeKey];
    active.history = cache.history[activeKey];
  }
  if (cacheChanged) saveCache(cache);
  return { cfg, activePath, summaries, active, cache, fresh };
}

function cachedFileDiff(ctx, repo, entry, staged) {
  if (!entry) return '该文件已不在变更列表中。';
  const key = `${pathKey(repo)}|${staged ? 'staged' : 'worktree'}|${entry.path}`;
  const existing = ctx.cache.diffs[key];
  if (typeof existing === 'string') return existing;
  const diff = getFileDiff(repo, entry, staged);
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

function repoSummaryOf(ctx, repo) {
  return ctx.summaries.get(pathKey(repo)) || readRepoSummary(repo);
}

function icon(name, size, tone) {
  return { type: 'icon', name, size, tone };
}

function checkbox(key, checked, label, action, args = {}) {
  return { type: 'checkbox', key, checked: Boolean(checked), label, action, args };
}

function addRepoControls() {
  return col(6, [
    inputNode('repoPath', '本地仓库路径，例如 E:\\Projects\\repo', {
      label: '本地仓库路径',
      grow: false,
      submitAction: 'addRepo',
    }),
    row([
      btn('add-repo-btn', '添加', 'addRepo', {}, { icon: 'plus', tone: 'accent', primary: true, grow: true }),
      btn('init-repo-btn', '初始化', 'initRepo', {}, { tone: 'default', grow: true }),
    ], { gap: 6 }),
  ]);
}

function cloneControls(cfg) {
  const toggle = btn(
    'toggle-clone-btn',
    cfg.showClone ? '收起克隆' : '克隆远程仓库',
    'toggleClone',
    {},
    { icon: 'download', tone: 'muted' },
  );
  if (!cfg.showClone) return row([toggle]);
  return col(6, [
    row([toggle]),
    inputNode('cloneUrl', '远程仓库地址，例如 https://github.com/owner/repo.git', {
      label: '克隆地址',
      grow: false,
    }),
    inputNode('clonePath', '克隆到本地目录，例如 E:\\Projects\\repo', {
      label: '克隆目标目录',
      grow: false,
      submitAction: 'cloneRepo',
    }),
    row([btn('clone-repo-btn', '克隆', 'cloneRepo', {}, { icon: 'download', tone: 'default' })]),
  ]);
}

function repoRows(ctx) {
  const { cfg } = ctx;
  const list = [];
  const shown = cfg.repos.slice(0, MAX_REPOS_SHOWN);
  shown.forEach((repo, index) => {
    const summary = repoSummaryOf(ctx, repo);
    const isActive = ctx.activePath ? samePath(repo, ctx.activePath) : false;
    const rowChildren = [
      btn(`repo-open-${index}`, summary.name, 'selectRepo', { path: repo }, {
        icon: isActive ? 'folder' : undefined,
        tone: isActive ? 'accent' : 'default',
        grow: true,
        align: 'start',
      }),
    ];
    if (!summary.ok) {
      rowChildren.push(badge('错误', 'danger'));
    } else {
      const dirty = summary.staged.length + summary.unstaged.length;
      if (dirty > 0) rowChildren.push(badge(`${dirty}`, isActive ? 'accent' : 'muted'));
    }
    list.push(row(rowChildren, { gap: 4, align: 'center' }));
  });
  if (cfg.repos.length > MAX_REPOS_SHOWN) {
    list.push(txt(`还有 ${cfg.repos.length - MAX_REPOS_SHOWN} 个仓库未显示。`, {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
  }
  if (!cfg.repos.length) {
    list.push(txt('暂无仓库。使用上方输入添加本地仓库，或初始化 / 克隆新仓库。', {
      size: 'small',
      tone: 'muted',
      wrap: true,
    }));
  }
  return list;
}

function repoPanel(ctx) {
  const { cfg } = ctx;
  const showAdd = cfg.showAdd || !cfg.repos.length;
  const children = [];
  if (showAdd) {
    children.push(addRepoControls());
    children.push(cloneControls(cfg));
    children.push(divider());
  }
  const rows = repoRows(ctx);
  if (rows.length) {
    const height = Math.min(rows.length * 36 + 4, 150);
    children.push(col(4, rows, { height, scroll: rows.length > 4, padY: 2 }));
  }
  return col(8, children);
}

function buildChangedFiles(a) {
  return (a.entries || []).map((entry) => {
    const hasStaged = !entry.untracked && !entry.unmerged && entry.staged !== '.';
    const hasUnstaged = entry.untracked || entry.unmerged || (entry.worktree !== '.' && entry.worktree !== '?');
    const code = hasUnstaged
      ? (entry.untracked ? '?' : (entry.unmerged ? 'U' : entry.worktree))
      : entry.staged;
    return { entry, hasStaged, hasUnstaged, code };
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
  const shown = files.slice(0, 40);
  shown.forEach((item, index) => {
    const entry = item.entry;
    const info = codeInfo(item.code);
    const label = entry.origPath ? `${entry.path} ← ${entry.origPath}` : entry.path;
    const selected = selectedPath === entry.path;
    nodes.push(row([
      checkbox(`file-check-${index}`, item.hasStaged, `暂存或取消暂存 ${entry.path}`, 'toggleStage', {
        path: entry.path,
      }),
      badge(info.short, info.tone),
      btn(`file-open-${index}`, label, 'viewDiff', {
        path: entry.path,
        staged: item.hasStaged && !item.hasUnstaged,
      }, {
        grow: true,
        align: 'start',
        tone: selected ? 'accent' : 'default',
      }),
    ], { gap: 6, align: 'center' }));
  });
  if (files.length > shown.length) {
    nodes.push(txt(`还有 ${files.length - shown.length} 个文件未显示，可先全部暂存。`, {
      size: 'micro',
      tone: 'muted',
      wrap: true,
    }));
  }
  if (!nodes.length) {
    nodes.push(txt('工作区干净，没有待提交的改动。', { size: 'small', tone: 'muted', wrap: true }));
  }
  return nodes;
}

function commitBox(ctx) {
  const a = ctx.active;
  const staged = a.staged;
  return col(6, [
    inputNode('commitSummary', '摘要（必填）', {
      label: '提交摘要',
      grow: false,
    }),
    inputNode('commitDescription', '描述（可选）', {
      label: '提交描述',
      multiline: true,
      grow: false,
    }),
    btn(
      'commit-btn',
      staged.length
        ? `提交 ${staged.length} 个文件到 ${a.branch.label}`
        : `提交到 ${a.branch.label}`,
      'commit',
      {},
      {
        icon: 'check',
        tone: 'accent',
        primary: true,
        grow: true,
        disabled: staged.length === 0,
      },
    ),
  ], { gap: 6 });
}

function branchListNodes(ctx) {
  const a = ctx.active;
  const info = a.branches || { ok: true, branches: [], error: null };
  if (!info.ok) {
    return [
      txt(`读取分支失败：${info.error}`, { size: 'small', tone: 'danger', wrap: true, maxLines: 3 }),
      row([
        inputNode('newBranch', '新分支名', { label: '新分支名', grow: true, submitAction: 'createBranch' }),
        btn('create-branch-btn', '创建', 'createBranch', {}, { icon: 'plus', tone: 'default' }),
      ], { gap: 6 }),
    ];
  }
  const children = [
    row([
      txt(`分支 · ${info.branches.length}`, { size: 'small', tone: 'muted', grow: true }),
    ]),
  ];
  const shown = info.branches.slice(0, MAX_BRANCHES_SHOWN);
  shown.forEach((b, index) => {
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
  if (info.branches.length > MAX_BRANCHES_SHOWN) {
    children.push(txt(`还有 ${info.branches.length - MAX_BRANCHES_SHOWN} 个分支未显示。`, {
      size: 'micro',
      tone: 'muted',
    }));
  }
  children.push(row([
    inputNode('newBranch', '新分支名', {
      label: '新分支名',
      grow: true,
      submitAction: 'createBranch',
    }),
    btn('create-branch-btn', '创建', 'createBranch', {}, { icon: 'plus', tone: 'default' }),
  ], { gap: 6 }));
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
  commits.slice(0, MAX_HISTORY_SHOWN).forEach((commit, index) => {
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
  if (cfg.tab !== 'changes' && cfg.tab !== 'history') cfg.tab = 'changes';
  const header = row([
    icon('folder', 14, 'header-muted'),
    txt('仓库', { size: 'body', tone: 'header', grow: true }),
    txt(`${cfg.repos.length} 个`, { size: 'micro', tone: 'header-muted' }),
  ], { gap: 6, align: 'center', padX: 14, padY: 10, surface: 'header' });
  const children = [repoPanel(ctx), divider()];

  if (!a?.ok) {
    children.push(txt(
      a ? `无法读取 ${a.name}：${a.error}` : '在左侧添加、初始化或克隆一个本地仓库后开始使用。',
      { size: 'small', tone: a ? 'danger' : 'muted', wrap: true },
    ));
    return col(0, [
      header,
      col(12, children, { padX: 14, padY: 10, grow: true }),
    ], { width: 372, surface: 'panel' });
  }

  const files = buildChangedFiles(a);
  const selectedFile = effectiveFile(cfg, files);
  children.push(row([
    btn('tab-changes-btn', files.length ? `变更 · ${files.length}` : '变更', 'setTab', { tab: 'changes' }, {
      tone: cfg.tab === 'changes' ? 'accent' : 'muted',
      grow: true,
    }),
    btn('tab-history-btn', '历史', 'setTab', { tab: 'history' }, {
      tone: cfg.tab === 'history' ? 'accent' : 'muted',
      grow: true,
    }),
  ], { gap: 6 }));

  if (cfg.tab === 'changes') {
    const stagedCount = a.staged.length;
    const unstagedCount = a.unstaged.length;
    children.push(row([
      txt(`更改 ${files.length} 个文件`, { size: 'small', tone: 'muted', grow: true }),
      btn('stage-all-btn', '全部暂存', 'stageAll', {}, {
        icon: 'plus',
        tone: 'muted',
        disabled: unstagedCount === 0,
      }),
      btn('unstage-all-btn', '全部取消', 'unstageAll', {}, {
        tone: 'muted',
        disabled: stagedCount === 0,
      }),
    ], { gap: 6 }));
    children.push(col(4, fileListNodes(ctx, files, selectedFile?.entry.path || null), {
      grow: true,
      scroll: true,
      padY: 2,
    }));
    children.push(divider());
    children.push(commitBox(ctx));
  } else {
    const info = a.history || { ok: true, commits: [], error: null };
    const commits = info.ok ? info.commits : [];
    const selected = effectiveCommit(cfg, commits);
    const list = [
      ...branchListNodes(ctx),
      divider(),
      txt(`最近提交 · ${commits.length}`, { size: 'small', tone: 'muted' }),
    ];
    if (!info.ok) {
      list.push(txt(`读取提交历史失败：${info.error}`, {
        size: 'small',
        tone: 'danger',
        wrap: true,
        maxLines: 3,
      }));
    } else {
      list.push(...commitListNodes(ctx, commits, selected?.hash || null));
    }
    children.push(col(4, list, { grow: true, scroll: true, padY: 2 }));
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
  if (ctx.cfg.tab === 'history') {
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
      txt(selectedFile.hasUnstaged ? '未暂存差异' : '已暂存差异', {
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
      txt('在左侧添加、初始化或克隆一个本地仓库，然后在这里查看变更、提交、分支和远程同步。', {
        size: 'small',
        tone: 'muted',
        wrap: true,
      }),
    ], { gap: 8, padX: 18, padY: 22, grow: true, surface: 'panel' });
  }
  if (!a?.ok) {
    return col(10, [
      icon('info', 24, 'danger'),
      txt(a ? `${a.name} 无法读取` : '仓库信息不可用', { size: 'title', tone: 'danger' }),
      txt(a?.error || '', { size: 'small', tone: 'danger', wrap: true, maxLines: 4 }),
    ], { gap: 8, padX: 18, padY: 22, grow: true, surface: 'panel' });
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

  const files = buildChangedFiles(a);
  const selectedFile = effectiveFile(ctx.cfg, files);
  let selectedCommit = null;
  if (ctx.cfg.tab === 'history') {
    const info = a.history || { ok: false, commits: [], error: '未读取历史' };
    const commits = info.ok ? info.commits : [];
    selectedCommit = effectiveCommit(ctx.cfg, commits);
  }
  const header = rightHeader(ctx, selectedFile, selectedCommit);
  let diffNodes = [];
  if (ctx.cfg.tab === 'history') {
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
    const stagedOnly = selectedFile.hasStaged && !selectedFile.hasUnstaged;
    diffNodes = diffBlocks(cachedFileDiff(ctx, a.path, selectedFile.entry, stagedOnly));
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

function repoActionButtons(ctx) {
  const { cfg } = ctx;
  const a = ctx.active;
  const addOpen = cfg.showAdd && cfg.repos.length > 0;
  const addBtn = btn('toggle-add-btn', addOpen ? '收起添加' : '添加仓库', 'toggleAdd', {}, {
    icon: addOpen ? 'close' : 'plus',
    tone: addOpen ? 'muted' : 'accent',
  });
  if (!a?.ok) return [addBtn];
  return [
    addBtn,
    btn('sync-fetch-btn', '获取', 'fetch', {}, { icon: 'download', tone: 'default' }),
    btn('sync-pull-btn', '拉取', 'pull', {}, { icon: 'arrow-left', tone: 'default' }),
    btn('sync-push-btn', '推送', 'push', {}, { icon: 'arrow-right', tone: 'default' }),
    btn('open-folder-btn', '打开目录', 'openFolder', {}, { icon: 'folder', tone: 'muted' }),
    btn('repo-remove-btn', '移除', 'removeRepo', { path: a.path }, { icon: 'trash', tone: 'muted' }),
  ];
}

function renderPage(cfg, options = {}) {
  if (cfg.tab !== 'changes' && cfg.tab !== 'history') cfg.tab = 'changes';
  const ctx = buildContext(cfg, options);
  if (ctx.fresh && options.detailsFresh !== false && ctx.active?.ok) {
    const info = ctx.active.history;
    const latest = info?.ok ? info.commits?.[0] : null;
    if (latest) cachedCommitDiff(ctx, ctx.activePath, latest.hash);
  }
  const header = row([
    icon('code', 18, 'accent'),
    txt('Git 项目', { size: 'title' }),
    txt('', { grow: true }),
    ...repoActionButtons(ctx),
    btn('page-refresh-btn', '刷新', 'refresh', {}, { icon: 'refresh', tone: 'muted' }),
  ], { gap: 8, align: 'center' });
  return col(12, [
    header,
    divider(),
    row([leftPane(ctx), rightPane(ctx)], { gap: 20, grow: true, align: 'stretch' }),
  ], { grow: true });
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

function unstageEntry(repo, entry, withHead) {
  const targets = [entry.path];
  if (entry.origPath) targets.push(entry.origPath);
  if (withHead) {
    // 重命名条目同时涉及新路径与原路径，两个都要取消暂存，否则会残留一条已暂存的删除记录。
    git(repo, ['restore', '--staged', '--', ...targets], { timeout: 12000 });
  } else {
    git(repo, ['rm', '--cached', '-r', '-q', '--', ...targets], { timeout: 12000 });
  }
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
    const detail = cleanGitError(res.stderr || res.error || '');
    throw new Error(`不是 Git 仓库：${dir}${detail ? `（${detail}）` : ''}`);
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
  cfg.selectedStaged = false;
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
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  toggleAdd({ cfg }) {
    cfg.showAdd = !cfg.showAdd;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  toggleClone({ cfg }) {
    cfg.showClone = !cfg.showClone;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  addRepo({ cfg, state }) {
    const dir = normalizeRepoInput(stateText(state, 'repoPath'), '仓库路径');
    const root = resolveRepoRoot(dir);
    addRepoToConfig(cfg, root);
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.showClone = false;
    cfg.tab = 'changes';
    saveConfig(cfg);
    return {
      toast: `已添加仓库：${path.basename(root) || root}`,
      state: { repoPath: '', commitMessage: '' },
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
    cfg.showClone = false;
    cfg.tab = 'changes';
    saveConfig(cfg);
    return {
      toast: `已初始化仓库：${path.basename(root) || root}`,
      state: { repoPath: '', commitMessage: '' },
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
    }
    git(path.dirname(target), ['clone', '--', url, target], { timeout: 22000 });
    const root = resolveRepoRoot(target);
    addRepoToConfig(cfg, root);
    resetSelection(cfg);
    cfg.showAdd = false;
    cfg.showClone = false;
    cfg.tab = 'changes';
    saveConfig(cfg);
    return {
      toast: `已克隆仓库：${path.basename(root) || root}`,
      state: { cloneUrl: '', clonePath: '', commitMessage: '' },
    };
  },

  selectRepo({ cfg, args }) {
    const requested = requireStringArg(args, 'path', '仓库路径');
    const repo = cfg.repos.find((r) => samePath(r, requested));
    if (!repo) throw new Error(`仓库不在列表中：${requested}`);
    cfg.active = repo;
    resetSelection(cfg);
    cfg.tab = 'changes';
    saveConfig(cfg);
    return {
      toast: `已切换到仓库：${path.basename(repo) || repo}`,
      state: { commitMessage: '' },
    };
  },

  removeRepo({ cfg, args }) {
    const requested = requireStringArg(args, 'path', '仓库路径');
    const idx = cfg.repos.findIndex((r) => samePath(r, requested));
    if (idx < 0) throw new Error(`仓库不在列表中：${requested}`);
    const [removed] = cfg.repos.splice(idx, 1);
    if (cfg.active && samePath(cfg.active, removed)) {
      cfg.active = cfg.repos.length ? cfg.repos[0] : null;
    }
    resetSelection(cfg);
    saveConfig(cfg);
    return {
      toast: `已从列表移除 ${path.basename(removed) || removed}（未删除本地文件）`,
      state: { commitMessage: '' },
    };
  },

  openFolder({ cfg }) {
    const repo = requireActive(cfg);
    openInFileManager(repo);
    return { toast: '已在文件管理器中打开仓库目录', state: null };
  },

  stage({ cfg, args }) {
    const repo = requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const st = getStatus(repo);
    const entry = findEntry(unstagedEntries(st.entries), filePath);
    if (!entry) throw new Error(`该文件没有未暂存的改动：${filePath}`);
    git(repo, ['add', '-A', '--', entry.path], { timeout: 12000 });
    return { toast: `已暂存 ${entry.path}`, state: null };
  },

  unstage({ cfg, args }) {
    const repo = requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const st = getStatus(repo);
    const entry = findEntry(stagedEntries(st.entries), filePath);
    if (!entry) throw new Error(`该文件没有已暂存的改动：${filePath}`);
    unstageEntry(repo, entry, hasHead(repo));
    return { toast: `已取消暂存 ${entry.path}`, state: null };
  },

  toggleStage({ cfg, args }) {
    const repo = requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const st = getStatus(repo);
    const entry = findEntry(st.entries, filePath);
    if (!entry) throw new Error(`该文件已不在变更列表中：${filePath}`);
    const hasStaged = !entry.untracked && !entry.unmerged && entry.staged !== '.';
    if (hasStaged) {
      unstageEntry(repo, entry, hasHead(repo));
      return { toast: `已取消暂存 ${entry.path}`, state: null };
    }
    git(repo, ['add', '-A', '--', entry.path], { timeout: 12000 });
    return { toast: `已暂存 ${entry.path}`, state: null };
  },

  stageAll({ cfg }) {
    const repo = requireActive(cfg);
    const st = getStatus(repo);
    const unstaged = unstagedEntries(st.entries);
    if (!unstaged.length) return { toast: '没有需要暂存的改动', state: null };
    git(repo, ['add', '-A'], { timeout: 15000 });
    return { toast: `已暂存 ${unstaged.length} 个文件`, state: null };
  },

  unstageAll({ cfg }) {
    const repo = requireActive(cfg);
    const st = getStatus(repo);
    const staged = stagedEntries(st.entries);
    if (!staged.length) return { toast: '没有已暂存的改动', state: null };
    const withHead = hasHead(repo);
    for (const entry of staged) {
      unstageEntry(repo, entry, withHead);
    }
    return { toast: `已取消暂存 ${staged.length} 个文件`, state: null };
  },

  viewDiff({ cfg, args }) {
    requireActive(cfg);
    const filePath = requireStringArg(args, 'path', '文件路径');
    const staged = args.staged === true;
    cfg.selectedFile = filePath;
    cfg.selectedStaged = staged;
    cfg.selectedCommit = null;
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
    const staged = stagedEntries(st.entries);
    if (!staged.length) throw new Error('没有已暂存的改动，请先暂存要提交的文件');
    git(repo, ['commit', '-m', message], { timeout: 25000 });
    resetSelection(cfg);
    saveConfig(cfg);
    const firstLine = clip(message.split(/\r?\n/)[0], 60);
    return {
      toast: `已提交：${firstLine}`,
      state: { commitSummary: '', commitDescription: '', commitMessage: '' },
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
    saveConfig(cfg);
    return { toast: `已切换到分支 ${branch}`, state: { commitMessage: '' } };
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
    saveConfig(cfg);
    return {
      toast: `已创建并切换到分支 ${branch}`,
      state: { newBranch: '', commitMessage: '' },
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
    cfg.selectedStaged = false;
    saveConfig(cfg);
    return { toast: null, state: null };
  },

  fetch({ cfg }) {
    const repo = requireActive(cfg);
    git(repo, ['fetch', '--prune'], { timeout: 24000 });
    return { toast: '已获取远程更新', state: null };
  },

  pull({ cfg }) {
    const repo = requireActive(cfg);
    const st = getStatus(repo);
    if (!st.branch.upstream) throw new Error('当前分支还没有设置上游分支，无法拉取');
    const res = gitProbe(repo, ['pull', '--ff-only'], { timeout: 24000 });
    if (!res.ok) {
      const detail = cleanGitError(res.stderr || res.error || '');
      throw new Error(`拉取失败：${detail}${/fast-forward/i.test(detail) ? '（本地分支与远程已分叉，请先手动合并或变基）' : ''}`);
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
      git(repo, ['push'], { timeout: 24000 });
      return { toast: `已推送 ${branch} 到 ${st.branch.upstream}`, state: null };
    }
    const remotes = getRemotes(repo);
    if (!remotes.length) throw new Error('当前仓库没有配置远程仓库（remote）');
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    git(repo, ['push', '-u', remote, branch], { timeout: 24000 });
    return { toast: `已推送并设置上游 ${remote}/${branch}`, state: null };
  },
};

/* ---------------- 入口 ---------------- */

// 纯界面操作只读缓存，不再重新跑 git 命令；修改仓库状态的动作则实时刷新。
const UI_ONLY_ACTIONS = new Set([
  'toggleAdd',
  'toggleClone',
  'setTab',
  'selectRepo',
  'removeRepo',
  'viewDiff',
  'selectCommit',
  'openFolder',
]);
const DETAILS_ACTIONS = new Set([
  'addRepo',
  'initRepo',
  'cloneRepo',
  'commit',
  'switchBranch',
  'createBranch',
  'pull',
  'refresh',
]);

function actionRenderOptions(action) {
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
        respond({ ok: true, ui: renderPage(loadConfig(), { fresh: true, detailsFresh: true }) });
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
        const ui = renderPage(loadConfig(), actionRenderOptions(action));
        const response = { ok: true, ui };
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
