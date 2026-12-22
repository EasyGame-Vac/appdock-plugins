import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const countFile = path.join(dir, 'count.txt');

function readCount() {
  try {
    return Number.parseInt(fs.readFileSync(countFile, 'utf8').trim(), 10) || 0;
  } catch {
    return 0;
  }
}

function writeCount(n) {
  fs.writeFileSync(countFile, String(n), 'utf8');
}

function render() {
  const count = readCount();
  return {
    type: 'col',
    gap: 10,
    children: [
      {
        type: 'row',
        gap: 8,
        align: 'center',
        children: [
          { type: 'text', text: '演示插件已运行', size: 'body', grow: true, truncate: true },
          { type: 'badge', text: count > 0 ? '已交互' : '就绪', tone: count > 0 ? 'ok' : 'muted', dot: true },
        ],
      },
      { type: 'text', text: `当前计数：${count}`, tone: 'muted', size: 'small' },
      { type: 'progress', value: Math.min(count / 10, 1), tone: 'accent' },
      { type: 'row', gap: 8, children: [
        { type: 'button', key: 'inc', label: '+1', action: 'inc', tone: 'accent', icon: 'plus', grow: true },
        { type: 'button', key: 'reset', label: '归零', action: 'reset', tone: 'default', icon: 'refresh', disabled: count === 0 },
      ] },
      { type: 'row', gap: 8, children: [
        { type: 'button', key: 'notify', label: '发消息', action: 'notify', tone: 'default', icon: 'bell', grow: true },
        { type: 'button', key: 'export', label: '导出', action: 'export', tone: 'default', icon: 'download', grow: true },
      ] },
    ],
  };
}

function actionResponse(extra = {}) {
  return JSON.stringify({ ok: true, ui: render(), ...extra });
}

async function runTask(request) {
  if (request.action !== 'export-run') {
    console.log(JSON.stringify({ event: 'error', error: `未知任务 action：${request.action}` }));
    process.exitCode = 1;
    return;
  }
  const count = readCount();
  console.log(JSON.stringify({ event: 'log', text: `准备导出计数报告（当前计数 ${count}）` }));
  const steps = 4;
  for (let i = 1; i <= steps; i += 1) {
    await sleep(350);
    console.log(JSON.stringify({
      event: 'progress',
      progress: i / steps,
      message: `正在导出 ${i}/${steps}`,
    }));
    console.log(JSON.stringify({ event: 'log', text: `已处理第 ${i} 批记录` }));
  }
  console.log(JSON.stringify({
    event: 'done',
    message: `已导出计数报告（计数 ${count}）`,
    toast: '计数报告已导出',
  }));
}

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const lines = raw.split(/\r?\n/).filter((l) => l.trim());
const request = JSON.parse(lines[lines.length - 1] || '{}');

if (request.method === 'render') {
  console.log(JSON.stringify({ ok: true, ui: render() }));
} else if (request.method === 'action') {
  if (request.action === 'inc') {
    const next = readCount() + 1;
    writeCount(next);
    console.log(actionResponse({ toast: `计数已更新为 ${next}` }));
  } else if (request.action === 'reset') {
    writeCount(0);
    console.log(actionResponse({ toast: '计数已归零' }));
  } else if (request.action === 'notify') {
    const count = readCount();
    console.log(actionResponse({
      messages: [{
        key: 'count-note',
        level: 'info',
        title: '计数器消息',
        body: `当前计数为 ${count}。这条消息会进入活动中心，相同 key 的消息只保留一条。`,
        actions: [{ label: '刷新计数', action: 'detail' }],
      }],
    }));
  } else if (request.action === 'detail') {
    console.log(actionResponse({ toast: `当前计数：${readCount()}` }));
  } else if (request.action === 'export') {
    console.log(actionResponse({
      task: {
        title: '导出计数报告',
        subtitle: '演示插件流式任务：进度、日志、完成与取消',
        action: 'export-run',
        cancelable: true,
      },
    }));
  } else {
    console.log(JSON.stringify({ ok: false, error: `未知 action：${request.action}` }));
  }
} else if (request.method === 'task') {
  await runTask(request);
} else {
  console.log(JSON.stringify({ ok: false, error: `不支持的方法：${request.method}` }));
}
