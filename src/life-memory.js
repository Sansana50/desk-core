// =========================================================================
// Desk Core · 24h 生活记忆库（与电脑 Muse 共享 DeskMemory）+ Muse 近期动态沉淀 (src/life-memory.js)
// 核心能力：
//   1. 电脑在线时按指纹增量拉取 Documents\DeskMemory\*.md 并持久化至平板本地，断电/关机 24h 仍可读
//   2. 离线双向回写队列：平板端新增备忘立即写入本地缓存，电脑开机上线后自动补写回 PC memo.md 供 Muse 读取
//   3. 方案 3 Muse 通知沉淀：自动归档最近 15 条来自 Muse 的 Windows 推送通知并注入小七上下文
// =========================================================================

'use strict';

const fs = require('fs');

const MAX_MUSE_FEED = 15;
const MAX_PENDING_MEMOS = 30;

function stripTemplateComments(mdText) {
  return String(mdText || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatStamp(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isMuseNotification(item) {
  if (!item || typeof item !== 'object') return false;
  const src = String(item.source || item.app || '').toLowerCase();
  return src === 'muse' || src.includes('facebook.muse') || /\bmuse\b/.test(src);
}

function createLifeMemoryStore({ filePath, museFeedPath, nowFn = () => Date.now() }) {
  function loadState() {
    try {
      if (filePath && fs.existsSync(filePath)) {
        const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (obj && typeof obj === 'object') {
          return {
            pcDir: String(obj.pcDir || ''),
            version: String(obj.version || ''),
            lastSyncAt: Number(obj.lastSyncAt || 0),
            files: Array.isArray(obj.files) ? obj.files.slice(0, 10) : [],
            pendingMemos: Array.isArray(obj.pendingMemos) ? obj.pendingMemos.slice(0, MAX_PENDING_MEMOS) : []
          };
        }
      }
    } catch (_) {}
    return { pcDir: '', version: '', lastSyncAt: 0, files: [], pendingMemos: [] };
  }

  function loadMuseFeed() {
    try {
      if (museFeedPath && fs.existsSync(museFeedPath)) {
        const arr = JSON.parse(fs.readFileSync(museFeedPath, 'utf8'));
        if (Array.isArray(arr)) return arr.slice(0, MAX_MUSE_FEED);
      }
    } catch (_) {}
    return [];
  }

  let state = loadState();
  let museFeed = loadMuseFeed();

  function saveState() {
    if (!filePath) return;
    try {
      fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
    } catch (_) {}
  }

  function saveMuseFeed() {
    if (!museFeedPath) return;
    try {
      fs.writeFileSync(museFeedPath, JSON.stringify(museFeed, null, 2), 'utf8');
    } catch (_) {}
  }

  function applyPcSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return false;
    state.pcDir = String(snap.dir || state.pcDir || '');
    state.version = String(snap.version || '');
    state.lastSyncAt = nowFn();
    if (Array.isArray(snap.files)) {
      state.files = snap.files
        .filter(f => f && f.name && typeof f.content === 'string')
        .slice(0, 10)
        .map(f => ({
          name: String(f.name).slice(0, 64),
          content: String(f.content).slice(0, 6500),
          mtimeMs: Number(f.mtimeMs || 0),
          size: Number(f.size || f.content.length)
        }));
    }
    saveState();
    return true;
  }

  function appendMemoLocalAndQueue(rawText, file = 'memo.md') {
    const cleanText = String(rawText || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
    if (!cleanText) return { ok: false, msg: '备忘内容为空' };
    const targetFile = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,32}\.(md|txt)$/.test(String(file || ''))
      ? String(file) : 'memo.md';
    const ts = nowFn();
    const line = `- [${formatStamp(ts)}] ${cleanText}`;

    // 立即更新平板本地缓存，确保即使电脑离线小七下一秒也能查到
    const idx = state.files.findIndex(f => f.name.toLowerCase() === targetFile.toLowerCase());
    if (idx >= 0) {
      const prev = state.files[idx].content || '';
      const sep = prev && !prev.endsWith('\n') ? '\n' : '';
      state.files[idx] = {
        ...state.files[idx],
        content: (prev + sep + line).slice(-6500),
        mtimeMs: ts
      };
    } else {
      state.files.push({
        name: targetFile,
        content: `# 近期事项与双向备忘 (Muse ⇄ Desk Core)\n\n${line}`,
        mtimeMs: ts,
        size: line.length
      });
    }

    const entry = {
      id: 'memo-' + ts.toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      file: targetFile,
      text: cleanText,
      createdAt: ts
    };
    state.pendingMemos.push(entry);
    if (state.pendingMemos.length > MAX_PENDING_MEMOS) {
      state.pendingMemos = state.pendingMemos.slice(-MAX_PENDING_MEMOS);
    }
    saveState();
    return { ok: true, entry };
  }

  async function flushPendingToPc(sendAppendFn) {
    if (!state.pendingMemos.length || typeof sendAppendFn !== 'function') {
      return { flushed: 0, remaining: state.pendingMemos.length };
    }
    let flushed = 0;
    const remaining = [];
    let stopSending = false;
    for (const item of state.pendingMemos) {
      if (stopSending) {
        remaining.push(item);
        continue;
      }
      try {
        const res = await sendAppendFn(item);
        if (res && res.ok) {
          flushed++;
        } else {
          remaining.push(item);
          stopSending = true;
        }
      } catch (_) {
        remaining.push(item);
        stopSending = true;
      }
    }
    if (flushed > 0) {
      state.pendingMemos = remaining;
      saveState();
    }
    return { flushed, remaining: remaining.length };
  }

  function ingestNotifications(list) {
    if (!Array.isArray(list) || !list.length) return 0;
    let added = 0;
    const candidates = list.filter(isMuseNotification).sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const n of candidates) {
      const title = String(n.title || '').trim().slice(0, 120);
      const body = String(n.body || '').trim().slice(0, 320);
      if (!title && !body) continue;
      const ts = Number(n.ts || nowFn());
      const dup = museFeed.find(x =>
        x.title === title && x.body === body && Math.abs((x.ts || 0) - ts) < 30 * 60 * 1000
      );
      if (dup) continue;
      museFeed.unshift({
        id: String(n.id || ('muse-' + ts)),
        title,
        body,
        ts
      });
      added++;
    }
    if (added > 0) {
      museFeed.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      if (museFeed.length > MAX_MUSE_FEED) museFeed.length = MAX_MUSE_FEED;
      saveMuseFeed();
    }
    return added;
  }

  function buildPromptContext({ maxMemoryChars = 3200, maxMuseItems = 8 } = {}) {
    const sections = [];

    if (state.files.length > 0) {
      const blocks = [];
      let used = 0;
      for (const f of state.files) {
        const clean = stripTemplateComments(f.content);
        if (!clean) continue;
        const header = `[${f.name}]\n`;
        const budget = maxMemoryChars - used - header.length;
        if (budget < 40) break;
        const body = clean.length > budget ? (clean.slice(0, budget) + '…') : clean;
        blocks.push(header + body);
        used += header.length + body.length + 2;
      }
      if (blocks.length > 0) {
        sections.push('【主人长期生活记忆库 (DeskMemory · 与电脑 Muse 共享)】\n' + blocks.join('\n\n'));
      }
    }

    if (museFeed.length > 0) {
      const lines = museFeed.slice(0, maxMuseItems).map(item => {
        const d = new Date(item.ts || nowFn());
        const pad = n => String(n).padStart(2, '0');
        const tsStr = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        return `- (${tsStr}) ${item.title}${item.body ? '：' + item.body.slice(0, 100) : ''}`;
      });
      sections.push('【电脑 Muse 近期推送动态】\n' + lines.join('\n'));
    }

    return sections.join('\n\n');
  }

  function getSummary() {
    return {
      pcDir: state.pcDir,
      version: state.version,
      lastSyncAt: state.lastSyncAt,
      fileCount: state.files.length,
      files: state.files.map(f => ({
        name: f.name,
        chars: stripTemplateComments(f.content).length,
        mtimeMs: f.mtimeMs || 0
      })),
      pendingCount: state.pendingMemos.length,
      museCount: museFeed.length
    };
  }

  function getFullData() {
    return {
      ...getSummary(),
      contents: state.files,
      museFeed: museFeed.slice(0, MAX_MUSE_FEED)
    };
  }

  return {
    applyPcSnapshot,
    appendMemoLocalAndQueue,
    flushPendingToPc,
    ingestNotifications,
    buildPromptContext,
    getSummary,
    getFullData
  };
}

module.exports = {
  createLifeMemoryStore,
  stripTemplateComments,
  isMuseNotification
};
