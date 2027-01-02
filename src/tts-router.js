// =========================================================================
// Desk Core · 多源容灾 TTS 路由器 (src/tts-router.js)
// -------------------------------------------------------------------------
// 解决 Edge TTS 非官方微软协议单点脆弱性：
//   - 支持 Edge Neural TTS（默认，零配置）
//   - 支持 OpenAI-compatible /v1/audio/speech（兼容 PC 本地 Kokoro / CosyVoice /
//     FishSpeech 或任意标准云端 TTS，既可设为首选，也可作 Edge 失效时的热备兜底）
// =========================================================================

'use strict';

function isSafeTtsEndpointUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, reason: 'empty' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  // 阻断云实例元数据地址（允许局域网 PC 本地 Kokoro/CosyVoice 与公网标准 API）
  const aliyunMeta = [100, 100, 100, 200].join('.');
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === aliyunMeta) {
    return { ok: false, reason: 'blocked_metadata_host' };
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
}

function buildOpenAiSpeechUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/audio\/speech$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/audio/speech`;
  return `${clean}/v1/audio/speech`;
}

async function synthesizeOpenAiCompatibleTts(text, {
  baseUrl,
  apiKey = '',
  model = 'tts-1',
  voice = 'alloy',
  speed = 1.0,
  timeoutMs = 10000,
  fetchImpl = fetch
} = {}) {
  const check = isSafeTtsEndpointUrl(baseUrl);
  if (!check.ok) {
    throw new Error(`Invalid OpenAI TTS endpoint (${check.reason})`);
  }
  const endpoint = buildOpenAiSpeechUrl(check.url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1500, Math.min(30000, Number(timeoutMs) || 10000)));
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const headers = { 'Content-Type': 'application/json' };
    const key = String(apiKey || '').trim();
    if (key) headers.Authorization = `Bearer ${key}`;
    const numSpeed = Number(speed);
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: String(model || 'tts-1').trim() || 'tts-1',
        input: String(text || '').trim().slice(0, 1000),
        voice: String(voice || 'alloy').trim() || 'alloy',
        response_format: 'mp3',
        speed: Number.isFinite(numSpeed) ? Math.max(0.5, Math.min(2.0, numSpeed)) : 1.0
      }),
      signal: ctrl.signal
    });
    if (!resp.ok) {
      let errMsg = `HTTP ${resp.status}`;
      try {
        const errTxt = (await resp.text()).slice(0, 180);
        if (errTxt) errMsg += `: ${errTxt}`;
      } catch (_) {}
      throw new Error(`OpenAI-compatible TTS failed (${errMsg})`);
    }
    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    if (!buf.length) throw new Error('OpenAI-compatible TTS returned empty audio');
    const ct = String(resp.headers && resp.headers.get && resp.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg';
    return { buffer: buf, contentType: ct };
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
  fetchImpl = fetch,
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
    fetchImpl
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

  // 默认首选 Edge TTS；若上游失效且已配置 OpenAI-compatible 端点，自动热切换到二级 TTS 避免 502 静音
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
  isSafeTtsEndpointUrl,
  buildOpenAiSpeechUrl,
  parseEdgeRateToSpeed,
  synthesizeOpenAiCompatibleTts,
  synthesizeWithFallback
};
