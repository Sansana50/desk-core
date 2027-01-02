// =========================================================================
// Desk Core v2.2.0 — 24 小时独立边缘中枢壳 + PC 无线算力坞 + MCP 物理/浏览器审批总线
// 轻量纯 Node.js 后端装配外壳（零 npm 第三方依赖，支持 Docker / Termux / Linux / Windows / macOS）
//
// 模块分层：
//   - src/security.js       : 私网/Tailscale 白名单、Fail-Closed 鉴权、真网卡自递归与原子 JSON I/O
//   - src/outbound-fetch.js : 连接级 DNS IP Pinning（默认禁回环/禁私网，按调用方显式分权）
//   - src/routes/*.js       : 业务域 HTTP 路由（config / voice / data / action）
//   - src/notifications.js  : 本地 24h 通知中心、OTP 提取、PC 通知合并与便签持久化
//   - src/sensor-manager.js : ESP32-S3 毫米波雷达在场联动与 EC11 物理旋钮审批状态机
//   - src/network-qr.js     : 局域网/Tailscale 地址发现与安全扫码连接页
//   - src/status-builder.js : 本地天气采样、边缘硬件遥测与 /api/status 统一装配
//   - src/voice-bus.js      : 单点 MCP 提问状态机、分角色能力令牌与 16 槽 ui-cmd 环形队列
//   - src/tts-router.js     : Edge + OpenAI 兼容多源容灾 TTS 路由
//   - src/pc-dock.js / src/pc-wake.js : PC 算力坞心跳代理与两阶段智能开机
//   - src/ai/*.js           : 多协议模型传输层 (providers)、声纹权限网关 (actions) 与短时记忆 (memory)
// =========================================================================

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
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
const { createNotificationManager } = require('./src/notifications');
const { createSensorManager } = require('./src/sensor-manager');
const { createNetworkQrHelper } = require('./src/network-qr');
const { createStatusBuilder } = require('./src/status-builder');
const { createCoreRouteHandlers } = require('./src/routes');

const CORE_VERSION = '2.2.0';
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

// ==================== 鉴权与低权限外设口令 ====================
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

// 声明式最小公开 API 白名单（其余全部 /api/* 默认拒绝并要求通过统一鉴权守卫）
const CORE_PUBLIC_API_ROUTES = new Set([
  'GET /api/health',
  'GET /api/network',
  'POST /api/auth/enable'
]);
const MAX_SSE_CLIENTS = 32;
const MAX_VOICE_SSE_CLIENTS = 6;
const MAX_VOICE_ASK_QUEUE = 5;
const ttsRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45 });
const ttsConcurrencyLimiter = createConcurrencyLimiter(2);

let appConfig = loadConfig(CONFIG_FILE);
const initialConfigLoadStatus = getLastConfigLoadStatus();

function isExtEnabled(key) {
  const exts = normalizeExtensions(appConfig.extensions);
  return exts[key] !== false;
}

// ==================== 分权出站 JSON 请求（公网严格禁私网 / PC 联动显式授权局域网） ====================
async function fetchPublicJsonWithTimeout(url, timeoutMs = 8000, extraHeaders = {}) {
  const r = await pinnedFetch(url, {
    method: 'GET',
    timeoutMs,
    selfPort: PORT,
    allowLocalhost: false,
    allowPrivateLan: false,
    maxBytes: 2 * 1024 * 1024,
    headers: { 'User-Agent': 'DeskCore/2.2', ...extraHeaders }
  });
  if (!r.ok) {
    if (typeof r.destroy === 'function') r.destroy();
    throw new Error('HTTP ' + r.status);
  }
  return await r.json();
}

async function fetchPcJsonWithTimeout(url, timeoutMs = 8000, extraHeaders = {}) {
  const r = await pinnedFetch(url, {
    method: 'GET',
    timeoutMs,
    selfPort: PORT,
    allowLocalhost: true,
    allowPrivateLan: true,
    maxBytes: 4 * 1024 * 1024,
    headers: { 'User-Agent': 'DeskCore/2.2', ...extraHeaders }
  });
  if (!r.ok) {
    if (typeof r.destroy === 'function') r.destroy();
    throw new Error('HTTP ' + r.status);
  }
  return await r.json();
}

// ==================== 自定义 JSON 数据小组件引擎（连接级 DNS Pinning + 默认禁回环） ====================
const allowWidgetLoopback = process.env.DESK_ALLOW_WEBHOOK_LOOPBACK === '1';
const widgetFetcher = createWidgetFetcher({
  selfPort: PORT,
  allowLocalhost: allowWidgetLoopback,
  allowPrivateLan: true,
  fetchFn: (url, opts) => pinnedFetch(url, {
    ...opts,
    timeoutMs: 5000,
    selfPort: PORT,
    allowLocalhost: allowWidgetLoopback,
    allowPrivateLan: true,
    maxBytes: 256 * 1024
  })
});
let cachedWidgets = [];

async function refreshWidgets(force = false) {
  const list = (appConfig.ui && Array.isArray(appConfig.ui.customWidgets)) ? appConfig.ui.customWidgets : [];
  if (!list.length) {
    cachedWidgets = [];
    return [];
  }
  cachedWidgets = await widgetFetcher.evaluateWidgets(list, force);
  return cachedWidgets;
}

// ==================== 核心业务子系统装配 ====================
const lifeMemory = createLifeMemoryStore({ filePath: LIFE_MEMORY_FILE, museFeedPath: MUSE_FEED_FILE });
const miHealth = createMiHealthStore({ filePath: MI_HEALTH_FILE });

let pcDock;
let pcState;

const notifyMgr = createNotificationManager({
  notifyFile: NOTIFY_FILE,
  notesFile: NOTES_FILE,
  extractOtpCode,
  writeJsonAtomicSync,
  isPcOnline: () => !!(pcState && pcState.online),
  clearPcNotifications: () => pcDock.proxyPcJson('/api/notifications/clear', 'POST', {})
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

pcDock = createPcDockController({
  getPcNodeConfig: () => appConfig.pcNode,
  getAiRouterConfig: () => appConfig.aiRouter,
  fetchJson: fetchPcJsonWithTimeout,
  selfPort: PORT,
  onPcNotifications: (items) => {
    notifyMgr.setPcNotifications(items);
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
pcState = pcDock.state;

const voiceDuck = createVoiceDuckController({
  isEnabled: () => normalizeVoicePrefs(appConfig.voice).autoDuckPcMedia,
  isPcOnline: () => !!(pcState.online && appConfig.pcNode && appConfig.pcNode.baseUrl),
  getCachedMedia: () => (pcState.status && pcState.status.media) || null,
  getLastSeenAt: () => pcState.lastSeenAt,
  fetchFreshStatus: (ms) => pcDock.fetchFreshStatus(ms),
  sendPlayPause: (ms) => pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' }, ms)
});

const auditLog = createAuditLogStore({ filePath: AUDIT_LOG_FILE, maxEntries: 200 });
const voiceBus = createVoiceBus({
  maxSseClients: MAX_SSE_CLIENTS,
  maxVoiceSseClients: MAX_VOICE_SSE_CLIENTS,
  maxVoiceAskQueue: MAX_VOICE_ASK_QUEUE,
  getComputeRouteInfo: () => pcDock.getComputeRouteInfo(),
  addLocalNotification: (item) => notifyMgr.addLocalNotification(item),
  onVoiceCancelEndDuck: (reason) => voiceDuck.end(reason),
  auditLog
});

const sensorMgr = createSensorManager({
  sensorsFile: SENSORS_FILE,
  isExtEnabled,
  getSensorAutomation: () => normalizeSensorAutomation(appConfig.sensorAutomation),
  writeJsonAtomicSync,
  dispatchUiCommand: (action, payload) => voiceBus.dispatchUiCommand(action, payload),
  broadcastVoiceCancel: (reason) => voiceBus.broadcastVoiceCancel(reason),
  voiceBus,
  settlePendingVoiceAsk: (askId, result) => voiceBus.settlePendingVoiceAsk(askId, result),
  auditLog,
  pcState,
  pcDock
});

const reminders = createReminderStore({
  filePath: REMINDERS_FILE,
  onDue: (rem) => {
    const hm = new Date(rem.triggerAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    notifyMgr.addLocalNotification({
      source: 'AI · 定时提醒',
      title: `⏰ 提醒到点 (${hm})`,
      body: rem.text
    });
    if (isExtEnabled('voice')) {
      voiceBus.broadcastReminderSse(rem);
      voiceBus.updateVoiceState({
        state: 'speaking',
        wakeWord: '⏰ 定时提醒',
        transcript: `到点提醒 (${hm})`,
        reply: `主人，提醒时间到啦：${rem.text}。`,
        computeSource: 'reminder'
      });
    }
  }
});

const netQr = createNetworkQrHelper({ port: PORT, qr, buildPairingUrl });
const statusBuilder = createStatusBuilder({
  CORE_VERSION,
  PORT,
  CONFIG_FILE,
  WEATHER_CACHE_FILE,
  DEFAULT_CORE_CONFIG,
  getAppConfig: () => appConfig,
  saveConfig,
  getAuthToken,
  isExtEnabled,
  normalizeSensorAutomation,
  normalizeExtensions,
  normalizeVoicePrefs,
  writeJsonAtomicSync,
  readEdgeMemory,
  mapWmoWeather,
  resolveAutoLocation,
  fetchPublicJson: fetchPublicJsonWithTimeout,
  getCachedWidgets: () => cachedWidgets,
  getMergedNotifications: () => notifyMgr.getMergedNotifications(),
  getSensorsSummary: () => sensorMgr.getSensorsSummary(),
  getNetworkUrls: (opts) => netQr.getNetworkUrls(opts),
  pcDock,
  pcState,
  voiceBus,
  voiceDuck,
  assistant,
  lifeMemory,
  miHealth,
  reminders
});

let localClipboardCache = '';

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

// ==================== 分域路由模块装配 (src/routes/index.js) ====================
const ROUTE_HANDLERS = createCoreRouteHandlers({
  PORT,
  CONFIG_FILE,
  getAppConfig: () => appConfig,
  saveConfig,
  isExtEnabled,
  isLoopbackIP,
  isSafeLoopbackBypass,
  isLoopbackTokenRequired,
  isRequestAuthorized,
  validateExternalHttpUrl,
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
  notifyMgr,
  sensorMgr,
  statusBuilder,
  geocodeCity,
  fetchPublicJsonWithTimeout,
  syncLifeMemoryWithPc,
  appendSharedLifeMemo,
  syncMiHealthWithPc,
  refreshWidgets,
  getLocalClipboard: () => localClipboardCache,
  setLocalClipboard: (v) => { localClipboardCache = String(v || ''); },
  readBody,
  sendJson
});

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

// ==================== HTTP 服务器（统一安全边界与分发入口） ====================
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
          voiceClients: voiceBus.getConnectedVoiceClientCount(),
          uiClients: voiceBus.getConnectedUiClientCount(),
          lastUiSeenAgoSec: voiceBus.getLastUiSeenAt() > 0 ? Math.max(0, Math.floor((now - voiceBus.getLastUiSeenAt()) / 1000)) : -1,
          uptimeSec: Math.floor(process.uptime())
        });
      }

      if (urlPath === '/api/network' && req.method === 'GET') {
        const canEmbedTok = !authSt.failClosed && !!expectedTok && isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
        const urls = netQr.getNetworkUrls({ embedToken: canEmbedTok ? expectedTok : '' });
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
        const html = Buffer.from(netQr.renderCoreQrConnectPage({ embedToken: canEmbedTok ? expectedTok : '', authRequired: !!expectedTok || !!authSt.failClosed }), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': html.length });
        res.end(html);
        return;
      }

      if (urlPath === '/api/auth/enable' && req.method === 'POST') {
        const safeLocal = isSafeLoopbackBypass(req, remoteIp);
        const hasActiveToken = !!(expectedTok && !authSt.failClosed);
        const authed = hasActiveToken ? isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt) : false;
        if (!(hasActiveToken ? authed : safeLocal)) {
          return sendJson(res, 403, { ok: false, authError: true, msg: '仅允许本机安全请求或已认证设备启用访问口令' });
        }
        const body = await readBody(req, res, { maxBytes: 4096, timeoutMs: 5000 });
        if (!body) return;
        const wantsRotate = !!(body && body.rotate);
        if (wantsRotate && !safeLocal) {
          return sendJson(res, 403, { ok: false, authError: true, msg: '出于安全考虑，仅允许本机安全请求轮换全局访问口令' });
        }
        const enabled = authTokenManager.enableGeneratedToken({ rotate: wantsRotate });
        if (!enabled.ok) return sendJson(res, 400, { ok: false, msg: enabled.msg });
        const kickedSseClients = (wantsRotate || (!hasActiveToken && !enabled.alreadyEnabled))
          ? voiceBus.closeAllSseClients()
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

      // 声明式默认拒绝守卫：除显式白名单 CORE_PUBLIC_API_ROUTES 外，全部 /api/* 统一过单点鉴权出口
      const routeKey = `${req.method} ${urlPath}`;
      const sensorTok = getSensorToken();
      const isScopedSensorReq = routeKey === 'POST /api/sensor/report' && !!sensorTok
        && isRequestAuthorized(req, parsedUrl, sensorTok, {
          remoteIp,
          allowLoopbackBypass: false,
          failClosed: false,
          acceptSensorHeader: true
        });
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
        return sendJson(res, 200, statusBuilder.buildUnifiedStatus({ includeBrowserNonce: canGetBrowserNonce }));
      }

      if (urlPath === '/api/widgets' && req.method === 'GET') {
        const force = parsedUrl.searchParams.get('refresh') === '1';
        const items = await refreshWidgets(force);
        return sendJson(res, 200, { ok: true, items });
      }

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
      if (!res.headersSent) sendJson(res, 500, { ok: false, msg: '中枢内部请求处理错误' });
      else { try { res.end(); } catch (_) {} }
    }
  });
}

const server = createDeskCoreServer();
const backgroundTimers = [];

function startBackgroundLoops() {
  statusBuilder.sampleEdgeTelemetry();
  backgroundTimers.push(setInterval(() => statusBuilder.sampleEdgeTelemetry(), 5000));
  backgroundTimers.push(setInterval(() => reminders.checkDue(), 1000));
  refreshWidgets(false).catch(() => {});
  backgroundTimers.push(setInterval(() => { refreshWidgets(false).catch(() => {}); }, 30000));
  statusBuilder.sampleWeather(false).then(ok => {
    if (!ok) {
      const t = setTimeout(() => statusBuilder.sampleWeather(false), 15000);
      if (typeof t.unref === 'function') t.unref();
    }
  });
  backgroundTimers.push(setInterval(() => statusBuilder.sampleWeather(false), 15 * 60 * 1000));
  for (const t of backgroundTimers) {
    if (typeof t.unref === 'function') t.unref();
  }
  pcDock.pollPcNodeOnce().then(() => pcDock.schedulePcPoll());
}

function gracefulShutdown(sig) {
  console.log(`[DeskCore] Received ${sig}, shutting down gracefully...`);
  for (const t of backgroundTimers) clearInterval(t);
  backgroundTimers.length = 0;
  voiceBus.closeAllSseClients();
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
    const urls = netQr.getNetworkUrls({ embedToken: tok });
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
  CORE_PUBLIC_API_ROUTES,
  createDeskCoreServer,
  authTokenManager,
  pcDock
};
