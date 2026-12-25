// =========================================================================
// Desk Core · 双轨 AI 语音指令大脑 (assistant.js)
// 架构：
//   Track 1 · 本地快车道 (<50ms, 纯离线零费用)：高频控设备/WOL/音乐/天气/通知/番茄钟秒执行
//   Track 2 · 智能 AI 车道（自动路由）：
//       1) OpenCode CLI / Server (原生支持 Termux 免费模型 opencode/deepseek-v4.1-flash-free)
//       2) 主机本地 Ollama / RTX 5060 算力坞（主机在线且可用时自动优先）
//       3) 通用 OpenAI 兼容云端 API（DeepSeek / 硅基流动 / 豆包 / Gemini 等）
//   动作解析器：从 AI 回复中解析 [[ACTION:...]] 标签，自动执行真实控制并返回干净口语文本
// =========================================================================

'use strict';

const { execFile } = require('child_process');

/**
 * 清洗文本以便离线中文 TTS 流畅朗读（去除 Markdown、代码符号、多余换行与动作标签）
 */
function sanitizeForSpeech(text) {
  return String(text || '')
    .replace(/\[\[ACTION:[^\]]+\]\]/gi, '')
    .replace(/```[\s\S]*?```/g, '代码片段已显示在屏幕上。')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[\r\n]+/g, '，')
    .replace(/\s{2,}/g, ' ')
    .replace(/，{2,}/g, '，')
    .trim()
    .slice(0, 260);
}

/**
 * 解析中文或阿拉伯数字分钟数（如 "二十分钟"、"25分钟"、"半小时"）
 */
function parseMinutesFromText(text) {
  const s = String(text || '');
  if (/半小时|半个小时/.test(s)) return 30;
  const mNum = s.match(/(\d{1,3})\s*(?:分钟|分)/);
  if (mNum) return Math.max(1, Math.min(180, parseInt(mNum[1], 10)));
  const cnMap = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  const mCn = s.match(/([一二两三四五六七八九十]{1,3})\s*(?:分钟|分)/);
  if (mCn) {
    const w = mCn[1];
    if (w.length === 1) return cnMap[w] || 25;
    if (w === '十五') return 15;
    if (w === '二十') return 20;
    if (w === '二十五') return 25;
    if (w === '三十') return 30;
    if (w === '四十五') return 45;
  }
  return 25;
}

/**
 * 轨道 1：本地快车道秒级意图匹配（<50ms，不消耗任何模型请求）
 * 仅对明确、无歧义的单一控制或查询口令直通执行；复杂复合句自动交由 Track 2 AI 大脑处理
 */
async function tryFastTrack(rawText, ctx) {
  const text = String(rawText || '').trim();
  const clean = text.replace(/[，。！？、,.!? ]+/g, '');
  if (!clean) return null;

  // 复合长句（包含多个意图如“顺便/而且/并且/然后”且较长）直接交由 AI 车道处理
  if (clean.length > 18 && /(顺便|并且|而且|然后|同时|再帮我)/.test(clean)) {
    return null;
  }

  // 1. 远程开机 (WOL)
  if (/^(帮我|请)?(把)?(电脑|主机|台式机)?(开机|唤醒|打开电脑|启动电脑|叫醒主机)$/.test(clean) ||
      /(唤醒|打开|启动)(主力)?(电脑|主机|台式机)/.test(clean)) {
    const r = await ctx.executeAction('wol');
    return {
      handled: true,
      route: 'fast-local',
      actions: ['wol'],
      reply: r.ok ? '好的，已经给台式机发送开机魔术包，请稍等几秒上线。' : ('远程开机失败：' + (r.msg || '请检查 MAC 配置'))
    };
  }

  // 2. 媒体播放控制
  if (/(下一首|切歌|换一首|下首歌)/.test(clean)) {
    const r = await ctx.executeAction('media-next');
    return { handled: true, route: 'fast-local', actions: ['media-next'], reply: r.ok ? '已切到下一首。' : (r.msg || '主机离线，无法切歌。') };
  }
  if (/(上一首|上首歌|前一首)/.test(clean)) {
    const r = await ctx.executeAction('media-prev');
    return { handled: true, route: 'fast-local', actions: ['media-prev'], reply: r.ok ? '已切回上一首。' : (r.msg || '主机离线，无法切换。') };
  }
  if (/(暂停|停止)(播放|音乐|歌)|继续播放|播放音乐|恢复播放/.test(clean)) {
    const r = await ctx.executeAction('media-playpause');
    return { handled: true, route: 'fast-local', actions: ['media-playpause'], reply: r.ok ? '好的，已切换播放状态。' : (r.msg || '主机离线。') };
  }
  if (/(音量|声音)(调)?(大|高|加|响)(一点|一些)?|大点声|大声点/.test(clean)) {
    const r = await ctx.executeAction('vol-up');
    return { handled: true, route: 'fast-local', actions: ['vol-up'], reply: r.ok ? '音量已调大。' : (r.msg || '主机离线。') };
  }
  if (/(音量|声音)(调)?(小|低|减|轻)(一点|一些)?|小点声|小声点/.test(clean)) {
    const r = await ctx.executeAction('vol-down');
    return { handled: true, route: 'fast-local', actions: ['vol-down'], reply: r.ok ? '音量已调小。' : (r.msg || '主机离线。') };
  }
  if (/^(静音|取消静音|闭嘴静音|关闭声音|主机静音)$/.test(clean) || /电脑静音/.test(clean)) {
    const r = await ctx.executeAction('vol-mute');
    return { handled: true, route: 'fast-local', actions: ['vol-mute'], reply: r.ok ? '已切换静音状态。' : (r.msg || '主机离线。') };
  }

  // 3. 主机息屏 / 锁屏 / 副屏
  if (/(电脑|主机|屏幕|显示器)?(息屏|熄屏|关屏|黑屏)/.test(clean) && !/(平板|怎么|为什么)/.test(clean)) {
    const r = await ctx.executeAction('display-off');
    return { handled: true, route: 'fast-local', actions: ['display-off'], reply: r.ok ? '好的，主机显示器已息屏。' : (r.msg || '主机当前离线。') };
  }
  if (/(锁定|锁屏)(电脑|主机)?|^锁屏$/.test(clean)) {
    const r = await ctx.executeAction('lock-pc');
    return { handled: true, route: 'fast-local', actions: ['lock-pc'], reply: r.ok ? '主机已锁定。' : (r.msg || '主机当前离线。') };
  }
  if (/(打开|开启|关闭|切换)(副屏|spacedesk)/i.test(clean)) {
    const r = await ctx.executeAction('spacedesk-toggle');
    return { handled: true, route: 'fast-local', actions: ['spacedesk-toggle'], reply: r.ok ? (r.msg || '已切换副屏服务状态。') : (r.msg || '主机离线。') };
  }

  // 4. 番茄钟
  if (/(番茄钟|专注倒计时|倒计时|开始专注)/.test(clean)) {
    const mins = parseMinutesFromText(clean);
    await ctx.executeAction('pomo:' + mins);
    return { handled: true, route: 'fast-local', actions: ['pomo:' + mins], reply: `好的，已为你开启 ${mins} 分钟番茄专注倒计时。` };
  }

  // 5. 时间查询
  if (/^(现在)?几点(了|钟)?$|现在时间|报时/.test(clean)) {
    const now = new Date();
    const h = now.getHours();
    const m = now.getMinutes();
    const period = h < 6 ? '凌晨' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : '晚上';
    const h12 = h === 0 ? 12 : (h > 12 ? h - 12 : h);
    return { handled: true, route: 'fast-local', actions: [], reply: `现在是${period} ${h12} 点 ${m === 0 ? '整' : m + ' 分'}。` };
  }

  // 6. 天气查询
  if (/^(今天)?(天气|气温)(怎么样|如何|几度)?$|外面(冷不冷|热不热|下雨吗|几度)/.test(clean)) {
    const st = ctx.getStatus();
    const w = st.weather;
    if (w && w.tempC != null) {
      const range = (w.lowC != null && w.highC != null) ? `，今天 ${w.lowC} 到 ${w.highC} 度` : '';
      const hum = w.humidity != null ? `，湿度百分之 ${w.humidity}` : '';
      return { handled: true, route: 'fast-local', actions: [], reply: `${w.city || '本地'}现在${w.text || ''}，${w.tempC} 度${range}${hum}。` };
    }
    return { handled: true, route: 'fast-local', actions: [], reply: '天气数据还在刷新中，请稍后再问我。' };
  }

  // 7. 电脑硬件 / 显卡温度 / 算力状态查询
  if (/(显卡|电脑|主机|CPU|GPU)(温度|状态|多少度|负载|在线吗)/i.test(clean)) {
    const st = ctx.getStatus();
    if (!st.core.pcOnline) {
      return { handled: true, route: 'fast-local', actions: [], reply: `主力主机 ${st.core.pcName} 目前处于休眠离线状态，需要的话说一声帮我开机就行。` };
    }
    const h = st.host || {};
    const g = h.gpu;
    const gpuStr = g && g.tempC != null ? `显卡 ${g.name} ${g.tempC} 度、占用百分之 ${g.utilPercent}` : '显卡在线';
    return {
      handled: true,
      route: 'fast-local',
      actions: [],
      reply: `主机在线，CPU 占用百分之 ${h.cpuPercent || 0}，内存已用百分之 ${h.memPercent || 0}，${gpuStr}。`
    };
  }

  // 8. 读取 / 清空通知
  if (/(清空|清除)(所有)?通知/.test(clean)) {
    await ctx.executeAction('clear-notify');
    return { handled: true, route: 'fast-local', actions: ['clear-notify'], reply: '通知列表已经全部清空啦。' };
  }
  if (/(有什么|看看|念一下|读一下|查一下|最新)(新)?通知|未读消息/.test(clean)) {
    const list = ctx.getNotifications();
    if (!list.length) {
      return { handled: true, route: 'fast-local', actions: [], reply: '目前没有新通知，一切清净。' };
    }
    const top = list.slice(0, 2).map(n => `来自${n.source}的${n.title}${n.body ? '，' + n.body.slice(0, 36) : ''}`).join('；另外一条，');
    return { handled: true, route: 'fast-local', actions: [], reply: `共有 ${list.length} 条通知。最新的是${top}。` };
  }

  return null;
}

/**
 * 组装给 AI 大脑的实时桌面上下文与动作协议提示词
 */
function buildAgentPrompt(userText, ctx) {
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

  const system = [
    '你是运行在用户桌面中枢上的语音助手「小七」。',
    '请直接用自然口语中文回复，控制在 1~3 句以内，适合语音朗读，禁止输出 Markdown 格式符号、列表或代码块。',
    '【当前桌面实时状态】',
    `- 时间：${nowStr}`,
    `- 天气：${wStr}`,
    `- 主力台式机：${pcStr}`,
    `- 媒体播放：${mediaStr}`,
    `- 室内传感器：${sensorStr}`,
    `- 最近通知：${notifies}`,
    '【可执行设备控制标签】如用户要求控制设备，请在回复末尾附带对应标签（可多个），系统会自动执行：',
    '[[ACTION:wol]] 唤醒台式机 | [[ACTION:media-next]] 下一首 | [[ACTION:media-prev]] 上一首 | [[ACTION:media-playpause]] 播放/暂停 | [[ACTION:vol-up]] 增大音量 | [[ACTION:vol-down]] 减小音量 | [[ACTION:vol-mute]] 静音 | [[ACTION:display-off]] 主机息屏 | [[ACTION:lock-pc]] 锁定主机 | [[ACTION:spacedesk-toggle]] 开关副屏 | [[ACTION:pomo:25]] 开启番茄钟(数字为分钟) | [[ACTION:clear-notify]] 清空通知'
  ].join('\n');

  return { system, user: userText };
}

/**
 * 调用本机 Termux/系统安装的 opencode CLI（支持免费内置模型，无需 API Key）
 */
function callOpenCodeCli(promptObj, aiCfg) {
  return new Promise((resolve, reject) => {
    const bin = (aiCfg && aiCfg.opencodeBin) || 'opencode';
    const model = (aiCfg && aiCfg.opencodeModel) || 'opencode/deepseek-v4.1-flash-free';
    const serverUrl = (aiCfg && aiCfg.opencodeServerUrl) ? String(aiCfg.opencodeServerUrl).trim() : '';
    const fullPrompt = `${promptObj.system}\n\n用户语音指令：${promptObj.user}`;

    const args = ['run', '--archived', '-m', model];
    if (serverUrl) {
      args.push('--server', serverUrl);
    } else {
      args.push('--standalone');
    }
    args.push(fullPrompt);

    execFile(bin, args, {
      timeout: 35000,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env
    }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || 'opencode 调用失败').trim().slice(0, 180)));
      }
      // 过滤掉 opencode 输出头部的 "> build · model" 状态行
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

/**
 * 调用 OpenAI 兼容 HTTP 接口（支持 DeepSeek / 硅基流动 / 豆包 / Gemini / 主机 Ollama /v1）
 */
async function callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/chat\/completions$/i.test(baseUrl) ? '' : '/chat/completions');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.0' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      signal: c.signal,
      headers,
      body: JSON.stringify({
        model: model || 'deepseek-chat',
        temperature: 0.6,
        max_tokens: 240,
        messages: [
          { role: 'system', content: promptObj.system },
          { role: 'user', content: promptObj.user }
        ]
      })
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status} ${errBody.slice(0, 120)}`);
    }
    const data = await r.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('模型返回内容为空');
    return { text: String(content).trim(), route: routeTag };
  } finally {
    clearTimeout(t);
  }
}

/**
 * 统一入口：处理来自 Mi Pad 4 离线唤醒 / 网页输入 / 未来 ESP32-S3 的语音指令
 */
async function handleVoiceCommand(rawText, ctx) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { ok: false, reply: '我没有听清，请再说一次。', actions: [], route: 'none' };
  }

  // 推送「思考中」到平板语音浮窗
  ctx.setVoiceState({
    state: 'thinking',
    wakeWord: ctx.wakeWord || '小七小七',
    transcript: text,
    reply: ''
  });

  // 1) 优先走本地快车道（<50ms）
  const fast = await tryFastTrack(text, ctx);
  if (fast && fast.handled) {
    const spoken = sanitizeForSpeech(fast.reply);
    ctx.setVoiceState({
      state: 'speaking',
      wakeWord: ctx.wakeWord || '小七小七',
      transcript: text,
      reply: spoken,
      computeSource: fast.route
    });
    return { ok: true, transcript: text, reply: spoken, actions: fast.actions, route: fast.route };
  }

  // 2) 走智能 AI 车道（按优先级尝试：PC 5060 Ollama -> OpenCode -> 通用云端 API）
  const promptObj = buildAgentPrompt(text, ctx);
  const aiCfg = ctx.getAiConfig() || {};
  const pcInfo = ctx.getPcComputeInfo() || {};
  let aiRes = null;
  const errors = [];

  // 2a. 若台式机在线、本地 Ollama 端口就绪且设置了 pcAiModel，优先走 RTX 5060 本地算力坞
  if (aiCfg.preferPcCompute !== false && pcInfo.pcOnline && pcInfo.pcAiServiceOnline && pcInfo.computeUrl && aiCfg.pcAiModel) {
    try {
      const base = pcInfo.computeUrl.replace(/\/+$/, '') + '/v1';
      aiRes = await callOpenAiCompat(promptObj, base, '', aiCfg.pcAiModel, 'pc-gpu:' + aiCfg.pcAiModel);
    } catch (e) {
      errors.push('PC-GPU: ' + e.message);
    }
  }

  // 2b. 若配置了通用云端 API 且 provider 设为 cloud，优先云端；否则默认走 OpenCode（零 Key 可用）
  const preferCloud = aiCfg.provider === 'cloud' && aiCfg.cloudApiBase && aiCfg.cloudApiKey;
  if (!aiRes && preferCloud) {
    try {
      aiRes = await callOpenAiCompat(promptObj, aiCfg.cloudApiBase, aiCfg.cloudApiKey, aiCfg.cloudModel, 'cloud:' + (aiCfg.cloudModel || 'api'));
    } catch (e) {
      errors.push('Cloud: ' + e.message);
    }
  }

  // 2c. OpenCode 大脑（内置免费模型，24h 运行于本机 Termux）
  if (!aiRes && aiCfg.provider !== 'cloud-only') {
    try {
      aiRes = await callOpenCodeCli(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode: ' + e.message);
    }
  }

  // 2d. 兜底通用云端 API
  if (!aiRes && !preferCloud && aiCfg.cloudApiBase && aiCfg.cloudApiKey) {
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
      computeSource: 'error'
    });
    return { ok: false, transcript: text, reply: errReply, actions: [], route: 'error', errors };
  }

  // 解析并执行 AI 回复里附带的 [[ACTION:...]] 控制动作
  const actions = [];
  const re = /\[\[ACTION:([^\]]+)\]\]/gi;
  let m;
  while ((m = re.exec(aiRes.text)) !== null) {
    const act = m[1].trim();
    if (act) {
      actions.push(act);
      try { await ctx.executeAction(act); } catch (_) {}
    }
  }

  const spoken = sanitizeForSpeech(aiRes.text) || '好的，已经帮你处理完成。';
  ctx.setVoiceState({
    state: 'speaking',
    wakeWord: ctx.wakeWord || '小七小七',
    transcript: text,
    reply: spoken,
    computeSource: aiRes.route
  });

  return {
    ok: true,
    transcript: text,
    reply: spoken,
    actions,
    route: aiRes.route
  };
}

module.exports = { handleVoiceCommand, sanitizeForSpeech };
