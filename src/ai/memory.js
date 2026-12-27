// =========================================================================
// Desk Core · 短时多轮对话记忆模块（3 分钟滑动窗口，最多 5 轮） (src/ai/memory.js)
// =========================================================================

'use strict';

const MEMORY_TTL_MS = 3 * 60 * 1000;
const MAX_MEMORY_TURNS = 5;

let conversationHistory = [];
let lastMemoryTs = 0;

function getActiveHistory(enabled = true, nowMs = Date.now()) {
  if (!enabled) return [];
  if (!conversationHistory.length || (nowMs - lastMemoryTs) > MEMORY_TTL_MS) {
    conversationHistory = [];
    lastMemoryTs = 0;
    return [];
  }
  return conversationHistory.slice(-MAX_MEMORY_TURNS * 2).map(m => ({ role: m.role, content: m.content }));
}

function appendHistoryTurn(userText, assistantText, enabled = true, nowMs = Date.now()) {
  if (!enabled) return;
  const u = String(userText || '').trim().slice(0, 260);
  const a = String(assistantText || '').trim().slice(0, 320);
  if (!u || !a) return;
  if ((nowMs - lastMemoryTs) > MEMORY_TTL_MS) {
    conversationHistory = [];
  }
  conversationHistory.push({ role: 'user', content: u, ts: nowMs });
  conversationHistory.push({ role: 'assistant', content: a, ts: nowMs });
  const maxMsgs = MAX_MEMORY_TURNS * 2;
  if (conversationHistory.length > maxMsgs) {
    conversationHistory = conversationHistory.slice(-maxMsgs);
  }
  lastMemoryTs = nowMs;
}

function clearConversationMemory() {
  conversationHistory = [];
  lastMemoryTs = 0;
}

function getMemoryStats(nowMs = Date.now()) {
  const active = getActiveHistory(true, nowMs);
  return {
    turns: Math.floor(active.length / 2),
    lastTs: lastMemoryTs,
    ttlMs: MEMORY_TTL_MS
  };
}

module.exports = {
  MEMORY_TTL_MS,
  MAX_MEMORY_TURNS,
  getActiveHistory,
  appendHistoryTurn,
  clearConversationMemory,
  getMemoryStats
};
