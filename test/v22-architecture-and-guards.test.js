'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const {
  isLoopbackIP,
  isAllowedIP,
  timingSafeTokenMatch,
  isRequestAuthorized,
  createRateLimiter,
  getLocalInterfaceIpSet,
  validateExternalHttpUrl
} = require('../src/security');
const { resolveAndPinEndpoint, pinnedFetch } = require('../src/outbound-fetch');
const { createVoiceBus } = require('../src/voice-bus');
const { createCoreRouteHandlers } = require('../src/routes');
const { createNetworkQrHelper } = require('../src/network-qr');
const { runDoctorDiagnostics } = require('../scripts/doctor');
const { CORE_PUBLIC_API_ROUTES, createDeskCoreServer, resolveTlsOptions, validateTlsPair } = require('../server');

// 纯 Node crypto DER 自签名 X.509 证书生成器（仅用于单测验证 TLS 配对、过期与并发双实例，零外部依赖）
function derLen(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, body) { return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); }
function derSeq(...parts) { return derTag(0x30, Buffer.concat(parts)); }
function derSet(...parts) { return derTag(0x31, Buffer.concat(parts)); }
function derInt(buf) {
  let b = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from([buf]);
  while (b.length > 1 && b[0] === 0x00) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTag(0x02, b);
}
function derOid(nums) {
  const out = [40 * nums[0] + nums[1]];
  for (let i = 2; i < nums.length; i++) {
    let v = nums[i];
    const tmp = [v & 0x7f];
    while ((v >>= 7) > 0) tmp.unshift((v & 0x7f) | 0x80);
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtcTime(date) {
  const pad = n => String(n).padStart(2, '0');
  const s = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function makeTestSelfSignedCert({ notBefore, notAfter, cn = '127.0.0.1' }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256RsaOid = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00]));
  const name = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(cn, 'utf8')))));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(crypto.randomBytes(8)),
    sha256RsaOid,
    name,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    name,
    spki
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sha256RsaOid, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

test('v2.2.0 静态路由鉴权覆盖审计：除显式白名单外 100% /api/* 必过单点默认拒绝出口', () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const guardMarker = "if (urlPath.startsWith('/api/') && !CORE_PUBLIC_API_ROUTES.has(routeKey))";
  const dispatchMarker = 'for (const handleRoute of ROUTE_HANDLERS)';
  const guardIdx = serverSrc.indexOf(guardMarker);
  const dispatchIdx = serverSrc.indexOf(dispatchMarker);
  assert.ok(guardIdx > 0, 'server.js 必须保留集中式默认拒绝守卫');
  assert.ok(dispatchIdx > guardIdx, '所有分域路由分发必须位于集中式默认拒绝守卫之后');

  // 扫描守卫之前的所有 /api/* 路由匹配，确认全部显式登记在 CORE_PUBLIC_API_ROUTES
  const preGuardCode = serverSrc.slice(0, guardIdx);
  const routeRe = /urlPath\s*===\s*['"](\/api\/[^'"]+)['"]\s*&&\s*req\.method\s*===\s*['"]([A-Z]+)['"]/g;
  const preGuardRoutes = [];
  for (const m of preGuardCode.matchAll(routeRe)) {
    preGuardRoutes.push(`${m[2]} ${m[1]}`);
  }
  assert.ok(preGuardRoutes.length >= 3);
  for (const rk of preGuardRoutes) {
    assert.ok(
      CORE_PUBLIC_API_ROUTES.has(rk),
      `守卫前置路由 ${rk} 未在 CORE_PUBLIC_API_ROUTES 显式声明，存在绕过风险`
    );
  }

  // 确认模块化瘦身红线并与 CONTRIBUTING.md 声明完全一致（防文档漂移与巨石回潮）
  const contribDoc = fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8');
  const budgetMatch = contribDoc.match(/server\.js.*<(\d+)/);
  assert.ok(budgetMatch, 'CONTRIBUTING.md 必须明示 server.js 行数上限');
  const docServerLimit = parseInt(budgetMatch[1], 10);
  const serverLines = serverSrc.split(/\r?\n/).length;
  const assistantLines = fs.readFileSync(path.join(ROOT, 'assistant.js'), 'utf8').split(/\r?\n/).length;
  const appJsBytes = fs.statSync(path.join(ROOT, 'public', 'app.js')).size;
  assert.ok(serverLines < docServerLimit, `server.js 必须严格小于 CONTRIBUTING.md 承诺的 <${docServerLimit} 行，当前 ${serverLines} 行`);
  const headerBudgetMatch = serverSrc.split(/\r?\n/)[1]?.match(/<(\d+)\s*行/);
  if (headerBudgetMatch) {
    assert.ok(serverLines < parseInt(headerBudgetMatch[1], 10), `server.js 实测 ${serverLines} 行超出自身顶部注释声明的 <${headerBudgetMatch[1]} 行`);
  }
  assert.ok(assistantLines < 350, `assistant.js 应保持轻量编排器 (<350 行)，当前 ${assistantLines} 行`);
  assert.ok(appJsBytes < 75 * 1024, `public/app.js 应保持模块化 (<75KB)，当前 ${(appJsBytes / 1024).toFixed(1)}KB`);

  // 校验第三方 Android 构建输入 SHA-256 清单与前端安全红线
  const digests = fs.readFileSync(path.join(ROOT, 'android-voice', 'third-party-digests.sha256'), 'utf8')
    .split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  assert.equal(digests.length, 7, 'android-voice/third-party-digests.sha256 必须钉扎全部 7 个外部构建输入');
  for (const line of digests) {
    assert.match(line, /^[0-9a-f]{64}\s+\S+$/, `非法 SHA-256 行: ${line}`);
  }
  const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(appSrc, /detGpuMeta.*escHtml\(g\.tempC\)/, 'NVIDIA GPU 详情分支必须对全部字段执行 escHtml 转义');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'settings-and-controls.js'), 'utf8');
  assert.match(settingsSrc, /noopener,noreferrer/, '前端 window.open 必须携带 noopener,noreferrer');
});

test('v2.2.0 鉴权原语 Fail-Closed + X-DeskSensor-Token 严格限定作用域 + 真网卡自递归拦截', async () => {
  // 1. timingSafeTokenMatch 空期望口令严格返回 false（杜绝 Fail-Open 原语）
  assert.equal(timingSafeTokenMatch('', ''), false);
  assert.equal(timingSafeTokenMatch('abc', ''), false);
  assert.equal(timingSafeTokenMatch('secret-1', 'secret-1'), true);

  // 2. isRequestAuthorized 原语默认 Fail-Closed（空口令与 ?token= 默认均拒绝）；X-DeskSensor-Token 仅当 acceptSensorHeader=true 时生效
  const u = new URL('http://127.0.0.1:8890/api/status');
  const uQuery = new URL('http://127.0.0.1:8890/api/sensor/report?token=sensor-only-secret');
  const reqSensorHdr = { headers: { 'x-desksensor-token': 'sensor-only-secret' } };
  assert.equal(isRequestAuthorized({ headers: {} }, u, ''), false, '空期望口令默认必须 Fail-Closed 拒绝');
  assert.equal(isRequestAuthorized({ headers: {} }, u, '', { allowUnauthenticated: true }), true);
  assert.equal(isRequestAuthorized({ headers: {} }, uQuery, 'sensor-only-secret', { allowLoopbackBypass: false, acceptSensorHeader: true }), false, '传感器路径严禁接受 ?token= 查询串');
  assert.equal(isRequestAuthorized(reqSensorHdr, u, 'sensor-only-secret', { allowLoopbackBypass: false }), false);
  assert.equal(isRequestAuthorized(reqSensorHdr, u, 'sensor-only-secret', { allowLoopbackBypass: false, acceptSensorHeader: true }), true);

  // 2b. createRateLimiter 真 LRU：活跃客户端在洪水超过 maxKeys 后不得被优先驱逐
  let fakeNow = 100000;
  const rl = createRateLimiter({ windowMs: 60000, max: 5, maxKeys: 4, sweepIntervalMs: 5000, nowFn: () => fakeNow });
  assert.equal(rl.check('192.168.1.10').allowed, true);
  assert.equal(rl.check('192.168.1.10').remaining, 3);
  // 注入新 key 填满桶，期间活跃客户端再次命中以刷新 LRU 位置
  rl.check('10.0.0.1');
  rl.check('10.0.0.2');
  assert.equal(rl.check('192.168.1.10').remaining, 2);
  rl.check('10.0.0.3');
  rl.check('10.0.0.4');
  // 活跃客户端 192.168.1.10 的计数必须仍在（未被 FIFO 淘汰重置为 4）
  assert.equal(rl.check('192.168.1.10').remaining, 1, '真 LRU 必须保留近期活跃客户端计数，优先淘汰最早不活跃键');

  // 3. 真网卡自递归拦截：无论路径是什么、无论是否允许私网/回环，指向本机网卡 + selfPort 一律拦截
  const localIps = Array.from(getLocalInterfaceIpSet(true)).filter(ip => ip !== 'localhost');
  assert.ok(localIps.includes('127.0.0.1'));
  for (const ip of localIps.slice(0, 6)) {
    const hostLit = ip.includes(':') ? `[${ip}]` : ip;
    const url = `http://${hostLit}:8890/api/any-arbitrary-new-route/`;
    const rStatic = validateExternalHttpUrl(url, { selfPort: 8890, allowLocalhost: true, allowPrivateLan: true });
    assert.equal(rStatic.ok, false, `validateExternalHttpUrl 必须拦截本机网卡 ${ip}:8890 任意路径自递归`);
    const rPin = await resolveAndPinEndpoint(url, { selfPort: 8890, allowLocalhost: true, allowPrivateLan: true });
    assert.equal(rPin.ok, false, `resolveAndPinEndpoint 必须拦截本机网卡 ${ip}:8890 自递归`);
    assert.ok(
      rPin.reason === 'blocked_self_recursion' || rPin.reason === 'blocked_metadata_host',
      `unexpected block reason for ${ip}: ${rPin.reason}`
    );
  }

  // 4. DNS 解析指向本机网卡 + selfPort 同样拦截
  const lanIp = localIps.find(ip => !ip.startsWith('127.') && ip !== '::1' && !ip.includes(':')) || '127.0.0.1';
  const dnsSelf = await resolveAndPinEndpoint('http://lan-alias.example.test:8890/api/status', {
    selfPort: 8890,
    allowLocalhost: true,
    allowPrivateLan: true,
    lookupFn: async () => [{ address: lanIp, family: 4 }]
  });
  assert.equal(dnsSelf.ok, false);
  assert.equal(dnsSelf.reason, 'blocked_dns_self_recursion');
});

test('v2.2.0 出站空体 204 + timeoutMs=0 不挂起 + 前端零 ?token= 查询串 + Header SSE 实测闭环', async () => {
  // 1. 静态断言 public/**/*.js 绝不将口令拼入 EventSource 或 URL ?token= 查询串
  const pubFiles = [
    'public/app.js',
    'public/core-addon.js',
    'public/js/core-voice-approval.js',
    'public/js/i18n.js',
    'public/js/sse-client.js',
    'public/js/settings-and-controls.js',
    'public/js/demo-mode.js'
  ];
  for (const rel of pubFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/new\s+EventSource\s*\(/.test(src), false, `${rel} 不得再使用明文 Query 鉴权的 EventSource`);
    assert.equal(/['"][?&]token=['"]\s*\+/.test(src), false, `${rel} 不得将口令拼接到 URL 查询串`);
  }

  // 2. 启动本地测试服务：同时验证 204 空响应 (timeoutMs=0) 与 Header-only SSE 推送
  const srv = http.createServer((req, res) => {
    if (req.url === '/empty-204') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/sse-header-only') {
      if (req.url.includes('token=')) {
        res.writeHead(400);
        res.end('query token forbidden');
        return;
      }
      if (req.headers['x-deskcore-token'] !== 'hdr-sse-secret-22') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('event: voice\ndata: {"state":"speaking","reply":"header-sse-ok"}\n\n');
      res.write('event: ask\ndata: {"askId":"ask-demo"}\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // 204 空响应 + timeoutMs=0 立即返回空串，绝不挂起
    const r204 = await pinnedFetch(`http://127.0.0.1:${port}/empty-204`, { allowLocalhost: true, timeoutMs: 0 });
    assert.equal(r204.status, 204);
    assert.equal(await r204.text(), '');

    // 加载真实 public/js/sse-client.js 并在真实 HTTP SSE 通道验证 Header 鉴权收包与 close() 清理
    const sseSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'sse-client.js'), 'utf8');
    const sandbox = { fetch, AbortController, TextDecoder };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(sseSrc, sandbox, { filename: 'public/js/sse-client.js' });

    const received = [];
    await new Promise((resolve, reject) => {
      const handle = sandbox.openDeskSse(`http://127.0.0.1:${port}/sse-header-only`, {
        token: 'hdr-sse-secret-22',
        onEvent(ev, data) {
          received.push({ ev, data: JSON.parse(data) });
          if (received.length >= 2) {
            handle.close();
            resolve();
          }
        },
        onError(err) {
          reject(err);
        }
      });
      setTimeout(() => { handle.close(); reject(new Error('SSE timeout')); }, 3000).unref();
    });

    assert.equal(received.length, 2);
    assert.equal(received[0].ev, 'voice');
    assert.equal(received[0].data.reply, 'header-sse-ok');
    assert.equal(received[1].ev, 'ask');
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test('v2.2.0 voice-bus 密码学随机 UUID askId 与 25 轮高并发排队压力零残留', async () => {
  const bus = createVoiceBus({ maxVoiceAskQueue: 5 });
  const fakeUiClient = {
    role: 'ui',
    writableEnded: false,
    write() { return true; },
    end() { this.writableEnded = true; }
  };
  bus.registerSseClient(fakeUiClient, 'ui');

  const seenIds = new Set();
  const uuidRe = /^ask-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // 5 批 × 5 并发（每批第 6 个触发 queueFull），验证 UUID 随机性、队列满拦截与逐题确定性结算
  for (let batch = 0; batch < 5; batch++) {
    const batchItems = [];
    for (let i = 0; i < 5; i++) {
      const enq = bus.enqueueVoiceAsk({ prompt: `batch-${batch}-q-${i}`, kind: 'confirm', timeoutSec: 15 });
      assert.ok(enq.askId);
      assert.match(enq.askId, uuidRe, 'askId 必须由密码学随机 UUID v4 生成');
      assert.equal(seenIds.has(enq.askId), false);
      seenIds.add(enq.askId);
      batchItems.push(enq);
    }
    const overflow = bus.enqueueVoiceAsk({ prompt: 'overflow', kind: 'confirm', timeoutSec: 15 });
    assert.equal(overflow.queueFull, true, '超出 maxVoiceAskQueue 必须拒绝入队');

    for (const item of batchItems) {
      assert.equal(bus.getActiveVoiceAskId(), item.askId);
      const settled = bus.settlePendingVoiceAsk(item.askId, {
        ok: true,
        askId: item.askId,
        answered: true,
        approved: true,
        text: 'ok',
        reason: 'stress_ok'
      });
      assert.equal(settled, true);
      const res = await item.replyPromise;
      assert.equal(res.approved, true);
    }
    assert.equal(bus.getActiveVoiceAskId(), null);
    assert.equal(bus.listPendingAsks().length, 0);
  }
  assert.equal(seenIds.size, 25);
  bus.closeAllSseClients();
});

test('v2.2.0 深度收口：默认禁私网一致、415 防表单 CSRF、禁 GET /api/notify、/api/health 收敛、TLS 校验、IPv6 Pinning 与路由契约断言', async () => {
  // 1. 静态 URL 校验器与出站 Pinning 引擎默认均拒绝私有局域网与回环
  assert.equal(validateExternalHttpUrl('http://192.168.1.50:8123/test').ok, false, 'validateExternalHttpUrl 默认必须拒绝私网');
  assert.equal(validateExternalHttpUrl('http://192.168.1.50:8123/test', { allowPrivateLan: true }).ok, true);
  assert.equal((await resolveAndPinEndpoint('http://192.168.1.50:8123/test')).ok, false, 'outbound-fetch 默认必须拒绝私网');

  // 2. IPv6 字面量 [::1] 归一化校验（pin.host 不含方括号）
  const ipv6Pin = await resolveAndPinEndpoint('http://[::1]:18080/ping', { selfPort: 8890, allowLocalhost: true });
  assert.equal(ipv6Pin.ok, true);
  assert.equal(ipv6Pin.host, '::1');
  assert.equal(ipv6Pin.address, '::1');
  assert.equal(ipv6Pin.family, 6);

  // 3. isRequestAuthorized 候选头遍历：错误 X-DeskSensor-Token 不应遮蔽合法 X-DeskCore-Token
  const u = new URL('http://127.0.0.1:8890/api/sensor/report');
  assert.equal(
    isRequestAuthorized(
      { headers: { 'x-desksensor-token': 'wrong-sensor', 'x-deskcore-token': 'valid-admin' } },
      u,
      'valid-admin',
      { allowLoopbackBypass: false, acceptSensorHeader: true }
    ),
    true
  );

  // 4. resolveTlsOptions 配置不全时严格 Fail-Closed
  assert.equal(resolveTlsOptions({}), null);
  assert.throws(() => resolveTlsOptions({ DESK_CORE_TLS_CERT: '/tmp/only-cert.pem' }), /TLS 配置不完整/);
  assert.throws(() => resolveTlsOptions({ DESK_CORE_TLS_KEY: '/tmp/only-key.pem' }), /TLS 配置不完整/);

  // 5. createCoreRouteHandlers 缺少必填依赖键时立即抛错（Fail-Fast）
  assert.throws(() => createCoreRouteHandlers({ PORT: 8890 }), /missing required context keys/);

  // 6. 实服验证：非 JSON Content-Type 返回 415、非法 JSON 返回 400、GET /api/notify 返回 405、未认证 /api/health 收敛敏感元字段
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevReqLoop = process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
  process.env.DESK_CORE_TOKEN = 'hardening-v22-token';
  process.env.DESK_REQUIRE_LOOPBACK_TOKEN = '1';
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const unauthHealth = await (await fetch(`${base}/api/health`)).json();
    assert.equal(unauthHealth.ok, true);
    assert.equal(unauthHealth.authRequired, true);
    assert.equal(unauthHealth.authStatus, undefined, '未认证 /api/health 不应暴露内部 authStatus');
    assert.equal(unauthHealth.sensorTokenEnabled, undefined, '未认证 /api/health 不应暴露 sensorTokenEnabled');

    const authHealth = await (await fetch(`${base}/api/health`, {
      headers: { 'X-DeskCore-Token': 'hardening-v22-token' }
    })).json();
    assert.equal(authHealth.ok, true);
    assert.equal(authHealth.authStatus, 'env');
    assert.equal(typeof authHealth.sensorTokenEnabled, 'boolean');

    const getNotify = await fetch(`${base}/api/notify?title=evil`, {
      headers: { 'X-DeskCore-Token': 'hardening-v22-token' }
    });
    assert.equal(getNotify.status, 405, 'GET /api/notify 必须返回 405 禁止写副作用');
    assert.equal(getNotify.headers.get('allow'), 'POST');

    const formPost = await fetch(`${base}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-DeskCore-Token': 'hardening-v22-token' },
      body: 'title=csrf&body=form'
    });
    assert.equal(formPost.status, 415, '表单 Content-Type 必须返回 415 Unsupported Media Type');

    const badJson = await fetch(`${base}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'hardening-v22-token' },
      body: 'not-valid-json'
    });
    assert.equal(badJson.status, 400, '非法 JSON 请求体必须返回 400');

    // 7. IPv6 链路本地 RFC 4291 边界：fe80::1 / febf::1 必拦；fe8::1 (0fe8::1) 不属链路本地
    assert.equal(validateExternalHttpUrl('http://[fe80::1]:8080/a', { allowPrivateLan: true }).ok, false);
    assert.equal(validateExternalHttpUrl('http://[febf::1]:8080/a', { allowPrivateLan: true }).ok, false);
    assert.equal(validateExternalHttpUrl('http://[fe8::1]:8080/a', { allowPrivateLan: true }).ok, true);

    // 8. TLS scheme 端到端贯穿 network-qr（含显式 http:// PUBLIC_HOST 升级为 https:// 与无全局状态竞态）
    const prevPubHost = process.env.DESK_CORE_PUBLIC_HOST;
    process.env.DESK_CORE_PUBLIC_HOST = 'http://192.168.1.99:8890';
    try {
      const tlsQr = createNetworkQrHelper({
        port: 8890,
        qr: { toSvg: () => '<svg/>' },
        buildPairingUrl: (u, t) => `${u}#token=${t}`
      });
      const tlsUrls = tlsQr.getNetworkUrls({ embedToken: '', scheme: 'https' });
      assert.ok(tlsUrls.some(u => u.url === 'https://192.168.1.99:8890/'), 'TLS 模式下显式 http:// PUBLIC_HOST 必须自动升级为 https://');
      for (const item of tlsUrls) {
        assert.match(item.url, /^https:\/\//, `TLS 模式下配对地址必须使用 https://，实际 ${item.url}`);
      }
      const tlsQrHtml = tlsQr.renderCoreQrConnectPage({ embedToken: '', authRequired: true, scheme: 'https' });
      assert.match(tlsQrHtml, /https:\/\/127\.0\.0\.1:8890\/qr/);
    } finally {
      if (prevPubHost === undefined) delete process.env.DESK_CORE_PUBLIC_HOST;
      else process.env.DESK_CORE_PUBLIC_HOST = prevPubHost;
    }

    // 8b. isAllowedIP & isLoopbackIP 十六进制 IPv4-mapped IPv6 对齐 + Gradle wrapper SHA-256 校验
    assert.equal(isAllowedIP('::ffff:c0a8:010a'), true, '::ffff:c0a8:010a (192.168.1.10) 应放行');
    assert.equal(isAllowedIP('::ffff:0808:0808'), false, '::ffff:0808:0808 (8.8.8.8) 必须拦截');
    assert.equal(isLoopbackIP('::ffff:7f00:0001'), true, '::ffff:7f00:1 (127.0.0.1) 应识别为回环');
    assert.equal(isLoopbackIP('::ffff:c0a8:010a'), false);
    const gradleProps = fs.readFileSync(path.join(ROOT, 'android-voice', 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'utf8');
    assert.match(gradleProps, /^distributionSha256Sum=[0-9a-f]{64}$/m, 'Gradle wrapper 必须锁定 64 位 distributionSha256Sum');

    // 9. Doctor & resolveTlsOptions 真实证书核验：不存在 / 错配私钥 / 已过期 / REQUIRE_TLS 全量 FAIL，合法配对 PASS 且双实例零串扰
    const now = Date.now();
    const validPair = makeTestSelfSignedCert({ notBefore: new Date(now - 3600_000), notAfter: new Date(now + 86400_000) });
    const otherPair = makeTestSelfSignedCert({ notBefore: new Date(now - 3600_000), notAfter: new Date(now + 86400_000) });
    const expiredPair = makeTestSelfSignedCert({ notBefore: new Date(now - 172800_000), notAfter: new Date(now - 3600_000) });

    assert.throws(() => validateTlsPair(validPair.certPem, otherPair.keyPem), /不匹配/);
    assert.throws(() => validateTlsPair(expiredPair.certPem, expiredPair.keyPem), /已过期/);
    assert.throws(() => resolveTlsOptions({ DESK_CORE_REQUIRE_TLS: '1' }), /DESK_CORE_REQUIRE_TLS/);

    const tlsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-tls-test-'));
    try {
      const fValidCert = path.join(tlsTmpDir, 'valid.crt');
      const fValidKey = path.join(tlsTmpDir, 'valid.key');
      const fOtherKey = path.join(tlsTmpDir, 'other.key');
      const fExpiredCert = path.join(tlsTmpDir, 'expired.crt');
      const fExpiredKey = path.join(tlsTmpDir, 'expired.key');
      fs.writeFileSync(fValidCert, validPair.certPem);
      fs.writeFileSync(fValidKey, validPair.keyPem);
      fs.writeFileSync(fOtherKey, otherPair.keyPem);
      fs.writeFileSync(fExpiredCert, expiredPair.certPem);
      fs.writeFileSync(fExpiredKey, expiredPair.keyPem);

      const mockOffline = async () => ({ ok: false, status: 0, latencyMs: 1, error: 'ECONNREFUSED' });
      const rMissing = await runDoctorDiagnostics({ env: { DESK_CORE_TLS_CERT: path.join(tlsTmpDir, 'nope.crt'), DESK_CORE_TLS_KEY: fValidKey }, httpProbe: mockOffline });
      assert.equal(rMissing.checks.find(c => c.name === '传输层安全 (TLS/隧道)').status, 'FAIL');
      const rMismatch = await runDoctorDiagnostics({ env: { DESK_CORE_TLS_CERT: fValidCert, DESK_CORE_TLS_KEY: fOtherKey }, httpProbe: mockOffline });
      assert.equal(rMismatch.checks.find(c => c.name === '传输层安全 (TLS/隧道)').status, 'FAIL', '证书与私钥错配必须判 FAIL');
      const rExpired = await runDoctorDiagnostics({ env: { DESK_CORE_TLS_CERT: fExpiredCert, DESK_CORE_TLS_KEY: fExpiredKey }, httpProbe: mockOffline });
      assert.equal(rExpired.checks.find(c => c.name === '传输层安全 (TLS/隧道)').status, 'FAIL', '已过期证书必须判 FAIL');
      const rReqMissing = await runDoctorDiagnostics({ env: { DESK_CORE_REQUIRE_TLS: '1' }, httpProbe: mockOffline });
      assert.equal(rReqMissing.checks.find(c => c.name === '传输层安全 (TLS/隧道)').status, 'FAIL', 'DESK_CORE_REQUIRE_TLS=1 未配证书必须判 FAIL');
      const rValid = await runDoctorDiagnostics({ env: { DESK_CORE_TLS_CERT: fValidCert, DESK_CORE_TLS_KEY: fValidKey }, httpProbe: mockOffline });
      assert.equal(rValid.checks.find(c => c.name === '传输层安全 (TLS/隧道)').status, 'PASS');
      assert.equal(rValid.checks.find(c => c.name === '出站安全默认策略一致性').status, 'PASS');

      // 并发起一个 HTTPS 实例与现有 HTTP 实例并存，确认 /api/network 各自返回独立协议零串扰
      const httpsSrv = createDeskCoreServer({ tls: { cert: validPair.certPem, key: validPair.keyPem } });
      await new Promise(r => httpsSrv.listen(0, '127.0.0.1', r));
      try {
        const httpsNet = await new Promise((resolve, reject) => {
          const req = https.get({
            hostname: '127.0.0.1',
            port: httpsSrv.address().port,
            path: '/api/network',
            headers: { 'X-DeskCore-Token': 'hardening-v22-token' },
            ca: validPair.certPem,
            checkServerIdentity: () => undefined
          }, (res) => {
            const ch = [];
            res.on('data', d => ch.push(d));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))));
          });
          req.on('error', reject);
        });
        const httpsStatus = await new Promise((resolve, reject) => {
          const req = https.get({
            hostname: '127.0.0.1',
            port: httpsSrv.address().port,
            path: '/api/status',
            headers: { 'X-DeskCore-Token': 'hardening-v22-token' },
            ca: validPair.certPem,
            checkServerIdentity: () => undefined
          }, (res) => {
            const ch = [];
            res.on('data', d => ch.push(d));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))));
          });
          req.on('error', reject);
        });
        const httpNet = await (await fetch(`${base}/api/network`, { headers: { 'X-DeskCore-Token': 'hardening-v22-token' } })).json();
        const httpStatus = await (await fetch(`${base}/api/status`, { headers: { 'X-DeskCore-Token': 'hardening-v22-token' } })).json();
        assert.equal(httpsNet.scheme, 'https', 'HTTPS 实例 /api/network 必须返回 scheme=https');
        assert.equal(httpsStatus.core.edge.scheme, 'https', 'HTTPS 实例 /api/status 必须返回 core.edge.scheme=https');
        assert.equal(httpNet.scheme, 'http', '并发并存的 HTTP 实例 /api/network 必须保持 scheme=http 零串扰');
        assert.equal(httpStatus.core.edge.scheme, 'http', '并发并存的 HTTP 实例 /api/status 必须保持 core.edge.scheme=http 零串扰');
      } finally {
        if (typeof httpsSrv.closeAllConnections === 'function') httpsSrv.closeAllConnections();
        await new Promise(r => httpsSrv.close(r));
      }
    } finally {
      fs.rmSync(tlsTmpDir, { recursive: true, force: true });
    }
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    if (prevTok === undefined) delete process.env.DESK_CORE_TOKEN;
    else process.env.DESK_CORE_TOKEN = prevTok;
    if (prevReqLoop === undefined) delete process.env.DESK_REQUIRE_LOOPBACK_TOKEN;
    else process.env.DESK_REQUIRE_LOOPBACK_TOKEN = prevReqLoop;
  }

  // 10. Fail-Closed 且口令为空时 /api/health 严格仅返回 5 个最小字段（绝不泄露内部状态）
  const fcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-fc-health-'));
  try {
    fs.writeFileSync(path.join(fcDir, 'auth-token'), '   \n', 'utf8');
    const randPort = 28000 + Math.floor(Math.random() * 10000);
    const fcProc = require('node:child_process').spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, DESK_CORE_PORT: String(randPort), DESK_CORE_HOST: '127.0.0.1', DESK_CORE_DATA_DIR: fcDir, DESK_CORE_TOKEN: '', DESK_HUB_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      let healthJson = null;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${randPort}/api/health`);
          if (r.ok) { healthJson = await r.json(); break; }
        } catch (_) {}
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(healthJson, 'Fail-Closed 子进程必须响应 /api/health');
      assert.equal(healthJson.authError, true);
      assert.equal(healthJson.authRequired, true);
      assert.equal(healthJson.voiceClients, undefined, 'Fail-Closed 空口令下 /api/health 不得泄露 voiceClients');
      assert.equal(healthJson.sensorTokenEnabled, undefined, 'Fail-Closed 空口令下 /api/health 不得泄露 sensorTokenEnabled');
      assert.equal(Object.keys(healthJson).length, 5, 'Fail-Closed /api/health 必须严格收敛为 5 个最小字段');
    } finally {
      fcProc.kill();
    }
  } finally {
    fs.rmSync(fcDir, { recursive: true, force: true });
  }

  // 11. 存量升级路径（已有 core-config.json、无 auth-token）：本机安全回环可 200 管理并一键启用口令，代理/远端严格 401 且 /api/health 收敛 5 字段
  const legDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-legacy-upgrade-'));
  try {
    fs.writeFileSync(path.join(legDir, 'core-config.json'), JSON.stringify({ pcNode: { enabled: false } }), 'utf8');
    const legPort = 38000 + Math.floor(Math.random() * 10000);
    const legProc = require('node:child_process').spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, DESK_CORE_PORT: String(legPort), DESK_CORE_HOST: '127.0.0.1', DESK_CORE_DATA_DIR: legDir, DESK_CORE_TOKEN: '', DESK_HUB_TOKEN: '', DESK_REQUIRE_LOOPBACK_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      let localStatus = 0;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${legPort}/api/status`);
          localStatus = r.status;
          break;
        } catch (_) {}
        await new Promise(r => setTimeout(r, 100));
      }
      assert.equal(localStatus, 200, '存量升级本机安全回环必须允许访问 /api/status');
      // 模拟经反向代理/远端来源（X-Forwarded-For 剥夺回环豁免）：必须严格 401 且 /api/health 仅 5 字段、authRequired=true
      const proxiedStatus = await fetch(`http://127.0.0.1:${legPort}/api/status`, { headers: { 'X-Forwarded-For': '192.168.1.88' } });
      assert.equal(proxiedStatus.status, 401, '存量未配口令下非回环/代理请求必须严格 401 绝不 Fail-Open');
      const proxiedHealth = await (await fetch(`http://127.0.0.1:${legPort}/api/health`, { headers: { 'X-Forwarded-For': '192.168.1.88' } })).json();
      assert.equal(proxiedHealth.authRequired, true);
      assert.equal(Object.keys(proxiedHealth).length, 5, '存量未配口令下未认证 /api/health 必须严格收敛 5 字段');
      const proxiedNet = await (await fetch(`http://127.0.0.1:${legPort}/api/network`, { headers: { 'X-Forwarded-For': '192.168.1.88' } })).json();
      assert.equal(proxiedNet.authRequired, true, '/api/network 的 authRequired 必须与 /api/health 一致');
      const localCfg = await (await fetch(`http://127.0.0.1:${legPort}/api/config`)).json();
      assert.equal(localCfg.authRequired, true, '存量未配口令下 /api/config 的 authRequired 必须统一为 true');
      // 确认 README 绝不提供可复制的静态弱口令示例
      assert.equal(/DESK_CORE_TOKEN=change-me/i.test(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')), false);
      assert.equal(/DESK_CORE_TOKEN=change-me/i.test(fs.readFileSync(path.join(ROOT, 'README_EN.md'), 'utf8')), false);
      // 本机一键启用随机口令闭环
      const enRes = await (await fetch(`http://127.0.0.1:${legPort}/api/auth/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      })).json();
      assert.equal(enRes.ok, true);
      assert.ok(enRes.token && enRes.token.length >= 16);
    } finally {
      legProc.kill();
    }
  } finally {
    fs.rmSync(legDir, { recursive: true, force: true });
  }
});
