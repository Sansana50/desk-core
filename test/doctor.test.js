'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runDoctorDiagnostics, formatDoctorReport, isTailscaleIPv4 } = require('../scripts/doctor');

test('desk-core doctor 正常态诊断：校验全部项目通过且绝不在报告或 JSON 中泄露明文口令', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-doc-ok-'));
  const secretTok = 'SUPER-SECRET-CORE-DOCTOR-TOKEN-987654';
  try {
    fs.writeFileSync(path.join(tmpDir, 'auth-token'), secretTok + '\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'core-config.json'), JSON.stringify({ pcNode: { host: '192.168.1.50', port: 8899 } }), 'utf8');

    const report = await runDoctorDiagnostics({
      dataDir: tmpDir,
      port: 8890,
      env: {},
      httpProbe: async (url, { headers } = {}) => {
        if (url === 'http://127.0.0.1:8890/api/health') {
          return { ok: true, status: 200, latencyMs: 3, json: { ok: true, version: '1.7.0', mode: 'pc-docked', pcOnline: true, voiceClients: 1, authStatus: 'file', failClosed: false } };
        }
        if (url === 'http://127.0.0.1:8890/api/status') {
          assert.equal(headers['X-DeskCore-Token'], secretTok);
          return { ok: true, status: 200, latencyMs: 4, json: { ok: true } };
        }
        if (url === 'http://192.168.1.50:8899/api/health') {
          return { ok: true, status: 200, latencyMs: 8, json: { ok: true } };
        }
        return { ok: false, status: 0, error: 'unexpected' };
      }
    });

    assert.equal(report.summary.fail, 0);
    assert.equal(report.auth.hasToken, true);
    assert.equal(report.auth.tokenLength, secretTok.length);
    assert.equal(report.live.voiceClients, 1);

    const txt = formatDoctorReport(report);
    const jsonStr = JSON.stringify(report);
    assert.equal(txt.includes(secretTok), false, '文本报告绝不得泄露明文口令');
    assert.equal(jsonStr.includes(secretTok), false, 'JSON 报告绝不得泄露明文口令');
    assert.equal(isTailscaleIPv4('192.168.1.10'), false);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('desk-core doctor 故障态诊断：精准识别 Fail-Closed 损坏口令文件与损坏 JSON 配置并给出修复建议', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-doc-fail-'));
  try {
    // 故意写入空口令文件与坏 JSON 配置
    fs.writeFileSync(path.join(tmpDir, 'auth-token'), '', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'core-config.json'), '{broken json', 'utf8');

    const report = await runDoctorDiagnostics({
      dataDir: tmpDir,
      port: 8890,
      env: {},
      httpProbe: async () => ({ ok: false, status: 0, error: 'ECONNREFUSED' })
    });

    assert.ok(report.summary.fail >= 2, '空 auth-token 与损坏 JSON 均应标 FAIL');
    assert.equal(report.auth.failClosed, true);
    const authItem = report.checks.find(c => c.name.includes('Fail-Closed'));
    assert.equal(authItem.status, 'FAIL');
    assert.match(authItem.fix, /auth-token/);
    const cfgItem = report.checks.find(c => c.name.includes('配置文件'));
    assert.equal(cfgItem.status, 'FAIL');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});
