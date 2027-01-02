'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const {
  timingSafeTokenMatch,
  isRequestAuthorized,
  createRateLimiter,
  getLocalInterfaceIpSet,
  validateExternalHttpUrl
} = require('../src/security');
const { resolveAndPinEndpoint, pinnedFetch } = require('../src/outbound-fetch');
const { createVoiceBus } = require('../src/voice-bus');
const { CORE_PUBLIC_API_ROUTES } = require('../server');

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
