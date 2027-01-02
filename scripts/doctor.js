#!/usr/bin/env node
'use strict';

// =========================================================================
// Desk Core 一键诊断工具 (npm run doctor · 复用共享 src/doctor-kit.js)
// 严格对齐 server.js 端口变量 (DESK_CORE_PORT)、/api/health (authError) 与
// src/config.js (normalizePcNode: baseUrl / wakeServiceUrl) 真实契约。
// =========================================================================

const path = require('node:path');
const { normalizePcNode } = require('../src/config');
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

  const localProbe = await probeLocalServiceAndAuth({
    serviceLabel: 'Desk Core',
    port,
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
