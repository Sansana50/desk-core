// =========================================================================
// Desk Core · 24h 持久化定时提醒 / 闹钟与中文自然语言时间解析模块 (src/reminders.js)
// =========================================================================

'use strict';

const fs = require('fs');

/**
 * 中文数字转阿拉伯整数（支持 0~99）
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
 * 格式化提醒时间为自然口语中文（如 "今天 22:30" / "明天 08:00" / "30 秒后"）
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
 *       "晚上10点半提醒我睡觉" / "明天早上8点15分提醒我开会" / "一小时二十分钟后提醒我关火"
 */
function parseReminderFromText(rawText, nowDate = new Date()) {
  const text = String(rawText || '').trim();
  if (!/(提醒|叫我|喊我|闹钟)/.test(text)) return null;
  if (/(取消|删除|清空|清除|查看|有什么|有哪些|看看|列表)/.test(text)) return null;

  const now = nowDate instanceof Date ? nowDate : new Date(nowDate);
  let triggerAt = 0;
  let content = '';
  const numPat = '(\\d{1,3}|[零〇一二两三四五六七八九十]{1,3})';

  // 1) 优先匹配绝对时间：[明天/后天][早上/上午/中午/下午/晚上/凌晨] H点[半/M分] 提醒我 XXX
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

  // 2) 相对时间：X小时Y分钟后 / 半小时后 / X分钟后 / X秒后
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
 * 解析 AI 输出的 [[ACTION:remind:...]] 时间参数（支持 +15m/+30s/+2h / HH:MM / YYYY-MM-DD HH:MM）
 */
function parseReminderActionSpec(specStr, nowMs = Date.now()) {
  const raw = String(specStr || '').trim();
  const sep = raw.indexOf('|');
  const timeSpec = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
  const text = (sep >= 0 ? raw.slice(sep + 1) : '定时提醒').trim() || '定时提醒';

  const mRel = timeSpec.match(/^\+?\s*(\d{1,5})\s*(s|sec|秒|m|min|分|h|hr|时|小时)$/i);
  if (mRel) {
    const n = parseInt(mRel[1], 10);
    const u = mRel[2].toLowerCase();
    const mul = (u.startsWith('h') || u === '时' || u === '小时') ? 3600000
      : ((u.startsWith('m') || u === '分') ? 60000 : 1000);
    return { triggerAt: nowMs + n * mul, text };
  }
  const mFull = timeSpec.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (mFull) {
    const d = new Date(
      parseInt(mFull[1], 10), parseInt(mFull[2], 10) - 1, parseInt(mFull[3], 10),
      parseInt(mFull[4], 10), parseInt(mFull[5], 10), parseInt(mFull[6] || '0', 10), 0
    );
    return { triggerAt: d.getTime(), text };
  }
  const mHm = timeSpec.match(/^(\d{1,2}):(\d{2})$/);
  if (mHm) {
    const h = parseInt(mHm[1], 10);
    const m = parseInt(mHm[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      const d = new Date(nowMs);
      d.setHours(h, m, 0, 0);
      if (d.getTime() <= nowMs + 3000) d.setDate(d.getDate() + 1);
      return { triggerAt: d.getTime(), text };
    }
  }
  return null;
}

/**
 * 创建持久化定时提醒存储与到点调度器
 */
function createReminderStore({ filePath, onDue, nowFn = () => Date.now() }) {
  function load() {
    try {
      if (filePath && fs.existsSync(filePath)) {
        const arr = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(arr)) {
          const cutoff = nowFn() - 24 * 3600 * 1000;
          return arr.filter(r => r && r.id && r.triggerAt && (!r.fired || r.triggerAt > cutoff)).slice(0, 60);
        }
      }
    } catch (_) {}
    return [];
  }

  let reminderList = load();

  function save() {
    const cutoff = nowFn() - 24 * 3600 * 1000;
    reminderList = reminderList.filter(r => r && (!r.fired || r.triggerAt > cutoff)).slice(0, 60);
    if (!filePath) return;
    try {
      fs.writeFileSync(filePath, JSON.stringify(reminderList, null, 2), 'utf8');
    } catch (_) {}
  }

  function getActive() {
    return reminderList
      .filter(r => !r.fired)
      .sort((a, b) => a.triggerAt - b.triggerAt);
  }

  function add({ text, triggerAt, source = 'voice' }) {
    const cleanText = String(text || '定时提醒').trim().slice(0, 80) || '定时提醒';
    const ts = Number(triggerAt);
    const now = nowFn();
    if (!Number.isFinite(ts) || ts < now + 2000) {
      return { ok: false, msg: '提醒时间必须在当前时间之后' };
    }
    const item = {
      id: 'rem-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      text: cleanText,
      triggerAt: Math.round(ts),
      createdAt: now,
      fired: false,
      source: String(source || 'voice').slice(0, 16)
    };
    reminderList.push(item);
    save();
    return { ok: true, item };
  }

  function deleteById(id) {
    const target = String(id || '').trim();
    const before = reminderList.length;
    reminderList = reminderList.filter(r => r.id !== target);
    if (reminderList.length !== before) {
      save();
      return { ok: true, removed: before - reminderList.length };
    }
    return { ok: false, removed: 0, msg: '未找到该提醒' };
  }

  function cancelByKeyword(kw) {
    const k = String(kw || '').trim().toLowerCase();
    const active = getActive();
    if (!active.length) return { ok: false, removed: 0, msg: '目前没有待触发的提醒哦。' };
    if (!k || k === 'all' || k === '全部' || k === '所有') {
      const count = active.length;
      reminderList = reminderList.filter(r => r.fired);
      save();
      return { ok: true, removed: count, msg: `已取消全部 ${count} 个定时提醒。` };
    }
    const matched = active.filter(r => r.text.toLowerCase().includes(k));
    if (!matched.length) return { ok: false, removed: 0, msg: `没有找到包含「${kw}」的提醒。` };
    const ids = new Set(matched.map(r => r.id));
    reminderList = reminderList.filter(r => !ids.has(r.id));
    save();
    return { ok: true, removed: matched.length, msg: `已取消 ${matched.length} 个关于「${matched[0].text}」的提醒。` };
  }

  function checkDue() {
    const now = nowFn();
    const firedNow = [];
    for (const rem of reminderList) {
      if (!rem.fired && now >= rem.triggerAt) {
        rem.fired = true;
        rem.firedAt = now;
        firedNow.push(rem);
        if (typeof onDue === 'function') {
          try { onDue(rem); } catch (_) {}
        }
      }
    }
    if (firedNow.length) save();
    return firedNow;
  }

  return {
    getActive,
    add,
    deleteById,
    cancelByKeyword,
    checkDue
  };
}

module.exports = {
  parseCnInt,
  parseMinutesFromText,
  formatReminderTimeZh,
  parseReminderFromText,
  parseReminderActionSpec,
  createReminderStore
};
