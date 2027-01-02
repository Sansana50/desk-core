// =========================================================================
// Desk Core v2.2.0 — 24 小时独立边缘中枢轻量装配外壳 (<520 行，零 npm 第三方依赖)
// 分层架构：
//   - src/security.js       : Fail-Closed 鉴权原语（默认拒空口令/拒 Query Token）、LRU 限流、真网卡自递归
//   - src/outbound-fetch.js : 连接级 DNS IP Pinning（默认禁回环/私网，按调用方显式分权，双仓共享）
//   - src/core-runtime.js   : 出站装配、PC 数据同步、后台定时循环与启动引导
//   - src/routes/index.js   : config / voice / data / action 四域路由总装配
//   - src/{notifications,sensor-manager,network-qr,status-builder,voice-bus,tts-router,pc-dock,pc-wake}.js
// =========================================================================

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const qr = require('./qr');
const wol = require('./wol');
const assistant = require('./assistant');
const edgeTts = require('./edge-tts');

const {
  DEFAULT_CORE_CONFIG, isLoopbackIP, isAllowedIP, isTokenExplicitlyDisabled,
  createAuthTokenManager, isSafeLoopbackBypass, isLoopbackTokenRequired, isRequestAuthorized,
  createRateLimiter, createConcurrencyLimiter, buildPairingUrl, validateExternalHttpUrl,
  guardCustomActionsWrite, writeJsonAtomicSync, readBodyOrReject, normalizeUiConfig,
  normalizeExtensions, normalizePcNode, normalizeAiRouter, normalizeTtsConfig,
  sanitizeTtsConfigForPublic, normalizeVoicePrefs, normalizeSensorAutomation, maskSecret,
  loadConfig, getLastConfigLoadStatus, saveConfig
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
const { createCoreRuntime } = require('./src/core-runtime');
const { createCoreRouteHandlers } = require('./src/routes');

const CORE_VERSION = '2.2.0';
const PORT = parseInt(process.env.DESK_CORE_PORT || '8890', 10);
const BIND_HOST = String(process.env.DESK_CORE_HOST || '0.0.0.0').trim() || '0.0.0.0';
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

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ==================== 鉴权、低权限外设口令与 Fail-Closed 门禁 ====================
const isFreshInstall = !fs.existsSync(CONFIG_FILE);
const authTokenManager = createAuthTokenManager({
  dataDir: DATA_DIR,
  configFile: CONFIG_FILE,
  envKeys: ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN']
});
const initialAuthState = authTokenManager.init({ isFreshInstall });
const getAuthState = () => authTokenManager.resolveState();
const getAuthToken = () => getAuthState().token;

function isOpenAuthState(authState, expectedTok) {
  if (!authState || authState.failClosed || expectedTok) return false;
  return !!authState.disabled;
}

function isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authState) {
  const allowLoopbackBypass = !isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN']);
  return isRequestAuthorized(req, parsedUrl, expectedTok, {
    remoteIp,
    allowLoopbackBypass,
    allowQueryToken: false,
    allowUnauthenticated: isOpenAuthState(authState, expectedTok),
    failClosed: !!(authState && authState.failClosed)
  });
}

// 声明式最小公开 API 白名单（其余全部 /api/* 默认拒绝并过单点鉴权出口）
const CORE_PUBLIC_API_ROUTES = new Set([
  'GET /api/health',
  'GET /api/network',
  'POST /api/auth/enable'
]);
const ttsRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45 });
const ttsConcurrencyLimiter = createConcurrencyLimiter(2);

let appConfig = loadConfig(CONFIG_FILE);
const initialConfigLoadStatus = getLastConfigLoadStatus();
const isExtEnabled = (key) => normalizeExtensions(appConfig.extensions)[key] !== false;

// ==================== 核心子系统与业务路由装配 ====================
const runtime = createCoreRuntime({
  CORE_VERSION,
  PORT,
  PUBLIC_DIR,
  PUBLIC_PREFIX,
  SENSOR_TOKEN_FILE,
  isTokenExplicitlyDisabled,
  pinnedFetch,
  createWidgetFetcher,
  getAppConfig: () => appConfig,
  isExtEnabled
});
const getSensorToken = () => runtime.getSensorToken();

const lifeMemory = createLifeMemoryStore({ filePath: LIFE_MEMORY_FILE, museFeedPath: MUSE_FEED_FILE });
const miHealth = createMiHealthStore({ filePath: MI_HEALTH_FILE });

let pcDock;
let pcState;
let pcSync;

const notifyMgr = createNotificationManager({
  notifyFile: NOTIFY_FILE,
  notesFile: NOTES_FILE,
  extractOtpCode,
  writeJsonAtomicSync,
  isPcOnline: () => !!(pcState && pcState.online),
  clearPcNotifications: () => pcDock.proxyPcJson('/api/notifications/clear', 'POST', {})
});

pcDock = createPcDockController({
  getPcNodeConfig: () => appConfig.pcNode,
  getAiRouterConfig: () => appConfig.aiRouter,
  fetchJson: runtime.fetchPcJsonWithTimeout,
  selfPort: PORT,
  onPcNotifications: (items) => {
    notifyMgr.setPcNotifications(items);
    if (isExtEnabled('lifeMemory')) lifeMemory.ingestNotifications(items);
  },
  onPcOnline: () => {
    if (isExtEnabled('lifeMemory') && pcSync) pcSync.syncLifeMemoryWithPc();
    runtime.refreshWidgets(false).catch(() => {});
  },
  onPcMemoryMeta: () => {
    if (isExtEnabled('lifeMemory') && pcSync) pcSync.syncLifeMemoryWithPc();
  },
  onPcStatus: (data) => {
    if (isExtEnabled('miHealth') && data && data.miHealth) miHealth.applyPcSnapshot(data.miHealth);
  }
});
pcState = pcDock.state;
pcSync = runtime.createPcSync({ pcDock, pcState, lifeMemory, miHealth });

const voiceDuck = createVoiceDuckController({
  isEnabled: () => normalizeVoicePrefs(appConfig.voice).autoDuckPcMedia,
  isPcOnline: () => !!(pcState.online && appConfig.pcNode && appConfig.pcNode.baseUrl),
  getCachedMedia: () => (pcState.status && pcState.status.media) || null,
  getLastSeenAt: () => pcState.lastSeenAt,
  fetchFreshStatus: (ms) => pcDock.fetchFreshStatus(ms),
  sendPlayPause: (ms) => pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' }, ms)
});

const auditLog = createAuditLogStore({ filePath: AUDIT_LOG_FILE, maxEntries: 500 });
const voiceBus = createVoiceBus({
  maxSseClients: 32,
  maxVoiceSseClients: 6,
  maxVoiceAskQueue: 5,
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
    notifyMgr.addLocalNotification({ source: 'AI · 定时提醒', title: `⏰ 提醒到点 (${hm})`, body: rem.text });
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
const isAuthRequired = () => { const st = getAuthState(); return !isOpenAuthState(st, st.token); };

const statusBuilder = createStatusBuilder({
  CORE_VERSION,
  PORT,
  CONFIG_FILE,
  WEATHER_CACHE_FILE,
  DEFAULT_CORE_CONFIG,
  getAppConfig: () => appConfig,
  saveConfig,
  getAuthToken,
  isAuthRequired,
  isExtEnabled,
  normalizeSensorAutomation,
  normalizeExtensions,
  normalizeVoicePrefs,
  writeJsonAtomicSync,
  readEdgeMemory,
  mapWmoWeather,
  resolveAutoLocation,
  fetchPublicJson: runtime.fetchPublicJsonWithTimeout,
  getCachedWidgets: runtime.getCachedWidgets,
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
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
  res.end(buf);
}

const readBody = (req, res, opts) => readBodyOrReject(req, res, { sendJson, ...opts });

const ROUTE_HANDLERS = createCoreRouteHandlers({
  PORT,
  CONFIG_FILE,
  getAppConfig: () => appConfig,
  saveConfig,
  isAuthRequired,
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
  fetchPublicJsonWithTimeout: runtime.fetchPublicJsonWithTimeout,
  syncLifeMemoryWithPc: pcSync.syncLifeMemoryWithPc,
  appendSharedLifeMemo: pcSync.appendSharedLifeMemo,
  syncMiHealthWithPc: pcSync.syncMiHealthWithPc,
  refreshWidgets: runtime.refreshWidgets,
  getLocalClipboard: () => localClipboardCache,
  setLocalClipboard: (v) => { localClipboardCache = String(v || ''); },
  readBody,
  sendJson
});

// ==================== HTTP/HTTPS 服务器（统一安全边界与静态分发） ====================
function createDeskCoreServer({ tls = null } = {}) {
  // 实例级协议绑定（绝不使用模块级可变全局状态，杜绝同进程多实例竞态）
  const serverScheme = tls ? 'https' : 'http';
  const handler = async (req, res) => {
    try {
      const remoteIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
      if (!isAllowedIP(remoteIp)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: Private LAN / Tailscale only');
        return;
      }

      let parsedUrl;
      try { parsedUrl = new URL(req.url || '/', 'http://localhost'); } catch (_) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      const urlPath = parsedUrl.pathname;
      const authSt = getAuthState();
      const expectedTok = authSt.token;

      if (urlPath === '/api/health' && req.method === 'GET') {
        const now = Date.now();
        const authRequired = !isOpenAuthState(authSt, expectedTok);
        // 与主 API 单点守卫共用同一鉴权事实源：任何未认证/存量未配口令远端/Fail-Closed 均严格收敛为最小 5 字段
        const isAuthedHealth = isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
        if (!isAuthedHealth) {
          return sendJson(res, 200, {
            ok: true,
            isCore: true,
            version: CORE_VERSION,
            authRequired,
            authError: !!authSt.failClosed
          });
        }
        return sendJson(res, 200, {
          ok: true,
          isCore: true,
          version: CORE_VERSION,
          mode: pcState.online ? 'pc-docked' : 'autonomous',
          pcOnline: pcState.online,
          authRequired,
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
        const authRequired = !isOpenAuthState(authSt, expectedTok);
        const canEmbedTok = !authSt.failClosed && !!expectedTok && isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
        const urls = netQr.getNetworkUrls({ embedToken: canEmbedTok ? expectedTok : '', scheme: serverScheme });
        return sendJson(res, 200, {
          ok: true,
          port: PORT,
          scheme: serverScheme,
          authRequired,
          tokenEmbedded: canEmbedTok,
          primaryUrl: urls[0] ? urls[0].url : `${serverScheme}://127.0.0.1:${PORT}/`,
          urls
        });
      }

      if (urlPath === '/qr' && req.method === 'GET') {
        const authRequired = !isOpenAuthState(authSt, expectedTok);
        const canEmbedTok = !authSt.failClosed && !!expectedTok && isReqAuthorizedForCore(req, parsedUrl, remoteIp, expectedTok, authSt);
        const html = Buffer.from(netQr.renderCoreQrConnectPage({ embedToken: canEmbedTok ? expectedTok : '', authRequired, scheme: serverScheme }), 'utf8');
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
        const kickedSseClients = (wantsRotate || (!hasActiveToken && !enabled.alreadyEnabled)) ? voiceBus.closeAllSseClients() : 0;
        return sendJson(res, 200, {
          ok: true,
          token: enabled.token,
          authRequired: true,
          alreadyEnabled: !!enabled.alreadyEnabled,
          rotated: wantsRotate,
          kickedSseClients,
          msg: wantsRotate ? '已轮换全局访问口令（局域网设备需重新扫码配对）' : '已生成并启用随机访问口令（本机免填，局域网设备请扫码配对）'
        });
      }

      if (urlPath === '/local-theme.css' && req.method === 'GET') {
        const localCssPath = path.join(PUBLIC_DIR, 'local-theme.css');
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        if (fs.existsSync(localCssPath)) fs.createReadStream(localCssPath).pipe(res);
        else res.end('/* optional local theme override */\n');
        return;
      }

      // 声明式默认拒绝守卫：除显式白名单 CORE_PUBLIC_API_ROUTES 外，全部 /api/* 统一过单点鉴权出口（默认拒 ?token=）
      const routeKey = `${req.method} ${urlPath}`;
      const sensorTok = getSensorToken();
      const isScopedSensorReq = routeKey === 'POST /api/sensor/report' && !!sensorTok
        && isRequestAuthorized(req, parsedUrl, sensorTok, {
          remoteIp,
          allowLoopbackBypass: false,
          allowQueryToken: false,
          allowUnauthenticated: false,
          failClosed: false,
          acceptSensorHeader: true
        });
      if (urlPath.startsWith('/api/') && !CORE_PUBLIC_API_ROUTES.has(routeKey)) {
        if (authSt.failClosed) {
          return sendJson(res, 503, { ok: false, authError: true, failClosed: true, msg: '访问口令文件异常不可读，服务已进入 Fail-Closed 保护模式，请检查 data/auth-token' });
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
        return sendJson(res, 200, statusBuilder.buildUnifiedStatus({ includeBrowserNonce: canGetBrowserNonce, scheme: serverScheme }));
      }

      if (urlPath === '/api/widgets' && req.method === 'GET') {
        const items = await runtime.refreshWidgets(parsedUrl.searchParams.get('refresh') === '1');
        return sendJson(res, 200, { ok: true, items });
      }

      const routeCtx = { req, res, urlPath, parsedUrl, remoteIp, expectedTok, authSt };
      for (const handleRoute of ROUTE_HANDLERS) {
        if (await handleRoute(routeCtx)) return;
      }

      runtime.serveStaticPublicFile(res, urlPath);
    } catch (err) {
      console.error('[DeskCore] Unhandled request error:', err && (err.stack || err.message || err));
      if (!res.headersSent) sendJson(res, 500, { ok: false, msg: '中枢内部请求处理错误' });
      else { try { res.end(); } catch (_) {} }
    }
  };
  return tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
}

let activeServer = null;
let backgroundTimers = [];

function gracefulShutdown(sig) {
  console.log(`[DeskCore] Received ${sig}, shutting down gracefully...`);
  for (const t of backgroundTimers) clearInterval(t);
  backgroundTimers = [];
  voiceBus.closeAllSseClients();
  if (activeServer) activeServer.close(() => process.exit(0));
  else process.exit(0);
  setTimeout(() => process.exit(0), 2500).unref();
}

if (require.main === module) {
  const tlsOpts = runtime.resolveTlsOptions(process.env);
  activeServer = createDeskCoreServer({ tls: tlsOpts });
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  backgroundTimers = runtime.startBackgroundLoops({ statusBuilder, reminders, pcDock });
  activeServer.listen(PORT, BIND_HOST, () => {
    runtime.printStartupBanner({ authTokenManager, initialAuthState, getSensorToken, netQr, buildPairingUrl, qr, tlsEnabled: !!tlsOpts, loopbackTokenRequired: isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN']) });
  });
}

module.exports = {
  CORE_VERSION,
  CORE_PUBLIC_API_ROUTES,
  createDeskCoreServer,
  resolveTlsOptions: runtime.resolveTlsOptions,
  validateTlsPair: runtime.validateTlsPair,
  authTokenManager,
  pcDock
};
