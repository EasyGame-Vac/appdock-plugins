// AppDock 「笔记」插件：多行随手记，按桌面小组件实例独立保存到插件数据目录。
//
// 协议：render 返回多行输入框；输入变化并停止输入 changeDelayMs 后，
// 宿主自动派发 action=save（请求 state.text 为当前内容），插件写盘并返回新 UI。
// 旧版内置笔记 note-<item_id>.txt 在首次打开时自动导入，不删除旧文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ID = 'notes.notes';
const NOTE_MAX_CHARS = 128 * 1024;

function dataDir() {
  const fromHost = process.env.APPDOCK_PLUGIN_DATA_DIR;
  if (fromHost && fromHost.trim()) return fromHost.trim();
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', 'plugin-data', PLUGIN_ID);
}

function notesDir() {
  return path.join(dataDir(), 'notes');
}

function safeInstance(instanceId) {
  const raw = String(instanceId || '').trim();
  if (!raw) return 'default';
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function notePath(instanceId) {
  return path.join(notesDir(), `${safeInstance(instanceId)}.txt`);
}

/// 旧版内置笔记把每个实例保存在 %APPDATA%\AppDock\note-<item_id>.txt。
function legacyNotePath(instanceId) {
  const match = /^w-(\d+)$/.exec(String(instanceId || ''));
  if (!match) return null;
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', `note-${match[1]}.txt`);
}

function writeNote(instanceId, text) {
  if (Array.from(text).length > NOTE_MAX_CHARS) {
    throw new Error(`笔记过长（最多 ${NOTE_MAX_CHARS} 字符）`);
  }
  const dir = notesDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(notePath(instanceId), text, 'utf8');
}

function readNote(instanceId) {
  const file = notePath(instanceId);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new Error(`读取笔记失败（${file}）：${err.message}`);
    }
  }
  const legacy = legacyNotePath(instanceId);
  if (legacy) {
    try {
      const text = fs.readFileSync(legacy, 'utf8');
      writeNote(instanceId, text);
      return text;
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw new Error(`导入旧笔记失败（${legacy}）：${err.message}`);
    }
  }
  return '';
}

function clip(value, max = 3000) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function statusOf(instanceId, text, error) {
  if (error) return { text: `保存失败：${error}`, tone: 'danger' };
  const chars = Array.from(text).length;
  if (chars === 0) return { text: '自动保存到本机', tone: 'muted' };
  return {
    text: `已自动保存 · ${chars} 字 · ${notePath(instanceId)}`,
    tone: 'muted',
  };
}

function renderUi(instanceId, text, error = null) {
  const status = statusOf(instanceId, text, error);
  return {
    type: 'col',
    gap: 8,
    grow: true,
    children: [
      {
        type: 'input',
        key: 'text',
        value: text,
        placeholder: '写点什么… 内容会自动保存',
        label: '笔记内容',
        multiline: true,
        changeAction: 'save',
        changeDelayMs: 600,
        grow: true,
      },
      {
        type: 'row',
        gap: 6,
        align: 'center',
        children: [
          {
            type: 'text',
            text: clip(status.text),
            size: 'micro',
            tone: status.tone,
            grow: true,
            truncate: true,
          },
          {
            type: 'button',
            key: 'save-btn',
            label: '保存',
            icon: 'check',
            tone: 'muted',
            action: 'save',
          },
        ],
      },
    ],
  };
}

function handleRender(request) {
  const instanceId = request.instanceId || 'default';
  try {
    const text = readNote(instanceId);
    return { ok: true, ui: renderUi(instanceId, text) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function handleAction(request) {
  const instanceId = request.instanceId || 'default';
  const action = request.action || '';
  if (action !== 'save') {
    return { ok: false, error: `未知 action：${action || '(空)'}` };
  }
  const state = request.state && typeof request.state === 'object' && !Array.isArray(request.state)
    ? request.state
    : {};
  const text = typeof state.text === 'string' ? state.text : '';
  try {
    writeNote(instanceId, text);
    return { ok: true, ui: renderUi(instanceId, text) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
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
  response = handleRender(request);
} else if (request && request.method === 'action') {
  response = handleAction(request);
} else {
  response = { ok: false, error: `不支持的方法：${request && request.method}` };
}
process.stdout.write(`${JSON.stringify(response)}\n`);
