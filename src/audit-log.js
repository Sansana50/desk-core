// =========================================================================
// Desk Core · 轻量环形持久化审计账本 (src/audit-log.js)
// -------------------------------------------------------------------------
// 零依赖 JSONL 审计日志，记录 MCP 物理审批、语音回复、旋钮操作与高危防注入拦截。
// 严格脱敏：绝不记录口令/API Key，自动截断超长文本并限制保留最近 200 条。
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createAuditLogStore({ filePath, maxEntries = 200 } = {}) {
  const logFile = String(filePath || '').trim();
  const limitMax = Math.max(20, Math.min(1000, parseInt(maxEntries, 10) || 200));
  let memoryRing = [];

  function sanitizeSpeaker(spk) {
    if (!spk || typeof spk !== 'object') return null;
    return {
      channel: spk.channel ? String(spk.channel).slice(0, 32) : undefined,
      device: spk.device ? String(spk.device).slice(0, 32) : undefined,
      name: spk.name ? String(spk.name).slice(0, 32) : undefined,
      role: spk.role ? String(spk.role).slice(0, 16) : undefined,
      verified: typeof spk.verified === 'boolean' ? spk.verified : null,
      isOwner: typeof spk.isOwner === 'boolean' ? spk.isOwner : null,
      score: typeof spk.score === 'number' && Number.isFinite(spk.score) ? +spk.score.toFixed(3) : null
    };
  }

  function loadInitial() {
    if (!logFile || !fs.existsSync(logFile)) return;
    try {
      const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-limitMax)) {
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object') parsed.push(obj);
        } catch (_) {}
      }
      memoryRing = parsed;
    } catch (_) {
      memoryRing = [];
    }
  }

  function compactDiskIfNeeded() {
    if (!logFile) return;
    const dir = path.dirname(logFile);
    const tmp = `${logFile}.tmp.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(6).toString('hex')}`;
    const content = memoryRing.map(x => JSON.stringify(x)).join('\n') + (memoryRing.length ? '\n' : '');
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, content, 'utf8');
      try {
        fs.renameSync(tmp, logFile);
      } catch (_) {
        // Windows 杀毒/索引瞬时锁文件回退直接覆盖并清理临时文件，防止残留 .tmp
        fs.writeFileSync(logFile, content, 'utf8');
        try { fs.unlinkSync(tmp); } catch (__) {}
      }
    } catch (_) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) {}
    }
  }

  function append(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const entry = {
      ts: Number(src.ts) || Date.now(),
      type: String(src.type || 'event').trim().slice(0, 32),
      askId: src.askId ? String(src.askId).trim().slice(0, 64) : undefined,
      kind: src.kind ? String(src.kind).trim().slice(0, 16) : undefined,
      riskLevel: src.riskLevel ? String(src.riskLevel).trim().slice(0, 16) : undefined,
      source: src.source ? String(src.source).trim().slice(0, 32) : undefined,
      prompt: src.prompt ? String(src.prompt).trim().slice(0, 160) : undefined,
      answered: typeof src.answered === 'boolean' ? src.answered : undefined,
      approved: typeof src.approved === 'boolean' ? src.approved : undefined,
      inputMethod: src.inputMethod ? String(src.inputMethod).trim().slice(0, 24) : undefined,
      reason: src.reason ? String(src.reason).trim().slice(0, 40) : undefined,
      detail: src.detail ? String(src.detail).trim().slice(0, 160) : undefined,
      speaker: sanitizeSpeaker(src.speaker)
    };
    memoryRing.push(entry);
    let compacted = false;
    if (memoryRing.length > limitMax) {
      memoryRing = memoryRing.slice(-limitMax);
      compactDiskIfNeeded();
      compacted = true;
    }
    if (!compacted && logFile) {
      try {
        const dir = path.dirname(logFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
      } catch (_) {}
    }
    return entry;
  }

  function list(limit = 50) {
    const n = Math.max(1, Math.min(limitMax, parseInt(limit, 10) || 50));
    return memoryRing.slice(-n).reverse();
  }

  loadInitial();
  return { append, list, getCount: () => memoryRing.length };
}

module.exports = { createAuditLogStore };
