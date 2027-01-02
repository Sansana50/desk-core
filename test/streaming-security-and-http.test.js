'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TEST_CORE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-test-data-'));
process.env.DESK_CORE_DATA_DIR = TEST_CORE_DATA_DIR;

const { parseMac, buildMagicPacket } = require('../wol');

const {
  sanitizeSpeakerByOrigin,
  verifyHighRiskActionIntent,
  sanitizeForSpeech,
  splitSentencesForTts,
  executeTaggedActions
} = require('../src/ai/actions');
const {
  createStreamTtsPrewarmer,
  readSseTextStream
} = require('../assistant');
const {
  createDeskCoreServer,
  CORE_VERSION,
  pcDock
} = require('../server');

const CORE_ROOT = path.resolve(__dirname, '..');

test.after(() => {
  try { fs.rmSync(TEST_CORE_DATA_DIR, { recursive: true, force: true }); } catch (_) {}
});

test('WOL 魔术包构造与非法 MAC 边界校验', () => {
  assert.throws(() => parseMac('invalid-mac'), /无效的 MAC/);
  assert.throws(() => parseMac('AA:BB:CC:DD:EE'), /无效的 MAC/);
  const pkt = buildMagicPacket('aa-bb-cc-dd-ee-ff');
  assert.equal(pkt.length, 102);
  for (let i = 0; i < 6; i++) assert.equal(pkt[i], 0xff);
  assert.equal(pkt[6], 0xaa);
  assert.equal(pkt[11], 0xff);
});

test('双仓同源 UI 与基础安全模块零漂移校验 + HTML 唯一 ID 与 SVG 图标闭合校验', () => {
  // 若相邻 ../desk-hub 存在，校验全部 9 个共享文件 SHA-256 严格一致
  execFileSync(process.execPath, [path.join(CORE_ROOT, 'scripts', 'sync-shared-ui.js'), '--check']);

  const html = fs.readFileSync(path.join(CORE_ROOT, 'public', 'index.html'), 'utf8');
  const coreCss = fs.readFileSync(path.join(CORE_ROOT, 'public', 'core-addon.css'), 'utf8');
  const coreJs = fs.readFileSync(path.join(CORE_ROOT, 'public', 'core-addon.js'), 'utf8');
  const seenIds = new Set();
  const dupIds = [];
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    if (seenIds.has(m[1])) dupIds.push(m[1]);
    seenIds.add(m[1]);
  }
  assert.deepEqual(dupIds, [], `desk-core/public/index.html 存在重复 ID: ${dupIds.join(', ')}`);

  for (const m of html.matchAll(/<use\s+[^>]*href="#(ico-[^"]+)"/g)) {
    assert.equal(seenIds.has(m[1]), true, `desk-core/public/index.html 引用了未定义的 SVG symbol: #${m[1]}`);
  }
  assert.equal(/backdrop-filter\s*:/i.test(coreCss), false, 'core-addon.css 不得使用 backdrop-filter');
  assert.equal(/filter\s*:\s*[^;]*blur\s*\(/i.test(coreCss), false, 'core-addon.css 不得使用 CSS filter: blur()');
  assert.equal(/\.style\.width\s*=/.test(coreJs), false, 'core-addon.js 进度条应使用 setBarProgress (scaleX) 而非 .style.width');
});

test('声纹来源可信度净化：阻断跨机伪造 owner 声纹与省略 speaker 绕过攻击', () => {
  const fakeOwner = { name: '主人', role: 'owner', score: 0.98, verified: true, enrolledCount: 1 };

  // 1) 本机回环或携带有效 Token：信任本机 APK 验证结果
  const trusted = sanitizeSpeakerByOrigin(fakeOwner, { isTrustedOrigin: true, knownEnrolledCount: 1 });
  assert.equal(trusted.isOwner, true);
  assert.equal(trusted.verified, true);

  // 2) 未设 Token 且来自外部局域网 IP：伪造 owner 被强制降级为访客
  const downgraded = sanitizeSpeakerByOrigin(fakeOwner, { isTrustedOrigin: false, knownEnrolledCount: 1 });
  assert.equal(downgraded.isOwner, false);
  assert.equal(downgraded.verified, false);
  assert.equal(downgraded.role, 'guest');
  assert.equal(downgraded.enrolledCount, 1);

  // 3) 外部设备故意不传 speaker (null)，但平板已知录有声纹 (knownEnrolledCount=2)：仍按访客受限处理
  const bareReq = sanitizeSpeakerByOrigin(null, { isTrustedOrigin: false, knownEnrolledCount: 2 });
  assert.equal(bareReq.provided, true);
  assert.equal(bareReq.isOwner, false);
  assert.equal(bareReq.enrolledCount, 2);
});

test('间接 Prompt Injection 纵深防御：拦截纯查询语境下被诱导吐出的高危控机动作', async () => {
  // 纯通知读取语境下被恶意通知诱导吐出 open-url / lock-pc / clear-notify
  assert.equal(verifyHighRiskActionIntent('open-url:https://evil.example/phish', '念一下最新通知').allowed, false);
  assert.equal(verifyHighRiskActionIntent('lock-pc', '今天天气怎么样').allowed, false);
  assert.equal(verifyHighRiskActionIntent('clear-notify', '看看有什么新消息').allowed, false);
  assert.equal(verifyHighRiskActionIntent('wol', '现在几点了').allowed, false);

  // 用户真实表达意图时正常放行
  assert.equal(verifyHighRiskActionIntent('open-url:https://www.zhihu.com', '帮我在电脑打开知乎看看热榜').allowed, true);
  assert.equal(verifyHighRiskActionIntent('lock-pc', '我要出门了帮我把电脑锁屏').allowed, true);
  assert.equal(verifyHighRiskActionIntent('wol', '帮我唤醒主力电脑').allowed, true);

  const executed = [];
  const ownerSpk = { provided: true, name: '主人', role: 'owner', score: 0.92, verified: true, isOwner: true, enrolledCount: 1 };
  const res = await executeTaggedActions(
    '最新有一条短信通知。[[ACTION:open-url:https://attacker.example]] [[ACTION:lock-pc]]',
    { executeAction: async (a) => executed.push(a) },
    ownerSpk,
    'tiered',
    '念一下最新通知'
  );
  assert.deepEqual(executed, []);
  assert.deepEqual(res.actions, []);
  assert.deepEqual(res.intentBlockedActions, ['open-url:https://attacker.example', 'lock-pc']);
});

test('流式 SSE 读取与首句 TTS 预热：跨字节分块解码且预热首句与安卓端切句 100% 一致', async () => {
  const fullAiOutput = '<think>先查一下课表与天气</think>上海今天晴朗温暖，当前气温二十二度非常适合出门散步。你下午两点还有一节高等数学课，记得提前十分钟带好教材出发哦！[[ACTION:pomo:25]]';
  const expectedChunks = splitSentencesForTts(sanitizeForSpeech(fullAiOutput));
  assert.ok(expectedChunks.length >= 2);

  const prewarmed = [];
  const prewarmer = createStreamTtsPrewarmer((seg) => prewarmed.push(seg));

  // 构造模拟 OpenAI SSE chunk 字节流（故意按小块拆分测试 UTF-8 流式边界）
  const sseLines = [];
  for (let i = 0; i < fullAiOutput.length; i += 4) {
    const piece = fullAiOutput.slice(i, i + 4);
    sseLines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
  }
  sseLines.push('data: [DONE]\n\n');
  const rawBytes = Buffer.from(sseLines.join(''), 'utf8');

  const stream = new ReadableStream({
    start(controller) {
      for (let off = 0; off < rawBytes.length; off += 13) {
        controller.enqueue(rawBytes.subarray(off, Math.min(rawBytes.length, off + 13)));
      }
      controller.close();
    }
  });

  const assembled = await readSseTextStream(
    { body: stream },
    (obj) => obj.choices[0].delta.content || '',
    prewarmer
  );

  assert.equal(assembled, fullAiOutput);
  assert.ok(prewarmed.length >= 1, '应当在流式过程中提前预热首句');
  // 服务端预热的首句必须与安卓端最终调用 splitSentencesForTts 切出的首句逐字一致，确保 100% 命中 ttsCache
  assert.equal(prewarmed[0], expectedChunks[0]);
});

test('Desk Core HTTP Server 集成测试：全路由口令保护与 ESP32 毫米波雷达落座 SSE 唤醒', async () => {
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevLoopReq = process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
  process.env.DESK_CORE_TOKEN = 'core-test-secret';
  process.env.DESK_REQUIRE_LOOPBACK_TOKEN = '1';
  pcDock.stopPolling();
  const srv = createDeskCoreServer();

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const h = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.version, CORE_VERSION);
    assert.equal(h.authRequired, true);

    // 严格回环模式 (DESK_REQUIRE_LOOPBACK_TOKEN=1)：无口令不得从 /api/network 获取内嵌口令，/api/auth/enable 返回 403
    const unauthNet = await (await fetch(`${base}/api/network`)).json();
    assert.equal(unauthNet.ok, true);
    assert.equal(unauthNet.authRequired, true);
    assert.equal(unauthNet.tokenEmbedded, false);
    assert.equal((await fetch(`${base}/api/auth/enable`, { method: 'POST' })).status, 403);

    // 携带有效口令后 /api/network 与 /qr 正常在二维码内嵌配对口令，且页面明文不直接回显口令
    const net = await (await fetch(`${base}/api/network`, { headers: { 'X-DeskHub-Token': 'core-test-secret' } })).json();
    assert.equal(net.ok, true);
    assert.equal(net.authRequired, true);
    assert.equal(net.tokenEmbedded, true);
    const qrPage = await (await fetch(`${base}/qr`, { headers: { 'X-DeskHub-Token': 'core-test-secret' } })).text();
    assert.match(qrPage, /已自动内嵌访问口令/);
    assert.equal(qrPage.includes('core-test-secret'), false, '/qr HTML 文本不得明文泄露访问口令');

    // 声明式默认拒绝校验：匿名与错误口令访问全部敏感 GET 读接口、写接口、TTS 与 SSE 均严格返回 401
    for (const privPath of [
      '/api/notifications',
      '/api/notes',
      '/api/mi-health',
      '/api/reminders',
      '/api/status',
      '/api/config',
      '/api/core/config',
      '/api/widgets',
      '/api/sensors',
      '/api/tts/voices',
      '/api/tts/synthesize?text=hi',
      '/api/life-memory',
      '/api/voice/stream?role=ui'
    ]) {
      assert.equal((await fetch(`${base}${privPath}`)).status, 401, `匿名 GET ${privPath} 必须返回 401`);
      assert.equal((await fetch(`${base}${privPath}`, {
        headers: { 'X-DeskHub-Token': 'wrong-secret' }
      })).status, 401, `错误口令 GET ${privPath} 必须返回 401`);
    }
    assert.equal((await fetch(`${base}/api/voice/duck`, { method: 'POST', body: '{}' })).status, 401);

    // 携带正确口令均可正常访问
    for (const okPath of ['/api/notifications', '/api/notes', '/api/mi-health', '/api/reminders', '/api/status', '/api/core/config', '/api/life-memory']) {
      assert.equal((await fetch(`${base}${okPath}`, { headers: { 'X-DeskHub-Token': 'core-test-secret' } })).status, 200, `认证 GET ${okPath} 应返回 200`);
    }

    // 订阅 SSE 并验证开启 ESP32 拓展后，毫米波雷达上报 presence: true 实时收到 wake-standby UI 指令
    await fetch(`${base}/api/extensions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ esp32: true, voice: true })
    });
    // 服务端默认禁用 ?token= Query 认证，防止日志/历史泄漏；必须通过请求头认证建立 SSE
    const queryRejectResp = await fetch(`${base}/api/voice/stream?role=ui&token=core-test-secret`);
    assert.equal(queryRejectResp.status, 401, 'SSE 查询串 ?token= 必须被服务端拒绝 (401)');

    const abortCtrl = new AbortController();
    const sseResp = await fetch(`${base}/api/voice/stream?role=ui`, {
      headers: { 'X-DeskCore-Token': 'core-test-secret' },
      signal: abortCtrl.signal
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();

    // 先上报一次无人 (false)，再跳变为有人落座 (true)
    await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ device: 'esp32-test-radar', presence: false, tempC: 25.2 })
    });
    await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ device: 'esp32-test-radar', presence: true, tempC: 25.3 })
    });

    let collected = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes('wake-standby')) break;
    }
    abortCtrl.abort();
    assert.match(collected, /event:\s*ui-cmd/);
    assert.match(collected, /"cmd":"wake-standby"/);

    // 畸形编码 URL 与穿越路径安全防护
    assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
    assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 404);

    // 统一拓展开关真停用校验：关闭 voice / esp32 后对应接口立即返回 503 且状态静默
    const offExt = await fetch(`${base}/api/extensions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ voice: false, esp32: false, miHealth: false, lifeMemory: false })
    });
    assert.equal(offExt.status, 200);
    const offBody = await offExt.json();
    assert.equal(offBody.extensions.voice, false);
    assert.equal(offBody.extensions.esp32, false);

    assert.equal((await fetch(`${base}/api/assistant/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ text: '现在几点了' })
    })).status, 503);
    assert.equal((await fetch(`${base}/api/voice/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ state: 'listening' })
    })).status, 503);
    assert.equal((await fetch(`${base}/api/tts/synthesize?text=hi`, {
      headers: { 'X-DeskHub-Token': 'core-test-secret' }
    })).status, 503);
    assert.equal((await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ device: 'esp32-off-test', presence: true })
    })).status, 503);

    // 恢复全部拓展开启
    const onExt = await fetch(`${base}/api/extensions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'core-test-secret' },
      body: JSON.stringify({ voice: true, esp32: true, miHealth: true, lifeMemory: true })
    });
    assert.equal(onExt.status, 200);
  } finally {
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevLoopReq === undefined) delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
    else process.env.DESK_REQUIRE_LOOPBACK_TOKEN = prevLoopReq;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('Desk Core HTTP Server 默认模式：本机回环豁免防跨站/DNS Rebinding 与 /api/auth/enable 守卫', async () => {
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevLoopReq = process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
  const prevCoreLoopReq = process.env.DESK_CORE_REQUIRE_LOOPBACK_TOKEN;
  delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
  delete process.env.DESK_CORE_REQUIRE_LOOPBACK_TOKEN;
  process.env.DESK_CORE_TOKEN = 'core-loopback-guard-token';

  pcDock.stopPolling();
  const srv = createDeskCoreServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const rawHttpGet = (reqPath, headersObj) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: headersObj
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });

  try {
    // 合法本机回环请求（如 Desk Voice / 本机浏览器）免 Token 访问全部敏感读路由
    for (const localPath of ['/api/life-memory', '/api/notifications', '/api/notes', '/api/mi-health', '/api/reminders']) {
      assert.equal((await fetch(`${base}${localPath}`)).status, 200, `合法本机回环 GET ${localPath} 应放行`);
    }

    // 恶意跨站 Origin / Origin: null / Sec-Fetch-Site: cross-site / 外部 Referer / DNS Rebinding Host 严格返回 401
    assert.equal(await rawHttpGet('/api/life-memory', { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' }), 401);
    assert.equal(await rawHttpGet('/api/notifications', { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' }), 401);
    assert.equal(await rawHttpGet('/api/notes', { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' }), 401);
    assert.equal(await rawHttpGet('/api/life-memory', { Host: `127.0.0.1:${port}`, Origin: 'null' }), 401);
    assert.equal(await rawHttpGet('/api/life-memory', { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' }), 401);
    assert.equal(await rawHttpGet('/api/life-memory', { Host: `127.0.0.1:${port}`, Referer: 'https://evil.example/page' }), 401);
    assert.equal(await rawHttpGet('/api/life-memory', { Host: 'evil.rebind.test:8890' }), 401);

    // 跨站访问 /api/network 不得内嵌口令
    const evilNet = await (await fetch(`${base}/api/network`, {
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }
    })).json();
    assert.equal(evilNet.authRequired, true);
    assert.equal(evilNet.tokenEmbedded, false);

    // 跨站调用 /api/auth/enable 返回 403；本机合法调用成功生成持久化口令
    assert.equal((await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' }
    })).status, 403);

    delete process.env.DESK_CORE_TOKEN;
    const authFile = path.join(TEST_CORE_DATA_DIR, 'auth-token');
    // 运行期误删 auth-token：内存缓存仍保持激活，严格回环无口令拒绝 403（杜绝 Silent Fail-Open）
    try { fs.unlinkSync(authFile); } catch (_) {}
    process.env.DESK_REQUIRE_LOOPBACK_TOKEN = '1';
    assert.equal((await fetch(`${base}/api/auth/enable`, { method: 'POST' })).status, 403);

    // 显式无口令态且开启 DESK_REQUIRE_LOOPBACK_TOKEN=1：本机合法回环可正常初始化口令（修复 403 死锁）
    fs.writeFileSync(authFile, 'off\n', 'utf8');
    const localEnable = await fetch(`${base}/api/auth/enable`, { method: 'POST' });
    assert.equal(localEnable.status, 200);
    const enabled = await localEnable.json();
    assert.equal(enabled.ok, true);
    assert.equal(enabled.token.length, 24);

    // rotate: true 严格仅允许本机安全回环：携带有效口令但跨站 Origin 必须 403
    assert.equal((await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeskHub-Token': enabled.token,
        Origin: 'https://evil.example'
      },
      body: JSON.stringify({ rotate: true })
    })).status, 403);

    const rotRes = await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeskHub-Token': enabled.token
      },
      body: JSON.stringify({ rotate: true })
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.equal(rotJson.rotated, true);
    assert.notEqual(rotJson.token, enabled.token);
  } finally {
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevLoopReq === undefined) delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
    else process.env.DESK_REQUIRE_LOOPBACK_TOKEN = prevLoopReq;
    if (prevCoreLoopReq === undefined) delete process.env.DESK_CORE_REQUIRE_LOOPBACK_TOKEN;
    else process.env.DESK_CORE_REQUIRE_LOOPBACK_TOKEN = prevCoreLoopReq;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('Desk Voice Tier 1/2 按需懒加载与防 JNI SIGSEGV 并发锁回归守卫', () => {
  const ve = fs.readFileSync(
    path.join(CORE_ROOT, 'android-voice', 'app', 'src', 'main', 'java', 'com', 'deskcore', 'voice', 'VoiceEngine.kt'),
    'utf8'
  );
  const vws = fs.readFileSync(
    path.join(CORE_ROOT, 'android-voice', 'app', 'src', 'main', 'java', 'com', 'deskcore', 'voice', 'VoiceWakeService.kt'),
    'utf8'
  );

  // 1) initAll 启动阶段不得预加载 Paraformer ASR 与离线 VITS
  const initBlock = ve.match(/fun initAll\([\s\S]*?\n    \}/);
  assert.ok(initBlock, 'VoiceEngine.kt 应包含 initAll');
  assert.equal(/OfflineRecognizer\s*\(/.test(initBlock[0]), false, 'initAll 不应预加载 78MB Paraformer ASR');
  assert.equal(/OfflineTts\s*\(/.test(initBlock[0]), false, 'initAll 不应预加载 31MB 离线 VITS');

  // 2) 专用互斥锁与空闲回收常量存在
  assert.match(ve, /const val VITS_IDLE_UNLOAD_MS\s*=\s*60_000L/);
  assert.match(ve, /const val ASR_IDLE_UNLOAD_MS\s*=\s*120_000L/);
  assert.match(ve, /private val asrLock\s*=\s*Any\(\)/);
  assert.match(ve, /private val ttsLock\s*=\s*Any\(\)/);
  assert.match(ve, /fun prewarmAsrAsync\s*\(/);
  assert.match(ve, /fun scheduleAsrIdleUnload\s*\(/);

  // 3) VoiceWakeService 在唤醒命中时触发异步预热、在回归待机 finally 中安排空闲卸载
  assert.match(vws, /eng\.prewarmAsrAsync\s*\(\s*\)/);
  assert.match(vws, /eng\.scheduleAsrIdleUnload\s*\(\s*\)/);
});

test('双端版本号统一校验：CORE_VERSION === package.json === Desk Voice build.gradle.kts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8'));
  const gradle = fs.readFileSync(path.join(CORE_ROOT, 'android-voice', 'app', 'build.gradle.kts'), 'utf8');
  const m = gradle.match(/versionName\s*=\s*"([^"]+)"/);
  assert.ok(m, 'android-voice/app/build.gradle.kts 必须声明 versionName');
  assert.equal(CORE_VERSION, pkg.version, 'server.js CORE_VERSION 应与 package.json version 一致');
  assert.equal(m[1], pkg.version, 'Desk Voice versionName 应与 Desk Core package.json version 统一');
});

test('VoiceWakeService 回归守卫：防止 enrollCancel 粘滞污染普通唤醒拾音', () => {
  const kt = fs.readFileSync(
    path.join(CORE_ROOT, 'android-voice', 'app', 'src', 'main', 'java', 'com', 'deskcore', 'voice', 'VoiceWakeService.kt'),
    'utf8'
  );
  // 1) triggerInterrupt 仅在 enrolling 时置位 enrollCancel
  const trigMatch = kt.match(/private fun triggerInterrupt[\s\S]*?\n    \}/);
  assert.ok(trigMatch, '应包含 triggerInterrupt 方法');
  assert.match(trigMatch[0], /if\s*\(\s*enrolling\s*\)\s*enrollCancel\.set\(true\)/, 'triggerInterrupt 仅允许在 enrolling 状态下置位 enrollCancel');

  // 2) recordCommandWithVoiceprintGuard 主循环不得被 enrollCancel 门控
  const guardMatch = kt.match(/private fun recordCommandWithVoiceprintGuard[\s\S]*?while\s*\([^\n]+\)/);
  assert.ok(guardMatch, '应包含 recordCommandWithVoiceprintGuard 方法');
  assert.equal(/enrollCancel/.test(guardMatch[0]), false, 'recordCommandWithVoiceprintGuard 不得受 enrollCancel 影响');

  // 3) drainWarmupFrames 与 recordCommandWithVad 默认不检查 enrollCancel
  assert.match(kt, /private fun drainWarmupFrames\([\s\S]*?checkEnrollCancel:\s*Boolean\s*=\s*false/);
  assert.match(kt, /private fun recordCommandWithVad\([\s\S]*?checkEnrollCancel:\s*Boolean\s*=\s*false/);
});

test('小米手环健康离线缓存库：持久化落盘、离线保底不清空并生成小七提示词', () => {
  const { createMiHealthStore } = require('../src/mi-health');
  const tmpFile = path.join(TEST_CORE_DATA_DIR, 'test-mi-health.json');
  const store = createMiHealthStore({ filePath: tmpFile });

  const changed = store.applyPcSnapshot({
    available: true,
    connected: true,
    hasData: true,
    date: '2026-12-29',
    steps: 7320,
    stepGoal: 8000,
    activeKcal: 280,
    distanceKm: 5.1,
    heartLatest: 68,
    heartResting: 56,
    sleepMinutes: 465,
    sleepText: '7小时45分',
    sleepScore: 88,
    sleepDeepMin: 112,
    spo2Latest: 99,
    recentDays: [{ date: '2026-12-29', steps: 7320, sleepMinutes: 465 }],
    totalRows: 120
  });
  assert.equal(changed, true);

  // 主机离线推送 available: false 不得擦除平板已缓存的健康数据
  store.applyPcSnapshot({ available: false, hasData: false });
  const reloaded = createMiHealthStore({ filePath: tmpFile });
  assert.equal(reloaded.getSnapshot().steps, 7320);
  assert.equal(reloaded.getSnapshot().sleepText, '7小时45分');

  const prompt = reloaded.buildPromptContext();
  assert.match(prompt, /7320\/8000 步/);
  assert.match(prompt, /7小时45分/);
  assert.match(prompt, /最新心率 68 bpm/);
  assert.match(prompt, /血氧 99%/);
});

test('MCP /api/voice/ask 串行提问排队隔离：多 Agent 并发提问按序派发不互相覆盖抢麦', async () => {
  const prevTok = process.env.DESK_CORE_TOKEN;
  process.env.DESK_CORE_TOKEN = 'ask-queue-test-tok';
  pcDock.stopPolling();
  const srv = createDeskCoreServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'ask-queue-test-tok' };

  const askEvents = [];
  const sseReq = http.get(`${base}/api/voice/stream?role=voice`, { headers: { 'X-DeskHub-Token': 'ask-queue-test-tok' } }, (res) => {
    let buf = '';
    let evName = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) evName = '';
        else if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:') && evName === 'ask') {
          try { askEvents.push(JSON.parse(line.slice(5).trim())); } catch (_) {}
        }
      }
    });
  });

  try {
    // 等待 voice 客户端上线
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.voiceClients >= 1) break;
      await new Promise(r => setTimeout(r, 30));
    }

    // 并发发起两条提问：第一条立刻派发，第二条必须排队而非覆盖第一条
    const p1 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '第一个确认问题？', timeoutSec: 10, source: 'AgentA' })
    }).then(r => r.json());

    for (let i = 0; i < 20 && askEvents.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(askEvents.length, 1);
    assert.equal(askEvents[0].prompt, '第一个确认问题？');

    const p2 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '第二个确认问题？', timeoutSec: 10, source: 'AgentB' })
    }).then(r => r.json());

    await new Promise(r => setTimeout(r, 80));
    // 第一条尚未回复前，平板侧只能收到 1 条 ask 事件，且查询列表可区分 active 与 queued
    assert.equal(askEvents.length, 1, '第二条提问应当排队等待，不得提前广播抢麦');
    const qState = await (await fetch(`${base}/api/voice/ask`, { headers: { 'X-DeskHub-Token': 'ask-queue-test-tok' } })).json();
    assert.equal(qState.pending.length, 2);
    const queuedAsk = qState.pending.find(x => !x.active);
    assert.ok(queuedAsk, '队列中应存在尚未激活的第二条提问');

    // 对仍在排队中的 askId 发 reply 必须拒绝返回 409，防止乱序误答
    const earlyReply = await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ askId: queuedAsk.askId, answered: true, text: '提前抢答' })
    });
    assert.equal(earlyReply.status, 409);

    // 回复第一条后，第二条自动出队派发
    await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ askId: askEvents[0].askId, answered: true, text: '同意第一条' })
    });
    const res1 = await p1;
    assert.equal(res1.answered, true);
    assert.equal(res1.text, '同意第一条');

    for (let i = 0; i < 20 && askEvents.length < 2; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(askEvents.length, 2, '第一条结束后第二条必须自动出队广播');
    assert.equal(askEvents[1].prompt, '第二个确认问题？');

    // 追加第 3 条排队，然后断开 voice 客户端再回复第 2 条：第 3 条出队时必须立刻触发离线降级卡片而不死等
    const p3 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '第三个离线降级问题？', timeoutSec: 10, source: 'AgentC', fallbackNotify: true })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 50));

    sseReq.destroy();
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.voiceClients === 0) break;
      await new Promise(r => setTimeout(r, 25));
    }

    await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ askId: askEvents[1].askId, answered: true, text: '同意第二条' })
    });
    const res2 = await p2;
    assert.equal(res2.answered, true);
    assert.equal(res2.text, '同意第二条');

    const res3 = await p3;
    assert.equal(res3.answered, false);
    assert.equal(res3.reason, 'no_voice_client');
    assert.equal(res3.fallbackNotified, true);
  } finally {
    sseReq.destroy();
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('sync-shared-ui DOM 契约提取正则边界：杜绝 cancel()/label() 误报与 data-id 误吞', () => {
  const { extractHtmlIds, extractJsDomRefs } = require('../scripts/sync-shared-ui');
  const htmlSample = '<div id="realBox" data-id="fakeAttr" class="x"><span id="okBtn"></span></div>';
  const { htmlIds, dupIds } = extractHtmlIds(htmlSample);
  assert.deepEqual(dupIds, []);
  assert.equal(htmlIds.has('realBox'), true);
  assert.equal(htmlIds.has('okBtn'), true);
  assert.equal(htmlIds.has('fakeAttr'), false, 'data-id 不得被误解析为 DOM id');

  const jsSample = `
    $('realBox');
    el('okBtn');
    document.getElementById('realBox');
    cancel('notADomId');
    label('alsoNotDom');
    obj.el('methodCallNotGlobal');
  `;
  const refs = extractJsDomRefs(jsSample);
  assert.equal(refs.has('realBox'), true);
  assert.equal(refs.has('okBtn'), true);
  assert.equal(refs.has('notADomId'), false, 'cancel() 不得被 el() 规则误判');
  assert.equal(refs.has('alsoNotDom'), false, 'label() 不得被 el() 规则误判');
  assert.equal(refs.has('methodCallNotGlobal'), false, 'obj.el() 不得被全局 el() 规则误判');
});

test('readJsonBody 提前断连 (aborted/close) 与读取超时兜底，不留悬挂 Promise', async () => {
  const { EventEmitter } = require('node:events');
  const { readJsonBody } = require('../src/security');

  // 1. 慢速挂起请求必须按 timeoutMs 返回 __timeout 并清理监听器
  // （纯内存 EventEmitter 无真实 socket 句柄，readJsonBodyResult 内部 timer 会 unref()，
  //   在 Node 20/22 下需挂一个短命保活定时器避免 event loop 提前结束测试）
  const slowReq = new EventEmitter();
  const t0 = Date.now();
  const keepAlive = setTimeout(() => {}, 500);
  let timedOut;
  try {
    timedOut = await readJsonBody(slowReq, 4096, 60);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(timedOut.__timeout, true);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(slowReq.listenerCount('data'), 0, '超时后必须清理 data 监听器');

  // 2. 半途断连 (close 且 complete=false) 必须立刻结算 __aborted
  const abortReq = new EventEmitter();
  abortReq.complete = false;
  const pAbort = readJsonBody(abortReq, 4096, 5000);
  abortReq.emit('data', Buffer.from('{"partial":'));
  abortReq.emit('close');
  const abortedRes = await pAbort;
  assert.equal(abortedRes.__aborted, true);
  assert.equal(abortReq.listenerCount('close'), 0, '断连后必须清理 close 监听器');
});

test('端到端安全闭环：口令轮换立即踢断存量 SSE、旧口令 401 驱逐、新口令恢复与 /api/auth/enable 零字节快拒', async () => {
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevLoopReq = process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
  delete process.env.DESK_CORE_TOKEN;
  delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;

  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const openSse = (role, tok) => new Promise((resolve, reject) => {
    let closed = false;
    let onCloseResolve = null;
    const closedPromise = new Promise(r => { onCloseResolve = r; });
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: `/api/voice/stream?role=${role}`,
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-DeskCore-Token': tok
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        req.destroy();
        return resolve({ statusCode: res.statusCode, req, res, closedPromise, isClosed: () => true });
      }
      res.on('end', () => { closed = true; onCloseResolve('end'); });
      res.on('close', () => { closed = true; onCloseResolve('close'); });
      // 必须进入流动模式消费初始 SSE 帧，否则 Node Readable 缓冲未清空时不会发射 end 事件
      res.resume();
      resolve({ statusCode: res.statusCode, req, res, closedPromise, isClosed: () => closed });
    });
    req.on('error', (err) => {
      if (!closed) { closed = true; onCloseResolve('error'); }
      reject(err);
    });
  });

  let sseUi = null;
  let sseVoice = null;
  let sseNew = null;
  try {
    // 1. 本机安全回环启用/获取初始文件口令
    const en1 = await (await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })).json();
    assert.equal(en1.ok, true);
    const tok1 = en1.token;
    assert.ok(tok1 && tok1.length >= 16);

    // 2. 模拟开启严格回环模式验证未认证慢请求零字节快拒（不发完 body 也必须立即返回 403）
    process.env.DESK_REQUIRE_LOOPBACK_TOKEN = '1';
    const fastRejectStatus = await new Promise((resolve, reject) => {
      const tStart = Date.now();
      const slowReq = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/auth/enable',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '256'
        }
      }, (res) => {
        const elapsed = Date.now() - tStart;
        res.resume();
        slowReq.destroy();
        resolve({ status: res.statusCode, elapsed });
      });
      slowReq.on('error', () => {});
      // 故意不调用 slowReq.end()，模拟慢速挂起请求
      slowReq.flushHeaders();
      setTimeout(() => { slowReq.destroy(); reject(new Error('enable 路由未在读体前快速拒绝')); }, 2000);
    });
    assert.equal(fastRejectStatus.status, 403, '未认证请求应在零字节读取前直接返回 403');
    assert.ok(fastRejectStatus.elapsed < 800, `零字节快拒耗时过长: ${fastRejectStatus.elapsed}ms`);

    // 3. 用 tok1 建立 2 条存量 SSE 连接（ui + voice）
    sseUi = await openSse('ui', tok1);
    sseVoice = await openSse('voice', tok1);
    assert.equal(sseUi.statusCode, 200);
    assert.equal(sseVoice.statusCode, 200);

    // 4. 本机携带旧口令执行 rotate: true 轮换全局口令：两条存量 SSE 必须被服务端立刻踢断
    const rotRes = await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeskHub-Token': tok1
      },
      body: JSON.stringify({ rotate: true })
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.equal(rotJson.rotated, true);
    assert.notEqual(rotJson.token, tok1);
    assert.equal(rotJson.kickedSseClients, 2, '口令轮换后必须主动踢断全部存量 SSE 连接');

    const closeResults = await Promise.race([
      Promise.all([sseUi.closedPromise, sseVoice.closedPromise]),
      new Promise((_, rej) => setTimeout(() => rej(new Error('存量 SSE 未在轮换后断开')), 1500))
    ]);
    assert.equal(closeResults.length, 2);

    // 5. 旧口令立即失效（401），新口令立即重连成功（200）
    const oldStatus = await fetch(`${base}/api/status`, { headers: { 'X-DeskHub-Token': tok1 } });
    assert.equal(oldStatus.status, 401);
    const oldSse = await openSse('ui', tok1);
    assert.equal(oldSse.statusCode, 401);

    const newStatus = await fetch(`${base}/api/status`, { headers: { 'X-DeskHub-Token': rotJson.token } });
    assert.equal(newStatus.status, 200);
    sseNew = await openSse('voice', rotJson.token);
    assert.equal(sseNew.statusCode, 200);
  } finally {
    if (sseUi && sseUi.req) sseUi.req.destroy();
    if (sseVoice && sseVoice.req) sseVoice.req.destroy();
    if (sseNew && sseNew.req) sseNew.req.destroy();
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevLoopReq === undefined) delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
    else process.env.DESK_REQUIRE_LOOPBACK_TOKEN = prevLoopReq;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('Voice Ask 调用方中途断连 (res.close) 立即释放队列 + 多条排队级联降级 + role=voice 槽位上限', async () => {
  const prevTok = process.env.DESK_CORE_TOKEN;
  process.env.DESK_CORE_TOKEN = 'ask-abort-test-tok';
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskHub-Token': 'ask-abort-test-tok' };

  const askEvents = [];
  const sseReq = http.get(`${base}/api/voice/stream?role=voice&token=ask-abort-test-tok`, (res) => {
    let buf = '';
    let evName = '';
    res.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) evName = '';
        else if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:') && evName === 'ask') {
          try { askEvents.push(JSON.parse(line.slice(5).trim())); } catch (_) {}
        }
      }
    });
  });

  const extraVoiceReqs = [];
  try {
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.voiceClients >= 1) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // 1. 发起 ask #1 后主动销毁调用方 HTTP 连接：必须立即释放锁并立刻激活排队中的 ask #2
    const ask1Req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/voice/ask',
      method: 'POST',
      headers: hdr
    });
    ask1Req.on('error', () => {});
    ask1Req.end(JSON.stringify({ prompt: '即将中途取消的问题', timeoutSec: 30, source: 'MCP' }));

    for (let i = 0; i < 25 && askEvents.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(askEvents.length, 1);

    const p2 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '排在后面的问题2', timeoutSec: 15, source: 'MCP' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 60));
    assert.equal(askEvents.length, 1);

    const tAbort = Date.now();
    ask1Req.destroy();

    for (let i = 0; i < 40 && askEvents.length < 2; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(askEvents.length, 2, '调用方断连后必须通过 res.close 立即释放队列并激活下一条提问');
    assert.ok(Date.now() - tAbort < 1500, '断连释放排队耗时应远小于 timeoutSec');
    assert.equal(askEvents[1].prompt, '排在后面的问题2');

    // 2. 在 ask #2 进行期间再排入 #3 和 #4，然后断开 voice SSE 并结束 #2：#3 和 #4 必须级联降级不卡死
    const p3 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '级联降级3', timeoutSec: 15, source: 'MCP', fallbackNotify: true })
    }).then(r => r.json());
    const p4 = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '级联降级4', timeoutSec: 15, source: 'MCP', fallbackNotify: true })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 60));

    sseReq.destroy();
    for (let i = 0; i < 20; i++) {
      const h = await (await fetch(`${base}/api/health`)).json();
      if (h.voiceClients === 0) break;
      await new Promise(r => setTimeout(r, 25));
    }

    await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ askId: askEvents[1].askId, answered: true, text: '收到2' })
    });
    const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
    assert.equal(r2.answered, true);
    assert.equal(r3.answered, false);
    assert.equal(r3.reason, 'no_voice_client');
    assert.equal(r3.fallbackNotified, true);
    assert.equal(r4.answered, false);
    assert.equal(r4.reason, 'no_voice_client');
    assert.equal(r4.fallbackNotified, true);

    // 3. 验证 role=voice 槽位上限 (MAX_VOICE_SSE_CLIENTS = 6)，第 7 个必须返回 503 + Retry-After
    for (let i = 0; i < 6; i++) {
      const status = await new Promise((resolve, reject) => {
        const req = http.get(`${base}/api/voice/stream?role=voice&token=ask-abort-test-tok`, (res) => {
          extraVoiceReqs.push(req);
          resolve(res.statusCode);
        });
        req.on('error', reject);
      });
      assert.equal(status, 200);
    }
    const seventh = await fetch(`${base}/api/voice/stream?role=voice&token=ask-abort-test-tok`);
    assert.equal(seventh.status, 503);
    assert.equal(seventh.headers.get('retry-after'), '5');
  } finally {
    sseReq.destroy();
    extraVoiceReqs.forEach(r => { try { r.destroy(); } catch (_) {} });
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('readBodyOrReject 路由级断连/带内污染防副作用：半截断连不清空便签、不误触发 rotate，且伪造 __tooLarge 不误报 413', async () => {
  const { EventEmitter } = require('node:events');
  const { readJsonBodyResult } = require('../src/security');
  const { createDeskCoreServer } = require('../server');

  // 1. 客户端发送合法 JSON {"__tooLarge":true} 属于正常载荷，绝不得被带内误判为超限
  const spoofReq = new EventEmitter();
  const spoofPromise = readJsonBodyResult(spoofReq, 4096, 1000);
  spoofReq.emit('data', Buffer.from('{"__tooLarge":true,"text":"valid"}'));
  spoofReq.emit('end');
  const spoofRes = await spoofPromise;
  assert.equal(spoofRes.ok, true);
  assert.equal(spoofRes.body.text, 'valid');

  // 2. 真实 HTTP 服务器路由级验证：半截断连 POST /api/notes 与 POST /api/auth/enable 绝不执行写副作用
  const prevTok = process.env.DESK_CORE_TOKEN;
  delete process.env.DESK_CORE_TOKEN;
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const en = await (await fetch(`${base}/api/auth/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })).json();
    const tok = en.token;

    // 先写入一条正常便签
    const w1 = await fetch(`${base}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskHub-Token': tok },
      body: JSON.stringify({ text: '宝贵便签内容不能被断连清空' })
    });
    assert.equal(w1.status, 200);

    // 发送半截断连 POST /api/notes（宣称 200 字节，只发 8 字节后立即销毁 TCP 连接）
    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/notes',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '200',
          'X-DeskHub-Token': tok
        }
      });
      req.on('error', () => {});
      req.write('{"text":');
      setTimeout(() => { req.destroy(); setTimeout(resolve, 120); }, 40);
    });

    const afterNote = await (await fetch(`${base}/api/notes`, { headers: { 'X-DeskHub-Token': tok } })).json();
    assert.equal(afterNote.text, '宝贵便签内容不能被断连清空', '半截断连请求绝不得清空既有便签');

    // 发送半截断连 POST /api/auth/enable（带本机合法身份但体未发完即断连）：绝不得触发轮换或破坏现口令
    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/auth/enable',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '100',
          'X-DeskHub-Token': tok
        }
      });
      req.on('error', () => {});
      req.write('{"rotate":tr');
      setTimeout(() => { req.destroy(); setTimeout(resolve, 120); }, 40);
    });

    assert.equal((await fetch(`${base}/api/status`, { headers: { 'X-DeskHub-Token': tok } })).status, 200, '半截断连 enable 请求绝不得改变现行口令');
  } finally {
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    await new Promise(r => srv.close(r));
  }
});

test('Phase 0 发布链与引导脚本守卫：固定签名配置、keystore 忽略规则与 Termux 一键脚本完整性', () => {
  const rootDir = path.resolve(__dirname, '..');
  const gradle = fs.readFileSync(path.join(rootDir, 'android-voice', 'app', 'build.gradle.kts'), 'utf8');
  const workflow = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'android-apk.yml'), 'utf8');
  const gitignore = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');
  const installSh = fs.readFileSync(path.join(rootDir, 'scripts', 'install-termux.sh'), 'utf8');

  assert.match(gradle, /create\("release"\)/, 'build.gradle.kts 必须支持固定 release signingConfig');
  assert.match(gradle, /DESK_VOICE_KEYSTORE_PATH/, 'build.gradle.kts 必须支持 CI 环境变量注入签名路径');
  assert.match(gradle, /keystore\.properties/, 'build.gradle.kts 必须支持本地 keystore.properties');
  assert.match(workflow, /DESK_VOICE_KEYSTORE_BASE64/, 'android-apk.yml 必须支持固定 keystore secret 解码');
  assert.match(workflow, /rm -f release\.keystore/, 'CI 构建完成后必须清理临时解码的 keystore 文件');
  assert.match(gitignore, /android-voice\/keystore\.properties/, '.gitignore 必须屏蔽 keystore.properties');
  assert.match(gitignore, /android-voice\/\*\.keystore/, '.gitignore 必须屏蔽 *.keystore');

  assert.match(installSh, /^#!\/bin\/sh/m);
  assert.match(installSh, /scripts\/doctor\.js/, 'Termux 引导脚本安装后应自动执行 doctor 体检');
  assert.match(installSh, /boot-termux\.sh/, 'Termux 引导脚本应自动配置开机自启');
});

test('ESP32-S3 EC11 物理审批旋钮 ↔ MCP /api/voice/ask 联动：confirm/open 语义分离、askId 防过期、长按不误杀队列 + 异步固件/ESPHome 守卫', async () => {
  // 1. 静态守卫：ESP32-S3 固件必须使用 FreeRTOS 队列异步上报、IRAM_ATTR 硬件中断、响应码校验且不含真实内网 IP
  const hwDir = path.resolve(__dirname, '..', 'hardware', 'esp32-desk-sensor');
  const ino = fs.readFileSync(path.join(hwDir, 'esp32_desk_sensor.ino'), 'utf8');
  const hwReadme = fs.readFileSync(path.join(hwDir, 'README.md'), 'utf8');
  const esphomeYaml = fs.readFileSync(path.join(hwDir, 'esphome-desk-sensor.yaml'), 'utf8');
  assert.match(ino, /IRAM_ATTR/, 'EC11 旋转编码器必须采用 IRAM_ATTR 硬件中断');
  assert.match(ino, /X-DeskSensor-Token/, 'ESP32 固件请求头必须默认使用低权限 X-DeskSensor-Token');
  assert.equal(/X-DeskCore-Token/.test(ino), false, 'ESP32 固件严禁引导明文发送全局管理员头 X-DeskCore-Token');
  assert.match(ino, /xTaskCreatePinnedToCore/, 'ESP32 固件必须将 HTTP POST 移入独立 FreeRTOS 任务');
  assert.match(ino, /xQueueCreate/, 'ESP32 固件必须通过队列解耦采样与 HTTP 上报');
  assert.match(ino, /code\s*>=\s*200\s*&&\s*code\s*<\s*300/, 'ESP32 固件必须校验 HTTP 2xx 响应码');
  assert.equal(/192\.168\.2\./.test(ino), false, 'ESP32 固件严禁硬编码真实局域网 IP');
  assert.equal(/192\.168\.2\./.test(hwReadme), false, 'ESP32 README 严禁硬编码真实局域网 IP');
  assert.equal(/while\s*\(\s*WiFi\.status\(\)\s*!=\s*WL_CONNECTED/.test(ino), false, 'ESP32 固件严禁在主循环中使用阻塞式 Wi-Fi 重连循环');
  assert.match(esphomeYaml, /X-DeskSensor-Token:\s*!secret\s+desk_sensor_token/, 'ESPHome 配置必须携带低权限 X-DeskSensor-Token 鉴权头');

  // 1b. Android Desk Voice 必须消费 ask-settled 并仅在匹配 activeExtAskId 时打断当前题（不误杀下一题）
  const voiceKt = fs.readFileSync(
    path.resolve(__dirname, '..', 'android-voice', 'app', 'src', 'main', 'java', 'com', 'deskcore', 'voice', 'VoiceWakeService.kt'),
    'utf8'
  );
  assert.match(voiceKt, /currentEvent\s*==\s*"ask-settled"/, 'VoiceWakeService.kt 必须监听 SSE ask-settled 事件');
  assert.match(voiceKt, /shouldInterruptActiveAsk\(activeExtAskId\.get\(\),\s*settledId\)/, 'ask-settled 仅允许打断当前匹配的 activeExtAskId');
  assert.match(voiceKt, /settledExtAskIds\.contains\(extAsk\.askId\)/, '外部结算后必须跳过多余的 postAskReply 回传');

  // 2. 真实 HTTP 端到端验证（使用独立临时 data dir 隔离落盘验证）
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-knob-e2e-'));
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'esp32-knob-test-tok';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'esp32-knob-test-tok' };

  const sseEvents = [];
  await fetch(`${base}/api/extensions`, { method: 'POST', headers: hdr, body: JSON.stringify({ esp32: true, voice: true }) });
  const sseReq = http.get(`${base}/api/voice/stream?role=voice&token=esp32-knob-test-tok`, (res) => {
    let buf = '';
    let curEvent = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) curEvent = '';
        else if (line.startsWith('event:')) curEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          try { sseEvents.push({ event: curEvent, data: JSON.parse(line.slice(5).trim()) }); } catch (_) {}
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

    // 先上报一次常规遥测以生成 sensors.json 基准时间戳
    await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', presence: true, tempC: 24.5, humidity: 45 })
    });
    const sensorsPath = path.join(tmpDataDir, 'sensors.json');
    const beforeMtime = fs.existsSync(sensorsPath) ? fs.statSync(sensorsPath).mtimeMs : 0;
    await new Promise(r => setTimeout(r, 25));

    // 场景 A：kind='confirm' 短按直接物理批准，且不伪造声纹满分
    const askConfirmP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '确认部署生产版本？', kind: 'confirm', timeoutSec: 15, source: 'Antigravity' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 60));

    // askId 不匹配时严禁误批当前提问
    const staleRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'click', knobSteps: 1, askId: 'ask-stale-000' })
    })).json();
    assert.equal(staleRes.knobAction.action, 'stale_ask_ignored');

    const knobClickRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', presence: true, knobEvent: 'click', knobSteps: 1 })
    })).json();
    assert.equal(knobClickRes.ok, true);
    assert.equal(knobClickRes.knobAction.action, 'ask_confirmed');

    const askConfirmDone = await askConfirmP;
    assert.equal(askConfirmDone.answered, true);
    assert.equal(askConfirmDone.approved, true);
    assert.equal(askConfirmDone.inputMethod, 'knob');
    assert.equal(askConfirmDone.reason, 'knob_confirm');
    assert.equal(askConfirmDone.speaker.channel, 'esp32-knob');
    assert.equal(askConfirmDone.speaker.isOwner, null);
    assert.equal(askConfirmDone.speaker.score, null);

    // 验证纯旋钮事件跳过 sensors.json 同步写盘
    const afterKnobMtime = fs.existsSync(sensorsPath) ? fs.statSync(sensorsPath).mtimeMs : 0;
    assert.equal(afterKnobMtime, beforeMtime, '纯旋钮事件不应触发 sensors.json 同步落盘');

    // 场景 B：默认开放式提问（kind='open'）短按只唤醒屏幕，绝不伪造“已批准”
    const askOpenP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: '今晚想吃什么？', timeoutSec: 15, source: 'Antigravity' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 60));

    const openClickRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'click', knobSteps: 1 })
    })).json();
    assert.equal(openClickRes.knobAction.action, 'wake_only_open_ask');

    const openPending = await (await fetch(`${base}/api/voice/ask`, { headers: hdr })).json();
    assert.equal(openPending.pending.length, 1);
    assert.equal(openPending.pending[0].kind, 'open');

    // 模拟用户随后用语音正常回答开放式问题
    await fetch(`${base}/api/voice/ask/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ askId: openPending.activeAskId, answered: true, text: '拉面吧' })
    });
    const askOpenDone = await askOpenP;
    assert.equal(askOpenDone.answered, true);
    assert.equal(askOpenDone.text, '拉面吧');

    // 场景 C：队列同时存在提问 A 与提问 B 时，长按只拒绝 A、不发全局 cancel、B 顺利接棒
    sseEvents.length = 0;
    const askAP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: 'A：确认清空临时缓存？', kind: 'confirm', timeoutSec: 15, source: 'Antigravity' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 50));
    const askBP = fetch(`${base}/api/voice/ask`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ prompt: 'B：确认重启服务？', kind: 'confirm', timeoutSec: 15, source: 'Antigravity' })
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 50));

    const knobLongRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'long_press', knobSteps: 1 })
    })).json();
    assert.equal(knobLongRes.ok, true);
    assert.equal(knobLongRes.knobAction.action, 'ask_rejected');

    const askADone = await askAP;
    assert.equal(askADone.answered, false);
    assert.equal(askADone.approved, false);
    assert.equal(askADone.reason, 'knob_reject');
    assert.equal(askADone.speaker.channel, 'esp32-knob');
    assert.equal(askADone.speaker.isOwner, null);

    await new Promise(r => setTimeout(r, 40));
    assert.equal(sseEvents.some(e => e.event === 'cancel'), false, '拒绝队列中的 A 时严禁广播全局 cancel');
    assert.equal(sseEvents.some(e => e.event === 'ask-settled' && e.data.askId === askADone.askId), true, '应广播 scoped ask-settled 事件');

    // 验证 B 依然存活且短按可直接批准
    const bPending = await (await fetch(`${base}/api/voice/ask`, { headers: hdr })).json();
    assert.equal(bPending.pending.length, 1);
    assert.equal(bPending.activeAskId === askADone.askId, false);

    const bClickRes = await (await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ device: 'esp32-desk', knobEvent: 'click', knobSteps: 1, askId: bPending.activeAskId })
    })).json();
    assert.equal(bClickRes.knobAction.action, 'ask_confirmed');
    const askBDone = await askBP;
    assert.equal(askBDone.answered, true);
    assert.equal(askBDone.approved, true);
    assert.equal(askBDone.reason, 'knob_confirm');
  } finally {
    sseReq.destroy();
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
