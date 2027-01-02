// =========================================================================
// Desk Core · AI 多协议模型传输层与流式首句 TTS 预热 (src/ai/providers.js)
// 统一经由 src/outbound-fetch.js pinnedFetch 出站，支持：
//   - OpenAI Chat Completions / OpenAI Responses / Anthropic Messages / OpenCode CLI
//   - 跨 chunk UTF-8 安全 SSE 流式消费、128KB 文本上限与首句闭合 TTS 预热
// =========================================================================

'use strict';

const { execFile } = require('child_process');
const { pinnedFetch } = require('../outbound-fetch');
const { sanitizeForSpeech, splitSentencesForTts } = require('./actions');

const OPENCODE_GO_CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
const OPENCODE_CONSOLE_MODELS_URL = 'https://opencode.ai/console/api/v1/models';
const OPENCODE_GO_DEFAULT_OPENAI_BASE = 'https://opencode.ai/inference/go/openai/v1';
const OPENCODE_GO_DEFAULT_ANTHROPIC_BASE = 'https://opencode.ai/inference/go/anthropic/v1';
const MAX_SSE_TEXT_CHARS = 128 * 1024;

const FALLBACK_GO_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash（推荐·快）', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash Fast', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash（极速中文）', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'mimo-v2.6-flash', name: 'MiMo-V2.6-Flash', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'minimax-m4', name: 'MiniMax M4', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'glm-5.4', name: 'GLM-5.4', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', recommendedApi: 'chat-completions', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', recommendedApi: 'messages', baseUrl: OPENCODE_GO_DEFAULT_ANTHROPIC_BASE },
  { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', recommendedApi: 'messages', baseUrl: OPENCODE_GO_DEFAULT_ANTHROPIC_BASE },
  { id: 'qwen4-max', name: 'Qwen4 Max', recommendedApi: 'messages', baseUrl: OPENCODE_GO_DEFAULT_ANTHROPIC_BASE },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', recommendedApi: 'responses', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE },
  { id: 'grok-4.7', name: 'Grok 4.7', recommendedApi: 'responses', baseUrl: OPENCODE_GO_DEFAULT_OPENAI_BASE }
];

let goCatalogCache = { fetchedAt: 0, keyTag: '', models: FALLBACK_GO_MODELS };

function parseGoModelEntries(rawList) {
  const supportedApis = new Set(['chat-completions', 'messages', 'responses']);
  const parsed = [];
  for (const m of rawList) {
    if (!m || !m.id) continue;
    const rec = String(m.recommended_api || '').trim();
    const apiMap = m.api && typeof m.api === 'object' ? m.api : {};
    let chosenApi = supportedApis.has(rec) ? rec : '';
    if (!chosenApi) {
      if (apiMap['chat-completions']) chosenApi = 'chat-completions';
      else if (apiMap.messages) chosenApi = 'messages';
      else if (apiMap.responses) chosenApi = 'responses';
    }
    if (!chosenApi) continue;
    const apiObj = apiMap[chosenApi] || {};
    const baseUrl = String(apiObj.base_url || (chosenApi === 'messages' ? OPENCODE_GO_DEFAULT_ANTHROPIC_BASE : OPENCODE_GO_DEFAULT_OPENAI_BASE)).replace(/\/+$/, '');
    parsed.push({
      id: String(m.id),
      name: String(m.name || m.id),
      recommendedApi: chosenApi,
      baseUrl,
      featured: !!(m.go && m.go.featured)
    });
  }
  return parsed;
}

async function fetchOpenCodeGoModels(force = false, apiKey = '') {
  const now = Date.now();
  const cleanKey = String(apiKey || '').trim();
  const keyTag = cleanKey ? cleanKey.slice(-6) : 'public';
  if (!force && goCatalogCache.fetchedAt > 0 && goCatalogCache.keyTag === keyTag && (now - goCatalogCache.fetchedAt) < 15 * 60 * 1000) {
    return { ok: true, cached: true, scoped: !!cleanKey, models: goCatalogCache.models };
  }

  if (cleanKey) {
    try {
      const r1 = await pinnedFetch(OPENCODE_CONSOLE_MODELS_URL, {
        timeoutMs: 8000,
        allowLocalhost: false,
        allowPrivateLan: false,
        maxBytes: 2 * 1024 * 1024,
        headers: { 'User-Agent': 'DeskCore/2.2', 'Authorization': 'Bearer ' + cleanKey }
      });
      if (r1.ok) {
        const j1 = await r1.json();
        const goMap = j1 && j1['opencode-go'] && j1['opencode-go'].models;
        const rawArr = goMap && typeof goMap === 'object' ? Object.values(goMap) : [];
        const parsed = parseGoModelEntries(rawArr);
        if (parsed.length > 0) {
          goCatalogCache = { fetchedAt: now, keyTag, models: parsed };
          return { ok: true, cached: false, scoped: true, models: parsed };
        }
      } else if (typeof r1.destroy === 'function') {
        r1.destroy();
      }
    } catch (_) {}
  }

  try {
    const r = await pinnedFetch(OPENCODE_GO_CATALOG_URL, {
      timeoutMs: 8000,
      allowLocalhost: false,
      allowPrivateLan: false,
      maxBytes: 2 * 1024 * 1024,
      headers: { 'User-Agent': 'DeskCore/2.2' }
    });
    if (!r.ok) {
      if (typeof r.destroy === 'function') r.destroy();
      throw new Error('HTTP ' + r.status);
    }
    const json = await r.json();
    const rawList = Array.isArray(json && json.data) ? json.data : [];
    const parsed = parseGoModelEntries(rawList);
    if (parsed.length > 0) {
      goCatalogCache = { fetchedAt: now, keyTag, models: parsed };
      return { ok: true, cached: false, scoped: false, models: parsed };
    }
  } catch (_) {}
  return { ok: true, fallback: true, models: goCatalogCache.models };
}

/**
 * 流式文本首句预热追踪器：
 * 在 LLM 流式吐字期间，一旦前 1~2 句自然句已闭合且长度稳定 (>=8 字)，立刻触发 TTS 预热写入内存 LRU 缓存
 */
function createStreamTtsPrewarmer(onSentenceReady) {
  let prewarmedCount = 0;
  const firedSet = new Set();

  function inspectPartial(rawAccum) {
    if (typeof onSentenceReady !== 'function' || prewarmedCount >= 2) return;
    const lastThinkOpen = rawAccum.lastIndexOf('<think>');
    const lastThinkClose = rawAccum.lastIndexOf('</think>');
    if (lastThinkOpen > lastThinkClose) return;

    const partialClean = rawAccum.replace(/\[\[ACTION:[^\]]*$/i, '');
    const spoken = sanitizeForSpeech(partialClean);
    if (spoken.length <= 28) return;
    const chunks = splitSentencesForTts(spoken);
    for (let i = 0; i < chunks.length - 1 && prewarmedCount < 2; i++) {
      const seg = chunks[i];
      if (seg.length >= 8 && !firedSet.has(seg)) {
        firedSet.add(seg);
        prewarmedCount++;
        try { onSentenceReady(seg); } catch (_) {}
      }
    }
  }

  function finalize(fullRaw) {
    if (typeof onSentenceReady !== 'function' || prewarmedCount >= 2) return;
    const spoken = sanitizeForSpeech(fullRaw);
    if (!spoken) return;
    const chunks = splitSentencesForTts(spoken);
    for (let i = 0; i < Math.min(2, chunks.length) && prewarmedCount < 2; i++) {
      const seg = chunks[i];
      if (seg && !firedSet.has(seg)) {
        firedSet.add(seg);
        prewarmedCount++;
        try { onSentenceReady(seg); } catch (_) {}
      }
    }
  }

  return { inspectPartial, finalize, getPrewarmedCount: () => prewarmedCount };
}

async function readSseTextStream(response, extractDeltaFn, prewarmer, metaOut = null) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuf = '';
  let fullText = '';
  let currentEvent = '';
  let reachedCap = false;

  function processLine(rawLine) {
    const line = rawLine.trim();
    if (!line) {
      currentEvent = '';
      return;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (!line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') return;
    try {
      const obj = JSON.parse(dataStr);
      const delta = extractDeltaFn(obj, currentEvent);
      if (delta) {
        if (fullText.length + delta.length > MAX_SSE_TEXT_CHARS) {
          fullText += delta.slice(0, Math.max(0, MAX_SSE_TEXT_CHARS - fullText.length));
          reachedCap = true;
        } else {
          fullText += delta;
        }
        if (prewarmer) prewarmer.inspectPartial(fullText);
      }
    } catch (_) {}
  }

  try {
    while (!reachedCap) {
      const { value, done } = await reader.read();
      if (done) break;
      lineBuf += decoder.decode(value, { stream: true });
      let nlIdx;
      while ((nlIdx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nlIdx);
        lineBuf = lineBuf.slice(nlIdx + 1);
        processLine(line);
        if (reachedCap) break;
      }
    }
    if (!reachedCap) {
      lineBuf += decoder.decode();
      if (lineBuf.trim()) {
        for (const rem of lineBuf.split('\n')) {
          processLine(rem);
          if (reachedCap) break;
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
    if (typeof response.destroy === 'function') {
      try { response.destroy(); } catch (_) {}
    }
  }
  if (prewarmer && fullText) prewarmer.finalize(fullText);
  if (metaOut && typeof metaOut === 'object') metaOut.truncated = reachedCap;
  return fullText.trim();
}

function callOpenCodeCli(promptObj, aiCfg) {
  return new Promise((resolve, reject) => {
    const bin = (aiCfg && aiCfg.opencodeBin) || 'opencode';
    const model = (aiCfg && aiCfg.opencodeModel) || 'opencode/deepseek-v4.1-flash-free';
    const serverUrl = (aiCfg && aiCfg.opencodeServerUrl) ? String(aiCfg.opencodeServerUrl).trim() : '';
    const histLines = Array.isArray(promptObj.history) && promptObj.history.length
      ? '\n\n【最近对话上下文】\n' + promptObj.history.map(m => `${m.role === 'user' ? '用户' : '小七'}：${m.content}`).join('\n')
      : '';
    const fullPrompt = `${promptObj.system}${histLines}\n\n用户最新语音指令：${promptObj.user}`;

    const args = ['run', '--archived', '-m', model];
    if (serverUrl) args.push('--server', serverUrl);
    else args.push('--standalone');
    args.push(fullPrompt);

    execFile(bin, args, {
      timeout: 35000,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env
    }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || 'opencode 调用失败').trim().slice(0, 180)));
      }
      const lines = String(stdout || '')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !/^>\s*(build|plan|ask)\s*[·•]/i.test(l));
      const text = lines.join('\n').trim();
      if (!text) return reject(new Error('opencode 返回为空'));
      resolve({ text, route: 'opencode:' + model });
    });
  });
}

function buildOpenCodeHeaders() {
  const day = new Date().toISOString().slice(0, 10);
  const reqId = 'dc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  return {
    'x-opencode-session': 'desk-core-voice-' + day,
    'x-opencode-request': reqId,
    'x-opencode-client': 'desk-core'
  };
}

function resolveNetPolicy(netOpts) {
  const o = netOpts && typeof netOpts === 'object' ? netOpts : {};
  return {
    selfPort: Number(o.selfPort) > 0 ? Number(o.selfPort) : (parseInt(process.env.DESK_CORE_PORT || '8890', 10) || 8890),
    allowLocalhost: o.allowLocalhost === true,
    allowPrivateLan: o.allowPrivateLan === true
  };
}

function isTrustedOpenCodeCatalogUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return u.protocol === 'https:' && (u.hostname === 'opencode.ai' || u.hostname.endsWith('.opencode.ai'));
  } catch (_) {
    return false;
  }
}

async function callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}, extraBody = {}, onSentenceReady = null, netOpts = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/chat\/completions$/i.test(baseUrl) ? '' : '/chat/completions');
  const wantStream = typeof onSentenceReady === 'function';
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/2.2', ...extraHeaders };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const histMsgs = Array.isArray(promptObj.history)
    ? promptObj.history.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
    : [];

  const reqBody = {
    model: model || 'deepseek-v4.1-flash',
    max_tokens: 400,
    stream: wantStream,
    messages: [
      { role: 'system', content: promptObj.system },
      ...histMsgs,
      { role: 'user', content: promptObj.user }
    ],
    ...extraBody
  };
  if (reqBody.temperature === undefined && !/^opencode-go:/i.test(String(routeTag || ''))) {
    reqBody.temperature = 0.6;
  }

  const netPolicy = resolveNetPolicy(netOpts);
  const r = await pinnedFetch(endpoint, {
    method: 'POST',
    timeoutMs: 25000,
    ...netPolicy,
    maxBytes: 2 * 1024 * 1024,
    headers,
    body: JSON.stringify(reqBody)
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
  }
  const ct = String(r.headers.get('content-type') || '').toLowerCase();
  if (wantStream && ct.includes('text/event-stream')) {
    const prewarmer = createStreamTtsPrewarmer(onSentenceReady);
    const meta = { truncated: false };
    const streamedText = await readSseTextStream(r, (obj) => {
      const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
      return (delta && typeof delta.content === 'string') ? delta.content : '';
    }, prewarmer, meta);
    if (streamedText) {
      return { text: streamedText, route: routeTag, prewarmed: prewarmer.getPrewarmedCount(), truncated: meta.truncated };
    }
    throw new Error('模型流式返回内容为空');
  }
  const data = await r.json();
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const content = msg && (msg.content || msg.reasoning_content);
  if (!content) throw new Error('模型返回内容为空');
  const finalTxt = String(content).trim();
  if (wantStream) createStreamTtsPrewarmer(onSentenceReady).finalize(finalTxt);
  return { text: finalTxt, route: routeTag };
}

async function callAnthropicMessages(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}, onSentenceReady = null, netOpts = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/messages$/i.test(baseUrl) ? '' : '/messages');
  const wantStream = typeof onSentenceReady === 'function';
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'DeskCore/2.2',
    'anthropic-version': '2023-06-01',
    ...extraHeaders
  };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers['Authorization'] = 'Bearer ' + apiKey;
  }

  const histMsgs = Array.isArray(promptObj.history)
    ? promptObj.history.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
    : [];

  const netPolicy = resolveNetPolicy(netOpts);
  const r = await pinnedFetch(endpoint, {
    method: 'POST',
    timeoutMs: 25000,
    ...netPolicy,
    maxBytes: 2 * 1024 * 1024,
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 400,
      stream: wantStream,
      system: promptObj.system,
      messages: [...histMsgs, { role: 'user', content: promptObj.user }]
    })
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
  }
  const ct = String(r.headers.get('content-type') || '').toLowerCase();
  if (wantStream && ct.includes('text/event-stream')) {
    const prewarmer = createStreamTtsPrewarmer(onSentenceReady);
    const meta = { truncated: false };
    const streamedText = await readSseTextStream(r, (obj) => {
      if (obj && obj.type === 'content_block_delta' && obj.delta && obj.delta.type === 'text_delta') {
        return obj.delta.text || '';
      }
      return '';
    }, prewarmer, meta);
    if (streamedText) {
      return { text: streamedText, route: routeTag, prewarmed: prewarmer.getPrewarmedCount(), truncated: meta.truncated };
    }
    throw new Error('模型流式返回内容为空');
  }
  const data = await r.json();
  const blocks = Array.isArray(data && data.content) ? data.content : [];
  const text = blocks.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('').trim();
  if (!text) throw new Error('模型返回内容为空');
  if (wantStream) createStreamTtsPrewarmer(onSentenceReady).finalize(text);
  return { text, route: routeTag };
}

async function callOpenAiResponses(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}, onSentenceReady = null, netOpts = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/responses$/i.test(baseUrl) ? '' : '/responses');
  const wantStream = typeof onSentenceReady === 'function';
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/2.2', ...extraHeaders };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const histMsgs = Array.isArray(promptObj.history) ? promptObj.history : [];
  const inputPayload = histMsgs.length
    ? [...histMsgs.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })), { role: 'user', content: promptObj.user }]
    : promptObj.user;

  const netPolicy = resolveNetPolicy(netOpts);
  const r = await pinnedFetch(endpoint, {
    method: 'POST',
    timeoutMs: 25000,
    ...netPolicy,
    maxBytes: 2 * 1024 * 1024,
    headers,
    body: JSON.stringify({
      model,
      instructions: promptObj.system,
      input: inputPayload,
      stream: wantStream,
      max_output_tokens: 400
    })
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
  }
  const ct = String(r.headers.get('content-type') || '').toLowerCase();
  if (wantStream && ct.includes('text/event-stream')) {
    const prewarmer = createStreamTtsPrewarmer(onSentenceReady);
    const meta = { truncated: false };
    const streamedText = await readSseTextStream(r, (obj) => {
      if (obj && obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
        return obj.delta;
      }
      return '';
    }, prewarmer, meta);
    if (streamedText) {
      return { text: streamedText, route: routeTag, prewarmed: prewarmer.getPrewarmedCount(), truncated: meta.truncated };
    }
    throw new Error('模型流式返回内容为空');
  }
  const data = await r.json();
  let text = typeof data.output_text === 'string' ? data.output_text.trim() : '';
  if (!text && Array.isArray(data.output)) {
    const chunks = [];
    for (const item of data.output) {
      if (item && Array.isArray(item.content)) {
        for (const cItem of item.content) {
          if (cItem && typeof cItem.text === 'string') chunks.push(cItem.text);
        }
      }
    }
    text = chunks.join('').trim();
  }
  if (!text) throw new Error('模型返回内容为空');
  if (wantStream) createStreamTtsPrewarmer(onSentenceReady).finalize(text);
  return { text, route: routeTag };
}

async function callOpenCodeGo(promptObj, aiCfg, onSentenceReady = null) {
  const apiKey = String((aiCfg && aiCfg.opencodeGoApiKey) || '').trim();
  if (!apiKey) throw new Error('未填写 OpenCode Go API Key');
  const model = String((aiCfg && aiCfg.opencodeGoModel) || 'deepseek-v4.1-flash').trim().replace(/^opencode-go\//i, '');
  const customBase = String((aiCfg && aiCfg.opencodeGoBaseUrl) || '').trim().replace(/\/+$/, '');

  const catalog = await fetchOpenCodeGoModels(false, apiKey);
  const meta = (catalog.models || []).find(m => m.id === model);
  const proto = meta ? meta.recommendedApi : (/^(claude|qwen)/i.test(model) ? 'messages' : (/^(gpt|grok|muse|subq)/i.test(model) ? 'responses' : 'chat-completions'));
  const defaultBase = proto === 'messages' ? OPENCODE_GO_DEFAULT_ANTHROPIC_BASE : OPENCODE_GO_DEFAULT_OPENAI_BASE;
  // 远端目录返回的 meta.baseUrl 仅在命中官方 https://opencode.ai 域白名单时采纳，且严禁私网/回环
  const catalogBase = (meta && meta.baseUrl && isTrustedOpenCodeCatalogUrl(meta.baseUrl)) ? meta.baseUrl : defaultBase;
  const baseUrl = customBase || catalogBase;
  const netOpts = customBase
    ? { allowLocalhost: true, allowPrivateLan: true }
    : { allowLocalhost: false, allowPrivateLan: false };
  const routeTag = 'opencode-go:' + model;
  const ocHeaders = buildOpenCodeHeaders();

  if (proto === 'messages') {
    return await callAnthropicMessages(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders, onSentenceReady, netOpts);
  }
  if (proto === 'responses') {
    return await callOpenAiResponses(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders, onSentenceReady, netOpts);
  }
  return await callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders, {}, onSentenceReady, netOpts);
}

module.exports = {
  FALLBACK_GO_MODELS,
  fetchOpenCodeGoModels,
  createStreamTtsPrewarmer,
  readSseTextStream,
  callOpenCodeCli,
  callOpenAiCompat,
  callAnthropicMessages,
  callOpenAiResponses,
  callOpenCodeGo
};
