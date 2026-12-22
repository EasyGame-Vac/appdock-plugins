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
      if (manifest.apiVersion !== 1) fail(`${rel}/plugin.json: apiVersion 必须为 1`);
      if (!Array.isArray(manifest.entry) || manifest.entry.length === 0) {
        fail(`${rel}/plugin.json: entry 必须是非空数组`);
      }
      const hasWidgets = Array.isArray(manifest.widgets) && manifest.widgets.length > 0;
      const hasPages = Array.isArray(manifest.pages) && manifest.pages.length > 0;
      if (hasWidgets === hasPages) {
        fail(`${rel}/plugin.json: 必须且只能声明 widgets 或 pages 之一`);
      }
      for (const section of ['widgets', 'pages']) {
        for (const item2 of manifest[section] || []) {
          if (item2.icon && !ALLOWED_ICONS.has(item2.icon)) {
            fail(`${rel}/plugin.json: ${section}.${item2.id} 使用未知图标 ${item2.icon}`);
          }
        }
      }
      ownPlugins.set(manifest.id, { rel, manifest });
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
