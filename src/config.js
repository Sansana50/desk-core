// =========================================================================
// Desk Core · 配置规范化、持久化与访问安全校验模块 (src/config.js)
// =========================================================================

'use strict';

const fs = require('fs');
const edgeTts = require('../edge-tts');
const {
  isLoopbackIP,
  isAllowedIP,
  timingSafeTokenMatch,
  isTokenExplicitlyDisabled,
  generateRandomAuthToken,
  writeAuthTokenFileSync,
  createAuthTokenManager,
  isLoopbackHostHeader,
  isSafeLoopbackOrigin,
  isSafeLoopbackBypass,
  isLoopbackTokenRequired,
  isRequestAuthorized: baseIsRequestAuthorized,
  createRateLimiter,
  createConcurrencyLimiter,
  buildPairingUrl,
  validateExternalHttpUrl,
  isSafeAppTarget,
  guardCustomActionsWrite,
  writeJsonAtomicSync,
  readJsonBodyResult,
  readBodyOrReject,
  readJsonBody
} = require('./security');
const {
  DEFAULT_UI_CONFIG: BASE_UI_CONFIG,
  DEFAULT_EXTENSIONS,
  normalizeServiceMode,
  normalizeLunarMode,
  normalizeCustomActions,
  normalizeCustomWidgets,
  normalizeUiConfig: baseNormalizeUiConfig,
  normalizeExtensions
} = require('./config-schema');

const DEFAULT_UI_CONFIG = {
  ...BASE_UI_CONFIG,
  title: '桌面中枢'
};

const DEFAULT_CORE_CONFIG = {
  weather: { auto: true, city: '', lat: null, lon: null },
  pcNode: {
    enabled: false,
    name: 'My-PC',
    baseUrl: '',
    mac: '',
    broadcast: '255.255.255.255',
    token: '',
    computeUrl: '',
    wakeServiceUrl: ''
  },
  aiRouter: {
    provider: 'cloud',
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
    edgePitch: '+0Hz',
    openaiBaseUrl: '',
    openaiApiKey: '',
    openaiModel: 'tts-1',
    openaiVoice: 'alloy'
  },
  voice: {
    memoryEnabled: true,
    followUpEnabled: true,
    followUpSec: 5,
    autoDuckPcMedia: false,
    knownEnrolledCount: 0
  },
  sensorAutomation: {
    wakeOnPresence: true,
    standbyOnLeaveSec: 0
  },
  // 全新安装默认面保持克制：保留 voice（支撑 L1 浏览器播报/审批与 MCP），
  // 硬件/手环/Muse 等个人拓展默认关闭，避免新用户首启满屏探活噪音；存量 core-config.json 保持原样。
  extensions: {
    voice: true,
    esp32: false,
    miHealth: false,
    lifeMemory: false
  },
  ui: DEFAULT_UI_CONFIG
};

function getAuthToken() {
  const keys = ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN'];
  for (const k of keys) {
    const raw = String(process.env[k] || '').trim();
    if (!raw) continue;
    return isTokenExplicitlyDisabled(raw) ? '' : raw;
  }
  return '';
}

function isRequestAuthorized(req, parsedUrl, tokenOverride, options) {
  const token = tokenOverride !== undefined ? String(tokenOverride || '').trim() : getAuthToken();
  return baseIsRequestAuthorized(req, parsedUrl, token, options);
}

function normalizeUiConfig(raw) {
  return baseNormalizeUiConfig(raw, DEFAULT_UI_CONFIG.title);
}

function normalizePcNode(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_CORE_CONFIG.pcNode;
  const baseUrl = String(src.baseUrl !== undefined ? src.baseUrl : d.baseUrl).trim().replace(/\/+$/, '').slice(0, 200);
  const enabled = src.enabled !== undefined ? (src.enabled === true) : !!baseUrl;
  return {
    enabled,
    name: String(src.name || d.name).trim().slice(0, 40) || d.name,
    baseUrl,
    mac: String(src.mac || d.mac).trim().toUpperCase().slice(0, 32),
    broadcast: String(src.broadcast || d.broadcast).trim().slice(0, 32) || '255.255.255.255',
    token: String(src.token || '').trim().slice(0, 128),
    computeUrl: String(src.computeUrl !== undefined ? src.computeUrl : d.computeUrl).trim().replace(/\/+$/, ''),
    wakeServiceUrl: String(src.wakeServiceUrl !== undefined ? src.wakeServiceUrl : d.wakeServiceUrl).trim().replace(/\/+$/, '').slice(0, 200)
  };
}

function normalizeAiRouter(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validProviders = new Set(['opencode-go', 'opencode', 'cloud', 'cloud-only']);
  const validPolicies = new Set(['tiered', 'strict', 'identify']);
  return {
    provider: validProviders.has(src.provider) ? src.provider : 'cloud',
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

function normalizeTtsConfig(raw, prev = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const old = prev && typeof prev === 'object' ? prev : {};
  const validProviders = new Set(['edge', 'openai', 'offline']);
  const validVoiceIds = new Set(edgeTts.EDGE_VOICES.map(v => v.id));
  const rateRaw = String(src.edgeRate || old.edgeRate || '+5%').trim();
  const rateOk = /^[+-]?\d{1,2}%$/.test(rateRaw) ? rateRaw : '+5%';
  const pitchRaw = String(src.edgePitch || old.edgePitch || '+0Hz').trim();
  const pitchOk = /^[+-]?\d{1,2}Hz$/.test(pitchRaw) ? pitchRaw : '+0Hz';
  const voiceRaw = String(src.edgeVoice || old.edgeVoice || 'zh-CN-XiaoxiaoNeural').trim();
  const openaiBaseUrl = String(src.openaiBaseUrl !== undefined ? src.openaiBaseUrl : (old.openaiBaseUrl || '')).trim().slice(0, 240);
  let openaiApiKey = String(old.openaiApiKey || '').trim();
  if (src.clearOpenaiApiKey === true) {
    openaiApiKey = '';
  } else if (typeof src.openaiApiKey === 'string' && src.openaiApiKey.trim()) {
    openaiApiKey = src.openaiApiKey.trim().slice(0, 240);
  }
  const openaiModel = String(src.openaiModel !== undefined ? src.openaiModel : (old.openaiModel || 'tts-1')).trim().slice(0, 64) || 'tts-1';
  const openaiVoice = String(src.openaiVoice !== undefined ? src.openaiVoice : (old.openaiVoice || 'alloy')).trim().slice(0, 64) || 'alloy';
  return {
    provider: validProviders.has(src.provider) ? src.provider : (validProviders.has(old.provider) ? old.provider : 'edge'),
    edgeVoice: validVoiceIds.has(voiceRaw) ? voiceRaw : 'zh-CN-XiaoxiaoNeural',
    edgeRate: rateOk,
    edgePitch: pitchOk,
    openaiBaseUrl,
    openaiApiKey,
    openaiModel,
    openaiVoice
  };
}

function sanitizeTtsConfigForPublic(raw) {
  const cfg = normalizeTtsConfig(raw);
  return {
    provider: cfg.provider,
    edgeVoice: cfg.edgeVoice,
    edgeRate: cfg.edgeRate,
    edgePitch: cfg.edgePitch,
    openaiBaseUrl: cfg.openaiBaseUrl,
    openaiModel: cfg.openaiModel,
    openaiVoice: cfg.openaiVoice,
    hasOpenaiApiKey: !!cfg.openaiApiKey,
    openaiApiKeyMasked: maskSecret(cfg.openaiApiKey)
  };
}

function normalizeVoicePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sec = parseInt(src.followUpSec, 10);
  const enrolled = parseInt(src.knownEnrolledCount, 10);
  return {
    memoryEnabled: src.memoryEnabled !== false,
    followUpEnabled: src.followUpEnabled !== false,
    followUpSec: Number.isFinite(sec) ? Math.max(3, Math.min(10, sec)) : 5,
    autoDuckPcMedia: src.autoDuckPcMedia === true,
    knownEnrolledCount: Number.isFinite(enrolled) && enrolled >= 0 ? Math.min(50, enrolled) : 0
  };
}

function normalizeSensorAutomation(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const leave = parseInt(src.standbyOnLeaveSec, 10);
  return {
    wakeOnPresence: src.wakeOnPresence !== false,
    standbyOnLeaveSec: Number.isFinite(leave) && leave > 0 ? Math.max(15, Math.min(3600, leave)) : 0
  };
}

function maskSecret(s) {
  const v = String(s || '').trim();
  if (!v) return '';
  if (v.length <= 8) return '****';
  return v.slice(0, 4) + '••••' + v.slice(-4);
}

function saveConfig(filePath, cfg) {
  writeJsonAtomicSync(filePath, cfg);
}

let lastConfigLoadStatus = { corrupt: false, backupPath: '', error: '' };

function getLastConfigLoadStatus() {
  return { ...lastConfigLoadStatus };
}

function loadConfig(filePath) {
  let corruptDetected = false;
  lastConfigLoadStatus = { corrupt: false, backupPath: '', error: '' };
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        weather: parsed.weather || { ...DEFAULT_CORE_CONFIG.weather },
        pcNode: normalizePcNode(parsed.pcNode),
        aiRouter: normalizeAiRouter(parsed.aiRouter),
        tts: normalizeTtsConfig(parsed.tts),
        voice: normalizeVoicePrefs(parsed.voice),
        sensorAutomation: normalizeSensorAutomation(parsed.sensorAutomation),
        extensions: normalizeExtensions(parsed.extensions),
        ui: normalizeUiConfig(parsed.ui)
      };
    }
  } catch (err) {
    corruptDetected = true;
    let backupPath = '';
    try {
      backupPath = `${filePath}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(filePath, backupPath);
      console.error(`[DeskConfig] 配置文件解析失败，已先备份至 ${backupPath} 防数据丢失：${err && err.message}`);
    } catch (_) {
      backupPath = '';
      console.error(`[DeskConfig] 配置文件解析失败：${err && err.message}`);
    }
    lastConfigLoadStatus = { corrupt: true, backupPath, error: String((err && err.message) || 'parse_error') };
  }
  const init = {
    weather: { ...DEFAULT_CORE_CONFIG.weather },
    pcNode: { ...DEFAULT_CORE_CONFIG.pcNode },
    aiRouter: { ...DEFAULT_CORE_CONFIG.aiRouter },
    tts: normalizeTtsConfig(DEFAULT_CORE_CONFIG.tts),
    voice: normalizeVoicePrefs(DEFAULT_CORE_CONFIG.voice),
    sensorAutomation: normalizeSensorAutomation(DEFAULT_CORE_CONFIG.sensorAutomation),
    extensions: normalizeExtensions(DEFAULT_CORE_CONFIG.extensions),
    ui: normalizeUiConfig(DEFAULT_UI_CONFIG)
  };
  // 仅当配置文件不存在时初始化落盘；若原文件损坏则保留原件与 .corrupt.bak 绝不静默覆盖用户 API Key 与配置
  if (!corruptDetected) {
    saveConfig(filePath, init);
  }
  return init;
}

module.exports = {
  DEFAULT_UI_CONFIG,
  DEFAULT_CORE_CONFIG,
  DEFAULT_EXTENSIONS,
  isLoopbackIP,
  isAllowedIP,
  timingSafeTokenMatch,
  isTokenExplicitlyDisabled,
  generateRandomAuthToken,
  writeAuthTokenFileSync,
  createAuthTokenManager,
  isLoopbackHostHeader,
  isSafeLoopbackOrigin,
  isSafeLoopbackBypass,
  isLoopbackTokenRequired,
  getAuthToken,
  isRequestAuthorized,
  createRateLimiter,
  createConcurrencyLimiter,
  buildPairingUrl,
  validateExternalHttpUrl,
  isSafeAppTarget,
  guardCustomActionsWrite,
  writeJsonAtomicSync,
  readJsonBodyResult,
  readBodyOrReject,
  readJsonBody,
  normalizeServiceMode,
  normalizeLunarMode,
  normalizeCustomActions,
  normalizeCustomWidgets,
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
};
