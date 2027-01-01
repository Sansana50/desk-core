'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createMcpHandler, resolveRuntimeConfig, summarizeDeskPresence } = require('../mcp/server');

async function startTempCoreServer() {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-core-mcp-test-'));
  const testToken = 'mcp_test_secret_token_2026';
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  const prevToken = process.env.DESK_CORE_TOKEN;
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  process.env.DESK_CORE_TOKEN = testToken;

  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token: testToken,
    close: async () => {
      await new Promise((resolve) => srv.close(resolve));
      if (prevDataDir === undefined) delete process.env.DESK_CORE_DATA_DIR;
      else process.env.DESK_CORE_DATA_DIR = prevDataDir;
      if (prevToken === undefined) delete process.env.DESK_CORE_TOKEN;
      else process.env.DESK_CORE_TOKEN = prevToken;
      delete require.cache[serverModPath];
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  };
}

function openVoiceSseClient(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(`${baseUrl}/api/voice/stream?role=voice`, {
      headers: { 'X-DeskCore-Token': token }
    }, (res) => {
      let buf = '';
      let curEvent = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) {
            curEvent = '';
          } else if (line.startsWith('event:')) {
            curEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            try {
              events.push({ event: curEvent, data: JSON.parse(line.slice(5).trim()) });
            } catch (_) {}
          }
        }
      });
      resolve({
        events,
        close: () => {
          req.destroy();
          res.destroy();
        }
      });
    });
    req.on('error', reject);
  });
}

test('summarizeDeskPresence extracts presence, PC dock, and optional health cleanly', () => {
  const summary = summarizeDeskPresence({
    host: { hostname: 'WORKSTATION', cpuPercent: 22, memPercent: 48, gpu: { name: 'RTX 5060', tempC: 45 } },
    media: { playing: true, app: 'Salt Player', title: 'Track A', artist: 'Artist B' },
    weather: { city: 'Shanghai', tempC: 19, text: '晴', humidity: 50 },
    core: {
      version: '1.7.0',
      mode: 'pc-docked',
      pcOnline: true,
      pcName: 'WORKSTATION',
      pcLatencyMs: 28,
      voiceClients: 1,
      voice: { state: 'idle' },
      extensions: { voice: true, esp32: true, miHealth: true },
      sensors: {
        primary: { device: 'esp32-desk', label: '书桌雷达', online: true, presence: true, tempC: 23.4, humidity: 47, lightLux: 210, updatedAt: 1000 }
      },
      edge: { memPercent: 78, memAvailableGB: 0.72, swapUsedGB: 0.85, uptimeSec: 3600 },
      reminders: [{ id: 'r1', text: '喝水', triggerAt: 2000 }],
      miHealth: { hasData: true, disabled: false, date: '2026-12-31', steps: 9800, stepGoal: 8000, heartLatest: 74, sleepText: '7小时' }
    }
  }, { includeHealth: true, includeReminders: true });

  assert.equal(summary.mode, 'pc-docked');
  assert.equal(summary.voiceClientsOnline, 1);
  assert.equal(summary.presence.atDesk, true);
  assert.equal(summary.presence.tempC, 23.4);
  assert.equal(summary.pc.mediaTitle, 'Track A');
  assert.equal(summary.reminders.length, 1);
  assert.equal(summary.miHealth.steps, 9800);
});

test('MCP handler end-to-end: initialize, tools/list, notify_card, create_reminder, speak & ask_user_by_voice', async () => {
  const env = await startTempCoreServer();
  let sseClient = null;
  try {
    const handler = createMcpHandler({ coreUrl: env.baseUrl, coreToken: env.token });

    // 1. initialize + ping + tools/list
    const initRes = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    });
    assert.equal(initRes.result.protocolVersion, '2024-11-05');
    assert.equal(initRes.result.serverInfo.name, 'desk-core-mcp');

    const notifRes = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });
    assert.equal(notifRes, null);

    const listRes = await handler.handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = listRes.result.tools.map(t => t.name);
    assert.deepEqual(names, ['speak', 'ask_user_by_voice', 'get_desk_presence', 'notify_card', 'wake_pc', 'create_reminder']);

    // 2. notify_card + create_reminder
    const cardRes = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'notify_card', arguments: { source: 'Claude', title: 'Build Passed', body: 'All 42 tests green, code 123456' } }
    });
    assert.equal(cardRes.result.isError, false);
    assert.equal(cardRes.result.structuredContent.ok, true);
    assert.equal(cardRes.result.structuredContent.item.otp, '123456');

    const remRes = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'create_reminder', arguments: { text: '检查测试结果', delayMin: 15 } }
    });
    assert.equal(remRes.result.isError, false);
    assert.equal(remRes.result.structuredContent.ok, true);

    // 3. speak & ask_user_by_voice when no Desk Voice SSE client is connected -> immediate graceful fallback
    const offlineSpeak = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'speak', arguments: { text: '任务完成啦' } }
    });
    assert.equal(offlineSpeak.result.isError, false);
    assert.equal(offlineSpeak.result.structuredContent.deliveredToVoice, false);
    assert.equal(offlineSpeak.result.structuredContent.fallbackNotified, true);

    const offlineAsk = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'ask_user_by_voice', arguments: { prompt: '是否继续部署？', timeoutSec: 10 } }
    });
    assert.equal(offlineAsk.result.isError, false);
    assert.equal(offlineAsk.result.structuredContent.answered, false);
    assert.equal(offlineAsk.result.structuredContent.reason, 'no_voice_client');

    // 4. Connect simulated Desk Voice SSE client (?role=voice)
    sseClient = await openVoiceSseClient(env.baseUrl, env.token);
    await new Promise(r => setTimeout(r, 80));

    // Report presence via get_desk_presence
    const presenceRes = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'get_desk_presence', arguments: { includeReminders: true } }
    });
    assert.equal(presenceRes.result.isError, false);
    assert.equal(presenceRes.result.structuredContent.voiceClientsOnline, 1);
    assert.equal(presenceRes.result.structuredContent.reminders.length, 1);

    // Online speak -> broadcasts SSE event: speak
    const onlineSpeak = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'speak', arguments: { text: '编译全部通过', source: 'Antigravity', chime: true } }
    });
    assert.equal(onlineSpeak.result.structuredContent.deliveredToVoice, true);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(sseClient.events.some(e => e.event === 'speak' && e.data.text === '编译全部通过'));

    // Online ask_user_by_voice -> receives SSE event: ask and resolves when Desk Voice posts /api/voice/ask/reply
    const askPromise = handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'ask_user_by_voice', arguments: { prompt: '需要现在推送到 GitHub 吗？', timeoutSec: 10, source: 'Antigravity' } }
    });
    await new Promise(r => setTimeout(r, 80));
    const askEv = sseClient.events.find(e => e.event === 'ask');
    assert.ok(askEv && askEv.data.askId, 'expected SSE ask event');

    const replyResp = await fetch(`${env.baseUrl}/api/voice/ask/reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeskCore-Token': env.token
      },
      body: JSON.stringify({
        askId: askEv.data.askId,
        answered: true,
        text: '好的，现在推送吧',
        speaker: { name: '主人', role: 'owner', verified: true, isOwner: true, score: 0.89 }
      })
    });
    assert.equal(replyResp.status, 200);

    const askDone = await askPromise;
    assert.equal(askDone.result.isError, false);
    assert.equal(askDone.result.structuredContent.answered, true);
    assert.equal(askDone.result.structuredContent.text, '好的，现在推送吧');
    assert.equal(askDone.result.structuredContent.speaker.isOwner, true);

    // 5. ask_user_by_voice schema 必须暴露 kind: ['open', 'confirm']，且默认透传 'open'
    const askTool = listRes.result.tools.find(t => t.name === 'ask_user_by_voice');
    assert.deepEqual(askTool.inputSchema.properties.kind.enum, ['open', 'confirm']);
    const confirmAskP = handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'ask_user_by_voice', arguments: { prompt: '确认发版？', kind: 'confirm', timeoutSec: 10, source: 'Antigravity' } }
    });
    await new Promise(r => setTimeout(r, 80));
    const askEv2 = sseClient.events.filter(e => e.event === 'ask').pop();
    assert.equal(askEv2.data.kind, 'confirm');
    assert.equal(askEv.data.kind, 'open');
    await fetch(`${env.baseUrl}/api/voice/ask/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskCore-Token': env.token },
      body: JSON.stringify({ askId: askEv2.data.askId, answered: true, text: '确认' })
    });
    await confirmAskP;
  } finally {
    if (sseClient) sseClient.close();
    await env.close();
  }
});

test('MCP stdio subprocess responds cleanly over newline-delimited JSON-RPC', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, DESK_CORE_URL: 'http://127.0.0.1:1' }
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });

  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1.0' } }
  }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }) + '\n');
  child.stdin.end();

  await new Promise((resolve) => child.on('close', resolve));
  const lines = out.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 10);
  assert.equal(lines[0].result.protocolVersion, '2025-03-26');
  assert.equal(lines[1].id, 11);
  assert.deepEqual(lines[1].result, {});
});

test('MCP handler dynamically reloads DESK_CORE_TOKEN_FILE without restarting the process', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-mcp-tokfile-'));
  const tokFile = path.join(tmpDir, 'pad-auth-token');
  const seenTokens = [];
  try {
    const cfg = resolveRuntimeConfig({ DESK_CORE_URL: 'http://192.168.1.99:8890', DESK_CORE_TOKEN_FILE: tokFile });
    assert.equal(cfg.tokenFile, tokFile);
    assert.equal(cfg.coreToken, '');

    const handler = createMcpHandler({
      ...cfg,
      fetchImpl: async (url, opts) => {
        seenTokens.push(opts.headers['X-DeskCore-Token'] || '');
        if (opts.headers['X-DeskCore-Token'] !== 'rotated-pad-tok-2') {
          return { ok: false, status: 401, text: async () => JSON.stringify({ ok: false, msg: '访问口令无效' }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ core: { mode: 'autonomous' } }) };
      }
    });

    // 首次文件尚不存在 -> 收到 401 且错误提示指引写入 tokenFile
    const r1 = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'get_desk_presence', arguments: {} }
    });
    assert.equal(r1.result.isError, true);
    assert.match(r1.result.content[0].text, /pad-auth-token/);

    // 运行期写入最新平板口令 -> 无需重启 handler 立刻调用成功
    fs.writeFileSync(tokFile, 'rotated-pad-tok-2\n', 'utf8');
    const r2 = await handler.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'get_desk_presence', arguments: {} }
    });
    assert.equal(r2.result.isError, false);
    assert.equal(r2.result.structuredContent.mode, 'autonomous');
    assert.deepEqual(seenTokens, ['', 'rotated-pad-tok-2']);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});
