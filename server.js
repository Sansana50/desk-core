// =========================================================================
// Desk Core v2.0.0 — 24 小时独立边缘中枢壳 + PC 无线算力坞 + MCP 物理/浏览器审批总线
// 轻量纯 Node.js 后端内核（零 npm 第三方依赖，支持 Docker / Termux / Linux / Windows / macOS）
//
// 模块分层：
//   - src/security.js      : 私网/Tailscale 白名单、常量时间鉴权、SSRF 防护、原子 JSON I/O
//   - src/config-schema.js : 与 Desk Hub 同源的 UI 配置、快捷宏与 JSON 数据小组件 Schema
//   - src/config.js        : 中枢节点、AI 路由、TTS、声纹偏好与传感器联动配置
//   - src/otp.js           : 高精度验证码提取
//   - src/weather.js       : 抗代理漂移地理位置解析与 Open-Meteo 气象映射
//   - src/widgets.js       : 24h 自定义 JSON 数据卡片拉取与点路径提取引擎
//   - src/reminders.js     : 24h 持久化定时提醒调度与中文自然语言时间解析
//   - src/voice-duck.js    : 串行化 PC 媒体自动暂避状态机
//   - src/pc-dock.js       : PC 无线算力坞心跳探测、代理与算力路由计算
//   - src/life-memory.js   : 与桌面助手 (Muse) 双向同步的 DeskMemory 生活记忆库
//   - src/ai/actions.js    : 声纹防伪造/防注入网关、TTS 分句对齐、快车道与动作执行器
//   - src/ai/memory.js     : 3 分钟 / 5 轮短时多轮对话滑动记忆
// =========================================================================

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const qr = require('./qr');
const wol = require('./wol');
const assistant = require('./assistant');
const edgeTts = require('./edge-tts');

const {
  DEFAULT_CORE_CONFIG,
  isLoopbackIP,
  isAllowedIP,
  createAuthTokenManager,
  isSafeLoopbackBypass,
  isLoopbackTokenRequired,
  isRequestAuthorized,
  createRateLimiter,
  createConcurrencyLimiter,
  buildPairingUrl,
  validateExternalHttpUrl,
  guardCustomActionsWrite,
  writeJsonAtomicSync,
  readBodyOrReject,
  normalizeUiConfig,
  normalizeExtensions,
  normalizePcNode,
  normalizeAiRouter,
  normalizeTtsConfig,
  sanitizeTtsConfigForPublic,
  normalizeVoicePrefs,
  normalizeSensorAutomation,
  maskSecret,
  loadConfig,
  saveConfig
} = require('./src/config');
const { extractOtpCode } = require('./src/otp');
const { mapWmoWeather, resolveAutoLocation, geocodeCity } = require('./src/weather');
const { createWidgetFetcher } = require('./src/widgets');
const { createReminderStore, parseReminderActionSpec } = require('./src/reminders');
const { createVoiceDuckController } = require('./src/voice-duck');
const { createPcDockController } = require('./src/pc-dock');
const { smartWakePc } = require('./src/pc-wake');
const { createLifeMemoryStore } = require('./src/life-memory');
const { createMiHealthStore } = require('./src/mi-health');
const { readEdgeMemory } = require('./src/edge-telemetry');
const { createAuditLogStore } = require('./src/audit-log');
const { createVoiceBus } = require('./src/voice-bus');
const { synthesizeWithFallback, isSafeTtsEndpointUrl, verifyResolvedEndpointDns } = require('./src/tts-router');
const { sanitizeSpeakerByOrigin } = require('./src/ai/actions');

const CORE_VERSION = '2.0.1';
const PORT = parseInt(process.env.DESK_CORE_PORT || '8890', 10);
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const PUBLIC_PREFIX = PUBLIC_DIR + path.sep;
const DATA_DIR = path.resolve(process.env.DESK_CORE_DATA_DIR || path.join(__dirname, 'data'));
const CONFIG_FILE = path.join(DATA_DIR, 'core-config.json');
const NOTIFY_FILE = path.join(DATA_DIR, 'notifications.json');
const NOTES_FILE = path.join(DATA_DIR, 'notes.json');
const WEATHER_CACHE_FILE = path.join(DATA_DIR, 'weather_cache.json');
const SENSORS_FILE = path.join(DATA_DIR, 'sensors.json');
const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');
const LIFE_MEMORY_FILE = path.join(DATA_DIR, 'life-memory.json');
const MUSE_FEED_FILE = path.join(DATA_DIR, 'muse-feed.json');
const MI_HEALTH_FILE = path.join(DATA_DIR, 'mi-health.json');
const AUDIT_LOG_FILE = path.join(DATA_DIR, 'audit-log.jsonl');
const SENSOR_TOKEN_FILE = path.join(DATA_DIR, 'sensor-token');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let cachedSensorToken = '';
let cachedSensorTokenAt = 0;
function getSensorToken() {
  const fromEnv = String(process.env.DESK_SENSOR_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const now = Date.now();
  if (now - cachedSensorTokenAt < 3000) return cachedSensorToken;
  cachedSensorTokenAt = now;
  try {
    if (fs.existsSync(SENSOR_TOKEN_FILE)) {
      cachedSensorToken = String(fs.readFileSync(SENSOR_TOKEN_FILE, 'utf8') || '').trim();
      return cachedSensorToken;
    }
  } catch (_) {}
  cachedSensorToken = '';
  return '';
}

const isFreshInstall = !fs.existsSync(CONFIG_FILE);
const authTokenManager = createAuthTokenManager({
  dataDir: DATA_DIR,
  configFile: CONFIG_FILE,
  envKeys: ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN']
});
const initialAuthState = authTokenManager.init({ isFreshInstall });

function getAuthState() {
  return authTokenManager.resolveState();
}

function getAuthToken() {
  return getAuthState().token;
}

function isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authState) {
  const allowLoopbackBypass = !isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN']);
  return isRequestAuthorized(req, parsedUrl, expectedTok, {
    remoteIp,
    allowLoopbackBypass,
    failClosed: !!(authState && authState.failClosed)
  });
}

// 声明式最小公开 API 白名单（其余全部 /api/* 默认拒绝并要求通过口令或合法本机回环鉴权）
const CORE_PUBLIC_API_ROUTES = new Set([
  'GET /api/health',
  'GET /api/network',
  'POST /api/auth/enable'
]);
const MAX_SSE_CLIENTS = 32;
const MAX_NON_VOICE_SSE_CLIENTS = 28; // 至少为 role=voice (Desk Voice APK) 保留 4 个专属槽位，防止被普通客户端饿死
const MAX_VOICE_SSE_CLIENTS = 6; // 同时限制 voice 角色上限，防止已配对设备误带 role=voice 占满全池
const MAX_VOICE_ASK_QUEUE = 5;
const ttsRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45 });
const ttsConcurrencyLimiter = createConcurrencyLimiter(2);

let appConfig = loadConfig(CONFIG_FILE);

function isExtEnabled(key) {
  const exts = normalizeExtensions(appConfig.extensions);
  return exts[key] !== false;
}

// ==================== 通用超时 JSON 请求 ====================
async function fetchJsonWithTimeout(url, timeoutMs = 8000, extraHeaders = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: c.signal,
      headers: { 'User-Agent': 'DeskCore/1.4', ...extraHeaders }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// ==================== 24h 自定义 JSON 数据小组件引擎 ====================
const widgetFetcher = createWidgetFetcher({ selfPort: PORT });
let cachedWidgets = [];

async function refreshWidgets(force = false) {
  const localCfg = (appConfig.ui && Array.isArray(appConfig.ui.customWidgets)) ? appConfig.ui.customWidgets : [];
  const pcCfg = (pcState.online && pcState.status && pcState.status.uiConfig && Array.isArray(pcState.status.uiConfig.customWidgets))
    ? pcState.status.uiConfig.customWidgets : [];
  const activeWidgets = localCfg.length > 0 ? localCfg : pcCfg;
  if (!activeWidgets.length) {
    cachedWidgets = [];
    return [];
  }
  cachedWidgets = await widgetFetcher.evaluateWidgets(activeWidgets, force);
  return cachedWidgets;
}

// ==================== 本地 24h 通知中心 + PC 通知合并 ====================
let notifyStore = loadNotifyStore();
let pcNotifications = [];

function loadNotifyStore() {
  try {
    if (fs.existsSync(NOTIFY_FILE)) {
      const obj = JSON.parse(fs.readFileSync(NOTIFY_FILE, 'utf8'));
      return {
        clearedBefore: Number(obj.clearedBefore || 0),
        custom: Array.isArray(obj.custom) ? obj.custom.slice(0, 50) : []
      };
    }
  } catch (_) {}
  return { clearedBefore: 0, custom: [] };
}

function saveNotifyStore() {
  writeJsonAtomicSync(NOTIFY_FILE, notifyStore);
}

function addLocalNotification(payload) {
  const source = String(payload.source || payload.app || payload.from || 'Webhook').trim().slice(0, 20) || 'Webhook';
  const title = String(payload.title || payload.subject || source || '新通知').trim().slice(0, 120);
  const body = String(payload.body || payload.content || payload.message || payload.msg || payload.text || '').trim().slice(0, 600);
  const lowSrc = (source + ' ' + title).toLowerCase();
  let tag = 'hook';
  if (lowSrc.includes('antigravity') || lowSrc.includes('claude') || lowSrc.includes('bot') || lowSrc.includes('ai')) tag = 'ai';
  else if (lowSrc.includes('手机') || lowSrc.includes('短信') || lowSrc.includes('sms') || lowSrc.includes('微信') || lowSrc.includes('phone')) tag = 'phone';
  else if (lowSrc.includes('esp32') || lowSrc.includes('中枢') || lowSrc.includes('wol')) tag = 'sys';

  const item = {
    id: 'core-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    source,
    tag,
    channel: 'Core',
    title,
    body,
    otp: extractOtpCode(title + ' ' + body),
    ts: Date.now()
  };
  notifyStore.custom.unshift(item);
  if (notifyStore.custom.length > 50) notifyStore.custom.length = 50;
  saveNotifyStore();
  return item;
}

function getMergedNotifications() {
  const combined = [...notifyStore.custom, ...pcNotifications]
    .filter(n => n && n.ts > notifyStore.clearedBefore)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const out = [];
  for (const n of combined) {
    const dup = out.find(x =>
      x.source === n.source && x.title === n.title && x.body === n.body && Math.abs((x.ts || 0) - (n.ts || 0)) < 5000
    );
    if (!dup) out.push(n);
    if (out.length >= 35) break;
  }
  return out;
}

// ==================== 本地传感器总线 & 毫米波雷达桌前存在联动 (ESP32-S3) ====================
let sensorMap = loadSensors();
let leaveStandbyTimer = null;

function loadSensors() {
  try {
    if (fs.existsSync(SENSORS_FILE)) {
      const obj = JSON.parse(fs.readFileSync(SENSORS_FILE, 'utf8'));
      if (obj && typeof obj === 'object') return obj;
    }
  } catch (_) {}
  return {};
}

function saveSensors() {
  writeJsonAtomicSync(SENSORS_FILE, sensorMap);
}

function handlePresenceTransition(prevPresence, nextPresence, device) {
  if (!isExtEnabled('esp32')) {
    if (leaveStandbyTimer) { clearTimeout(leaveStandbyTimer); leaveStandbyTimer = null; }
    return;
  }
  if (typeof nextPresence !== 'boolean') return;
  const autoCfg = normalizeSensorAutomation(appConfig.sensorAutomation);
  if (nextPresence === true) {
    if (leaveStandbyTimer) {
      clearTimeout(leaveStandbyTimer);
      leaveStandbyTimer = null;
    }
    if (prevPresence !== true && autoCfg.wakeOnPresence) {
      dispatchUiCommand('wake-standby', { device });
    }
  } else if (nextPresence === false && prevPresence === true) {
    if (leaveStandbyTimer) clearTimeout(leaveStandbyTimer);
    if (autoCfg.standbyOnLeaveSec > 0) {
      leaveStandbyTimer = setTimeout(() => {
        leaveStandbyTimer = null;
        dispatchUiCommand('enter-standby', { device });
      }, autoCfg.standbyOnLeaveSec * 1000);
      if (typeof leaveStandbyTimer.unref === 'function') leaveStandbyTimer.unref();
    }
  }
}

let lastKnobForwardErrLogAt = 0;

function forwardKnobVolumeToPc(pcAct, steps) {
  let chain = Promise.resolve();
  for (let i = 0; i < steps; i++) {
    chain = chain.then(() => pcDock.proxyPcJson('/api/action', 'POST', { action: pcAct }, 2500));
  }
  chain.catch((err) => {
    const now = Date.now();
    if (now - lastKnobForwardErrLogAt > 10000) {
      lastKnobForwardErrLogAt = now;
      console.warn(`[esp32-knob] forward ${pcAct} x${steps} failed:`, (err && err.message) || err);
    }
  });
}

function handleSensorKnobEvent(knobEventRaw, device, knobStepsRaw, targetAskIdRaw) {
  const ev = String(knobEventRaw || '').trim().toLowerCase();
  if (!ev) return null;
  const steps = Math.max(1, Math.min(3, parseInt(knobStepsRaw, 10) || 1));
  const requestedAskId = String(targetAskIdRaw || '').trim().slice(0, 64);
  const knobActor = { channel: 'esp32-knob', device, verified: false, isOwner: null, score: null };

  if (ev === 'click') {
    const activeAskId = voiceBus.getActiveVoiceAskId();
    if (activeAskId && voiceBus.hasPendingVoiceAsk(activeAskId)) {
      const targetAskId = activeAskId;
      const activeEntry = voiceBus.getPendingVoiceAsk(targetAskId);
      // 若调用方显式指定 askId 且已过期/不匹配，直接忽略，避免误批下一题
      if (requestedAskId && requestedAskId !== targetAskId) {
        return { event: 'click', action: 'stale_ask_ignored', requestedAskId, activeAskId: targetAskId };
      }
      // 仅确认/审批型提问（kind === 'confirm'）允许物理旋钮短按批准；开放式提问只唤醒屏幕
      if (!activeEntry || activeEntry.kind !== 'confirm') {
        dispatchUiCommand('wake-standby', 'esp32-knob');
        return { event: 'click', action: 'wake_only_open_ask', askId: targetAskId, kind: (activeEntry && activeEntry.kind) || 'open' };
      }
      // 高风险审批（riskLevel === 'high'）禁止裸旋钮一键批准，必须由主人声纹或已认证屏幕触摸确认
      if (activeEntry.riskLevel === 'high') {
        dispatchUiCommand('wake-standby', 'esp32-knob-high-risk');
        auditLog.append({
          type: 'knob_high_risk_blocked',
          askId: targetAskId,
          kind: activeEntry.kind,
          riskLevel: 'high',
          source: activeEntry.source,
          reason: 'high_risk_requires_voice_or_touch',
          speaker: knobActor
        });
        return { event: 'click', action: 'high_risk_blocked', askId: targetAskId, riskLevel: 'high' };
      }
      const settled = settlePendingVoiceAsk(targetAskId, {
        ok: true,
        askId: targetAskId,
        answered: true,
        approved: true,
        inputMethod: 'knob',
        text: '已通过物理旋钮确认批准',
        reason: 'knob_confirm',
        speaker: knobActor
      });
      dispatchUiCommand('wake-standby', 'esp32-knob-confirm');
      return { event: 'click', action: 'ask_confirmed', askId: targetAskId, settled };
    }
    if (requestedAskId) {
      return { event: 'click', action: 'stale_ask_ignored', requestedAskId, activeAskId: null };
    }
    dispatchUiCommand('wake-standby', 'esp32-knob');
    return { event: 'click', action: 'wake' };
  }

  if (ev === 'long_press') {
    const activeAskId = voiceBus.getActiveVoiceAskId();
    if (activeAskId && voiceBus.hasPendingVoiceAsk(activeAskId)) {
      const targetAskId = activeAskId;
      if (requestedAskId && requestedAskId !== targetAskId) {
        return { event: 'long_press', action: 'stale_ask_ignored', requestedAskId, activeAskId: targetAskId };
      }
      const settled = settlePendingVoiceAsk(targetAskId, {
        ok: true,
        askId: targetAskId,
        answered: false,
        approved: false,
        inputMethod: 'knob',
        text: '',
        reason: 'knob_reject',
        speaker: knobActor
      });
      return { event: 'long_press', action: 'ask_rejected', askId: targetAskId, settled };
    }
    if (requestedAskId) {
      return { event: 'long_press', action: 'stale_ask_ignored', requestedAskId, activeAskId: null };
    }
    const seq = broadcastVoiceCancel('esp32-knob');
    return { event: 'long_press', action: 'voice_canceled', seq };
  }

  if (ev === 'cw' || ev === 'ccw') {
    const pcAct = ev === 'cw' ? 'vol-up' : 'vol-down';
    if (pcState.online) {
      forwardKnobVolumeToPc(pcAct, steps);
      return { event: ev, action: pcAct, steps, forwardedToPc: true };
    }
    return { event: ev, action: pcAct, steps, forwardedToPc: false };
  }

  return null;
}

function reportSensor(payload) {
  const device = String(payload.device || payload.id || 'esp32-desk').trim().slice(0, 32) || 'esp32-desk';
  const prev = sensorMap[device] || null;
  const prevPresence = prev ? prev.presence : null;
  const hasTelemetry = (payload.tempC != null && Number.isFinite(Number(payload.tempC)))
    || (payload.humidity != null && Number.isFinite(Number(payload.humidity)))
    || (payload.lightLux != null && Number.isFinite(Number(payload.lightLux)))
    || (payload.batteryPct != null && Number.isFinite(Number(payload.batteryPct)));
  const presenceProvided = typeof payload.presence === 'boolean';
  const presenceChanged = presenceProvided && payload.presence !== prevPresence;
  const isPureKnobEvent = !!String(payload.knobEvent || '').trim() && !hasTelemetry && !presenceChanged;

  const entry = {
    device,
    label: String(payload.label || (prev && prev.label) || device).trim().slice(0, 24),
    tempC: payload.tempC != null && Number.isFinite(Number(payload.tempC)) ? +Number(payload.tempC).toFixed(1) : (prev ? prev.tempC : null),
    humidity: payload.humidity != null && Number.isFinite(Number(payload.humidity)) ? Math.round(Number(payload.humidity)) : (prev ? prev.humidity : null),
    presence: presenceProvided ? payload.presence : (prev ? prev.presence : null),
    lightLux: payload.lightLux != null && Number.isFinite(Number(payload.lightLux)) ? Math.round(Number(payload.lightLux)) : (prev ? prev.lightLux : null),
    batteryPct: payload.batteryPct != null && Number.isFinite(Number(payload.batteryPct)) ? Math.round(Number(payload.batteryPct)) : (prev ? prev.batteryPct : null),
    updatedAt: Date.now()
  };
  sensorMap[device] = entry;
  // 纯旋钮控制事件跳过同步写盘，降低 Flash 写入与按键延迟
  if (!isPureKnobEvent) saveSensors();
  handlePresenceTransition(prevPresence, entry.presence, device);
  const knobAction = handleSensorKnobEvent(payload.knobEvent, device, payload.knobSteps, payload.askId);
  return { entry, knobAction };
}

function getSensorsSummary() {
  if (!isExtEnabled('esp32')) {
    return { primary: null, list: [], disabled: true };
  }
  const now = Date.now();
  const list = Object.values(sensorMap).map(s => ({
    ...s,
    online: (now - (s.updatedAt || 0)) < 5 * 60 * 1000
  })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const primary = list.find(s => s.online && (s.tempC != null || s.humidity != null || s.presence !== null)) || list[0] || null;
  return { primary, list };
}

// ==================== 24h 共享生活记忆库（Muse ⇄ Desk Core）& PC 无线算力坞 ====================
const lifeMemory = createLifeMemoryStore({
  filePath: LIFE_MEMORY_FILE,
  museFeedPath: MUSE_FEED_FILE
});
const miHealth = createMiHealthStore({
  filePath: MI_HEALTH_FILE
});

async function syncMiHealthWithPc() {
  if (!isExtEnabled('miHealth')) return { ok: false, disabled: true, miHealth: { ...miHealth.getSnapshot(), disabled: true } };
  if (!pcState.online) return { ok: false, offline: true, miHealth: miHealth.getSnapshot() };
  const res = await pcDock.proxyPcJson('/api/mi-health/sync', 'POST', {}, 4500);
  if (res && res.ok) {
    miHealth.applyPcSnapshot(res);
    return { ok: true, miHealth: miHealth.getSnapshot() };
  }
  return { ok: false, msg: (res && res.msg) || '拉取健康数据失败', miHealth: miHealth.getSnapshot() };
}

let syncingLifeMemory = false;
async function syncLifeMemoryWithPc() {
  if (!isExtEnabled('lifeMemory')) return { ok: false, disabled: true, msg: '共享生活记忆拓展已关闭' };
  if (syncingLifeMemory || !pcState.online) return { ok: false, offline: !pcState.online };
  syncingLifeMemory = true;
  try {
    await lifeMemory.flushPendingToPc(async (item) => {
      return await pcDock.proxyPcJson('/api/memory/append', 'POST', { file: item.file, text: item.text }, 3500);
    });
    const snap = await pcDock.proxyPcJson('/api/memory', 'GET', null, 3500);
    if (snap && snap.ok) {
      lifeMemory.applyPcSnapshot(snap);
      return { ok: true, summary: lifeMemory.getSummary() };
    }
    return { ok: false, msg: (snap && snap.msg) || '拉取共享记忆失败' };
  } finally {
    syncingLifeMemory = false;
  }
}

async function appendSharedLifeMemo(rawText, file = 'memo.md') {
  const localRes = lifeMemory.appendMemoLocalAndQueue(rawText, file);
  if (!localRes.ok) return localRes;
  if (pcState.online) {
    const fl = await lifeMemory.flushPendingToPc(async (item) => {
      return await pcDock.proxyPcJson('/api/memory/append', 'POST', { file: item.file, text: item.text }, 3500);
    });
    if (fl.flushed > 0) {
      syncLifeMemoryWithPc().catch(() => {});
      return { ok: true, synced: true, msg: '已写入平板记忆并同步到电脑 DeskMemory', reply: `好的，已记入共享记忆并同步给电脑 Muse：${localRes.entry.text}。` };
    }
  }
  return { ok: true, synced: false, msg: '已写入平板本地记忆（电脑开机后自动同步给 Muse）', reply: `好的，已先记在平板记忆里，等电脑上线会自动同步给 Muse：${localRes.entry.text}。` };
}

const pcDock = createPcDockController({
  getPcNodeConfig: () => appConfig.pcNode,
  getAiRouterConfig: () => appConfig.aiRouter,
  fetchJson: fetchJsonWithTimeout,
  onPcNotifications: (items) => {
    pcNotifications = items;
    if (isExtEnabled('lifeMemory')) lifeMemory.ingestNotifications(items);
  },
  onPcOnline: () => {
    if (isExtEnabled('lifeMemory')) syncLifeMemoryWithPc();
    refreshWidgets(false).catch(() => {});
  },
  onPcMemoryMeta: () => {
    if (isExtEnabled('lifeMemory')) syncLifeMemoryWithPc();
  },
  onPcStatus: (data) => {
    if (isExtEnabled('miHealth') && data && data.miHealth) miHealth.applyPcSnapshot(data.miHealth);
  }
});
const pcState = pcDock.state;

const voiceDuck = createVoiceDuckController({
  isEnabled: () => normalizeVoicePrefs(appConfig.voice).autoDuckPcMedia,
  isPcOnline: () => !!(pcState.online && appConfig.pcNode && appConfig.pcNode.baseUrl),
  getCachedMedia: () => (pcState.status && pcState.status.media) || null,
  getLastSeenAt: () => pcState.lastSeenAt,
  fetchFreshStatus: (ms) => pcDock.fetchFreshStatus(ms),
  sendPlayPause: (ms) => pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' }, ms)
});

// ==================== 持久化审计账本 + 统一语音状态总线 (src/voice-bus.js) ====================
const auditLog = createAuditLogStore({ filePath: AUDIT_LOG_FILE, maxEntries: 200 });
const voiceBus = createVoiceBus({
  maxSseClients: MAX_SSE_CLIENTS,
  maxVoiceSseClients: MAX_VOICE_SSE_CLIENTS,
  maxVoiceAskQueue: MAX_VOICE_ASK_QUEUE,
  getComputeRouteInfo: () => pcDock.getComputeRouteInfo(),
  addLocalNotification: (item) => addLocalNotification(item),
  onVoiceCancelEndDuck: (reason) => voiceDuck.end(reason),
  auditLog
});

const getConnectedVoiceClientCount = () => voiceBus.getConnectedVoiceClientCount();
const getConnectedUiClientCount = () => voiceBus.getConnectedUiClientCount();
const broadcastSseRaw = (eventName, dataObj) => voiceBus.broadcastSseRaw(eventName, dataObj);
const closeAllSseClients = () => voiceBus.closeAllSseClients();
const settlePendingVoiceAsk = (askId, result, opts) => voiceBus.settlePendingVoiceAsk(askId, result, opts);
const dispatchUiCommand = (cmd, arg) => voiceBus.dispatchUiCommand(cmd, arg);
const broadcastVoiceCancel = (reason) => voiceBus.broadcastVoiceCancel(reason);
const broadcastReminderSse = (rem) => voiceBus.broadcastReminderSse(rem);
const updateVoiceState = (patch) => voiceBus.updateVoiceState(patch);

// ==================== 24h 持久化定时提醒 / 闹钟调度器 ====================
const reminders = createReminderStore({
  filePath: REMINDERS_FILE,
  onDue: (rem) => {
    const hm = new Date(rem.triggerAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    addLocalNotification({
      source: 'AI · 定时提醒',
      title: `⏰ 提醒到点 (${hm})`,
      body: rem.text
    });
    if (isExtEnabled('voice')) {
      broadcastReminderSse(rem);
      updateVoiceState({
        state: 'speaking',
        wakeWord: '⏰ 定时提醒',
        transcript: `到点提醒 (${hm})`,
        reply: `主人，提醒时间到啦：${rem.text}。`,
        computeSource: 'reminder'
      });
    }
  }
});

// ==================== 24h 本地天气引擎（抗代理漂移 · 独立于 PC） ====================
let localWeather = null;
try {
  if (fs.existsSync(WEATHER_CACHE_FILE)) {
    const cachedW = JSON.parse(fs.readFileSync(WEATHER_CACHE_FILE, 'utf8'));
    if (cachedW && typeof cachedW.tempC === 'number') localWeather = cachedW;
  }
} catch (_) {}

async function sampleWeather(forceGeo = false) {
  try {
    if (!appConfig.weather) appConfig.weather = { ...DEFAULT_CORE_CONFIG.weather };
    const wCfg = appConfig.weather;
    if (wCfg.auto && (forceGeo || wCfg.lat == null || wCfg.lon == null)) {
      const loc = await resolveAutoLocation(fetchJsonWithTimeout);
      if (loc) {
        wCfg.city = loc.city;
        wCfg.lat = loc.lat;
        wCfg.lon = loc.lon;
        saveConfig(CONFIG_FILE, appConfig);
      }
    }
    if (wCfg.lat == null || wCfg.lon == null) return false;
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${wCfg.lat}&longitude=${wCfg.lon}`
      + `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day`
      + `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max`
      + `&timezone=auto&forecast_days=1`;
    const data = await fetchJsonWithTimeout(u, 10000);
    if (data && data.current) {
      const cur = data.current;
      const daily = data.daily || {};
      const desc = mapWmoWeather(cur.weather_code, cur.is_day);
      localWeather = {
        city: wCfg.city || '本地',
        auto: !!wCfg.auto,
        tempC: Math.round(Number(cur.temperature_2m)),
        feelsC: Math.round(Number(cur.apparent_temperature)),
        humidity: Math.round(Number(cur.relative_humidity_2m)),
        windKmh: Math.round(Number(cur.wind_speed_10m)),
        highC: Array.isArray(daily.temperature_2m_max) ? Math.round(Number(daily.temperature_2m_max[0])) : null,
        lowC: Array.isArray(daily.temperature_2m_min) ? Math.round(Number(daily.temperature_2m_min[0])) : null,
        rainProb: Array.isArray(daily.precipitation_probability_max) ? Math.round(Number(daily.precipitation_probability_max[0])) : null,
        text: desc.text,
        icon: desc.icon,
        isDay: cur.is_day !== 0,
        updatedAt: Date.now()
      };
      writeJsonAtomicSync(WEATHER_CACHE_FILE, localWeather);
      return true;
    }
  } catch (err) {
    console.error('[DeskCore] Weather error:', err && err.message);
  }
  return false;
}

// ==================== 本机边缘壳硬件采样（平板 / Linux 盒自身） ====================
function getCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

let prevEdgeCpu = getCpuTotals();
let edgeTelemetry = {
  hostname: os.hostname(),
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  cpuCores: (os.cpus() || []).length || 1,
  cpuPercent: 0,
  memTotalGB: 0,
  memUsedGB: 0,
  memAvailableGB: 0,
  memFreeGB: 0,
  memCacheGB: 0,
  memPercent: 0,
  swapTotalGB: 0,
  swapUsedGB: 0,
  memSource: 'os-freemem',
  uptimeSec: 0
};

function sampleEdgeTelemetry() {
  const now = getCpuTotals();
  const dTotal = now.total - prevEdgeCpu.total;
  const dIdle = now.idle - prevEdgeCpu.idle;
  prevEdgeCpu = now;
  const pct = dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0;
  const mem = readEdgeMemory();
  edgeTelemetry = {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuCores: (os.cpus() || []).length || 1,
    cpuPercent: pct,
    ...mem,
    uptimeSec: Math.floor(process.uptime())
  };
}

// ==================== 构造统一对外 /api/status ====================
let localClipboardCache = '';

function buildUnifiedStatus({ includeBrowserNonce = false } = {}) {
  const pc = pcState.online && pcState.status ? pcState.status : null;
  const mergedNotifies = getMergedNotifications();
  const sensors = getSensorsSummary();
  const compute = pcDock.getComputeRouteInfo();
  const waking = !pcState.online && pcState.wakingUntil > Date.now();
  const urls = getNetworkUrls();
  const primaryLan = urls.find(u => u.type === 'lan') || urls[0];

  const baseHost = pc && pc.host ? pc.host : {
    hostname: edgeTelemetry.hostname,
    systemDrive: 'EDGE',
    cpuModel: 'Edge Core (' + edgeTelemetry.arch + ')',
    cpuCores: edgeTelemetry.cpuCores,
    cpuPercent: edgeTelemetry.cpuPercent,
    cpuHistory: [],
    memTotalGB: edgeTelemetry.memTotalGB,
    memUsedGB: edgeTelemetry.memUsedGB,
    memFreeGB: edgeTelemetry.memAvailableGB || +(Math.max(0, edgeTelemetry.memTotalGB - edgeTelemetry.memUsedGB)).toFixed(1),
    memPercent: edgeTelemetry.memPercent,
    uptimeSec: edgeTelemetry.uptimeSec,
    gpu: null,
    disks: [],
    net: { rxBps: 0, txBps: 0, history: [] }
  };

  const effWidgets = cachedWidgets.length > 0
    ? cachedWidgets
    : ((pc && Array.isArray(pc.widgets)) ? pc.widgets : []);

  return {
    appVersion: CORE_VERSION,
    authRequired: !!getAuthToken(),
    uiConfig: appConfig.ui,
    detected: pc && pc.detected ? pc.detected : {
      tailscale: false,
      spacedesk: false,
      sunshine: false,
      rdp: false,
      gpuNvidia: false
    },
    host: baseHost,
    services: pc && pc.services ? pc.services : {
      tailscale: false,
      spacedesk: false,
      sunshine: false,
      rdp: false
    },
    tailscale: pc && pc.tailscale ? pc.tailscale : { self: null, peers: [], updatedAt: 0 },
    widgets: effWidgets,
    weather: localWeather || (pc && pc.weather) || null,
    media: pc && pc.media ? pc.media : {
      active: false,
      playing: false,
      title: '',
      artist: '',
      album: '',
      app: '',
      hasCover: false,
      coverVer: 0
    },
    notifyMeta: {
      count: mergedNotifies.length,
      latestId: mergedNotifies[0] ? mergedNotifies[0].id : '',
      latest: mergedNotifies[0] || null
    },
    core: {
      isCore: true,
      version: CORE_VERSION,
      mode: pcState.online ? 'pc-docked' : (waking ? 'waking' : 'autonomous'),
      pcOnline: pcState.online,
      pcName: appConfig.pcNode.name,
      pcBaseUrl: appConfig.pcNode.baseUrl,
      pcMac: appConfig.pcNode.mac,
      pcBroadcast: appConfig.pcNode.broadcast,
      pcComputeUrl: appConfig.pcNode.computeUrl,
      pcLatencyMs: pcState.latencyMs,
      pcLastSeenAt: pcState.lastSeenAt,
      waking,
      edge: {
        ...edgeTelemetry,
        lanIp: primaryLan ? primaryLan.ip : '127.0.0.1',
        port: PORT
      },
      compute,
      sensors,
      sensorAutomation: normalizeSensorAutomation(appConfig.sensorAutomation),
      extensions: normalizeExtensions(appConfig.extensions),
      voice: isExtEnabled('voice') ? voiceBus.getVoiceState() : { ...voiceBus.getVoiceState(), state: 'idle', ask: null, disabled: true },
      voiceClients: getConnectedVoiceClientCount(),
      uiClients: getConnectedUiClientCount(),
      activeAsk: isExtEnabled('voice') ? voiceBus.getActiveAskSnapshot({ includeBrowserNonce }) : null,
      voicePrefs: normalizeVoicePrefs(appConfig.voice),
      memory: assistant.getMemoryStats(),
      lifeMemory: { ...lifeMemory.getSummary(), disabled: !isExtEnabled('lifeMemory') },
      miHealth: { ...miHealth.getSnapshot(), disabled: !isExtEnabled('miHealth') },
      reminders: reminders.getActive().slice(0, 12),
      pcMediaDucked: voiceDuck.isActive(),
      uiCommand: voiceBus.getLatestUiCommand()
    },
    updatedAt: Date.now()
  };
}

// ==================== 局域网地址发现与扫码页 ====================
function escapeHtml(raw) {
  return String(raw == null ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveAdvertisedPublicUrl() {
  const raw = String(process.env.DESK_CORE_PUBLIC_HOST || process.env.DESK_ADVERTISE_HOST || '').trim();
  if (!raw) return null;
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.port) u.port = String(PORT);
    const cleanUrl = `${u.protocol}//${u.host}/`;
    return {
      type: 'lan',
      iface: 'PUBLIC_HOST',
      label: '宿主机 / 外部地址',
      ip: u.hostname,
      url: cleanUrl,
      priority: 0
    };
  } catch (_) {
    return null;
  }
}

function getNetworkUrls({ embedToken = '' } = {}) {
  const ifaces = os.networkInterfaces();
  const lanList = [];
  const tsList = [];
  const seen = new Set();
  const advertised = resolveAdvertisedPublicUrl();
  if (advertised) {
    seen.add(advertised.ip);
    lanList.push(advertised);
  }
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    const isVirtual = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Docker|Bluetooth|dummy|rmnet/i.test(name);
    for (const a of addrs) {
      if (!a || a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address;
      if (seen.has(ip) || ip.startsWith('169.254.')) continue;
      seen.add(ip);
      const parts = ip.split('.').map(Number);
      const isTs = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
      const isLan = ip.startsWith('192.168.') || ip.startsWith('10.') || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
      if (isTs) {
        tsList.push({ type: 'tailscale', iface: name, label: 'Tailscale', ip, url: `http://${ip}:${PORT}/`, priority: 10 });
      } else if (isLan) {
        lanList.push({
          type: 'lan',
          iface: name,
          label: isVirtual ? name : `LAN (${name})`,
          ip,
          url: `http://${ip}:${PORT}/`,
          priority: isVirtual ? 50 : (ip.startsWith('192.168.') ? 1 : 5)
        });
      }
    }
  }
  lanList.sort((a, b) => a.priority - b.priority || a.ip.localeCompare(b.ip));
  const tok = String(embedToken || '').trim();
  return [...lanList, ...tsList].map(item => {
    const qrPayload = tok ? buildPairingUrl(item.url, tok) : item.url;
    let qrSvg = '';
    try { qrSvg = qr.toSvg(qrPayload, { quiet: 3 }); } catch (_) {}
    return { ...item, qrSvg, tokenEmbedded: !!tok };
  });
}

function renderCoreQrConnectPage({ embedToken = '', authRequired = false } = {}) {
  const tok = String(embedToken || '').trim();
  const urls = getNetworkUrls({ embedToken: tok });
  const tokenBanner = tok
    ? `<div class="tip" style="border-color:rgba(52,211,153,.35);color:#a7f3d0">🔐 <b>已自动内嵌访问口令</b>：扫码打开后自动完成配对并清洗地址栏，无需手动输入。</div>`
    : (authRequired
      ? `<div class="tip" style="border-color:rgba(245,158,11,.35);color:#fde68a">🔒 <b>已启用口令保护</b>：请在本机打开 <code>http://127.0.0.1:${PORT}/qr</code> 扫码自动配对，或在设置中手动输入 <code>DESK_CORE_TOKEN</code>。</div>`
      : '');
  const cards = urls.length ? urls.map(u => {
    const safeType = u.type === 'tailscale' ? 'tailscale' : 'lan';
    const safeIface = escapeHtml(u.iface);
    const safeUrl = escapeHtml(u.url);
    return `
    <div class="card">
      <div class="badge ${safeType}">${safeType === 'tailscale' ? 'Tailscale 异地/内网' : '局域网 Wi-Fi / LAN'}</div>
      <div class="qr">${u.qrSvg}</div>
      <div class="iface">${safeIface}</div>
      <a class="url" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeUrl}</a>
    </div>
  `;
  }).join('') : `<div class="empty">未检测到可用局域网 IPv4 地址。<br/>本机访问：<a class="url" href="http://127.0.0.1:${PORT}/">http://127.0.0.1:${PORT}/</a></div>`;
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Desk Core · 扫码连接 / QR Connect</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;background:#070c17;color:#e2edf9;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:28px 18px;gap:20px}
  h1{font-size:22px;font-weight:800}
  .sub{font-size:14px;color:#93a8c3;text-align:center;max-width:620px;line-height:1.6}
  .grid{display:flex;flex-wrap:wrap;justify-content:center;gap:18px;max-width:980px;width:100%}
  .card{background:rgba(15,23,42,.92);border:1px solid rgba(148,163,184,.24);border-radius:18px;padding:18px;width:270px;display:flex;flex-direction:column;align-items:center;gap:10px}
  .badge{font-size:12px;font-weight:700;padding:3px 11px;border-radius:999px;background:rgba(56,189,248,.18);color:#7dd3fc}
  .badge.tailscale{background:rgba(129,140,248,.2);color:#c7d2fe}
  .qr{width:200px;height:200px;border-radius:14px;overflow:hidden;background:#fff;padding:6px}
  .qr svg{width:100%;height:100%;display:block}
  .iface{font-size:12px;color:#94a3b8}
  .url{font-size:14px;font-weight:700;color:#7dd3fc;text-decoration:none;word-break:break-all;text-align:center}
  .tip{font-size:12.5px;color:#8ea3bd;background:rgba(15,23,42,.75);border:1px solid rgba(148,163,184,.18);border-radius:12px;padding:12px 16px;max-width:680px;line-height:1.65}
  .tip code{background:rgba(56,189,248,.14);color:#bae6fd;padding:1px 6px;border-radius:6px}
</style></head><body>
  <h1>📱 Desk Core · 扫码连接 / QR Connect</h1>
  <p class="sub">扫码打开边缘桌面中枢（端口 <b>${PORT}</b>）。</p>
  ${tokenBanner}
  <div class="grid">${cards}</div>
</body></html>`;
}

// ==================== 备忘录与辅助工具 ====================
function readNotes() {
  try {
    if (fs.existsSync(NOTES_FILE)) return JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
  } catch (_) {}
  return { text: '', updatedAt: 0 };
}

function writeNotes(text) {
  const obj = { text: String(text || '').slice(0, 8000), updatedAt: Date.now() };
  writeJsonAtomicSync(NOTES_FILE, obj);
  return obj;
}

function sendJson(res, code, data) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': buf.length
  });
  res.end(buf);
}

async function executeCoreWebhook(urlStr, method = 'POST', rawBody = '') {
  const urlCheck = validateExternalHttpUrl(urlStr, { selfPort: PORT, allowLocalhost: true });
  if (!urlCheck.ok) throw new Error(urlCheck.msg);
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 5000);
  try {
    const effMethod = String(method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
    const headers = { 'User-Agent': 'DeskCore/2.0' };
    const opts = { method: effMethod, signal: c.signal, redirect: 'error', headers };
    if (effMethod === 'POST') {
      if (rawBody) {
        opts.body = rawBody;
        headers['Content-Type'] = rawBody.trim().startsWith('{') ? 'application/json' : 'text/plain; charset=utf-8';
      } else {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify({ source: 'desk-core', ts: Date.now() });
      }
    }
    const r = await fetch(urlCheck.url, opts);
    return { ok: r.ok, msg: r.ok ? `Webhook 触发成功 (HTTP ${r.status})` : `Webhook 返回 HTTP ${r.status}` };
  } finally {
    clearTimeout(t);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function readBody(req, res, opts) {
  return readBodyOrReject(req, res, { sendJson, ...opts });
}

// ==================== HTTP 服务器 ====================
function createDeskCoreServer() {
  return http.createServer(async (req, res) => {
    try {
      const remoteIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
      if (!isAllowedIP(remoteIp)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: Private LAN / Tailscale only');
        return;
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', 'http://localhost');
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      const urlPath = parsedUrl.pathname;
    const authSt = getAuthState();
    const expectedTok = authSt.token;

    if (urlPath === '/api/health' && req.method === 'GET') {
      const now = Date.now();
      return sendJson(res, 200, {
        ok: true,
        isCore: true,
        version: CORE_VERSION,
        mode: pcState.online ? 'pc-docked' : 'autonomous',
        pcOnline: pcState.online,
        authRequired: !!expectedTok || !!authSt.failClosed,
        authStatus: authSt.source,
        authError: !!authSt.failClosed,
        voiceClients: getConnectedVoiceClientCount(),
        uiClients: getConnectedUiClientCount(),
        lastUiSeenAgoSec: voiceBus.getLastUiSeenAt() > 0 ? Math.max(0, Math.floor((now - voiceBus.getLastUiSeenAt()) / 1000)) : -1,
        uptimeSec: Math.floor(process.uptime())
      });
    }

    if (urlPath === '/api/network' && req.method === 'GET') {
      const canEmbedTok = !authSt.failClosed && !!expectedTok && isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
      const urls = getNetworkUrls({ embedToken: canEmbedTok ? expectedTok : '' });
      return sendJson(res, 200, {
        ok: true,
        port: PORT,
        authRequired: !!expectedTok || !!authSt.failClosed,
        tokenEmbedded: canEmbedTok,
        primaryUrl: urls[0] ? urls[0].url : `http://127.0.0.1:${PORT}/`,
        urls
      });
    }

    if (urlPath === '/qr' && req.method === 'GET') {
      const canEmbedTok = !authSt.failClosed && !!expectedTok && isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
      const html = Buffer.from(renderCoreQrConnectPage({ embedToken: canEmbedTok ? expectedTok : '', authRequired: !!expectedTok || !!authSt.failClosed }), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': html.length });
      res.end(html);
      return;
    }

    if (urlPath === '/api/auth/enable' && req.method === 'POST') {
      const safeLocal = isSafeLoopbackBypass(req, remoteIp);
      const hasActiveToken = !!(expectedTok && !authSt.failClosed);
      const authed = hasActiveToken ? isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt) : false;
      // 零字节前置快拒：无论是否带 rotate，未满足最低权限门槛的请求直接 403，绝不先消费请求体
      if (!(hasActiveToken ? authed : safeLocal)) {
        return sendJson(res, 403, {
          ok: false,
          authError: true,
          msg: '仅允许本机安全请求或已认证设备启用访问口令'
        });
      }
      const body = await readBody(req, res, { maxBytes: 4096, timeoutMs: 5000 });
      if (!body) return;
      const wantsRotate = !!(body && body.rotate);
      // 轮换全局口令 (rotate: true) 严格限定仅本机安全回环可操作（已有口令时同时需通过常规认证，防止远程配对设备踢掉全网设备）
      if (wantsRotate && !safeLocal) {
        return sendJson(res, 403, {
          ok: false,
          authError: true,
          msg: '出于安全考虑，仅允许本机安全请求轮换全局访问口令'
        });
      }
      const enabled = authTokenManager.enableGeneratedToken({ rotate: wantsRotate });
      if (!enabled.ok) {
        return sendJson(res, 400, { ok: false, msg: enabled.msg });
      }
      // 轮换口令或首次由无口令切换为有口令保护时，立即断开所有存量 SSE 长连接（合法端自动重连，旧口令端 401 彻底驱逐）
      const kickedSseClients = (wantsRotate || (!hasActiveToken && !enabled.alreadyEnabled))
        ? closeAllSseClients()
        : 0;
      return sendJson(res, 200, {
        ok: true,
        token: enabled.token,
        authRequired: true,
        alreadyEnabled: !!enabled.alreadyEnabled,
        rotated: wantsRotate,
        kickedSseClients,
        msg: wantsRotate
          ? '已轮换全局访问口令（局域网设备需重新扫码配对）'
          : '已生成并启用随机访问口令（本机免填，局域网设备请扫码配对）'
      });
    }

    if (urlPath === '/local-theme.css' && req.method === 'GET') {
      const localCssPath = path.join(PUBLIC_DIR, 'local-theme.css');
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      if (fs.existsSync(localCssPath)) fs.createReadStream(localCssPath).pipe(res);
      else res.end('/* optional local theme override */\n');
      return;
    }

    // 声明式默认拒绝守卫：除显式白名单 CORE_PUBLIC_API_ROUTES 外，全部 /api/*（含所有敏感 GET 读接口）默认校验口令
    // 可选 DESK_SENSOR_TOKEN 仅限低权限外设上报 POST /api/sensor/report，无法读取 /api/status 或审批接口
    const routeKey = `${req.method} ${urlPath}`;
    const sensorTok = getSensorToken();
    const isScopedSensorReq = routeKey === 'POST /api/sensor/report' && !!sensorTok
      && isRequestAuthorized(req, parsedUrl, sensorTok, { remoteIp, allowLoopbackBypass: false, failClosed: false });
    if (urlPath.startsWith('/api/') && !CORE_PUBLIC_API_ROUTES.has(routeKey)) {
      if (authSt.failClosed) {
        return sendJson(res, 503, {
          ok: false,
          authError: true,
          failClosed: true,
          msg: '访问口令文件异常不可读，服务已进入 Fail-Closed 保护模式，请检查 data/auth-token'
        });
      }
      if (!isScopedSensorReq && !isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt)) {
        return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效，请配置 DESK_CORE_TOKEN' });
      }
    }

    if (urlPath === '/api/status' && req.method === 'GET') {
      const ua = String((req.headers && req.headers['user-agent']) || '');
      if (/Mozilla|Chrome|Safari|WebKit/i.test(ua)) voiceBus.markUiSeen();
      const hasForwardHdr = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
      const canGetBrowserNonce = !!expectedTok || (!hasForwardHdr && isSafeLoopbackBypass(req, remoteIp));
      return sendJson(res, 200, buildUnifiedStatus({ includeBrowserNonce: canGetBrowserNonce }));
    }

    if (urlPath === '/api/widgets' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const items = await refreshWidgets(force);
      return sendJson(res, 200, { ok: true, items });
    }

    // 读取/保存 UI 配置
    if (urlPath === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ui: appConfig.ui, authRequired: !!expectedTok });
    }
    if (urlPath === '/api/config' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024, tooLargeMsg: '配置请求体过大' });
      if (!body) return;
      const candidateUi = normalizeUiConfig({ ...appConfig.ui, ...(body.ui || body) });
      const guarded = guardCustomActionsWrite(candidateUi.customActions, appConfig.ui.customActions, {
        isLoopback: isSafeLoopbackBypass(req, remoteIp),
        tokenConfigured: !!expectedTok
      });
      candidateUi.customActions = guarded.actions;
      appConfig.ui = candidateUi;
      saveConfig(CONFIG_FILE, appConfig);
      refreshWidgets(true).catch(() => {});
      return sendJson(res, 200, {
        ok: true,
        msg: guarded.blockedAppWrite ? '配置已保存（未配置口令时仅允许在本机新增应用路径宏）' : '中枢界面配置已保存',
        ui: appConfig.ui,
        blockedAppWrite: guarded.blockedAppWrite
      });
    }

    // 读取/保存中枢核心节点与算力路由配置
    if (urlPath === '/api/core/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        pcNode: {
          ...appConfig.pcNode,
          token: '',
          hasToken: !!appConfig.pcNode.token,
          tokenMask: maskSecret(appConfig.pcNode.token)
        },
        aiRouter: {
          provider: appConfig.aiRouter.provider,
          preferPcCompute: appConfig.aiRouter.preferPcCompute,
          opencodeGoModel: appConfig.aiRouter.opencodeGoModel,
          opencodeGoBaseUrl: appConfig.aiRouter.opencodeGoBaseUrl,
          hasOpencodeGoKey: !!appConfig.aiRouter.opencodeGoApiKey,
          opencodeGoKeyMask: maskSecret(appConfig.aiRouter.opencodeGoApiKey),
          opencodeModel: appConfig.aiRouter.opencodeModel,
          opencodeServerUrl: appConfig.aiRouter.opencodeServerUrl,
          pcAiModel: appConfig.aiRouter.pcAiModel,
          cloudApiBase: appConfig.aiRouter.cloudApiBase,
          cloudModel: appConfig.aiRouter.cloudModel,
          hasCloudKey: !!appConfig.aiRouter.cloudApiKey,
          cloudKeyMask: maskSecret(appConfig.aiRouter.cloudApiKey),
          voiceprintPolicy: appConfig.aiRouter.voiceprintPolicy || 'tiered'
        },
        tts: sanitizeTtsConfigForPublic(appConfig.tts),
        voice: normalizeVoicePrefs(appConfig.voice),
        sensorAutomation: normalizeSensorAutomation(appConfig.sensorAutomation),
        extensions: normalizeExtensions(appConfig.extensions)
      });
    }
    if (urlPath === '/api/core/config' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024 });
      if (!body) return;
      const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
      if (body.pcNode) {
        const mergedPc = { ...appConfig.pcNode, ...body.pcNode };
        const hasExplicitPcTok = !!(body.pcNode.token && body.pcNode.token !== '******');
        const nextBaseNorm = normUrl(mergedPc.baseUrl);
        const prevBaseNorm = normUrl(appConfig.pcNode.baseUrl);
        // 统一不变量：修改 PC 地址且未显式提交/清空口令时禁止把已存 PC 口令带往新地址
        if (nextBaseNorm && prevBaseNorm && nextBaseNorm !== prevBaseNorm && !hasExplicitPcTok && !body.pcNode.clearToken && appConfig.pcNode.token) {
          auditLog.append({ type: 'config_key_exfil_blocked', field: 'pcNode.baseUrl', reason: 'custom_base_requires_explicit_key' });
          return sendJson(res, 400, { ok: false, reason: 'custom_base_requires_explicit_key', msg: '修改主力机地址时，请重新填写或先清除已保存的主力机访问口令' });
        }
        if (nextBaseNorm) {
          const chkPc = isSafeTtsEndpointUrl(nextBaseNorm, { selfPort: PORT });
          if (!chkPc.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: '主力机地址校验失败：' + chkPc.msg });
        }
        if (body.pcNode.clearToken) {
          mergedPc.token = '';
        } else if (!hasExplicitPcTok) {
          mergedPc.token = appConfig.pcNode.token;
        }
        // 新装默认 pcNode.enabled=false，用户通过 Web UI 填好地址后自动激活启用（清空地址则自动关闭）
        if (body.pcNode.baseUrl !== undefined && body.pcNode.enabled === undefined) {
          mergedPc.enabled = !!nextBaseNorm;
        }
        appConfig.pcNode = normalizePcNode(mergedPc);
      }
      if (body.aiRouter) {
        const mergedAi = { ...appConfig.aiRouter, ...body.aiRouter };
        const hasExplicitGoKey = !!(body.aiRouter.opencodeGoApiKey && body.aiRouter.opencodeGoApiKey !== '******');
        const hasExplicitCloudKey = !!(body.aiRouter.cloudApiKey && body.aiRouter.cloudApiKey !== '******');
        const goBaseChanged = body.aiRouter.opencodeGoBaseUrl !== undefined && normUrl(mergedAi.opencodeGoBaseUrl) !== normUrl(appConfig.aiRouter.opencodeGoBaseUrl);
        const cloudBaseChanged = body.aiRouter.cloudApiBase !== undefined && normUrl(mergedAi.cloudApiBase) !== normUrl(appConfig.aiRouter.cloudApiBase);
        if (mergedAi.opencodeGoBaseUrl) {
          const chk = isSafeTtsEndpointUrl(mergedAi.opencodeGoBaseUrl, { selfPort: PORT });
          if (!chk.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Go Base URL 校验失败：' + chk.msg });
        }
        if (mergedAi.cloudApiBase) {
          const chk = isSafeTtsEndpointUrl(mergedAi.cloudApiBase, { selfPort: PORT });
          if (!chk.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'Cloud API Base URL 校验失败：' + chk.msg });
        }
        if (mergedAi.opencodeServerUrl) {
          const chk = isSafeTtsEndpointUrl(mergedAi.opencodeServerUrl, { selfPort: PORT });
          if (!chk.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Server URL 校验失败：' + chk.msg });
        }
        if (goBaseChanged && !hasExplicitGoKey && !body.aiRouter.clearOpencodeGoKey && appConfig.aiRouter.opencodeGoApiKey) {
          auditLog.append({ type: 'config_key_exfil_blocked', field: 'aiRouter.opencodeGoBaseUrl', reason: 'custom_base_requires_explicit_key' });
          return sendJson(res, 400, { ok: false, reason: 'custom_base_requires_explicit_key', msg: '修改 OpenCode Go 地址时，请显式填写新密钥或先清除旧密钥' });
        }
        if (cloudBaseChanged && !hasExplicitCloudKey && !body.aiRouter.clearCloudKey && appConfig.aiRouter.cloudApiKey) {
          auditLog.append({ type: 'config_key_exfil_blocked', field: 'aiRouter.cloudApiBase', reason: 'custom_base_requires_explicit_key' });
          return sendJson(res, 400, { ok: false, reason: 'custom_base_requires_explicit_key', msg: '修改 Cloud API 地址时，请显式填写新密钥或先清除旧密钥' });
        }
        if (body.aiRouter.clearOpencodeGoKey) {
          mergedAi.opencodeGoApiKey = '';
        } else if (!hasExplicitGoKey) {
          mergedAi.opencodeGoApiKey = appConfig.aiRouter.opencodeGoApiKey;
        }
        if (body.aiRouter.clearCloudKey) {
          mergedAi.cloudApiKey = '';
        } else if (!hasExplicitCloudKey) {
          mergedAi.cloudApiKey = appConfig.aiRouter.cloudApiKey;
        }
        appConfig.aiRouter = normalizeAiRouter(mergedAi);
      }
      if (body.tts) {
        const nextTtsBase = body.tts.openaiBaseUrl !== undefined ? normUrl(body.tts.openaiBaseUrl) : normUrl(appConfig.tts.openaiBaseUrl);
        const prevTtsBase = normUrl(appConfig.tts.openaiBaseUrl);
        const hasExplicitTtsKey = !!(body.tts.openaiApiKey && body.tts.openaiApiKey !== '******');
        if (nextTtsBase) {
          const chkTts = isSafeTtsEndpointUrl(nextTtsBase, { selfPort: PORT });
          if (!chkTts.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenAI TTS Base URL 校验失败：' + chkTts.msg });
        }
        if (body.tts.openaiBaseUrl !== undefined && nextTtsBase !== prevTtsBase && !hasExplicitTtsKey && !body.tts.clearOpenaiApiKey && appConfig.tts.openaiApiKey) {
          auditLog.append({ type: 'config_key_exfil_blocked', field: 'tts.openaiBaseUrl', reason: 'custom_base_requires_explicit_key' });
          return sendJson(res, 400, { ok: false, reason: 'custom_base_requires_explicit_key', msg: '修改 OpenAI TTS 地址时，请显式填写新密钥或先清除旧密钥' });
        }
        appConfig.tts = normalizeTtsConfig(body.tts, appConfig.tts);
      }
      if (body.voice) {
        appConfig.voice = normalizeVoicePrefs({
          ...appConfig.voice,
          ...body.voice,
          knownEnrolledCount: appConfig.voice.knownEnrolledCount
        });
      }
      if (body.sensorAutomation) {
        appConfig.sensorAutomation = normalizeSensorAutomation({ ...appConfig.sensorAutomation, ...body.sensorAutomation });
      }
      if (body.extensions) {
        const prevVoice = isExtEnabled('voice');
        appConfig.extensions = normalizeExtensions({ ...appConfig.extensions, ...body.extensions });
        if (prevVoice && !appConfig.extensions.voice) {
          broadcastVoiceCancel('ext-disabled');
        }
        if (!appConfig.extensions.esp32 && leaveStandbyTimer) {
          clearTimeout(leaveStandbyTimer);
          leaveStandbyTimer = null;
        }
      }
      saveConfig(CONFIG_FILE, appConfig);
      pcDock.pollPcNodeOnce();
      return sendJson(res, 200, { ok: true, extensions: appConfig.extensions, msg: '配置已保存并立即生效' });
    }

    // 统一拓展模块开关接口（与 Desk Hub 同源）
    if (urlPath === '/api/extensions' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, extensions: normalizeExtensions(appConfig.extensions) });
    }
    if (urlPath === '/api/extensions' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const patch = body.extensions && typeof body.extensions === 'object' ? body.extensions : body;
      const prevVoice = isExtEnabled('voice');
      appConfig.extensions = normalizeExtensions({ ...appConfig.extensions, ...patch });
      saveConfig(CONFIG_FILE, appConfig);
      if (prevVoice && !appConfig.extensions.voice) {
        broadcastVoiceCancel('ext-disabled');
      }
      if (!appConfig.extensions.esp32 && leaveStandbyTimer) {
        clearTimeout(leaveStandbyTimer);
        leaveStandbyTimer = null;
      }
      if (appConfig.extensions.lifeMemory && pcState.online) syncLifeMemoryWithPc().catch(() => {});
      if (appConfig.extensions.miHealth && pcState.online) syncMiHealthWithPc().catch(() => {});
      return sendJson(res, 200, { ok: true, extensions: appConfig.extensions, msg: '拓展模块状态已更新' });
    }

    // 语音高级交互偏好同步
    if (urlPath === '/api/voice/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, voice: normalizeVoicePrefs(appConfig.voice), memory: assistant.getMemoryStats() });
    }
    if (urlPath === '/api/voice/config' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const incoming = body.voice || body;
      const hasForwardHdr = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
      const canEditEnrolled = !hasForwardHdr && isSafeLoopbackBypass(req, remoteIp);
      appConfig.voice = normalizeVoicePrefs({
        ...appConfig.voice,
        ...incoming,
        knownEnrolledCount: (canEditEnrolled && incoming.knownEnrolledCount !== undefined)
          ? incoming.knownEnrolledCount
          : appConfig.voice.knownEnrolledCount
      });
      saveConfig(CONFIG_FILE, appConfig);
      return sendJson(res, 200, { ok: true, voice: appConfig.voice, msg: '语音交互偏好已保存并同步' });
    }
    if (urlPath === '/api/voice/memory/clear' && req.method === 'POST') {
      assistant.clearConversationMemory();
      return sendJson(res, 200, { ok: true, msg: '短时对话记忆已清空' });
    }

    // PC 媒体自动暂避（串行化防竞态状态机）
    if (urlPath === '/api/voice/duck' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 200, { ok: true, skipped: true, disabled: true });
      }
      const body = await readBody(req, res);
      if (!body) return;
      const act = String((body && body.action) || '').trim().toLowerCase();
      if (act === 'begin' || act === 'pause') {
        return sendJson(res, 200, await voiceDuck.begin());
      }
      return sendJson(res, 200, await voiceDuck.end((body && body.reason) || 'voice-done'));
    }

    // 24h 共享生活记忆库（Muse ⇄ Desk Core）查看、手动同步与写入
    if (urlPath === '/api/life-memory' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...lifeMemory.getFullData() });
    }
    if (urlPath === '/api/life-memory/sync' && req.method === 'POST') {
      const r = await syncLifeMemoryWithPc();
      return sendJson(res, r.ok ? 200 : 503, r.ok ? { ...r, msg: `已同步 ${r.summary.fileCount} 份共享记忆文件` } : { ok: false, msg: r.offline ? '主机当前离线，平板继续使用本地缓存记忆' : (r.msg || '同步失败') });
    }
    if (urlPath === '/api/life-memory/memo' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const r = await appendSharedLifeMemo(body.text || '', body.file || 'memo.md');
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    // 24h 小米手环健康离线缓存（Mi Health Pro 经主力机 Desk Hub 桥接）
    if (urlPath === '/api/mi-health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...miHealth.getSnapshot() });
    }
    if (urlPath === '/api/mi-health/sync' && req.method === 'POST') {
      const r = await syncMiHealthWithPc();
      if (r.ok && r.miHealth && r.miHealth.hasData) {
        return sendJson(res, 200, { ...r, msg: `手环健康已同步（今日 ${r.miHealth.steps || 0} 步）` });
      }
      if (r.ok) {
        return sendJson(res, 200, { ...r, msg: r.miHealth && r.miHealth.available ? 'Mi Health Pro 正在回填历史数据…' : '主机未运行 Mi Health Pro' });
      }
      return sendJson(res, 503, { ...r, msg: r.offline ? '主机当前离线，平板继续使用本地健康缓存' : (r.msg || '同步失败') });
    }

    // 24h 定时提醒 / 闹钟接口
    if (urlPath === '/api/reminders' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, items: reminders.getActive() });
    }
    if (urlPath === '/api/reminders' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      let triggerAt = Number(body.triggerAt);
      if (!Number.isFinite(triggerAt) || triggerAt <= 0) {
        if (body.delaySec != null && Number.isFinite(Number(body.delaySec))) {
          triggerAt = Date.now() + Math.max(3, Number(body.delaySec)) * 1000;
        } else if (body.delayMin != null && Number.isFinite(Number(body.delayMin))) {
          triggerAt = Date.now() + Math.max(1, Number(body.delayMin)) * 60000;
        }
      }
      const r = reminders.add({ text: body.text || '定时提醒', triggerAt, source: body.source || 'web' });
      return sendJson(res, r.ok ? 200 : 400, r.ok ? { ...r, msg: '定时提醒已创建' } : r);
    }
    if (urlPath === '/api/reminders/delete' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const r = reminders.deleteById(body.id);
      return sendJson(res, r.ok ? 200 : 404, r.ok ? { ...r, msg: '提醒已取消' } : r);
    }

    // OpenCode Go 官方实时模型目录
    if (urlPath === '/api/ai/opencode-go/models' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const data = await assistant.fetchOpenCodeGoModels(force, appConfig.aiRouter.opencodeGoApiKey);
      return sendJson(res, 200, data);
    }

    // 双向同步声纹策略
    if (urlPath === '/api/voice/policy' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, policy: appConfig.aiRouter.voiceprintPolicy || 'tiered' });
    }
    if (urlPath === '/api/voice/policy' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const p = String(body.policy || '').trim();
      if (!['tiered', 'strict', 'identify'].includes(p)) {
        return sendJson(res, 400, { ok: false, msg: '无效的声纹策略（支持 tiered / strict / identify）' });
      }
      appConfig.aiRouter.voiceprintPolicy = p;
      saveConfig(CONFIG_FILE, appConfig);
      return sendJson(res, 200, { ok: true, policy: p, msg: '声纹安全策略已同步更新' });
    }

    // 微软 Edge 神经语音音色清单、配置同步与实时 MP3 合成接口
    if (urlPath === '/api/tts/voices' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, voices: edgeTts.EDGE_VOICES, config: sanitizeTtsConfigForPublic(appConfig.tts) });
    }
    if (urlPath === '/api/tts/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, tts: sanitizeTtsConfigForPublic(appConfig.tts) });
    }
    if (urlPath === '/api/tts/config' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const incomingTts = body.tts || body;
      const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
      const nextTtsBase = incomingTts.openaiBaseUrl !== undefined ? normUrl(incomingTts.openaiBaseUrl) : normUrl(appConfig.tts.openaiBaseUrl);
      const prevTtsBase = normUrl(appConfig.tts.openaiBaseUrl);
      const hasExplicitTtsKey = !!(incomingTts.openaiApiKey && incomingTts.openaiApiKey !== '******');
      if (nextTtsBase) {
        const chkTts = isSafeTtsEndpointUrl(nextTtsBase, { selfPort: PORT });
        if (!chkTts.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenAI TTS Base URL 校验失败：' + chkTts.msg });
      }
      if (incomingTts.openaiBaseUrl !== undefined && nextTtsBase !== prevTtsBase && !hasExplicitTtsKey && !incomingTts.clearOpenaiApiKey && appConfig.tts.openaiApiKey) {
        auditLog.append({ type: 'config_key_exfil_blocked', field: 'tts.openaiBaseUrl', reason: 'custom_base_requires_explicit_key' });
        return sendJson(res, 400, { ok: false, reason: 'custom_base_requires_explicit_key', msg: '修改 OpenAI TTS 地址时，请显式填写新密钥或先清除旧密钥' });
      }
      appConfig.tts = normalizeTtsConfig(incomingTts, appConfig.tts);
      saveConfig(CONFIG_FILE, appConfig);
      return sendJson(res, 200, { ok: true, tts: sanitizeTtsConfigForPublic(appConfig.tts), msg: '语音音色配置已保存并同步' });
    }
    if (urlPath === '/api/tts/synthesize' && (req.method === 'POST' || req.method === 'GET')) {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, msg: 'AI 语音助手拓展已关闭' });
      }
      const rateLimit = ttsRateLimiter.check(remoteIp, isLoopbackIP(remoteIp) ? 120 : 45);
      if (!rateLimit.allowed) {
        res.setHeader('Retry-After', String(rateLimit.retryAfterSec));
        return sendJson(res, 429, {
          ok: false,
          rateLimited: true,
          retryAfterSec: rateLimit.retryAfterSec,
          msg: `语音合成请求过于频繁，请 ${rateLimit.retryAfterSec} 秒后再试`
        });
      }
      const body = req.method === 'POST'
        ? await readBody(req, res, { tooLargeMsg: '待合成文本过大' })
        : {};
      if (!body) return;
      const ttsCfg = normalizeTtsConfig(appConfig.tts);
      const text = String((req.method === 'POST' ? body.text : parsedUrl.searchParams.get('text')) || '').trim();
      const voice = String((req.method === 'POST' ? body.voice : parsedUrl.searchParams.get('voice')) || ttsCfg.edgeVoice).trim();
      const rate = String((req.method === 'POST' ? body.rate : parsedUrl.searchParams.get('rate')) || ttsCfg.edgeRate).trim();
      const pitch = String((req.method === 'POST' ? body.pitch : parsedUrl.searchParams.get('pitch')) || ttsCfg.edgePitch).trim();
      if (!text) return sendJson(res, 400, { ok: false, msg: '缺少待合成文本' });
      const releaseSlot = ttsConcurrencyLimiter.acquire();
      if (!releaseSlot) {
        return sendJson(res, 429, { ok: false, busy: true, msg: '语音合成并发已达上限，请稍后重试' });
      }
      try {
        const synth = await synthesizeWithFallback(text, {
          ttsConfig: ttsCfg,
          voiceOverride: voice,
          rateOverride: rate,
          pitchOverride: pitch,
          edgeSynthesizer: edgeTts.synthesizeEdgeTts,
          timeoutMs: 8500,
          selfPort: PORT
        });
        res.writeHead(200, {
          'Content-Type': synth.contentType || 'audio/mpeg',
          'Content-Length': synth.buffer.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': 'inline',
          'X-TTS-Provider': synth.usedProvider || 'edge',
          'X-TTS-Fallback': synth.fallbackUsed ? '1' : '0',
          'X-Voice-Cancel-Seq': String(voiceBus.getVoiceCancelSeq())
        });
        res.end(synth.buffer);
      } catch (err) {
        return sendJson(res, 502, { ok: false, msg: 'TTS 合成失败：' + (err && err.message) });
      } finally {
        releaseSlot();
      }
      return;
    }

    // 智能两阶段唤醒：先尝试唤醒电脑 Desk Hub 服务，确认主机确实离线才发 UDP WOL 魔术包
    if (urlPath === '/api/wol' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      try {
        const r = await smartWakePc({
          pcNode: appConfig.pcNode,
          mac: body.mac,
          broadcast: body.broadcast,
          forceWol: body.forceWol === true,
          getPcHeaders: () => pcDock.getPcHeaders(),
          pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
          markWaking: (ms) => pcDock.markWaking(ms),
          sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
        });
        const status = r.ok ? 200 : (r.stage === 'missing-mac' ? 400 : (r.authError ? 401 : 409));
        return sendJson(res, status, r);
      } catch (err) {
        return sendJson(res, 500, { ok: false, msg: '唤醒失败：' + (err && err.message) });
      }
    }

    // ESP32 / 外部传感器上报接口（含毫米波雷达落座唤醒/离座屏保联动，回传当前待批 ask 供板载灯与 askId 绑定）
    if (urlPath === '/api/sensor/report' && req.method === 'POST') {
      if (!isExtEnabled('esp32')) {
        return sendJson(res, 503, { ok: false, disabled: true, msg: 'ESP32 硬件外设拓展已关闭' });
      }
      const body = await readBody(req, res);
      if (!body) return;
      const { entry, knobAction } = reportSensor(body);
      const activeAsk = isExtEnabled('voice') ? voiceBus.getActiveAskSnapshot() : null;
      return sendJson(res, 200, {
        ok: true,
        sensor: entry,
        knobAction,
        pendingAsk: activeAsk ? { askId: activeAsk.askId, kind: activeAsk.kind, riskLevel: activeAsk.riskLevel } : null
      });
    }
    if (urlPath === '/api/sensors' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...getSensorsSummary() });
    }
    if (urlPath === '/api/audit-log' && req.method === 'GET') {
      const limit = parseInt(parsedUrl.searchParams.get('limit') || '50', 10) || 50;
      return sendJson(res, 200, { ok: true, total: auditLog.getCount(), items: auditLog.list(limit) });
    }

    // AI 语音助手毫秒级 SSE 实时状态流（分角色配额保护、支持 sinceCmd 重放与完整异常清理）
    if (urlPath === '/api/voice/stream' && req.method === 'GET') {
      const roleRaw = String(parsedUrl.searchParams.get('role') || 'other').trim().toLowerCase();
      const hasForwardHdr = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
      const isLocalSse = !hasForwardHdr && isSafeLoopbackBypass(req, remoteIp);
      // 无全局口令模式下，非本机局域网客户端禁止自报 ui/voice 角色窃取一次性能力令牌
      const role = ((roleRaw === 'ui' || roleRaw === 'voice') && (!!expectedTok || isLocalSse)) ? roleRaw : 'other';
      if (!voiceBus.canAcceptSse(role)) {
        res.setHeader('Retry-After', '5');
        return sendJson(res, 503, { ok: false, msg: '实时语音事件流连接数已达上限，请稍后重试' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      let closed = false;
      let keepAlive = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (keepAlive) clearInterval(keepAlive);
        keepAlive = null;
        voiceBus.unregisterSseClient(res);
        try { if (!res.writableEnded) res.end(); } catch (_) {}
      };
      voiceBus.registerSseClient(res, role, cleanup);
      try {
        res.write(`event: voice\ndata: ${JSON.stringify({ voice: voiceBus.getVoiceState(), compute: pcDock.getComputeRouteInfo() })}\n\n`);
        // 若连接时已有活跃审批/提问，立刻同步给刚连上的 UI 端（附带 browserNonce），确保页面刷新零丢失
        const activeAsk = voiceBus.getActiveAskSnapshot({ includeBrowserNonce: role === 'ui' });
        if (activeAsk && role === 'ui') {
          res.write(`event: ask\ndata: ${JSON.stringify(activeAsk)}\n\n`);
        }
        // 支持客户端携带 sinceCmd 重放最近 30s 内错过的 ui-cmd
        const sinceCmd = parseInt(parsedUrl.searchParams.get('sinceCmd') || '0', 10) || 0;
        if (sinceCmd > 0) {
          for (const missed of voiceBus.getUiCommandsSince(sinceCmd)) {
            res.write(`event: ui-cmd\ndata: ${JSON.stringify(missed)}\n\n`);
          }
        }
      } catch (_) {
        cleanup();
        return;
      }
      keepAlive = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': ping\n\n'); } catch (_) { cleanup(); }
      }, 15000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();
      req.on('close', cleanup);
      req.on('aborted', cleanup);
      res.on('error', cleanup);
      res.on('close', cleanup);
      return;
    }

    // 外部 Agent / MCP 主动语音播报接口（优先 Desk Voice，L1 模式下在线浏览器也可接管发声）
    if (urlPath === '/api/voice/speak' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, msg: 'AI 语音助手拓展已关闭' });
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '播报文本过大' });
      if (!body) return;
      const text = String(body.text || '').trim().slice(0, 600);
      if (!text) return sendJson(res, 400, { ok: false, msg: '缺少待播报文本 text' });
      const source = String(body.source || 'MCP').trim().slice(0, 24) || 'MCP';
      const wakeWord = String(body.wakeWord || `🔊 ${source}`).trim().slice(0, 24);
      const chime = body.chime === true;
      const wakeScreen = body.wakeScreen !== false;
      const fallbackNotify = body.fallbackNotify !== false;
      const voiceClients = getConnectedVoiceClientCount();
      const uiClients = getConnectedUiClientCount();
      const hasLiveTarget = voiceClients > 0 || uiClients > 0;
      const id = 'spk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);

      let fallbackItem = null;
      if (hasLiveTarget) {
        broadcastSseRaw('speak', {
          id,
          text,
          source,
          wakeWord,
          chime,
          wakeScreen,
          deliveryTarget: voiceClients > 0 ? 'voice' : 'browser',
          ts: Date.now()
        });
        updateVoiceState({
          state: 'speaking',
          wakeWord,
          transcript: source,
          reply: text,
          computeSource: 'mcp'
        });
      } else if (fallbackNotify) {
        fallbackItem = addLocalNotification({
          source,
          title: `🔊 ${source} 语音消息（终端离线，已转卡片）`,
          body: text
        });
      }
      return sendJson(res, 200, {
        ok: true,
        id,
        text,
        source,
        voiceClients,
        uiClients,
        deliveredToVoice: voiceClients > 0,
        deliveredToBrowser: voiceClients === 0 && uiClients > 0,
        fallbackNotified: !!fallbackItem,
        msg: voiceClients > 0
          ? `已下发至 ${voiceClients} 台 Desk Voice 语音伴侣播报`
          : (uiClients > 0
            ? `已下发至 ${uiClients} 个桌面浏览器终端播报`
            : (fallbackItem ? '当前无在线语音或浏览器终端，已自动降级为桌面通知卡片' : '当前无在线语音或浏览器终端'))
      });
    }

    // 外部 Agent / MCP 主动语音提问与物理/浏览器审批接口
    if (urlPath === '/api/voice/ask' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        voiceClients: getConnectedVoiceClientCount(),
        uiClients: getConnectedUiClientCount(),
        activeAskId: voiceBus.getActiveVoiceAskId(),
        activeAsk: voiceBus.getActiveAskSnapshot(),
        pending: voiceBus.listPendingAsks()
      });
    }
    if (urlPath === '/api/voice/ask' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, answered: false, reason: 'voice_disabled', msg: 'AI 语音助手拓展已关闭' });
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '提问内容过大' });
      if (!body) return;
      const prompt = String(body.prompt || body.question || body.text || '').trim().slice(0, 400);
      if (!prompt) return sendJson(res, 400, { ok: false, msg: '缺少提问内容 prompt' });
      const timeoutSec = Math.max(5, Math.min(60, parseInt(body.timeoutSec, 10) || 20));
      const source = String(body.source || 'MCP').trim().slice(0, 24) || 'MCP';
      const kind = String(body.kind || 'open').trim().toLowerCase() === 'confirm' ? 'confirm' : 'open';
      const riskLevel = String(body.riskLevel || 'low').trim().toLowerCase() === 'high' ? 'high' : 'low';
      const wakeWord = String(body.wakeWord || `🎙️ ${source}`).trim().slice(0, 24);
      const wakeScreen = body.wakeScreen !== false;
      const fallbackNotify = body.fallbackNotify !== false;
      const wait = body.wait !== false;

      const enq = voiceBus.enqueueVoiceAsk({
        prompt,
        kind,
        riskLevel,
        timeoutSec,
        source,
        wakeWord,
        wakeScreen,
        fallbackNotify,
        securitySnapshot: {
          voiceprintPolicy: normalizeAiRouter(appConfig.aiRouter).voiceprintPolicy,
          knownEnrolledCount: normalizeVoicePrefs(appConfig.voice).knownEnrolledCount
        }
      });
      if (enq.immediate) {
        return sendJson(res, 200, enq.immediate);
      }
      if (enq.queueFull) {
        return sendJson(res, 429, {
          ok: false,
          answered: false,
          reason: 'queue_full',
          voiceClients: enq.voiceClients,
          uiClients: enq.uiClients,
          msg: '当前语音提问队列已满，请稍后再试'
        });
      }

      if (!wait) {
        return sendJson(res, 200, {
          ok: true,
          askId: enq.askId,
          dispatched: !enq.queued,
          queued: enq.queued,
          deliveryTarget: enq.deliveryTarget,
          voiceClients: enq.voiceClients,
          uiClients: enq.uiClients,
          timeoutSec: enq.timeoutSec
        });
      }
      // Node >= 15 中 req 在读完 body 后即触发 close，监听 res.once('close') 捕获调用方断连并经单点结算广播 ask-settled
      const onClientClose = () => {
        if (res.writableEnded) return;
        settlePendingVoiceAsk(enq.askId, {
          ok: true,
          askId: enq.askId,
          answered: false,
          text: '',
          reason: 'caller_disconnected',
          speaker: null
        });
      };
      res.once('close', onClientClose);
      const result = await enq.replyPromise;
      res.removeListener('close', onClientClose);
      if (res.writableEnded || res.destroyed) return;
      return sendJson(res, 200, {
        ...result,
        voiceClients: getConnectedVoiceClientCount(),
        uiClients: getConnectedUiClientCount()
      });
    }

    if (urlPath === '/api/voice/ask/reply' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, settled: false, msg: 'AI 语音助手拓展已关闭' });
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '回复内容过大' });
      if (!body) return;
      const askId = String(body.askId || '').trim();
      if (!askId) return sendJson(res, 400, { ok: false, msg: '缺少 askId' });
      const activeAskId = voiceBus.getActiveVoiceAskId();
      if (voiceBus.hasPendingVoiceAsk(askId) && askId !== activeAskId) {
        return sendJson(res, 409, { ok: false, askId, settled: false, queued: true, msg: '该提问仍在排队中，尚未激活播报' });
      }
      const activeEntry = voiceBus.getPendingVoiceAsk(askId);
      const inputMethod = String(body.inputMethod || '').trim().toLowerCase() === 'browser' ? 'browser' : 'voice';
      const text = String(body.text || '').trim().slice(0, 600);
      const hasApprovedFlag = typeof body.approved === 'boolean';
      const answered = body.answered === true && (text.length > 0 || (inputMethod === 'browser' && hasApprovedFlag));
      const reason = String(body.reason || (inputMethod === 'browser' ? (body.approved === false ? 'browser_reject' : 'browser_reply') : (answered ? 'ok' : 'empty'))).trim().slice(0, 32);

      // 浏览器审批通道校验：必须通过绑定当前 askId 的 browserNonce；且无全局口令模式下高风险操作仅限本机回环浏览器
      if (activeEntry && inputMethod === 'browser') {
        const hasForwardHdrB = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
        const isLocalBrowser = !hasForwardHdrB && isSafeLoopbackBypass(req, remoteIp);
        if (!voiceBus.verifyBrowserAskNonce(askId, body.browserNonce) || (!expectedTok && activeEntry.riskLevel === 'high' && !isLocalBrowser)) {
          auditLog.append({
            type: 'voice_ask_nonce_blocked',
            askId,
            kind: activeEntry.kind,
            riskLevel: activeEntry.riskLevel,
            source: activeEntry.source,
            reason: 'invalid_browser_nonce'
          });
          return sendJson(res, 403, {
            ok: false,
            askId,
            settled: false,
            reason: 'invalid_browser_nonce',
            msg: '浏览器审批凭证无效或无口令模式下禁止非本机高风险审批'
          });
        }
      }

      let speaker = null;
      if (inputMethod === 'browser') {
        speaker = { channel: 'browser-hud', verified: true, isOwner: null, score: null };
      } else {
        const hasForwardHdr = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
        const isLocalVoice = !hasForwardHdr && isSafeLoopbackBypass(req, remoteIp);
        const hasValidVoiceNonce = voiceBus.verifyVoiceAskNonce(askId, body.voiceNonce);
        // 无论是否开启全局口令，本机回环的 Desk Voice APK 均可同步真实声纹库容量
        if (isLocalVoice && body.speaker && Number.isInteger(Number(body.speaker.enrolledCount))) {
          const nextCnt = Math.max(0, Math.min(50, parseInt(body.speaker.enrolledCount, 10) || 0));
          if (nextCnt !== appConfig.voice.knownEnrolledCount) {
            appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, knownEnrolledCount: nextCnt });
            saveConfig(CONFIG_FILE, appConfig);
          }
        }
        const snap = (activeEntry && activeEntry.securitySnapshot) || {};
        const vpPolicy = snap.voiceprintPolicy || normalizeAiRouter(appConfig.aiRouter).voiceprintPolicy;
        const snapEnrolled = Math.max(Number(snap.knownEnrolledCount) || 0, normalizeVoicePrefs(appConfig.voice).knownEnrolledCount);
        // 语音通道来源可信校验：本机回环（且若携带 voiceNonce 则须匹配）或「已开启全局口令 + 有效 voiceNonce」
        const voiceNonceMismatch = body.voiceNonce !== undefined && String(body.voiceNonce || '').trim() !== '' && !hasValidVoiceNonce;
        const isTrustedVoiceOrigin = !voiceNonceMismatch && (isLocalVoice || (!!expectedTok && hasValidVoiceNonce));
        speaker = sanitizeSpeakerByOrigin(body.speaker, {
          isTrustedOrigin: isTrustedVoiceOrigin,
          knownEnrolledCount: snapEnrolled
        });
        const effEnrolled = Math.max(snapEnrolled, speaker.enrolledCount || 0);
        const requireOwner = effEnrolled > 0 && vpPolicy !== 'identify' && vpPolicy !== 'off' && (activeEntry && (activeEntry.riskLevel === 'high' || vpPolicy === 'strict'));
        if (activeEntry && answered && requireOwner && !speaker.isOwner) {
          auditLog.append({
            type: 'voice_ask_vp_blocked',
            askId,
            kind: activeEntry.kind,
            riskLevel: activeEntry.riskLevel,
            source: activeEntry.source,
            reason: 'voiceprint_owner_required',
            speaker
          });
          return sendJson(res, 403, {
            ok: false,
            askId,
            settled: false,
            reason: 'voiceprint_owner_required',
            msg: '该提问要求主人声纹验证或已认证屏幕触摸确认'
          });
        }
      }

      const settled = settlePendingVoiceAsk(askId, {
        ok: true,
        askId,
        answered,
        approved: hasApprovedFlag ? body.approved : undefined,
        inputMethod,
        text: text || (inputMethod === 'browser' && body.approved === true ? '已在桌面浏览器确认批准' : ''),
        reason,
        speaker,
        repliedAt: Date.now()
      });
      return sendJson(res, settled ? 200 : 404, settled
        ? { ok: true, askId, settled: true }
        : { ok: false, askId, settled: false, msg: '该提问已超时或不存在' });
    }

    // AI 语音助手状态总线
    if (urlPath === '/api/voice/state' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, voice: voiceBus.getVoiceState(), cancelSeq: voiceBus.getVoiceCancelSeq(), compute: pcDock.getComputeRouteInfo() });
    }
    if (urlPath === '/api/voice/cancel-seq' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, seq: voiceBus.getVoiceCancelSeq() });
    }
    if (urlPath === '/api/voice/state' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, voice: { ...voiceBus.getVoiceState(), state: 'idle' }, cancelSeq: voiceBus.getVoiceCancelSeq() });
      }
      const body = await readBody(req, res);
      if (!body) return;
      const resState = voiceBus.updateVoiceState(body, { fromClient: true });
      if (resState.conflict) {
        return sendJson(res, 409, {
          ok: false,
          conflict: true,
          voice: resState.voice,
          cancelSeq: voiceBus.getVoiceCancelSeq(),
          msg: '当前存在活跃的审批/提问，已保护状态不被外部客户端覆盖'
        });
      }
      return sendJson(res, 200, { ok: true, voice: resState.voice, cancelSeq: voiceBus.getVoiceCancelSeq() });
    }

    // 一键打断 / 退出当前 AI 语音交互
    if (urlPath === '/api/voice/cancel' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const seq = broadcastVoiceCancel((body && body.reason) || 'ui');
      return sendJson(res, 200, { ok: true, seq, msg: '已打断并退出语音助手' });
    }

    // 测试 AI 引擎连通性（防自定义 BaseURL 窃取已存 API Key 与云元数据 SSRF）
    if (urlPath === '/api/ai/test' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const rawIn = (body.aiRouter && typeof body.aiRouter === 'object') ? body.aiRouter : (body || {});
      const hasExplicitGoKey = !!(rawIn.opencodeGoApiKey && rawIn.opencodeGoApiKey !== '******');
      const hasExplicitCloudKey = !!(rawIn.cloudApiKey && rawIn.cloudApiKey !== '******');
      const mergedAi = normalizeAiRouter({
        ...appConfig.aiRouter,
        ...rawIn
      });
      const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
      const goBaseChanged = normUrl(mergedAi.opencodeGoBaseUrl) !== normUrl(appConfig.aiRouter.opencodeGoBaseUrl);
      const cloudBaseChanged = normUrl(mergedAi.cloudApiBase) !== normUrl(appConfig.aiRouter.cloudApiBase);

      // 校验目标 BaseURL 合法性 + DNS 解析目标 IP，防止 SSRF 探测云元数据、nip.io 别名或回环递归
      if (mergedAi.opencodeGoBaseUrl) {
        const chkGo = await verifyResolvedEndpointDns(mergedAi.opencodeGoBaseUrl, { selfPort: PORT });
        if (!chkGo.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'opencode-go', reason: chkGo.msg });
          return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Go Base URL 校验未通过：' + chkGo.msg });
        }
      }
      if (mergedAi.cloudApiBase) {
        const chkCloud = await verifyResolvedEndpointDns(mergedAi.cloudApiBase, { selfPort: PORT });
        if (!chkCloud.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'cloud', reason: chkCloud.msg });
          return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'Cloud API Base URL 校验未通过：' + chkCloud.msg });
        }
      }
      if (mergedAi.opencodeServerUrl) {
        const chkOcSrv = await verifyResolvedEndpointDns(mergedAi.opencodeServerUrl, { selfPort: PORT });
        if (!chkOcSrv.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'opencode', reason: chkOcSrv.msg });
          return sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Server URL 校验未通过：' + chkOcSrv.msg });
        }
      }
      // 严禁在更换自定义 BaseURL 时自动回填已存储的明文 API Key（防凭证外泄）
      if (goBaseChanged && !hasExplicitGoKey && appConfig.aiRouter.opencodeGoApiKey) {
        auditLog.append({ type: 'ai_test_key_exfil_blocked', provider: 'opencode-go', reason: 'custom_base_requires_explicit_key' });
        return sendJson(res, 400, {
          ok: false,
          reason: 'custom_base_requires_explicit_key',
          msg: '安全策略：修改自定义 OpenCode Go 地址测试时，请显式填写该地址对应的 API Key（禁止向新地址回填旧密钥）'
        });
      }
      if (cloudBaseChanged && !hasExplicitCloudKey && appConfig.aiRouter.cloudApiKey) {
        auditLog.append({ type: 'ai_test_key_exfil_blocked', provider: 'cloud', reason: 'custom_base_requires_explicit_key' });
        return sendJson(res, 400, {
          ok: false,
          reason: 'custom_base_requires_explicit_key',
          msg: '安全策略：修改自定义 Cloud API 地址测试时，请显式填写该地址对应的 API Key（禁止向新地址回填旧密钥）'
        });
      }
      if (!hasExplicitGoKey) {
        mergedAi.opencodeGoApiKey = goBaseChanged ? '' : appConfig.aiRouter.opencodeGoApiKey;
      }
      if (!hasExplicitCloudKey) {
        mergedAi.cloudApiKey = cloudBaseChanged ? '' : appConfig.aiRouter.cloudApiKey;
      }
      const r = await assistant.testAiConnection(mergedAi);
      return sendJson(res, r.ok ? 200 : 502, r);
    }

    // 双轨 AI 语音指令处理入口（流式首句 TTS 预热 + 声纹来源可信保护 + 间接注入拦截）
    if (urlPath === '/api/assistant/command' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        return sendJson(res, 503, { ok: false, disabled: true, reply: '', msg: 'AI 语音助手拓展已关闭' });
      }
      const body = await readBody(req, res, { tooLargeMsg: '指令文本过大' });
      if (!body) return;
      const cmdText = String(body.text || body.transcript || '').trim();
      const wakeWord = String(body.wakeWord || '小七小七').trim().slice(0, 20);
      const speaker = body.speaker && typeof body.speaker === 'object' ? body.speaker : null;
      const loopbackTokRequired = isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN']);
      const hasForwardHdr = !!(req.headers && (req.headers['x-forwarded-for'] || req.headers.forwarded));
      const isLocalLoopback = !hasForwardHdr && isSafeLoopbackBypass(req, remoteIp);
      const fromLoopback = !loopbackTokRequired && isLocalLoopback;
      const isTrustedOrigin = fromLoopback || (!!expectedTok && isRequestAuthorized(req, parsedUrl, expectedTok));

      // P0-1c 根治：只要是已通过鉴权的本机回环 Desk Voice 请求（无论是否启用全局口令），均同步真实声纹库容量
      if (isLocalLoopback && speaker && Number.isInteger(Number(speaker.enrolledCount))) {
        const nextCnt = Math.max(0, Math.min(50, parseInt(speaker.enrolledCount, 10) || 0));
        if (nextCnt !== appConfig.voice.knownEnrolledCount) {
          appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, knownEnrolledCount: nextCnt });
          saveConfig(CONFIG_FILE, appConfig);
        }
      }

      const ttsCfg = normalizeTtsConfig(appConfig.tts);
      const prewarmTts = ttsCfg.provider === 'edge'
        ? (sentence) => {
            edgeTts.synthesizeEdgeTts(sentence, {
              voice: ttsCfg.edgeVoice,
              rate: ttsCfg.edgeRate,
              pitch: ttsCfg.edgePitch,
              timeoutMs: 7500
            }).catch(() => {});
          }
        : null;

      const result = await assistant.handleVoiceCommand(cmdText, {
        wakeWord,
        speaker,
        isTrustedOrigin,
        knownEnrolledCount: appConfig.voice.knownEnrolledCount || 0,
        memoryEnabled: normalizeVoicePrefs(appConfig.voice).memoryEnabled,
        prewarmTts,
        getStatus: () => buildUnifiedStatus(),
        getNotifications: () => getMergedNotifications(),
        getReminders: () => reminders.getActive(),
        getLifeMemoryPrompt: () => isExtEnabled('lifeMemory') ? lifeMemory.buildPromptContext() : '',
        getHealthPrompt: () => isExtEnabled('miHealth') ? miHealth.buildPromptContext() : '',
        getAiConfig: () => appConfig.aiRouter,
        getPcComputeInfo: () => ({
          pcOnline: pcState.online,
          pcAiServiceOnline: pcState.aiServiceOnline,
          computeUrl: appConfig.pcNode.computeUrl
        }),
        setVoiceState: (patch) => updateVoiceState(patch),
        executeAction: async (act) => {
          const a = String(act || '').trim();
          if (a === 'wol' || a === 'wol-pc') {
            try {
              const r = await smartWakePc({
                pcNode: appConfig.pcNode,
                getPcHeaders: () => pcDock.getPcHeaders(),
                pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
                markWaking: (ms) => pcDock.markWaking(ms),
                sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
              });
              return r;
            } catch (e) {
              return { ok: false, msg: e.message };
            }
          }
          if (a === 'media-pause') {
            if (voiceDuck.isActive()) {
              voiceDuck.disarm();
              return { ok: true, msg: '媒体已保持暂停' };
            }
            if (pcState.online && pcState.status && pcState.status.media && !pcState.status.media.playing) {
              return { ok: true, msg: '当前媒体已经是暂停状态' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
          }
          if (a === 'media-resume') {
            if (voiceDuck.isActive()) {
              voiceDuck.disarm();
            }
            if (pcState.online && pcState.status && pcState.status.media && pcState.status.media.playing) {
              return { ok: true, msg: '媒体正在播放中' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
          }
          if (a.startsWith('pomo:')) {
            const mins = Math.max(1, Math.min(180, parseInt(a.slice(5), 10) || 25));
            dispatchUiCommand('start-pomo', mins);
            return { ok: true, msg: `已启动 ${mins} 分钟番茄钟` };
          }
          if (a.startsWith('remind-ts:')) {
            const raw = a.slice(10).trim();
            const sep = raw.indexOf('|');
            const ts = Number(sep >= 0 ? raw.slice(0, sep) : raw);
            const text = (sep >= 0 ? raw.slice(sep + 1) : '定时提醒').trim();
            return reminders.add({ text, triggerAt: ts, source: 'voice' });
          }
          if (a.startsWith('remind:')) {
            const parsed = parseReminderActionSpec(a.slice(7));
            if (!parsed) return { ok: false, msg: '未能解析提醒时间格式' };
            return reminders.add({ text: parsed.text, triggerAt: parsed.triggerAt, source: 'ai' });
          }
          if (a.startsWith('remind-cancel:')) {
            return reminders.cancelByKeyword(a.slice(14));
          }
          if (a === 'test-notify') {
            const item = addLocalNotification({
              source: 'AI · 小七',
              title: '✨ 语音推送测试成功',
              body: `这是由小七实时触发的桌面通知卡片（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`
            });
            return { ok: true, msg: '已发送测试通知', item };
          }
          if (a.startsWith('notify:')) {
            const raw = a.slice(7).trim();
            const sepIdx = raw.indexOf('|');
            const title = (sepIdx >= 0 ? raw.slice(0, sepIdx) : '小七提醒').trim() || '小七提醒';
            const bodyTxt = (sepIdx >= 0 ? raw.slice(sepIdx + 1) : raw).trim();
            const item = addLocalNotification({
              source: 'AI · 小七',
              title,
              body: bodyTxt
            });
            return { ok: true, msg: '已发送自定义通知', item };
          }
          if (a.startsWith('memory:')) {
            const memoLine = a.slice(7).trim();
            if (!memoLine) return { ok: false, msg: '备忘内容为空' };
            const prev = readNotes();
            const tsStr = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
            writeNotes(prev.text ? `${prev.text.trimEnd()}\n[${tsStr}] ${memoLine}` : `[${tsStr}] ${memoLine}`);
            return await appendSharedLifeMemo(memoLine, 'memo.md');
          }
          if (a.startsWith('note:')) {
            const noteLine = a.slice(5).trim();
            if (noteLine) {
              const prev = readNotes();
              const tsStr = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
              const nextText = prev.text ? `${prev.text.trimEnd()}\n[${tsStr}] ${noteLine}` : `[${tsStr}] ${noteLine}`;
              writeNotes(nextText);
              await appendSharedLifeMemo(noteLine, 'memo.md');
              return { ok: true, msg: '已追加到本地便签并同步共享记忆' };
            }
            return { ok: false, msg: '便签内容为空' };
          }
          if (a.startsWith('open-url:')) {
            const rawUrl = a.slice(9).trim();
            let parsed;
            try { parsed = new URL(rawUrl); } catch (_) { return { ok: false, msg: '网址格式无效' }; }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              return { ok: false, msg: '安全限制：仅允许打开 http/https 网址' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + parsed.toString() });
          }
          if (a.startsWith('launch-app:')) {
            const alias = a.slice(11).trim();
            const localList = (appConfig.ui && appConfig.ui.customActions) || [];
            const localHit = localList.find(x => x && x.type === 'webhook' && String(x.label || '').trim().toLowerCase() === alias.toLowerCase());
            if (localHit) {
              try { return await executeCoreWebhook(localHit.target, localHit.method, localHit.body); } catch (e) { return { ok: false, msg: e.message }; }
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'launch-app:' + alias });
          }
          if (a.startsWith('custom-action:')) {
            const cid = a.slice(14).trim();
            const localList = (appConfig.ui && appConfig.ui.customActions) || [];
            const item = localList.find(x => x && x.id === cid);
            if (item && item.type === 'webhook') {
              try { return await executeCoreWebhook(item.target, item.method, item.body); } catch (e) { return { ok: false, msg: e.message }; }
            }
            if (item && item.type === 'pc-url') {
              return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + item.target });
            }
            return await pcDock.proxyPcJson('/api/custom-action', 'POST', { id: cid });
          }
          if (a === 'clear-notify') {
            notifyStore.clearedBefore = Date.now();
            notifyStore.custom = [];
            pcNotifications = [];
            saveNotifyStore();
            if (pcState.online) pcDock.proxyPcJson('/api/notifications/clear', 'POST', {}).catch(() => {});
            return { ok: true, msg: '通知已清空' };
          }
          return await pcDock.proxyPcJson('/api/action', 'POST', { action: a });
        }
      });
      return sendJson(res, 200, { ...result, cancelSeq: voiceBus.getVoiceCancelSeq() });
    }

    // 独立天气城市切换
    if (urlPath === '/api/weather/city' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      if (body.auto) {
        appConfig.weather = { auto: true, city: '', lat: null, lon: null };
        saveConfig(CONFIG_FILE, appConfig);
        await sampleWeather(true);
        return sendJson(res, 200, { ok: true, msg: '已切换为自动定位：' + (localWeather ? localWeather.city : '本地'), weather: localWeather });
      }
      const cityName = String(body.city || '').trim();
      if (!cityName) return sendJson(res, 400, { ok: false, msg: '请输入城市名称' });
      try {
        const loc = await geocodeCity(cityName, fetchJsonWithTimeout);
        if (!loc) return sendJson(res, 404, { ok: false, msg: '未找到城市：' + cityName });
        appConfig.weather = { auto: false, city: loc.city, lat: loc.lat, lon: loc.lon };
        saveConfig(CONFIG_FILE, appConfig);
        await sampleWeather(false);
        return sendJson(res, 200, { ok: true, msg: '天气城市已切换为 ' + loc.city, weather: localWeather });
      } catch (_) {
        return sendJson(res, 500, { ok: false, msg: '天气服务暂时不可用' });
      }
    }

    // 媒体封面透明代理
    if (urlPath === '/api/media/cover' && req.method === 'GET') {
      if (!pcState.online || !appConfig.pcNode.baseUrl) {
        res.writeHead(404);
        res.end();
        return;
      }
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 3000);
      try {
        const r = await fetch(appConfig.pcNode.baseUrl + '/api/media/cover' + (parsedUrl.search || ''), {
          signal: c.signal,
          headers: pcDock.getPcHeaders()
        });
        if (!r.ok) { res.writeHead(404); res.end(); return; }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': r.headers.get('content-type') || 'image/png',
          'Cache-Control': 'public, max-age=3600',
          'Content-Length': buf.length
        });
        res.end(buf);
      } catch (_) {
        res.writeHead(404);
        res.end();
      } finally {
        clearTimeout(t);
      }
      return;
    }

    // 24h 统一通知中心
    if (urlPath === '/api/notifications' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, items: getMergedNotifications(), clearedBefore: notifyStore.clearedBefore });
    }
    if (urlPath === '/api/notifications/clear' && req.method === 'POST') {
      notifyStore.clearedBefore = Date.now();
      notifyStore.custom = [];
      pcNotifications = [];
      saveNotifyStore();
      if (pcState.online) pcDock.proxyPcJson('/api/notifications/clear', 'POST', {}).catch(() => {});
      return sendJson(res, 200, { ok: true, msg: '通知列表已清空' });
    }
    if (urlPath === '/api/notify' && (req.method === 'POST' || req.method === 'GET')) {
      let payload = {};
      if (req.method === 'POST') {
        payload = await readBody(req, res, { tooLargeMsg: '通知内容超出上限' });
        if (!payload) return;
      } else {
        for (const [k, v] of parsedUrl.searchParams.entries()) payload[k] = v;
      }
      const item = addLocalNotification(payload);
      return sendJson(res, 200, { ok: true, item });
    }

    // 剪贴板
    if (urlPath === '/api/clipboard' && req.method === 'GET') {
      if (pcState.online) {
        const r = await pcDock.proxyPcJson('/api/clipboard', 'GET');
        if (r.ok) {
          localClipboardCache = r.text || '';
          return sendJson(res, 200, { ok: true, text: localClipboardCache, source: 'pc' });
        }
      }
      return sendJson(res, 200, { ok: true, text: localClipboardCache, source: 'core' });
    }
    if (urlPath === '/api/clipboard' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 256 * 1024, tooLargeMsg: '剪贴板文本超出 256KB 上限' });
      if (!body) return;
      localClipboardCache = String(body.text || '');
      if (pcState.online) {
        const r = await pcDock.proxyPcJson('/api/clipboard', 'POST', { text: localClipboardCache });
        return sendJson(res, 200, { ok: !!r.ok, msg: r.ok ? '已同步写入主机与中枢剪贴板' : '已存入中枢缓存（主机写入失败）' });
      }
      return sendJson(res, 200, { ok: true, msg: '主机离线，已暂存至中枢本地剪贴板' });
    }

    // 24h 本地便签
    if (urlPath === '/api/notes' && req.method === 'GET') return sendJson(res, 200, readNotes());
    if (urlPath === '/api/notes' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024, tooLargeMsg: '便签内容超出上限' });
      if (!body) return;
      return sendJson(res, 200, writeNotes(body.text || ''));
    }

    // 快捷操作
    if (urlPath === '/api/action' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const act = String(body.action || '');
      if (act === 'refresh-all') {
        sampleEdgeTelemetry();
        await Promise.all([pcDock.pollPcNodeOnce(), sampleWeather(false), refreshWidgets(true)]);
        return sendJson(res, 200, { ok: true, msg: pcState.online ? '已刷新中枢与主机状态' : '已刷新中枢独立状态' });
      }
      if (act === 'wol-pc') {
        try {
          const r = await smartWakePc({
            pcNode: appConfig.pcNode,
            forceWol: body.forceWol === true,
            getPcHeaders: () => pcDock.getPcHeaders(),
            pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
            markWaking: (ms) => pcDock.markWaking(ms),
            sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
          });
          const status = r.ok ? 200 : (r.stage === 'missing-mac' ? 400 : (r.authError ? 401 : 409));
          return sendJson(res, status, r);
        } catch (e) {
          return sendJson(res, 500, { ok: false, msg: '唤醒失败：' + e.message });
        }
      }
      if (act === 'demo-voice') {
        if (voiceBus.getActiveVoiceAskId()) {
          return sendJson(res, 409, { ok: false, conflict: true, msg: '当前存在活跃的审批/提问，请先处理或取消后再演示语音' });
        }
        const route = pcDock.getComputeRouteInfo();
        updateVoiceState({
          state: 'listening',
          wakeWord: '小七小七',
          transcript: '正在聆听指令…',
          reply: '',
          computeSource: route.activeRoute,
          speaker: null
        });
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({
            state: 'thinking',
            wakeWord: '小七小七',
            transcript: '帮我看一下今天天气和主机算力状态',
            reply: '',
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 2000);
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          const wTxt = localWeather ? `${localWeather.city} ${localWeather.tempC}°C ${localWeather.text}` : '天气就绪';
          const pcTxt = pcState.online ? `主力主机算力坞已挂载（${route.labelZh}）` : '主机当前休眠，需要时一句话即可 WOL 唤醒';
          updateVoiceState({
            state: 'speaking',
            wakeWord: '小七小七',
            transcript: '帮我看一下今天天气和主机算力状态',
            reply: `${wTxt}；${pcTxt}。`,
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 3800);
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({
            state: 'listening',
            wakeWord: '💬 继续追问',
            transcript: '可直接继续说话（5秒无声自动退回）…',
            reply: '',
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 6600);
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null });
        }, 11600);
        return sendJson(res, 200, { ok: true, msg: '已触发 AI 语音四边流光与免唤醒追问演示' });
      }
      const pr = await pcDock.proxyPcJson('/api/action', 'POST', { action: act });
      return sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
    }

    // 自定义快捷宏
    if (urlPath === '/api/custom-action' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return;
      const id = String(body.id || '');
      const list = (appConfig.ui && appConfig.ui.customActions) || [];
      const item = list.find(x => x.id === id);
      if (!item) return sendJson(res, 404, { ok: false, msg: '未找到该快捷宏' });
      if (item.type === 'webhook') {
        try {
          const r = await executeCoreWebhook(item.target, item.method, item.body);
          return sendJson(res, r.ok ? 200 : 502, r);
        } catch (err) {
          return sendJson(res, 500, { ok: false, msg: 'Webhook 执行失败：' + err.message });
        }
      }
      if (item.type === 'pc-url') {
        const pr = await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + item.target });
        return sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
      }
      const pr = await pcDock.proxyPcJson('/api/custom-action', 'POST', { id });
      return sendJson(res, pr.ok ? 200 : 400, pr);
    }

    // 静态文件服务（防畸形编码崩溃与同前缀兄弟目录穿越）
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(urlPath);
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (decodedPath.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const full = path.resolve(PUBLIC_DIR, rel);
    if (!full.startsWith(PUBLIC_PREFIX) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(full).pipe(res);
    } catch (err) {
      console.error('[DeskCore] Unhandled request error:', err && err.message);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, msg: '中枢内部请求处理错误' });
      } else {
        try { res.end(); } catch (_) {}
      }
    }
  });
}

const server = createDeskCoreServer();

const backgroundTimers = [];

function startBackgroundLoops() {
  sampleEdgeTelemetry();
  backgroundTimers.push(setInterval(sampleEdgeTelemetry, 5000));
  backgroundTimers.push(setInterval(() => reminders.checkDue(), 1000));
  refreshWidgets(false).catch(() => {});
  backgroundTimers.push(setInterval(() => { refreshWidgets(false).catch(() => {}); }, 30000));
  sampleWeather(false).then(ok => {
    if (!ok) {
      const t = setTimeout(() => sampleWeather(false), 15000);
      if (typeof t.unref === 'function') t.unref();
    }
  });
  backgroundTimers.push(setInterval(() => sampleWeather(false), 15 * 60 * 1000));
  for (const t of backgroundTimers) {
    if (typeof t.unref === 'function') t.unref();
  }
  pcDock.pollPcNodeOnce().then(() => pcDock.schedulePcPoll());
}

function gracefulShutdown(sig) {
  console.log(`[DeskCore] Received ${sig}, shutting down gracefully...`);
  for (const t of backgroundTimers) clearInterval(t);
  backgroundTimers.length = 0;
  closeAllSseClients();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

if (require.main === module) {
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  startBackgroundLoops();
  server.listen(PORT, '0.0.0.0', () => {
    const authSt = authTokenManager.resolveState();
    const tok = authSt.token;
    const urls = getNetworkUrls({ embedToken: tok });
    const primary = urls[0] ? urls[0].url : `http://127.0.0.1:${PORT}/`;
    const qrTarget = tok ? buildPairingUrl(primary, tok) : primary;
    console.log('');
    console.log(`  ╔══════════════════════════════════════════════════════════╗`);
    console.log(`  ║  Desk Core v${CORE_VERSION} · Standalone Edge Hub + PC Compute Dock  ║`);
    console.log(`  ╚══════════════════════════════════════════════════════════╝`);
    console.log(`  Local Edge : http://127.0.0.1:${PORT}/`);
    console.log(`  QR Connect : http://127.0.0.1:${PORT}/qr`);
    for (const u of urls) {
      console.log(`  ${(u.type === 'tailscale' ? 'Tailscale' : 'LAN').padEnd(10, ' ')} : ${u.url} (${u.iface})`);
    }
    if (tok) {
      const srcNote = authSt.source === 'env' ? 'env' : (initialAuthState.generated ? 'auto-generated -> data/auth-token' : 'data/auth-token');
      console.log(`  Auth Token : Enabled (${srcNote}; localhost exempt, LAN QR auto-pairs)`);
      if (fs.existsSync('/.dockerenv') && authSt.source !== 'env') {
        console.log(`  Docker Tip : Bridge mode NATs host requests; pass -e DESK_CORE_TOKEN=<secret> or run "docker exec desk-core cat /app/data/auth-token"`);
      }
    }
    if (getSensorToken()) {
      console.log(`  Sensor Tok : Enabled (scoped strictly to POST /api/sensor/report)`);
    }
    if (appConfig.pcNode.enabled && appConfig.pcNode.baseUrl) {
      console.log(`  PC Node    : ${appConfig.pcNode.baseUrl} (WOL MAC: ${appConfig.pcNode.mac || '--'})`);
    } else {
      console.log(`  PC Node    : Disabled (L1 autonomous; configure in Web UI if needed)`);
    }
    if (urls.length) {
      try {
        console.log(`  Scan QR (${primary}):\n`);
        console.log(qr.toTerminalString(qrTarget, 1));
      } catch (_) {}
    }
    console.log('');
  });
}

module.exports = {
  CORE_VERSION,
  createDeskCoreServer,
  authTokenManager,
  pcDock
};
