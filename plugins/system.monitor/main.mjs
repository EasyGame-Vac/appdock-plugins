import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildSparkline,
  formatBytes,
  instanceDataDir,
  okUi,
  readJsonFile,
  runPlugin,
  writeJsonAtomic,
  fail,
} from './lib/kit.mjs';

const PLUGIN_ID = 'system.monitor';
const MAX_HISTORY = 24;
const BATTERY_TTL_MS = 15000;
const NET_TTL_MS = 1500;

function sampleFile(instanceId) {
  return path.join(instanceDataDir(PLUGIN_ID, instanceId), 'samples.json');
}

function readCpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total, cores: cpus.length };
}

function readDiskStats() {
  const roots = process.platform === 'win32'
    ? [path.parse(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : 'C:\\').root]
    : ['/'];
  const out = [];
  for (const root of roots) {
    try {
      const st = fs.statfsSync(root);
      const total = Number(st.blocks) * Number(st.bsize);
      const avail = Number(st.bavail) * Number(st.bsize);
      const used = Math.max(0, total - avail);
      const pct = total > 0 ? (used / total) * 100 : null;
      out.push({ mount: root, total, used, avail, pct });
    } catch (err) {
      out.push({ mount: root, error: err && err.message ? err.message : String(err) });
    }
  }
  return out;
}

function readBattery(prev) {
  const now = Date.now();
  if (prev && Number.isFinite(prev.checkedAt) && now - prev.checkedAt < BATTERY_TTL_MS) {
    return prev;
  }
  if (process.platform === 'win32') {
    try {
      const script = '$b = Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1 EstimatedChargeRemaining,BatteryStatus; if ($null -eq $b) { "NONE" } else { $b | ConvertTo-Json -Compress }';
      const raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      }).trim();
      if (!raw || raw === 'NONE') {
        return { present: false, checkedAt: now };
      }
      const parsed = JSON.parse(raw);
      const pct = Number(parsed.EstimatedChargeRemaining);
      const status = Number(parsed.BatteryStatus);
      // 2 = AC/charging, 1 = discharging
      return {
        present: true,
        pct: Number.isFinite(pct) ? pct : null,
        charging: status === 2 || status === 6 || status === 7 || status === 8,
        checkedAt: now,
      };
    } catch {
      return { present: null, error: '无法读取电池信息', checkedAt: now };
    }
  }
  return { present: false, checkedAt: now };
}

function readNetworkBytes() {
  if (process.platform === 'win32') {
    try {
      const script = '$s = Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Measure-Object -Property ReceivedBytes,SentBytes -Sum; @{ rx = [double]($s | Where-Object Property -eq "ReceivedBytes").Sum; tx = [double]($s | Where-Object Property -eq "SentBytes").Sum } | ConvertTo-Json -Compress';
      const raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      }).trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Number.isFinite(parsed.rx) && Number.isFinite(parsed.tx)) {
        return { rx: parsed.rx, tx: parsed.tx, ts: Date.now() };
      }
      return null;
    } catch {
      return null;
    }
  }
  try {
    const dev = fs.readFileSync('/proc/net/dev', 'utf8');
    let rx = 0;
    let tx = 0;
    for (const line of dev.split('\n').slice(2)) {
      const [iface, rest] = line.split(':');
      if (!iface || !rest || iface.trim() === 'lo') continue;
      const cols = rest.trim().split(/\s+/);
      rx += Number(cols[0] || 0);
      tx += Number(cols[8] || 0);
    }
    return { rx, tx, ts: Date.now() };
  } catch {
    return null;
  }
}

function levelTone(pct, warnAt = 70, dangerAt = 85) {
  if (!Number.isFinite(pct)) return 'muted';
  if (pct >= dangerAt) return 'danger';
  if (pct >= warnAt) return 'warn';
  return 'ok';
}

function batteryTone(bat) {
  if (!bat || !bat.present || !Number.isFinite(bat.pct)) return 'muted';
  if (bat.charging) return 'ok';
  if (bat.pct <= 15) return 'danger';
  if (bat.pct <= 30) return 'warn';
  return 'default';
}

function metricRow(label, valueText, pct, tone, spark = '') {
  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: label, size: 'small', tone: 'muted', width: 42, maxLines: 1 },
        { type: 'text', text: valueText, size: 'small', tone, mono: true, grow: true, maxLines: 1, truncate: true },
        ...(spark ? [{ type: 'text', text: spark, size: 'micro', tone, mono: true, maxLines: 1 }] : []),
      ],
    },
  ];
  if (Number.isFinite(pct)) {
    children.push({ type: 'progress', value: Math.max(0, Math.min(1, pct / 100)), tone });
  }
  return { type: 'col', gap: 3, children };
}

function collectSnapshot(instanceId) {
  const prev = readJsonFile(sampleFile(instanceId), {});
  const now = Date.now();

  const cpuNow = readCpuTimes();
  let cpuPct = null;
  if (prev.cpu && Number.isFinite(prev.cpu.total) && cpuNow.total > prev.cpu.total) {
    const dt = cpuNow.total - prev.cpu.total;
    const di = cpuNow.idle - prev.cpu.idle;
    cpuPct = Math.max(0, Math.min(100, ((dt - di) / dt) * 100));
  } else if (typeof prev.lastCpuPct === 'number') {
    cpuPct = prev.lastCpuPct;
  }

  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const memPct = totalMem > 0 ? (usedMem / totalMem) * 100 : null;

  const disks = readDiskStats();
  const battery = readBattery(prev.battery);

  let net = prev.net || null;
  let rxRate = null;
  let txRate = null;
  const shouldPollNet = !prev.net || !Number.isFinite(prev.net.ts) || now - prev.net.ts >= NET_TTL_MS;
  if (shouldPollNet) {
    const nextNet = readNetworkBytes();
    if (nextNet) {
      if (prev.net && nextNet.ts > prev.net.ts) {
        const secs = (nextNet.ts - prev.net.ts) / 1000;
        rxRate = Math.max(0, (nextNet.rx - prev.net.rx) / secs);
        txRate = Math.max(0, (nextNet.tx - prev.net.tx) / secs);
      }
      net = nextNet;
    }
  }

  const cpuHist = Array.isArray(prev.cpuHist) ? prev.cpuHist.slice(-(MAX_HISTORY - 1)) : [];
  if (Number.isFinite(cpuPct)) cpuHist.push(Number(cpuPct.toFixed(1)));
  const memHist = Array.isArray(prev.memHist) ? prev.memHist.slice(-(MAX_HISTORY - 1)) : [];
  if (Number.isFinite(memPct)) memHist.push(Number(memPct.toFixed(1)));

  writeJsonAtomic(sampleFile(instanceId), {
    cpu: cpuNow,
    lastCpuPct: cpuPct,
    cpuHist,
    memHist,
    battery,
    net,
    updatedAt: now,
  });

  return {
    cpuPct,
    cpuCores: cpuNow.cores,
    cpuHist,
    memPct,
    usedMem,
    totalMem,
    memHist,
    disks,
    battery,
    rxRate,
    txRate,
    uptimeSecs: Math.round(os.uptime()),
  };
}

function formatUptime(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function buildUi(snap) {
  const alerts = [];
  if (Number.isFinite(snap.cpuPct) && snap.cpuPct >= 85) alerts.push('CPU 偏高');
  if (Number.isFinite(snap.memPct) && snap.memPct >= 85) alerts.push('内存偏高');
  const mainDisk = snap.disks[0];
  if (mainDisk && Number.isFinite(mainDisk.pct) && mainDisk.pct >= 90) alerts.push('磁盘将满');
  if (snap.battery?.present && !snap.battery.charging && Number.isFinite(snap.battery.pct) && snap.battery.pct <= 15) {
    alerts.push('电量低');
  }

  // 头部：主机名 + 运行时间（muted），状态徽标；不再重复卡片标题「系统监控」
  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: os.hostname(), size: 'small', tone: 'muted', grow: true, maxLines: 1, truncate: true },
        { type: 'badge', text: alerts.length > 0 ? alerts[0] : '正常', tone: alerts.length > 0 ? 'danger' : 'ok', dot: true },
      ],
    },
    metricRow(
      'CPU',
      Number.isFinite(snap.cpuPct) ? `${snap.cpuPct.toFixed(1)}% (${snap.cpuCores}核)` : `采样中… (${snap.cpuCores}核)`,
      snap.cpuPct,
      levelTone(snap.cpuPct, 70, 85),
      buildSparkline(snap.cpuHist, 10)
    ),
    metricRow(
      '内存',
      Number.isFinite(snap.memPct) ? `${snap.memPct.toFixed(1)}% · ${formatBytes(snap.usedMem)}/${formatBytes(snap.totalMem)}` : '—',
      snap.memPct,
      levelTone(snap.memPct, 75, 85),
      buildSparkline(snap.memHist, 10)
    ),
  ];

  if (mainDisk) {
    if (mainDisk.error) {
      children.push({ type: 'text', text: `磁盘 ${mainDisk.mount} 读取失败：${mainDisk.error}`, size: 'micro', tone: 'danger' });
    } else {
      children.push(metricRow(
        '磁盘',
        `${mainDisk.mount} ${mainDisk.pct.toFixed(1)}% · 余 ${formatBytes(mainDisk.avail)}`,
        mainDisk.pct,
        levelTone(mainDisk.pct, 80, 90)
      ));
    }
  }

  children.push({ type: 'divider' });

  const netText = Number.isFinite(snap.rxRate) && Number.isFinite(snap.txRate)
    ? `↓ ${formatBytes(snap.rxRate)}/s  ↑ ${formatBytes(snap.txRate)}/s`
    : '等待下次采样…';
  children.push({
    type: 'row',
    gap: 8,
    align: 'center',
    children: [
      { type: 'text', text: '网络', size: 'small', tone: 'muted', width: 42 },
      { type: 'text', text: netText, size: 'micro', mono: true, grow: true, maxLines: 1, truncate: true },
    ],
  });

  const batText = snap.battery?.error
    ? snap.battery.error
    : snap.battery?.present
      ? `${snap.battery.pct ?? '—'}%（${snap.battery.charging ? '充电/交流电' : '电池供电'}）`
      : '无电池 / 交流电';
  children.push({
    type: 'row',
    gap: 8,
    align: 'center',
    children: [
      { type: 'text', text: '电池', size: 'small', tone: 'muted', width: 42 },
      { type: 'text', text: batText, size: 'micro', tone: batteryTone(snap.battery), grow: true, maxLines: 1, truncate: true },
      { type: 'text', text: `运行 ${formatUptime(snap.uptimeSecs)}`, size: 'micro', tone: 'muted', maxLines: 1 },
      { type: 'button', key: 'refresh', label: '刷新', icon: 'refresh', iconOnly: true, action: 'refresh' },
    ],
  });

  return { type: 'col', gap: 8, children };
}

runPlugin({
  pluginId: PLUGIN_ID,
  async render(req) {
    const snap = collectSnapshot(req.instanceId || 'default');
    return okUi(buildUi(snap));
  },
  async action(req) {
    if (req.action === 'refresh') {
      const snap = collectSnapshot(req.instanceId || 'default');
      return okUi(buildUi(snap), { toast: '系统状态已刷新' });
    }
    return fail(`未知操作：${String(req.action)}`, 'unknown_action');
  },
});
