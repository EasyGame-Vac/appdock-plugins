// AppDock 「笔记」插件：每个桌面小组件实例是一个独立笔记本，卡片直接显示可编辑的多篇笔记列表。
//
// 列表每篇是一条可直接点击输入的多行输入框（固定显示 3 行高度，多余内容不展开）。
// 输入变化并停止输入 changeDelayMs 后，宿主自动派发 action=save（state['text-<noteId>']），
// 插件写盘并返回新 UI。笔记顺序单独保存在 order.txt：编辑/点击不会改变顺序，拖拽手柄可重排。
// 数据：plugin-data/notes.notes/notebooks/w-<item_id>/{order.txt,n-<id>.txt,...}
// 旧版内置笔记 note-<item_id>.txt 与旧单笔记 notes/w-<item_id>.txt 在首次打开时自动导入，不删除旧文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ID = 'notes.notes';
const NOTE_MAX_CHARS = 128 * 1024;
const NOTE_ID_RE = /^n-[a-z0-9][a-z0-9-]{0,37}$/;
const LIST_MAX_VISIBLE = 40;
const NOTE_INPUT_HEIGHT = 76;
const DRAG_GROUP = 'notes';

function dataDir() {
  const fromHost = process.env.APPDOCK_PLUGIN_DATA_DIR;
  if (fromHost && fromHost.trim()) return fromHost.trim();
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', 'plugin-data', PLUGIN_ID);
}

function legacyNotesDir() {
  return path.join(dataDir(), 'notes');
}

function notebooksRoot() {
  return path.join(dataDir(), 'notebooks');
}

function safeInstance(instanceId) {
  const raw = String(instanceId || '').trim();
  if (!raw) return 'default';
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function notebookDir(instanceId) {
  return path.join(notebooksRoot(), safeInstance(instanceId));
}

function activePath(instanceId) {
  return path.join(notebookDir(instanceId), 'active.txt');
}

function viewPath(instanceId) {
  return path.join(notebookDir(instanceId), 'view.txt');
}

function orderPath(instanceId) {
  return path.join(notebookDir(instanceId), 'order.txt');
}

function notePath(instanceId, noteId) {
  return path.join(notebookDir(instanceId), `${noteId}.txt`);
}

function singlePath(instanceId) {
  return path.join(dataDir(), 'single', `${safeInstance(instanceId)}.txt`);
}

function singleTitlePath(instanceId) {
  return path.join(dataDir(), 'single', `${safeInstance(instanceId)}.title.txt`);
}

function singleViewPath(instanceId) {
  return path.join(dataDir(), 'single', `${safeInstance(instanceId)}.view.txt`);
}

function inputKey(noteId) {
  return `text-${noteId}`;
}

function errorMessage(err) {
  return err && typeof err.message === 'string' ? err.message : String(err);
}

function readTextFile(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error(`${label}（${file}）：${err.message}`);
  }
}

function writeTextFile(file, text, label) {
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  } catch (err) {
    throw new Error(`${label}（${file}）：${err.message}`);
  }
}

function assertNoteId(noteId) {
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
    throw new Error(`笔记 ID 不合法：${typeof noteId === 'string' ? noteId : String(noteId)}`);
  }
  return noteId;
}

function noteIdArg(args, field = 'noteId') {
  const raw = args && args[field];
  if (typeof raw !== 'string' || !NOTE_ID_RE.test(raw)) {
    throw new Error(`笔记 ID 不合法（${field}）：${typeof raw === 'string' ? raw : String(raw)}`);
  }
  return raw;
}

/// 旧版内置笔记把每个实例保存在 %APPDATA%\AppDock\note-<item_id>.txt。
function legacyBuiltinNotePath(instanceId) {
  const match = /^w-(\d+)$/.exec(String(instanceId || ''));
  if (!match) return null;
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'AppDock', `note-${match[1]}.txt`);
}

/// 扫描笔记本目录中的 n-*.txt 笔记文件（含修改时间）。
function scanNoteFiles(instanceId) {
  const dir = notebookDir(instanceId);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw new Error(`读取笔记列表失败（${dir}）：${err.message}`);
  }
  const out = [];
  for (const name of names) {
    const match = /^(n-[a-z0-9][a-z0-9-]{0,37})\.txt$/.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw new Error(`读取笔记信息失败（${file}）：${err.message}`);
    }
    if (!stat.isFile()) continue;
    out.push({ id: match[1], file, mtimeMs: stat.mtimeMs });
  }
  return out;
}

function parseOrder(raw) {
  const ids = [];
  if (!raw) return ids;
  for (const line of raw.split(/\r?\n/)) {
    const id = line.trim();
    if (NOTE_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function writeOrder(instanceId, ids) {
  const clean = [];
  for (const id of ids) {
    if (typeof id === 'string' && NOTE_ID_RE.test(id) && !clean.includes(id)) clean.push(id);
  }
  writeTextFile(
    orderPath(instanceId),
    clean.length > 0 ? `${clean.join('\n')}\n` : '',
    '保存笔记顺序失败',
  );
}

/// 按 order.txt 稳定排序；顺序文件缺失或不完整时，仅对未记录的笔记按修改时间补入。
function orderedNoteFiles(instanceId) {
  const files = scanNoteFiles(instanceId);
  if (files.length === 0) return [];
  const byId = new Map(files.map((note) => [note.id, note]));
  const ordered = [];
  for (const id of parseOrder(readTextFile(orderPath(instanceId), '读取笔记顺序失败'))) {
    if (byId.has(id) && !ordered.some((note) => note.id === id)) {
      ordered.push(byId.get(id));
    }
  }
  const rest = files
    .filter((note) => !ordered.some((kept) => kept.id === note.id))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  ordered.push(...rest);
  return ordered;
}

function syncOrderFile(instanceId, notes) {
  const ids = notes.map((note) => note.id);
  const raw = readTextFile(orderPath(instanceId), '读取笔记顺序失败');
  const current = parseOrder(raw);
  if (
    raw === null
    || current.length !== ids.length
    || current.some((id, index) => id !== ids[index])
  ) {
    writeOrder(instanceId, ids);
  }
  return ids;
}

function readNoteText(instanceId, noteId) {
  assertNoteId(noteId);
  const file = notePath(instanceId, noteId);
  const text = readTextFile(file, '读取笔记失败');
  if (text === null) throw new Error(`笔记不存在：${noteId}`);
  return text;
}

function writeNote(instanceId, noteId, text) {
  assertNoteId(noteId);
  if (Array.from(text).length > NOTE_MAX_CHARS) {
    throw new Error(`笔记过长（最多 ${NOTE_MAX_CHARS} 字符）`);
  }
  writeTextFile(notePath(instanceId, noteId), text, '保存笔记失败');
}

function createNoteFile(instanceId, text = '') {  if (Array.from(text).length > NOTE_MAX_CHARS) {
    throw new Error(`笔记过长（最多 ${NOTE_MAX_CHARS} 字符）`);
  }
  const dir = notebookDir(instanceId);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`创建笔记目录失败（${dir}）：${err.message}`);
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const file = path.join(dir, `${id}.txt`);
    if (fs.existsSync(file)) continue;
    try {
      fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
      return id;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw new Error(`创建笔记失败（${file}）：${err.message}`);
    }
  }
  throw new Error('创建笔记失败：无法生成唯一笔记 ID');
}

function readSingleText(instanceId) {
  const text = readTextFile(singlePath(instanceId), '读取笔记失败');
  return text === null ? '' : text;
}

function writeSingleText(instanceId, text) {
  if (Array.from(text).length > NOTE_MAX_CHARS) {
    throw new Error(`笔记过长（最多 ${NOTE_MAX_CHARS} 字符）`);
  }
  writeTextFile(singlePath(instanceId), text, '保存笔记失败');
}

function singleDerivedTitle(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return '';
  const cleaned = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
  const chars = Array.from(cleaned.replace(/\s+/g, ' '));
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : chars.join('');
}

function readSingleTitle(instanceId, body) {
  const raw = readTextFile(singleTitlePath(instanceId), '读取笔记标题失败');
  if (raw !== null && raw.trim()) return raw;
  return singleDerivedTitle(body);
}

function writeSingleTitle(instanceId, title) {
  const clean = String(title ?? '').replace(/\r?\n/g, ' ');
  if (Array.from(clean).length > 200) {
    throw new Error('笔记标题过长（最多 200 字符）');
  }
  writeTextFile(singleTitlePath(instanceId), clean, '保存笔记标题失败');
}

function setSingleView(instanceId, mode) {
  writeTextFile(singleViewPath(instanceId), mode, '保存界面状态失败');
}

function readSingleView(instanceId, hasContent) {
  const raw = readTextFile(singleViewPath(instanceId), '读取界面状态失败');
  if (raw) {
    const value = raw.trim();
    if (value === 'edit' || value === 'preview') return value;
  }
  const mode = hasContent ? 'preview' : 'edit';
  setSingleView(instanceId, mode);
  return mode;
}

function renderSinglePreview(title, body) {
  const displayTitle = title.trim();
  const hasBody = body.trim().length > 0;
  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        {
          type: 'text',
          text: displayTitle || '未命名笔记',
          size: 'title',
          tone: displayTitle ? 'default' : 'muted',
          grow: true,
          truncate: true,
        },
        {
          type: 'button',
          key: 'edit-single',
          label: '编辑',
          tone: 'default',
          action: 'editSingle',
          args: {},
        },
      ],
    },
    hasBody
      ? { type: 'text', text: body, markdown: true, wrap: true }
      : {
          type: 'text',
          text: '空白笔记，点击编辑…',
          size: 'small',
          tone: 'muted',
          wrap: true,
        },
  ];
  return {
    type: 'col',
    gap: 8,
    grow: true,
    action: 'editSingle',
    args: {},
    children,
  };
}

function renderSingleEditor(title, body) {
  return {
    type: 'col',
    gap: 8,
    grow: true,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          {
            type: 'input',
            key: 'title',
            value: title,
            placeholder: '标题',
            label: '标题',
            multiline: false,
            changeAction: 'saveSingle',
            changeArgs: {},
            changeDelayMs: 600,
            grow: true,
          },
          {
            type: 'button',
            key: 'preview-single',
            label: '预览',
            tone: 'accent',
            primary: true,
            action: 'previewSingle',
            args: {},
          },
        ],
      },
      {
        type: 'input',
        key: 'text',
        value: body,
        placeholder: '写点什么… 支持 Markdown 格式',
        label: '笔记内容',
        multiline: true,
        changeAction: 'saveSingle',
        changeArgs: {},
        changeDelayMs: 600,
        grow: true,
        markdown: true,
      },
    ],
  };
}

function renderSingle(instanceId) {
  const body = readSingleText(instanceId);
  const title = readSingleTitle(instanceId, body);
  const mode = readSingleView(instanceId, Boolean(title.trim() || body.trim()));
  if (mode === 'preview') return renderSinglePreview(title, body);
  return renderSingleEditor(title, body);
}

function saveSingleFromState(instanceId, state) {
  const hasTitle = Object.prototype.hasOwnProperty.call(state, 'title') && typeof state.title === 'string';
  const hasText = Object.prototype.hasOwnProperty.call(state, 'text') && typeof state.text === 'string';
  if (!hasTitle && !hasText) throw new Error('缺少笔记内容');
  if (hasText) writeSingleText(instanceId, state.text);
  if (hasTitle) writeSingleTitle(instanceId, state.title);
}

/// 确保实例笔记本存在且顺序文件已持久化；旧单笔记只在笔记本为空时导入一次。
function ensureNotebook(instanceId) {
  const dir = notebookDir(instanceId);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`创建笔记目录失败（${dir}）：${err.message}`);
  }
  const notes = scanNoteFiles(instanceId);
  if (notes.length === 0) {
    // 先读旧版 notes/w-<id>.txt，再读更早的内置 note-<id>.txt；旧文件保留不删。
    let text = readTextFile(
      path.join(legacyNotesDir(), `${safeInstance(instanceId)}.txt`),
      '读取旧笔记失败',
    );
    if (text === null) {
      const legacy = legacyBuiltinNotePath(instanceId);
      if (legacy) text = readTextFile(legacy, '读取旧版内置笔记失败');
    }
    const id = createNoteFile(instanceId, text === null ? '' : text);
    writeOrder(instanceId, [id]);
    return id;
  }
  const ordered = orderedNoteFiles(instanceId);
  syncOrderFile(instanceId, ordered);
  return ordered[0].id;
}

function setView(instanceId, view) {
  writeTextFile(viewPath(instanceId), view, '保存界面状态失败');
}

function getView(instanceId) {
  const raw = readTextFile(viewPath(instanceId), '读取界面状态失败');
  if (!raw) return { mode: 'list' };
  const value = raw.trim();
  const prefix = 'confirm:';
  if (value.startsWith(prefix)) {
    const noteId = value.slice(prefix.length);
    if (NOTE_ID_RE.test(noteId) && fs.existsSync(notePath(instanceId, noteId))) {
      return { mode: 'confirm', noteId };
    }
  }
  return { mode: 'list' };
}

function stateText(state, noteId) {
  const key = inputKey(noteId);
  if (Object.prototype.hasOwnProperty.call(state, key) && typeof state[key] === 'string') {
    return state[key];
  }
  return null;
}

/// 将宿主 state 里所有可见输入框的当前内容写回磁盘（避免确认/新建/删除前丢字）。
function flushAllFromState(instanceId, state) {
  for (const note of orderedNoteFiles(instanceId)) {
    const text = stateText(state, note.id);
    if (text !== null) writeNote(instanceId, note.id, text);
  }
}

function clip(value, max = 3000) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function noteTitle(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return '空白笔记';
  const chars = Array.from(line.replace(/\s+/g, ' '));
  return chars.length > 20 ? `${chars.slice(0, 20).join('')}…` : chars.join('');
}

function renderNoteRow(instanceId, note) {
  const text = readNoteText(instanceId, note.id);
  const title = noteTitle(text);
  return {
    type: 'row',
    gap: 6,
    align: 'stretch',
    height: NOTE_INPUT_HEIGHT,
    dragGroup: DRAG_GROUP,
    dragId: note.id,
    dragAction: 'reorder',
    dragArgs: {},
    children: [
      {
        type: 'col',
        width: 18,
        height: NOTE_INPUT_HEIGHT,
        align: 'center',
        justify: 'center',
        dragSource: true,
        dragGroup: DRAG_GROUP,
        dragId: note.id,
        dragLabel: clip(title, 60),
        children: [
          {
            type: 'text',
            text: '⋮⋮',
            size: 'micro',
            tone: 'muted',
          },
        ],
      },
      {
        type: 'input',
        key: inputKey(note.id),
        value: text,
        placeholder: '空白笔记，点击输入…',
        label: '笔记内容',
        multiline: true,
        changeAction: 'save',
        changeArgs: { noteId: note.id },
        changeDelayMs: 600,
        grow: true,
        markdown: true,
      },
      {
        type: 'col',
        width: 38,
        height: NOTE_INPUT_HEIGHT,
        align: 'center',
        justify: 'center',
        children: [
          {
            type: 'button',
            key: `delete-${note.id}`,
            label: '删',
            tone: 'muted',
            action: 'askDelete',
            args: { noteId: note.id },
          },
        ],
      },
    ],
  };
}

function renderList(instanceId) {
  const notes = orderedNoteFiles(instanceId);
  const visible = notes.slice(0, LIST_MAX_VISIBLE);
  const hidden = notes.length - visible.length;
  const children = [
    {
      type: 'row',
      gap: 6,
      align: 'center',
      children: [
        {
          type: 'text',
          text: `笔记 · ${notes.length} 篇`,
          size: 'small',
          tone: 'default',
          grow: true,
          truncate: true,
        },
        {
          type: 'button',
          key: 'new-note',
          label: '新建',
          icon: 'plus',
          tone: 'accent',
          primary: true,
          action: 'create',
          args: {},
        },
      ],
    },
    {
      type: 'col',
      gap: 6,
      children: visible.map((note) => renderNoteRow(instanceId, note)),
    },
  ];
  if (hidden > 0) {
    children.push({
      type: 'text',
      text: `仅显示前 ${LIST_MAX_VISIBLE} 篇，共 ${notes.length} 篇`,
      size: 'micro',
      tone: 'muted',
      truncate: true,
    });
  }
  return {
    type: 'col',
    gap: 6,
    children,
  };
}

function renderConfirmDialog(instanceId, noteId) {
  const text = readNoteText(instanceId, noteId);
  const title = noteTitle(text);
  const chars = Array.from(text).length;
  return {
    type: 'dialog',
    key: 'confirm-delete',
    title: '删除笔记',
    icon: 'trash',
    tone: 'danger',
    width: 440,
    dismissAction: 'cancelDelete',
    dismissArgs: {},
    children: [
      {
        type: 'text',
        text: `确定删除「${title}」吗？删除后无法恢复。`,
        wrap: true,
      },
      {
        type: 'text',
        text: `${chars} 字`,
        size: 'micro',
        tone: 'muted',
        wrap: true,
      },
      {
        type: 'row',
        gap: 8,
        align: 'center',
        justify: 'end',
        children: [
          {
            type: 'button',
            key: 'cancel-delete',
            label: '取消',
            tone: 'muted',
            action: 'cancelDelete',
            args: {},
          },
          {
            type: 'button',
            key: 'confirm-delete',
            label: '删除',
            icon: 'trash',
            tone: 'danger',
            primary: true,
            action: 'deleteNote',
            args: { noteId },
          },
        ],
      },
    ],
  };
}

function renderUi(instanceId) {
  const root = renderList(instanceId);
  const view = getView(instanceId);
  if (view.mode === 'confirm') {
    root.children.push(renderConfirmDialog(instanceId, view.noteId));
  }
  return root;
}

/* ---------------- MCP 工具（method: "mcp"）：供小坞 / OpenCode 读写笔记 ---------------- */

function mcpTarget(args) {
  const itemId = Number(args && args.item_id);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    throw new Error('item_id 必须是正整数（来自 appdock_get_console_layout 的桌面项 ID）');
  }
  const rawWidget = args && args.widget_id !== undefined && args.widget_id !== null
    ? String(args.widget_id).trim()
    : 'notes';
  if (rawWidget !== 'notes' && rawWidget !== 'single') {
    throw new Error(`widget_id 只能是 notes 或 single：${rawWidget}`);
  }
  const instanceId = `w-${itemId}`;
  return { itemId, instanceId, widgetId: rawWidget };
}

function mcpListNotes(args) {
  const { itemId, instanceId, widgetId } = mcpTarget(args);
  if (widgetId === 'single') {
    const body = readSingleText(instanceId);
    return {
      item_id: itemId,
      widget_id: 'single',
      title: readSingleTitle(instanceId, body),
      preview: clip(body, 240),
      char_count: Array.from(body).length,
    };
  }
  ensureNotebook(instanceId);
  const notes = orderedNoteFiles(instanceId).map((note) => {
    const text = readNoteText(instanceId, note.id);
    return {
      note_id: note.id,
      title: noteTitle(text),
      preview: clip(text, 240),
      char_count: Array.from(text).length,
    };
  });
  return {
    item_id: itemId,
    widget_id: 'notes',
    note_count: notes.length,
    notes,
  };
}

function mcpCreateNote(args) {
  const { itemId, instanceId, widgetId } = mcpTarget(args);
  if (widgetId !== 'notes') {
    throw new Error('单条笔记组件不支持 create_note；请使用 write_note 写入内容');
  }
  const text = args && args.text !== undefined ? args.text : '';
  if (typeof text !== 'string') throw new Error('text 必须是字符串');
  if (Array.from(text).length > NOTE_MAX_CHARS) {
    throw new Error(`笔记过长（最多 ${NOTE_MAX_CHARS} 字符）`);
  }
  ensureNotebook(instanceId);
  const order = orderedNoteFiles(instanceId).map((note) => note.id);
  const noteId = createNoteFile(instanceId, text);
  writeOrder(instanceId, [noteId, ...order]);
  setView(instanceId, 'list');
  return {
    item_id: itemId,
    widget_id: 'notes',
    note_id: noteId,
    title: noteTitle(text),
    char_count: Array.from(text).length,
  };
}

function mcpWriteNote(args) {
  const { itemId, instanceId, widgetId } = mcpTarget(args);
  if (!args || typeof args.text !== 'string') {
    throw new Error('缺少字符串参数 text');
  }
  const mode = args.mode === undefined || args.mode === null ? 'replace' : String(args.mode);
  if (mode !== 'replace' && mode !== 'append') {
    throw new Error(`mode 只能是 replace 或 append：${mode}`);
  }
  if (widgetId === 'single') {
    const next = mode === 'append' ? readSingleText(instanceId) + args.text : args.text;
    writeSingleText(instanceId, next);
    if (typeof args.title === 'string') writeSingleTitle(instanceId, args.title);
    return {
      item_id: itemId,
      widget_id: 'single',
      title: readSingleTitle(instanceId, next),
      char_count: Array.from(next).length,
    };
  }
  const noteId = assertNoteId(args.note_id);
  if (!fs.existsSync(notePath(instanceId, noteId))) {
    throw new Error(`笔记不存在：${noteId}`);
  }
  const next = mode === 'append' ? readNoteText(instanceId, noteId) + args.text : args.text;
  writeNote(instanceId, noteId, next);
  setView(instanceId, 'list');
  return {
    item_id: itemId,
    widget_id: 'notes',
    note_id: noteId,
    title: noteTitle(next),
    char_count: Array.from(next).length,
  };
}

function handleMcp(request) {
  const tool = String(request.tool || '');
  const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args)
    ? request.args
    : {};
  try {
    let result;
    switch (tool) {
      case 'list_notes':
        result = mcpListNotes(args);
        break;
      case 'create_note':
        result = mcpCreateNote(args);
        break;
      case 'write_note':
        result = mcpWriteNote(args);
        break;
      default:
        return { ok: false, error: `未知 MCP 工具：${tool || '(空)'}`, code: 'unknown_tool' };
    }
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: errorMessage(err), code: 'notes_mcp_error' };
  }
}

function handleRender(request) {
  const instanceId = request.instanceId || 'default';
  const widgetId = String(request.widgetId || 'notes');
  try {
    if (widgetId === 'single') {
      return { ok: true, ui: renderSingle(instanceId) };
    }
    ensureNotebook(instanceId);
    // 应用重新渲染（启动/重载）时回到正常列表，不恢复上次确认弹窗。
    setView(instanceId, 'list');
    return { ok: true, ui: renderUi(instanceId) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

function handleAction(request) {
  const instanceId = request.instanceId || 'default';
  const widgetId = String(request.widgetId || 'notes');
  const action = request.action || '';
  const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args)
    ? request.args
    : {};
  const state = request.state && typeof request.state === 'object' && !Array.isArray(request.state)
    ? request.state
    : {};
  try {
    if (widgetId === 'single') {
      if (action === 'editSingle') {
        setSingleView(instanceId, 'edit');
        return { ok: true, ui: renderSingle(instanceId) };
      }
      if (action === 'previewSingle') {
        saveSingleFromState(instanceId, state);
        setSingleView(instanceId, 'preview');
        return { ok: true, ui: renderSingle(instanceId) };
      }
      if (action === 'saveSingle') {
        saveSingleFromState(instanceId, state);
        return { ok: true, ui: renderSingle(instanceId) };
      }
      return { ok: false, error: `未知 action：${action || '(空)'}` };
    }
    ensureNotebook(instanceId);
    switch (action) {
      case 'save': {
        const noteId = noteIdArg(args);
        if (!fs.existsSync(notePath(instanceId, noteId))) {
          throw new Error(`笔记不存在：${noteId}`);
        }
        const text = stateText(state, noteId);
        if (text === null) throw new Error(`缺少笔记内容：${noteId}`);
        writeNote(instanceId, noteId, text);
        return { ok: true, ui: renderUi(instanceId) };
      }
      case 'create': {
        flushAllFromState(instanceId, state);
        const order = orderedNoteFiles(instanceId).map((note) => note.id);
        const noteId = createNoteFile(instanceId, '');
        writeOrder(instanceId, [noteId, ...order]);
        setView(instanceId, 'list');
        return { ok: true, ui: renderUi(instanceId) };
      }
      case 'askDelete': {
        const noteId = noteIdArg(args);
        if (!fs.existsSync(notePath(instanceId, noteId))) {
          throw new Error(`笔记不存在：${noteId}`);
        }
        flushAllFromState(instanceId, state);
        setView(instanceId, `confirm:${noteId}`);
        return { ok: true, ui: renderUi(instanceId) };
      }
      case 'cancelDelete': {
        setView(instanceId, 'list');
        return { ok: true, ui: renderUi(instanceId) };
      }
      case 'deleteNote': {
        const noteId = noteIdArg(args);
        const target = notePath(instanceId, noteId);
        if (!fs.existsSync(target)) throw new Error(`笔记不存在：${noteId}`);
        flushAllFromState(instanceId, state);
        try {
          fs.unlinkSync(target);
        } catch (err) {
          throw new Error(`删除笔记失败（${target}）：${err.message}`);
        }
        let order = orderedNoteFiles(instanceId).map((note) => note.id);
        if (order.length === 0) {
          const fresh = createNoteFile(instanceId, '');
          order = [fresh];
        }
        writeOrder(instanceId, order);
        setView(instanceId, 'list');
        return { ok: true, ui: renderUi(instanceId) };
      }
      case 'reorder': {
        const from = noteIdArg(args, 'from');
        const to = noteIdArg(args, 'to');
        const order = orderedNoteFiles(instanceId).map((note) => note.id);
        const fromIndex = order.indexOf(from);
        const toIndex = order.indexOf(to);
        if (fromIndex < 0 || toIndex < 0) {
          throw new Error(`找不到要调整顺序的笔记：${from} → ${to}`);
        }
        if (from !== to) {
          order.splice(fromIndex, 1);
          order.splice(Math.min(toIndex, order.length), 0, from);
          writeOrder(instanceId, order);
        }
        setView(instanceId, 'list');
        return { ok: true, ui: renderUi(instanceId) };
      }
      default:
        return { ok: false, error: `未知 action：${action || '(空)'}` };
    }
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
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
} else if (request && request.method === 'mcp') {
  response = handleMcp(request);
} else {
  response = { ok: false, error: `不支持的方法：${request && request.method}` };
}
process.stdout.write(`${JSON.stringify(response)}\n`);
