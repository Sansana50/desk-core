// =========================================================================
// Desk Core · 边缘设备真实内存遥测模块 (src/edge-telemetry.js)
// 在 Linux / Android 优先解析 /proc/meminfo 的 MemAvailable，
// 避免将可随时回收的 Linux Page Cache 误判为“内存已耗尽”。
// =========================================================================

'use strict';

const fs = require('fs');
const os = require('os');

/**
 * 解析 Linux /proc/meminfo 文本，返回关键字段的字节数（未找到字段为 null）
 */
function parseLinuxMemInfo(rawText) {
  const text = String(rawText || '');
  if (!text) return null;
  const readKb = (key) => {
    const m = text.match(new RegExp(`^${key}:\\s*(\\d+)\\s*kB`, 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = readKb('MemTotal');
  if (!Number.isFinite(total) || total <= 0) return null;
  const free = readKb('MemFree');
  const available = readKb('MemAvailable');
  const buffers = readKb('Buffers');
  const cached = readKb('Cached');
  const sReclaimable = readKb('SReclaimable');
  const swapTotal = readKb('SwapTotal');
  const swapFree = readKb('SwapFree');
  return {
    totalBytes: total,
    freeBytes: free,
    availableBytes: available,
    buffersBytes: buffers,
    cachedBytes: cached,
    sReclaimableBytes: sReclaimable,
    swapTotalBytes: swapTotal,
    swapFreeBytes: swapFree
  };
}

/**
 * 采集边缘节点内存统计：
 * - Linux / Android：优先以 MemAvailable 计算真实内存压力占比，并附带 cache / free / swap 明细
 * - 其他平台或读取失败：平滑回退 os.totalmem() / os.freemem()
 */
function readEdgeMemory({ fsMod = fs, osMod = os, platform = process.platform, meminfoPath = '/proc/meminfo' } = {}) {
  const toGB = (bytes) => +(Math.max(0, Number(bytes) || 0) / (1024 ** 3)).toFixed(2);

  if (platform === 'linux' || platform === 'android') {
    try {
      const raw = fsMod.readFileSync(meminfoPath, 'utf8');
      const info = parseLinuxMemInfo(raw);
      if (info && info.totalBytes > 0) {
        const reclaimable = (info.buffersBytes || 0) + (info.cachedBytes || 0) + (info.sReclaimableBytes || 0);
        const avail = Number.isFinite(info.availableBytes)
          ? info.availableBytes
          : Math.min(info.totalBytes, (info.freeBytes || 0) + reclaimable);
        const used = Math.max(0, info.totalBytes - avail);
        const swapTotal = info.swapTotalBytes || 0;
        const swapUsed = swapTotal > 0 && Number.isFinite(info.swapFreeBytes)
          ? Math.max(0, swapTotal - info.swapFreeBytes)
          : 0;
        return {
          memTotalGB: +(info.totalBytes / (1024 ** 3)).toFixed(1),
          memUsedGB: +(used / (1024 ** 3)).toFixed(1),
          memAvailableGB: toGB(avail),
          memFreeGB: toGB(info.freeBytes != null ? info.freeBytes : avail),
          memCacheGB: toGB(reclaimable),
          memPercent: Math.max(0, Math.min(100, Math.round((used / info.totalBytes) * 100))),
          swapTotalGB: toGB(swapTotal),
          swapUsedGB: toGB(swapUsed),
          memSource: 'proc-meminfo'
        };
      }
    } catch (_) {
      // 回退 os.freemem()
    }
  }

  const total = osMod.totalmem() || 1;
  const free = osMod.freemem();
  const used = Math.max(0, total - free);
  return {
    memTotalGB: +(total / (1024 ** 3)).toFixed(1),
    memUsedGB: +(used / (1024 ** 3)).toFixed(1),
    memAvailableGB: toGB(free),
    memFreeGB: toGB(free),
    memCacheGB: 0,
    memPercent: Math.max(0, Math.min(100, Math.round((used / total) * 100))),
    swapTotalGB: 0,
    swapUsedGB: 0,
    memSource: 'os-freemem'
  };
}

module.exports = {
  parseLinuxMemInfo,
  readEdgeMemory
};
