#!/usr/bin/env node
'use strict';

// =========================================================================
// Desk Core 一键诊断工具 (npm run doctor · 零外部依赖)
// 检查：运行环境、数据目录权限、访问口令/Fail-Closed 状态与一键恢复指引、
//       局域网/Tailscale 入口、本机服务与 PC 联动实时探活、配置与共享 Manifest 完整性。
// 安全红线：严禁在终端或 JSON 输出中打印明文访问口令、API Key 或隐私正文。
// =========================================================================

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { createAuthTokenManager, isLoopbackTokenRequired } = require('../src/security');
const { SHARED_FILES, readManifestStrict, sha256Normalized } = require('./sync-shared-ui');

const ROOT_DIR = path.resolve(__dirname, '..');

function isTailscaleIPv4(ip) {
  const parts = String(ip || '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function collectNetworkEndpoints(port) {
  const ifaces = os.networkInterfaces();
  const lan = [];
  const tailscale = [];
  for (const list of Object.values(ifaces)) {
    for (const info of (list || [])) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      if (isTailscaleIPv4(info.address)) tailscale.push(`http://${info.address}:${port}`);
      else lan.push(`http://${info.address}:${port}`);
    }
  }
  return {
    local: `http://127.0.0.1:${port}`,
    qr: `http://127.0.0.1:${port}/qr`,
    lan,
    tailscale
  };
}

function defaultHttpProbe(urlStr, { timeoutMs = 2000, headers = {} } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return resolve({ ok: false, status: 0, latencyMs: 0, error: err.message });
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) {}
        finish({ ok: true, status: res.statusCode || 0, latencyMs: Date.now() - t0, json });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, status: 0, latencyMs: Date.now() - t0, error: `timeout (${timeoutMs}ms)` });
    });
    req.on('error', (err) => {
      finish({ ok: false, status: 0, latencyMs: Date.now() - t0, error: (err && (err.code || err.message)) || 'network error' });
    });
    req.end();
  });
}

function checkDataDirWritable(dataDir) {
  try {
    if (!fs.existsSync(dataDir)) {
      return { status: 'WARN', detail: `数据目录尚未创建 (${dataDir})，首次启动时会自动创建` };
    }
    const stat = fs.statSync(dataDir);
    if (!stat.isDirectory()) {
      return { status: 'FAIL', detail: `数据路径不是目录: ${dataDir}`, fix: `移除同名文件并创建目录 ${dataDir}` };
    }
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    return { status: 'PASS', detail: `数据目录读写正常 (${dataDir})` };
  } catch (err) {
    return {
      status: 'FAIL',
      detail: `数据目录不可读写 (${dataDir}): ${err.message}`,
      fix: `检查目录归属与写权限，确保当前用户可读写 ${dataDir}`
    };
  }
}

function diagnoseAuthToken(dataDir, env) {
  const tokenFile = path.join(dataDir, 'auth-token');
  const mgr = createAuthTokenManager({
    dataDir,
    envKeys: ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN'],
    env,
    logger: { warn() {}, error() {} }
  });
  const st = mgr.resolveState();
  const strictLoopback = isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN'], env);

  let fileMeta = 'missing';
  try {
    if (fs.existsSync(tokenFile)) {
      const stat = fs.statSync(tokenFile);
      if (stat.isDirectory()) fileMeta = 'is-directory';
      else fileMeta = `${stat.size} bytes`;
    }
  } catch (err) {
    fileMeta = `stat-error: ${err.message}`;
  }

  if (st.failClosed) {
    return {
      status: 'FAIL',
      source: st.source,
      failClosed: true,
      strictLoopback,
      hasToken: false,
      tokenLength: 0,
      fileMeta,
      detail: `访问口令进入 Fail-Closed 保护熔断 (${st.warning || st.source}, auth-token: ${fileMeta})`,
      fix: `排查 ${tokenFile}（确认非空文件/非同名目录且有读权限）；若需一键重建，删除坏文件后重启服务或在本机执行 POST http://127.0.0.1:<port>/api/auth/enable`
    };
  }

  if (st.disabled) {
    return {
      status: 'WARN',
      source: st.source,
      failClosed: false,
      strictLoopback,
      hasToken: false,
      tokenLength: 0,
      fileMeta,
      detail: `口令保护已显式关闭 (${st.source})，局域网设备可直接访问 API`,
      fix: '如需重新开启，移除 auth-token 中的 "off"（或对应环境变量）并在本机执行一键启用口令'
    };
  }

  if (st.token) {
    return {
      status: 'PASS',
      source: st.source,
      failClosed: false,
      strictLoopback,
      hasToken: true,
      tokenLength: st.token.length,
      fileMeta,
      detail: `口令保护已就绪 (来源: ${st.source}, 长度: ${st.token.length} 字符${strictLoopback ? ', 严格本机回环校验已开启' : ', 本机安全回环免密'})`
    };
  }

  return {
    status: 'WARN',
    source: st.source,
    failClosed: false,
    strictLoopback,
    hasToken: false,
    tokenLength: 0,
    fileMeta,
    detail: '尚未配置持久化访问口令（旧版存量或未首次启动）',
    fix: '启动服务后在本机打开设置点击「一键启用随机口令」，或向本机 POST /api/auth/enable 生成 24 位随机口令'
  };
}

function checkManifestIntegrity(rootDir) {
  try {
    const manifest = readManifestStrict(rootDir);
    const drifted = [];
    for (const rel of SHARED_FILES) {
      const full = path.join(rootDir, rel);
      if (!fs.existsSync(full) || sha256Normalized(full) !== manifest.sharedFiles[rel]) {
        drifted.push(rel);
      }
    }
    if (drifted.length > 0) {
      return {
        status: 'FAIL',
        detail: `共享文件与 shared-ui.manifest.json 不一致: ${drifted.join(', ')}`,
        fix: '在 desk-core 目录运行 "npm run sync-ui"（无兄弟仓时运行 "node scripts/sync-shared-ui.js --manifest"）'
      };
    }
    return { status: 'PASS', detail: `全部 ${SHARED_FILES.length} 个共享模块与 manifest 哈希一致` };
  } catch (err) {
    return {
      status: 'FAIL',
      detail: `共享文件 manifest 校验失败: ${err.message}`,
      fix: '在 desk-core 目录运行 "npm run sync-ui" 修复 manifest'
    };
  }
}

function checkConfigFile(dataDir) {
  const cfgPath = path.join(dataDir, 'core-config.json');
  if (!fs.existsSync(cfgPath)) {
    return { status: 'PASS', config: null, detail: '使用默认运行配置（尚未生成 core-config.json）' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { status: 'FAIL', config: null, detail: `配置文件结构异常: ${cfgPath}`, fix: `备份并检查 ${cfgPath} 的 JSON 内容` };
    }
    return { status: 'PASS', config: parsed, detail: `core-config.json 解析正常 (${cfgPath})` };
  } catch (err) {
    return {
      status: 'FAIL',
      config: null,
      detail: `core-config.json JSON 语法损坏: ${err.message}`,
      fix: `修复或备份移除损坏文件 ${cfgPath} 后重启 Desk Core`
    };
  }
}

async function runDoctorDiagnostics({
  rootDir = ROOT_DIR,
  dataDir = process.env.DESK_CORE_DATA_DIR || path.join(rootDir, 'data'),
  port = parseInt(process.env.PORT || process.env.DESK_CORE_PORT || '8890', 10) || 8890,
  env = process.env,
  httpProbe = defaultHttpProbe
} = {}) {
  const checks = [];
  const nodeMajor = parseInt(String(process.versions.node || '0').split('.')[0], 10);
  checks.push({
    name: 'Node 运行环境',
    status: nodeMajor >= 18 ? 'PASS' : 'FAIL',
    detail: `Node ${process.version} (${process.platform}/${process.arch})`,
    fix: nodeMajor >= 18 ? undefined : '请升级至 Node.js >= 18.0.0'
  });

  const dirCheck = checkDataDirWritable(dataDir);
  checks.push({ name: '数据目录写权限', ...dirCheck });

  const authDiag = diagnoseAuthToken(dataDir, env);
  checks.push({ name: '访问口令与 Fail-Closed', status: authDiag.status, detail: authDiag.detail, fix: authDiag.fix });

  const cfgCheck = checkConfigFile(dataDir);
  checks.push({ name: '核心配置文件', status: cfgCheck.status, detail: cfgCheck.detail, fix: cfgCheck.fix });

  const manifestCheck = checkManifestIntegrity(rootDir);
  checks.push({ name: '共享模块 Manifest', ...manifestCheck });

  const endpoints = collectNetworkEndpoints(port);

  // 实时探测本机 Desk Core 服务
  const healthRes = await httpProbe(`http://127.0.0.1:${port}/api/health`, { timeoutMs: 2000 });
  let liveInfo = null;
  if (!healthRes.ok || healthRes.status !== 200 || !healthRes.json) {
    checks.push({
      name: '本机 Desk Core 服务',
      status: 'WARN',
      detail: `127.0.0.1:${port} 当前未响应 (${healthRes.error || `HTTP ${healthRes.status}`})`,
      fix: '在 desk-core 目录运行 "npm start"（小米平板 Termux 运行 "sh start-termux.sh"）'
    });
  } else {
    const h = healthRes.json;
    liveInfo = {
      version: h.version || 'unknown',
      mode: h.mode || 'unknown',
      pcOnline: !!h.pcOnline,
      voiceClients: Number(h.voiceClients || 0),
      authStatus: h.authStatus || 'unknown',
      failClosed: !!h.failClosed,
      latencyMs: healthRes.latencyMs
    };
    checks.push({
      name: '本机 Desk Core 服务',
      status: h.failClosed ? 'FAIL' : 'PASS',
      detail: `在线 v${liveInfo.version} (${liveInfo.latencyMs}ms) · 模式: ${liveInfo.mode} · PC联动: ${liveInfo.pcOnline ? '在线' : '离线'} · 语音伴侣: ${liveInfo.voiceClients} 个`,
      fix: h.failClosed ? '服务处于 Fail-Closed 保护熔断，请先修复 data/auth-token 后在本机恢复' : undefined
    });

    // 若磁盘/环境可读到口令，静默验证一次 /api/status 口令自洽性（绝不打印口令）
    const mgr = createAuthTokenManager({
      dataDir,
      envKeys: ['DESK_CORE_TOKEN', 'DESK_HUB_TOKEN'],
      env,
      logger: { warn() {}, error() {} }
    });
    const resolvedTok = mgr.resolveState().token;
    const authHeaders = resolvedTok ? { 'X-DeskCore-Token': resolvedTok } : {};
    const statusRes = await httpProbe(`http://127.0.0.1:${port}/api/status`, { timeoutMs: 2000, headers: authHeaders });
    if (statusRes.ok && statusRes.status === 200) {
      checks.push({ name: '本机接口鉴权自洽性', status: 'PASS', detail: '/api/status 校验通过 (200)' });
    } else if (statusRes.status === 503 && statusRes.json && statusRes.json.failClosed) {
      checks.push({
        name: '本机接口鉴权自洽性',
        status: 'FAIL',
        detail: '/api/status 返回 503 Fail-Closed 保护熔断',
        fix: `检查 ${path.join(dataDir, 'auth-token')} 并通过本机 POST /api/auth/enable 恢复`
      });
    } else if (statusRes.status === 401) {
      checks.push({
        name: '本机接口鉴权自洽性',
        status: 'FAIL',
        detail: '/api/status 返回 401：运行中进程所持口令与当前磁盘/环境变量不一致',
        fix: '检查是否以不同的 DESK_CORE_TOKEN 环境变量启动了旧进程，或重启服务统一口令源'
      });
    } else {
      checks.push({
        name: '本机接口鉴权自洽性',
        status: 'WARN',
        detail: `/api/status 返回异常 (${statusRes.error || `HTTP ${statusRes.status}`})`
      });
    }
  }

  // 若配置了 PC 联动节点，探测远端 Desk Hub 与 Wake Guard
  const pcNode = cfgCheck.config && cfgCheck.config.pcNode && cfgCheck.config.pcNode.host
    ? cfgCheck.config.pcNode
    : null;
  if (pcNode) {
    const pcHost = String(pcNode.host).trim();
    const pcPort = Number(pcNode.port) || 8899;
    const hubRes = await httpProbe(`http://${pcHost}:${pcPort}/api/health`, { timeoutMs: 2000 });
    if (hubRes.ok && hubRes.status === 200) {
      checks.push({
        name: 'PC 端 Desk Hub 联动',
        status: 'PASS',
        detail: `${pcHost}:${pcPort} 在线 (${hubRes.latencyMs}ms)`
      });
    } else {
      const wakePort = Number(pcNode.wakePort) || 8898;
      const wgRes = await httpProbe(`http://${pcHost}:${wakePort}/api/wake-health`, { timeoutMs: 2000 });
      checks.push({
        name: 'PC 端 Desk Hub 联动',
        status: 'WARN',
        detail: wgRes.ok && wgRes.status === 200
          ? `Desk Hub (${pcHost}:${pcPort}) 未运行，但 Wake Guard (:${wakePort}) 在线，平板可直接一键拉起服务`
          : `PC 主机或 Desk Hub 离线 (${pcHost}:${pcPort} / :${wakePort} 均不可达)，当前纯边缘自治运行`
      });
    }
  }

  const summary = {
    pass: checks.filter(c => c.status === 'PASS').length,
    warn: checks.filter(c => c.status === 'WARN').length,
    fail: checks.filter(c => c.status === 'FAIL').length
  };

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
    summary,
    checks
  };
}

function formatDoctorReport(report) {
  const lines = [];
  lines.push('==================================================');
  lines.push(`  Desk Core Doctor 诊断报告 (:${report.port})`);
  lines.push('==================================================');
  for (const c of report.checks) {
    const badge = c.status === 'PASS' ? '[PASS]' : (c.status === 'WARN' ? '[WARN]' : '[FAIL]');
    lines.push(`${badge} ${c.name}: ${c.detail}`);
    if (c.fix) lines.push(`       -> 建议修复: ${c.fix}`);
  }
  lines.push('--------------------------------------------------');
  lines.push(`本机访问: ${report.endpoints.local}  |  本机扫码配对: ${report.endpoints.qr}`);
  if (report.endpoints.lan.length) lines.push(`局域网入口: ${report.endpoints.lan.join(', ')}`);
  if (report.endpoints.tailscale.length) lines.push(`Tailscale 入口: ${report.endpoints.tailscale.join(', ')}`);
  lines.push(`汇总: PASS ${report.summary.pass} · WARN ${report.summary.warn} · FAIL ${report.summary.fail}`);
  lines.push('==================================================');
  return lines.join('\n');
}

if (require.main === module) {
  const asJson = process.argv.includes('--json');
  runDoctorDiagnostics()
    .then((report) => {
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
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
  diagnoseAuthToken,
  isTailscaleIPv4
};
