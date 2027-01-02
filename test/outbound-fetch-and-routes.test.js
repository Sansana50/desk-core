'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAndPinEndpoint, pinnedFetch } = require('../src/outbound-fetch');
const { synthesizeWithFallback } = require('../src/tts-router');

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
    if (req.url === '/slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('first-chunk');
      const slowT = setTimeout(() => {
        try { res.end('late-chunk'); } catch (_) {}
      }, 3000);
      res.on('close', () => clearTimeout(slowT));
      return;
    }
    if (req.url === '/v1/audio/speech') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-v211-pinned-audio'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // 0. 默认安全策略：未显式授权时默认阻断本机回环与私有局域网 (allowLocalhost=false, allowPrivateLan=false)
    await assert.rejects(
      () => pinnedFetch(`http://127.0.0.1:${port}/ok`),
      (err) => err && err.code === 'blocked_localhost'
    );
    const defaultPriv = await resolveAndPinEndpoint('http://192.168.1.50:8899/api/health');
    assert.equal(defaultPriv.ok, false);
    assert.equal(defaultPriv.reason, 'blocked_private_lan');

    // 1. 仅执行一次 DNS lookup 并将连接固定到 127.0.0.1，同时保留原始 Host 头
    let lookupCalls = 0;
    const pinnedRes = await pinnedFetch(`http://pinned-demo.example.test:${port}/ok`, {
      allowLocalhost: true,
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
      () => pinnedFetch(`http://127.0.0.1:${port}/redirect`, { allowLocalhost: true }),
      (err) => err && err.code === 'blocked_redirect'
    );

    // 5. 流式字节上限拦截
    const bigResp = await pinnedFetch(`http://127.0.0.1:${port}/big`, { allowLocalhost: true, maxBytes: 1024 });
    await assert.rejects(() => bigResp.text(), /exceeds 1024 bytes limit/i);

    // 6. Web Streams body.getReader() 兼容 SSE 流式读取，并同步强制 maxBytes 与 consumed 锁
    const sseResp = await pinnedFetch(`http://127.0.0.1:${port}/sse`, { allowLocalhost: true });
    assert.equal(sseResp.ok, true);
    const reader = sseResp.body.getReader();
    let streamed = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      streamed += Buffer.from(value).toString('utf8');
    }
    assert.ok(streamed.includes('"hello":"stream"'));
    await assert.rejects(() => sseResp.text(), /already consumed/i);

    const bigStreamResp = await pinnedFetch(`http://127.0.0.1:${port}/big`, { allowLocalhost: true, maxBytes: 512 });
    const bigReader = bigStreamResp.body.getReader();
    await assert.rejects(async () => {
      while (true) {
        const { done } = await bigReader.read();
        if (done) break;
      }
    }, /exceeds 512 bytes limit/i);

    // 7. 全生命周期总超时：响应头已到达但正文慢速滴漏时仍按期超时中断
    const slowResp = await pinnedFetch(`http://127.0.0.1:${port}/slow-body`, { allowLocalhost: true, timeoutMs: 160 });
    await assert.rejects(() => slowResp.text(), /timeout/i);

    // 7b. 超时已销毁 res 后才延迟读取正文：必须立即 reject 绝不永挂
    const lateReadResp = await pinnedFetch(`http://127.0.0.1:${port}/slow-body`, { allowLocalhost: true, timeoutMs: 120 });
    await new Promise(r => setTimeout(r, 220));
    await assert.rejects(() => lateReadResp.text(), /timeout|closed/i);

    // 8. 显式 destroy() 释放未消费响应连接
    const unusedResp = await pinnedFetch(`http://127.0.0.1:${port}/ok`, { allowLocalhost: true });
    assert.equal(typeof unusedResp.destroy, 'function');
    unusedResp.destroy();

    // 9. AWS IPv6 IMDS 拦截 + IPv4-mapped IPv6 DNS 记录 family 正确还原为 4 + 保留多记录列表
    const awsV6 = await resolveAndPinEndpoint('http://[fd00:ec2::254]/latest/meta-data/');
    assert.equal(awsV6.ok, false);
    assert.equal(awsV6.reason, 'blocked_metadata_host');

    const mappedRec = await resolveAndPinEndpoint('http://mapped.example.test/v1', {
      lookupFn: async () => [
        { address: '::ffff:93.184.216.34', family: 6 },
        { address: '93.184.216.35', family: 4 }
      ]
    });
    assert.equal(mappedRec.ok, true);
    assert.equal(mappedRec.address, '93.184.216.34');
    assert.equal(mappedRec.family, 4, 'IPv4-mapped IPv6 归一化为 IPv4 后 family 必须为 4');
    assert.equal(mappedRec.addresses.length, 2);

    // 10. synthesizeWithFallback 不传 fetchImpl 时生产默认路径必须命中 pinnedFetch + DNS Fail-Closed
    let ttsLookupCalls = 0;
    const ttsRes = await synthesizeWithFallback('你好小七', {
      ttsConfig: { provider: 'openai', openaiBaseUrl: `http://tts-pinned.example.test:${port}/v1` },
      lookupFn: async () => {
        ttsLookupCalls += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      }
    });
    assert.equal(ttsLookupCalls, 1, '生产默认路径应由 pinnedFetch 仅执行一次 DNS 解析并连接级固定到目标 IP');
    assert.equal(ttsRes.usedProvider, 'openai');
    assert.ok(ttsRes.buffer.toString('utf8').includes('ID3-v211-pinned-audio'));

    await assert.rejects(
      () => synthesizeWithFallback('你好小七', {
        ttsConfig: { provider: 'openai', openaiBaseUrl: 'http://rebind-meta.example.test/v1' },
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }]
      }),
      (err) => err && (err.code === 'blocked_dns_metadata' || /受限元数据|blocked_dns_metadata/i.test(err.message))
    );
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test('v2.1.1 路由模块化与全守卫回归：空白密钥/wakeServiceUrl/原子提交/传感器口令 off 语义与 configCorrupt', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcore-v211-mod-'));
  // 预置一个损坏的 core-config.json 测试启动健康上报与自动备份
  fs.writeFileSync(path.join(tmpDataDir, 'core-config.json'), '{"broken":', 'utf8');
  const prevTok = process.env.DESK_CORE_TOKEN;
  const prevSensorTok = process.env.DESK_SENSOR_TOKEN;
  const prevDataDir = process.env.DESK_CORE_DATA_DIR;
  process.env.DESK_CORE_TOKEN = 'v211-mod-tok';
  process.env.DESK_SENSOR_TOKEN = 'off';
  process.env.DESK_CORE_DATA_DIR = tmpDataDir;
  const serverModPath = require.resolve('../server');
  delete require.cache[serverModPath];
  const { createDeskCoreServer } = require('../server');
  const srv = createDeskCoreServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hdr = { 'Content-Type': 'application/json', 'X-DeskCore-Token': 'v211-mod-tok' };

  try {
    // 1. /api/health 必须暴露 version=2.2.0、configCorrupt: true 与 sensorTokenEnabled: false
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.version, '2.2.0');
    assert.equal(health.configCorrupt, true);
    assert.equal(health.sensorTokenEnabled, false, 'DESK_SENSOR_TOKEN=off 必须判定为未启用传感器口令');
    const bakList = fs.readdirSync(tmpDataDir).filter(f => f.startsWith('core-config.json.corrupt.'));
    assert.equal(bakList.length, 1);

    // 2. DESK_SENSOR_TOKEN=off 绝不能接受字面值 "off" 通过外设鉴权
    const badSensor = await fetch(`${base}/api/sensor/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DeskSensor-Token': 'off',
        'X-Forwarded-For': '192.168.1.99'
      },
      body: JSON.stringify({ id: 'esp1', tempC: 24.5 })
    });
    assert.equal(badSensor.status, 401);

    // 3. 两段式 pcNode 改址绕过 + wakeServiceUrl 改址绕过 + computeUrl 元数据拦截
    const s1 = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        pcNode: {
          name: 'OriginalPC',
          baseUrl: 'http://192.168.1.100:8899',
          wakeServiceUrl: 'http://192.168.1.100:8898/api/wake-service',
          token: 'pc-saved-secret-211'
        }
      })
    });
    assert.equal(s1.status, 200);

    const wakeExfil = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ pcNode: { wakeServiceUrl: 'http://192.168.1.250:8898/api/wake-service' } })
    });
    assert.equal(wakeExfil.status, 400, '修改 pcNode.wakeServiceUrl 不传新口令必须 400 阻断');
    assert.equal((await wakeExfil.json()).reason, 'custom_base_requires_explicit_key');

    const badCompute = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ pcNode: { computeUrl: 'http://169.254.169.254/' } })
    });
    assert.equal(badCompute.status, 400);
    assert.equal((await badCompute.json()).reason, 'invalid_base_url');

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

    // 4. 空白字符串 / 非字符串 openaiApiKey 严禁绕过防窃密守卫 + POST /api/core/config 校验失败零半提交污染
    const ttsInit = await fetch(`${base}/api/tts/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        provider: 'openai',
        openaiBaseUrl: 'http://192.168.1.120:8000/v1',
        openaiApiKey: 'tts-secret-val-211'
      })
    });
    assert.equal(ttsInit.status, 200);

    const wsBypass = await fetch(`${base}/api/tts/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        openaiBaseUrl: 'http://192.168.1.244:8000/v1',
        openaiApiKey: '   '
      })
    });
    assert.equal(wsBypass.status, 400, '纯空白 openaiApiKey 绝不能绕过改址防窃密守卫');
    assert.equal((await wsBypass.json()).reason, 'custom_base_requires_explicit_key');

    const boolBypass = await fetch(`${base}/api/tts/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        openaiBaseUrl: 'http://192.168.1.244:8000/v1',
        openaiApiKey: true
      })
    });
    assert.equal(boolBypass.status, 400, '非字符串 openaiApiKey 绝不能绕过改址防窃密守卫');

    const partialFail = await fetch(`${base}/api/core/config`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        pcNode: { name: 'ShouldNotCommit' },
        tts: { openaiBaseUrl: 'http://192.168.1.244:8000/v1', openaiApiKey: '  ' }
      })
    });
    assert.equal(partialFail.status, 400);
    const afterCfg = await (await fetch(`${base}/api/core/config`, { headers: hdr })).json();
    assert.equal(afterCfg.pcNode.name, 'OriginalPC', '后半段校验失败时前半段 pcNode.name 绝不能产生内存半提交污染');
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
