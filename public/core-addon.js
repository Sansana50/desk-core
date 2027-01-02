// =========================================================================
// Desk Core · 独立中枢壳前端扩展逻辑 (core-addon.js)
// 职责：顶部算力坞状态胶囊、PC 离线自治 WOL 座舱切换、AI 语音浮窗 HUD、中枢节点配置
// =========================================================================

'use strict';

(function () {
  let latestCore = null;
  let prevPcOnline = null;
  let lastHandledUiCmdId = 0;
  let uiCmdBootstrapped = false;
  let prevVoiceTranscript = '';
  let prevVoiceReply = '';
  let prevFollowUpStamp = 0;
  let seenReminderIds = new Set();
  let remindersFirstRender = true;
  let lastRemindersSig = '';
  let localCancelGuardUntil = 0;
  let localCancelTs = 0;

  function getFetcher() {
    return typeof apiFetch === 'function' ? apiFetch : fetch;
  }

  function executeUiCommandPayload(cmdObj) {
    if (!cmdObj || !cmdObj.id || cmdObj.id === lastHandledUiCmdId) return;
    lastHandledUiCmdId = cmdObj.id;
    if (Date.now() - (cmdObj.ts || 0) >= 30000) return;
    if (cmdObj.cmd === 'start-pomo' && typeof setPomoPreset === 'function' && typeof togglePomo === 'function') {
      if (typeof exitStandby === 'function') exitStandby();
      setPomoPreset(Number(cmdObj.arg) || 25);
      togglePomo();
    } else if ((cmdObj.cmd === 'wake-standby' || cmdObj.cmd === 'wake') && typeof exitStandby === 'function') {
      exitStandby();
    } else if (cmdObj.cmd === 'enter-standby' && typeof enterStandby === 'function') {
      enterStandby();
    }
  }

  function el(id) { return document.getElementById(id); }

  function popTextAnim(node) {
    if (!node) return;
    node.classList.remove('voice-txt-pop');
    void node.offsetWidth;
    node.classList.add('voice-txt-pop');
  }

  function renderVoiceHud(voice, compute, fromPoll) {
    const hud = el('voiceHud');
    const aura = el('voiceAura');
    const fuBar = el('voiceFuBar');
    if (!hud) return;
    const st = (voice && voice.state) || 'idle';
    // 防止用户刚点「退出」后，在途的旧 /api/status 轮询把旧状态重新顶出来
    if (fromPoll && st !== 'idle') {
      const updAt = Number((voice && voice.updatedAt) || 0);
      if (Date.now() < localCancelGuardUntil && (!updAt || updAt <= localCancelTs + 400)) {
        return;
      }
    }
    const allStates = ['state-listening', 'state-thinking', 'state-speaking', 'state-asking', 'state-followup', 'state-reminder'];
    if (st === 'idle') {
      hud.classList.remove('show', ...allStates);
      if (aura) aura.classList.remove('show', ...allStates);
      if (fuBar) fuBar.classList.remove('counting');
      prevVoiceTranscript = '';
      prevVoiceReply = '';
      prevFollowUpStamp = 0;
      return;
    }

    const wakeStr = String(voice.wakeWord || '');
    const isFollowUp = st === 'listening' && (wakeStr.includes('追问') || voice.mode === 'followup');
    const isReminder = voice.computeSource === 'reminder' || wakeStr.includes('提醒');
    const visualState = isReminder ? 'reminder' : (isFollowUp ? 'followup' : st);
    // 当存在独立审批浮卡处于 asking 状态时，不再用普通语音 HUD 叠挡审批卡
    if (st === 'asking' && voice.ask && voice.ask.askId) {
      renderAskApprovalCard(voice.ask);
      hud.classList.remove('show', ...allStates);
      if (aura) {
        aura.classList.remove(...allStates);
        aura.classList.add('show', 'state-reminder');
      }
      return;
    }

    hud.classList.remove(...allStates);
    hud.classList.add('show', 'state-' + visualState);
    if (aura) {
      aura.classList.remove(...allStates);
      aura.classList.add('show', 'state-' + visualState);
    }

    // 连续追问底部 60 FPS GPU 激光倒计时条
    if (fuBar) {
      if (isFollowUp) {
        const fuSec = (latestCore && latestCore.voicePrefs && Number(latestCore.voicePrefs.followUpSec)) || 5;
        const stamp = Number(voice.updatedAt || 0) || Date.now();
        if (stamp !== prevFollowUpStamp) {
          prevFollowUpStamp = stamp;
          fuBar.style.setProperty('--fu-dur', `${fuSec}s`);
          fuBar.classList.remove('counting');
          void fuBar.offsetWidth;
          fuBar.classList.add('counting');
        }
      } else {
        fuBar.classList.remove('counting');
        prevFollowUpStamp = 0;
      }
    }

    const stateLabels = {
      listening: '🎙️ 正在聆听',
      followup: '💬 免唤醒追问中',
      thinking: '🧠 思考与调度中',
      speaking: '🔊 语音回复',
      asking: '❓ 等待审批/回复',
      reminder: '⏰ 定时提醒到点'
    };
    const wakeTxt = wakeStr && !isFollowUp && !isReminder ? `「${wakeStr}」· ` : '';
    el('voiceHudState').textContent = wakeTxt + (stateLabels[visualState] || st);
    const spkEl = el('voiceHudSpeaker');
    if (spkEl) {
      const spk = voice.speaker;
      if (spk && spk.provided && spk.enrolledCount > 0) {
        const pct = Math.round((spk.score || 0) * 100);
        spkEl.style.display = 'inline-flex';
        spkEl.classList.remove('owner', 'member', 'guest');
        if (spk.isOwner) {
          spkEl.classList.add('owner');
          spkEl.textContent = `🛡️ ${spk.name || '主人'} ${pct}%`;
        } else if (spk.verified) {
          spkEl.classList.add('member');
          spkEl.textContent = `👤 ${spk.name || '成员'} ${pct}%`;
        } else {
          spkEl.classList.add('guest');
          spkEl.textContent = `🫧 访客`;
        }
      } else {
        spkEl.style.display = 'none';
      }
    }
    el('voiceHudRoute').textContent = voice.computeSource || (compute && compute.labelZh) || '中枢路由';
    const nextTrans = voice.transcript || '';
    const nextReply = voice.reply || '';
    const transEl = el('voiceHudTranscript');
    const replyEl = el('voiceHudReply');
    if (transEl && nextTrans !== prevVoiceTranscript) {
      transEl.textContent = nextTrans;
      if (nextTrans) popTextAnim(transEl);
      prevVoiceTranscript = nextTrans;
    }
    if (replyEl && nextReply !== prevVoiceReply) {
      replyEl.textContent = nextReply;
      replyEl.style.display = nextReply ? '' : 'none';
      if (nextReply) popTextAnim(replyEl);
      prevVoiceReply = nextReply;
    } else if (replyEl) {
      replyEl.style.display = nextReply ? '' : 'none';
    }
  }

  function setAutonomousBar(id, pct) {
    if (typeof window.setBarProgress === 'function') {
      window.setBarProgress(id, pct);
    } else if (el(id)) {
      const clamped = Math.min(100, Math.max(0, Number(pct) || 0));
      el(id).style.transform = `scaleX(${(clamped / 100).toFixed(4)})`;
      el(id).style.opacity = clamped <= 0.15 ? '0' : '1';
    }
  }

  function renderAutonomousDock(d, core) {
    const wolTitle = el('wolCardTitle');
    const wolSub = el('wolCardSub');
    const wolBtn = el('wolWakeBtn');
    const wolTxt = el('wolWakeTxt');
    const pcName = core.pcName || '主力台式机';

    if (core.waking) {
      if (wolTitle) wolTitle.textContent = `正在唤醒 ${pcName}…`;
      if (wolSub) wolSub.textContent = `魔术包已发往 ${core.pcMac || '--'}，开机上线后自动挂载算力坞`;
      if (wolTxt) wolTxt.textContent = '等待上线…';
      else if (wolBtn) wolBtn.textContent = '等待上线…';
      if (wolBtn) wolBtn.classList.add('waking');
    } else {
      if (wolTitle) wolTitle.textContent = `平板独立自治中`;
      if (wolSub) wolSub.textContent = `${pcName} 休眠中 · 天气 / 通知 / 番茄钟 24h 在线`;
      if (wolTxt) wolTxt.textContent = '一键开机';
      else if (wolBtn) wolBtn.textContent = '一键开机';
      if (wolBtn) wolBtn.classList.remove('waking');
    }

    // 用实时自治数据填充右侧 4 格仪表（绝不留空白 --）
    const primarySensor = core.sensors && core.sensors.primary;
    const weather = d.weather;
    const edge = core.edge || {};
    const compute = core.compute || {};

    // Tile 1: 室内温度（优先 ESP32 传感器，否则展示本地天气温度）
    const t1Val = primarySensor && primarySensor.tempC != null
      ? `${primarySensor.tempC}°`
      : (weather && weather.tempC != null ? `${weather.tempC}°` : '--°');
    const t1Pct = primarySensor && primarySensor.tempC != null
      ? Math.max(0, Math.min(100, Math.round((primarySensor.tempC / 40) * 100)))
      : (weather && weather.tempC != null ? Math.max(0, Math.min(100, Math.round(((weather.tempC + 10) / 50) * 100))) : 25);
    const tile1K = document.querySelector('#tileCpu .hw-k');
    if (tile1K) tile1K.textContent = primarySensor && primarySensor.online ? '室内' : '环境';
    if (el('cpuVal')) el('cpuVal').textContent = t1Val;
    setAutonomousBar('cpuBar', t1Pct);
    if (el('cpuSub')) el('cpuSub').textContent = primarySensor && primarySensor.online
      ? (primarySensor.label || 'ESP32')
      : (weather ? `${weather.city || '本地'} ${weather.text || ''}` : '独立待机');

    // Tile 2: 湿度 / 人体感知
    const humVal = primarySensor && primarySensor.humidity != null
      ? primarySensor.humidity
      : (weather && weather.humidity != null ? weather.humidity : null);
    if (el('gpuLabel')) el('gpuLabel').textContent = primarySensor && primarySensor.online ? '室湿' : '湿度';
    if (el('gpuTemp')) el('gpuTemp').textContent = humVal != null ? `${humVal}%` : '--%';
    setAutonomousBar('gpuBar', humVal != null ? humVal : 0);
    if (el('gpuSub')) {
      if (primarySensor && primarySensor.presence !== null) {
        el('gpuSub').textContent = primarySensor.presence ? '🟢 桌前有人' : '🌙 暂离模式';
      } else {
        el('gpuSub').textContent = weather && weather.feelsC != null ? `体感 ${weather.feelsC}°` : 'ESP32 待接入';
      }
    }

    // Tile 3: 本机中枢内存（Mi Pad 4 Termux）
    const ramK = document.querySelector('#tileRam .hw-k');
    if (ramK) ramK.textContent = '中枢';
    const eMemPct = edge.memPercent || 0;
    if (el('ramVal')) el('ramVal').textContent = eMemPct + '%';
    setAutonomousBar('ramBar', eMemPct);
    if (el('ramSub')) el('ramSub').textContent = `${edge.memUsedGB || 0}/${edge.memTotalGB || 0}G`;

    // Tile 4: AI 算力路由状态
    if (el('diskLabel')) el('diskLabel').textContent = '算力';
    if (el('diskVal')) el('diskVal').textContent = compute.cloudConfigured ? '云端' : '边缘';
    setAutonomousBar('diskBar', compute.cloudConfigured ? 68 : 35);
    if (el('diskSub')) el('diskSub').textContent = compute.labelZh || '独立自治';
  }

  function restorePcTileLabels() {
    const tile1K = document.querySelector('#tileCpu .hw-k');
    if (tile1K) tile1K.textContent = 'CPU';
    const ramK = document.querySelector('#tileRam .hw-k');
    if (ramK) ramK.textContent = (typeof activeLang !== 'undefined' && activeLang === 'en') ? 'RAM' : '内存';
  }

  function renderCoreModal(core) {
    if (!core) return;
    const edge = core.edge || {};
    const compute = core.compute || {};

    if (el('cmEdgeVal')) el('cmEdgeVal').textContent = `${edge.platform || 'linux'} (${edge.arch || 'arm64'}) · ${edge.nodeVersion || ''}`;
    if (el('cmEdgeSub')) el('cmEdgeSub').textContent = `局域网: http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/ · 内存 ${edge.memUsedGB}/${edge.memTotalGB}G (${edge.memPercent}%)`;

    if (el('cmPcVal')) {
      el('cmPcVal').textContent = core.pcOnline
        ? `🟢 已热挂载 (${core.pcLatencyMs != null ? core.pcLatencyMs + 'ms' : '在线'})`
        : (core.waking ? '⚡ 魔术包已发 · 等待开机…' : '💤 休眠 / 离线');
    }
    if (el('cmPcSub')) el('cmPcSub').textContent = `${core.pcName || 'PC'} · ${core.pcBaseUrl || '--'} · MAC ${core.pcMac || '--'}`;

    if (el('cmComputeVal')) el('cmComputeVal').textContent = compute.labelZh || '边缘自治';
    if (el('cmComputeSub')) {
      el('cmComputeSub').textContent = core.pcOnline
        ? (compute.pcAiServiceOnline ? '主机本地 AI 推理端口在线，优先零费用卸载' : '主机硬件/音乐/遥控已挂载，本地 AI 端口待启动')
        : (compute.cloudConfigured ? '主机休眠，AI 请求自动回退至云端 API' : '主机休眠，纯本地自治运行（可配置云端 AI 兜底）');
    }

    const sensors = (core.sensors && core.sensors.list) || [];
    const exts = core.extensions || {};
    const voiceOn = exts.voice !== false;
    const esp32On = exts.esp32 !== false;

    if (el('extDot_voice')) {
      el('extDot_voice').className = 'ext-status-dot ' + (voiceOn ? 'on' : '');
    }
    if (el('extState_voice')) {
      el('extState_voice').textContent = voiceOn ? (compute.labelZh || '已启用') : '已静默停用';
    }
    if (el('extDot_esp32')) {
      el('extDot_esp32').className = 'ext-status-dot ' + (!esp32On ? '' : (sensors.length ? 'on' : 'warn'));
    }
    if (el('extState_esp32')) {
      el('extState_esp32').textContent = !esp32On ? '已停用' : (sensors.length ? `${sensors.length} 个节点在线` : '等待传感器接入');
    }

    if (el('cmSensorVal')) el('cmSensorVal').textContent = !esp32On ? 'ESP32 拓展已停用' : (sensors.length ? `${sensors.length} 个硬件节点` : '等待 ESP32-S3 接入');
    if (el('cmSensorSub')) {
      el('cmSensorSub').textContent = !esp32On
        ? '开启右上角开关后自动接收雷达与温湿度上报'
        : (sensors.length
          ? sensors.map(s => `${s.label}: ${s.tempC != null ? s.tempC + '°C' : ''} ${s.humidity != null ? s.humidity + '%' : ''} (${s.online ? '在线' : '离线'})`).join(' | ')
          : `接口已就绪：POST http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/sensor/report`);
    }
    if (el('cmNotifyEndpoint')) {
      el('cmNotifyEndpoint').textContent = `http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/notify`;
    }
    if (el('cmVoiceEndpoint')) {
      el('cmVoiceEndpoint').textContent = `http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/voice/state`;
    }
    if (el('coreLifeMemDesc')) {
      const lm = core.lifeMemory;
      if (exts.lifeMemory === false) {
        el('coreLifeMemDesc').textContent = '共享生活记忆拓展已停用（开启后自动同步 Documents\\DeskMemory 并注入小七上下文）';
      } else if (lm && (lm.fileCount > 0 || lm.museCount > 0)) {
        const names = (lm.files || []).map(f => f.name).join('、') || '暂无文件';
        const pend = lm.pendingCount > 0 ? ` · 待回写 ${lm.pendingCount} 条` : '';
        const museTxt = lm.museCount > 0 ? ` · Muse 动态 ${lm.museCount} 条` : '';
        el('coreLifeMemDesc').textContent = `已缓存 ${lm.fileCount} 份记忆（${names}）${museTxt}${pend}`;
      } else {
        el('coreLifeMemDesc').textContent = '在电脑 Documents\\DeskMemory 写入课表/备忘后自动同步（24h 离线可读）';
      }
    }
    if (el('coreMiHealthDesc')) {
      const mh = core.miHealth;
      if (exts.miHealth === false) {
        el('coreMiHealthDesc').textContent = '小米手环健康拓展已停用（已缓存数据保留于本地，开启后恢复同步与小七问答）';
      } else if (mh && mh.hasData) {
        const parts = [];
        if (mh.steps > 0) parts.push(`今日 ${mh.steps} 步`);
        if (mh.sleepText) parts.push(`睡眠 ${mh.sleepText}${mh.sleepScore ? '(' + mh.sleepScore + '分)' : ''}`);
        if (mh.heartLatest != null) parts.push(`心率 ${mh.heartLatest} bpm`);
        else if (mh.heartResting != null) parts.push(`静息 ${mh.heartResting} bpm`);
        if (mh.spo2Latest != null) parts.push(`血氧 ${mh.spo2Latest}%`);
        if (!parts.length && mh.totalRows > 0) parts.push(`已归档 ${mh.totalRows} 条历史记录`);
        if (mh.syncing) parts.push('后台回填中…');
        el('coreMiHealthDesc').textContent = parts.join(' · ');
      } else if (mh && mh.available) {
        el('coreMiHealthDesc').textContent = mh.connected ? 'Mi Health Pro 已连接，正在回填历史数据…' : 'Mi Health Pro 已就绪，请在电脑端扫码登录小米账号';
      } else {
        el('coreMiHealthDesc').textContent = '电脑启动 Mi Health Pro (:8000) 后自动同步步数、睡眠与心率';
      }
    }
  }

  window.syncMiHealthNow = async function () {
    const btn = el('btnSyncMiHealth');
    if (btn) btn.textContent = '⏳ 同步中…';
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/mi-health/sync', { method: 'POST' });
      const d = await res.json();
      if (typeof showToast === 'function') showToast(d.msg || (d.ok ? '手环健康数据已同步' : '同步失败'));
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 250);
    } catch (_) {
      if (typeof showToast === 'function') showToast('同步手环健康数据失败');
    } finally {
      if (btn) btn.textContent = '🔄 同步健康';
    }
  };

  window.syncLifeMemoryNow = async function () {
    const btn = el('btnSyncLifeMem');
    if (btn) btn.textContent = '⏳ 同步中…';
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/life-memory/sync', { method: 'POST' });
      const d = await res.json();
      if (typeof showToast === 'function') showToast(d.msg || (d.ok ? '共享记忆同步完成' : '同步失败'));
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 200);
    } catch (_) {
      if (typeof showToast === 'function') showToast('同步共享记忆失败');
    } finally {
      if (btn) btn.textContent = '🔄 立即同步';
    }
  };

  // 主状态钩子：由 app.js 的 renderStatusPayload() 每次轮询后调用
  window.onCoreStatusUpdate = function (d) {
    if (!d || !d.core || !d.core.isCore) return;
    const core = d.core;
    latestCore = core;
    if (core.activeAsk && core.activeAsk.askId) {
      renderAskApprovalCard(core.activeAsk);
    } else if (activeBrowserAsk && (!core.activeAsk || core.activeAsk.askId !== activeBrowserAsk.askId)) {
      hideAskApprovalCard();
    }

    // 顶部中枢胶囊
    const pill = el('btnCorePill');
    const txt = el('corePillTxt');
    if (pill && txt) {
      pill.style.display = 'inline-flex';
      pill.classList.remove('docked', 'autonomous', 'waking');
      if (core.pcOnline) {
        pill.classList.add('docked');
        const gRaw = core.compute && core.compute.gpuName ? core.compute.gpuName : '';
        const gNum = gRaw.match(/\b(RTX|GTX|RX|Arc)\s*([0-9A-Za-z]+)/i);
        const gShort = gNum ? gNum[2] : '算力坞';
        txt.textContent = `${gShort} 已挂载`;
      } else if (core.waking) {
        pill.classList.add('waking');
        txt.textContent = '⚡ 唤醒主机中…';
      } else {
        pill.classList.add('autonomous');
        txt.textContent = '独立自治';
      }
    }

    // 检测状态切换并弹出友好提示 + 胶囊微弹动效
    if (prevPcOnline === false && core.pcOnline === true) {
      if (pill) { pill.classList.remove('pill-morph'); void pill.offsetWidth; pill.classList.add('pill-morph'); }
      if (typeof showToast === 'function') showToast(`🚀 主机 ${core.pcName} 已上线，算力坞热挂载完成！`);
    } else if (prevPcOnline === true && core.pcOnline === false) {
      if (pill) { pill.classList.remove('pill-morph'); void pill.offsetWidth; pill.classList.add('pill-morph'); }
      if (typeof showToast === 'function') showToast(`🫧 主机已离线，平板已无缝切回独立自治模式`);
    }
    prevPcOnline = core.pcOnline;

    // 底部座舱形态切换
    document.body.classList.toggle('core-autonomous', !core.pcOnline);
    if (!core.pcOnline) {
      renderAutonomousDock(d, core);
    } else {
      restorePcTileLabels();
    }

    // 语音浮窗（若 AI 语音拓展已关闭则强制彻底静默隐藏）+ 中枢弹窗同步 + 定时提醒列表 + UI 指令
    const voiceEnabled = !(core.extensions && core.extensions.voice === false);
    renderVoiceHud(voiceEnabled ? core.voice : { state: 'idle' }, core.compute, true);
    renderCoreModal(core);
    renderRemindersList(core.reminders || []);
    if (el('btnClearMemory') && core.memory) {
      el('btnClearMemory').textContent = core.memory.turns > 0
        ? `🧹 清空记忆 (${core.memory.turns}轮)`
        : '🧹 清空记忆';
    }
    if (!uiCmdBootstrapped) {
      uiCmdBootstrapped = true;
      lastHandledUiCmdId = (core.uiCommand && core.uiCommand.id) ? core.uiCommand.id : 0;
    } else if (core.uiCommand && core.uiCommand.id && core.uiCommand.id !== lastHandledUiCmdId) {
      executeUiCommandPayload(core.uiCommand);
    }
  };

  function fmtRemClock(ts) {
    const d = new Date(ts);
    const now = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  function fmtRemRemain(ts) {
    const sec = Math.max(0, Math.round((ts - Date.now()) / 1000));
    if (sec < 60) return `${sec}秒`;
    const mins = Math.round(sec / 60);
    if (mins < 60) return `${mins}分`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}时${m}分` : `${h}小时`;
  }

  function escRem(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderRemindersList(items) {
    const box = el('reminderList');
    const badge = el('remCountBadge');
    if (!box) return;
    const list = Array.isArray(items) ? items : [];
    if (badge) {
      badge.textContent = String(list.length);
      badge.style.display = list.length > 0 ? 'inline-flex' : 'none';
    }
    if (!list.length) {
      remindersFirstRender = false;
      if (lastRemindersSig !== 'empty') {
        lastRemindersSig = 'empty';
        box.innerHTML = '<div class="rem-empty">暂无待触发提醒 · 可直接对小七说「15分钟后提醒我拿外卖」</div>';
      }
      return;
    }
    const sig = list.map(r => `${r.id}:${r.triggerAt}:${fmtRemRemain(r.triggerAt)}`).join('|');
    if (sig === lastRemindersSig) return;
    lastRemindersSig = sig;
    box.innerHTML = list.map(r => {
      const isNew = !remindersFirstRender && !seenReminderIds.has(r.id);
      return `
      <div class="rem-item${isNew ? ' rem-enter' : ''}" data-rem-id="${escRem(r.id)}">
        <span class="rem-time"><span class="rem-bell">⏰</span> ${escRem(fmtRemClock(r.triggerAt))}</span>
        <span class="rem-text" title="${escRem(r.text)}">${escRem(r.text)}</span>
        <span class="rem-left">${escRem(fmtRemRemain(r.triggerAt))}</span>
        <button class="mini-btn" type="button" data-rem-id="${escRem(r.id)}" onclick="deleteReminder(this.dataset.remId, this)">✕</button>
      </div>
    `;
    }).join('');
    list.forEach(r => seenReminderIds.add(r.id));
    remindersFirstRender = false;
  }

  window.addQuickReminder = async function () {
    const inp = el('remTextInput');
    const sel = el('remDelaySel');
    const text = inp ? inp.value.trim() : '';
    const delayMin = sel ? (parseInt(sel.value, 10) || 15) : 15;
    if (!text) {
      if (typeof showToast === 'function') showToast('请先输入提醒内容');
      return;
    }
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/reminders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, delayMin, source: 'web' })
      });
      const d = await res.json();
      if (d.ok) {
        if (inp) inp.value = '';
        if (typeof showToast === 'function') showToast(`⏰ 已设好 ${delayMin} 分钟后提醒：${text}`);
        if (typeof pollStatus === 'function') setTimeout(pollStatus, 180);
      } else {
        if (typeof showToast === 'function') showToast(d.msg || '创建提醒失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('创建提醒失败');
    }
  };

  window.deleteReminder = async function (id, btnEl) {
    const row = btnEl && btnEl.closest ? btnEl.closest('.rem-item') : null;
    if (row) row.classList.add('rem-exit');
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/reminders/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id })
      });
      const d = await res.json();
      if (typeof showToast === 'function') showToast(d.ok ? '已取消该定时提醒' : (d.msg || '取消失败'));
      lastRemindersSig = '';
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 230);
    } catch (_) {}
  };

  window.clearVoiceMemory = async function () {
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/voice/memory/clear', { method: 'POST' });
      const d = await res.json();
      if (el('btnClearMemory')) el('btnClearMemory').textContent = '🧹 清空记忆';
      if (typeof showToast === 'function') showToast(d.ok ? '🧹 已清空短时对话记忆' : '清空失败');
    } catch (_) {}
  };

  let cachedGoModels = [];
  let cachedTtsVoices = [];
  let previewAudioEl = null;

  function populateTtsVoiceSelect(voices, currentVoice) {
    const sel = el('coreTtsVoice');
    if (!sel) return;
    const list = Array.isArray(voices) && voices.length ? voices : [];
    const target = String(currentVoice || 'zh-CN-XiaoxiaoNeural').trim();
    sel.innerHTML = '';
    for (const v of list) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.name || v.id;
      if (v.id === target) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  window.loadEdgeTtsVoices = async function (currentVoice) {
    try {
      if (!cachedTtsVoices.length) {
        const r = await getFetcher()('./api/tts/voices', { cache: 'no-store' });
        const d = await r.json();
        if (d && Array.isArray(d.voices)) cachedTtsVoices = d.voices;
      }
      if (cachedTtsVoices.length) populateTtsVoiceSelect(cachedTtsVoices, currentVoice);
    } catch (_) {}
  };

  window.previewEdgeTtsVoice = async function () {
    const btn = el('btnPreviewTts');
    const voice = el('coreTtsVoice') ? el('coreTtsVoice').value : 'zh-CN-XiaoxiaoNeural';
    const rate = el('coreTtsRate') ? el('coreTtsRate').value : '+5%';
    if (btn) btn.textContent = '⏳ 合成中...';
    try {
      if (previewAudioEl) { previewAudioEl.pause(); previewAudioEl = null; }
      const q = new URLSearchParams({
        text: '你好呀，我是小七，现在是微软自然神经音色试听效果，听起来是不是顺滑多了？',
        voice,
        rate
      });
      const res = await getFetcher()('./api/tts/synthesize?' + q.toString(), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      previewAudioEl = a;
      a.onended = () => URL.revokeObjectURL(url);
      await a.play();
      const ttsProv = el('coreTtsProvider') ? el('coreTtsProvider').value : 'edge';
      const label = ttsProv === 'openai' ? 'OpenAI TTS (以已保存配置为准)' : voice;
      if (typeof showToast === 'function') showToast('🔊 正在试听：' + label);
    } catch (e) {
      if (typeof showToast === 'function') showToast('❌ 试听失败：' + (e && e.message ? e.message : '请检查网络'));
    } finally {
      if (btn) btn.textContent = '🔊 试听';
    }
  };

  function populateGoModelSelect(models, currentId) {
    const sel = el('coreGoModelSel');
    if (!sel) return;
    const list = Array.isArray(models) && models.length ? models : [];
    const target = String(currentId || (el('coreGoModelCustom') && el('coreGoModelCustom').value) || 'deepseek-v4.1-flash').trim();
    sel.innerHTML = '';
    let found = false;
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      const protoTag = m.recommendedApi === 'messages' ? ' [Anthropic]' : (m.recommendedApi === 'responses' ? ' [Responses]' : '');
      opt.textContent = `${m.id} — ${m.name || m.id}${protoTag}`;
      if (m.id === target) {
        opt.selected = true;
        found = true;
      }
      sel.appendChild(opt);
    }
    if (!found && target) {
      const opt = document.createElement('option');
      opt.value = target;
      opt.textContent = `${target} (自定义)`;
      opt.selected = true;
      sel.insertBefore(opt, sel.firstChild);
    }
  }

  window.refreshOpenCodeGoModels = async function (force) {
    const btn = el('btnRefreshGoModels');
    if (btn) btn.textContent = '⏳ 拉取中...';
    try {
      const r = await getFetcher()('./api/ai/opencode-go/models' + (force ? '?refresh=1' : ''), { cache: 'no-store' });
      const d = await r.json();
      if (d && Array.isArray(d.models)) {
        cachedGoModels = d.models;
        const cur = el('coreGoModelCustom') ? el('coreGoModelCustom').value.trim() : 'deepseek-v4.1-flash';
        populateGoModelSelect(cachedGoModels, cur);
        if (force && typeof showToast === 'function') {
          showToast(`✅ 已同步 ${cachedGoModels.length} 个 OpenCode Go 可用模型`);
        }
      }
    } catch (_) {
      if (force && typeof showToast === 'function') showToast('拉取 OpenCode Go 模型目录失败，已使用内置清单');
    } finally {
      if (btn) btn.textContent = '🔄 刷新目录';
    }
  };

  window.onGoModelSelectChange = function () {
    const sel = el('coreGoModelSel');
    const custom = el('coreGoModelCustom');
    if (sel && custom) custom.value = sel.value;
  };

  window.onCoreTtsProviderChange = function () {
    const p = el('coreTtsProvider') ? el('coreTtsProvider').value : 'edge';
    const box = el('coreOpenAiTtsPanel');
    if (box) box.style.display = p === 'openai' ? 'block' : 'none';
  };

  window.clearOpenAiTtsKey = async function () {
    try {
      const res = await getFetcher()('./api/core/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tts: { clearOpenaiApiKey: true } })
      });
      const d = await res.json();
      if (el('coreTtsOpenaiKey')) el('coreTtsOpenaiKey').value = '';
      if (el('coreTtsOpenaiKeyBadge')) {
        el('coreTtsOpenaiKeyBadge').textContent = '未配置';
        el('coreTtsOpenaiKeyBadge').classList.remove('ok');
      }
      if (typeof showToast === 'function') showToast(d.ok ? '已清除 OpenAI TTS API Key' : '清除失败');
    } catch (_) {}
  };

  window.onCoreAiProviderChange = function () {
    const p = el('coreAiProvider') ? el('coreAiProvider').value : 'opencode';
    const goBox = el('coreGoPanel');
    if (goBox) goBox.classList.toggle('active-go', p === 'opencode-go');
  };

  window.clearPcNodeToken = async function () {
    try {
      const res = await getFetcher()('./api/core/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pcNode: { clearToken: true } })
      });
      const d = await res.json();
      if (el('corePcToken')) el('corePcToken').value = '';
      if (el('corePcTokenBadge')) {
        el('corePcTokenBadge').textContent = '未配置';
        el('corePcTokenBadge').classList.remove('ok');
      }
      if (typeof showToast === 'function') showToast(d.ok ? '已清除主力机访问口令' : '清除失败');
    } catch (_) {}
  };

  window.clearOpenCodeGoKey = async function () {
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/core/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiRouter: { clearOpencodeGoKey: true } })
      });
      const d = await res.json();
      if (el('coreGoKey')) el('coreGoKey').value = '';
      if (el('coreGoKeyBadge')) {
        el('coreGoKeyBadge').textContent = '未配置';
        el('coreGoKeyBadge').classList.remove('ok');
      }
      if (typeof showToast === 'function') showToast(d.ok ? '已清除本地 OpenCode Go Key' : '清除失败');
    } catch (_) {}
  };

  window.testCoreAiConnection = async function () {
    const btn = el('btnTestAiConn');
    if (btn) btn.textContent = '⏳ 测试中...';
    const provider = el('coreAiProvider') ? el('coreAiProvider').value : 'opencode';
    const payload = {
      aiRouter: {
        provider,
        opencodeGoModel: (el('coreGoModelCustom') && el('coreGoModelCustom').value.trim()) || (el('coreGoModelSel') && el('coreGoModelSel').value) || 'deepseek-v4.1-flash',
        opencodeGoBaseUrl: el('coreGoBaseUrl') ? el('coreGoBaseUrl').value.trim() : '',
        opencodeModel: el('coreOcModel') ? el('coreOcModel').value.trim() : 'opencode/deepseek-v4.1-flash-free',
        cloudApiBase: el('coreCloudBase') ? el('coreCloudBase').value.trim() : '',
        cloudModel: el('coreCloudModel') ? el('coreCloudModel').value.trim() : ''
      }
    };
    const goKey = el('coreGoKey') ? el('coreGoKey').value.trim() : '';
    if (goKey) payload.aiRouter.opencodeGoApiKey = goKey;
    const cloudKey = el('coreCloudKey') ? el('coreCloudKey').value.trim() : '';
    if (cloudKey) payload.aiRouter.cloudApiKey = cloudKey;

    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const d = await res.json();
      if (d.ok) {
        if (typeof showToast === 'function') showToast(`✅ 连通成功 (${d.latencyMs}ms · ${d.route})：${d.reply}`);
      } else {
        if (typeof showToast === 'function') showToast(`❌ 测试失败：${d.error || '请检查 Key 与网络'}`);
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('❌ 测试请求失败');
    } finally {
      if (btn) btn.textContent = '⚡ 测试 AI 连通';
    }
  };

  // 加载中枢与全部拓展可编辑配置（中枢弹窗与「设置 → 拓展」共用）
  async function loadCoreConfigIntoForms() {
    if (latestCore) renderCoreModal(latestCore);
    try {
      const res = await getFetcher()('./api/core/config', { cache: 'no-store' });
      const d = await res.json();
      if (d && d.ok) {
        const ai = d.aiRouter || {};
        const pc = d.pcNode || {};
        if (el('corePcName')) el('corePcName').value = pc.name || '';
        if (el('corePcUrl')) el('corePcUrl').value = pc.baseUrl || '';
        if (el('corePcMac')) el('corePcMac').value = pc.mac || '';
        if (el('corePcBcast')) el('corePcBcast').value = pc.broadcast || '';
        if (el('corePcComputeUrl')) el('corePcComputeUrl').value = pc.computeUrl || '';
        if (el('corePcToken')) el('corePcToken').value = '';
        if (el('corePcTokenBadge')) {
          el('corePcTokenBadge').textContent = pc.hasToken ? `已保存 (${pc.tokenMask || '****'})` : '未配置';
          el('corePcTokenBadge').classList.toggle('ok', !!pc.hasToken);
        }
        const sa = d.sensorAutomation || {};
        if (el('coreSensorWake')) el('coreSensorWake').value = sa.wakeOnPresence === false ? '0' : '1';
        if (el('coreSensorLeave')) el('coreSensorLeave').value = String([60, 180, 300, 600].includes(Number(sa.standbyOnLeaveSec)) ? Number(sa.standbyOnLeaveSec) : 0);
        if (el('coreAiProvider')) el('coreAiProvider').value = ai.provider || 'opencode';
        if (el('coreVpPolicy')) el('coreVpPolicy').value = ai.voiceprintPolicy || 'tiered';
        if (el('coreGoKey')) el('coreGoKey').value = '';
        if (el('coreGoKeyBadge')) {
          el('coreGoKeyBadge').textContent = ai.hasOpencodeGoKey ? `已保存 (${ai.opencodeGoKeyMask || '****'})` : '未配置';
          el('coreGoKeyBadge').classList.toggle('ok', !!ai.hasOpencodeGoKey);
        }
        if (el('coreGoModelCustom')) el('coreGoModelCustom').value = ai.opencodeGoModel || 'deepseek-v4.1-flash';
        if (el('coreGoBaseUrl')) el('coreGoBaseUrl').value = ai.opencodeGoBaseUrl || '';
        if (el('coreOcModel')) el('coreOcModel').value = ai.opencodeModel || 'opencode/deepseek-v4.1-flash-free';
        if (el('corePcAiModel')) el('corePcAiModel').value = ai.pcAiModel || '';
        if (el('coreCloudBase')) el('coreCloudBase').value = ai.cloudApiBase || '';
        if (el('coreCloudModel')) el('coreCloudModel').value = ai.cloudModel || '';
        if (el('coreCloudKey')) el('coreCloudKey').value = '';
        if (el('coreCloudKeyBadge')) {
          el('coreCloudKeyBadge').textContent = ai.hasCloudKey ? `已保存 (${ai.cloudKeyMask || '****'})` : '未配置';
          el('coreCloudKeyBadge').classList.toggle('ok', !!ai.hasCloudKey);
        }
        const tts = d.tts || {};
        if (el('coreTtsProvider')) el('coreTtsProvider').value = tts.provider || 'edge';
        if (el('coreTtsRate')) el('coreTtsRate').value = tts.edgeRate || '+5%';
        if (el('coreTtsOpenaiBase')) el('coreTtsOpenaiBase').value = tts.openaiBaseUrl || '';
        if (el('coreTtsOpenaiModel')) el('coreTtsOpenaiModel').value = tts.openaiModel || 'tts-1';
        if (el('coreTtsOpenaiVoice')) el('coreTtsOpenaiVoice').value = tts.openaiVoice || 'alloy';
        if (el('coreTtsOpenaiKey')) el('coreTtsOpenaiKey').value = '';
        if (el('coreTtsOpenaiKeyBadge')) {
          el('coreTtsOpenaiKeyBadge').textContent = tts.hasOpenaiApiKey ? `已保存 (${tts.openaiApiKeyMasked || '****'})` : '未配置';
          el('coreTtsOpenaiKeyBadge').classList.toggle('ok', !!tts.hasOpenaiApiKey);
        }
        window.onCoreTtsProviderChange();
        const vp = d.voice || {};
        if (el('coreVoiceFollowUp')) {
          el('coreVoiceFollowUp').value = vp.followUpEnabled === false ? '0' : String([4, 5, 7].includes(Number(vp.followUpSec)) ? Number(vp.followUpSec) : 5);
        }
        if (el('coreVoiceAutoDuck')) el('coreVoiceAutoDuck').value = vp.autoDuckPcMedia === true ? '1' : '0';
        if (el('coreVoiceMemory')) el('coreVoiceMemory').value = vp.memoryEnabled === false ? '0' : '1';
        window.loadEdgeTtsVoices(tts.edgeVoice || 'zh-CN-XiaoxiaoNeural');
        window.onCoreAiProviderChange();
        window.refreshOpenCodeGoModels(false);
      }
    } catch (_) {}
  }

  window.onExtensionsTabOpen = function () {
    loadCoreConfigIntoForms();
  };
  window.onExtensionPanelOpen = function () {
    loadCoreConfigIntoForms();
  };

  // 打开中枢节点管理弹窗并加载可编辑配置
  window.openCoreModal = async function () {
    if (typeof openModal === 'function') openModal('modalCore');
    else if (el('modalCore')) el('modalCore').classList.add('open');
    await loadCoreConfigIntoForms();
  };

  async function postCoreConfigPatch(payload, okFallback) {
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/core/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const d = await res.json();
      if (d.ok) {
        if (el('coreGoKey')) el('coreGoKey').value = '';
        if (el('coreCloudKey')) el('coreCloudKey').value = '';
        if (el('corePcToken')) el('corePcToken').value = '';
        if (el('coreTtsOpenaiKey')) el('coreTtsOpenaiKey').value = '';
        await loadCoreConfigIntoForms();
      }
      if (typeof showToast === 'function') showToast(d.msg || (d.ok ? okFallback : '保存失败'));
      if (d.ok && typeof pollStatus === 'function') setTimeout(pollStatus, 350);
    } catch (_) {
      if (typeof showToast === 'function') showToast('保存配置失败');
    }
  }

  window.savePcNodeConfig = async function () {
    const baseUrl = el('corePcUrl') ? el('corePcUrl').value.trim() : '';
    const payload = {
      pcNode: {
        enabled: !!baseUrl,
        name: el('corePcName') ? el('corePcName').value.trim() : '',
        baseUrl,
        mac: el('corePcMac') ? el('corePcMac').value.trim() : '',
        broadcast: el('corePcBcast') ? el('corePcBcast').value.trim() : '',
        computeUrl: el('corePcComputeUrl') ? el('corePcComputeUrl').value.trim() : ''
      }
    };
    const pcTokVal = el('corePcToken') ? el('corePcToken').value.trim() : '';
    if (pcTokVal) payload.pcNode.token = pcTokVal;
    await postCoreConfigPatch(payload, '主机节点配置已保存');
  };

  window.saveVoiceExtensionConfig = async function () {
    const goKeyVal = el('coreGoKey') ? el('coreGoKey').value.trim() : '';
    let providerVal = el('coreAiProvider') ? el('coreAiProvider').value : 'opencode';
    if (goKeyVal && providerVal === 'opencode') {
      providerVal = 'opencode-go';
      if (el('coreAiProvider')) el('coreAiProvider').value = 'opencode-go';
    }
    const payload = {
      aiRouter: {
        provider: providerVal,
        preferPcCompute: true,
        opencodeGoModel: (el('coreGoModelCustom') && el('coreGoModelCustom').value.trim()) || (el('coreGoModelSel') && el('coreGoModelSel').value) || 'deepseek-v4.1-flash',
        opencodeGoBaseUrl: el('coreGoBaseUrl') ? el('coreGoBaseUrl').value.trim() : '',
        opencodeModel: el('coreOcModel') ? el('coreOcModel').value.trim() : 'opencode/deepseek-v4.1-flash-free',
        pcAiModel: el('corePcAiModel') ? el('corePcAiModel').value.trim() : '',
        cloudApiBase: el('coreCloudBase') ? el('coreCloudBase').value.trim() : '',
        cloudModel: el('coreCloudModel') ? el('coreCloudModel').value.trim() : '',
        voiceprintPolicy: el('coreVpPolicy') ? el('coreVpPolicy').value : 'tiered'
      },
      tts: {
        provider: el('coreTtsProvider') ? el('coreTtsProvider').value : 'edge',
        edgeVoice: el('coreTtsVoice') ? el('coreTtsVoice').value : 'zh-CN-XiaoxiaoNeural',
        edgeRate: el('coreTtsRate') ? el('coreTtsRate').value : '+5%',
        openaiBaseUrl: el('coreTtsOpenaiBase') ? el('coreTtsOpenaiBase').value.trim() : '',
        openaiModel: el('coreTtsOpenaiModel') ? el('coreTtsOpenaiModel').value.trim() : 'tts-1',
        openaiVoice: el('coreTtsOpenaiVoice') ? el('coreTtsOpenaiVoice').value.trim() : 'alloy'
      },
      voice: {
        memoryEnabled: !el('coreVoiceMemory') || el('coreVoiceMemory').value !== '0',
        followUpEnabled: !el('coreVoiceFollowUp') || el('coreVoiceFollowUp').value !== '0',
        followUpSec: el('coreVoiceFollowUp') && parseInt(el('coreVoiceFollowUp').value, 10) > 0 ? parseInt(el('coreVoiceFollowUp').value, 10) : 5,
        autoDuckPcMedia: !!(el('coreVoiceAutoDuck') && el('coreVoiceAutoDuck').value === '1')
      }
    };
    if (goKeyVal) payload.aiRouter.opencodeGoApiKey = goKeyVal;
    const keyVal = el('coreCloudKey') ? el('coreCloudKey').value.trim() : '';
    if (keyVal) payload.aiRouter.cloudApiKey = keyVal;
    const ttsKeyVal = el('coreTtsOpenaiKey') ? el('coreTtsOpenaiKey').value.trim() : '';
    if (ttsKeyVal) payload.tts.openaiApiKey = ttsKeyVal;
    await postCoreConfigPatch(payload, 'AI 语音拓展配置已保存');
  };

  window.saveEsp32ExtensionConfig = async function () {
    const payload = {
      sensorAutomation: {
        wakeOnPresence: !el('coreSensorWake') || el('coreSensorWake').value !== '0',
        standbyOnLeaveSec: el('coreSensorLeave') ? (parseInt(el('coreSensorLeave').value, 10) || 0) : 0
      }
    };
    await postCoreConfigPatch(payload, 'ESP32 传感器联动配置已保存');
  };

  window.saveCoreNodeConfig = async function () {
    await window.savePcNodeConfig();
  };

  let wolInFlight = false;
  let forceWolArmUntil = 0;

  window.triggerWakeOnLan = async function () {
    if (wolInFlight) return;
    wolInFlight = true;
    const btn = el('wolWakeBtn');
    const txt = el('wolWakeTxt');
    const prevLabel = txt ? txt.textContent : '一键开机';
    const shouldForce = Date.now() < forceWolArmUntil;
    forceWolArmUntil = 0;
    if (btn) btn.classList.add('waking');
    if (txt) txt.textContent = shouldForce ? '发送 WOL…' : '检测唤醒中…';
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/wol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shouldForce ? { forceWol: true } : {})
      });
      const d = await res.json();
      if (d && d.canForceWol) {
        forceWolArmUntil = Date.now() + 15000;
        if (btn) btn.classList.remove('waking');
        if (txt) txt.textContent = '再点强制开机';
        setTimeout(() => {
          if (Date.now() >= forceWolArmUntil && el('wolWakeTxt') && el('wolWakeTxt').textContent === '再点强制开机') {
            el('wolWakeTxt').textContent = '一键开机';
          }
        }, 15200);
      } else if (!d || !d.wolSent) {
        if (btn) btn.classList.remove('waking');
        if (txt) txt.textContent = d && d.ok ? '已重新挂载' : prevLabel;
      }
      if (typeof showToast === 'function') showToast((d && d.msg) || (d && d.ok ? '⚡ 唤醒指令已执行' : '唤醒失败'));
      if (typeof pollStatus === 'function') setTimeout(pollStatus, d && d.serviceWoken ? 150 : 350);
    } catch (_) {
      if (btn) btn.classList.remove('waking');
      if (txt) txt.textContent = prevLabel;
      if (typeof showToast === 'function') showToast('发送唤醒请求失败');
    } finally {
      wolInFlight = false;
    }
  };

  window.cancelVoiceAssistant = async function (evt) {
    if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
    // 标记 3.2 秒防回弹保护窗，阻止在途旧轮询把刚关掉的浮窗再弹回来
    localCancelTs = Date.now();
    localCancelGuardUntil = localCancelTs + 3200;
    renderVoiceHud({ state: 'idle' }, latestCore && latestCore.compute, false);
    const bodyStr = JSON.stringify({ reason: 'ui-stop' });
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const r = await fetcher('./api/voice/cancel', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr
      });
      if (!r || !r.ok) throw new Error('cancel http failed');
    } catch (_) {
      // 若首次请求异常，快速补发一次保证取消信号抵达服务端
      try {
        await getFetcher()('./api/voice/cancel', {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr
        });
      } catch (_) {}
    }
  };

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      const hud = el('voiceHud');
      if (hud && hud.classList.contains('show')) {
        window.cancelVoiceAssistant();
      }
    }
  });

  window.triggerVoiceHudDemo = async function () {
    if (el('modalCore')) el('modalCore').classList.remove('open');
    if (el('modalSettings')) el('modalSettings').classList.remove('open');
    if (latestCore && latestCore.extensions && latestCore.extensions.voice === false) {
      if (typeof showToast === 'function') showToast('请先在「⚙️ 设置 → 🧩 拓展」中开启 AI 语音助手');
      return;
    }
    if (typeof doAction === 'function') await doAction('demo-voice');
  };

  window.sendVoiceTextCommand = async function () {
    const inp = el('coreVoiceTestInput');
    const txt = inp ? inp.value.trim() : '';
    if (!txt) {
      if (typeof showToast === 'function') showToast('请输入一条语音指令进行测试');
      return;
    }
    const roleMode = el('coreVoiceTestRole') ? el('coreVoiceTestRole').value : 'none';
    const bodyObj = { text: txt, wakeWord: '小七小七' };
    if (roleMode === 'owner') {
      bodyObj.speaker = { name: '主人', role: 'owner', score: 0.91, verified: true, enrolledCount: 1 };
    } else if (roleMode === 'guest') {
      bodyObj.speaker = { name: '访客', role: 'guest', score: 0.28, verified: false, enrolledCount: 1 };
    }
    if (el('modalCore')) el('modalCore').classList.remove('open');
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/assistant/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj)
      });
      const d = await res.json();
      if (inp) inp.value = '';
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 250);
      const msg = d.silent ? '🔒 严格声纹模式：已静默拦截访客指令' : (d.reply || (d.ok ? '已执行' : '执行失败'));
      if (typeof showToast === 'function') showToast(msg);
    } catch (_) {
      if (typeof showToast === 'function') showToast('指令发送失败');
    }
  };
  // ==================== 具身 AI 审批驾驶舱 + L1 浏览器认证 TTS 播报 + 审计日志 ====================
  let activeBrowserAsk = null;
  let askCountdownTimer = null;
  let activeBrowserAudio = null;
  let activeBrowserAudioUrl = '';
  let pendingBlockedTtsText = '';

  function stopBrowserAudio() {
    if (activeBrowserAudio) {
      try { activeBrowserAudio.pause(); } catch (_) {}
      activeBrowserAudio = null;
    }
    if (activeBrowserAudioUrl) {
      try { URL.revokeObjectURL(activeBrowserAudioUrl); } catch (_) {}
      activeBrowserAudioUrl = '';
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
  }

  function showAudioUnlockBanner(blockedText) {
    if (blockedText) pendingBlockedTtsText = blockedText;
    const banner = el('audioUnlockBanner');
    if (banner) banner.style.display = 'inline-flex';
  }

  function hideAudioUnlockBanner() {
    const banner = el('audioUnlockBanner');
    if (banner) banner.style.display = 'none';
  }

  function speakWithWebSpeechFallback(text) {
    try {
      if (typeof window === 'undefined' || !window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') return false;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text || ''));
      u.lang = 'zh-CN';
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function playBrowserTts(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    try {
      stopBrowserAudio();
      if (typeof Audio === 'undefined') {
        speakWithWebSpeechFallback(clean);
        return;
      }
      const res = await getFetcher()('./api/tts/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean })
      });
      if (!res.ok) {
        // 服务端 TTS 不可用（如纯离线 502）时优雅降级到浏览器原生 Web Speech API
        speakWithWebSpeechFallback(clean);
        return;
      }
      const blob = await res.blob();
      if (!blob || !blob.size) {
        speakWithWebSpeechFallback(clean);
        return;
      }
      const objUrl = URL.createObjectURL(blob);
      activeBrowserAudioUrl = objUrl;
      const audio = new Audio(objUrl);
      activeBrowserAudio = audio;
      audio.onended = stopBrowserAudio;
      audio.onerror = () => {
        stopBrowserAudio();
        speakWithWebSpeechFallback(clean);
      };
      try {
        await audio.play();
        pendingBlockedTtsText = '';
        hideAudioUnlockBanner();
      } catch (playErr) {
        if (playErr && (playErr.name === 'NotAllowedError' || /notallowed|interact|autoplay/i.test(String(playErr.message || '')))) {
          showAudioUnlockBanner(clean);
        }
      }
    } catch (_) {
      speakWithWebSpeechFallback(clean);
    }
  }

  window.unlockBrowserAudio = async function (playSample) {
    hideAudioUnlockBanner();
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        const ctx = new AC();
        if (ctx.state === 'suspended') await ctx.resume();
        try { ctx.close(); } catch (_) {}
      }
    } catch (_) {}
    const replayText = pendingBlockedTtsText || (playSample ? '浏览器语音播报已解锁，Desk Core 已就绪。' : '');
    pendingBlockedTtsText = '';
    if (el('btnQsUnlockAudio')) el('btnQsUnlockAudio').textContent = '✅ 语音已解锁';
    if (replayText) {
      await playBrowserTts(replayText);
    }
    if (typeof showToast === 'function') showToast('🔊 浏览器语音播报已解锁');
  };

  function buildQuickstartMcpJson() {
    const origin = (typeof location !== 'undefined' && /^https?:/.test(location.origin)) ? location.origin : 'http://127.0.0.1:8890';
    return JSON.stringify({
      mcpServers: {
        'desk-core': {
          command: 'node',
          args: ['/path/to/desk-core/mcp/server.js'],
          env: {
            DESK_CORE_URL: origin,
            DESK_CORE_TOKEN: '<查看 data/auth-token 或你的 DESK_CORE_TOKEN>'
          }
        }
      }
    }, null, 2);
  }

  window.openQuickstartModal = function () {
    const pre = el('qsMcpSnippet');
    if (pre) pre.textContent = buildQuickstartMcpJson();
    if (el('modalCore')) el('modalCore').classList.remove('open');
    if (typeof openModal === 'function') openModal('modalQuickstart');
    else if (el('modalQuickstart')) el('modalQuickstart').classList.add('open');
  };

  window.dismissQuickstart = function (closeModalToo) {
    try { localStorage.setItem('deskCore_onboardingDone', '1'); } catch (_) {}
    const b = el('coreQuickstartBanner');
    if (b) b.style.display = 'none';
    if (closeModalToo) {
      if (typeof closeModal === 'function') closeModal('modalQuickstart');
      else if (el('modalQuickstart')) el('modalQuickstart').classList.remove('open');
    }
  };

  window.copyQuickstartMcpJson = async function () {
    const txt = buildQuickstartMcpJson();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(txt);
        if (typeof showToast === 'function') showToast('📋 已复制 MCP JSON 配置');
        return;
      }
    } catch (_) {}
    if (typeof showToast === 'function') showToast('请手动选中上方 JSON 复制');
  };

  window.triggerQuickstartDemoAsk = async function () {
    if (typeof closeModal === 'function') closeModal('modalQuickstart');
    else if (el('modalQuickstart')) el('modalQuickstart').classList.remove('open');
    try {
      const res = await getFetcher()('./api/voice/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '确认批准 Desk Core 首次具身审批测试吗？',
          kind: 'confirm',
          riskLevel: 'low',
          timeoutSec: 25,
          source: 'Quickstart',
          wait: false
        })
      });
      const d = await res.json();
      if (d && d.ok) {
        if (typeof showToast === 'function') showToast('⚡ 已触发测试审批卡片，请点击下方确认或拒绝');
      } else {
        if (typeof showToast === 'function') showToast((d && d.msg) || '触发测试失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('触发测试审批失败');
    }
  };

  function hideAskApprovalCard() {
    activeBrowserAsk = null;
    if (askCountdownTimer) {
      clearInterval(askCountdownTimer);
      askCountdownTimer = null;
    }
    const card = el('askApprovalCard');
    if (card) card.classList.remove('show', 'high-risk');
    const aura = el('voiceAura');
    if (aura && (!latestCore || !latestCore.voice || latestCore.voice.state === 'idle')) {
      aura.classList.remove('show', 'state-reminder', 'state-asking');
    }
  }

  function renderAskApprovalCard(ask) {
    const card = el('askApprovalCard');
    if (!card || !ask || !ask.askId) return;
    const isNew = !activeBrowserAsk || activeBrowserAsk.askId !== ask.askId;
    activeBrowserAsk = ask;
    const isConfirm = ask.kind === 'confirm';
    const isHigh = ask.riskLevel === 'high';
    card.classList.toggle('high-risk', isHigh);
    if (el('askCardSource')) el('askCardSource').textContent = ask.source || 'AI Agent';
    if (el('askCardBadge')) el('askCardBadge').textContent = isConfirm ? '🎛️ 确认审批' : '💬 开放提问';
    if (el('askCardRisk')) el('askCardRisk').style.display = isHigh ? 'inline-flex' : 'none';
    if (el('askCardPrompt')) el('askCardPrompt').textContent = ask.prompt || '';
    if (el('askCardHint')) {
      el('askCardHint').textContent = isConfirm
        ? (isHigh ? '🛡️ 高风险操作：已禁止裸旋钮一键批准，请触摸确认或由主人声纹口头答复' : '🎛️ 可短按物理旋钮批准 / 长按拒绝，或直接点击下方按钮')
        : '🎙️ 可直接口头回答，或在下方输入框打字回复';
    }
    if (el('askCardConfirmActions')) el('askCardConfirmActions').style.display = isConfirm ? 'flex' : 'none';
    if (el('askCardOpenActions')) el('askCardOpenActions').style.display = isConfirm ? 'none' : 'flex';
    if (isNew && el('askCardInput')) el('askCardInput').value = '';
    if (typeof exitStandby === 'function') exitStandby();
    card.classList.add('show');

    const totalMs = Math.max(5000, ((Number(ask.timeoutSec) || 20) + 20) * 1000);
    const expiresAt = Number(ask.expiresAt) || (Date.now() + totalMs);
    const tick = () => {
      const leftMs = Math.max(0, expiresAt - Date.now());
      const ratio = Math.max(0, Math.min(1, leftMs / totalMs));
      if (el('askCardTimer')) el('askCardTimer').textContent = `${Math.ceil(leftMs / 1000)}s`;
      if (el('askCardProgress')) el('askCardProgress').style.transform = `scaleX(${ratio.toFixed(4)})`;
      if (leftMs <= 0) hideAskApprovalCard();
    };
    if (askCountdownTimer) clearInterval(askCountdownTimer);
    tick();
    askCountdownTimer = setInterval(tick, 250);
  }

  window.submitBrowserAskDecision = async function (approved) {
    if (!activeBrowserAsk || !activeBrowserAsk.askId) return;
    const askId = activeBrowserAsk.askId;
    const browserNonce = activeBrowserAsk.browserNonce || '';
    try {
      const res = await getFetcher()('./api/voice/ask/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          askId,
          browserNonce,
          answered: !!approved,
          approved: !!approved,
          inputMethod: 'browser',
          text: approved ? '已在桌面浏览器确认批准' : '',
          reason: approved ? 'browser_confirm' : 'browser_reject'
        })
      });
      if (res.ok) {
        hideAskApprovalCard();
        stopBrowserAudio();
        if (typeof showToast === 'function') showToast(approved ? '✅ 已确认批准' : '❌ 已拒绝该请求');
      } else {
        const err = await res.json().catch(() => ({}));
        if (typeof showToast === 'function') showToast(err.msg || '操作失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('提交审批结果失败');
    }
  };

  window.submitBrowserAskText = async function () {
    if (!activeBrowserAsk || !activeBrowserAsk.askId) return;
    const inp = el('askCardInput');
    const txt = String((inp && inp.value) || '').trim();
    if (!txt) {
      if (typeof showToast === 'function') showToast('请先输入回复内容');
      return;
    }
    const askId = activeBrowserAsk.askId;
    const browserNonce = activeBrowserAsk.browserNonce || '';
    try {
      const res = await getFetcher()('./api/voice/ask/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          askId,
          browserNonce,
          answered: true,
          inputMethod: 'browser',
          text: txt,
          reason: 'browser_reply'
        })
      });
      if (res.ok) {
        hideAskApprovalCard();
        stopBrowserAudio();
        if (typeof showToast === 'function') showToast('📤 回复已送达 Agent');
      } else {
        const err = await res.json().catch(() => ({}));
        if (typeof showToast === 'function') showToast(err.msg || '发送回复失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('发送回复失败');
    }
  };

  window.loadCoreAuditLog = async function () {
    const box = el('coreAuditList');
    if (!box) return;
    box.textContent = '加载中…';
    try {
      const res = await getFetcher()('./api/audit-log?limit=20');
      const data = await res.json();
      const items = Array.isArray(data && data.items) ? data.items : [];
      box.textContent = '';
      if (!items.length) {
        box.textContent = '暂无审批或拦截记录';
        return;
      }
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'core-audit-row';
        const main = document.createElement('span');
        main.className = 'core-audit-main';
        const icon = item.approved === true ? '✅' : (item.approved === false || /reject|block/.test(item.reason || '') ? '❌' : '📝');
        main.textContent = `${icon} [${item.source || item.type}] ${item.prompt || item.reason || ''}`;
        const meta = document.createElement('span');
        meta.className = 'core-audit-meta';
        const tm = new Date(item.ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        meta.textContent = `${item.inputMethod || item.reason || ''} · ${tm}`;
        row.appendChild(main);
        row.appendChild(meta);
        box.appendChild(row);
      }
    } catch (_) {
      box.textContent = '加载失败，请确认已配对口令';
    }
  };

  window.toggleCoreAuditPanel = function () {
    const panel = el('coreAuditPanel');
    if (!panel) return;
    const willShow = panel.style.display === 'none';
    panel.style.display = willShow ? 'block' : 'none';
    if (willShow) window.loadCoreAuditLog();
  };

  // ==================== 毫秒级 SSE 语音状态实时订阅（替代轮询等待） ====================
  let voiceSse = null;
  let voiceSseRetryTimer = null;

  function stopVoiceSse() {
    clearTimeout(voiceSseRetryTimer);
    voiceSseRetryTimer = null;
    if (voiceSse) {
      try { voiceSse.close(); } catch (_) {}
      voiceSse = null;
    }
  }

  function startVoiceSse() {
    if (typeof window.openDeskSse !== 'function') return;
    if (typeof IS_DEMO !== 'undefined' && IS_DEMO) return;
    if (document.visibilityState === 'hidden') return;
    stopVoiceSse();
    try {
      const savedTok = localStorage.getItem('deskHub_token') || '';
      const qs = ['role=ui'];
      if (lastHandledUiCmdId > 0) qs.push('sinceCmd=' + encodeURIComponent(String(lastHandledUiCmdId)));
      const url = './api/voice/stream?' + qs.join('&');
      voiceSse = window.openDeskSse(url, {
        token: savedTok,
        onEvent: function (evName, rawData) {
          if (evName === 'voice') {
            try {
              const data = JSON.parse(rawData || '{}');
              if (data && data.voice) {
                renderVoiceHud(data.voice, data.compute || (latestCore && latestCore.compute), false);
              }
            } catch (_) {}
          } else if (evName === 'ask') {
            try {
              const askObj = JSON.parse(rawData || '{}');
              if (askObj && askObj.askId) {
                renderAskApprovalCard(askObj);
                if (askObj.deliveryTarget === 'browser' && askObj.prompt) {
                  playBrowserTts(askObj.prompt);
                }
              }
            } catch (_) {}
          } else if (evName === 'ask-settled') {
            try {
              const settled = JSON.parse(rawData || '{}');
              if (activeBrowserAsk && settled && settled.askId === activeBrowserAsk.askId) {
                hideAskApprovalCard();
                stopBrowserAudio();
                if (settled.reason === 'knob_confirm' && typeof showToast === 'function') showToast('🎛️ 已通过物理旋钮批准');
                else if (settled.reason === 'knob_reject' && typeof showToast === 'function') showToast('🎛️ 已通过物理旋钮拒绝');
              }
            } catch (_) {}
          } else if (evName === 'speak') {
            try {
              const spkObj = JSON.parse(rawData || '{}');
              if (spkObj && spkObj.deliveryTarget === 'browser' && spkObj.text) {
                if (spkObj.wakeScreen !== false && typeof exitStandby === 'function') exitStandby();
                playBrowserTts(spkObj.text);
              }
            } catch (_) {}
          } else if (evName === 'ui-cmd') {
            try {
              const cmdObj = JSON.parse(rawData || '{}');
              uiCmdBootstrapped = true;
              executeUiCommandPayload(cmdObj);
            } catch (_) {}
          } else if (evName === 'cancel') {
            localCancelTs = Date.now();
            localCancelGuardUntil = localCancelTs + 2600;
            hideAskApprovalCard();
            stopBrowserAudio();
            renderVoiceHud({ state: 'idle' }, latestCore && latestCore.compute, false);
          } else if (evName === 'reminder') {
            try {
              if (typeof pollStatus === 'function') setTimeout(pollStatus, 120);
              if (typeof fetchNotifications === 'function') setTimeout(fetchNotifications, 180);
            } catch (_) {}
          }
        },
        onError: function () {
          stopVoiceSse();
          if (document.visibilityState !== 'hidden') {
            voiceSseRetryTimer = setTimeout(startVoiceSse, 4000);
          }
        }
      });
    } catch (_) {}
  }

  window.onAuthTokenChanged = function () {
    startVoiceSse();
  };
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') stopVoiceSse();
    else startVoiceSse();
  });
  // 首次访问真实部署时展示非阻塞轻量上手胶囊（可一键体验或关闭，不遮挡时钟）
  try {
    const isDemoMode = typeof IS_DEMO !== 'undefined' && IS_DEMO;
    if (!isDemoMode && !localStorage.getItem('deskCore_onboardingDone')) {
      const qsBanner = el('coreQuickstartBanner');
      if (qsBanner) qsBanner.style.display = 'inline-flex';
    }
  } catch (_) {}
  startVoiceSse();
})();
