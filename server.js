// =========================================================================
// Desk Core v1.3.1 — 24 小时独立边缘中枢壳 + PC 无线算力坞 + 离线声纹连续对话语音助手引擎
// 零第三方依赖纯 Node.js（支持 Mi Pad 4 Termux / Linux 小盒子 / Windows / macOS）
//
// 模块分层：
//   - src/config.js      : 配置规范化、持久化、IP 白名单与 Token 鉴权
//   - src/reminders.js   : 24h 持久化定时提醒调度与中文自然语言时间解析
//   - src/voice-duck.js  : 串行化 PC 媒体自动暂避状态机（防竞态与 SMTC 同步延迟补偿）
//   - src/pc-dock.js     : PC 无线算力坞心跳探测、代理与算力路由计算
//   - src/ai/actions.js  : 声纹权限网关、Track 1 本地快车道与 [[ACTION:...]] 执行器
//   - src/ai/memory.js   : 3 分钟 / 5 轮短时多轮对话滑动记忆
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
  isAllowedIP,
  getAuthToken,
  isRequestAuthorized,
  normalizeUiConfig,
  normalizePcNode,
  normalizeAiRouter,
  normalizeTtsConfig,
  normalizeVoicePrefs,
  maskSecret,
  loadConfig,
  saveConfig
} = require('./src/config');
const { createReminderStore, parseReminderActionSpec } = require('./src/reminders');
const { createVoiceDuckController } = require('./src/voice-duck');
const { createPcDockController } = require('./src/pc-dock');
const { createLifeMemoryStore } = require('./src/life-memory');

const CORE_VERSION = '1.3.3';
const PORT = parseInt(process.env.DESK_CORE_PORT || '8890', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'core-config.json');
const NOTIFY_FILE = path.join(DATA_DIR, 'notifications.json');
const NOTES_FILE = path.join(DATA_DIR, 'notes.json');
const WEATHER_CACHE_FILE = path.join(DATA_DIR, 'weather_cache.json');
const SENSORS_FILE = path.join(DATA_DIR, 'sensors.json');
const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');
const LIFE_MEMORY_FILE = path.join(DATA_DIR, 'life-memory.json');
const MUSE_FEED_FILE = path.join(DATA_DIR, 'muse-feed.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let appConfig = loadConfig(CONFIG_FILE);

// ==================== 通用超时 JSON 请求 ====================
async function fetchJsonWithTimeout(url, timeoutMs = 8000, extraHeaders = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: c.signal,
      headers: { 'User-Agent': 'DeskCore/1.3', ...extraHeaders }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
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
  try {
    fs.writeFileSync(NOTIFY_FILE, JSON.stringify(notifyStore, null, 2), 'utf8');
  } catch (_) {}
}

function extractOtpCode(text) {
  const s = String(text || '');
  if (!/(验证码|校验码|动态码|确认码|安全码|口令|code|otp|verification|passcode)/i.test(s)) return null;
  const m1 = s.match(/(?:验证码|校验码|动态码|确认码|安全码|code|otp|passcode)[^0-9A-Za-z]{0,8}(\d{4,8})\b/i);
  if (m1) return m1[1];
  const m2 = s.match(/\b(\d{4,8})\b[^0-9]{0,12}(?:为您的|是您的|验证码|校验码|有效|minute|min)/i);
  if (m2) return m2[1];
  const m3 = s.match(/(?:^|[^\d])(\d{6})(?:[^\d]|$)/);
  if (m3) return m3[1];
  return null;
}

function addLocalNotification(payload) {
  const source = String(payload.source || payload.app || payload.from || 'Webhook').trim().slice(0, 20);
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

// ==================== 本地传感器总线（为 ESP32-S3 预留） ====================
let sensorMap = loadSensors();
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
  try {
    fs.writeFileSync(SENSORS_FILE, JSON.stringify(sensorMap, null, 2), 'utf8');
  } catch (_) {}
}
function reportSensor(payload) {
  const device = String(payload.device || payload.id || 'esp32-desk').trim().slice(0, 32);
  const entry = {
    device,
    label: String(payload.label || device).trim().slice(0, 24),
    tempC: payload.tempC != null && Number.isFinite(Number(payload.tempC)) ? +Number(payload.tempC).toFixed(1) : null,
    humidity: payload.humidity != null && Number.isFinite(Number(payload.humidity)) ? Math.round(Number(payload.humidity)) : null,
    presence: typeof payload.presence === 'boolean' ? payload.presence : null,
    lightLux: payload.lightLux != null && Number.isFinite(Number(payload.lightLux)) ? Math.round(Number(payload.lightLux)) : null,
    batteryPct: payload.batteryPct != null && Number.isFinite(Number(payload.batteryPct)) ? Math.round(Number(payload.batteryPct)) : null,
    updatedAt: Date.now()
  };
  sensorMap[device] = entry;
  saveSensors();
  return entry;
}
function getSensorsSummary() {
  const now = Date.now();
  const list = Object.values(sensorMap).map(s => ({
    ...s,
    online: (now - (s.updatedAt || 0)) < 5 * 60 * 1000
  })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const primary = list.find(s => s.online && (s.tempC != null || s.humidity != null)) || list[0] || null;
  return { primary, list };
}

// ==================== 24h 共享生活记忆库（Muse ⇄ Desk Core）& PC 无线算力坞 ====================
const lifeMemory = createLifeMemoryStore({
  filePath: LIFE_MEMORY_FILE,
  museFeedPath: MUSE_FEED_FILE
});

let syncingLifeMemory = false;
async function syncLifeMemoryWithPc() {
  if (syncingLifeMemory || !pcState.online) return { ok: false, offline: !pcState.online };
  syncingLifeMemory = true;
  try {
    // 1) 先把平板离线期间积攒的备忘补写回 PC Documents\DeskMemory\memo.md
    await lifeMemory.flushPendingToPc(async (item) => {
      return await pcDock.proxyPcJson('/api/memory/append', 'POST', { file: item.file, text: item.text }, 3500);
    });
    // 2) 拉取 PC 最新 DeskMemory/*.md 快照缓存在平板本地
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
    lifeMemory.ingestNotifications(items);
  },
  onPcOnline: () => syncLifeMemoryWithPc(),
  onPcMemoryMeta: () => syncLifeMemoryWithPc()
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

// ==================== AI 语音交互浮窗状态总线 & 前端指令队列 ====================
let latestUiCommand = { id: 0, cmd: '', arg: null, ts: 0 };
function dispatchUiCommand(cmd, arg) {
  latestUiCommand = { id: Date.now(), cmd, arg, ts: Date.now() };
}

let voiceState = {
  state: 'idle',
  wakeWord: '',
  transcript: '',
  reply: '',
  computeSource: 'edge',
  speaker: null,
  updatedAt: 0
};
let voiceAutoClearTimer = null;
let voiceCancelSeq = 0;
let lastUiSeenAt = 0;
const voiceSseClients = new Set();

function broadcastVoiceSse(vs) {
  if (!voiceSseClients.size) return;
  const payload = `event: voice\ndata: ${JSON.stringify({ voice: vs, compute: pcDock.getComputeRouteInfo() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try { clientRes.write(payload); } catch (_) { voiceSseClients.delete(clientRes); }
  }
}

function broadcastVoiceCancel(reason) {
  voiceCancelSeq += 1;
  const r = String(reason || 'user');
  const payload = `event: cancel\ndata: ${JSON.stringify({ seq: voiceCancelSeq, reason: r, ts: Date.now() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try { clientRes.write(payload); } catch (_) { voiceSseClients.delete(clientRes); }
  }
  updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null });
  voiceDuck.end('cancel').catch(() => {});
  return voiceCancelSeq;
}

function broadcastReminderSse(rem) {
  if (!voiceSseClients.size) return;
  const spoken = `主人，提醒时间到啦：${rem.text}。`;
  const payload = `event: reminder\ndata: ${JSON.stringify({ id: rem.id, text: rem.text, spoken, triggerAt: rem.triggerAt, ts: Date.now() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try { clientRes.write(payload); } catch (_) { voiceSseClients.delete(clientRes); }
  }
}

function updateVoiceState(patch) {
  const validStates = new Set(['idle', 'listening', 'thinking', 'speaking']);
  const nextState = validStates.has(patch.state) ? patch.state : 'idle';
  const nextSpeaker = patch.speaker !== undefined
    ? patch.speaker
    : (nextState === 'idle' ? null : voiceState.speaker);
  voiceState = {
    state: nextState,
    wakeWord: String(patch.wakeWord || voiceState.wakeWord || '').slice(0, 24),
    transcript: String(patch.transcript !== undefined ? patch.transcript : (nextState === 'idle' ? '' : voiceState.transcript)).slice(0, 240),
    reply: String(patch.reply !== undefined ? patch.reply : (nextState === 'idle' ? '' : voiceState.reply)).slice(0, 400),
    computeSource: String(patch.computeSource || pcDock.getComputeRouteInfo().activeRoute).slice(0, 40),
    speaker: nextSpeaker,
    updatedAt: Date.now()
  };
  broadcastVoiceSse(voiceState);
  clearTimeout(voiceAutoClearTimer);
  if (nextState !== 'idle') {
    // 仅作异常兜底防挂死；正常收窗由 Desk Voice 在语音播报真实结束或被打断瞬间精准触发，绝不中途抢收长回复
    const ttl = nextState === 'speaking' ? 95000 : 35000;
    voiceAutoClearTimer = setTimeout(() => {
      voiceState.state = 'idle';
      voiceState.speaker = null;
      voiceState.updatedAt = Date.now();
      broadcastVoiceSse(voiceState);
    }, ttl);
  }
  return voiceState;
}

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
    broadcastReminderSse(rem);
    updateVoiceState({
      state: 'speaking',
      wakeWord: '⏰ 定时提醒',
      transcript: `到点提醒 (${hm})`,
      reply: `主人，提醒时间到啦：${rem.text}。`,
      computeSource: 'reminder'
    });
  }
});

// ==================== 24h 本地天气引擎（独立于 PC） ====================
let localWeather = null;
try {
  if (fs.existsSync(WEATHER_CACHE_FILE)) {
    const cachedW = JSON.parse(fs.readFileSync(WEATHER_CACHE_FILE, 'utf8'));
    if (cachedW && typeof cachedW.tempC === 'number') localWeather = cachedW;
  }
} catch (_) {}

function mapWmoWeather(code, isDay) {
  const c = Number(code);
  const night = isDay === 0;
  if (c === 0) return { text: night ? '晴夜' : '晴朗', icon: night ? '🌙' : '☀️' };
  if (c === 1) return { text: '大部晴朗', icon: night ? '🌙' : '🌤️' };
  if (c === 2) return { text: '多云', icon: night ? '☁️' : '⛅' };
  if (c === 3) return { text: '阴天', icon: '☁️' };
  if (c === 45 || c === 48) return { text: '有雾', icon: '🌫️' };
  if (c >= 51 && c <= 55) return { text: c === 51 ? '微雨' : '细雨', icon: '🌦️' };
  if (c === 56 || c === 57) return { text: '冻毛毛雨', icon: '🌧️' };
  if (c === 61) return { text: '小雨', icon: '🌧️' };
  if (c === 63) return { text: '中雨', icon: '🌧️' };
  if (c === 65) return { text: '大雨', icon: '⛈️' };
  if (c === 66 || c === 67) return { text: '冻雨', icon: '🌧️' };
  if (c >= 71 && c <= 77) return { text: c === 71 ? '小雪' : '降雪', icon: '❄️' };
  if (c >= 80 && c <= 82) return { text: '阵雨', icon: '🌦️' };
  if (c >= 85 && c <= 86) return { text: '阵雪', icon: '🌨️' };
  if (c >= 95) return { text: '雷阵雨', icon: '⛈️' };
  return { text: '多云', icon: '⛅' };
}

async function resolveAutoLocation() {
  try {
    const g = await fetchJsonWithTimeout('http://ip-api.com/json/?lang=zh-CN', 4500);
    if (g && g.status === 'success' && typeof g.lat === 'number') {
      return { city: String(g.city || g.regionName || '本地').replace(/市$/, ''), lat: g.lat, lon: g.lon };
    }
  } catch (_) {}
  try {
    const g2 = await fetchJsonWithTimeout('https://ipwho.is/', 4500);
    if (g2 && g2.success && typeof g2.latitude === 'number') {
      return { city: g2.city || '本地', lat: g2.latitude, lon: g2.longitude };
    }
  } catch (_) {}
  return null;
}

async function geocodeCity(name) {
  const q = String(name || '').trim();
  if (!q) return null;
  const u = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=5&language=zh&format=json`;
  const data = await fetchJsonWithTimeout(u, 6000);
  if (data && Array.isArray(data.results) && data.results.length) {
    const cn = data.results.find(r => r.country_code === 'CN') || data.results[0];
    return { city: String(cn.name || q).replace(/市$/, ''), lat: cn.latitude, lon: cn.longitude };
  }
  return null;
}

async function sampleWeather(forceGeo = false) {
  try {
    if (!appConfig.weather) appConfig.weather = { ...DEFAULT_CORE_CONFIG.weather };
    const wCfg = appConfig.weather;
    if (wCfg.auto && (forceGeo || wCfg.lat == null || wCfg.lon == null)) {
      const loc = await resolveAutoLocation();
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
      try { fs.writeFileSync(WEATHER_CACHE_FILE, JSON.stringify(localWeather), 'utf8'); } catch (_) {}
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
  memPercent: 0,
  uptimeSec: 0
};

function sampleEdgeTelemetry() {
  const now = getCpuTotals();
  const dTotal = now.total - prevEdgeCpu.total;
  const dIdle = now.idle - prevEdgeCpu.idle;
  prevEdgeCpu = now;
  const pct = dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0;
  const total = os.totalmem() || 1;
  const free = os.freemem();
  const used = Math.max(0, total - free);
  edgeTelemetry = {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuCores: (os.cpus() || []).length || 1,
    cpuPercent: pct,
    memTotalGB: +(total / 1024 ** 3).toFixed(1),
    memUsedGB: +(used / 1024 ** 3).toFixed(1),
    memPercent: Math.round((used / total) * 100),
    uptimeSec: Math.floor(process.uptime())
  };
}

// ==================== 构造统一对外 /api/status ====================
let localClipboardCache = '';

function buildUnifiedStatus() {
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
    memFreeGB: +(Math.max(0, edgeTelemetry.memTotalGB - edgeTelemetry.memUsedGB)).toFixed(1),
    memPercent: edgeTelemetry.memPercent,
    uptimeSec: edgeTelemetry.uptimeSec,
    gpu: null,
    disks: [],
    net: { rxBps: 0, txBps: 0, history: [] }
  };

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
      voice: voiceState,
      voicePrefs: normalizeVoicePrefs(appConfig.voice),
      memory: assistant.getMemoryStats(),
      lifeMemory: lifeMemory.getSummary(),
      reminders: reminders.getActive().slice(0, 12),
      pcMediaDucked: voiceDuck.isActive(),
      uiCommand: latestUiCommand
    },
    updatedAt: Date.now()
  };
}

// ==================== 局域网地址发现与扫码页 ====================
function getNetworkUrls() {
  const ifaces = os.networkInterfaces();
  const lanList = [];
  const tsList = [];
  const seen = new Set();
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
  return [...lanList, ...tsList].map(item => {
    let qrSvg = '';
    try { qrSvg = qr.toSvg(item.url, { quiet: 3 }); } catch (_) {}
    return { ...item, qrSvg };
  });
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
  fs.writeFileSync(NOTES_FILE, JSON.stringify(obj, null, 2), 'utf8');
  return obj;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 128 * 1024) req.destroy();
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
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

async function executeCoreWebhook(urlStr) {
  const u = new URL(urlStr);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http/https Webhook');
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 5000);
  try {
    const r = await fetch(u.toString(), {
      method: 'POST',
      signal: c.signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.3' },
      body: JSON.stringify({ source: 'desk-core', ts: Date.now() })
    });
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
  '.webp': 'image/webp'
};

// ==================== HTTP 服务器 ====================
const server = http.createServer(async (req, res) => {
  const remoteIp = req.socket.remoteAddress || '';
  if (!isAllowedIP(remoteIp)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden: Private LAN / Tailscale only');
    return;
  }

  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const urlPath = parsedUrl.pathname;

  if (urlPath === '/api/health' && req.method === 'GET') {
    const now = Date.now();
    return sendJson(res, 200, {
      ok: true,
      isCore: true,
      version: CORE_VERSION,
      mode: pcState.online ? 'pc-docked' : 'autonomous',
      pcOnline: pcState.online,
      lastUiSeenAgoSec: lastUiSeenAt > 0 ? Math.max(0, Math.floor((now - lastUiSeenAt) / 1000)) : -1,
      uptimeSec: Math.floor(process.uptime())
    });
  }

  if (urlPath === '/api/network' && req.method === 'GET') {
    const urls = getNetworkUrls();
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      primaryUrl: urls[0] ? urls[0].url : `http://127.0.0.1:${PORT}/`,
      urls
    });
  }

  if (urlPath === '/api/status' && req.method === 'GET') {
    const ua = String((req.headers && req.headers['user-agent']) || '');
    if (/Mozilla|Chrome|Safari|WebKit/i.test(ua)) lastUiSeenAt = Date.now();
    return sendJson(res, 200, buildUnifiedStatus());
  }

  if (urlPath === '/local-theme.css' && req.method === 'GET') {
    const localCssPath = path.join(PUBLIC_DIR, 'local-theme.css');
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
    if (fs.existsSync(localCssPath)) fs.createReadStream(localCssPath).pipe(res);
    else res.end('/* optional local theme override */\n');
    return;
  }

  // 读取/保存 UI 配置
  if (urlPath === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ui: appConfig.ui, authRequired: !!getAuthToken() });
  }
  if (urlPath === '/api/config' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    appConfig.ui = normalizeUiConfig({ ...appConfig.ui, ...(body.ui || body) });
    saveConfig(CONFIG_FILE, appConfig);
    return sendJson(res, 200, { ok: true, msg: '中枢界面配置已保存', ui: appConfig.ui });
  }

  // 读取/保存中枢核心节点与算力路由配置
  if (urlPath === '/api/core/config' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      pcNode: { ...appConfig.pcNode, token: appConfig.pcNode.token ? '******' : '' },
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
      tts: normalizeTtsConfig(appConfig.tts),
      voice: normalizeVoicePrefs(appConfig.voice)
    });
  }
  if (urlPath === '/api/core/config' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    if (body.pcNode) {
      const mergedPc = { ...appConfig.pcNode, ...body.pcNode };
      if (body.pcNode.token === '******') mergedPc.token = appConfig.pcNode.token;
      appConfig.pcNode = normalizePcNode(mergedPc);
    }
    if (body.aiRouter) {
      const mergedAi = { ...appConfig.aiRouter, ...body.aiRouter };
      if (body.aiRouter.clearOpencodeGoKey) {
        mergedAi.opencodeGoApiKey = '';
      } else if (!body.aiRouter.opencodeGoApiKey || body.aiRouter.opencodeGoApiKey === '******') {
        mergedAi.opencodeGoApiKey = appConfig.aiRouter.opencodeGoApiKey;
      }
      if (body.aiRouter.clearCloudKey) {
        mergedAi.cloudApiKey = '';
      } else if (!body.aiRouter.cloudApiKey || body.aiRouter.cloudApiKey === '******') {
        mergedAi.cloudApiKey = appConfig.aiRouter.cloudApiKey;
      }
      appConfig.aiRouter = normalizeAiRouter(mergedAi);
    }
    if (body.tts) {
      appConfig.tts = normalizeTtsConfig({ ...appConfig.tts, ...body.tts });
    }
    if (body.voice) {
      appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, ...body.voice });
    }
    saveConfig(CONFIG_FILE, appConfig);
    pcDock.pollPcNodeOnce();
    return sendJson(res, 200, { ok: true, msg: '中枢节点与 AI 配置已保存并立即生效' });
  }

  // 语音高级交互偏好同步
  if (urlPath === '/api/voice/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, voice: normalizeVoicePrefs(appConfig.voice), memory: assistant.getMemoryStats() });
  }
  if (urlPath === '/api/voice/config' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, ...(body.voice || body) });
    saveConfig(CONFIG_FILE, appConfig);
    return sendJson(res, 200, { ok: true, voice: appConfig.voice, msg: '语音交互偏好已保存并同步' });
  }
  if (urlPath === '/api/voice/memory/clear' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    assistant.clearConversationMemory();
    return sendJson(res, 200, { ok: true, msg: '短时对话记忆已清空' });
  }

  // PC 媒体自动暂避（串行化防竞态状态机）
  if (urlPath === '/api/voice/duck' && req.method === 'POST') {
    const body = await readJsonBody(req);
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
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const r = await syncLifeMemoryWithPc();
    return sendJson(res, r.ok ? 200 : 503, r.ok ? { ...r, msg: `已同步 ${r.summary.fileCount} 份共享记忆文件` } : { ok: false, msg: r.offline ? '主机当前离线，平板继续使用本地缓存记忆' : (r.msg || '同步失败') });
  }
  if (urlPath === '/api/life-memory/memo' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    const r = await appendSharedLifeMemo(body.text || '', body.file || 'memo.md');
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // 24h 定时提醒 / 闹钟接口
  if (urlPath === '/api/reminders' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, items: reminders.getActive() });
  }
  if (urlPath === '/api/reminders' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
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
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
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
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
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
    return sendJson(res, 200, { ok: true, voices: edgeTts.EDGE_VOICES, config: normalizeTtsConfig(appConfig.tts) });
  }
  if (urlPath === '/api/tts/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, tts: normalizeTtsConfig(appConfig.tts) });
  }
  if (urlPath === '/api/tts/config' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    appConfig.tts = normalizeTtsConfig({ ...appConfig.tts, ...(body.tts || body) });
    saveConfig(CONFIG_FILE, appConfig);
    return sendJson(res, 200, { ok: true, tts: appConfig.tts, msg: '语音音色配置已保存并同步' });
  }
  if (urlPath === '/api/tts/synthesize' && (req.method === 'POST' || req.method === 'GET')) {
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const ttsCfg = normalizeTtsConfig(appConfig.tts);
    const text = String((req.method === 'POST' ? body.text : parsedUrl.searchParams.get('text')) || '').trim();
    const voice = String((req.method === 'POST' ? body.voice : parsedUrl.searchParams.get('voice')) || ttsCfg.edgeVoice).trim();
    const rate = String((req.method === 'POST' ? body.rate : parsedUrl.searchParams.get('rate')) || ttsCfg.edgeRate).trim();
    const pitch = String((req.method === 'POST' ? body.pitch : parsedUrl.searchParams.get('pitch')) || ttsCfg.edgePitch).trim();
    if (!text) return sendJson(res, 400, { ok: false, msg: '缺少待合成文本' });
    try {
      const mp3Buf = await edgeTts.synthesizeEdgeTts(text, { voice, rate, pitch, timeoutMs: 8500 });
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': mp3Buf.length,
        'Cache-Control': 'no-store',
        'X-Voice-Cancel-Seq': String(voiceCancelSeq)
      });
      res.end(mp3Buf);
    } catch (err) {
      return sendJson(res, 502, { ok: false, msg: 'Edge TTS 合成失败：' + (err && err.message) });
    }
    return;
  }

  // 保护写操作
  const isProtected =
    (urlPath.startsWith('/api/') && req.method === 'POST') ||
    urlPath === '/api/notify' ||
    urlPath === '/api/clipboard';
  if (isProtected && !isRequestAuthorized(req, parsedUrl)) {
    return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
  }

  // Wake-on-LAN 远程开机
  if (urlPath === '/api/wol' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const mac = String(body.mac || appConfig.pcNode.mac || '').trim();
    const broadcast = String(body.broadcast || appConfig.pcNode.broadcast || '255.255.255.255').trim();
    if (!mac) return sendJson(res, 400, { ok: false, msg: '尚未配置主力主机 MAC 地址' });
    try {
      const r = await wol.sendWakeOnLan(mac, { broadcast, ports: [9, 7], repeats: 2 });
      pcDock.markWaking(90000);
      return sendJson(res, 200, {
        ok: true,
        mac: r.mac,
        sent: r.sent,
        msg: `⚡ 已向 ${appConfig.pcNode.name || mac} 发送唤醒魔术包，等待开机上线…`
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, msg: 'WOL 发送失败：' + (err && err.message) });
    }
  }

  // ESP32 / 外部传感器上报接口
  if (urlPath === '/api/sensor/report' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const entry = reportSensor(body);
    return sendJson(res, 200, { ok: true, sensor: entry });
  }
  if (urlPath === '/api/sensors' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...getSensorsSummary() });
  }

  // AI 语音助手毫秒级 SSE 实时状态流
  if (urlPath === '/api/voice/stream' && req.method === 'GET') {
    if (parsedUrl.searchParams.get('role') === 'ui') lastUiSeenAt = Date.now();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: voice\ndata: ${JSON.stringify({ voice: voiceState, compute: pcDock.getComputeRouteInfo() })}\n\n`);
    voiceSseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 15000);
    req.on('close', () => {
      clearInterval(keepAlive);
      voiceSseClients.delete(res);
    });
    return;
  }

  // AI 语音助手状态总线（附带单调递增 cancelSeq 供客户端双保险校验打断）
  if (urlPath === '/api/voice/state' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, voice: voiceState, cancelSeq: voiceCancelSeq, compute: pcDock.getComputeRouteInfo() });
  }
  if (urlPath === '/api/voice/cancel-seq' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, seq: voiceCancelSeq });
  }
  if (urlPath === '/api/voice/state' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const vs = updateVoiceState(body);
    return sendJson(res, 200, { ok: true, voice: vs, cancelSeq: voiceCancelSeq });
  }

  // 一键打断 / 退出当前 AI 语音交互
  if (urlPath === '/api/voice/cancel' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const seq = broadcastVoiceCancel((body && body.reason) || 'ui');
    return sendJson(res, 200, { ok: true, seq, msg: '已打断并退出语音助手' });
  }

  // 测试 AI 引擎连通性
  if (urlPath === '/api/ai/test' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const mergedAi = normalizeAiRouter({
      ...appConfig.aiRouter,
      ...(body.aiRouter || body || {})
    });
    if (!body.opencodeGoApiKey && !(body.aiRouter && body.aiRouter.opencodeGoApiKey)) {
      mergedAi.opencodeGoApiKey = appConfig.aiRouter.opencodeGoApiKey;
    }
    if (!body.cloudApiKey && !(body.aiRouter && body.aiRouter.cloudApiKey)) {
      mergedAi.cloudApiKey = appConfig.aiRouter.cloudApiKey;
    }
    const r = await assistant.testAiConnection(mergedAi);
    return sendJson(res, r.ok ? 200 : 502, r);
  }

  // 双轨 AI 语音指令处理入口
  if (urlPath === '/api/assistant/command' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const cmdText = String(body.text || body.transcript || '').trim();
    const wakeWord = String(body.wakeWord || '小七小七').trim().slice(0, 20);
    const speaker = body.speaker && typeof body.speaker === 'object' ? body.speaker : null;
    const result = await assistant.handleVoiceCommand(cmdText, {
      wakeWord,
      speaker,
      memoryEnabled: normalizeVoicePrefs(appConfig.voice).memoryEnabled,
      getStatus: () => buildUnifiedStatus(),
      getNotifications: () => getMergedNotifications(),
      getReminders: () => reminders.getActive(),
      getLifeMemoryPrompt: () => lifeMemory.buildPromptContext(),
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
          if (!appConfig.pcNode.mac) return { ok: false, msg: '未配置主机 MAC 地址' };
          try {
            await wol.sendWakeOnLan(appConfig.pcNode.mac, { broadcast: appConfig.pcNode.broadcast });
            pcDock.markWaking(90000);
            return { ok: true, msg: '已发送 WOL 魔术包' };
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
            try { return await executeCoreWebhook(localHit.target); } catch (e) { return { ok: false, msg: e.message }; }
          }
          return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'launch-app:' + alias });
        }
        if (a.startsWith('custom-action:')) {
          const cid = a.slice(14).trim();
          const localList = (appConfig.ui && appConfig.ui.customActions) || [];
          const item = localList.find(x => x && x.id === cid);
          if (item && item.type === 'webhook') {
            try { return await executeCoreWebhook(item.target); } catch (e) { return { ok: false, msg: e.message }; }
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
    return sendJson(res, 200, { ...result, cancelSeq: voiceCancelSeq });
  }

  // 独立天气城市切换
  if (urlPath === '/api/weather/city' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (body.auto) {
      appConfig.weather = { auto: true, city: '', lat: null, lon: null };
      saveConfig(CONFIG_FILE, appConfig);
      await sampleWeather(true);
      return sendJson(res, 200, { ok: true, msg: '已切换为自动定位：' + (localWeather ? localWeather.city : '本地'), weather: localWeather });
    }
    const cityName = String(body.city || '').trim();
    if (!cityName) return sendJson(res, 400, { ok: false, msg: '请输入城市名称' });
    try {
      const loc = await geocodeCity(cityName);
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
    if (req.method === 'POST') payload = await readJsonBody(req);
    else for (const [k, v] of parsedUrl.searchParams.entries()) payload[k] = v;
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
    const body = await readJsonBody(req);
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
    const body = await readJsonBody(req);
    return sendJson(res, 200, writeNotes(body.text || ''));
  }

  // 快捷操作
  if (urlPath === '/api/action' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const act = String(body.action || '');
    if (act === 'refresh-all') {
      sampleEdgeTelemetry();
      await Promise.all([pcDock.pollPcNodeOnce(), sampleWeather(false)]);
      return sendJson(res, 200, { ok: true, msg: pcState.online ? '已刷新中枢与主机状态' : '已刷新中枢独立状态' });
    }
    if (act === 'wol-pc') {
      try {
        await wol.sendWakeOnLan(appConfig.pcNode.mac, { broadcast: appConfig.pcNode.broadcast });
        pcDock.markWaking(90000);
        return sendJson(res, 200, { ok: true, msg: `⚡ 已向 ${appConfig.pcNode.name} 发送魔术包，等待开机…` });
      } catch (e) {
        return sendJson(res, 500, { ok: false, msg: 'WOL 发送失败：' + e.message });
      }
    }
    if (act === 'demo-voice') {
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
        updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null });
      }, 11600);
      return sendJson(res, 200, { ok: true, msg: '已触发 AI 语音四边流光与免唤醒追问演示' });
    }
    const pr = await pcDock.proxyPcJson('/api/action', 'POST', { action: act });
    return sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
  }

  // 自定义快捷宏
  if (urlPath === '/api/custom-action' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const id = String(body.id || '');
    const list = (appConfig.ui && appConfig.ui.customActions) || [];
    const item = list.find(x => x.id === id);
    if (!item) return sendJson(res, 404, { ok: false, msg: '未找到该快捷宏' });
    if (item.type === 'webhook') {
      try {
        const r = await executeCoreWebhook(item.target);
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

  // 静态文件服务
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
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
});

// ==================== 启动后台定时采样 ====================
sampleEdgeTelemetry();
setInterval(sampleEdgeTelemetry, 5000);
setInterval(() => reminders.checkDue(), 1000);
sampleWeather(false).then(ok => {
  if (!ok) setTimeout(() => sampleWeather(false), 15000);
});
setInterval(() => sampleWeather(false), 15 * 60 * 1000);
pcDock.pollPcNodeOnce().then(() => pcDock.schedulePcPoll());

server.listen(PORT, '0.0.0.0', () => {
  const urls = getNetworkUrls();
  console.log('');
  console.log(`  ╔══════════════════════════════════════════════════════════╗`);
  console.log(`  ║  Desk Core v${CORE_VERSION} · Standalone Edge Hub + PC Compute Dock  ║`);
  console.log(`  ╚══════════════════════════════════════════════════════════╝`);
  console.log(`  Local Edge : http://127.0.0.1:${PORT}/`);
  for (const u of urls) {
    console.log(`  ${(u.type === 'tailscale' ? 'Tailscale' : 'LAN').padEnd(10, ' ')} : ${u.url} (${u.iface})`);
  }
  console.log(`  PC Node    : ${appConfig.pcNode.baseUrl} (WOL MAC: ${appConfig.pcNode.mac})`);
  console.log('');
});
