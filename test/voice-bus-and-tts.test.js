'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createAuditLogStore } = require('../src/audit-log');
const { createVoiceBus } = require('../src/voice-bus');
const {
  isSafeTtsEndpointUrl,
  buildOpenAiSpeechUrl,
  parseEdgeRateToSpeed,
  synthesizeWithFallback
} = require('../src/tts-router');

function createMockSseRes(eventsOut) {
  let buf = '';
  let curEv = '';
  return {
    writableEnded: false,
    write(chunk) {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) curEv = '';
        else if (line.startsWith('event:')) curEv = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          try { eventsOut.push({ event: curEv, data: JSON.parse(line.slice(5).trim()) }); } catch (_) {}
        }
      }
    },
    end() { this.writableEnded = true; }
  };
}

test('voice-bus 单点结算严格时序：先广播上一题 ask-settled 再激活下一题 ask，且独立 state=asking', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-vbus-'));
  const audit = createAuditLogStore({ filePath: path.join(tmpDir, 'audit.jsonl'), maxEntries: 50 });
  const events = [];
  const bus = createVoiceBus({ auditLog: audit });
  const res = createMockSseRes(events);
  bus.registerSseClient(res, 'voice', () => bus.unregisterSseClient(res));

  try {
    const a = bus.enqueueVoiceAsk({ prompt: 'A 确认部署？', kind: 'confirm', riskLevel: 'low', timeoutSec: 10, source: 'AgentA' });
    const b = bus.enqueueVoiceAsk({ prompt: 'B 确认重启？', kind: 'confirm', riskLevel: 'high', timeoutSec: 10, source: 'AgentB' });
    assert.equal(a.queued, false);
    assert.equal(b.queued, true);
    assert.equal(bus.getVoiceState().state, 'asking', '活跃提问必须使用独立 asking 状态而非 speaking');
    assert.equal(bus.getActiveAskSnapshot().askId, a.askId);

    events.length = 0;
    bus.settlePendingVoiceAsk(a.askId, {
      ok: true,
      askId: a.askId,
      answered: true,
      approved: true,
      inputMethod: 'knob',
      reason: 'knob_confirm',
      speaker: { channel: 'esp32-knob', device: 'esp32-desk', verified: false, isOwner: null, score: null }
    });
    await a.replyPromise;

    const settledIdx = events.findIndex(e => e.event === 'ask-settled' && e.data.askId === a.askId);
    const nextAskIdx = events.findIndex(e => e.event === 'ask' && e.data.askId === b.askId);
    assert.ok(settledIdx >= 0, '必须广播 A 的 ask-settled');
    assert.ok(nextAskIdx > settledIdx, `ask-settled(A) [${settledIdx}] 必须严格先于下一题 ask(B) [${nextAskIdx}]`);

    // 模拟 B 超时/断连同样通过单点出口广播 ask-settled 并回 idle
    events.length = 0;
    bus.settlePendingVoiceAsk(b.askId, {
      ok: true,
      askId: b.askId,
      answered: false,
      text: '',
      reason: 'caller_disconnected',
      speaker: null
    });
    await b.replyPromise;
    assert.ok(events.some(e => e.event === 'ask-settled' && e.data.askId === b.askId && e.data.reason === 'caller_disconnected'));
    assert.equal(bus.getVoiceState().state, 'idle');

    // 审计日志持久化且可查
    const rows = audit.list(10);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].askId, b.askId);
    assert.equal(rows[1].approved, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('voice-bus L1 浏览器审批承接与 ui-cmd 环形队列 sinceCmd 重放', async () => {
  const events = [];
  const bus = createVoiceBus();
  const uiRes = createMockSseRes(events);
  bus.registerSseClient(uiRes, 'ui', () => bus.unregisterSseClient(uiRes));

  // 即使没有 Android role=voice，有在线 role=ui 浏览器时也能承接 MCP 审批（L1 闭环）
  const enq = bus.enqueueVoiceAsk({ prompt: '允许推送？', kind: 'confirm', timeoutSec: 15, source: 'Claude' });
  assert.equal(enq.deliveryTarget, 'browser');
  assert.ok(events.some(e => e.event === 'ask' && e.data.deliveryTarget === 'browser'));

  bus.settlePendingVoiceAsk(enq.askId, {
    ok: true,
    askId: enq.askId,
    answered: true,
    approved: true,
    inputMethod: 'browser',
    reason: 'browser_confirm'
  });
  const done = await enq.replyPromise;
  assert.equal(done.approved, true);

  // ui-cmd 环形队列按 sinceId 精确重放
  const c1 = bus.dispatchUiCommand('wake-standby', 'r1');
  const c2 = bus.dispatchUiCommand('enter-standby', 'r2');
  const c3 = bus.dispatchUiCommand('wake-standby', 'r3');
  const replayed = bus.getUiCommandsSince(c1.id);
  assert.deepEqual(replayed.map(x => x.id), [c2.id, c3.id]);
});

test('tts-router OpenAI-compatible 端点校验、Edge 失效自动热备与首选切换', async () => {
  assert.equal(isSafeTtsEndpointUrl('http://169.254.169.254/latest').ok, false, '必须拦截云元数据地址');
  assert.equal(isSafeTtsEndpointUrl('http://192.168.1.50:8880/v1').ok, true, '允许局域网 PC 本地 TTS');
  assert.equal(buildOpenAiSpeechUrl('http://192.168.1.50:8880'), 'http://192.168.1.50:8880/v1/audio/speech');
  assert.equal(buildOpenAiSpeechUrl('http://192.168.1.50:8880/v1'), 'http://192.168.1.50:8880/v1/audio/speech');
  assert.equal(parseEdgeRateToSpeed('+10%'), 1.1);

  const mockMp3 = Buffer.from('ID3-MOCK-OPENAI-MP3');
  const calledUrls = [];
  const fakeFetch = async (url, opts) => {
    calledUrls.push({ url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/mpeg' },
      arrayBuffer: async () => mockMp3
    };
  };

  // Edge 失败时自动容灾切到 OpenAI-compatible，绝不返回 502 静音
  const fallbackRes = await synthesizeWithFallback('你好，构建已完成', {
    ttsConfig: {
      provider: 'edge',
      openaiBaseUrl: 'http://127.0.0.1:8880/v1',
      openaiApiKey: 'sk-local-test',
      openaiModel: 'kokoro-v1',
      openaiVoice: 'zf_xiaoxiao'
    },
    edgeSynthesizer: async () => { throw new Error('Edge 403 upstream changed'); },
    fetchImpl: fakeFetch
  });
  assert.equal(fallbackRes.usedProvider, 'openai');
  assert.equal(fallbackRes.fallbackUsed, true);
  assert.equal(fallbackRes.buffer.toString(), 'ID3-MOCK-OPENAI-MP3');
  assert.equal(calledUrls[0].url, 'http://127.0.0.1:8880/v1/audio/speech');
  assert.equal(calledUrls[0].auth, 'Bearer sk-local-test');
  assert.equal(calledUrls[0].body.model, 'kokoro-v1');
});

test('HTTP E2E：高风险审批拦截裸旋钮、浏览器 L1 审批闭环、审计日志接口与新装干净默认面', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-v18-e2e-'));
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'v18-e2e-tok';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v18-e2e-tok' };

  // 1. 验证全新安装默认面干净（voice=true 支撑 L1，esp32/miHealth/lifeMemory 默认关闭不扰民）
  const initExt = await (await fetch(`${base}/api/extensions`, { headers: hdr })).json();
  assert.equal(initExt.extensions.voice, true);
  assert.equal(initExt.extensions.esp32, false);
  assert.equal(initExt.extensions.miHealth, false);
  assert.equal(initExt.extensions.lifeMemory, false);

  // 打开 esp32 以便测试高风险旋钮拦截；仅连 role=ui 模拟 L1 纯浏览器无 APK 场景
  await fetch(`${base}/api/extensions`, { method: 'POST', headers: hdr, body: JSON.stringify({ esp32: true, voice: true }) });
  const uiSse = http.get(`${base}/api/voice/stream?role=ui&token=v18-e2e-tok`, (res) => { res.resume(); });

  try {
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.uiClients >= 1) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // 2. 发起高风险确认提问（无 APK，直接由 L1 浏览器承接）
    const askP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '确认删除生产数据库？', kind: 'confirm', riskLevel: 'high', timeoutSec: 15, source: 'Claude' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 60));

    // 3. 裸旋钮短按必须被拦截，且响应体回传 pendingAsk 供板载灯与 askId 绑定
    const knobRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'click', knobSteps: 1 })
    })).json();
    assert.equal(knobRes.knobAction.action, 'high_risk_blocked');
    assert.ok(knobRes.pendingAsk && knobRes.pendingAsk.askId);

    // 4. 浏览器触摸确认批准
    const replyRes = await (await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        askId: knobRes.pendingAsk.askId,
        answered: true,
        approved: true,
        inputMethod: 'browser',
        reason: 'browser_confirm'
      })
    })).json();
    assert.equal(replyRes.settled, true);

    const askDone = await askP;
    assert.equal(askDone.answered, true);
    assert.equal(askDone.approved, true);
    assert.equal(askDone.inputMethod, 'browser');

    // 5. 审计日志接口必须记录高风险拦截与浏览器批准两条记录
    const auditRes = await (await fetch(`${base}/api/audit-log?limit=10`, { headers: hdr })).json();
    assert.ok(auditRes.items.some(x => x.type === 'knob_high_risk_blocked'));
    assert.ok(auditRes.items.some(x => x.type === 'mcp_ask' && x.approved === true && x.inputMethod === 'browser'));
  } finally {
    uiSse.destroy();
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevDataDir === undefined) delete process.env.DESK_CORE_DATA_DIR;
    else process.env.DESK_CORE_DATA_DIR = prevDataDir;
    delete require.cache[serverModPath];
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});
