'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-doctor-e2e-'));
process.env.DESK_CORE_DATA_DIR = TEST_DATA_DIR;
delete process.env.DESK_CORE_TOKEN;
delete process.env.DESK_HUB_TOKEN;

const { DEFAULT_CORE_CONFIG, normalizePcNode, saveConfig } = require('../src/config');
const { createDeskCoreServer } = require('../server');
const { runDoctorDiagnostics, formatDoctorReport, resolvePcProbeTargets, isTailscaleIPv4 } = require('../scripts/doctor');

test.after(() => {
  try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch (_) {}
});

test('desk-core doctor 真实 HTTP + 真实 Schema 端到端：命中 PC 联动探活、忽略通用 PORT 且绝不泄露明文口令', async () => {
  // 1. 起一个真实本地 PC Desk Hub 探活桩服务器
  let pcHubHit = 0;
  const pcHubSrv = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      pcHubHit += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: '4.2.0' }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => pcHubSrv.listen(0, '127.0.0.1', r));
  const pcHubPort = pcHubSrv.address().port;

  // 2. 起一个真实本地 Wake Guard 探活桩服务器（用于验证 Hub 下线后降级探活 /api/wake-health）
  let wakeHit = 0;
  const wakeSrv = http.createServer((req, res) => {
    if (req.url === '/api/wake-health') {
      wakeHit += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, guard: true, authError: false }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => wakeSrv.listen(0, '127.0.0.1', r));
  const wakePort = wakeSrv.address().port;

  // 3. 经由真实 saveConfig + normalizePcNode 落盘真实 core-config.json（绝不伪造 host/port 假字段）
  const realCfg = {
    ...DEFAULT_CORE_CONFIG,
    pcNode: normalizePcNode({
      enabled: true,
      name: 'Test-PC',
      baseUrl: `http://127.0.0.1:${pcHubPort}`,
      wakeServiceUrl: `http://127.0.0.1:${wakePort}/api/wake-service`
    })
  };
  saveConfig(path.join(TEST_DATA_DIR, 'core-config.json'), realCfg);
  assert.equal('host' in realCfg.pcNode, false, '真实 schema 中 pcNode 不含 host 字段');

  const secretTok = 'REAL-E2E-CORE-DOCTOR-TOKEN-884422';
  fs.writeFileSync(path.join(TEST_DATA_DIR, 'auth-token'), secretTok + '\n', 'utf8');

  const coreSrv = createDeskCoreServer();
  await new Promise(r => coreSrv.listen(0, '127.0.0.1', r));
  const corePort = coreSrv.address().port;

  try {
    // 使用真实 defaultHttpProbe 直连真实服务器（零 HTTP Mock）
    const report = await runDoctorDiagnostics({
      dataDir: TEST_DATA_DIR,
      port: corePort,
      env: { PORT: '59999' } // 注入无关通用 PORT，验证不会被错误劫持
    });

    assert.equal(report.summary.fail, 0);
    assert.equal(report.auth.hasToken, true);
    assert.equal(report.auth.tokenLength, secretTok.length);
    assert.equal(report.live.failClosed, false);
    assert.ok(pcHubHit >= 1, 'doctor 必须基于真实 pcNode.baseUrl 实际探测 PC Desk Hub');

    const pcItem = report.checks.find(c => c.name === 'PC 端 Desk Hub 联动');
    assert.ok(pcItem);
    assert.equal(pcItem.status, 'PASS');

    const txt = formatDoctorReport(report);
    const jsonStr = JSON.stringify(report);
    assert.equal(txt.includes(secretTok), false, '文本报告绝不得泄露明文口令');
    assert.equal(jsonStr.includes(secretTok), false, 'JSON 报告绝不得泄露明文口令');
    assert.equal(isTailscaleIPv4('192.168.1.10'), false);

    // 验证当 PC Desk Hub 下线时，自动降级探测真实 wakeServiceUrl -> /api/wake-health
    await new Promise(r => pcHubSrv.close(r));
    const report2 = await runDoctorDiagnostics({ dataDir: TEST_DATA_DIR, port: corePort, env: {} });
    assert.ok(wakeHit >= 1, 'PC Hub 离线时应自动通过真实 wakeServiceUrl 探测 /api/wake-health');
    const pcItem2 = report2.checks.find(c => c.name === 'PC 端 Desk Hub 联动');
    assert.equal(pcItem2.status, 'WARN');
    assert.match(pcItem2.detail, /Wake Guard.*在线/);

    // 显式验证 env.PORT 不会影响默认端口解析
    const defaultPortReport = await runDoctorDiagnostics({
      dataDir: TEST_DATA_DIR,
      env: { PORT: '59999' },
      httpProbe: async () => ({ ok: false, status: 0, error: 'ECONNREFUSED' })
    });
    assert.equal(defaultPortReport.port, 8890, 'doctor 必须仅认 DESK_CORE_PORT，忽略通用 PORT');
    assert.ok(resolvePcProbeTargets(realCfg.pcNode).hubHealthUrl.endsWith('/api/health'));
  } finally {
    await new Promise(r => coreSrv.close(r));
    try { await new Promise(r => pcHubSrv.close(r)); } catch (_) {}
    await new Promise(r => wakeSrv.close(r));
  }
});

test('desk-core doctor 真实服务器 Fail-Closed 熔断契约：读取 /api/health 的 authError 直接判本机服务 FAIL', async () => {
  const tokenFile = path.join(TEST_DATA_DIR, 'auth-token');
  const coreSrv = createDeskCoreServer();
  await new Promise(r => coreSrv.listen(0, '127.0.0.1', r));
  const corePort = coreSrv.address().port;

  try {
    // 先写 off 清空进程内文件缓存，再破坏为空文件，使真实服务器进入 Fail-Closed 熔断态
    fs.writeFileSync(tokenFile, 'off\n', 'utf8');
    await fetch(`http://127.0.0.1:${corePort}/api/health`);
    fs.writeFileSync(tokenFile, '', 'utf8');

    const rawHealth = await (await fetch(`http://127.0.0.1:${corePort}/api/health`)).json();
    assert.equal(rawHealth.authError, true, '真实 /api/health 熔断字段为 authError');
    assert.equal('failClosed' in rawHealth, false, '真实 /api/health 不含 failClosed 字段');

    const report = await runDoctorDiagnostics({
      dataDir: TEST_DATA_DIR,
      port: corePort,
      env: {}
    });

    assert.equal(report.auth.failClosed, true);
    assert.equal(report.live.failClosed, true, 'doctor 必须从真实 /api/health.authError 识别出 Fail-Closed');
    const localSvc = report.checks.find(c => c.name === '本机 Desk Core 服务');
    const localAuth = report.checks.find(c => c.name === '本机接口鉴权自洽性');
    const tokenItem = report.checks.find(c => c.name === '访问口令与 Fail-Closed');
    assert.equal(localSvc.status, 'FAIL', '熔断时「本机 Desk Core 服务」本身必须直接判 FAIL，绝不撒谎报 PASS');
    assert.equal(localAuth.status, 'FAIL');
    assert.equal(tokenItem.status, 'FAIL');
    assert.ok(report.summary.fail >= 3);
  } finally {
    await new Promise(r => coreSrv.close(r));
  }
});
