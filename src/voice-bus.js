// =========================================================================
// Desk Core · 统一语音事件总线、UI 指令环形队列与 MCP 提问状态机 (src/voice-bus.js)
// -------------------------------------------------------------------------
// 单点事实源设计（根治时序倒置与多路径漏发）：
//   1. settlePendingVoiceAsk() 为唯一结算出口：先写审计 + 广播 ask-settled，
//      再 resolve 调用方，最后才激活队列下一题 dispatchNextVoiceAsk()；
//      完整覆盖 knob_confirm / knob_reject / browser_confirm / browser_reject /
//      voice_reply / timeout / no_voice_client / caller_disconnected / canceled。
//   2. 提问拥有独立 voiceState = 'asking'（附带 ask 元数据），不再伪装成 'speaking'。
//   3. 支持 L1 浏览器审批承接：无 Android APK 但有在线 role=ui 客户端时仍可派发审批。
//   4. ui-cmd 使用容量 16 环形队列，支持断连重放（sinceId）与单槽兼容读取。
// =========================================================================

'use strict';

const crypto = require('crypto');
const { timingSafeTokenMatch } = require('./security');

function createVoiceBus({
  maxSseClients = 16,
  maxVoiceSseClients = 6,
  maxVoiceAskQueue = 8,
  maxUiCmdHistory = 16,
  maxQueueWaitMs = 180000,
  getComputeRouteInfo = () => ({ activeRoute: 'edge', labelZh: '边缘中枢' }),
  addLocalNotification = () => null,
  onVoiceCancelEndDuck = () => {},
  auditLog = null
} = {}) {
  const maxNonVoiceSseClients = Math.max(1, maxSseClients - maxVoiceSseClients);
  const voiceSseClients = new Map(); // res -> { role: 'ui' | 'voice' | 'other', connectedAt, cleanup }
  const pendingVoiceAsks = new Map(); // askId -> entry
  const voiceAskQueue = [];
  let activeVoiceAskId = null;

  // 以毫秒级基准初始化单调序列，既保证跨重启不碰撞又确保同毫秒严格单调递增
  let uiCmdSeq = Date.now() * 1000;
  let latestUiCommand = { id: 0, cmd: '', arg: null, ts: 0 };
  const uiCmdHistory = [];

  let voiceState = {
    state: 'idle',
    wakeWord: '',
    transcript: '',
    reply: '',
    computeSource: 'edge',
    speaker: null,
    ask: null,
    updatedAt: 0
  };
  let voiceAutoClearTimer = null;
  let voiceCancelSeq = 0;
  let lastUiSeenAt = 0;

  function getConnectedCountByRole(role) {
    let count = 0;
    for (const meta of voiceSseClients.values()) {
      if (meta && meta.role === role) count += 1;
    }
    return count;
  }

  function getConnectedVoiceClientCount() {
    return getConnectedCountByRole('voice');
  }

  function getConnectedUiClientCount() {
    return getConnectedCountByRole('ui');
  }

  function getNonVoiceSseClientCount() {
    let count = 0;
    for (const meta of voiceSseClients.values()) {
      if (!meta || meta.role !== 'voice') count += 1;
    }
    return count;
  }

  function getAskDeliveryTarget() {
    if (getConnectedVoiceClientCount() > 0) return 'voice';
    if (getConnectedUiClientCount() > 0) return 'browser';
    return 'none';
  }

  function broadcastSseRaw(eventName, dataObj, { onlyRole = '' } = {}) {
    if (!voiceSseClients.size) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const [clientRes, meta] of Array.from(voiceSseClients.entries())) {
      if (onlyRole && (!meta || meta.role !== onlyRole)) continue;
      try {
        clientRes.write(payload);
      } catch (_) {
        if (meta && typeof meta.cleanup === 'function') meta.cleanup();
        else voiceSseClients.delete(clientRes);
      }
    }
  }

  function closeAllSseClients() {
    let closedCount = 0;
    for (const [clientRes, meta] of Array.from(voiceSseClients.entries())) {
      closedCount += 1;
      try {
        if (meta && typeof meta.cleanup === 'function') {
          meta.cleanup();
        } else {
          voiceSseClients.delete(clientRes);
          if (!clientRes.writableEnded) clientRes.end();
        }
      } catch (_) {}
    }
    return closedCount;
  }

  function canAcceptSse(role) {
    if (voiceSseClients.size >= maxSseClients) return false;
    if (role === 'voice' && getConnectedVoiceClientCount() >= maxVoiceSseClients) return false;
    if (role !== 'voice' && getNonVoiceSseClientCount() >= maxNonVoiceSseClients) return false;
    return true;
  }

  function registerSseClient(res, role, cleanup) {
    if (role === 'ui') lastUiSeenAt = Date.now();
    voiceSseClients.set(res, { role, connectedAt: Date.now(), cleanup });
  }

  function unregisterSseClient(res) {
    voiceSseClients.delete(res);
  }

  function broadcastVoiceSse(vs) {
    broadcastSseRaw('voice', { voice: vs, compute: getComputeRouteInfo() });
  }

  function updateVoiceState(patch, { fromClient = false } = {}) {
    const validStates = new Set(['idle', 'listening', 'thinking', 'speaking', 'asking']);
    const nextState = validStates.has(patch.state) ? patch.state : 'idle';
    // 状态机严格隔离：存在活跃 MCP 审批/提问时拒绝外部客户端任何写入；且永远禁止外部客户端伪造 asking 状态或 ask 元数据
    if (fromClient && ((activeVoiceAskId && pendingVoiceAsks.has(activeVoiceAskId)) || nextState === 'asking')) {
      return { conflict: true, voice: voiceState };
    }
    const nextSpeaker = patch.speaker !== undefined
      ? patch.speaker
      : (nextState === 'idle' ? null : voiceState.speaker);
    const nextAsk = fromClient
      ? null
      : (patch.ask !== undefined ? patch.ask : (nextState === 'asking' ? voiceState.ask : null));
    voiceState = {
      state: nextState,
      wakeWord: String(patch.wakeWord !== undefined ? patch.wakeWord : (nextState === 'idle' ? '' : voiceState.wakeWord || '')).slice(0, 24),
      transcript: String(patch.transcript !== undefined ? patch.transcript : (nextState === 'idle' ? '' : voiceState.transcript)).slice(0, 240),
      reply: String(patch.reply !== undefined ? patch.reply : (nextState === 'idle' ? '' : voiceState.reply)).slice(0, 400),
      computeSource: String(patch.computeSource || getComputeRouteInfo().activeRoute).slice(0, 40),
      speaker: nextSpeaker,
      ask: nextAsk,
      updatedAt: Date.now()
    };
    broadcastVoiceSse(voiceState);
    clearTimeout(voiceAutoClearTimer);
    if (nextState !== 'idle') {
      const ttl = nextState === 'speaking' || nextState === 'asking' ? 95000 : 35000;
      voiceAutoClearTimer = setTimeout(() => {
        voiceState.state = 'idle';
        voiceState.speaker = null;
        voiceState.ask = null;
        voiceState.updatedAt = Date.now();
        broadcastVoiceSse(voiceState);
      }, ttl);
      if (typeof voiceAutoClearTimer.unref === 'function') voiceAutoClearTimer.unref();
    }
    return fromClient ? { conflict: false, voice: voiceState } : voiceState;
  }

  function dispatchUiCommand(cmd, arg) {
    uiCmdSeq += 1;
    const item = { id: uiCmdSeq, cmd: String(cmd || ''), arg: arg === undefined ? null : arg, ts: Date.now() };
    latestUiCommand = item;
    uiCmdHistory.push(item);
    if (uiCmdHistory.length > maxUiCmdHistory) {
      uiCmdHistory.splice(0, uiCmdHistory.length - maxUiCmdHistory);
    }
    broadcastSseRaw('ui-cmd', item);
    return item;
  }

  function getUiCommandsSince(lastId = 0, maxAgeMs = 30000) {
    const idNum = Number(lastId) || 0;
    const now = Date.now();
    return uiCmdHistory.filter(x => x.id > idNum && (now - x.ts) < maxAgeMs);
  }

  function getActiveAskSnapshot({ includeBrowserNonce = false, includeVoiceNonce = false } = {}) {
    if (!activeVoiceAskId || !pendingVoiceAsks.has(activeVoiceAskId)) return null;
    const entry = pendingVoiceAsks.get(activeVoiceAskId);
    if (!entry) return null;
    const snap = {
      askId: entry.askId,
      prompt: entry.prompt,
      kind: entry.kind,
      riskLevel: entry.riskLevel,
      source: entry.source,
      timeoutSec: entry.timeoutSec,
      deliveryTarget: entry.deliveryTarget,
      createdAt: entry.createdAt,
      activatedAt: entry.activatedAt,
      expiresAt: entry.expiresAt
    };
    if (includeBrowserNonce && entry.browserNonce) {
      snap.browserNonce = entry.browserNonce;
    }
    if (includeVoiceNonce && entry.voiceNonce) {
      snap.voiceNonce = entry.voiceNonce;
    }
    return snap;
  }

  function verifyBrowserAskNonce(askId, candidateNonce) {
    if (!askId || !candidateNonce) return false;
    const entry = pendingVoiceAsks.get(askId);
    if (!entry || !entry.browserNonce || askId !== activeVoiceAskId) return false;
    return timingSafeTokenMatch(String(candidateNonce).trim(), entry.browserNonce);
  }

  function verifyVoiceAskNonce(askId, candidateNonce) {
    if (!askId || !candidateNonce) return false;
    const entry = pendingVoiceAsks.get(askId);
    if (!entry || !entry.voiceNonce || askId !== activeVoiceAskId) return false;
    return timingSafeTokenMatch(String(candidateNonce).trim(), entry.voiceNonce);
  }

  function activateVoiceAskEntry(entry) {
    if (!entry || !pendingVoiceAsks.has(entry.askId)) return;
    if (entry.queueTimer) {
      clearTimeout(entry.queueTimer);
      entry.queueTimer = null;
    }
    const target = getAskDeliveryTarget();
    if (target === 'none') {
      const item = entry.fallbackNotify ? addLocalNotification({
        source: entry.source,
        title: `❓ ${entry.source} 语音提问（终端已离线）`,
        body: entry.prompt
      }) : null;
      activeVoiceAskId = entry.askId;
      settlePendingVoiceAsk(entry.askId, {
        ok: true,
        askId: entry.askId,
        answered: false,
        text: '',
        reason: 'no_voice_client',
        voiceClients: 0,
        uiClients: 0,
        fallbackNotified: !!item,
        speaker: null,
        msg: item ? '排队期间终端已离线，已自动降级为桌面通知卡片' : '排队期间终端已离线'
      });
      return;
    }

    activeVoiceAskId = entry.askId;
    entry.active = true;
    entry.deliveryTarget = target;
    entry.activatedAt = Date.now();
    entry.expiresAt = entry.activatedAt + entry.waitMs;
    entry.browserNonce = crypto.randomBytes(18).toString('hex');
    entry.voiceNonce = crypto.randomBytes(18).toString('hex');
    entry.payload = {
      ...entry.payload,
      deliveryTarget: target,
      activatedAt: entry.activatedAt,
      expiresAt: entry.expiresAt
    };

    entry.timer = setTimeout(() => {
      settlePendingVoiceAsk(entry.askId, {
        ok: true,
        askId: entry.askId,
        answered: false,
        text: '',
        reason: 'timeout',
        speaker: null
      });
    }, entry.waitMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();

    // 按角色隔离一次性能力令牌：browserNonce 仅给 role=ui，voiceNonce 仅给 role=voice，绝不向 ESP32/other 泄漏
    broadcastSseRaw('ask', { ...entry.payload, browserNonce: entry.browserNonce }, { onlyRole: 'ui' });
    broadcastSseRaw('ask', { ...entry.payload, voiceNonce: entry.voiceNonce }, { onlyRole: 'voice' });
    broadcastSseRaw('ask', entry.payload, { onlyRole: 'other' });
    updateVoiceState({
      state: 'asking',
      wakeWord: entry.wakeWord,
      transcript: entry.source,
      reply: entry.prompt,
      computeSource: 'mcp',
      ask: getActiveAskSnapshot()
    });
  }

  function dispatchNextVoiceAsk() {
    if (activeVoiceAskId && pendingVoiceAsks.has(activeVoiceAskId)) return false;
    activeVoiceAskId = null;
    while (voiceAskQueue.length > 0) {
      const nextId = voiceAskQueue.shift();
      const nextEntry = pendingVoiceAsks.get(nextId);
      if (nextEntry) {
        activateVoiceAskEntry(nextEntry);
        return true;
      }
    }
    return false;
  }

  // 唯一结算出口：严格遵循「清理 → 审计 → 先广播 ask-settled → resolve → 派发下一题 / 回 idle」
  function settlePendingVoiceAsk(askId, result, { suppressIdleUpdate = false } = {}) {
    const entry = pendingVoiceAsks.get(askId);
    if (!entry) return false;
    pendingVoiceAsks.delete(askId);
    const qIdx = voiceAskQueue.indexOf(askId);
    if (qIdx >= 0) voiceAskQueue.splice(qIdx, 1);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.queueTimer) {
      clearTimeout(entry.queueTimer);
      entry.queueTimer = null;
    }
    const wasActive = activeVoiceAskId === askId;
    if (wasActive) activeVoiceAskId = null;

    const settledPayload = {
      askId,
      kind: entry.kind,
      riskLevel: entry.riskLevel,
      reason: String((result && result.reason) || 'settled'),
      answered: !!(result && result.answered),
      approved: typeof (result && result.approved) === 'boolean' ? result.approved : undefined,
      inputMethod: (result && result.inputMethod) || undefined,
      ts: Date.now()
    };

    if (auditLog && typeof auditLog.append === 'function') {
      auditLog.append({
        type: 'mcp_ask',
        askId,
        kind: entry.kind,
        riskLevel: entry.riskLevel,
        source: entry.source,
        prompt: entry.prompt,
        answered: settledPayload.answered,
        approved: settledPayload.approved,
        inputMethod: settledPayload.inputMethod,
        reason: settledPayload.reason,
        speaker: result && result.speaker
      });
    }

    // 关键顺序保证：先向全部端广播上一题 ask-settled，再 resolve，最后激活下一题，彻底杜绝时序倒置
    broadcastSseRaw('ask-settled', settledPayload);

    try { entry.resolve(result); } catch (_) {}

    if (wasActive) {
      const nextDispatched = dispatchNextVoiceAsk();
      if (!nextDispatched && !suppressIdleUpdate) {
        updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null, ask: null });
      }
    }
    return true;
  }

  function cancelAllPendingVoiceAsks(reason = 'canceled') {
    const ids = Array.from(pendingVoiceAsks.keys());
    voiceAskQueue.length = 0;
    for (const askId of ids) {
      settlePendingVoiceAsk(askId, {
        ok: true,
        askId,
        answered: false,
        text: '',
        reason,
        speaker: null
      }, { suppressIdleUpdate: true });
    }
    activeVoiceAskId = null;
  }

  function broadcastVoiceCancel(reason) {
    voiceCancelSeq += 1;
    const r = String(reason || 'user');
    broadcastSseRaw('cancel', { seq: voiceCancelSeq, reason: r, ts: Date.now() });
    cancelAllPendingVoiceAsks('canceled');
    updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null, ask: null });
    Promise.resolve(onVoiceCancelEndDuck('cancel')).catch(() => {});
    return voiceCancelSeq;
  }

  function broadcastReminderSse(rem) {
    const spoken = `主人，提醒时间到啦：${rem.text}。`;
    broadcastSseRaw('reminder', { id: rem.id, text: rem.text, spoken, triggerAt: rem.triggerAt, ts: Date.now() });
  }

  function enqueueVoiceAsk({
    prompt,
    kind = 'open',
    riskLevel = 'low',
    timeoutSec = 20,
    source = 'MCP',
    wakeWord = '',
    wakeScreen = true,
    fallbackNotify = true,
    securitySnapshot = null
  }) {
    const deliveryTarget = getAskDeliveryTarget();
    const voiceClients = getConnectedVoiceClientCount();
    const uiClients = getConnectedUiClientCount();

    if (deliveryTarget === 'none') {
      const item = fallbackNotify ? addLocalNotification({
        source,
        title: `❓ ${source} 语音提问（终端离线）`,
        body: prompt
      }) : null;
      return {
        immediate: {
          ok: true,
          answered: false,
          text: '',
          reason: 'no_voice_client',
          voiceClients: 0,
          uiClients: 0,
          fallbackNotified: !!item,
          msg: item ? '当前无在线 Desk Voice 或桌面浏览器终端，已将问题推送为桌面通知卡片' : '当前无在线 Desk Voice 或桌面浏览器终端'
        }
      };
    }

    if (pendingVoiceAsks.size >= maxVoiceAskQueue) {
      return {
        queueFull: true,
        voiceClients,
        uiClients
      };
    }

    const askId = 'ask-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const normKind = String(kind || 'open').trim().toLowerCase() === 'confirm' ? 'confirm' : 'open';
    const normRisk = String(riskLevel || 'low').trim().toLowerCase() === 'high' ? 'high' : 'low';
    const normTimeout = Math.max(5, Math.min(60, parseInt(timeoutSec, 10) || 20));
    const normWakeWord = String(wakeWord || `🎙️ ${source}`).trim().slice(0, 24);
    const waitMs = (normTimeout + 20) * 1000;
    const payload = {
      askId,
      prompt,
      kind: normKind,
      riskLevel: normRisk,
      timeoutSec: normTimeout,
      source,
      wakeWord: normWakeWord,
      wakeScreen: wakeScreen !== false,
      deliveryTarget,
      ts: Date.now()
    };
    const queued = !!(activeVoiceAskId && pendingVoiceAsks.has(activeVoiceAskId));

    const replyPromise = new Promise((resolve) => {
      const entry = {
        askId,
        prompt,
        kind: normKind,
        riskLevel: normRisk,
        source,
        wakeWord: normWakeWord,
        timeoutSec: normTimeout,
        waitMs,
        fallbackNotify: fallbackNotify !== false,
        securitySnapshot: securitySnapshot && typeof securitySnapshot === 'object' ? { ...securitySnapshot } : null,
        deliveryTarget,
        browserNonce: '',
        voiceNonce: '',
        payload,
        active: false,
        createdAt: Date.now(),
        activatedAt: 0,
        expiresAt: 0,
        resolve,
        timer: null,
        queueTimer: null
      };
      pendingVoiceAsks.set(askId, entry);
      if (queued) {
        voiceAskQueue.push(askId);
        // 排队项最大驻留保护（防 wait:false 或慢队列永久滞留）
        entry.queueTimer = setTimeout(() => {
          settlePendingVoiceAsk(askId, {
            ok: true,
            askId,
            answered: false,
            text: '',
            reason: 'queue_timeout',
            speaker: null
          });
        }, maxQueueWaitMs);
        if (typeof entry.queueTimer.unref === 'function') entry.queueTimer.unref();
      } else {
        activateVoiceAskEntry(entry);
      }
    });

    return {
      askId,
      queued,
      deliveryTarget,
      voiceClients,
      uiClients,
      timeoutSec: normTimeout,
      replyPromise
    };
  }

  function listPendingAsks() {
    return Array.from(pendingVoiceAsks.values()).map(x => ({
      askId: x.askId,
      prompt: x.prompt,
      kind: x.kind || 'open',
      riskLevel: x.riskLevel || 'low',
      source: x.source,
      deliveryTarget: x.deliveryTarget || 'voice',
      active: x.askId === activeVoiceAskId,
      createdAt: x.createdAt,
      expiresAt: x.expiresAt || 0
    }));
  }

  return {
    getConnectedVoiceClientCount,
    getConnectedUiClientCount,
    getNonVoiceSseClientCount,
    getAskDeliveryTarget,
    canAcceptSse,
    registerSseClient,
    unregisterSseClient,
    broadcastSseRaw,
    closeAllSseClients,
    updateVoiceState,
    getVoiceState: () => voiceState,
    getVoiceCancelSeq: () => voiceCancelSeq,
    markUiSeen: () => { lastUiSeenAt = Date.now(); },
    getLastUiSeenAt: () => lastUiSeenAt,
    dispatchUiCommand,
    getLatestUiCommand: () => latestUiCommand,
    getUiCommandsSince,
    enqueueVoiceAsk,
    settlePendingVoiceAsk,
    cancelAllPendingVoiceAsks,
    broadcastVoiceCancel,
    broadcastReminderSse,
    getActiveVoiceAskId: () => activeVoiceAskId,
    getPendingVoiceAsk: (id) => pendingVoiceAsks.get(id) || null,
    hasPendingVoiceAsk: (id) => pendingVoiceAsks.has(id),
    getActiveAskSnapshot,
    verifyBrowserAskNonce,
    verifyVoiceAskNonce,
    listPendingAsks
  };
}

module.exports = { createVoiceBus };
