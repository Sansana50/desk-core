// =========================================================================
// Desk Core · 24h 穿戴健康离线缓存库（小米手环 · Mi Health Pro 同步）(src/mi-health.js)
// 职责：
//   1. 主力电脑在线时自动接收 Desk Hub 桥接过来的 Mi Health Pro 结构化摘要，并原子落盘至平板本地
//   2. 主力电脑关机休眠后 24h 继续保留最新缓存供平板中枢展示与小七语音问答，绝不被空值/离线态覆盖
// =========================================================================

'use strict';

const fs = require('fs');
const { writeJsonAtomicSync } = require('./security');

function formatSleepZh(minutes) {
  const m = Math.round(Number(minutes) || 0);
  if (m <= 0) return '';
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h <= 0) return `${rem}分`;
  return rem > 0 ? `${h}小时${rem}分` : `${h}小时`;
}

function createMiHealthStore({ filePath, nowFn = () => Date.now() } = {}) {
  function loadState() {
    try {
      if (filePath && fs.existsSync(filePath)) {
        const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (obj && typeof obj === 'object' && obj.hasData) {
          return obj;
        }
      }
    } catch (_) {}
    return {
      available: false,
      connected: false,
      hasData: false,
      syncing: false,
      date: '',
      steps: 0,
      stepGoal: 8000,
      activeKcal: 0,
      distanceKm: 0,
      heartLatest: null,
      heartResting: null,
      heartMin: null,
      heartMax: null,
      sleepDate: '',
      sleepMinutes: null,
      sleepText: '',
      sleepScore: null,
      sleepBedtime: '',
      sleepWakeTime: '',
      sleepDeepMin: null,
      sleepLightMin: null,
      sleepRemMin: null,
      spo2Latest: null,
      stressLatest: null,
      stressLevel: '',
      recentDays: [],
      coverage: {},
      totalRows: 0,
      lastSyncedAt: null,
      stale: true,
      updatedAt: 0,
      cachedAt: 0
    };
  }

  let state = loadState();
  let lastSig = '';

  function saveState() {
    if (!filePath) return;
    writeJsonAtomicSync(filePath, state);
  }

  function applyPcSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return false;
    if (!snap.available && !snap.hasData) {
      // 主机未运行 Mi Health Pro 时，仅更新在线标记，保留平板已有历史缓存
      state.available = false;
      state.syncing = false;
      return false;
    }

    if (!snap.hasData && state.hasData) {
      state.available = !!snap.available;
      state.connected = !!snap.connected;
      state.syncing = !!snap.syncing;
      return false;
    }

    const next = {
      available: !!snap.available,
      connected: !!snap.connected,
      hasData: !!snap.hasData,
      syncing: !!snap.syncing,
      date: String(snap.date || state.date || ''),
      steps: Math.max(0, Math.round(Number(snap.steps || 0))),
      stepGoal: Math.max(1000, Math.round(Number(snap.stepGoal || 8000))),
      activeKcal: Math.max(0, Math.round(Number(snap.activeKcal || 0))),
      distanceKm: Number(Number(snap.distanceKm || 0).toFixed(2)),
      heartLatest: snap.heartLatest != null ? Math.round(Number(snap.heartLatest)) : null,
      heartResting: snap.heartResting != null ? Math.round(Number(snap.heartResting)) : null,
      heartMin: snap.heartMin != null ? Math.round(Number(snap.heartMin)) : null,
      heartMax: snap.heartMax != null ? Math.round(Number(snap.heartMax)) : null,
      sleepDate: String(snap.sleepDate || ''),
      sleepMinutes: snap.sleepMinutes != null ? Math.round(Number(snap.sleepMinutes)) : null,
      sleepText: String(snap.sleepText || (snap.sleepMinutes ? formatSleepZh(snap.sleepMinutes) : '')),
      sleepScore: snap.sleepScore != null ? Math.round(Number(snap.sleepScore)) : null,
      sleepBedtime: String(snap.sleepBedtime || ''),
      sleepWakeTime: String(snap.sleepWakeTime || ''),
      sleepDeepMin: snap.sleepDeepMin != null ? Math.round(Number(snap.sleepDeepMin)) : null,
      sleepLightMin: snap.sleepLightMin != null ? Math.round(Number(snap.sleepLightMin)) : null,
      sleepRemMin: snap.sleepRemMin != null ? Math.round(Number(snap.sleepRemMin)) : null,
      spo2Latest: snap.spo2Latest != null ? Math.round(Number(snap.spo2Latest)) : null,
      stressLatest: snap.stressLatest != null ? Math.round(Number(snap.stressLatest)) : null,
      stressLevel: String(snap.stressLevel || ''),
      recentDays: Array.isArray(snap.recentDays) ? snap.recentDays.slice(-7) : [],
      coverage: snap.coverage && typeof snap.coverage === 'object' ? snap.coverage : {},
      totalRows: Math.max(0, Math.round(Number(snap.totalRows || 0))),
      lastSyncedAt: snap.lastSyncedAt || null,
      stale: !!snap.stale,
      updatedAt: Number(snap.updatedAt || nowFn()),
      cachedAt: nowFn()
    };

    const sig = JSON.stringify({
      d: next.date, s: next.steps, k: next.activeKcal,
      hl: next.heartLatest, hr: next.heartResting,
      sm: next.sleepMinutes, sc: next.sleepScore,
      sp: next.spo2Latest, st: next.stressLatest,
      tr: next.totalRows, sy: next.syncing, ls: next.lastSyncedAt
    });
    state = next;
    if (sig !== lastSig) {
      lastSig = sig;
      if (state.hasData) saveState();
      return true;
    }
    return false;
  }

  function getSnapshot() {
    return state;
  }

  function buildPromptContext() {
    if (!state.hasData) return '';
    const lines = ['【主人穿戴健康数据（小米手环 · 24h 本地缓存）】'];
    const todayParts = [];
    if (state.steps > 0 || state.activeKcal > 0) {
      todayParts.push(`步数 ${state.steps}/${state.stepGoal} 步（${state.distanceKm}公里 · ${state.activeKcal}千卡）`);
    }
    if (state.heartLatest != null) {
      todayParts.push(`最新心率 ${state.heartLatest} bpm${state.heartResting != null ? ' / 静息 ' + state.heartResting + ' bpm' : ''}`);
    } else if (state.heartResting != null) {
      todayParts.push(`静息心率 ${state.heartResting} bpm`);
    }
    if (state.spo2Latest != null) todayParts.push(`血氧 ${state.spo2Latest}%`);
    if (state.stressLatest != null) todayParts.push(`压力 ${state.stressLatest}`);
    if (todayParts.length) {
      lines.push(`- 日期 ${state.date || '--'}：${todayParts.join(' | ')}`);
    }

    if (state.sleepMinutes > 0) {
      const sParts = [];
      if (state.sleepScore != null) sParts.push(`评分 ${state.sleepScore}`);
      if (state.sleepBedtime && state.sleepWakeTime) sParts.push(`${state.sleepBedtime}~${state.sleepWakeTime}`);
      if (state.sleepDeepMin != null) sParts.push(`深睡 ${state.sleepDeepMin}分`);
      if (state.sleepLightMin != null) sParts.push(`浅睡 ${state.sleepLightMin}分`);
      if (state.sleepRemMin != null) sParts.push(`REM ${state.sleepRemMin}分`);
      const dTag = state.sleepDate && state.sleepDate !== state.date ? `（${state.sleepDate}）` : '';
      lines.push(`- 最近睡眠${dTag}：${state.sleepText || formatSleepZh(state.sleepMinutes)}${sParts.length ? '（' + sParts.join(' · ') + '）' : ''}`);
    }

    if (Array.isArray(state.recentDays) && state.recentDays.length > 0) {
      const valid = state.recentDays.filter(d => d && (d.steps > 0 || d.sleepMinutes > 0));
      if (valid.length > 0) {
        const trend = valid.map(d => {
          const shortD = String(d.date || '').slice(5);
          const sTxt = d.sleepMinutes > 0 ? `/睡${formatSleepZh(d.sleepMinutes)}` : '';
          return `${shortD}:${d.steps}步${sTxt}`;
        }).join('，');
        lines.push(`- 近 7 日记录：${trend}`);
      }
    }

    if (lines.length === 1 && state.totalRows > 0) {
      lines.push(`- 历史健康库已同步 ${state.totalRows} 条记录（后台仍在回填中）`);
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  return {
    applyPcSnapshot,
    getSnapshot,
    buildPromptContext
  };
}

module.exports = {
  createMiHealthStore,
  formatSleepZh
};
