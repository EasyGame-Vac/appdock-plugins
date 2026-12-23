#!/usr/bin/env node
// 官方插件索引与自营多插件仓库的结构校验（不访问网络，保证 CI 稳定）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OWN_REPO = 'EasyGame-Vac/appdock-plugins';
const ALLOWED_ICONS = new Set([
  'terminal', 'folder', 'refresh', 'play', 'stop', 'download', 'note', 'music',
  'grid', 'sparkle', 'info', 'shield', 'close', 'plus', 'arrow-right', 'arrow-left',
  'console', 'updates', 'activity', 'clock', 'system', 'code', 'design', 'media',
  'gamepad', 'monitor', 'sun', 'moon', 'gear', 'bell', 'search', 'check', 'trash',
  'volume', 'volume-off', 'pin', 'prev', 'next', 'pause',
]);

const errors = [];
function fail(msg) {
  errors.push(msg);
}
function readJson(rel) {
  const file = path.join(root, rel);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`${rel}: 无法解析 JSON：${e.message}`);
    return null;
  }
}
function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 64
    && /^[A-Za-z0-9._-]+$/.test(id) && !id.startsWith('.');
}
function validRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.startsWith('/') || p.startsWith('\\')) return false;
  return p.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..' && !part.includes(':'));
}
function validLocaleTag(tag) {
  return typeof tag === 'string' && tag.trim().length > 0 && tag.trim().length <= 35
    && /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{1,8})*$/.test(tag.trim());
}
function normalizeLocale(tag) {
  return String(tag || '').trim().replace(/_/g, '-').toLowerCase();
}
function placeholders(text) {
  return [...String(text).matchAll(/\{[^{}]*\}/g)].map((m) => m[0]).sort();
}
function validateLocalePacks(manifest, rel) {
  if (manifest.locales === undefined || manifest.locales === null) return [];
  if (!Array.isArray(manifest.locales)) {
    fail(`${rel}/plugin.json: locales 必须是语言标签字符串数组`);
    return [];
  }
  if (manifest.locales.length > 16) fail(`${rel}/plugin.json: locales 最多声明 16 种语言`);
  const declared = [];
  const seen = new Set();
  for (const [i, tag] of manifest.locales.entries()) {
    const label = `${rel}/plugin.json: locales[${i}]`;
    if (!validLocaleTag(tag)) {
      fail(`${label} 不是有效语言标签：${JSON.stringify(tag)}`);
      continue;
    }
    const norm = normalizeLocale(tag);
    if (seen.has(norm)) fail(`${label} 语言标签重复：${tag}`);
    else {
      seen.add(norm);
      declared.push(norm);
    }
  }
  if (declared.length === 0) return declared;
  const localeDir = path.join(root, rel, 'locales');
  let files;
  try {
    files = fs.readdirSync(localeDir).filter((name) => name.endsWith('.json'));
  } catch (e) {
    fail(`${rel}: 声明了 locales 但无法读取 locales 目录：${e.message}`);
    return declared;
  }
  const found = new Map();
  for (const file of files) {
    const relPath = `${rel}/locales/${file}`;
    const pack = readJson(relPath);
    if (!pack) continue;
    if (pack._template === true) {
      fail(`${relPath}: 仍是未启用的模板文件（_template: true）`);
      continue;
    }
    if (!validLocaleTag(pack.locale)) fail(`${relPath}: locale 字段不是有效语言标签`);
    if (typeof pack.name !== 'string' || !pack.name.trim()) fail(`${relPath}: 缺少 name`);
    if (!pack.messages || typeof pack.messages !== 'object' || Array.isArray(pack.messages)) {
      fail(`${relPath}: messages 必须是对象`);
      continue;
    }
    let count = 0;
    for (const [key, value] of Object.entries(pack.messages)) {
      if (typeof value !== 'string' || !value.trim()) {
        fail(`${relPath}: ${JSON.stringify(key)} 的译文必须是非空字符串`);
        continue;
      }
      count += 1;
      if (/[{}]/.test(key) && JSON.stringify(placeholders(key)) !== JSON.stringify(placeholders(value))) {
        fail(`${relPath}: ${JSON.stringify(key)} 的占位符与译文不一致`);
      }
    }
    if (count === 0) fail(`${relPath}: messages 为空`);
    if (validLocaleTag(pack.locale)) found.set(normalizeLocale(pack.locale), relPath);
  }
  for (const tag of declared) {
    if (!found.has(tag)) fail(`${rel}: 声明了语言包 ${tag}，但 locales 目录中缺少对应的有效 .json 文件`);
  }
  return declared;
}

const PALETTE_COLOR_FIELDS = [
  'bg', 'topbar', 'sidebar', 'drawerBg', 'drawerBgDeep', 'modalBg', 'modalBgDeep', 'toastBg',
  'text', 'text2', 'muted', 'ink', 'accent', 'accent2', 'warn', 'warnSoft', 'ok', 'okSoft',
  'danger', 'dangerSoft', 'overlayRgb', 'scrim',
];
const PALETTE_GAIN_FIELDS = ['overlayGain', 'scrimGain'];
const PALETTE_FIELDS = new Set([...PALETTE_COLOR_FIELDS, ...PALETTE_GAIN_FIELDS]);

function validatePalette(palette, where) {
  if (!palette || typeof palette !== 'object' || Array.isArray(palette)) {
    fail(`${where}: 必须是对象`);
    return;
  }
  for (const key of Object.keys(palette)) {
    if (!PALETTE_FIELDS.has(key)) fail(`${where}: 包含未知字段 ${key}`);
  }
  for (const key of PALETTE_COLOR_FIELDS) {
    const v = palette[key];
    if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v.trim())) {
      fail(`${where}.${key}: 必须是 #RRGGBB 颜色`);
    }
  }
  for (const key of PALETTE_GAIN_FIELDS) {
    const v = palette[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2) {
      fail(`${where}.${key}: 必须是 0..=2 的数字`);
    }
  }
}

function validateThemes(themes, where) {
  if (!Array.isArray(themes)) {
    fail(`${where}: themes 必须是数组`);
    return;
  }
  if (themes.length > 16) fail(`${where}: 最多声明 16 套主题`);
  const seenIds = new Set();
  for (const [i, theme] of themes.entries()) {
    const label = `${where} 第 ${i + 1} 套主题`;
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
      fail(`${label}: 必须是对象`);
      continue;
    }
    if (!validId(theme.id)) fail(`${label}: id 不合法`);
    else if (seenIds.has(theme.id)) fail(`${label}: 主题 id 重复 ${theme.id}`);
    else seenIds.add(theme.id);
    if (typeof theme.name !== 'string' || !theme.name.trim()) fail(`${label}: 缺少 name`);
    else if ([...theme.name.trim()].length > 48) fail(`${label}: name 超过 48 字符`);
    if (theme.description !== undefined && theme.description !== null) {
      if (typeof theme.description !== 'string') fail(`${label}: description 必须是字符串`);
      else if ([...theme.description.trim()].length > 240) fail(`${label}: description 超过 240 字符`);
    }
    if (theme.dark === undefined) fail(`${label}: 缺少 dark 调色板`);
    else validatePalette(theme.dark, `${label}.dark`);
    if (theme.light === undefined) fail(`${label}: 缺少 light 调色板`);
    else validatePalette(theme.light, `${label}.light`);
  }
}

// 1. 多插件仓库集合清单 + 子插件 plugin.json
const collection = readJson('appdock-plugins.json');
const ownPlugins = new Map();
if (collection) {
  if (collection.schemaVersion !== 1) fail('appdock-plugins.json: schemaVersion 必须为 1');
  if (!Array.isArray(collection.plugins) || collection.plugins.length === 0) {
    fail('appdock-plugins.json: plugins 必须是非空数组');
  } else {
    const seenPaths = new Set();
    for (const [i, item] of collection.plugins.entries()) {
      const label = `appdock-plugins.json 第 ${i + 1} 项`;
      const rel = item?.path;
      if (!validRelativePath(rel)) {
        fail(`${label}: path 不合法：${JSON.stringify(rel)}`);
        continue;
      }
      if (seenPaths.has(rel)) {
        fail(`${label}: 重复 path：${rel}`);
        continue;
      }
      seenPaths.add(rel);
      const manifest = readJson(`${rel}/plugin.json`);
      if (!manifest) continue;
      if (!validId(manifest.id)) fail(`${rel}/plugin.json: id 不合法`);
      if (String(manifest.id).startsWith('core.')) fail(`${rel}/plugin.json: id 不能使用 core. 前缀`);
      if (ownPlugins.has(manifest.id)) fail(`${rel}/plugin.json: id 重复 ${manifest.id}`);
      if (manifest.apiVersion !== 1) fail(`${rel}/plugin.json: apiVersion 必须为 1`);
      for (const section of ['widgets', 'pages']) {
        if (
          manifest[section] !== undefined
          && manifest[section] !== null
          && !Array.isArray(manifest[section])
        ) {
          fail(`${rel}/plugin.json: ${section} 必须是数组`);
        }
      }
      const hasWidgets = Array.isArray(manifest.widgets) && manifest.widgets.length > 0;
      const hasPages = Array.isArray(manifest.pages) && manifest.pages.length > 0;
      const hasThemes = Array.isArray(manifest.themes) && manifest.themes.length > 0;
      const hasLocales = Array.isArray(manifest.locales) && manifest.locales.length > 0;
      if (hasWidgets && hasPages) {
        fail(`${rel}/plugin.json: 只能二选一声明 widgets 或 pages，不能同时声明`);
      }
      if (!hasWidgets && !hasPages && !hasThemes && !hasLocales) {
        fail(`${rel}/plugin.json: 至少需要声明 widgets、pages、themes 或 locales 之一`);
      }
      const declaredLocales = validateLocalePacks(manifest, rel);
      if (manifest.entry !== undefined) {
        const entryOk = Array.isArray(manifest.entry)
          && manifest.entry.every((item) => typeof item === 'string' && item.trim().length > 0);
        if (!entryOk) fail(`${rel}/plugin.json: entry 必须是非空字符串数组`);
      }
      if ((hasWidgets || hasPages) && (!Array.isArray(manifest.entry) || manifest.entry.length === 0)) {
        fail(`${rel}/plugin.json: 声明 widgets / pages 时必须提供非空 entry`);
      }
      if (manifest.themes !== undefined && manifest.themes !== null) {
        validateThemes(manifest.themes, `${rel}/plugin.json`);
      }
      for (const section of ['widgets', 'pages']) {
        for (const item2 of manifest[section] || []) {
          if (item2.icon && !ALLOWED_ICONS.has(item2.icon)) {
            fail(`${rel}/plugin.json: ${section}.${item2.id} 使用未知图标 ${item2.icon}`);
          }
        }
      }
      ownPlugins.set(manifest.id, { rel, manifest, locales: declaredLocales });
    }
  }
}

// 2. 官方索引
const index = readJson('index.json');
if (index) {
  if (index.schemaVersion !== 1) fail('index.json: schemaVersion 必须为 1');
  if (!Array.isArray(index.plugins) || index.plugins.length === 0) {
    fail('index.json: plugins 必须是非空数组');
  } else {
    const seenIds = new Set();
    for (const [i, item] of index.plugins.entries()) {
      const label = `index.json 第 ${i + 1} 项`;
      if (!validId(item.id)) fail(`${label}: id 不合法或使用保留前缀`);
      if (String(item.id).startsWith('core.')) fail(`${label}: id 不能使用 core. 前缀`);
      if (seenIds.has(item.id)) fail(`${label}: 重复 id ${item.id}`);
      seenIds.add(item.id);
      if (typeof item.name !== 'string' || !item.name.trim()) fail(`${label}: 缺少 name`);
      if (typeof item.repo !== 'string' || !item.repo.includes('/')) fail(`${label}: repo 必须为 owner/repo 或 GitHub 地址`);
      if (item.icon && !ALLOWED_ICONS.has(item.icon)) fail(`${label}: 未知图标 ${item.icon}`);
      if (item.apiVersion !== undefined && item.apiVersion !== 1) fail(`${label}: 当前只支持 apiVersion 1`);
      if (item.tags !== undefined) {
        if (!Array.isArray(item.tags) || item.tags.length > 8) fail(`${label}: tags 必须是最多 8 项的数组`);
      }
      if (item.subdir !== undefined && item.subdir !== null && item.subdir !== '') {
        if (!validRelativePath(String(item.subdir).replace(/\/+$/, ''))) {
          fail(`${label}: subdir 必须是仓库内相对路径`);
        }
      }
      if (String(item.repo).replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '') === OWN_REPO) {
        const sub = String(item.subdir || '').replace(/^\/+|\/+$/g, '');
        const own = ownPlugins.get(item.id);
        if (!sub) {
          fail(`${label}: 指向本仓库时必须声明 subdir`);
        } else if (!own || own.rel !== sub) {
          fail(`${label}: 本仓库 appdock-plugins.json 中未找到 ${item.id} @ ${sub}`);
        } else {
          if (item.version && item.version !== own.manifest.version) {
            fail(`${label}: version ${item.version} 与 ${sub}/plugin.json 的 ${own.manifest.version} 不一致`);
          }
          if (item.name && item.name !== own.manifest.name) {
            fail(`${label}: name ${item.name} 与 ${sub}/plugin.json 的 ${own.manifest.name} 不一致`);
          }
          if (item.locale !== undefined) {
            if (!validLocaleTag(item.locale)) fail(`${label}: locale 不是有效语言标签：${item.locale}`);
            else if (!(own.locales || []).includes(normalizeLocale(item.locale))) {
              fail(`${label}: locale ${item.locale} 未在 ${sub}/plugin.json 的 locales 中声明`);
            }
          } else if ((own.locales || []).length > 0) {
            fail(`${label}: 语言包条目必须声明 locale`);
          }
        }
      }
    }
    for (const [id, own] of ownPlugins) {
      const listed = index.plugins.find((p) => p.id === id && (String(p.subdir || '').replace(/^\/+|\/+$/g, '') === own.rel));
      if (!listed) fail(`自营插件 ${id}（${own.rel}）未收录进 index.json`);
    }
  }
}

if (errors.length > 0) {
  console.error(`插件仓库校验失败（${errors.length} 项）：`);
  for (const e of errors) console.error(` - ${e}`);
  process.exit(1);
}
console.log(`校验通过：${ownPlugins.size} 个自营插件，${index?.plugins?.length ?? 0} 个目录条目。`);
