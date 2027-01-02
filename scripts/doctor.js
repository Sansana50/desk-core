#!/usr/bin/env node
'use strict';

// =========================================================================
// Desk Core 一键诊断工具 (npm run doctor · 复用共享 src/doctor-kit.js)
// 严格对齐 server.js 端口变量 (DESK_CORE_PORT)、/api/health (authError) 与
// src/config.js (normalizePcNode: baseUrl / wakeServiceUrl) 真实契约。
// =========================================================================

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizePcNode, validateExternalHttpUrl } = require('../src/config');
const { resolveAndPinEndpoint } = require('../src/outbound-fetch');
const { deriveWakeServiceUrl } = require('../src/pc-wake');
const { SHARED_FILES, readManifestStrict, sha256Normalized } = require('./sync-shared-ui');
const {
  isTailscaleIPv4,
  collectNetworkEndpoints,
  defaultHttpProbe,
  checkNodeVersion,
  checkDataDirWritable,
  diagnoseAuthToken,
  checkJsonConfigFile,
  checkSharedManifest,
  probeLocalServiceAndAuth,
  buildDoctorSummary,
  formatDoctorReport: formatBaseReport
} = require('../src/doctor-kit');

const ROOT_DIR = path.resolve(__dirname, '..');

function resolvePcProbeTargets(rawPcNode) {
  if (!rawPcNode || typeof rawPcNode !== 'object') return null;
  const pc = normalizePcNode(rawPcNode);
  if (!pc.enabled || !pc.baseUrl) return null;
  let hubHealthUrl = '';
  try {
    const u = new URL(pc.baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    hubHealthUrl = new URL('/api/health', u.origin).toString();
  } catch (_) {
    return null;
  }
  const wakeServiceUrl = deriveWakeServiceUrl(pc);
  let wakeHealthUrl = '';
  if (wakeServiceUrl) {
    try {
      wakeHealthUrl = new URL('/api/wake-health', wakeServiceUrl).toString();
    } catch (_) {}
  }
  return {
    name: pc.name,
    baseUrl: pc.baseUrl,
    hubHealthUrl,
    wakeHealthUrl
  };
}

async function runDoctorDiagnostics({
  rootDir = ROOT_DIR,
  env = process.env,
  dataDir = env.DESK_CORE_DATA_DIR || path.join(rootDir, 'data'),
  port = parseInt(env.DESK_CORE_PORT || '8890', 10) || 8890,
  httpProbe = defaultHttpProbe
} = {}) {
  const checks = [];
  checks.push(checkNodeVersion(20));
  checks.push({ name: '数据目录写权限', ...checkDataDirWritable(dataDir) });

  const authDiag = diagnoseAuthToken(dataDir, {
    envKeys: ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN'],
    strictEnvKeys: ['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN'],
    env,
    enableHint: '启动服务后在本机打开设置点击「一键启用随机口令」，或向本机 POST /api/auth/enable 生成 24 位随机口令'
  });
  checks.push({ name: '访问口令与 Fail-Closed', status: authDiag.status, detail: authDiag.detail, fix: authDiag.fix });

  const cfgCheck = checkJsonConfigFile(path.join(dataDir, 'core-config.json'), 'core-config.json');
  checks.push({ name: '核心配置文件', status: cfgCheck.status, detail: cfgCheck.detail, fix: cfgCheck.fix });

  checks.push({
    name: '共享模块 Manifest',
    ...checkSharedManifest(rootDir, {
      sharedFiles: SHARED_FILES,
      readManifestStrict,
      sha256Normalized,
      fixHint: '在 desk-core 目录运行 "npm run sync-ui"（无兄弟仓时运行 "node scripts/sync-shared-ui.js --manifest"）'
    })
  });

  const endpoints = collectNetworkEndpoints(port);

  // 传输层加密真实核验（证书/私钥可读 + checkPrivateKey 配对 + 有效期校验）与出站策略一致性自检
  const certPath = String(env.DESK_CORE_TLS_CERT || '').trim();
  const keyPath = String(env.DESK_CORE_TLS_KEY || '').trim();
  const requireTls = ['1', 'true', 'yes', 'on'].includes(String(env.DESK_CORE_REQUIRE_TLS || '').trim().toLowerCase());
  const bindHost = String(env.DESK_CORE_HOST || '0.0.0.0').trim() || '0.0.0.0';
  const hasTailscale = Array.isArray(endpoints.tailscale) && endpoints.tailscale.length > 0;
  let tlsValid = false;
  let tlsCaPem = null;
  if (certPath || keyPath) {
    if (!certPath || !keyPath) {
      checks.push({
        name: '传输层安全 (TLS/隧道)',
        status: 'FAIL',
        detail: 'TLS 配置不完整：DESK_CORE_TLS_CERT 与 DESK_CORE_TLS_KEY 必须成对配置',
        fix: '补全缺失的证书或私钥路径，或同时清空二者回退为 HTTP'
      });
    } else {
      try {
        const certPem = fs.readFileSync(certPath);
        const keyPem = fs.readFileSync(keyPath);
        const x509 = new crypto.X509Certificate(certPem);
        const keyObj = crypto.createPrivateKey(keyPem);
        if (!x509.checkPrivateKey(keyObj)) {
          throw new Error('证书公钥与私钥不匹配 (checkPrivateKey=false)');
        }
        const nowMs = Date.now();
        const validFromMs = Date.parse(x509.validFrom);
        const validToMs = Date.parse(x509.validTo);
        if (Number.isFinite(validFromMs) && nowMs < validFromMs) {
          throw new Error(`证书尚未生效 (validFrom=${x509.validFrom})`);
        }
        if (Number.isFinite(validToMs) && nowMs >= validToMs) {
          throw new Error(`证书已过期 (validTo=${x509.validTo})`);
        }
        tlsValid = true;
        tlsCaPem = certPem;
        checks.push({
          name: '传输层安全 (TLS/隧道)',
          status: 'PASS',
          detail: `已启用原生 HTTPS TLS（私钥配对校验通过，有效至 ${x509.validTo}）`
        });
      } catch (tlsErr) {
        checks.push({
          name: '传输层安全 (TLS/隧道)',
          status: 'FAIL',
          detail: `TLS 证书/私钥核验失败: ${tlsErr.message}`,
          fix: '检查 DESK_CORE_TLS_CERT / DESK_CORE_TLS_KEY 路径、配对关系与证书有效期'
        });
      }
    }
  } else if (requireTls) {
    checks.push({
      name: '传输层安全 (TLS/隧道)',
      status: 'FAIL',
      detail: '已启用 DESK_CORE_REQUIRE_TLS=1 但未配置 DESK_CORE_TLS_CERT / DESK_CORE_TLS_KEY',
      fix: '配置成对 PEM 证书与私钥后再启动服务'
    });
  } else if (bindHost === '127.0.0.1' || bindHost === '::1') {
    checks.push({ name: '传输层安全 (TLS/隧道)', status: 'PASS', detail: `仅绑定本机回环 (${bindHost})，无局域网明文暴露` });
  } else if (hasTailscale) {
    checks.push({
      name: '传输层安全 (TLS/隧道)',
      status: 'WARN',
      detail: `检测到 Tailscale 加密网段 (100.64/10)，但服务仍以明文 HTTP 监听 ${bindHost}:${port}`,
      fix: '跨设备请优先使用 Tailscale 地址；如需强制加密请配置 DESK_CORE_TLS_CERT/KEY 并设置 DESK_CORE_REQUIRE_TLS=1'
    });
  } else {
    checks.push({
      name: '传输层安全 (TLS/隧道)',
      status: 'WARN',
      detail: `当前以明文 HTTP 监听 ${bindHost}:${port} 且未检测到 Tailscale，局域网同网段可能嗅探请求头口令`,
      fix: '建议配置 DESK_CORE_TLS_CERT/KEY（可叠加 DESK_CORE_REQUIRE_TLS=1）、前置 Caddy/Nginx HTTPS 反代，或通过 Tailscale (100.64/10) 访问'
    });
  }

  const policyAligned =
    validateExternalHttpUrl('http://192.168.1.50:8123/test').ok === false &&
    validateExternalHttpUrl('http://127.0.0.1:8123/test').ok === false &&
    validateExternalHttpUrl('http://[::1]:8123/test').ok === false &&
    (await resolveAndPinEndpoint('http://192.168.1.50:8123/test')).ok === false &&
    (await resolveAndPinEndpoint('http://127.0.0.1:8123/test')).ok === false &&
    (await resolveAndPinEndpoint('http://[::1]:8123/test')).ok === false;
  checks.push({
    name: '出站安全默认策略一致性',
    status: policyAligned ? 'PASS' : 'FAIL',
    detail: policyAligned
      ? 'validateExternalHttpUrl 与 outbound-fetch 均默认拒绝私有局域网与 IPv4/IPv6 回环地址（Fail-Closed 对齐）'
      : '检测到静态 URL 校验器与出站 Pinning 引擎的默认私网/回环策略不一致',
    fix: policyAligned ? undefined : '确保 src/security.js 与 src/outbound-fetch.js 默认 allowLocalhost=false, allowPrivateLan=false'
  });

  const localProbe = await probeLocalServiceAndAuth({
    serviceLabel: 'Desk Core',
    port,
    scheme: tlsValid ? 'https' : 'http',
    ca: tlsCaPem,
    dataDir,
    tokenHeaderName: 'X-DeskCore-Token',
    resolvedToken: authDiag.resolvedToken,
    envVarHint: 'DESK_CORE_TOKEN',
    startHint: '在 desk-core 目录运行 "npm start"（旧安卓平板 Termux 运行 "sh start-termux.sh"）',
    httpProbe,
    formatLiveDetail: (live, h) =>
      `在线 v${live.version} (${live.latencyMs}ms) · 模式: ${h.mode || 'unknown'} · PC联动: ${h.pcOnline ? '在线' : '离线'} · 语音伴侣: ${Number(h.voiceClients || 0)} 个${live.failClosed ? ' · Fail-Closed 熔断' : ''}${h.configCorrupt ? ' · 配置文件曾损坏已备份' : ''}`
  });
  checks.push(...localProbe.checks);
  if (localProbe.live && localProbe.live.raw && localProbe.live.raw.configCorrupt) {
    checks.push({
      name: '运行态配置完整性',
      status: 'WARN',
      detail: '服务端启动时检测到 core-config.json 损坏并已自动备份为 .corrupt.*.bak，当前以默认配置运行',
      fix: '检查 data/core-config.json.corrupt.*.bak 修复 JSON 后重启服务'
    });
  }

  const liveInfo = localProbe.live
    ? {
        version: localProbe.live.version,
        mode: localProbe.live.raw.mode || 'unknown',
        pcOnline: !!localProbe.live.raw.pcOnline,
        voiceClients: Number(localProbe.live.raw.voiceClients || 0),
        authStatus: localProbe.live.authStatus,
        failClosed: localProbe.live.failClosed,
        configCorrupt: !!localProbe.live.raw.configCorrupt,
        sensorTokenEnabled: !!localProbe.live.raw.sensorTokenEnabled,
        latencyMs: localProbe.live.latencyMs
      }
    : null;

  // 基于真实 core-config.json schema (pcNode.baseUrl / wakeServiceUrl) 探测 PC 联动节点
  const pcTargets = cfgCheck.config && cfgCheck.config.pcNode
    ? resolvePcProbeTargets(cfgCheck.config.pcNode)
    : null;
  if (pcTargets) {
    const hubRes = await httpProbe(pcTargets.hubHealthUrl, { timeoutMs: 2000 });
    if (hubRes.ok && hubRes.status === 200) {
      checks.push({
        name: 'PC 端 Desk Hub 联动',
        status: 'PASS',
        detail: `${pcTargets.baseUrl} 在线 (${hubRes.latencyMs}ms)`
      });
    } else {
      const wgRes = pcTargets.wakeHealthUrl
        ? await httpProbe(pcTargets.wakeHealthUrl, { timeoutMs: 2000 })
        : { ok: false, status: 0 };
      checks.push({
        name: 'PC 端 Desk Hub 联动',
        status: 'WARN',
        detail: wgRes.ok && wgRes.status === 200
          ? `Desk Hub (${pcTargets.baseUrl}) 未运行，但 Wake Guard (${pcTargets.wakeHealthUrl}) 在线，平板可直接一键拉起服务`
          : `PC 主机或 Desk Hub 离线 (${pcTargets.baseUrl} 不可达)，当前纯边缘自治运行`
      });
    }
  } else {
    checks.push({
      name: 'PC 端 Desk Hub 联动',
      status: 'PASS',
      detail: '未启用 PC 联动（可选，当前以 L1 纯边缘自治模式运行）'
    });
  }

  return {
    service: 'desk-core',
    port,
    dataDir,
    endpoints,
    auth: {
      source: authDiag.source,
      failClosed: authDiag.failClosed,
      strictLoopback: authDiag.strictLoopback,
      hasToken: authDiag.hasToken,
      tokenLength: authDiag.tokenLength
    },
    live: liveInfo,
    summary: buildDoctorSummary(checks),
    checks
  };
}

function formatDoctorReport(report) {
  return formatBaseReport(report, `Desk Core Doctor 诊断报告 (:${report.port})`);
}

if (require.main === module) {
  const asJson = process.argv.includes('--json');
  runDoctorDiagnostics()
    .then((report) => {
      console.log(asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
      process.exit(report.summary.fail > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error(`[desk-core doctor] 诊断异常: ${err && err.message ? err.message : String(err)}`);
      process.exit(1);
    });
}

module.exports = {
  runDoctorDiagnostics,
  formatDoctorReport,
  resolvePcProbeTargets,
  isTailscaleIPv4
};
