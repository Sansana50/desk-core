// =========================================================================
// Desk Core v2.1.1 — 24 小时独立边缘中枢壳 + PC 无线算力坞 + MCP 物理/浏览器审批总线
// 轻量纯 Node.js 后端内核（零 npm 第三方依赖，支持 Docker / Termux / Linux / Windows / macOS）
//
// 模块分层：
//   - src/security.js       : 私网/Tailscale 白名单、常量时间鉴权、SSRF 归一化、原子 JSON I/O
//   - src/outbound-fetch.js : 连接级 DNS IP Pinning（Fail-Closed）、零 3xx 跳转与流式上限出站引擎
//   - src/routes/*.js       : 按业务域拆分的 HTTP 路由（config / voice / data / action）
//   - src/voice-bus.js      : 单点 MCP 提问状态机、分角色能力令牌与 16 槽 ui-cmd 环形队列
//   - src/tts-router.js     : Edge + OpenAI 兼容多源容灾 TTS 路由
//   - src/audit-log.js      : 200 条环形 JSONL 审批与安全拦截审计账本
//   - src/config.js         : 中枢节点、AI 路由、TTS、声纹偏好、损坏备份保护与传感器联动配置
//   - src/pc-dock.js        : PC 无线算力坞心跳探测、代理与算力路由计算
//   - src/ai/actions.js     : 声纹防伪造/防注入网关、TTS 分句对齐、快车道与动作执行器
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
  isTokenExplicitlyDisabled,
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
  getLastConfigLoadStatus,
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
const { pinnedFetch } = require('./src/outbound-fetch');
const { sanitizeSpeakerByOrigin } = require('./src/ai/actions');
const { createConfigRoutes } = require('./src/routes/config-routes');
const { createVoiceRoutes } = require('./src/routes/voice-routes');
const { createDataRoutes } = require('./src/routes/data-routes');
const { createActionRoutes } = require('./src/routes/action-routes');

const CORE_VERSION = '2.1.1';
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
  if (fromEnv) return isTokenExplicitlyDisabled(fromEnv) ? '' : fromEnv;
  const now = Date.now();
  if (now - cachedSensorTokenAt < 3000) return cachedSensorToken;
  cachedSensorTokenAt = now;
  try {
    if (fs.existsSync(SENSOR_TOKEN_FILE)) {
      const raw = String(fs.readFileSync(SENSOR_TOKEN_FILE, 'utf8') || '').trim();
      cachedSensorToken = isTokenExplicitlyDisabled(raw) ? '' : raw;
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
const MAX_VOICE_SSE_CLIENTS = 6; // 同时限制 voice 角色上限，防止已配对设备误带 role=voice 占满全池
const MAX_VOICE_ASK_QUEUE = 5;
const ttsRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45 });
const ttsConcurrencyLimiter = createConcurrencyLimiter(2);

let appConfig = loadConfig(CONFIG_FILE);
const initialConfigLoadStatus = getLastConfigLoadStatus();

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
      redirect: 'error',
      headers: { 'User-Agent': 'DeskCore/2.1', ...extraHeaders }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// ==================== 24h 自定义 JSON 数据小组件引擎（注入连接级 DNS IP Pinning） ====================
const widgetFetcher = createWidgetFetcher({
  selfPort: PORT,
  fetchFn: (u, opts) => pinnedFetch(u, { ...(opts || {}), selfPort: PORT, maxBytes: 256 * 1024, timeoutMs: 5000 })
});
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

function clearAllNotifications() {
  notifyStore.clearedBefore = Date.now();
  notifyStore.custom = [];
  pcNotifications = [];
  saveNotifyStore();
  if (pcState.online) pcDock.proxyPcJson('/api/notifications/clear', 'POST', {}).catch(() => {});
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
  selfPort: PORT,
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

function readBody(req, res, opts) {
  return readBodyOrReject(req, res, { sendJson, ...opts });
}

// ==================== 分域路由模块装配 (src/routes/*) ====================
const { executeCoreWebhook, handleActionRoutes } = createActionRoutes({
  PORT,
  getAppConfig: () => appConfig,
  validateExternalHttpUrl,
  smartWakePc,
  wol,
  pcDock,
  pcState,
  voiceBus,
  updateVoiceState,
  sampleEdgeTelemetry,
  sampleWeather,
  getLocalWeather: () => localWeather,
  refreshWidgets,
  readBody,
  sendJson
});

const handleConfigRoutes = createConfigRoutes({
  PORT,
  CONFIG_FILE,
  getAppConfig: () => appConfig,
  saveConfig,
  isExtEnabled,
  isSafeLoopbackBypass,
  guardCustomActionsWrite,
  normalizeUiConfig,
  normalizeExtensions,
  normalizePcNode,
  normalizeAiRouter,
  normalizeTtsConfig,
  sanitizeTtsConfigForPublic,
  normalizeVoicePrefs,
  normalizeSensorAutomation,
  maskSecret,
  isSafeTtsEndpointUrl,
  verifyResolvedEndpointDns,
  auditLog,
  assistant,
  edgeTts,
  pcDock,
  pcState,
  refreshWidgets,
  broadcastVoiceCancel,
  clearLeaveStandbyTimer: () => {
    if (leaveStandbyTimer) {
      clearTimeout(leaveStandbyTimer);
      leaveStandbyTimer = null;
    }
  },
  syncLifeMemoryWithPc,
  syncMiHealthWithPc,
  readBody,
  sendJson
});

const handleVoiceRoutes = createVoiceRoutes({
  PORT,
  CONFIG_FILE,
  getAppConfig: () => appConfig,
  saveConfig,
  isExtEnabled,
  isLoopbackIP,
  isSafeLoopbackBypass,
  isLoopbackTokenRequired,
  isRequestAuthorized,
  normalizeAiRouter,
  normalizeTtsConfig,
  normalizeVoicePrefs,
  sanitizeSpeakerByOrigin,
  ttsRateLimiter,
  ttsConcurrencyLimiter,
  synthesizeWithFallback,
  edgeTts,
  voiceBus,
  voiceDuck,
  auditLog,
  assistant,
  pcDock,
  pcState,
  wol,
  smartWakePc,
  reminders,
  parseReminderActionSpec,
  lifeMemory,
  miHealth,
  addLocalNotification,
  getMergedNotifications,
  clearAllNotifications,
  buildUnifiedStatus,
  readNotes,
  writeNotes,
  appendSharedLifeMemo,
  executeCoreWebhook,
  dispatchUiCommand,
  broadcastSseRaw,
  broadcastVoiceCancel,
  settlePendingVoiceAsk,
  updateVoiceState,
  getConnectedVoiceClientCount,
  getConnectedUiClientCount,
  readBody,
  sendJson
});

const handleDataRoutes = createDataRoutes({
  PORT,
  CONFIG_FILE,
  getAppConfig: () => appConfig,
  saveConfig,
  isExtEnabled,
  lifeMemory,
  miHealth,
  reminders,
  voiceBus,
  auditLog,
  pcDock,
  pcState,
  syncLifeMemoryWithPc,
  appendSharedLifeMemo,
  syncMiHealthWithPc,
  sampleWeather,
  getLocalWeather: () => localWeather,
  geocodeCity,
  fetchJsonWithTimeout,
  getMergedNotifications,
  getNotifyClearedBefore: () => notifyStore.clearedBefore,
  clearAllNotifications,
  addLocalNotification,
  getLocalClipboard: () => localClipboardCache,
  setLocalClipboard: (v) => { localClipboardCache = String(v || ''); },
  readNotes,
  writeNotes,
  reportSensor,
  getSensorsSummary,
  readBody,
  sendJson
});

const ROUTE_HANDLERS = [
  handleConfigRoutes,
  handleVoiceRoutes,
  handleDataRoutes,
  handleActionRoutes
];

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
        configCorrupt: !!initialConfigLoadStatus.corrupt,
        sensorTokenEnabled: !!getSensorToken(),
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

    // 分域路由分发（config / voice / data / action）
    const routeCtx = { req, res, urlPath, parsedUrl, remoteIp, expectedTok, authSt };
    for (const handleRoute of ROUTE_HANDLERS) {
      if (await handleRoute(routeCtx)) return;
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
