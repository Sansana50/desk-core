// =========================================================================
// Desk Core · 出站装配、PC 数据同步、后台调度与启动引导 (src/core-runtime.js)
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATIC_MIME = {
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

// 单一真相源 TLS 证书/私钥配对与有效期核验（供 server.js 启动与 scripts/doctor.js 共用，消除重复实现）
function validateTlsPair(certPem, keyPem, nowMs = Date.now()) {
  const x509 = new crypto.X509Certificate(certPem);
  const keyObj = crypto.createPrivateKey(keyPem);
  if (!x509.checkPrivateKey(keyObj)) {
    throw new Error('TLS 证书与私钥不匹配 (certificate/private key mismatch)');
  }
  const validFromMs = Date.parse(x509.validFrom);
  const validToMs = Date.parse(x509.validTo);
  if (Number.isFinite(validFromMs) && nowMs < validFromMs) {
    throw new Error(`TLS 证书尚未生效 (validFrom=${x509.validFrom})`);
  }
  if (Number.isFinite(validToMs) && nowMs >= validToMs) {
    throw new Error(`TLS 证书已过期 (validTo=${x509.validTo})`);
  }
  return { x509, keyObj };
}

function validateTlsCertFiles(certPath, keyPath, nowMs = Date.now()) {
  const cert = fs.readFileSync(certPath);
  const key = fs.readFileSync(keyPath);
  const { x509, keyObj } = validateTlsPair(cert, key, nowMs);
  return { cert, key, x509, keyObj, validFrom: x509.validFrom, validTo: x509.validTo, fingerprint256: x509.fingerprint256 };
}

function resolveTlsOptions(envObj = process.env) {
  const certPath = String(envObj.DESK_CORE_TLS_CERT || '').trim();
  const keyPath = String(envObj.DESK_CORE_TLS_KEY || '').trim();
  const requireTls = ['1', 'true', 'yes', 'on'].includes(String(envObj.DESK_CORE_REQUIRE_TLS || '').trim().toLowerCase());
  if (!certPath && !keyPath) {
    if (requireTls) {
      throw new Error('已启用 DESK_CORE_REQUIRE_TLS=1，必须同时配置 DESK_CORE_TLS_CERT 与 DESK_CORE_TLS_KEY');
    }
    return null;
  }
  if (!certPath || !keyPath) {
    throw new Error('TLS 配置不完整：必须同时提供 DESK_CORE_TLS_CERT 与 DESK_CORE_TLS_KEY');
  }
  const loaded = validateTlsCertFiles(certPath, keyPath);
  return {
    cert: loaded.cert,
    key: loaded.key,
    certPath,
    keyPath,
    validFrom: loaded.validFrom,
    validTo: loaded.validTo,
    fingerprint256: loaded.fingerprint256
  };
}

function createCoreRuntime({
  CORE_VERSION,
  PORT,
  PUBLIC_DIR,
  PUBLIC_PREFIX,
  SENSOR_TOKEN_FILE,
  isTokenExplicitlyDisabled,
  pinnedFetch,
  createWidgetFetcher,
  getAppConfig,
  isExtEnabled
}) {
  let cachedSensorToken = '';
  let cachedSensorMtimeMs = -1;
  function getSensorToken() {
    const fromEnv = String(process.env.DESK_SENSOR_TOKEN || '').trim();
    if (fromEnv) return isTokenExplicitlyDisabled(fromEnv) ? '' : fromEnv;
    if (!SENSOR_TOKEN_FILE) return '';
    try {
      const st = fs.statSync(SENSOR_TOKEN_FILE);
      if (st.mtimeMs === cachedSensorMtimeMs) return cachedSensorToken;
      const raw = String(fs.readFileSync(SENSOR_TOKEN_FILE, 'utf8') || '').trim();
      cachedSensorToken = isTokenExplicitlyDisabled(raw) ? '' : raw;
      cachedSensorMtimeMs = st.mtimeMs;
      return cachedSensorToken;
    } catch (_) {
      cachedSensorMtimeMs = -1;
      cachedSensorToken = '';
      return '';
    }
  }
  // 公网请求（天气/地理编码）：严格禁回环、禁私网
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

  // PC 算力坞轮询请求：显式授权局域网/回环并受连接级 DNS Pinning + 真网卡自递归保护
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
    const appConfig = getAppConfig();
    const list = (appConfig.ui && Array.isArray(appConfig.ui.customWidgets)) ? appConfig.ui.customWidgets : [];
    if (!list.length) {
      cachedWidgets = [];
      return [];
    }
    cachedWidgets = await widgetFetcher.evaluateWidgets(list, force);
    return cachedWidgets;
  }

  function createPcSync({ pcDock, pcState, lifeMemory, miHealth }) {
    let syncingLifeMemory = false;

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

    return { syncMiHealthWithPc, syncLifeMemoryWithPc, appendSharedLifeMemo };
  }

  function startBackgroundLoops({ statusBuilder, reminders, pcDock }) {
    const timers = [];
    statusBuilder.sampleEdgeTelemetry();
    timers.push(setInterval(() => statusBuilder.sampleEdgeTelemetry(), 5000));
    timers.push(setInterval(() => reminders.checkDue(), 1000));
    refreshWidgets(false).catch(() => {});
    timers.push(setInterval(() => { refreshWidgets(false).catch(() => {}); }, 30000));
    statusBuilder.sampleWeather(false).then(ok => {
      if (!ok) {
        const t = setTimeout(() => statusBuilder.sampleWeather(false), 15000);
        if (typeof t.unref === 'function') t.unref();
      }
    });
    timers.push(setInterval(() => statusBuilder.sampleWeather(false), 15 * 60 * 1000));
    for (const t of timers) {
      if (typeof t.unref === 'function') t.unref();
    }
    pcDock.pollPcNodeOnce().then(() => pcDock.schedulePcPoll());
    return timers;
  }

  function printStartupBanner({ authTokenManager, initialAuthState, getSensorToken, netQr, buildPairingUrl, qr, tlsEnabled = false, loopbackTokenRequired = false }) {
    const appConfig = getAppConfig();
    const authSt = authTokenManager.resolveState();
    const tok = authSt.token;
    const scheme = tlsEnabled ? 'https' : 'http';
    const urls = netQr.getNetworkUrls({ embedToken: tok, scheme });
    const primary = urls[0] ? urls[0].url : `${scheme}://127.0.0.1:${PORT}/`;
    const qrTarget = tok ? buildPairingUrl(primary, tok) : primary;
    const hasTailscale = urls.some(u => u.type === 'tailscale');
    console.log('');
    console.log(`  ╔══════════════════════════════════════════════════════════╗`);
    console.log(`  ║  Desk Core v${CORE_VERSION} · Standalone Edge Hub + PC Compute Dock  ║`);
    console.log(`  ╚══════════════════════════════════════════════════════════╝`);
    console.log(`  Local Edge : ${scheme}://127.0.0.1:${PORT}/`);
    console.log(`  QR Connect : ${scheme}://127.0.0.1:${PORT}/qr`);
    for (const u of urls) {
      console.log(`  ${(u.type === 'tailscale' ? 'Tailscale' : 'LAN').padEnd(10, ' ')} : ${u.url.replace(/^http:/, `${scheme}:`)} (${u.iface})`);
    }
    console.log(`  Transport  : ${tlsEnabled ? 'HTTPS (TLS enabled)' : (hasTailscale ? 'HTTP (Tailscale WireGuard detected; LAN remains plaintext unless TLS/proxy enabled)' : 'HTTP (plaintext LAN — recommend Tailscale 100.64/10 or DESK_CORE_TLS_CERT/KEY)')}`);
    console.log(`  Loopback   : ${loopbackTokenRequired ? 'Token Required (strict)' : 'Exempt (localhost no-token; set DESK_REQUIRE_LOOPBACK_TOKEN=1 for multi-user hosts)'}`);
    if (tok) {
      const srcNote = authSt.source === 'env' ? 'env' : (initialAuthState.generated ? 'auto-generated -> data/auth-token' : 'data/auth-token');
      console.log(`  Auth Token : Enabled (${srcNote}; LAN QR auto-pairs via #token fragment)`);
      if (fs.existsSync('/.dockerenv') && authSt.source !== 'env') {
        console.log(`  Docker Tip : Bridge mode NATs host requests; pass -e DESK_CORE_TOKEN=<secret> or run "docker exec desk-core cat /app/data/auth-token"`);
      }
    }
    if (getSensorToken()) {
      console.log(`  Sensor Tok : Enabled (X-DeskSensor-Token scoped strictly to POST /api/sensor/report)`);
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
  }

  function serveStaticPublicFile(res, urlPath) {
    let decodedPath;
    try { decodedPath = decodeURIComponent(urlPath); } catch (_) {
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
    // 防符号链接逃逸：realpath 必须严格落在 PUBLIC_DIR 真实路径内
    let realPublic = PUBLIC_DIR;
    let realFull = full;
    try {
      realPublic = fs.realpathSync(PUBLIC_DIR) + path.sep;
      realFull = fs.realpathSync(full);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (!realFull.startsWith(realPublic)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(realFull).toLowerCase();
    res.writeHead(200, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(realFull).pipe(res);
  }

  return {
    getSensorToken,
    fetchPublicJsonWithTimeout,
    fetchPcJsonWithTimeout,
    refreshWidgets,
    getCachedWidgets: () => cachedWidgets,
    createPcSync,
    startBackgroundLoops,
    validateTlsPair,
    resolveTlsOptions,
    printStartupBanner,
    serveStaticPublicFile
  };
}

module.exports = { createCoreRuntime, validateTlsPair, validateTlsCertFiles, resolveTlsOptions };
