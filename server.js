// =========================================================================
// Desk Core v1.3.0 — 24 小时独立边缘中枢壳 + PC 无线算力坞 + 离线声纹连续对话语音助手引擎
// 零第三方依赖纯 Node.js（支持 Mi Pad 4 Termux / Linux 小盒子 / Windows / macOS）
//
// 核心能力：
//   1. 24h 本地自治：实时天气、独立通知收件箱、本地便签、ESP32 传感器接入、AI 语音浮窗总线
//   2. PC 无线算力坞：自动心跳探测主力 PC（Desk Hub 节点），在线瞬间热挂载 CPU/GPU/音乐/剪贴板/遥控
//   3. 硬件级远程开机：原生 UDP 魔术包 Wake-on-LAN，一键从平板唤醒有线台式机并自动切换上线
//   4. 智能算力路由：PC 在线时优先标记/路由至 RTX 5060 本地算力，离线优雅降级至云端/边缘模式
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

const CORE_VERSION = '1.3.0';
const PORT = parseInt(process.env.DESK_CORE_PORT || '8890', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'core-config.json');
const NOTIFY_FILE = path.join(DATA_DIR, 'notifications.json');
const NOTES_FILE = path.join(DATA_DIR, 'notes.json');
const WEATHER_CACHE_FILE = path.join(DATA_DIR, 'weather_cache.json');
const SENSORS_FILE = path.join(DATA_DIR, 'sensors.json');
const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ==================== 安全校验（仅放行本机、常见私网与 Tailscale） ====================
function isAllowedIP(rawIp) {
  if (!rawIp) return false;
  const ip = rawIp.replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  const parts = ip.split('.').map(Number);
  if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }
  return false;
}

function getAuthToken() {
  return String(process.env.DESK_CORE_TOKEN || process.env.DESK_HUB_TOKEN || '').trim();
}

function isRequestAuthorized(req, parsedUrl) {
  const token = getAuthToken();
  if (!token) return true;
  const h = String((req.headers && (req.headers['x-deskhub-token'] || req.headers['authorization'])) || '')
    .replace(/^Bearer\s+/i, '').trim();
  const q = parsedUrl ? String(parsedUrl.searchParams.get('token') || '').trim() : '';
  return h === token || q === token;
}

// ==================== 配置读写与规范化 ====================
const DEFAULT_UI_CONFIG = {
  title: '桌面中枢',
  lang: 'auto',
  theme: 'ocean',
  clock24h: true,
  showSeconds: true,
  showLunar: 'auto',
  primaryDrive: 'auto',
  highlightKeywords: ['Claude', 'AI', 'Bot', 'Antigravity'],
  ignorePeers: [],
  sunshinePort: 47990,
  diskWarnGB: 25,
  diskHotGB: 12,
  services: { tailscale: 'auto', spacedesk: 'auto', sunshine: 'auto', rdp: 'auto' },
  quickCities: ['北京', '上海', '广州', '深圳', '杭州', '成都'],
  customActions: []
};

const DEFAULT_CORE_CONFIG = {
  weather: { auto: true, city: '', lat: null, lon: null },
  pcNode: {
    enabled: true,
    name: 'My-PC',
    baseUrl: 'http://192.168.1.100:8899',
    mac: '',
    broadcast: '255.255.255.255',
    token: '',
    computeUrl: ''
  },
  aiRouter: {
    provider: 'opencode',
    preferPcCompute: true,
    opencodeGoApiKey: '',
    opencodeGoModel: 'deepseek-v4.1-flash',
    opencodeGoBaseUrl: '',
    opencodeModel: 'opencode/deepseek-v4.1-flash-free',
    opencodeServerUrl: '',
    pcAiModel: '',
    cloudApiBase: '',
    cloudModel: '',
    cloudApiKey: '',
    voiceprintPolicy: 'tiered'
  },
  tts: {
    provider: 'edge',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    edgeRate: '+5%',
    edgePitch: '+0Hz'
  },
  voice: {
    memoryEnabled: true,
    followUpEnabled: true,
    followUpSec: 5,
    autoDuckPcMedia: true
  },
  ui: DEFAULT_UI_CONFIG
};

function normalizeServiceMode(v) {
  if (v === 'show' || v === 'hide' || v === 'auto') return v;
  if (v === true) return 'auto';
  if (v === false) return 'hide';
  return 'auto';
}

function normalizeCustomActions(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const type = ['webhook', 'key', 'app', 'url'].includes(raw.type) ? raw.type : 'webhook';
    const label = String(raw.label || '').trim().slice(0, 20);
    const target = String(raw.target || '').trim().slice(0, 300);
    if (!label || !target) continue;
    const icon = String(raw.icon || '⚡').trim().slice(0, 4) || '⚡';
    const id = String(raw.id || ('act-' + out.length + '-' + Date.now().toString(36))).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    out.push({ id, icon, label, type, target });
    if (out.length >= 6) break;
  }
  return out;
}

function normalizeUiConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const toList = (v, fallback) => {
    if (Array.isArray(v)) return v.map(x => String(x || '').trim()).filter(Boolean).slice(0, 24);
    if (typeof v === 'string') return v.split(/[,，\n]/).map(x => x.trim()).filter(Boolean).slice(0, 24);
    return fallback;
  };
  const svc = src.services && typeof src.services === 'object' ? src.services : {};
  const validThemes = new Set(['ocean', 'oled', 'amber', 'aurora', 'cyber']);
  const validLangs = new Set(['auto', 'zh', 'en']);
  const validLunar = new Set(['auto', 'show', 'hide']);
  return {
    title: String(src.title || DEFAULT_UI_CONFIG.title).trim().slice(0, 32) || DEFAULT_UI_CONFIG.title,
    lang: validLangs.has(src.lang) ? src.lang : DEFAULT_UI_CONFIG.lang,
    theme: validThemes.has(src.theme) ? src.theme : DEFAULT_UI_CONFIG.theme,
    clock24h: src.clock24h !== false,
    showSeconds: src.showSeconds !== false,
    showLunar: validLunar.has(src.showLunar) ? src.showLunar : DEFAULT_UI_CONFIG.showLunar,
    primaryDrive: String(src.primaryDrive || 'auto').toUpperCase().slice(0, 4),
    highlightKeywords: toList(src.highlightKeywords, DEFAULT_UI_CONFIG.highlightKeywords),
    ignorePeers: toList(src.ignorePeers, DEFAULT_UI_CONFIG.ignorePeers),
    sunshinePort: Math.max(1, Math.min(65535, parseInt(src.sunshinePort, 10) || DEFAULT_UI_CONFIG.sunshinePort)),
    diskWarnGB: Math.max(1, Math.min(5000, parseInt(src.diskWarnGB, 10) || DEFAULT_UI_CONFIG.diskWarnGB)),
    diskHotGB: Math.max(1, Math.min(5000, parseInt(src.diskHotGB, 10) || DEFAULT_UI_CONFIG.diskHotGB)),
    services: {
      tailscale: normalizeServiceMode(svc.tailscale),
      spacedesk: normalizeServiceMode(svc.spacedesk),
      sunshine: normalizeServiceMode(svc.sunshine),
      rdp: normalizeServiceMode(svc.rdp)
    },
    quickCities: toList(src.quickCities, DEFAULT_UI_CONFIG.quickCities),
    customActions: normalizeCustomActions(src.customActions)
  };
}

function normalizePcNode(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_CORE_CONFIG.pcNode;
  return {
    enabled: src.enabled !== false,
    name: String(src.name || d.name).trim().slice(0, 40) || d.name,
    baseUrl: String(src.baseUrl || d.baseUrl).trim().replace(/\/+$/, ''),
    mac: String(src.mac || d.mac).trim().toUpperCase().slice(0, 32),
    broadcast: String(src.broadcast || d.broadcast).trim().slice(0, 32) || '255.255.255.255',
    token: String(src.token || '').trim().slice(0, 128),
    computeUrl: String(src.computeUrl !== undefined ? src.computeUrl : d.computeUrl).trim().replace(/\/+$/, '')
  };
}

function normalizeAiRouter(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validProviders = new Set(['opencode-go', 'opencode', 'cloud', 'cloud-only']);
  const validPolicies = new Set(['tiered', 'strict', 'identify']);
  return {
    provider: validProviders.has(src.provider) ? src.provider : 'opencode',
    preferPcCompute: src.preferPcCompute !== false,
    opencodeGoApiKey: String(src.opencodeGoApiKey || '').trim().slice(0, 256),
    opencodeGoModel: String(src.opencodeGoModel || 'deepseek-v4.1-flash').trim().slice(0, 100),
    opencodeGoBaseUrl: String(src.opencodeGoBaseUrl || '').trim().replace(/\/+$/, '').slice(0, 240),
    opencodeModel: String(src.opencodeModel || 'opencode/deepseek-v4.1-flash-free').trim().slice(0, 100),
    opencodeServerUrl: String(src.opencodeServerUrl || '').trim().replace(/\/+$/, '').slice(0, 200),
    pcAiModel: String(src.pcAiModel || '').trim().slice(0, 80),
    cloudApiBase: String(src.cloudApiBase || '').trim().replace(/\/+$/, '').slice(0, 240),
    cloudModel: String(src.cloudModel || '').trim().slice(0, 80),
    cloudApiKey: String(src.cloudApiKey || '').trim().slice(0, 240),
    voiceprintPolicy: validPolicies.has(src.voiceprintPolicy) ? src.voiceprintPolicy : 'tiered'
  };
}

function normalizeTtsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validProviders = new Set(['edge', 'offline']);
  const validVoiceIds = new Set(edgeTts.EDGE_VOICES.map(v => v.id));
  const rateRaw = String(src.edgeRate || '+5%').trim();
  const rateOk = /^[+-]?\d{1,2}%$/.test(rateRaw) ? rateRaw : '+5%';
  const pitchRaw = String(src.edgePitch || '+0Hz').trim();
  const pitchOk = /^[+-]?\d{1,2}Hz$/.test(pitchRaw) ? pitchRaw : '+0Hz';
  const voiceRaw = String(src.edgeVoice || 'zh-CN-XiaoxiaoNeural').trim();
  return {
    provider: validProviders.has(src.provider) ? src.provider : 'edge',
    edgeVoice: validVoiceIds.has(voiceRaw) ? voiceRaw : 'zh-CN-XiaoxiaoNeural',
    edgeRate: rateOk,
    edgePitch: pitchOk
  };
}

function normalizeVoicePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sec = parseInt(src.followUpSec, 10);
  return {
    memoryEnabled: src.memoryEnabled !== false,
    followUpEnabled: src.followUpEnabled !== false,
    followUpSec: Number.isFinite(sec) ? Math.max(3, Math.min(10, sec)) : 5,
    autoDuckPcMedia: src.autoDuckPcMedia !== false
  };
}

function maskSecret(s) {
  const v = String(s || '').trim();
  if (!v) return '';
  if (v.length <= 8) return '****';
  return v.slice(0, 4) + '••••' + v.slice(-4);
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return {
        weather: parsed.weather || { ...DEFAULT_CORE_CONFIG.weather },
        pcNode: normalizePcNode(parsed.pcNode),
        aiRouter: normalizeAiRouter(parsed.aiRouter),
        tts: normalizeTtsConfig(parsed.tts),
        voice: normalizeVoicePrefs(parsed.voice),
        ui: normalizeUiConfig(parsed.ui)
      };
    }
  } catch (_) {}
  const init = {
    weather: { ...DEFAULT_CORE_CONFIG.weather },
    pcNode: { ...DEFAULT_CORE_CONFIG.pcNode },
    aiRouter: { ...DEFAULT_CORE_CONFIG.aiRouter },
    tts: normalizeTtsConfig(DEFAULT_CORE_CONFIG.tts),
    voice: normalizeVoicePrefs(DEFAULT_CORE_CONFIG.voice),
    ui: normalizeUiConfig(DEFAULT_UI_CONFIG)
  };
  saveConfig(init);
  return init;
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_) {}
}

let appConfig = loadConfig();

// ==================== 本地 24h 通知中心 + PC 通知合并 ====================
let notifyStore = loadNotifyStore();
let pcNotifications = [];
let lastPcNotifyId = '';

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

// ==================== AI 语音交互浮窗状态总线 & 前端指令队列 ====================
let latestUiCommand = { id: 0, cmd: '', arg: null, ts: 0 };
function dispatchUiCommand(cmd, arg) {
  latestUiCommand = { id: Date.now(), cmd, arg, ts: Date.now() };
}

let voiceState = {
  state: 'idle', // idle | listening | thinking | speaking
  wakeWord: '',
  transcript: '',
  reply: '',
  computeSource: 'edge', // pc-gpu | opencode-go | cloud | edge
  speaker: null,
  updatedAt: 0
};
let voiceAutoClearTimer = null;
let voiceCancelSeq = 0;
let lastUiSeenAt = 0;
const voiceSseClients = new Set();

function broadcastVoiceSse(vs) {
  if (!voiceSseClients.size) return;
  const payload = `event: voice\ndata: ${JSON.stringify({ voice: vs, compute: getComputeRouteInfo() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try {
      clientRes.write(payload);
    } catch (_) {
      voiceSseClients.delete(clientRes);
    }
  }
}

function broadcastVoiceCancel(reason) {
  voiceCancelSeq += 1;
  const payload = `event: cancel\ndata: ${JSON.stringify({ seq: voiceCancelSeq, reason: String(reason || 'user'), ts: Date.now() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try {
      clientRes.write(payload);
    } catch (_) {
      voiceSseClients.delete(clientRes);
    }
  }
  updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null });
  endPcMediaDuck('cancel').catch(() => {});
  return voiceCancelSeq;
}

function broadcastReminderSse(rem) {
  if (!voiceSseClients.size) return;
  const spoken = `主人，提醒时间到啦：${rem.text}。`;
  const payload = `event: reminder\ndata: ${JSON.stringify({ id: rem.id, text: rem.text, spoken, triggerAt: rem.triggerAt, ts: Date.now() })}\n\n`;
  for (const clientRes of Array.from(voiceSseClients)) {
    try {
      clientRes.write(payload);
    } catch (_) {
      voiceSseClients.delete(clientRes);
    }
  }
}

// ==================== 24h 持久化定时提醒 / 闹钟调度器 ====================
let reminderList = loadReminders();

function loadReminders() {
  try {
    if (fs.existsSync(REMINDERS_FILE)) {
      const arr = JSON.parse(fs.readFileSync(REMINDERS_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        const cutoff = Date.now() - 24 * 3600 * 1000;
        return arr.filter(r => r && r.id && r.triggerAt && (!r.fired || r.triggerAt > cutoff)).slice(0, 60);
      }
    }
  } catch (_) {}
  return [];
}

function saveReminders() {
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    reminderList = reminderList.filter(r => r && (!r.fired || r.triggerAt > cutoff)).slice(0, 60);
    fs.writeFileSync(REMINDERS_FILE, JSON.stringify(reminderList, null, 2), 'utf8');
  } catch (_) {}
}

function getActiveReminders() {
  return reminderList
    .filter(r => !r.fired)
    .sort((a, b) => a.triggerAt - b.triggerAt);
}

function addReminder({ text, triggerAt, source = 'voice' }) {
  const cleanText = String(text || '定时提醒').trim().slice(0, 80) || '定时提醒';
  const ts = Number(triggerAt);
  if (!Number.isFinite(ts) || ts < Date.now() + 2000) {
    return { ok: false, msg: '提醒时间必须在当前时间之后' };
  }
  const item = {
    id: 'rem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    text: cleanText,
    triggerAt: Math.round(ts),
    createdAt: Date.now(),
    fired: false,
    source: String(source || 'voice').slice(0, 16)
  };
  reminderList.push(item);
  saveReminders();
  return { ok: true, item };
}

function deleteReminderById(id) {
  const target = String(id || '').trim();
  const before = reminderList.length;
  reminderList = reminderList.filter(r => r.id !== target);
  if (reminderList.length !== before) {
    saveReminders();
    return { ok: true, removed: before - reminderList.length };
  }
  return { ok: false, removed: 0, msg: '未找到该提醒' };
}

function cancelRemindersByKeyword(kw) {
  const k = String(kw || '').trim().toLowerCase();
  const active = getActiveReminders();
  if (!active.length) return { ok: false, removed: 0, msg: '目前没有待触发的提醒哦。' };
  if (!k || k === 'all' || k === '全部' || k === '所有') {
    const count = active.length;
    reminderList = reminderList.filter(r => r.fired);
    saveReminders();
    return { ok: true, removed: count, msg: `已取消全部 ${count} 个定时提醒。` };
  }
  const matched = active.filter(r => r.text.toLowerCase().includes(k));
  if (!matched.length) return { ok: false, removed: 0, msg: `没有找到包含「${kw}」的提醒。` };
  const ids = new Set(matched.map(r => r.id));
  reminderList = reminderList.filter(r => !ids.has(r.id));
  saveReminders();
  return { ok: true, removed: matched.length, msg: `已取消 ${matched.length} 个关于「${matched[0].text}」的提醒。` };
}

function parseReminderActionSpec(specStr) {
  const raw = String(specStr || '').trim();
  const sep = raw.indexOf('|');
  const timeSpec = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
  const text = (sep >= 0 ? raw.slice(sep + 1) : '定时提醒').trim() || '定时提醒';
  const now = Date.now();

  const mRel = timeSpec.match(/^\+?\s*(\d{1,5})\s*(s|sec|秒|m|min|分|h|hr|时|小时)$/i);
  if (mRel) {
    const n = parseInt(mRel[1], 10);
    const u = mRel[2].toLowerCase();
    const mul = (u.startsWith('h') || u === '时' || u === '小时') ? 3600000
      : ((u.startsWith('m') || u === '分') ? 60000 : 1000);
    return { triggerAt: now + n * mul, text };
  }
  const mFull = timeSpec.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (mFull) {
    const d = new Date(
      parseInt(mFull[1], 10), parseInt(mFull[2], 10) - 1, parseInt(mFull[3], 10),
      parseInt(mFull[4], 10), parseInt(mFull[5], 10), parseInt(mFull[6] || '0', 10), 0
    );
    return { triggerAt: d.getTime(), text };
  }
  const mHm = timeSpec.match(/^(\d{1,2}):(\d{2})$/);
  if (mHm) {
    const h = parseInt(mHm[1], 10);
    const m = parseInt(mHm[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      const d = new Date();
      d.setHours(h, m, 0, 0);
      if (d.getTime() <= now + 3000) d.setDate(d.getDate() + 1);
      return { triggerAt: d.getTime(), text };
    }
  }
  return null;
}

function checkDueReminders() {
  const now = Date.now();
  let changed = false;
  for (const rem of reminderList) {
    if (!rem.fired && now >= rem.triggerAt) {
      rem.fired = true;
      rem.firedAt = now;
      changed = true;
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
  }
  if (changed) saveReminders();
}

// ==================== PC 媒体自动暂避（Auto-Ducking） ====================
const pcMediaDuckState = {
  active: false,
  startedAt: 0,
  safetyTimer: null
};

async function beginPcMediaDuck() {
  const prefs = normalizeVoicePrefs(appConfig.voice);
  if (!prefs.autoDuckPcMedia || !pcState.online || !appConfig.pcNode.baseUrl) {
    return { ok: true, ducked: false, reason: !prefs.autoDuckPcMedia ? 'disabled' : 'pc-offline' };
  }
  if (pcMediaDuckState.active) {
    return { ok: true, ducked: true, already: true };
  }
  try {
    let media = pcState.status && pcState.status.media;
    // 若缓存状态超过 1.8 秒，快速向 PC 实时确认当前是否正在播放
    if (!media || (Date.now() - pcState.lastSeenAt) > 1800) {
      const fresh = await fetchJsonWithTimeout(appConfig.pcNode.baseUrl + '/api/status', 850, getPcHeaders());
      if (fresh && fresh.host) {
        pcState.status = fresh;
        pcState.lastSeenAt = Date.now();
        media = fresh.media;
      }
    }
    if (media && media.active && media.playing) {
      const r = await proxyPcJson('/api/action', 'POST', { action: 'media-playpause' }, 1500);
      if (r.ok) {
        pcMediaDuckState.active = true;
        pcMediaDuckState.startedAt = Date.now();
        clearTimeout(pcMediaDuckState.safetyTimer);
        pcMediaDuckState.safetyTimer = setTimeout(() => {
          pcMediaDuckState.active = false;
        }, 65000);
        return { ok: true, ducked: true, title: media.title || '' };
      }
    }
  } catch (_) {}
  return { ok: true, ducked: false, reason: 'not-playing' };
}

async function endPcMediaDuck(reason = 'done') {
  if (!pcMediaDuckState.active) return { ok: true, restored: false };
  const elapsed = Date.now() - pcMediaDuckState.startedAt;
  pcMediaDuckState.active = false;
  clearTimeout(pcMediaDuckState.safetyTimer);
  pcMediaDuckState.safetyTimer = null;
  if (!pcState.online || !appConfig.pcNode.baseUrl) return { ok: true, restored: false };
  try {
    // 若唤醒后极短时间内就结束/打断，稍等 Windows SMTC 状态回传，防止误判为未暂停
    if (elapsed < 1000) {
      await new Promise(r => setTimeout(r, Math.max(250, 1000 - elapsed)));
    }
    // 恢复前二次确认当前 PC 仍处于暂停状态，绝不误把已在播放的媒体按暂停
    const fresh = await fetchJsonWithTimeout(appConfig.pcNode.baseUrl + '/api/status', 1100, getPcHeaders());
    if (fresh && fresh.host) {
      pcState.status = fresh;
      pcState.lastSeenAt = Date.now();
    }
    const media = pcState.status && pcState.status.media;
    if (media && media.active && !media.playing) {
      const r = await proxyPcJson('/api/action', 'POST', { action: 'media-playpause' }, 1500);
      return { ok: !!r.ok, restored: !!r.ok, reason };
    }
  } catch (_) {}
  return { ok: true, restored: false, reason };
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
    computeSource: String(patch.computeSource || getComputeRouteInfo().activeRoute).slice(0, 40),
    speaker: nextSpeaker,
    updatedAt: Date.now()
  };
  broadcastVoiceSse(voiceState);
  clearTimeout(voiceAutoClearTimer);
  if (nextState !== 'idle') {
    const ttl = nextState === 'speaking' ? 14000 : 25000;
    voiceAutoClearTimer = setTimeout(() => {
      voiceState.state = 'idle';
      voiceState.speaker = null;
      voiceState.updatedAt = Date.now();
      broadcastVoiceSse(voiceState);
    }, ttl);
  }
  return voiceState;
}

// ==================== 24h 本地天气引擎（独立于 PC） ====================
let localWeather = null;
try {
  if (fs.existsSync(WEATHER_CACHE_FILE)) {
    const cachedW = JSON.parse(fs.readFileSync(WEATHER_CACHE_FILE, 'utf8'));
    if (cachedW && typeof cachedW.tempC === 'number') localWeather = cachedW;
  }
} catch (_) {}

async function fetchJsonWithTimeout(url, timeoutMs = 8000, extraHeaders = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: c.signal,
      headers: { 'User-Agent': 'DeskCore/1.0', ...extraHeaders }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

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
        saveConfig(appConfig);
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

function getCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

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

// ==================== PC 无线算力坞心跳探测 & 热挂载 ====================
const pcState = {
  online: false,
  latencyMs: null,
  lastSeenAt: 0,
  lastError: '',
  wakingUntil: 0,
  status: null,
  aiServiceOnline: false,
  lastAiProbeAt: 0
};

function getPcHeaders() {
  const h = { 'User-Agent': 'DeskCore/1.0' };
  if (appConfig.pcNode && appConfig.pcNode.token) {
    h['X-DeskHub-Token'] = appConfig.pcNode.token;
  }
  return h;
}

async function probePcAiService() {
  const url = appConfig.pcNode && appConfig.pcNode.computeUrl;
  if (!url || !pcState.online) {
    pcState.aiServiceOnline = false;
    return;
  }
  const now = Date.now();
  if (now - pcState.lastAiProbeAt < 15000) return;
  pcState.lastAiProbeAt = now;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 1200);
  try {
    // 兼容 Ollama (/api/tags) 或通用 HTTP 健康探测
    const target = /\/(api|health)/i.test(url) ? url : (url + '/api/tags');
    const r = await fetch(target, { signal: c.signal });
    pcState.aiServiceOnline = r.ok;
  } catch (_) {
    pcState.aiServiceOnline = false;
  } finally {
    clearTimeout(t);
  }
}

let pcPollTimer = null;
async function pollPcNodeOnce() {
  const nodeCfg = appConfig.pcNode;
  if (!nodeCfg || !nodeCfg.enabled || !nodeCfg.baseUrl) {
    pcState.online = false;
    pcState.status = null;
    pcState.aiServiceOnline = false;
    return;
  }
  const t0 = Date.now();
  try {
    const data = await fetchJsonWithTimeout(nodeCfg.baseUrl + '/api/status', 2600, getPcHeaders());
    if (data && data.host) {
      const wasOffline = !pcState.online;
      pcState.online = true;
      pcState.latencyMs = Date.now() - t0;
      pcState.lastSeenAt = Date.now();
      pcState.lastError = '';
      pcState.wakingUntil = 0;
      pcState.status = data;

      // 同步拉取 PC 端通知流（Windows Toast / 桌面通知）
      const latestPcId = data.notifyMeta && data.notifyMeta.latestId ? String(data.notifyMeta.latestId) : '';
      if (wasOffline || (latestPcId && latestPcId !== lastPcNotifyId)) {
        lastPcNotifyId = latestPcId;
        try {
          const nr = await fetchJsonWithTimeout(nodeCfg.baseUrl + '/api/notifications', 2600, getPcHeaders());
          if (nr && Array.isArray(nr.items)) {
            pcNotifications = nr.items.map(item => ({ ...item, id: 'pc-' + item.id }));
          }
        } catch (_) {}
      }
      probePcAiService();
      return;
    }
    throw new Error('Invalid PC status payload');
  } catch (err) {
    pcState.online = false;
    pcState.latencyMs = null;
    pcState.lastError = err && err.message ? err.message : 'unreachable';
    pcState.aiServiceOnline = false;
  }
}

function schedulePcPoll() {
  clearTimeout(pcPollTimer);
  const now = Date.now();
  const waking = pcState.wakingUntil > now;
  const delay = waking ? 2000 : (pcState.online ? 3000 : 8000);
  pcPollTimer = setTimeout(async () => {
    await pollPcNodeOnce();
    schedulePcPoll();
  }, delay);
}

function getComputeRouteInfo() {
  const ai = appConfig.aiRouter || {};
  const goConfigured = !!String(ai.opencodeGoApiKey || '').trim();
  const cloudConfigured = goConfigured || !!(ai.cloudApiBase && ai.cloudApiKey);
  const pcGpuName = (pcState.online && pcState.status && pcState.status.host && pcState.status.host.gpu && pcState.status.host.gpu.name)
    ? pcState.status.host.gpu.name : null;

  let activeRoute = 'edge-only';
  let labelZh = '边缘自治';
  let labelEn = 'Edge Only';

  if (pcState.online && ai.preferPcCompute && pcState.aiServiceOnline && ai.pcAiModel) {
    activeRoute = 'pc-gpu-ai';
    labelZh = pcGpuName ? `${pcGpuName} AI 在线` : '主机本地 AI';
    labelEn = pcGpuName ? `${pcGpuName} AI Ready` : 'PC Local AI';
  } else if (ai.provider === 'opencode-go' && goConfigured) {
    activeRoute = 'opencode-go';
    const shortGo = (ai.opencodeGoModel || 'deepseek-v4.1-flash').split('/').pop();
    labelZh = `Go · ${shortGo}`;
    labelEn = `Go · ${shortGo}`;
  } else if (pcState.online && ai.preferPcCompute) {
    if (pcGpuName) {
      activeRoute = 'pc-docked';
      labelZh = `${pcGpuName} 算力坞`;
      labelEn = `${pcGpuName} Docked`;
    } else {
      activeRoute = 'pc-docked';
      labelZh = '主机算力已挂载';
      labelEn = 'PC Docked';
    }
  } else if (goConfigured && ai.provider !== 'cloud-only') {
    activeRoute = 'opencode-go';
    const shortGo = (ai.opencodeGoModel || 'deepseek-v4.1-flash').split('/').pop();
    labelZh = `Go · ${shortGo}`;
    labelEn = `Go · ${shortGo}`;
  } else if (ai.provider !== 'cloud-only') {
    activeRoute = 'opencode';
    const shortOc = (ai.opencodeModel || 'opencode').split('/').pop();
    labelZh = `OpenCode · ${shortOc}`;
    labelEn = `OpenCode · ${shortOc}`;
  } else if (cloudConfigured) {
    activeRoute = 'cloud';
    labelZh = ai.cloudModel ? `云端 · ${ai.cloudModel}` : '云端 AI 待命';
    labelEn = ai.cloudModel ? `Cloud · ${ai.cloudModel}` : 'Cloud AI Ready';
  } else {
    activeRoute = 'edge-only';
    labelZh = '独立自治中';
    labelEn = 'Autonomous';
  }

  return {
    activeRoute,
    labelZh,
    labelEn,
    gpuName: pcGpuName,
    pcAiServiceOnline: pcState.aiServiceOnline,
    goConfigured,
    cloudConfigured,
    voiceprintPolicy: ai.voiceprintPolicy || 'tiered',
    preferPcCompute: ai.preferPcCompute !== false
  };
}

// ==================== 构造统一对外 /api/status ====================
let localClipboardCache = '';

function buildUnifiedStatus() {
  const pc = pcState.online && pcState.status ? pcState.status : null;
  const mergedNotifies = getMergedNotifications();
  const sensors = getSensorsSummary();
  const compute = getComputeRouteInfo();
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
      reminders: getActiveReminders().slice(0, 12),
      pcMediaDucked: pcMediaDuckState.active,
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

async function proxyPcJson(endpoint, method = 'GET', bodyObj = null, timeoutMs = 4500) {
  if (!pcState.online || !appConfig.pcNode.baseUrl) {
    return { ok: false, offline: true, msg: '主力主机当前离线，请先点击「⚡ 一键开机」唤醒' };
  }
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const opts = {
      method,
      signal: c.signal,
      headers: { ...getPcHeaders() }
    };
    if (bodyObj !== null && method !== 'GET') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(bodyObj);
    }
    const r = await fetch(appConfig.pcNode.baseUrl + endpoint, opts);
    const data = await r.json().catch(() => ({ ok: r.ok }));
    return { status: r.status, ...data };
  } catch (err) {
    return { ok: false, msg: '连接主机节点失败：' + (err && err.message) };
  } finally {
    clearTimeout(t);
  }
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
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.0' },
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
    saveConfig(appConfig);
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
    saveConfig(appConfig);
    pollPcNodeOnce();
    return sendJson(res, 200, { ok: true, msg: '中枢节点与 AI 配置已保存并立即生效' });
  }

  // 语音高级交互偏好同步（连续追问、短时记忆、唤醒自动暂避电脑媒体）
  if (urlPath === '/api/voice/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, voice: normalizeVoicePrefs(appConfig.voice), memory: assistant.getMemoryStats() });
  }
  if (urlPath === '/api/voice/config' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, ...(body.voice || body) });
    saveConfig(appConfig);
    return sendJson(res, 200, { ok: true, voice: appConfig.voice, msg: '语音交互偏好已保存并同步' });
  }
  if (urlPath === '/api/voice/memory/clear' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    assistant.clearConversationMemory();
    return sendJson(res, 200, { ok: true, msg: '短时对话记忆已清空' });
  }

  // PC 媒体自动暂避（Auto-Ducking：唤醒时自动暂停正在播放的电脑音视频，说完自动恢复）
  if (urlPath === '/api/voice/duck' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const act = String((body && body.action) || '').trim().toLowerCase();
    if (act === 'begin' || act === 'pause') {
      const r = await beginPcMediaDuck();
      return sendJson(res, 200, r);
    }
    const r = await endPcMediaDuck((body && body.reason) || 'voice-done');
    return sendJson(res, 200, r);
  }

  // 24h 定时提醒 / 闹钟接口
  if (urlPath === '/api/reminders' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, items: getActiveReminders() });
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
    const r = addReminder({ text: body.text || '定时提醒', triggerAt, source: body.source || 'web' });
    return sendJson(res, r.ok ? 200 : 400, r.ok ? { ...r, msg: '定时提醒已创建' } : r);
  }
  if (urlPath === '/api/reminders/delete' && req.method === 'POST') {
    if (!isRequestAuthorized(req, parsedUrl)) return sendJson(res, 401, { ok: false, authError: true, msg: '访问口令无效' });
    const body = await readJsonBody(req);
    const r = deleteReminderById(body.id);
    return sendJson(res, r.ok ? 200 : 404, r.ok ? { ...r, msg: '提醒已取消' } : r);
  }

  // 拉取 OpenCode Go 官方实时对话模型目录（若已填 Key 则精准拉取当前账户已开通的模型）
  if (urlPath === '/api/ai/opencode-go/models' && req.method === 'GET') {
    const force = parsedUrl.searchParams.get('refresh') === '1';
    const data = await assistant.fetchOpenCodeGoModels(force, appConfig.aiRouter.opencodeGoApiKey);
    return sendJson(res, 200, data);
  }

  // 双向同步声纹策略（Desk Voice APK 与网页设置共用同一份策略）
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
    saveConfig(appConfig);
    return sendJson(res, 200, { ok: true, policy: p, msg: '声纹安全策略已同步更新' });
  }

  // 微软 Edge 神经语音音色清单、配置同步与实时 MP3 合成接口（Desk Voice App 与网页端共用）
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
    saveConfig(appConfig);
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
        'Cache-Control': 'no-store'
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
      pcState.wakingUntil = Date.now() + 90000;
      schedulePcPoll();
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

  // AI 语音助手毫秒级 SSE 实时状态流（唤醒后 <50ms 触发前端流光与浮窗，待机零轮询开销）
  if (urlPath === '/api/voice/stream' && req.method === 'GET') {
    if (parsedUrl.searchParams.get('role') === 'ui') lastUiSeenAt = Date.now();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: voice\ndata: ${JSON.stringify({ voice: voiceState, compute: getComputeRouteInfo() })}\n\n`);
    voiceSseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      voiceSseClients.delete(res);
    });
    return;
  }

  // AI 语音助手状态总线（供 Desk Voice 离线唤醒 APK / ESP32 小智推送实时聆听与回复状态）
  if (urlPath === '/api/voice/state' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, voice: voiceState, compute: getComputeRouteInfo() });
  }
  if (urlPath === '/api/voice/state' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const vs = updateVoiceState(body);
    return sendJson(res, 200, { ok: true, voice: vs });
  }

  // 一键打断 / 退出当前 AI 语音交互（实时广播 cancel 事件通知 Desk Voice 秒掐播报并收起浮窗）
  if (urlPath === '/api/voice/cancel' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const seq = broadcastVoiceCancel((body && body.reason) || 'ui');
    return sendJson(res, 200, { ok: true, seq, msg: '已打断并退出语音助手' });
  }

  // 测试 AI 引擎连通性（支持携带刚填写但尚未保存的临时 Key/模型立即验证）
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

  // 双轨 AI 语音指令处理入口（声纹校验 + 本地快车道秒控 + OpenCode Go / OpenCode / PC 算力坞 / 云端 API）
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
      getReminders: () => getActiveReminders(),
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
            pcState.wakingUntil = Date.now() + 90000;
            schedulePcPoll();
            return { ok: true, msg: '已发送 WOL 魔术包' };
          } catch (e) {
            return { ok: false, msg: e.message };
          }
        }
        if (a === 'media-pause') {
          // 若当前 PC 媒体已因唤醒 Auto-Duck 而暂停，直接取消自动恢复即可，避免误把已暂停媒体重新播放
          if (pcMediaDuckState.active) {
            pcMediaDuckState.active = false;
            clearTimeout(pcMediaDuckState.safetyTimer);
            return { ok: true, msg: '媒体已保持暂停' };
          }
          if (pcState.online && pcState.status && pcState.status.media && !pcState.status.media.playing) {
            return { ok: true, msg: '当前媒体已经是暂停状态' };
          }
          return await proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
        }
        if (a === 'media-resume') {
          if (pcMediaDuckState.active) {
            pcMediaDuckState.active = false;
            clearTimeout(pcMediaDuckState.safetyTimer);
          }
          if (pcState.online && pcState.status && pcState.status.media && pcState.status.media.playing) {
            return { ok: true, msg: '媒体正在播放中' };
          }
          return await proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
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
          return addReminder({ text, triggerAt: ts, source: 'voice' });
        }
        if (a.startsWith('remind:')) {
          const parsed = parseReminderActionSpec(a.slice(7));
          if (!parsed) return { ok: false, msg: '未能解析提醒时间格式' };
          return addReminder({ text: parsed.text, triggerAt: parsed.triggerAt, source: 'ai' });
        }
        if (a.startsWith('remind-cancel:')) {
          return cancelRemindersByKeyword(a.slice(14));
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
        if (a.startsWith('note:')) {
          const noteLine = a.slice(5).trim();
          if (noteLine) {
            const prev = readNotes();
            const tsStr = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
            const nextText = prev.text ? `${prev.text.trimEnd()}\n[${tsStr}] ${noteLine}` : `[${tsStr}] ${noteLine}`;
            writeNotes(nextText);
            return { ok: true, msg: '已追加到本地便签' };
          }
          return { ok: false, msg: '便签内容为空' };
        }
        if (a === 'clear-notify') {
          notifyStore.clearedBefore = Date.now();
          notifyStore.custom = [];
          pcNotifications = [];
          saveNotifyStore();
          if (pcState.online) proxyPcJson('/api/notifications/clear', 'POST', {}).catch(() => {});
          return { ok: true, msg: '通知已清空' };
        }
        return await proxyPcJson('/api/action', 'POST', { action: a });
      }
    });
    return sendJson(res, 200, result);
  }

  // 独立天气城市切换
  if (urlPath === '/api/weather/city' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (body.auto) {
      appConfig.weather = { auto: true, city: '', lat: null, lon: null };
      saveConfig(appConfig);
      await sampleWeather(true);
      return sendJson(res, 200, { ok: true, msg: '已切换为自动定位：' + (localWeather ? localWeather.city : '本地'), weather: localWeather });
    }
    const cityName = String(body.city || '').trim();
    if (!cityName) return sendJson(res, 400, { ok: false, msg: '请输入城市名称' });
    try {
      const loc = await geocodeCity(cityName);
      if (!loc) return sendJson(res, 404, { ok: false, msg: '未找到城市：' + cityName });
      appConfig.weather = { auto: false, city: loc.city, lat: loc.lat, lon: loc.lon };
      saveConfig(appConfig);
      await sampleWeather(false);
      return sendJson(res, 200, { ok: true, msg: '天气城市已切换为 ' + loc.city, weather: localWeather });
    } catch (_) {
      return sendJson(res, 500, { ok: false, msg: '天气服务暂时不可用' });
    }
  }

  // 媒体封面透明代理（从在线的 PC Node 拉取）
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
        headers: getPcHeaders()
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
    if (pcState.online) proxyPcJson('/api/notifications/clear', 'POST', {}).catch(() => {});
    return sendJson(res, 200, { ok: true, msg: '通知列表已清空' });
  }
  if (urlPath === '/api/notify' && (req.method === 'POST' || req.method === 'GET')) {
    let payload = {};
    if (req.method === 'POST') payload = await readJsonBody(req);
    else for (const [k, v] of parsedUrl.searchParams.entries()) payload[k] = v;
    const item = addLocalNotification(payload);
    return sendJson(res, 200, { ok: true, item });
  }

  // 剪贴板（PC 在线时双向代理至 Windows 剪贴板；PC 离线时使用中枢本地缓存）
  if (urlPath === '/api/clipboard' && req.method === 'GET') {
    if (pcState.online) {
      const r = await proxyPcJson('/api/clipboard', 'GET');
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
      const r = await proxyPcJson('/api/clipboard', 'POST', { text: localClipboardCache });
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

  // 快捷操作（本机中枢动作 + 代理 PC 动作）
  if (urlPath === '/api/action' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const act = String(body.action || '');
    if (act === 'refresh-all') {
      sampleEdgeTelemetry();
      await Promise.all([pollPcNodeOnce(), sampleWeather(false)]);
      return sendJson(res, 200, { ok: true, msg: pcState.online ? '已刷新中枢与主机状态' : '已刷新中枢独立状态' });
    }
    if (act === 'wol-pc') {
      try {
        await wol.sendWakeOnLan(appConfig.pcNode.mac, { broadcast: appConfig.pcNode.broadcast });
        pcState.wakingUntil = Date.now() + 90000;
        schedulePcPoll();
        return sendJson(res, 200, { ok: true, msg: `⚡ 已向 ${appConfig.pcNode.name} 发送魔术包，等待开机…` });
      } catch (e) {
        return sendJson(res, 500, { ok: false, msg: 'WOL 发送失败：' + e.message });
      }
    }
    if (act === 'demo-voice') {
      const route = getComputeRouteInfo();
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
    const pr = await proxyPcJson('/api/action', 'POST', { action: act });
    return sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
  }

  // 自定义快捷宏（Webhook 由中枢 24h 直接执行；PC 快捷键/软件代理至主机）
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
    const pr = await proxyPcJson('/api/custom-action', 'POST', { id });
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
setInterval(checkDueReminders, 1000);
sampleWeather(false).then(ok => {
  if (!ok) setTimeout(() => sampleWeather(false), 15000);
});
setInterval(() => sampleWeather(false), 15 * 60 * 1000);
pollPcNodeOnce().then(() => schedulePcPoll());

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
