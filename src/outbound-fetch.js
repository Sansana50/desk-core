// =========================================================================
// Desk Core · 连接级 DNS IP Pinning 安全出站引擎 (src/outbound-fetch.js)
// -------------------------------------------------------------------------
// 零第三方依赖（纯 Node.js 原生 http / https / dns / net）：
//   1. 静态 URL 校验：仅放行 http/https，去域名尾点、解码 IPv4-mapped IPv6、
//      拦截云元数据 (169.254/16, 阿里云 IMDS, metadata.google.internal) 与 fe80::/10；
//   2. DNS 全记录校验（Fail-Closed）：dns.promises.lookup({ all: true }) 逐条校验
//      全部 A/AAAA 记录；解析异常或任一记录命中受限段立即拒绝；
//   3. 连接级 IP Pinning（消除 TOCTOU 重绑定窗口）：通过原生 http/https.request
//      自定义 lookup 回调，强制将 TCP/TLS 建连固定到已校验通过的 { address, family }，
//      同时保留原始 Host 头与 HTTPS TLS SNI (servername)；
//   4. 零 3xx 跳转 + 流式字节上限 + Web Streams body.getReader() 兼容（无缝支撑 SSE）。
// =========================================================================

'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { Readable } = require('stream');
const { normalizeUrlHostname, isBlockedMetadataOrLinkLocalHost } = require('./security');

function isLoopbackAddress(rawHost) {
  const host = normalizeUrlHostname(rawHost);
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host.startsWith('127.');
}

function checkStaticEndpointUrl(rawUrl, { selfPort = 0, allowLocalhost = true } = {}) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 2048 || /[\r\n\0]/.test(s)) {
    return { ok: false, reason: 'invalid_url', msg: 'URL 格式无效' };
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    return { ok: false, reason: 'invalid_url', msg: 'URL 解析失败' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_protocol', msg: '仅支持 http/https 协议' };
  }
  const host = normalizeUrlHostname(parsed.hostname);
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    return { ok: false, reason: 'blocked_metadata_host', msg: '安全限制：禁止访问云元数据或链路本地保留地址' };
  }
  const effPort = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
  const isLocal = isLoopbackAddress(host);
  if (isLocal && !allowLocalhost) {
    return { ok: false, reason: 'blocked_localhost', msg: '安全限制：禁止访问本机回环地址' };
  }
  if (selfPort > 0 && effPort === Number(selfPort) && isLocal) {
    return { ok: false, reason: 'blocked_self_recursion', msg: '安全限制：禁止回调中枢自身端口造成递归' };
  }
  return { ok: true, parsed, url: parsed.toString(), host, port: effPort };
}

/**
 * 解析并校验全部 DNS A/AAAA 记录（Fail-Closed），返回可用于连接级 Pinning 的已校验 IP 与 family
 */
async function resolveAndPinEndpoint(rawUrl, {
  selfPort = 0,
  allowLocalhost = true,
  lookupFn = null
} = {}) {
  const st = checkStaticEndpointUrl(rawUrl, { selfPort, allowLocalhost });
  if (!st.ok) return st;

  const ipVer = net.isIP(st.host);
  if (ipVer === 4 || ipVer === 6) {
    return { ...st, address: st.host, family: ipVer };
  }

  const doLookup = typeof lookupFn === 'function'
    ? lookupFn
    : (h) => dns.promises.lookup(h, { all: true });

  let records;
  try {
    records = await doLookup(st.host);
  } catch (err) {
    return {
      ok: false,
      reason: 'dns_lookup_failed',
      msg: `域名解析失败 (${st.host}): ${(err && err.code) || (err && err.message) || 'unknown'}`
    };
  }

  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) {
    return { ok: false, reason: 'dns_empty', msg: `域名 ${st.host} 未返回可用 IP 记录` };
  }

  let pinned = null;
  for (const rec of list) {
    const rawAddr = typeof rec === 'string' ? rec : (rec && rec.address);
    const addr = normalizeUrlHostname(rawAddr);
    if (!addr) continue;
    const fam = (rec && (rec.family === 4 || rec.family === 6)) ? rec.family : net.isIP(addr);
    if (fam !== 4 && fam !== 6) continue;
    if (isBlockedMetadataOrLinkLocalHost(addr)) {
      return {
        ok: false,
        reason: 'blocked_dns_metadata',
        msg: `安全限制：域名 ${st.host} 解析到受限元数据/链路本地地址 (${addr})`
      };
    }
    const isLocal = isLoopbackAddress(addr);
    if (isLocal && !allowLocalhost) {
      return {
        ok: false,
        reason: 'blocked_dns_localhost',
        msg: `安全限制：域名 ${st.host} 解析到受禁本机回环地址 (${addr})`
      };
    }
    if (selfPort > 0 && st.port === Number(selfPort) && isLocal) {
      return {
        ok: false,
        reason: 'blocked_dns_self_recursion',
        msg: `安全限制：域名 ${st.host} 解析到本机回环并指向自身端口`
      };
    }
    if (!pinned) {
      pinned = { address: addr, family: fam };
    }
  }

  if (!pinned) {
    return { ok: false, reason: 'dns_no_valid_ip', msg: `域名 ${st.host} 无合法 IPv4/IPv6 记录` };
  }
  return { ...st, address: pinned.address, family: pinned.family };
}

function createHeadersAdapter(rawHeaders) {
  const map = new Map();
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    map.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v));
  }
  return {
    get(name) {
      const val = map.get(String(name || '').toLowerCase());
      return val === undefined ? null : val;
    },
    has(name) {
      return map.has(String(name || '').toLowerCase());
    },
    entries() { return map.entries(); }
  };
}

function readStreamBounded(incoming, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { incoming.destroy(); } catch (_) {}
      reject(err);
    };
    const contentLen = parseInt((incoming.headers && incoming.headers['content-length']) || '0', 10);
    if (maxBytes > 0 && Number.isFinite(contentLen) && contentLen > maxBytes) {
      return fail(new Error(`Response exceeds ${maxBytes} bytes limit`));
    }
    incoming.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (maxBytes > 0 && total > maxBytes) {
        return fail(new Error(`Response exceeds ${maxBytes} bytes limit`));
      }
      chunks.push(buf);
    });
    incoming.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    incoming.on('error', fail);
    incoming.on('aborted', () => fail(new Error('Response stream aborted')));
  });
}

/**
 * 连接级 DNS IP Pinning 出站请求（Fetch 兼容响应接口，支持流式 SSE body.getReader() 与有界读取）
 */
async function pinnedFetch(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    signal = undefined,
    timeoutMs = 15000,
    selfPort = 0,
    allowLocalhost = true,
    maxBytes = 8 * 1024 * 1024,
    lookupFn = null
  } = options || {};

  const pin = await resolveAndPinEndpoint(rawUrl, { selfPort, allowLocalhost, lookupFn });
  if (!pin.ok) {
    const err = new Error(pin.msg || `Blocked outbound endpoint (${pin.reason})`);
    err.code = pin.reason;
    throw err;
  }

  const parsed = pin.parsed;
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;

  const reqHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) reqHeaders[k] = String(v);
  }
  const hasHostHdr = Object.keys(reqHeaders).some(k => k.toLowerCase() === 'host');
  if (!hasHostHdr) {
    reqHeaders.Host = parsed.host;
  }

  let bodyBuf = null;
  if (body !== undefined && body !== null) {
    bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const hasLenHdr = Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length');
    if (!hasLenHdr) reqHeaders['Content-Length'] = String(bodyBuf.length);
  }

  // 自定义 lookup：无论 Node 20+ 传入 all:true 还是常规签名，均严格返回已校验的 pinned IP（彻底消除 DNS Rebinding TOCTOU）
  const pinnedLookup = (_hostname, lookupOpts, cb) => {
    const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
    const optsObj = typeof lookupOpts === 'object' && lookupOpts ? lookupOpts : {};
    if (optsObj.all) {
      return process.nextTick(() => callback(null, [{ address: pin.address, family: pin.family }]));
    }
    return process.nextTick(() => callback(null, pin.address, pin.family));
  };

  return await new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const abErr = new Error('The operation was aborted');
      abErr.name = 'AbortError';
      return reject(abErr);
    }

    let settled = false;
    let timer = null;

    const reqOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: pin.port,
      path: (parsed.pathname || '/') + (parsed.search || ''),
      method: String(method || 'GET').toUpperCase(),
      headers: reqHeaders,
      lookup: pinnedLookup
    };
    if (isHttps && net.isIP(pin.host) === 0) {
      reqOpts.servername = pin.host;
    }

    const req = transport.request(reqOpts, (res) => {
      if (timer) { clearTimeout(timer); timer = null; }
      const status = Number(res.statusCode || 0);
      // 严格阻断一切 3xx 重定向，杜绝经由合法域名跳转至内网/元数据
      if (status >= 300 && status < 400) {
        try { res.destroy(); } catch (_) {}
        if (!settled) {
          settled = true;
          const rErr = new Error(`Blocked HTTP redirect (${status}) on outbound request`);
          rErr.code = 'blocked_redirect';
          reject(rErr);
        }
        return;
      }

      if (settled) return;
      settled = true;

      let webBody = null;
      const getWebBody = () => {
        if (!webBody && typeof Readable.toWeb === 'function') {
          webBody = Readable.toWeb(res);
        }
        return webBody;
      };

      let consumed = false;
      const readAll = () => {
        if (consumed) return Promise.reject(new Error('Response body already consumed'));
        consumed = true;
        return readStreamBounded(res, maxBytes);
      };

      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: createHeadersAdapter(res.headers),
        pinnedAddress: pin.address,
        get body() { return getWebBody(); },
        async arrayBuffer() {
          const buf = await readAll();
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
          const buf = await readAll();
          return buf.toString('utf8');
        },
        async json() {
          const buf = await readAll();
          return JSON.parse(buf.toString('utf8'));
        }
      });
    });

    const onAbort = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      try { req.destroy(); } catch (_) {}
      if (!settled) {
        settled = true;
        const abErr = new Error('The operation was aborted');
        abErr.name = 'AbortError';
        reject(abErr);
      }
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { req.destroy(new Error(`Outbound request timeout after ${timeoutMs}ms`)); } catch (_) {}
      }, Math.max(500, Math.min(60000, Number(timeoutMs) || 15000)));
      if (typeof timer.unref === 'function') timer.unref();
    }

    req.on('error', (err) => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

module.exports = {
  isLoopbackAddress,
  checkStaticEndpointUrl,
  resolveAndPinEndpoint,
  pinnedFetch
};
