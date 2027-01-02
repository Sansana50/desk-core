// =========================================================================
// Desk Core · 多源容灾 TTS 路由器 (src/tts-router.js)
// -------------------------------------------------------------------------
// 解决 Edge TTS 非官方微软协议单点脆弱性，并严格加固出站安全边界：
//   1. 阻断云元数据、链路本地 (169.254/16, fe80::)、IPv6 映射地址与本机自端口递归；
//   2. 禁用 3xx 重定向 (redirect: 'error') 防 SSRF 绕过；
//   3. 强制 audio/* Content-Type 白名单 + 8MB 流式字节上限防 XSS 与旧平板 OOM。
// =========================================================================

'use strict';

const {
  checkStaticEndpointUrl,
  resolveAndPinEndpoint,
  pinnedFetch
} = require('./outbound-fetch');

const ALLOWED_AUDIO_CT_RE = /^audio\/(mpeg|mp3|wav|x-wav|ogg|opus|aac|flac|webm)$/i;
const DEFAULT_MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MB 上限

function isSafeTtsEndpointUrl(rawUrl, { selfPort = 0 } = {}) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, reason: 'empty', msg: '地址不能为空' };
  const r = checkStaticEndpointUrl(s, { selfPort, allowLocalhost: true, allowPrivateLan: true });
  if (!r.ok) return r;
  return { ok: true, url: r.url.replace(/\/+$/, ''), host: r.host, port: r.port };
}

/**
 * 出站 DNS 解析二次校验（Fail-Closed）：委托 outbound-fetch.resolveAndPinEndpoint
 */
async function verifyResolvedEndpointDns(rawUrl, { selfPort = 0, lookupFn = null } = {}) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, reason: 'empty', msg: '地址不能为空' };
  const r = await resolveAndPinEndpoint(s, { selfPort, allowLocalhost: true, allowPrivateLan: true, lookupFn });
  if (!r.ok) return r;
  return { ...r, url: r.url.replace(/\/+$/, '') };
}

function buildOpenAiSpeechUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/audio\/speech$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/audio/speech`;
  return `${clean}/v1/audio/speech`;
}

async function readResponseBytesBounded(resp, maxBytes = DEFAULT_MAX_AUDIO_BYTES) {
  const contentLen = parseInt((resp.headers && resp.headers.get && resp.headers.get('content-length')) || '0', 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`OpenAI-compatible TTS response exceeds ${maxBytes} bytes limit`);
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error(`OpenAI-compatible TTS response exceeds ${maxBytes} bytes limit`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return Buffer.concat(chunks, total);
  }
  const ab = await resp.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > maxBytes) {
    throw new Error(`OpenAI-compatible TTS response exceeds ${maxBytes} bytes limit`);
  }
  return buf;
}

async function synthesizeOpenAiCompatibleTts(text, {
  baseUrl,
  apiKey = '',
  model = 'tts-1',
  voice = 'alloy',
  speed = 1.0,
  timeoutMs = 10000,
  selfPort = 0,
  maxBytes = DEFAULT_MAX_AUDIO_BYTES,
  fetchImpl = null,
  lookupFn = null
} = {}) {
  const useCustomFetch = typeof fetchImpl === 'function';
  // 生产路径 (!useCustomFetch) 直接交由 pinnedFetch 单次 DNS 解析并连接级 Pinning，避免重复查 DNS；
  // 仅当测试注入自定义 fetchImpl 且显式提供 lookupFn 时在前端执行一次 DNS 校验
  const check = (useCustomFetch && lookupFn)
    ? await verifyResolvedEndpointDns(baseUrl, { selfPort, lookupFn })
    : isSafeTtsEndpointUrl(baseUrl, { selfPort });
  if (!check.ok) {
    throw new Error(`Invalid OpenAI TTS endpoint (${check.reason})`);
  }
  const endpoint = buildOpenAiSpeechUrl(check.url);
  const effTimeout = Math.max(1500, Math.min(30000, Number(timeoutMs) || 10000));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), effTimeout);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const headers = { 'Content-Type': 'application/json' };
    const key = String(apiKey || '').trim();
    if (key) headers.Authorization = `Bearer ${key}`;
    const numSpeed = Number(speed);
    const reqBody = JSON.stringify({
      model: String(model || 'tts-1').trim() || 'tts-1',
      input: String(text || '').trim().slice(0, 1000),
      voice: String(voice || 'alloy').trim() || 'alloy',
      response_format: 'mp3',
      speed: Number.isFinite(numSpeed) ? Math.max(0.5, Math.min(2.0, numSpeed)) : 1.0
    });
    const resp = useCustomFetch
      ? await fetchImpl(endpoint, { method: 'POST', headers, redirect: 'error', body: reqBody, signal: ctrl.signal })
      : await pinnedFetch(endpoint, { method: 'POST', headers, body: reqBody, signal: ctrl.signal, timeoutMs: effTimeout, selfPort, allowLocalhost: true, allowPrivateLan: true, maxBytes, lookupFn });
    const closeResp = () => {
      if (resp && typeof resp.destroy === 'function') {
        try { resp.destroy(); } catch (_) {}
      } else if (resp && resp.body && typeof resp.body.cancel === 'function') {
        try { resp.body.cancel().catch(() => {}); } catch (_) {}
      }
    };
    if (resp.status >= 300 && resp.status < 400) {
      closeResp();
      throw new Error(`OpenAI-compatible TTS redirect blocked (HTTP ${resp.status})`);
    }
    if (!resp.ok) {
      let errMsg = `HTTP ${resp.status}`;
      try {
        const errTxt = (await resp.text()).slice(0, 180);
        if (errTxt) errMsg += `: ${errTxt}`;
      } catch (_) {}
      closeResp();
      throw new Error(`OpenAI-compatible TTS failed (${errMsg})`);
    }
    const rawCt = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_AUDIO_CT_RE.test(rawCt)) {
      closeResp();
      throw new Error(`OpenAI-compatible TTS returned disallowed Content-Type: ${rawCt || 'missing'}`);
    }
    const buf = await readResponseBytesBounded(resp, maxBytes);
    if (!buf.length) throw new Error('OpenAI-compatible TTS returned empty audio');
    return { buffer: buf, contentType: rawCt };
  } finally {
    clearTimeout(timer);
  }
}

function parseEdgeRateToSpeed(edgeRate) {
  const m = String(edgeRate || '').trim().match(/^([+-]?\d{1,2})%$/);
  if (!m) return 1.0;
  const pct = parseInt(m[1], 10);
  if (!Number.isFinite(pct)) return 1.0;
  return Math.max(0.5, Math.min(2.0, +(1 + pct / 100).toFixed(2)));
}

async function synthesizeWithFallback(text, {
  ttsConfig = {},
  voiceOverride = '',
  rateOverride = '',
  pitchOverride = '',
  edgeSynthesizer,
  fetchImpl = null,
  lookupFn = null,
  selfPort = 0,
  maxBytes = DEFAULT_MAX_AUDIO_BYTES,
  timeoutMs = 8500
} = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('缺少待合成文本');

  const provider = String(ttsConfig.provider || 'edge').trim().toLowerCase();
  const openaiBase = String(ttsConfig.openaiBaseUrl || '').trim();
  const hasOpenAi = !!openaiBase;
  const edgeOpts = {
    voice: voiceOverride || ttsConfig.edgeVoice || 'zh-CN-XiaoxiaoNeural',
    rate: rateOverride || ttsConfig.edgeRate || '+5%',
    pitch: pitchOverride || ttsConfig.edgePitch || '+0Hz',
    timeoutMs
  };
  const openaiOpts = {
    baseUrl: openaiBase,
    apiKey: ttsConfig.openaiApiKey || '',
    model: ttsConfig.openaiModel || 'tts-1',
    voice: ttsConfig.openaiVoice || 'alloy',
    speed: parseEdgeRateToSpeed(edgeOpts.rate),
    timeoutMs: Math.max(timeoutMs, 10000),
    selfPort,
    maxBytes,
    fetchImpl,
    lookupFn
  };

  if (provider === 'openai' && hasOpenAi) {
    try {
      const r = await synthesizeOpenAiCompatibleTts(cleanText, openaiOpts);
      return { ...r, usedProvider: 'openai', fallbackUsed: false };
    } catch (primaryErr) {
      if (typeof edgeSynthesizer === 'function') {
        const buf = await edgeSynthesizer(cleanText, edgeOpts);
        return { buffer: buf, contentType: 'audio/mpeg', usedProvider: 'edge', fallbackUsed: true, primaryError: primaryErr.message };
      }
      throw primaryErr;
    }
  }

  try {
    if (typeof edgeSynthesizer !== 'function') throw new Error('Edge TTS synthesizer unavailable');
    const buf = await edgeSynthesizer(cleanText, edgeOpts);
    return { buffer: buf, contentType: 'audio/mpeg', usedProvider: 'edge', fallbackUsed: false };
  } catch (edgeErr) {
    if (hasOpenAi) {
      const r = await synthesizeOpenAiCompatibleTts(cleanText, openaiOpts);
      return { ...r, usedProvider: 'openai', fallbackUsed: true, primaryError: edgeErr.message };
    }
    throw edgeErr;
  }
}

module.exports = {
  ALLOWED_AUDIO_CT_RE,
  DEFAULT_MAX_AUDIO_BYTES,
  isSafeTtsEndpointUrl,
  verifyResolvedEndpointDns,
  buildOpenAiSpeechUrl,
  parseEdgeRateToSpeed,
  synthesizeOpenAiCompatibleTts,
  synthesizeWithFallback
};
