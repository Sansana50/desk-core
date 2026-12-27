// =========================================================================
// Desk Core · 双轨 AI 语音指令大脑与多协议模型路由 (assistant.js)
// 架构：
//   Track 0 · 声纹身份与安全网关（见 src/ai/actions.js）
//   Track 1 · 本地快车道 (<50ms, 纯离线零费用，见 src/ai/actions.js & src/reminders.js）
//   Track 2 · 智能 AI 车道（自动路由）：
//       1) 主机本地 Ollama / RTX 5060 算力坞（主机在线且可用时自动优先）
//       2) OpenCode Go API Key 直连（自动匹配 chat-completions / messages / responses 三协议）
//       3) 本机 Termux OpenCode CLI（免费内置模型 opencode/deepseek-v4.1-flash-free）
//       4) 通用 OpenAI 兼容云端 API（DeepSeek / 硅基流动 / 豆包 / Gemini 等）
// =========================================================================

'use strict';

const { execFile } = require('child_process');
const { formatReminderTimeZh } = require('./src/reminders');
const {
  getActiveHistory,
  appendHistoryTurn,
  clearConversationMemory,
  getMemoryStats
} = require('./src/ai/memory');
const {
  TERMINAL_ACTIONS,
  normalizeSpeaker,
  sanitizeForSpeech,
  tryFastTrack,
  executeTaggedActions
} = require('./src/ai/actions');

const OPENCODE_GO_CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
const OPENCODE_CONSOLE_MODELS_URL = 'https://opencode.ai/console/api/v1/models';
const OPENCODE_GO_DEFAULT_OPENAI_BASE = 'https://opencode.ai/inference/go/openai/v1';
const OPENCODE_GO_DEFAULT_ANTHROPIC_BASE = 'https://opencode.ai/inference/go/anthropic/v1';

// 内置 OpenCode Go 常用对话模型兜底目录（在线拉取失败或尚未拉取时兜底）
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

/**
 * 拉取并缓存 OpenCode Go 官方实时模型目录
 */
async function fetchOpenCodeGoModels(force = false, apiKey = '') {
  const now = Date.now();
  const cleanKey = String(apiKey || '').trim();
  const keyTag = cleanKey ? cleanKey.slice(-6) : 'public';
  if (!force && goCatalogCache.fetchedAt > 0 && goCatalogCache.keyTag === keyTag && (now - goCatalogCache.fetchedAt) < 15 * 60 * 1000) {
    return { ok: true, cached: true, scoped: !!cleanKey, models: goCatalogCache.models };
  }

  if (cleanKey) {
    const c1 = new AbortController();
    const t1 = setTimeout(() => c1.abort(), 8000);
    try {
      const r1 = await fetch(OPENCODE_CONSOLE_MODELS_URL, {
        signal: c1.signal,
        headers: { 'User-Agent': 'DeskCore/1.3', 'Authorization': 'Bearer ' + cleanKey }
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
      }
    } catch (_) {
    } finally {
      clearTimeout(t1);
    }
  }

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 8000);
  try {
    const r = await fetch(OPENCODE_GO_CATALOG_URL, {
      signal: c.signal,
      headers: { 'User-Agent': 'DeskCore/1.3' }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const json = await r.json();
    const rawList = Array.isArray(json && json.data) ? json.data : [];
    const parsed = parseGoModelEntries(rawList);
    if (parsed.length > 0) {
      goCatalogCache = { fetchedAt: now, keyTag, models: parsed };
      return { ok: true, cached: false, scoped: false, models: parsed };
    }
  } catch (_) {
  } finally {
    clearTimeout(t);
  }
  return { ok: true, fallback: true, models: goCatalogCache.models };
}

/**
 * 组装给 AI 大脑的实时桌面上下文、说话人身份与动作协议提示词
 */
function buildAgentPrompt(userText, ctx, speaker, policy) {
  const st = ctx.getStatus();
  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });
  const w = st.weather;
  const wStr = w && w.tempC != null ? `${w.city} ${w.text} ${w.tempC}°C (${w.lowC}~${w.highC}°C, 湿度${w.humidity}%)` : '未知';
  const pcStr = st.core.pcOnline
    ? `在线 (${st.core.pcName}, CPU ${st.host.cpuPercent}%, 内存 ${st.host.memPercent}%${st.host.gpu && st.host.gpu.tempC != null ? `, ${st.host.gpu.name} ${st.host.gpu.tempC}°C` : ''})`
    : `休眠离线 (${st.core.pcName}，可通过 wol 唤醒)`;
  const mediaStr = st.media && st.media.active ? `${st.media.playing ? '播放中' : '已暂停'}: ${st.media.title} - ${st.media.artist}` : '无媒体播放';
  const notifies = ctx.getNotifications().slice(0, 3).map(n => `[${n.source}] ${n.title} ${n.body ? n.body.slice(0, 40) : ''}`).join(' | ') || '无';
  const sensor = st.core.sensors && st.core.sensors.primary;
  const sensorStr = sensor && sensor.online ? `${sensor.label}: ${sensor.tempC ?? '--'}°C / ${sensor.humidity ?? '--'}%` : '未接入';
  const remList = typeof ctx.getReminders === 'function' ? ctx.getReminders() : [];
  const remStr = remList.length
    ? remList.slice(0, 4).map(r => `[${formatReminderTimeZh(r.triggerAt)}] ${r.text}`).join(' | ')
    : '无';
  const customList = (st.uiConfig && Array.isArray(st.uiConfig.customActions)) ? st.uiConfig.customActions : [];
  const customStr = customList.length ? customList.map(a => a.label).filter(Boolean).join(' / ') : '无';
  const lifeMemoryBlock = typeof ctx.getLifeMemoryPrompt === 'function' ? String(ctx.getLifeMemoryPrompt() || '').trim() : '';

  let speakerLine = '- 当前说话人：未启用声纹或文字输入';
  let guardLine = '';
  if (speaker && speaker.provided && speaker.enrolledCount > 0) {
    const pct = Math.round((speaker.score || 0) * 100);
    if (speaker.isOwner) {
      speakerLine = `- 当前说话人：${speaker.name}（已验证主人声纹，匹配度 ${pct}%，拥有全部权限）`;
    } else if (speaker.verified) {
      speakerLine = `- 当前说话人：${speaker.name}（已录入家庭成员，匹配度 ${pct}%）`;
    } else {
      speakerLine = `- 当前说话人：访客（未匹配到主人声纹，最高相似度 ${pct}%）`;
    }
    if (policy === 'tiered' && !speaker.isOwner) {
      guardLine = '【声纹安全限制】当前说话人非主人，禁止附带 wol/display-off/lock-pc/spacedesk-toggle/clear-notify/open-url/launch-app/custom-action 等高危主机控制标签；如对方要求开关机/锁屏/息屏/打开电脑网页或软件/清空通知，请礼貌说明需主人声纹验证。';
    }
  }

  const systemLines = [
    '你是运行在用户桌面中枢上的语音助手「小七」。',
    '请直接用自然口语中文回复，控制在 1~3 句以内，适合语音朗读，禁止输出 Markdown 格式符号、列表或代码块。',
    '【当前桌面实时状态】',
    speakerLine,
    `- 时间：${nowStr}`,
    `- 天气：${wStr}`,
    `- 主力台式机：${pcStr}`,
    `- 媒体播放：${mediaStr}`,
    `- 室内传感器：${sensorStr}`,
    `- 待触发定时提醒：${remStr}`,
    `- 已配置快捷宏：${customStr}`,
    `- 最近通知：${notifies}`,
    '【可执行设备控制标签】如用户要求控制设备、在电脑打开网页/搜索/白名单软件、设置或取消定时提醒、发推送或记长期生活备忘，请在回复末尾附带对应标签（可多个），系统会自动执行：',
    '[[ACTION:wol]] 唤醒台式机 | [[ACTION:open-url:https://...]] 在电脑默认浏览器打开指定http/https网址或搜索页 | [[ACTION:launch-app:别名]] 在电脑启动白名单工具或软件(calc/snip/taskmgr/sound/settings/notepad/explorer/steam/vscode/muse/edge或自定义快捷宏名) | [[ACTION:media-next]] 下一首 | [[ACTION:media-prev]] 上一首 | [[ACTION:media-pause]] 暂停音乐 | [[ACTION:media-resume]] 继续播放 | [[ACTION:vol-up]] 增大音量 | [[ACTION:vol-down]] 减小音量 | [[ACTION:vol-mute]] 静音 | [[ACTION:display-off]] 主机息屏 | [[ACTION:lock-pc]] 锁定主机 | [[ACTION:spacedesk-toggle]] 开关副屏 | [[ACTION:pomo:25]] 开启番茄钟(分钟) | [[ACTION:remind:+15m|提醒内容]] 相对时间定时提醒(+30s/+15m/+2h) | [[ACTION:remind:22:30|提醒内容]] 指定时刻提醒(HH:MM或YYYY-MM-DD HH:MM) | [[ACTION:remind-cancel:关键词或all]] 取消提醒 | [[ACTION:test-notify]] 发送测试推送卡片 | [[ACTION:notify:标题|内容]] 发送自定义通知 | [[ACTION:memory:内容]] 写入与电脑Muse双向共享的生活备忘(memo.md) | [[ACTION:note:内容]] 记录本地便签并同步至共享备忘 | [[ACTION:clear-notify]] 清空通知'
  ];
  if (lifeMemoryBlock) systemLines.push('', lifeMemoryBlock);
  if (guardLine) systemLines.push(guardLine);

  const history = getActiveHistory(ctx.memoryEnabled !== false);
  return { system: systemLines.join('\n'), history, user: userText };
}

/**
 * 调用本机 Termux/系统安装的 opencode CLI（支持免费内置模型，无需 API Key）
 */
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

async function callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}, extraBody = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/chat\/completions$/i.test(baseUrl) ? '' : '/chat/completions');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.3', ...extraHeaders };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const histMsgs = Array.isArray(promptObj.history)
    ? promptObj.history.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
    : [];

  const reqBody = {
    model: model || 'deepseek-v4.1-flash',
    max_tokens: 400,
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

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      signal: c.signal,
      headers,
      body: JSON.stringify(reqBody)
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
    }
    const data = await r.json();
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const content = msg && (msg.content || msg.reasoning_content);
    if (!content) throw new Error('模型返回内容为空');
    return { text: String(content).trim(), route: routeTag };
  } finally {
    clearTimeout(t);
  }
}

async function callAnthropicMessages(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/messages$/i.test(baseUrl) ? '' : '/messages');
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'DeskCore/1.3',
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

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      signal: c.signal,
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 400,
        system: promptObj.system,
        messages: [...histMsgs, { role: 'user', content: promptObj.user }]
      })
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
    }
    const data = await r.json();
    const blocks = Array.isArray(data && data.content) ? data.content : [];
    const text = blocks.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('').trim();
    if (!text) throw new Error('模型返回内容为空');
    return { text, route: routeTag };
  } finally {
    clearTimeout(t);
  }
}

async function callOpenAiResponses(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/responses$/i.test(baseUrl) ? '' : '/responses');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.3', ...extraHeaders };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const histMsgs = Array.isArray(promptObj.history) ? promptObj.history : [];
  const inputPayload = histMsgs.length
    ? [...histMsgs.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })), { role: 'user', content: promptObj.user }]
    : promptObj.user;

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      signal: c.signal,
      headers,
      body: JSON.stringify({
        model,
        instructions: promptObj.system,
        input: inputPayload,
        max_output_tokens: 400
      })
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status} ${errBody.slice(0, 180)}`);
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
    return { text, route: routeTag };
  } finally {
    clearTimeout(t);
  }
}

async function callOpenCodeGo(promptObj, aiCfg) {
  const apiKey = String((aiCfg && aiCfg.opencodeGoApiKey) || '').trim();
  if (!apiKey) throw new Error('未填写 OpenCode Go API Key');
  const model = String((aiCfg && aiCfg.opencodeGoModel) || 'deepseek-v4.1-flash').trim().replace(/^opencode-go\//i, '');
  const customBase = String((aiCfg && aiCfg.opencodeGoBaseUrl) || '').trim().replace(/\/+$/, '');

  const catalog = await fetchOpenCodeGoModels(false, apiKey);
  const meta = (catalog.models || []).find(m => m.id === model);
  const proto = meta ? meta.recommendedApi : (/^(claude|qwen)/i.test(model) ? 'messages' : (/^(gpt|grok|muse|subq)/i.test(model) ? 'responses' : 'chat-completions'));
  const baseUrl = customBase || (meta && meta.baseUrl) || (proto === 'messages' ? OPENCODE_GO_DEFAULT_ANTHROPIC_BASE : OPENCODE_GO_DEFAULT_OPENAI_BASE);
  const routeTag = 'opencode-go:' + model;
  const ocHeaders = buildOpenCodeHeaders();

  if (proto === 'messages') {
    return await callAnthropicMessages(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders);
  }
  if (proto === 'responses') {
    return await callOpenAiResponses(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders);
  }
  return await callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag, ocHeaders);
}

async function testAiConnection(aiCfg) {
  const t0 = Date.now();
  const promptObj = {
    system: '你是桌面语音助手小七，请用一句简短友好的中文打招呼，不超过20个字。',
    user: '测试连接，请回复收到。'
  };
  const provider = (aiCfg && aiCfg.provider) || 'opencode';
  try {
    let res;
    if (provider === 'opencode-go') {
      res = await callOpenCodeGo(promptObj, aiCfg);
    } else if (provider === 'cloud' || provider === 'cloud-only') {
      if (!aiCfg.cloudApiBase || !aiCfg.cloudApiKey) throw new Error('请先填写云端 Base URL 与 API Key');
      res = await callOpenAiCompat(promptObj, aiCfg.cloudApiBase, aiCfg.cloudApiKey, aiCfg.cloudModel, 'cloud:' + (aiCfg.cloudModel || 'api'));
    } else {
      res = await callOpenCodeCli(promptObj, aiCfg);
    }
    return {
      ok: true,
      route: res.route,
      latencyMs: Date.now() - t0,
      reply: sanitizeForSpeech(res.text)
    };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: e && e.message ? e.message : '连接测试失败'
    };
  }
}

/**
 * 统一入口：处理来自 Mi Pad 4 离线唤醒 / 网页输入 / 未来 ESP32-S3 的语音指令
 */
async function handleVoiceCommand(rawText, ctx) {
  const text = String(rawText || '').trim();
  const aiCfg = ctx.getAiConfig() || {};
  const policy = ['tiered', 'strict', 'identify'].includes(aiCfg.voiceprintPolicy) ? aiCfg.voiceprintPolicy : 'tiered';
  const speaker = normalizeSpeaker(ctx.speaker);

  if (!text) {
    return { ok: false, reply: '我没有听清，请再说一次。', actions: [], route: 'none', speaker };
  }

  // 0) 严格声纹模式拦截：若已录入声纹但当前非主人，直接静默拒绝（不走 AI、不播报）
  if (policy === 'strict' && speaker.provided && speaker.enrolledCount > 0 && !speaker.isOwner) {
    ctx.setVoiceState({
      state: 'idle',
      wakeWord: ctx.wakeWord || '小七小七',
      transcript: '',
      reply: '',
      speaker
    });
    return {
      ok: true,
      blocked: true,
      silent: true,
      transcript: text,
      reply: '',
      actions: [],
      route: 'voiceprint-strict',
      speaker
    };
  }

  ctx.setVoiceState({
    state: 'thinking',
    wakeWord: ctx.wakeWord || '小七小七',
    transcript: text,
    reply: '',
    speaker
  });

  // 1) 优先走本地快车道（<50ms，带声纹权限保护与语音退出指令）
  const fast = await tryFastTrack(text, ctx, speaker, policy);
  if (fast && fast.handled) {
    if (fast.silent || fast.canceled) {
      ctx.setVoiceState({
        state: 'idle',
        wakeWord: ctx.wakeWord || '小七小七',
        transcript: '',
        reply: '',
        speaker: null
      });
      return {
        ok: true,
        canceled: !!fast.canceled,
        silent: true,
        transcript: text,
        reply: '',
        actions: [],
        route: fast.route,
        speaker
      };
    }
    const spoken = sanitizeForSpeech(fast.reply);
    const memoryOn = ctx.memoryEnabled !== false;
    if (!fast.blocked) {
      appendHistoryTurn(text, spoken, memoryOn);
    }
    const followUpEligible = fast.followUpEligible !== undefined
      ? !!fast.followUpEligible
      : (!fast.blocked && !(fast.actions || []).some(a => TERMINAL_ACTIONS.has(a)));
    ctx.setVoiceState({
      state: 'speaking',
      wakeWord: ctx.wakeWord || '小七小七',
      transcript: text,
      reply: spoken,
      computeSource: fast.route,
      speaker
    });
    return {
      ok: true,
      blocked: !!fast.blocked,
      followUpEligible,
      memoryTurns: getMemoryStats().turns,
      transcript: text,
      reply: spoken,
      actions: fast.actions,
      route: fast.route,
      speaker
    };
  }

  // 2) 走智能 AI 车道
  const promptObj = buildAgentPrompt(text, ctx, speaker, policy);
  const pcInfo = ctx.getPcComputeInfo() || {};
  let aiRes = null;
  const errors = [];

  if (aiCfg.preferPcCompute !== false && pcInfo.pcOnline && pcInfo.pcAiServiceOnline && pcInfo.computeUrl && aiCfg.pcAiModel) {
    try {
      const base = pcInfo.computeUrl.replace(/\/+$/, '') + '/v1';
      aiRes = await callOpenAiCompat(promptObj, base, '', aiCfg.pcAiModel, 'pc-gpu:' + aiCfg.pcAiModel);
    } catch (e) {
      errors.push('PC-GPU: ' + e.message);
    }
  }

  const hasGoKey = !!String(aiCfg.opencodeGoApiKey || '').trim();
  const hasCloudKey = !!(aiCfg.cloudApiBase && aiCfg.cloudApiKey);

  if (!aiRes && aiCfg.provider === 'opencode-go' && hasGoKey) {
    try {
      aiRes = await callOpenCodeGo(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode-Go: ' + e.message);
    }
  }

  if (!aiRes && (aiCfg.provider === 'cloud' || aiCfg.provider === 'cloud-only') && hasCloudKey) {
    try {
      aiRes = await callOpenAiCompat(promptObj, aiCfg.cloudApiBase, aiCfg.cloudApiKey, aiCfg.cloudModel, 'cloud:' + (aiCfg.cloudModel || 'api'));
    } catch (e) {
      errors.push('Cloud: ' + e.message);
    }
  }

  if (!aiRes && aiCfg.provider !== 'cloud-only' && aiCfg.provider !== 'opencode-go' && hasGoKey) {
    try {
      aiRes = await callOpenCodeGo(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode-Go: ' + e.message);
    }
  }

  if (!aiRes && aiCfg.provider !== 'cloud-only') {
    try {
      aiRes = await callOpenCodeCli(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode: ' + e.message);
    }
  }

  if (!aiRes && aiCfg.provider !== 'cloud' && aiCfg.provider !== 'cloud-only' && hasCloudKey) {
    try {
      aiRes = await callOpenAiCompat(promptObj, aiCfg.cloudApiBase, aiCfg.cloudApiKey, aiCfg.cloudModel, 'cloud:' + (aiCfg.cloudModel || 'api'));
    } catch (e) {
      errors.push('Cloud: ' + e.message);
    }
  }

  if (!aiRes) {
    const errReply = 'AI 大脑暂时连接失败，请检查网络或中枢配置。';
    ctx.setVoiceState({
      state: 'speaking',
      wakeWord: ctx.wakeWord || '小七小七',
      transcript: text,
      reply: errReply,
      computeSource: 'error',
      speaker
    });
    return { ok: false, transcript: text, reply: errReply, actions: [], route: 'error', errors, speaker };
  }

  const { actions, blockedActions } = await executeTaggedActions(aiRes.text, ctx, speaker, policy);
  let spoken = sanitizeForSpeech(aiRes.text) || '好的，已经帮你处理完成。';
  if (blockedActions.length > 0 && !/主人|声纹|权限/.test(spoken)) {
    spoken = '抱歉，涉及主机安全的操作仅限主人声纹执行。';
  }

  const memoryOn = ctx.memoryEnabled !== false;
  if (blockedActions.length === 0) {
    appendHistoryTurn(text, spoken, memoryOn);
  }
  const followUpEligible = blockedActions.length === 0 && !actions.some(a => TERMINAL_ACTIONS.has(a));

  ctx.setVoiceState({
    state: 'speaking',
    wakeWord: ctx.wakeWord || '小七小七',
    transcript: text,
    reply: spoken,
    computeSource: aiRes.route,
    speaker
  });

  return {
    ok: true,
    blocked: blockedActions.length > 0,
    followUpEligible,
    memoryTurns: getMemoryStats().turns,
    transcript: text,
    reply: spoken,
    actions,
    blockedActions,
    route: aiRes.route,
    speaker
  };
}

module.exports = {
  handleVoiceCommand,
  sanitizeForSpeech,
  fetchOpenCodeGoModels,
  testAiConnection,
  clearConversationMemory,
  getMemoryStats,
  formatReminderTimeZh
};
