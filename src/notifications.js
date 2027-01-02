// =========================================================================
// Desk Core · 本地 24h 通知中心、PC 通知合并与便签持久化 (src/notifications.js)
// =========================================================================

'use strict';

const fs = require('fs');

function createNotificationManager({
  notifyFile,
  notesFile,
  extractOtpCode,
  writeJsonAtomicSync,
  isPcOnline = () => false,
  clearPcNotifications = () => Promise.resolve()
}) {
  let pcNotifications = [];
  let notifyStore = loadNotifyStore();

  function loadNotifyStore() {
    try {
      if (fs.existsSync(notifyFile)) {
        const obj = JSON.parse(fs.readFileSync(notifyFile, 'utf8'));
        return {
          clearedBefore: Number(obj.clearedBefore || 0),
          custom: Array.isArray(obj.custom) ? obj.custom.slice(0, 50) : []
        };
      }
    } catch (_) {}
    return { clearedBefore: 0, custom: [] };
  }

  function saveNotifyStore() {
    writeJsonAtomicSync(notifyFile, notifyStore);
  }

  function setPcNotifications(items) {
    pcNotifications = Array.isArray(items) ? items : [];
  }

  function clearAllNotifications() {
    notifyStore.clearedBefore = Date.now();
    notifyStore.custom = [];
    pcNotifications = [];
    saveNotifyStore();
    if (isPcOnline()) {
      Promise.resolve(clearPcNotifications()).catch(() => {});
    }
  }

  function addLocalNotification(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const source = String(p.source || p.app || p.from || 'Webhook').trim().slice(0, 20) || 'Webhook';
    const title = String(p.title || p.subject || source || '新通知').trim().slice(0, 120);
    const body = String(p.body || p.content || p.message || p.msg || p.text || '').trim().slice(0, 600);
    const lowSrc = (source + ' ' + title).toLowerCase();
    let tag = 'hook';
    if (lowSrc.includes('antigravity') || lowSrc.includes('claude') || lowSrc.includes('bot') || lowSrc.includes('ai')) tag = 'ai';
    else if (lowSrc.includes('手机') || lowSrc.includes('短信') || lowSrc.includes('sms') || lowSrc.includes('微信') || lowSrc.includes('phone')) tag = 'phone';
    else if (lowSrc.includes('esp32') || lowSrc.includes('中枢') || lowSrc.includes('wol')) tag = 'sys';

    const item = {
      id: 'core-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      source,
      tag,
      channel: 'Core',
      title,
      body,
      otp: extractOtpCode(title + ' ' + body),
      ts: Date.now()
    };
    notifyStore.custom.unshift(item);
    if (notifyStore.custom.length > 50) notifyStore.custom.length = 50;
    saveNotifyStore();
    return item;
  }

  function getMergedNotifications() {
    const combined = [...notifyStore.custom, ...pcNotifications]
      .filter(n => n && n.ts > notifyStore.clearedBefore)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const out = [];
    for (const n of combined) {
      const dup = out.find(x =>
        x.source === n.source && x.title === n.title && x.body === n.body && Math.abs((x.ts || 0) - (n.ts || 0)) < 5000
      );
      if (!dup) out.push(n);
      if (out.length >= 35) break;
    }
    return out;
  }

  function getClearedBefore() {
    return notifyStore.clearedBefore;
  }

  function readNotes() {
    try {
      if (fs.existsSync(notesFile)) return JSON.parse(fs.readFileSync(notesFile, 'utf8'));
    } catch (_) {}
    return { text: '', updatedAt: 0 };
  }

  function writeNotes(text) {
    const obj = { text: String(text || '').slice(0, 8000), updatedAt: Date.now() };
    writeJsonAtomicSync(notesFile, obj);
    return obj;
  }

  return {
    setPcNotifications,
    clearAllNotifications,
    addLocalNotification,
    getMergedNotifications,
    getClearedBefore,
    readNotes,
    writeNotes
  };
}

module.exports = { createNotificationManager };
