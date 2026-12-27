// =========================================================================
// Desk Core · 声纹权限网关、语音文本清洗、Track 1 本地快车道 & AI 动作标签执行器 (src/ai/actions.js)
// =========================================================================

'use strict';

const {
  parseMinutesFromText,
  formatReminderTimeZh,
  parseReminderFromText
} = require('../reminders');
const { clearConversationMemory } = require('./memory');

// 仅限「主人」声纹执行的高危主机/系统控制动作（在 tiered 分级模式下拦截非主人）
const OWNER_ONLY_ACTIONS = new Set([
  'wol',
  'wol-pc',
  'display-off',
  'lock-pc',
  'spacedesk-toggle',
  'clear-notify'
]);

const OWNER_ONLY_PREFIXES = [
  { prefix: 'open-url:', label: '在电脑打开网页' },
  { prefix: 'launch-app:', label: '启动电脑应用' },
  { prefix: 'custom-action:', label: '执行电脑快捷宏' }
];

const FAST_PC_SITES = {
  'b站': { url: 'https://www.bilibili.com', label: 'B 站' },
  '哔哩哔哩': { url: 'https://www.bilibili.com', label: 'B 站' },
  'bilibili': { url: 'https://www.bilibili.com', label: 'B 站' },
  '油管': { url: 'https://www.youtube.com', label: 'YouTube' },
  'youtube': { url: 'https://www.youtube.com', label: 'YouTube' },
  'github': { url: 'https://github.com', label: 'GitHub' },
  '知乎': { url: 'https://www.zhihu.com', label: '知乎' },
  '抖音': { url: 'https://www.douyin.com', label: '抖音' },
  '微博': { url: 'https://weibo.com', label: '微博' },
  '网易云': { url: 'https://music.163.com', label: '网易云音乐' },
  '网易云音乐': { url: 'https://music.163.com', label: '网易云音乐' },
  'deepseek': { url: 'https://chat.deepseek.com', label: 'DeepSeek' },
  '百度': { url: 'https://www.baidu.com', label: '百度' },
  '谷歌': { url: 'https://www.google.com', label: 'Google' },
  'google': { url: 'https://www.google.com', label: 'Google' },
  '淘宝': { url: 'https://www.taobao.com', label: '淘宝' },
  '京东': { url: 'https://www.jd.com', label: '京东' },
  '小红书': { url: 'https://www.xiaohongshu.com', label: '小红书' },
  '豆瓣': { url: 'https://www.douban.com', label: '豆瓣' }
};

const FAST_PC_APPS = {
  '计算器': { alias: 'calc', label: '计算器' },
  'calc': { alias: 'calc', label: '计算器' },
  '截图': { alias: 'snip', label: '截图工具' },
  '截图工具': { alias: 'snip', label: '截图工具' },
  'snip': { alias: 'snip', label: '截图工具' },
  '任务管理器': { alias: 'taskmgr', label: '任务管理器' },
  'taskmgr': { alias: 'taskmgr', label: '任务管理器' },
  '声音设置': { alias: 'sound', label: '声音设置' },
  '音频设置': { alias: 'sound', label: '声音设置' },
  '系统设置': { alias: 'settings', label: '系统设置' },
  '记事本': { alias: 'notepad', label: '记事本' },
  'notepad': { alias: 'notepad', label: '记事本' },
  '文件资源管理器': { alias: 'explorer', label: '文件资源管理器' },
  '资源管理器': { alias: 'explorer', label: '文件资源管理器' },
  '此电脑': { alias: 'explorer', label: '文件资源管理器' },
  'steam': { alias: 'steam', label: 'Steam' },
  'vscode': { alias: 'vscode', label: 'VS Code' },
  'muse': { alias: 'muse', label: 'Muse' },
  'edge': { alias: 'edge', label: 'Edge 浏览器' },
  '浏览器': { alias: 'edge', label: 'Edge 浏览器' }
};

const TERMINAL_ACTIONS = new Set([
  'display-off',
  'lock-pc'
]);

const ACTION_LABELS_ZH = {
  'wol': '台式机远程开机',
  'wol-pc': '台式机远程开机',
  'display-off': '主机息屏',
  'lock-pc': '主机锁屏',
  'spacedesk-toggle': '副屏开关',
  'clear-notify': '清空通知'
};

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
  const prefixRule = OWNER_ONLY_PREFIXES.find(r => act.startsWith(r.prefix));
  if (!OWNER_ONLY_ACTIONS.has(act) && !prefixRule) return { allowed: true };
  // 尚未录入任何声纹、或请求未携带声纹信息、或处于 identify 仅识别模式：全部放行
  if (!speaker || !speaker.provided || speaker.enrolledCount <= 0 || policy === 'identify') {
    return { allowed: true };
  }
  if (speaker.isOwner) return { allowed: true };
  const label = (prefixRule && prefixRule.label) || ACTION_LABELS_ZH[act] || '主机安全控制';
  return {
    allowed: false,
    reason: `抱歉，${label}属于主机安全控制，仅限主人声纹执行哦。`
  };
}

/**
 * 清洗文本以便离线/神经中文 TTS 流畅朗读（去除 Markdown、代码符号、多余换行与动作标签）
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
    .trim()
    .replace(/[\r\n]+/g, '，')
    .replace(/\s{2,}/g, ' ')
    .replace(/([。！？!?])，+/g, '$1')
    .replace(/，{2,}/g, '，')
    .replace(/^，+|，+$/g, '')
    .trim()
    .slice(0, 260);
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

  // 1. 远程开机 (WOL) —— 受声纹分级保护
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

  // 8. 发送测试推送 / 读取 / 清空通知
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

  // 9.5 双向共享备忘写入（平板本地留存 + 自动同步至电脑 DeskMemory\memo.md 供 Muse 读取）
  const mMemo = text.match(/^(?:帮我|请|给我)?(?:记一下|记下来|记录一下|记到备忘录|备忘录记一下|写进备忘录|写进记忆|同步给muse记一下)(?:[：:，,\s]*)?(.+)$/i);
  if (mMemo && mMemo[1]) {
    const memoBody = mMemo[1].replace(/[，。！？、,.!?\s]+$/g, '').trim();
    if (memoBody.length >= 2) {
      const r = await ctx.executeAction('memory:' + memoBody);
      return {
        handled: true,
        route: 'fast-local',
        actions: ['memory:' + memoBody],
        reply: r.ok ? (r.reply || `好的，已记入共享记忆：${memoBody}。`) : ('记录备忘失败：' + (r.msg || '请稍后重试'))
      };
    }
  }

  // 10. 电脑端安全打开网页 / 站内搜索 / 白名单工具与软件 / 自定义快捷宏 —— 均受主人声纹保护
  // 10a. 站内搜索（如「去B站搜一下周杰伦」「百度搜天气」「谷歌搜Node.js」）
  const searchRules = [
    { re: /(?:去|在|打开|用)?(?:b站|哔哩哔哩|bilibili)\s*(?:里|上)?(?:搜一下|搜索一下|搜一搜|搜索|搜|找一下|查一下)\s*(.+)$/i, build: q => `https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}`, site: 'B 站' },
    { re: /(?:去|在|打开|用)?(?:百度)\s*(?:里|上)?(?:搜一下|搜索一下|搜一搜|搜索|搜|一下|查一下)\s*(.+)$/i, build: q => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`, site: '百度' },
    { re: /(?:去|在|打开|用)?(?:谷歌|google)\s*(?:里|上)?(?:搜一下|搜索一下|搜一搜|搜索|搜|查一下)\s*(.+)$/i, build: q => `https://www.google.com/search?q=${encodeURIComponent(q)}`, site: 'Google' },
    { re: /(?:去|在|打开|用)?(?:油管|youtube)\s*(?:里|上)?(?:搜一下|搜索一下|搜一搜|搜索|搜|找一下)\s*(.+)$/i, build: q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, site: 'YouTube' },
    { re: /(?:去|在|打开|用)?(?:github)\s*(?:里|上)?(?:搜一下|搜索一下|搜一搜|搜索|搜|找一下)\s*(.+)$/i, build: q => `https://github.com/search?q=${encodeURIComponent(q)}`, site: 'GitHub' }
  ];
  for (const rule of searchRules) {
    const ms = text.match(rule.re);
    if (ms && ms[1]) {
      const q = ms[1].replace(/[，。！？、,.!?\s]+$/g, '').trim();
      if (q) {
        return await runGuarded(`open-url:${rule.build(q)}`, `好的，已经在电脑上打开${rule.site}搜索「${q}」。`, '');
      }
    }
  }

  // 10b. 快捷截图口令
  if (/^(?:帮我|请|给电脑|电脑)?(?:截个图|截图|截一下图|打开截图|唤起截图)$/.test(clean)) {
    return await runGuarded('launch-app:snip', '好的，已在电脑唤起截图工具。', '');
  }

  // 10c. 触发已配置的自定义快捷宏（按按钮名称匹配）或常用安全网站/白名单系统应用
  const mOpen = clean.match(/^(?:帮我|请|给我)?(?:在电脑上|在主机上|让电脑|电脑)?(?:打开|开一下|启动|运行|执行|触发|进入|去|唤起)(?:一下|下)?(.+)$/);
  if (mOpen && mOpen[1]) {
    const rawTarget = mOpen[1].trim();
    const lowTarget = rawTarget.toLowerCase();

    const st = typeof ctx.getStatus === 'function' ? ctx.getStatus() : null;
    const customList = (st && st.uiConfig && Array.isArray(st.uiConfig.customActions)) ? st.uiConfig.customActions : [];
    const customHit = customList.find(a => a && String(a.label || '').trim().toLowerCase() === lowTarget);
    if (customHit) {
      return await runGuarded(`custom-action:${customHit.id}`, (r) => r.msg || `好的，已执行快捷宏「${customHit.label}」。`, '');
    }

    const siteEntry = FAST_PC_SITES[lowTarget] || FAST_PC_SITES[rawTarget];
    if (siteEntry) {
      return await runGuarded(`open-url:${siteEntry.url}`, `好的，已经在电脑浏览器为你打开${siteEntry.label}。`, '');
    }

    const appEntry = FAST_PC_APPS[lowTarget] || FAST_PC_APPS[rawTarget];
    if (appEntry) {
      return await runGuarded(`launch-app:${appEntry.alias}`, `好的，已在电脑为你打开${appEntry.label}。`, '');
    }
  }

  return null;
}

/**
 * 从 AI 回复中提取并执行 [[ACTION:...]] 控制标签（二次硬校验声纹权限）
 */
async function executeTaggedActions(aiText, ctx, speaker, policy) {
  const actions = [];
  const blockedActions = [];
  const re = /\[\[ACTION:([^\]]+)\]\]/gi;
  let m;
  while ((m = re.exec(String(aiText || ''))) !== null) {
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
  return { actions, blockedActions };
}

module.exports = {
  OWNER_ONLY_ACTIONS,
  TERMINAL_ACTIONS,
  ACTION_LABELS_ZH,
  normalizeSpeaker,
  checkActionPermission,
  sanitizeForSpeech,
  tryFastTrack,
  executeTaggedActions
};
