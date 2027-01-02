'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAndPinEndpoint, pinnedFetch } = require('../src/outbound-fetch');

test('outbound-fetch 连接级 DNS IP Pinning：仅解析一次、保留 Host 头、拦截 3xx/流式超限/多记录投毒与 Fail-Closed', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host }));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
      res.end();
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('A'.repeat(4096));
      return;
    }
    if (req.url === '/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"hello":"stream"}\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // 1. 仅执行一次 DNS lookup 并将连接固定到 127.0.0.1，同时保留原始 Host 头
    let lookupCalls = 0;
    const pinnedRes = await pinnedFetch(`http://pinned-demo.example.test:${port}/ok`, {
      lookupFn: async (hostname) => {
        lookupCalls += 1;
        assert.equal(hostname, 'pinned-demo.example.test');
        return [{ address: '127.0.0.1', family: 4 }];
      }
    });
    assert.equal(lookupCalls, 1, 'DNS lookup 只能发生一次，杜绝建连期二次解析 TOCTOU');
    assert.equal(pinnedRes.status, 200);
    assert.equal(pinnedRes.pinnedAddress, '127.0.0.1');
    const bodyJson = await pinnedRes.json();
    assert.equal(bodyJson.host, `pinned-demo.example.test:${port}`);

    // 2. DNS 解析失败严格 Fail-Closed（绝不静默放行）
    const dnsFail = await resolveAndPinEndpoint('http://nonexistent.invalid/v1', {
      lookupFn: async () => {
        const e = new Error('getaddrinfo ENOTFOUND');
        e.code = 'ENOTFOUND';
        throw e;
      }
    });
    assert.equal(dnsFail.ok, false);
    assert.equal(dnsFail.reason, 'dns_lookup_failed');

    // 3. 多记录 DNS 投毒：第 2 条记录指向云元数据即全量拒绝
    const poisonRes = await resolveAndPinEndpoint('http://dual-record.example.test/v1', {
      lookupFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 }
      ]
    });
    assert.equal(poisonRes.ok, false);
    assert.equal(poisonRes.reason, 'blocked_dns_metadata');

    // 4. 严格阻断 3xx 重定向
    await assert.rejects(
      () => pinnedFetch(`http://127.0.0.1:${port}/redirect`),
      (err) => err && err.code === 'blocked_redirect'
    );

    // 5. 流式字节上限拦截
    const bigResp = await pinnedFetch(`http://127.0.0.1:${port}/big`, { maxBytes: 1024 });
    await assert.rejects(() => bigResp.text(), /exceeds 1024 bytes limit/i);

    // 6. Web Streams body.getReader() 兼容 SSE 流式读取（支撑 assistant.js 首句预热）
    const sseResp = await pinnedFetch(`http://127.0.0.1:${port}/sse`);
    assert.equal(sseResp.ok, true);
    const reader = sseResp.body.getReader();
    let streamed = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      streamed += Buffer.from(value).toString('utf8');
    }
    assert.ok(streamed.includes('"hello":"stream"'));
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test('v2.1.0 路由模块化回归：pcNode 两段式清空再设址防窃密 + 损坏配置 /api/health configCorrupt 透出', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-v210-mod-'));
  // 预置一个损坏的 core-config.json 测试启动健康上报与自动备份
  fs.writeFileSync(path.join(tmpDataDir, 'core-config.json'), '{"broken":', 'utf8');
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'v210-mod-tok';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v210-mod-tok' };

  try {
    // 1. /api/health 必须暴露 configCorrupt: true 方便运维与 doctor 感知
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version, '2.1.0');
    assert.equal(health.configCorrupt, true);
    const bakList = fs.readdirSync(tmpDataDir).filter(f => f.startsWith('core-config.json.corrupt.'));
    assert.equal(bakList.length, 1);

    // 2. 两段式 pcNode 改址绕过测试：先设地址+口令 -> 清空地址（保留口令）-> 设新地址不传口令必须 400
    const s1 = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ pcNode: { baseUrl: 'http://192.168.1.100:8899', token: 'pc-saved-secret-210' } })
    });
    assert.equal(s1.status, 200);

    const s2 = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ pcNode: { baseUrl: '' } })
    });
    assert.equal(s2.status, 200);

    const s3 = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ pcNode: { baseUrl: 'http://192.168.1.222:8899' } })
    });
    assert.equal(s3.status, 400, '清空 pcNode.baseUrl 后再设新地址不传新口令仍必须 400 阻断');
    assert.equal((await s3.json()).reason, 'custom_base_requires_explicit_key');
  } finally {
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
