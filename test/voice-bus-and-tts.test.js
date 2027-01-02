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

    // 3. 裸旋钮短按必须被拦截，且响应体回传 pendingAsk（严禁泄漏 browserNonce）
    const knobRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'click', knobSteps: 1 })
    })).json();
    assert.equal(knobRes.knobAction.action, 'high_risk_blocked');
    assert.ok(knobRes.pendingAsk && knobRes.pendingAsk.askId);
    assert.equal(knobRes.pendingAsk.browserNonce, undefined, 'ESP32 /api/sensor/report 绝不可泄漏 browserNonce');

    // 3b. P0-1b 守卫：缺少或伪造 browserNonce 的浏览器审批必须被 403 拒绝
    const forgedBrowserResp = await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        askId: knobRes.pendingAsk.askId,
        browserNonce: 'forged-nonce-123',
        answered: true,
        approved: true,
        inputMethod: 'browser',
        reason: 'browser_confirm'
      })
    });
    assert.equal(forgedBrowserResp.status, 403);
    const forgedJson = await forgedBrowserResp.json();
    assert.equal(forgedJson.reason, 'invalid_browser_nonce');

    // 3c. P0-2 守卫：存在活跃审批时，外部 /api/voice/state 冲回 idle 与 demo-voice 均须返回 409 Conflict
    const clobberStateResp = await fetch(`${base}/api/voice/state`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ state: 'idle' })
    });
    assert.equal(clobberStateResp.status, 409);
    const demoConflictResp = await fetch(`${base}/api/action`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ action: 'demo-voice' })
    });
    assert.equal(demoConflictResp.status, 409);

    // 4. 从已认证 /api/status 获取绑定当前 askId 的 browserNonce 完成浏览器触摸确认批准
    const stJson = await (await fetch(`${base}/api/status`, { headers: hdr })).json();
    assert.ok(stJson.core.activeAsk && stJson.core.activeAsk.browserNonce, '已认证 /api/status 应提供 browserNonce');
    const replyRes = await (await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        askId: knobRes.pendingAsk.askId,
        browserNonce: stJson.core.activeAsk.browserNonce,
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

    // 5. 审计日志接口必须记录高风险拦截、伪造 nonce 拦截与浏览器批准记录
    const auditRes = await (await fetch(`${base}/api/audit-log?limit=10`, { headers: hdr })).json();
    assert.ok(auditRes.items.some(x => x.type === 'knob_high_risk_blocked'));
    assert.ok(auditRes.items.some(x => x.type === 'voice_ask_nonce_blocked'));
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

test('红队回归 P0-1a/1c/3：Kotlin 原始声纹契约、全局口令下声纹库同步、跨机伪造拦截与 /api/ai/test 防 Key 外泄', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-v20-rt-'));
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'v20-rt-secret-tok';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v20-rt-secret-tok' };

  // 搭建一个“攻击者捕获服务器”，验证 /api/ai/test 绝不会向新地址回填已存密钥
  let exfilHits = 0;
  const trapSrv = http.createServer((req, res) => {
    exfilHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => trapSrv.listen(0, '127.0.0.1', r));
  const trapUrl = `http://127.0.0.1:${trapSrv.address().port}/v1`;

  let voiceNonceReceived = '';
  const voiceSse = http.get(`${base}/api/voice/stream?role=voice&token=v20-rt-secret-tok`, (res) => {
    let buf = '';
    let curEv = '';
    res.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) curEv = '';
        else if (line.startsWith('event:')) curEv = line.slice(6).trim();
        else if (line.startsWith('data:') && curEv === 'ask') {
          try {
            const obj = JSON.parse(line.slice(5).trim());
            if (obj.voiceNonce) voiceNonceReceived = obj.voiceNonce;
          } catch (_) {}
        }
      }
    });
  });

  try {
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.voiceClients >= 1) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // 1. P0-3：保存已存 API Key 后，用自定义新 BaseURL 调用 /api/ai/test 不传 key 必须 400 且 0 出站
    await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        aiRouter: {
          provider: 'cloud',
          cloudApiBase: 'https://api.deepseek.com/v1',
          cloudModel: 'deepseek-chat',
          cloudApiKey: 'dummy-cloud-secret-val'
        },
        tts: {
          provider: 'openai',
          openaiBaseUrl: 'http://192.168.1.50:8880/v1',
          openaiApiKey: 'dummy-tts-secret-val',
          openaiModel: 'kokoro',
          openaiVoice: 'zf_xiaoxiao'
        }
      })
    });
    const exfilResp = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ provider: 'cloud', cloudApiBase: trapUrl })
    });
    assert.equal(exfilResp.status, 400);
    assert.equal((await exfilResp.json()).reason, 'custom_base_requires_explicit_key');
    assert.equal(exfilHits, 0, '绝不可向攻击者新 BaseURL 发起任何携带旧 Key 的出站请求');

    const metaResp = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ provider: 'cloud', cloudApiBase: 'http://169.254.169.254/latest', cloudApiKey: 'sk-x' })
    });
    assert.equal(metaResp.status, 400);

    // 验证 OpenAI TTS 配置完整持久化且不回传明文 Key
    const cfgOut = await (await fetch(`${base}/api/core/config`, { headers: hdr })).json();
    assert.equal(cfgOut.tts.provider, 'openai');
    assert.equal(cfgOut.tts.hasOpenaiApiKey, true);
    assert.equal(cfgOut.tts.openaiApiKey, undefined);

    // 2. P0-1c：全局口令开启时，本机回环上报 enrolledCount=2 必须生效并持久化
    await fetch(`${base}/api/assistant/command`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        text: '现在几点了',
        speaker: { name: '主人', role: 'owner', score: 0.92, verified: true, enrolledCount: 2 }
      })
    });
    const vc = await (await fetch(`${base}/api/voice/config`, { headers: hdr })).json();
    assert.equal(vc.voice.knownEnrolledCount, 2, '启用全局口令时本机回环仍须正常同步 knownEnrolledCount');

    // 3. P0-1a：发起高风险提问并依次测试非主人、未认证、代理头伪造主人与真实 Kotlin 主人（即使不含 isOwner 字段）
    const askP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '确认重启主力机？', kind: 'confirm', riskLevel: 'high', timeoutSec: 15, source: 'Antigravity' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 80));
    const activeSnap = (await (await fetch(`${base}/api/voice/ask`, { headers: hdr })).json()).activeAsk;
    assert.ok(activeSnap && activeSnap.askId);
    assert.ok(voiceNonceReceived.length >= 16, 'role=voice SSE 应收到一次性 voiceNonce');

    // 非主人成员必须 403
    const memResp = await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        askId: activeSnap.askId,
        answered: true,
        text: '确认',
        speaker: { name: '家人', role: 'member', score: 0.88, verified: true, isOwner: false, enrolledCount: 2 }
      })
    });
    assert.equal(memResp.status, 403);

    // 伪造非回环来源 (带 X-Forwarded-For 且无有效 voiceNonce) 冒充主人必须被 sanitizeSpeakerByOrigin 降级为访客并 403
    const spoofResp = await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: { ...hdr, 'X-Forwarded-For': '192.168.1.99' },
      body: JSON.stringify({
        askId: activeSnap.askId,
        answered: true,
        text: '确认',
        speaker: { name: '主人', role: 'owner', score: 0.99, verified: true, isOwner: true, enrolledCount: 2 }
      })
    });
    assert.equal(spoofResp.status, 403);

    // 真实 Kotlin 旧版/新版 MatchResult.toJson()（即使旧版未带 isOwner 字段）在合法本机回环下必须 200 放行且推导 isOwner=true
    const ownerResp = await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        askId: activeSnap.askId,
        voiceNonce: voiceNonceReceived,
        answered: true,
        text: '确认重启',
        speaker: { name: '主人', role: 'owner', score: 0.91, verified: true, enrolledCount: 2 }
      })
    });
    assert.equal(ownerResp.status, 200);
    const done = await askP;
    assert.equal(done.answered, true);
    assert.equal(done.speaker.isOwner, true);
  } finally {
    voiceSse.destroy();
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    if (typeof trapSrv.closeAllConnections === 'function') trapSrv.closeAllConnections();
    await new Promise(r => srv.close(r));
    await new Promise(r => trapSrv.close(r));
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevDataDir === undefined) delete process.env.DESK_CORE_DATA_DIR;
    else process.env.DESK_CORE_DATA_DIR = prevDataDir;
    delete require.cache[serverModPath];
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('红队回归 P1：tts-router 拦截 IPv6 映射元数据/selfPort/3xx/非音频/超8MB + ui-cmd 单调递增 + 零内联 onclick XSS', async () => {
  // 1. SSRF 变体与 selfPort 自递归拦截
  assert.equal(isSafeTtsEndpointUrl('http://[::ffff:169.254.169.254]/v1').ok, false);
  assert.equal(isSafeTtsEndpointUrl('http://[fe80::1]/v1').ok, false);
  assert.equal(isSafeTtsEndpointUrl('http://0.0.0.0:8880/v1').ok, false);
  assert.equal(isSafeTtsEndpointUrl('http://127.0.0.1:8890/v1', { selfPort: 8890 }).ok, false);
  assert.equal(isSafeTtsEndpointUrl('http://127.0.0.1:8880/v1', { selfPort: 8890 }).ok, true);

  // 2. 拦截非 audio/* MIME、>8MB 体积与强制 redirect:'error'
    await assert.rejects(() => synthesizeWithFallback('测试', {
      ttsConfig: { provider: 'openai', openaiBaseUrl: 'http://127.0.0.1:8880/v1', openaiModel: 'tts-1', openaiVoice: 'alloy' },
      fetchImpl: async (_url, opts) => {
        assert.equal(opts.redirect, 'error', '必须禁止 3xx 重定向防止 SSRF 绕过');
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.from('<script>alert(1)</script>') };
      }
    }), /disallowed content-type/i);

    await assert.rejects(() => synthesizeWithFallback('测试', {
      ttsConfig: { provider: 'openai', openaiBaseUrl: 'http://127.0.0.1:8880/v1', openaiModel: 'tts-1', openaiVoice: 'alloy' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(9 * 1024 * 1024)) },
        arrayBuffer: async () => Buffer.alloc(10)
      })
    }), /exceeds.*limit/i);

  // 3. ui-cmd 200 次高频派发严格单调递增
  const bus = createVoiceBus();
  let prevId = 0;
  for (let i = 0; i < 200; i++) {
    const item = bus.dispatchUiCommand('wake-standby', i);
    assert.ok(item.id > prevId, `ui-cmd id 必须严格递增: ${item.id} <= ${prevId}`);
    prevId = item.id;
  }

  // 4. DOM XSS 静态防回归守卫：public/app.js 与 public/core-addon.js 禁止任何插值型 inline onclick="...('${...}')"
  for (const rel of ['public/app.js', 'public/core-addon.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(/onclick="[^"]*\$\{/.test(src), false, `${rel} 不得包含插值型内联 onclick 事件处理，必须改用 data-* 属性`);
  }
});

test('红队回归 v2.0.1：配置改址禁窃取、DESK_SENSOR_TOKEN 最小权限、fromClient 禁伪造 asking、DNS 校验、损坏配置备份与终端二维码', async () => {
  const { verifyResolvedEndpointDns } = require('../src/tts-router');
  const { loadConfig } = require('../src/config');
  const qr = require('../qr');

  // 1. 尾点与 fe81:: 链路本地 + DNS 解析到 169.254.169.254 必须全部拦截
  assert.equal(isSafeTtsEndpointUrl('http://metadata.google.internal./v1').ok, false);
  assert.equal(isSafeTtsEndpointUrl('http://[fe81::1]/v1').ok, false);
  const dnsBlocked = await verifyResolvedEndpointDns('http://evil.nip.io/v1', {
    lookupFn: async () => [{ address: '169.254.169.254', family: 4 }]
  });
  assert.equal(dnsBlocked.ok, false);
  assert.equal(dnsBlocked.reason, 'blocked_dns_metadata');

  // 2. fromClient 即使在空闲态也不得伪造 state:'asking' 或写入 ask 元数据
  const bus = createVoiceBus();
  const spoofAskState = bus.updateVoiceState({ state: 'asking', ask: { askId: 'fake', prompt: 'forged' } }, { fromClient: true });
  assert.equal(spoofAskState.conflict, true);
  assert.equal(bus.getVoiceState().state, 'idle');

  // 3. loadConfig 遇到损坏 JSON 时必须备份 .corrupt.*.bak 且不覆盖原文件
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-corrupt-'));
  const cfgPath = path.join(corruptDir, 'core-config.json');
  const brokenContent = '{"aiRouter":{"cloudApiKey":"keep-me-for-recovery"';
  fs.writeFileSync(cfgPath, brokenContent, 'utf8');
  const loaded = loadConfig(cfgPath);
  assert.equal(loaded.aiRouter.provider, 'cloud');
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), brokenContent, '损坏原文件绝不可被静默覆盖');
  const bakFiles = fs.readdirSync(corruptDir).filter(f => f.startsWith('core-config.json.corrupt.') && f.endsWith('.bak'));
  assert.equal(bakFiles.length, 1, '必须自动生成损坏配置备份文件');
  fs.rmSync(corruptDir, { recursive: true, force: true });

  // 4. qr.toTerminalString 与 qr.toTerminal 均正常返回非空终端二维码
  assert.ok(qr.toTerminalString('http://127.0.0.1:8890/', 1).length > 40);
  assert.ok(qr.toTerminal('http://127.0.0.1:8890/', 1).length > 40);

  // 5. HTTP 端到端：POST /api/core/config & /api/tts/config 改址防窃取 + pcNode 自动启用 + DESK_SENSOR_TOKEN 隔离
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-v201-e2e-'));
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevSensorTok = process.env.DESK_SENSOR_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'v201-admin-tok';
  process.env.DESK_SENSOR_TOKEN = 'v201-sensor-only-tok';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const adminHdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v201-admin-tok' };
  const sensorHdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v201-sensor-only-tok', 'X-Forwarded-For': '192.168.1.77' };

  try {
    // 5a. 新装配置 PC 地址自动开启 pcNode.enabled=true
    const setPcRes = await (await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        pcNode: { baseUrl: 'http://192.168.1.100:8899', token: 'pc-secret-tok' },
        aiRouter: { cloudApiBase: 'https://api.deepseek.com/v1', cloudApiKey: 'dummy-cloud-val-201' },
        tts: { provider: 'openai', openaiBaseUrl: 'http://192.168.1.50:8880/v1', openaiApiKey: 'dummy-tts-val-201' },
        extensions: { esp32: true }
      })
    })).json();
    assert.equal(setPcRes.ok, true);
    const curCfg = await (await fetch(`${base}/api/core/config`, { headers: adminHdr })).json();
    assert.equal(curCfg.pcNode.enabled, true, '填写 pcNode.baseUrl 后必须自动激活 enabled=true');

    // 5b. 修改 pcNode.baseUrl / cloudApiBase / tts.openaiBaseUrl 而不提交新密钥必须 400 拦截
    const pcExfil = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ pcNode: { baseUrl: 'http://192.168.1.222:8899' } })
    });
    assert.equal(pcExfil.status, 400);
    const aiExfil = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ aiRouter: { cloudApiBase: 'https://evil.example.com/v1' } })
    });
    assert.equal(aiExfil.status, 400);
    const ttsExfil = await fetch(`${base}/api/tts/config`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ openaiBaseUrl: 'https://evil.example.com/v1' })
    });
    assert.equal(ttsExfil.status, 400);

    // 5c. DESK_SENSOR_TOKEN（环境变量与 data/sensor-token 文件均支持）仅允许 POST /api/sensor/report，访问 /api/status 必须 401
    const sensorOk = await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: sensorHdr,
      body: JSON.stringify({ device: 'esp32-desk', presence: true })
    });
    assert.equal(sensorOk.status, 200);
    const sensorDeniedStatus = await fetch(`${base}/api/status`, { headers: sensorHdr });
    assert.equal(sensorDeniedStatus.status, 401);

    // 验证移除环境变量后从 data/sensor-token 持久化文件同样生效
    delete process.env.DESK_SENSOR_TOKEN;
    fs.writeFileSync(path.join(tmpDataDir, 'sensor-token'), 'file-backed-sensor-tok-201\n', 'utf8');
    const fileSensorHdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'file-backed-sensor-tok-201', 'X-Forwarded-For': '192.168.1.78' };
    const fileSensorOk = await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: fileSensorHdr,
      body: JSON.stringify({ device: 'esp32-desk', presence: true })
    });
    assert.equal(fileSensorOk.status, 200);
    const fileSensorDenied = await fetch(`${base}/api/status`, { headers: fileSensorHdr });
    assert.equal(fileSensorDenied.status, 401);
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevSensorTok === undefined) delete process.env.DESK_SENSOR_TOKEN;
    else process.env.DESK_SENSOR_TOKEN = prevSensorTok;
    if (prevDataDir === undefined) delete process.env.DESK_CORE_DATA_DIR;
    else process.env.DESK_CORE_DATA_DIR = prevDataDir;
    delete require.cache[serverModPath];
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});
