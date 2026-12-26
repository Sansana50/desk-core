// =========================================================================
// Desk Core · 双轨 AI 语音指令大脑 + 声纹分级权限 + OpenCode Go 直连 (assistant.js)
// 架构：
//   Track 0 · 声纹身份与安全网关（tiered 分级权限 / strict 仅认主人 / identify 仅识别称呼）
//   Track 1 · 本地快车道 (<50ms, 纯离线零费用)：高频控设备/WOL/音乐/天气/通知/番茄钟秒执行
//   Track 2 · 智能 AI 车道（自动路由）：
//       1) 主机本地 Ollama / RTX 5060 算力坞（主机在线且可用时自动优先）
//       2) OpenCode Go API Key 直连（自动匹配 chat-completions / messages / responses 三协议）
//       3) 本机 Termux OpenCode CLI（免费内置模型 opencode/deepseek-v4.1-flash-free）
//       4) 通用 OpenAI 兼容云端 API（DeepSeek / 硅基流动 / 豆包 / Gemini 等）
//   动作解析器：从 AI 回复中解析 [[ACTION:...]] 标签，经声纹安全校验后执行真实控制
// =========================================================================

'use strict';

const { execFile } = require('child_process');

const OPENCODE_GO_CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
const OPENCODE_CONSOLE_MODELS_URL = 'https://opencode.ai/console/api/v1/models';
const OPENCODE_GO_DEFAULT_OPENAI_BASE = 'https://opencode.ai/inference/go/openai/v1';
const OPENCODE_GO_DEFAULT_ANTHROPIC_BASE = 'https://opencode.ai/inference/go/anthropic/v1';

// 仅限「主人」声纹执行的高危主机/系统控制动作（在 tiered 分级模式下拦截非主人）
const OWNER_ONLY_ACTIONS = new Set([
  'wol',
  'wol-pc',
  'display-off',
  'lock-pc',
  'spacedesk-toggle',
  'clear-notify'
]);

const TERMINAL_ACTIONS = new Set([
  'display-off',
  'lock-pc'
]);

// ==================== 短时多轮对话记忆（3 分钟滑动窗口，最多 5 轮） ====================
const MEMORY_TTL_MS = 3 * 60 * 1000;
const MAX_MEMORY_TURNS = 5;
let conversationHistory = [];
let lastMemoryTs = 0;

function getActiveHistory(enabled = true) {
  if (!enabled) return [];
  const now = Date.now();
  if (!conversationHistory.length || (now - lastMemoryTs) > MEMORY_TTL_MS) {
    conversationHistory = [];
    lastMemoryTs = 0;
    return [];
  }
  return conversationHistory.slice(-MAX_MEMORY_TURNS * 2).map(m => ({ role: m.role, content: m.content }));
}

function appendHistoryTurn(userText, assistantText, enabled = true) {
  if (!enabled) return;
  const u = String(userText || '').trim().slice(0, 260);
  const a = String(assistantText || '').trim().slice(0, 320);
  if (!u || !a) return;
  const now = Date.now();
  if ((now - lastMemoryTs) > MEMORY_TTL_MS) {
    conversationHistory = [];
  }
  conversationHistory.push({ role: 'user', content: u, ts: now });
  conversationHistory.push({ role: 'assistant', content: a, ts: now });
  const maxMsgs = MAX_MEMORY_TURNS * 2;
  if (conversationHistory.length > maxMsgs) {
    conversationHistory = conversationHistory.slice(-maxMsgs);
  }
  lastMemoryTs = now;
}

function clearConversationMemory() {
  conversationHistory = [];
  lastMemoryTs = 0;
}

function getMemoryStats() {
  const active = getActiveHistory(true);
  return {
    turns: Math.floor(active.length / 2),
    lastTs: lastMemoryTs,
    ttlMs: MEMORY_TTL_MS
  };
}

const ACTION_LABELS_ZH = {
  'wol': '台式机远程开机',
  'wol-pc': '台式机远程开机',
  'display-off': '主机息屏',
  'lock-pc': '主机锁屏',
  'spacedesk-toggle': '副屏开关',
  'clear-notify': '清空通知'
};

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
 * 若传入 apiKey，优先查询账户已开通的 opencode-go 专属模型清单（避免列出未启用模型）
 */
async function fetchOpenCodeGoModels(force = false, apiKey = '') {
  const now = Date.now();
  const cleanKey = String(apiKey || '').trim();
  const keyTag = cleanKey ? cleanKey.slice(-6) : 'public';
  if (!force && goCatalogCache.fetchedAt > 0 && goCatalogCache.keyTag === keyTag && (now - goCatalogCache.fetchedAt) < 15 * 60 * 1000) {
    return { ok: true, cached: true, scoped: !!cleanKey, models: goCatalogCache.models };
  }

  // 1) 若已有 API Key，优先拉取当前工作区实际开通的 OpenCode Go 模型
  if (cleanKey) {
    const c1 = new AbortController();
    const t1 = setTimeout(() => c1.abort(), 8000);
    try {
      const r1 = await fetch(OPENCODE_CONSOLE_MODELS_URL, {
        signal: c1.signal,
        headers: { 'User-Agent': 'DeskCore/1.1', 'Authorization': 'Bearer ' + cleanKey }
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

  // 2) 回退公共 OpenCode Go 目录
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 8000);
  try {
    const r = await fetch(OPENCODE_GO_CATALOG_URL, {
      signal: c.signal,
      headers: { 'User-Agent': 'DeskCore/1.1' }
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
 * 规范化说话人声纹上下文（来自 Desk Voice APK 或模拟测试）
 */
function normalizeSpeaker(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      provided: false,
      name: '',
      role: 'none', // owner | member | guest | none
      score: 0,
      verified: false,
      isOwner: false,
      enrolledCount: 0
    };
  }
  const enrolledCount = Math.max(0, parseInt(raw.enrolledCount, 10) || 0);
  const roleRaw = String(raw.role || '').trim().toLowerCase();
  const role = ['owner', 'member', 'guest'].includes(roleRaw) ? roleRaw : (raw.verified ? 'member' : 'guest');
  const verified = !!raw.verified;
  const isOwner = verified && role === 'owner';
  const name = String(raw.name || (isOwner ? '主人' : (role === 'guest' ? '访客' : ''))).trim().slice(0, 24);
  const score = Number.isFinite(Number(raw.score)) ? +Number(raw.score).toFixed(3) : 0;
  return {
    provided: true,
    name: name || (isOwner ? '主人' : '访客'),
    role,
    score,
    verified,
    isOwner,
    enrolledCount
  };
}

/**
 * 校验某项动作在当前声纹策略下是否允许执行
 */
function checkActionPermission(actionName, speaker, policy) {
  const act = String(actionName || '').trim();
  if (!OWNER_ONLY_ACTIONS.has(act)) return { allowed: true };
  // 尚未录入任何声纹、或请求未携带声纹信息（如纯文本 API 调试）、或处于 identify 仅识别模式：全部放行
  if (!speaker || !speaker.provided || speaker.enrolledCount <= 0 || policy === 'identify') {
    return { allowed: true };
  }
  if (speaker.isOwner) return { allowed: true };
  const label = ACTION_LABELS_ZH[act] || '主机安全控制';
  return {
    allowed: false,
    reason: `抱歉，${label}属于主机安全控制，仅限主人声纹执行哦。`
  };
}

/**
 * 清洗文本以便离线中文 TTS 流畅朗读（去除 Markdown、代码符号、多余换行与动作标签）
 */
function sanitizeForSpeech(text) {
  return String(text || '')
    .replace(/\[\[ACTION:[^\]]+\]\]/gi, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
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
 * 中文数字转阿拉伯整数（支持 0~99，如 "二十五"、"半" 除外）
 */
function parseCnInt(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const map = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  if (s === '十') return 10;
  if (s.includes('十')) {
    const parts = s.split('十');
    const tens = parts[0] ? (map[parts[0]] || 0) : 1;
    const ones = parts[1] ? (map[parts[1]] || 0) : 0;
    return tens * 10 + ones;
  }
  if (s.length === 1 && map[s] !== undefined) return map[s];
  return NaN;
}

/**
 * 解析中文或阿拉伯数字分钟数（如 "二十分钟"、"25分钟"、"半小时"）
 */
function parseMinutesFromText(text) {
  const s = String(text || '');
  if (/半小时|半个小时/.test(s)) return 30;
  const mNum = s.match(/(\d{1,3})\s*(?:分钟|分)/);
  if (mNum) return Math.max(1, Math.min(180, parseInt(mNum[1], 10)));
  const mCn = s.match(/([一二两三四五六七八九十]{1,3})\s*(?:分钟|分)/);
  if (mCn) {
    const v = parseCnInt(mCn[1]);
    if (Number.isFinite(v) && v >= 1) return Math.max(1, Math.min(180, v));
  }
  return 25;
}

/**
 * 格式化提醒时间为自然口语中文（如 "今天 22:30" / "明天 08:00" / "15 分钟后"）
 */
function formatReminderTimeZh(triggerAt, nowMs = Date.now()) {
  const d = new Date(triggerAt);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = d.getSeconds();
  const diffSec = Math.max(0, Math.round((triggerAt - nowMs) / 1000));
  if (diffSec < 90) return `${Math.max(1, diffSec)} 秒后 (${hh}:${mm}:${String(ss).padStart(2, '0')})`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTmr = d.getFullYear() === tmr.getFullYear() && d.getMonth() === tmr.getMonth() && d.getDate() === tmr.getDate();
  const dayPrefix = sameDay ? '今天' : (isTmr ? '明天' : `${d.getMonth() + 1}月${d.getDate()}日`);
  return `${dayPrefix} ${hh}:${mm}`;
}

/**
 * 解析自然语言定时提醒（快车道）：
 * 支持："10分钟后提醒我拿外卖" / "半小时后叫我喝水" / "30秒后测试提醒" /
 *       "晚上10点半提醒我睡觉" / "明天早上8点15提醒我开会" / "一小时二十分钟后提醒我关火"
 */
function parseReminderFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!/(提醒|叫我|喊我|闹钟)/.test(text)) return null;
  if (/(取消|删除|清空|查看|有什么|有哪些|看看|列表)/.test(text)) return null;

  const now = new Date();
  let triggerAt = 0;
  let content = '';
  const numPat = '(\\d{1,3}|[零〇一二两三四五六七八九十]{1,3})';

  // 1) 优先匹配绝对时间：[明天/后天][早上/上午/中午/下午/晚上/凌晨] H点[半/M分] 提醒我 XXX（防止 "8点15分提醒" 被误判为相对 15 分钟）
  const reAbs = new RegExp(
    `(明天|明日|后天|今天|今晚)?\\s*(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\\s*${numPat}\\s*(?:点|:|：)\\s*(半|整|${numPat}\\s*(?:分)?)?\\s*(?:帮我|请)?(?:提醒我?|叫我|喊我|设个闹钟|定个闹钟)(.*)$`
  );
  const ma = text.match(reAbs);
  if (ma) {
    const dayWord = ma[1] || '';
    const period = ma[2] || '';
    let hour = parseCnInt(ma[3]);
    let minute = 0;
    const minRaw = (ma[4] || '').trim();
    if (minRaw === '半') minute = 30;
    else if (ma[5]) {
      const mv = parseCnInt(ma[5]);
      if (Number.isFinite(mv)) minute = mv;
    }
    if (Number.isFinite(hour) && hour >= 0 && hour <= 24 && minute >= 0 && minute <= 59) {
      if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '夜里' || dayWord === '今晚') && hour >= 1 && hour <= 11) {
        hour += 12;
      } else if (period === '中午' && hour >= 1 && hour <= 5) {
        hour += 12;
      } else if (period === '凌晨' && hour === 12) {
        hour = 0;
      }
      if (hour === 24) hour = 0;
      const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
      if (dayWord === '明天' || dayWord === '明日') target.setDate(target.getDate() + 1);
      else if (dayWord === '后天') target.setDate(target.getDate() + 2);
      else if (target.getTime() <= now.getTime() + 5000) target.setDate(target.getDate() + 1);
      triggerAt = target.getTime();
      content = ma[6] || '';
    }
  }

  // 2) 相对时间：X小时Y分钟后 / 半小时后 / X分钟后 / X秒后（支持 "30秒后测试提醒" 等口语）
  if (!triggerAt) {
    const verbPat = '(?:帮我|请)?(?:发个|来个|做个)?(测试)?(?:提醒我?|叫我|喊我|设个闹钟|定个闹钟)(.*)$';
    const reRelHM = new RegExp(`(?:过)?\\s*${numPat}\\s*(?:个)?小时\\s*(?:零)?\\s*(?:${numPat}\\s*(?:分钟|分)|半)?\\s*(?:后|之后|以后)\\s*${verbPat}`);
    const reRelHalfH = new RegExp(`(?:过)?\\s*半(?:个)?小时\\s*(?:后|之后|以后)\\s*${verbPat}`);
    const reRelMin = new RegExp(`(?:过)?\\s*${numPat}\\s*(?:分钟|分)\\s*(?:后|之后|以后)\\s*${verbPat}`);
    const reRelSec = new RegExp(`(?:过)?\\s*${numPat}\\s*(?:秒钟|秒)\\s*(?:后|之后|以后)\\s*${verbPat}`);

    let m;
    if ((m = text.match(reRelHalfH))) {
      triggerAt = now.getTime() + 30 * 60 * 1000;
      content = (m[2] || '').trim() || (m[1] ? '测试提醒' : '');
    } else if ((m = text.match(reRelHM))) {
      const h = parseCnInt(m[1]);
      const hasHalf = /小时\s*半/.test(m[0]);
      const mins = hasHalf ? 30 : (m[2] ? parseCnInt(m[2]) : 0);
      if (Number.isFinite(h) && h >= 0 && h <= 72 && Number.isFinite(mins)) {
        const totalSec = h * 3600 + mins * 60;
        if (totalSec >= 5) {
          triggerAt = now.getTime() + totalSec * 1000;
          content = (m[4] || '').trim() || (m[3] ? '测试提醒' : '');
        }
      }
    } else if ((m = text.match(reRelMin))) {
      const mins = parseCnInt(m[1]);
      if (Number.isFinite(mins) && mins >= 1 && mins <= 1440) {
        triggerAt = now.getTime() + mins * 60 * 1000;
        content = (m[3] || '').trim() || (m[2] ? '测试提醒' : '');
      }
    } else if ((m = text.match(reRelSec))) {
      const secs = parseCnInt(m[1]);
      if (Number.isFinite(secs) && secs >= 3 && secs <= 3600) {
        triggerAt = now.getTime() + secs * 1000;
        content = (m[3] || '').trim() || (m[2] ? '测试提醒' : '');
      }
    }
  }

  if (!triggerAt) return null;
  const cleanContent = String(content || '')
    .replace(/^[，。！？、,.!?\s:：]+/, '')
    .replace(/^(去|要|记得|一下|下|说|内容是)/, '')
    .replace(/[，。！？、,.!?\s]+$/, '')
    .trim()
    .slice(0, 80) || '定时提醒';

  return { triggerAt, text: cleanContent };
}

/**
 * 轨道 1：本地快车道秒级意图匹配（<50ms，不消耗任何模型请求）
 * 仅对明确、无歧义的单一控制或查询口令直通执行；复杂复合句自动交由 Track 2 AI 大脑处理
 */
async function tryFastTrack(rawText, ctx, speaker, policy) {
  const text = String(rawText || '').trim();
  const clean = text.replace(/[，。！？、,.!? ]+/g, '');
  if (!clean) return null;

  // 复合长句（包含多个意图如“顺便/而且/并且/然后”且较长）直接交由 AI 车道处理
  if (clean.length > 18 && /(顺便|并且|而且|然后|同时|再帮我)/.test(clean)) {
    return null;
  }

  // 0. 语音退出 / 取消口令（误唤醒时秒级安静退场，不耗 AI、不播报，顺便重置短时记忆）
  if (/^(算了|没事|没事了|没啥事|退下|退下吧|取消|不用|不用了|退出|停止|闭嘴|停下|别说了|安静|走开|拜拜|再见|滚|cancel|stop|exit|nevermind|bye)$/i.test(clean)) {
    clearConversationMemory();
    return { handled: true, canceled: true, silent: true, followUpEligible: false, route: 'fast-cancel', actions: [], reply: '' };
  }

  // 0.5 清除对话记忆口令
  if (/^(清除|清空|忘掉|忘记|重置)(对话|聊天)?记忆$|^(重新开始|开启新对话|新话题)$/.test(clean)) {
    clearConversationMemory();
    return { handled: true, followUpEligible: true, route: 'fast-local', actions: [], reply: '好的，刚才的对话记忆已经清空，我们重新开始吧。' };
  }

  // 身份查询（“我是谁 / 认识我的声音吗”）
  if (/^(我是谁|你认识我吗|听出我是谁|猜猜我是谁|声纹状态)$/.test(clean)) {
    if (!speaker.provided || speaker.enrolledCount <= 0) {
      return { handled: true, route: 'fast-local', actions: [], reply: '目前还没有录入声纹哦，可以在平板的小七语音应用里点录入声纹。' };
    }
    if (speaker.verified) {
      const pct = Math.round(speaker.score * 100);
      return { handled: true, route: 'fast-local', actions: [], reply: `听出来了，你是${speaker.name}，声纹匹配度百分之 ${pct}。` };
    }
    return { handled: true, route: 'fast-local', actions: [], reply: '抱歉，当前声音没有匹配到已录入的成员，暂时以访客身份为你服务。' };
  }

  const runGuarded = async (actName, okReply, failPrefix) => {
    const perm = checkActionPermission(actName, speaker, policy);
    if (!perm.allowed) {
      return { handled: true, route: 'voiceprint-guard', blocked: true, actions: [], reply: perm.reason };
    }
    const r = await ctx.executeAction(actName);
    return {
      handled: true,
      route: 'fast-local',
      actions: [actName],
      reply: r.ok ? (typeof okReply === 'function' ? okReply(r) : okReply) : ((failPrefix ? failPrefix : '') + (r.msg || '执行失败'))
    };
  };

  // 1. 远程开机 (WOL) —— 受声纹分级保护（覆盖“开电脑 / 帮我开下电脑 / 开机”等高频口语）
  if (/^(帮我|请|给我)?(把|下|一下)?(主力)?(电脑|主机|台式机)?(开机|唤醒|打开电脑|启动电脑|叫醒主机)$/.test(clean) ||
      /^(帮我|请|给我)?(开|打开|启动|唤醒)(一下|下)?(主力)?(电脑|主机|台式机)$/.test(clean) ||
      /(唤醒|打开|启动|开一下)(主力)?(电脑|主机|台式机)/.test(clean)) {
    return await runGuarded('wol', '好的，已经给台式机发送开机魔术包，请稍等几秒上线。', '远程开机失败：');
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
  if (/(暂停|停止)(播放|音乐|歌)/.test(clean)) {
    const r = await ctx.executeAction('media-pause');
    return { handled: true, route: 'fast-local', actions: ['media-pause'], reply: r.ok ? '好的，音乐已暂停。' : (r.msg || '主机离线。') };
  }
  if (/(继续播放|播放音乐|恢复播放)/.test(clean)) {
    const r = await ctx.executeAction('media-resume');
    return { handled: true, route: 'fast-local', actions: ['media-resume'], reply: r.ok ? '好的，已继续播放。' : (r.msg || '主机离线。') };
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

  // 3. 主机息屏 / 锁屏 / 副屏 —— 受声纹分级保护
  if (/(电脑|主机|屏幕|显示器)?(息屏|熄屏|关屏|黑屏)/.test(clean) && !/(平板|怎么|为什么)/.test(clean)) {
    return await runGuarded('display-off', '好的，主机显示器已息屏。', '');
  }
  if (/(锁定|锁屏)(电脑|主机)?|^锁屏$/.test(clean)) {
    return await runGuarded('lock-pc', '主机已锁定。', '');
  }
  if (/(打开|开启|关闭|切换)(副屏|spacedesk)/i.test(clean)) {
    return await runGuarded('spacedesk-toggle', (r) => r.msg || '已切换副屏服务状态。', '');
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

  // 8. 发送测试推送 / 读取 / 清空通知（清空受声纹分级保护）
  if (/(发|推|推送|发送|来|测试)(个|一条|条|一下|下)?(测试)?(推送|通知|消息)(测试)?/.test(clean) && /(测试|试试|弹窗|卡片)/.test(clean)) {
    const r = await ctx.executeAction('test-notify');
    return { handled: true, route: 'fast-local', actions: ['test-notify'], reply: r.ok ? '好的，已经往桌面推送了一条测试通知卡片，看看顶部弹出来没。' : ('推送测试失败：' + (r.msg || '请稍后重试')) };
  }
  if (/(清空|清除)(所有)?通知/.test(clean)) {
    return await runGuarded('clear-notify', '通知列表已经全部清空啦。', '');
  }
  if (/(有什么|看看|念一下|读一下|查一下|最新)(新)?通知|未读消息/.test(clean)) {
    const list = ctx.getNotifications();
    if (!list.length) {
      return { handled: true, route: 'fast-local', actions: [], reply: '目前没有新通知，一切清净。' };
    }
    const top = list.slice(0, 2).map(n => `来自${n.source}的${n.title}${n.body ? '，' + n.body.slice(0, 36) : ''}`).join('；另外一条，');
    return { handled: true, route: 'fast-local', actions: [], reply: `共有 ${list.length} 条通知。最新的是${top}。` };
  }

  // 9. 定时提醒 / 闹钟（新建、查询、取消）
  const parsedRem = parseReminderFromText(text);
  if (parsedRem) {
    const r = await ctx.executeAction(`remind-ts:${parsedRem.triggerAt}|${parsedRem.text}`);
    if (r.ok) {
      const whenZh = formatReminderTimeZh(parsedRem.triggerAt);
      return {
        handled: true,
        route: 'fast-local',
        actions: ['remind'],
        reply: `好的，已定好${whenZh}提醒你：${parsedRem.text}。`
      };
    }
    return { handled: true, route: 'fast-local', actions: [], reply: '设置提醒失败：' + (r.msg || '请稍后重试') };
  }
  if (/(有什么|有哪些|查看|看看|查一下|念一下)(定时)?(提醒|闹钟)/.test(clean)) {
    const list = typeof ctx.getReminders === 'function' ? ctx.getReminders() : [];
    if (!list.length) {
      return { handled: true, route: 'fast-local', actions: [], reply: '目前没有待触发的定时提醒哦。' };
    }
    const itemsTxt = list.slice(0, 3).map(rem => `${formatReminderTimeZh(rem.triggerAt)}${rem.text}`).join('；');
    return {
      handled: true,
      route: 'fast-local',
      actions: [],
      reply: `当前共有 ${list.length} 个定时提醒：${itemsTxt}。`
    };
  }
  if (/(取消|删除|清空|清除).{0,18}(定时)?(提醒|闹钟)/.test(clean)) {
    const isAll = /(所有|全部|清空|清除)/.test(clean);
    let kw = 'all';
    if (!isAll) {
      const mKw = text.match(/(?:取消|删除)(?:关于)?(.+?)(?:的)?(?:定时)?(?:提醒|闹钟)/);
      if (mKw && mKw[1]) kw = mKw[1].trim();
    }
    const r = await ctx.executeAction('remind-cancel:' + kw);
    return {
      handled: true,
      route: 'fast-local',
      actions: ['remind-cancel'],
      reply: r.ok ? (r.msg || '已取消对应定时提醒。') : (r.msg || '没有找到匹配的提醒。')
    };
  }

  return null;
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
      guardLine = '【声纹安全限制】当前说话人非主人，禁止附带 wol/display-off/lock-pc/spacedesk-toggle/clear-notify 等高危主机控制标签；如对方要求开关机/锁屏/息屏/清空通知，请礼貌说明需主人声纹验证。';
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
    `- 最近通知：${notifies}`,
    '【可执行设备控制标签】如用户要求控制设备、设置/取消定时提醒、发推送或记便签，请在回复末尾附带对应标签（可多个），系统会自动执行：',
    '[[ACTION:wol]] 唤醒台式机 | [[ACTION:media-next]] 下一首 | [[ACTION:media-prev]] 上一首 | [[ACTION:media-pause]] 暂停音乐 | [[ACTION:media-resume]] 继续播放 | [[ACTION:vol-up]] 增大音量 | [[ACTION:vol-down]] 减小音量 | [[ACTION:vol-mute]] 静音 | [[ACTION:display-off]] 主机息屏 | [[ACTION:lock-pc]] 锁定主机 | [[ACTION:spacedesk-toggle]] 开关副屏 | [[ACTION:pomo:25]] 开启番茄钟(分钟) | [[ACTION:remind:+15m|提醒内容]] 相对时间定时提醒(+30s/+15m/+2h) | [[ACTION:remind:22:30|提醒内容]] 指定时刻提醒(HH:MM或YYYY-MM-DD HH:MM) | [[ACTION:remind-cancel:关键词或all]] 取消提醒 | [[ACTION:test-notify]] 发送测试推送卡片 | [[ACTION:notify:标题|内容]] 发送自定义通知 | [[ACTION:note:内容]] 记录本地便签 | [[ACTION:clear-notify]] 清空通知'
  ];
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
 * 生成 OpenCode Go 网关所需的会话路由头（按日复用 session ID 提升缓存命中）
 */
function buildOpenCodeHeaders() {
  const day = new Date().toISOString().slice(0, 10);
  const reqId = 'dc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  return {
    'x-opencode-session': 'desk-core-voice-' + day,
    'x-opencode-request': reqId,
    'x-opencode-client': 'desk-core'
  };
}

/**
 * 调用 OpenAI Chat Completions 兼容 HTTP 接口
 */
async function callOpenAiCompat(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}, extraBody = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/chat\/completions$/i.test(baseUrl) ? '' : '/chat/completions');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.1', ...extraHeaders };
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

/**
 * 调用 Anthropic Messages 兼容 HTTP 接口（如 OpenCode Go 里的 claude-haiku-5-5 / qwen3.8-flash）
 */
async function callAnthropicMessages(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/messages$/i.test(baseUrl) ? '' : '/messages');
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'DeskCore/1.1',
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

/**
 * 调用 OpenAI Responses 兼容 HTTP 接口（如 OpenCode Go 里的 gpt-5.6-luna / grok-4.7）
 */
async function callOpenAiResponses(promptObj, baseUrl, apiKey, model, routeTag, extraHeaders = {}) {
  const endpoint = baseUrl.replace(/\/+$/, '') + (/\/responses$/i.test(baseUrl) ? '' : '/responses');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DeskCore/1.1', ...extraHeaders };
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

/**
 * OpenCode Go 专属直连调度：自动依据官方模型目录匹配协议（chat-completions / messages / responses）
 */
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

/**
 * 测试指定 AI 配置连通性（供网页端「⚡ 测试连通」按钮调用）
 */
async function testAiConnection(aiCfg, ctx) {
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

  // 推送「思考中」到平板语音浮窗（附带声纹身份角标）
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

  // 2) 走智能 AI 车道（按优先级尝试：PC 5060 Ollama -> 首选引擎 (OpenCode Go / Cloud / OpenCode CLI) -> 自动降级兜底）
  const promptObj = buildAgentPrompt(text, ctx, speaker, policy);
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

  const hasGoKey = !!String(aiCfg.opencodeGoApiKey || '').trim();
  const hasCloudKey = !!(aiCfg.cloudApiBase && aiCfg.cloudApiKey);

  // 2b. 首选 OpenCode Go 直连（当用户选择 opencode-go 且已填 API Key）
  if (!aiRes && aiCfg.provider === 'opencode-go' && hasGoKey) {
    try {
      aiRes = await callOpenCodeGo(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode-Go: ' + e.message);
    }
  }

  // 2c. 首选通用云端 API（当用户选择 cloud 或 cloud-only）
  if (!aiRes && (aiCfg.provider === 'cloud' || aiCfg.provider === 'cloud-only') && hasCloudKey) {
    try {
      aiRes = await callOpenAiCompat(promptObj, aiCfg.cloudApiBase, aiCfg.cloudApiKey, aiCfg.cloudModel, 'cloud:' + (aiCfg.cloudModel || 'api'));
    } catch (e) {
      errors.push('Cloud: ' + e.message);
    }
  }

  // 2d. 兜底/默认：若填了 OpenCode Go Key 且刚才还没试过，优先直连 Go（比 CLI 快）
  if (!aiRes && aiCfg.provider !== 'cloud-only' && aiCfg.provider !== 'opencode-go' && hasGoKey) {
    try {
      aiRes = await callOpenCodeGo(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode-Go: ' + e.message);
    }
  }

  // 2e. 本机 Termux OpenCode CLI（免费内置模型，24h 零 Key 兜底）
  if (!aiRes && aiCfg.provider !== 'cloud-only') {
    try {
      aiRes = await callOpenCodeCli(promptObj, aiCfg);
    } catch (e) {
      errors.push('OpenCode: ' + e.message);
    }
  }

  // 2f. 最终兜底通用云端 API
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

  // 解析并执行 AI 回复里附带的 [[ACTION:...]] 控制动作（二次硬校验声纹权限）
  const actions = [];
  const blockedActions = [];
  const re = /\[\[ACTION:([^\]]+)\]\]/gi;
  let m;
  while ((m = re.exec(aiRes.text)) !== null) {
    const act = m[1].trim();
    if (!act) continue;
    const perm = checkActionPermission(act, speaker, policy);
    if (!perm.allowed) {
      blockedActions.push(act);
      continue;
    }
    actions.push(act);
    try { await ctx.executeAction(act); } catch (_) {}
  }

  let spoken = sanitizeForSpeech(aiRes.text) || '好的，已经帮你处理完成。';
  if (blockedActions.length > 0 && !/主人|声纹|权限/.test(spoken)) {
    spoken = `抱歉，涉及主机安全的操作仅限主人声纹执行。`;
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
