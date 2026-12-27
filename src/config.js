// =========================================================================
// Desk Core · 配置规范化、持久化与访问安全校验模块 (src/config.js)
// =========================================================================

'use strict';

const fs = require('fs');
const edgeTts = require('../edge-tts');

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
    // 默认关闭，避免唤醒语音助手时打断正在播放的电脑音乐；用户可在设置中按需开启
    autoDuckPcMedia: false
  },
  ui: DEFAULT_UI_CONFIG
};

// 仅放行本机、常见局域网私网与 Tailscale (100.64.0.0/10)
function isAllowedIP(rawIp) {
  if (!rawIp) return false;
  const ip = String(rawIp).replace(/^::ffff:/, '');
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

function isRequestAuthorized(req, parsedUrl, tokenOverride) {
  const token = tokenOverride !== undefined ? String(tokenOverride || '').trim() : getAuthToken();
  if (!token) return true;
  const h = String((req && req.headers && (req.headers['x-deskhub-token'] || req.headers['authorization'])) || '')
    .replace(/^Bearer\s+/i, '').trim();
  const q = parsedUrl && parsedUrl.searchParams ? String(parsedUrl.searchParams.get('token') || '').trim() : '';
  return h === token || q === token;
}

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
    const type = ['webhook', 'key', 'app', 'url', 'pc-url'].includes(raw.type) ? raw.type : 'webhook';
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
    autoDuckPcMedia: src.autoDuckPcMedia === true
  };
}

function maskSecret(s) {
  const v = String(s || '').trim();
  if (!v) return '';
  if (v.length <= 8) return '****';
  return v.slice(0, 4) + '••••' + v.slice(-4);
}

function saveConfig(filePath, cfg) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_) {}
}

function loadConfig(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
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
  saveConfig(filePath, init);
  return init;
}

module.exports = {
  DEFAULT_UI_CONFIG,
  DEFAULT_CORE_CONFIG,
  isAllowedIP,
  getAuthToken,
  isRequestAuthorized,
  normalizeServiceMode,
  normalizeCustomActions,
  normalizeUiConfig,
  normalizePcNode,
  normalizeAiRouter,
  normalizeTtsConfig,
  normalizeVoicePrefs,
  maskSecret,
  loadConfig,
  saveConfig
};
