// =========================================================================
// Desk Core · 独立中枢壳前端扩展逻辑 (core-addon.js)
// 职责：顶部算力坞状态胶囊、PC 离线自治 WOL 座舱切换、AI 语音浮窗 HUD、中枢节点配置
// =========================================================================

'use strict';

(function () {
  let latestCore = null;
  let prevPcOnline = null;
  let lastHandledUiCmdId = 0;

  function el(id) { return document.getElementById(id); }

  function renderVoiceHud(voice, compute) {
    const hud = el('voiceHud');
    if (!hud) return;
    const st = (voice && voice.state) || 'idle';
    if (st === 'idle') {
      hud.classList.remove('show', 'state-listening', 'state-thinking', 'state-speaking');
      return;
    }
    hud.classList.remove('state-listening', 'state-thinking', 'state-speaking');
    hud.classList.add('show', 'state-' + st);

    const stateLabels = {
      listening: '🎙️ 正在聆听',
      thinking: '🧠 思考与调度中',
      speaking: '🔊 语音回复'
    };
    const wakeTxt = voice.wakeWord ? `「${voice.wakeWord}」· ` : '';
    el('voiceHudState').textContent = wakeTxt + (stateLabels[st] || st);
    el('voiceHudRoute').textContent = (compute && compute.labelZh) || '中枢路由';
    el('voiceHudTranscript').textContent = voice.transcript || '';
    el('voiceHudReply').textContent = voice.reply || '';
    el('voiceHudReply').style.display = voice.reply ? '' : 'none';
  }

  function renderAutonomousDock(d, core) {
    const wolTitle = el('wolCardTitle');
    const wolSub = el('wolCardSub');
    const wolBtn = el('wolWakeBtn');
    const pcName = core.pcName || '主力台式机';

    if (core.waking) {
      if (wolTitle) wolTitle.textContent = `⚡ 正在唤醒 ${pcName}…`;
      if (wolSub) wolSub.textContent = `魔术包已发往 ${core.pcMac || '--'}，开机上线后自动挂载算力坞`;
      if (wolBtn) {
        wolBtn.textContent = '⏳ 等待上线…';
        wolBtn.classList.add('waking');
      }
    } else {
      if (wolTitle) wolTitle.textContent = `平板独立自治中`;
      if (wolSub) wolSub.textContent = `${pcName} 休眠中 · 天气 / 通知 / 番茄钟 24h 在线`;
      if (wolBtn) {
        wolBtn.textContent = '⚡ 一键开机';
        wolBtn.classList.remove('waking');
      }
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
    if (el('cpuBar')) el('cpuBar').style.width = t1Pct + '%';
    if (el('cpuSub')) el('cpuSub').textContent = primarySensor && primarySensor.online
      ? (primarySensor.label || 'ESP32')
      : (weather ? `${weather.city || '本地'} ${weather.text || ''}` : '独立待机');

    // Tile 2: 湿度 / 人体感知
    const humVal = primarySensor && primarySensor.humidity != null
      ? primarySensor.humidity
      : (weather && weather.humidity != null ? weather.humidity : null);
    if (el('gpuLabel')) el('gpuLabel').textContent = primarySensor && primarySensor.online ? '室湿' : '湿度';
    if (el('gpuTemp')) el('gpuTemp').textContent = humVal != null ? `${humVal}%` : '--%';
    if (el('gpuBar')) el('gpuBar').style.width = (humVal != null ? humVal : 0) + '%';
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
    if (el('ramBar')) el('ramBar').style.width = eMemPct + '%';
    if (el('ramSub')) el('ramSub').textContent = `${edge.memUsedGB || 0}/${edge.memTotalGB || 0}G`;

    // Tile 4: AI 算力路由状态
    if (el('diskLabel')) el('diskLabel').textContent = '算力';
    if (el('diskVal')) el('diskVal').textContent = compute.cloudConfigured ? '云端' : '边缘';
    if (el('diskBar')) el('diskBar').style.width = compute.cloudConfigured ? '68%' : '35%';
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
    if (el('cmSensorVal')) el('cmSensorVal').textContent = sensors.length ? `${sensors.length} 个硬件节点` : '等待 ESP32-S3 接入';
    if (el('cmSensorSub')) {
      el('cmSensorSub').textContent = sensors.length
        ? sensors.map(s => `${s.label}: ${s.tempC != null ? s.tempC + '°C' : ''} ${s.humidity != null ? s.humidity + '%' : ''} (${s.online ? '在线' : '离线'})`).join(' | ')
        : `接口已就绪：POST http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/sensor/report`;
    }
    if (el('cmNotifyEndpoint')) {
      el('cmNotifyEndpoint').textContent = `http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/notify`;
    }
    if (el('cmVoiceEndpoint')) {
      el('cmVoiceEndpoint').textContent = `http://${edge.lanIp || '127.0.0.1'}:${edge.port || 8890}/api/voice/state`;
    }
  }

  // 主状态钩子：由 app.js 的 renderStatusPayload() 每次轮询后调用
  window.onCoreStatusUpdate = function (d) {
    if (!d || !d.core || !d.core.isCore) return;
    const core = d.core;
    latestCore = core;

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

    // 检测状态切换并弹出友好提示
    if (prevPcOnline === false && core.pcOnline === true) {
      if (typeof showToast === 'function') showToast(`🚀 主机 ${core.pcName} 已上线，算力坞热挂载完成！`);
    } else if (prevPcOnline === true && core.pcOnline === false) {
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

    // 语音浮窗 + 中枢弹窗同步 + 语音触发的本机 UI 指令（如启动番茄钟）
    renderVoiceHud(core.voice, core.compute);
    renderCoreModal(core);
    if (core.uiCommand && core.uiCommand.id && core.uiCommand.id !== lastHandledUiCmdId) {
      if (lastHandledUiCmdId !== 0 && Date.now() - (core.uiCommand.ts || 0) < 30000) {
        if (core.uiCommand.cmd === 'start-pomo' && typeof setPomoPreset === 'function' && typeof togglePomo === 'function') {
          setPomoPreset(Number(core.uiCommand.arg) || 25);
          togglePomo();
        }
      }
      lastHandledUiCmdId = core.uiCommand.id;
    }
  };

  // 打开中枢节点管理弹窗并加载可编辑配置
  window.openCoreModal = async function () {
    if (typeof openModal === 'function') openModal('modalCore');
    else if (el('modalCore')) el('modalCore').classList.add('open');
    if (latestCore) renderCoreModal(latestCore);
    try {
      const res = await fetch('./api/core/config', { cache: 'no-store' });
      const d = await res.json();
      if (d && d.ok) {
        if (el('corePcName')) el('corePcName').value = (d.pcNode && d.pcNode.name) || '';
        if (el('corePcUrl')) el('corePcUrl').value = (d.pcNode && d.pcNode.baseUrl) || '';
        if (el('corePcMac')) el('corePcMac').value = (d.pcNode && d.pcNode.mac) || '';
        if (el('corePcBcast')) el('corePcBcast').value = (d.pcNode && d.pcNode.broadcast) || '';
        if (el('corePcComputeUrl')) el('corePcComputeUrl').value = (d.pcNode && d.pcNode.computeUrl) || '';
        if (el('coreOcModel')) el('coreOcModel').value = (d.aiRouter && d.aiRouter.opencodeModel) || 'opencode/deepseek-v4.1-flash-free';
        if (el('corePcAiModel')) el('corePcAiModel').value = (d.aiRouter && d.aiRouter.pcAiModel) || '';
        if (el('coreCloudBase')) el('coreCloudBase').value = (d.aiRouter && d.aiRouter.cloudApiBase) || '';
        if (el('coreCloudModel')) el('coreCloudModel').value = (d.aiRouter && d.aiRouter.cloudModel) || '';
      }
    } catch (_) {}
  };

  window.saveCoreNodeConfig = async function () {
    const payload = {
      pcNode: {
        name: el('corePcName') ? el('corePcName').value.trim() : '',
        baseUrl: el('corePcUrl') ? el('corePcUrl').value.trim() : '',
        mac: el('corePcMac') ? el('corePcMac').value.trim() : '',
        broadcast: el('corePcBcast') ? el('corePcBcast').value.trim() : '',
        computeUrl: el('corePcComputeUrl') ? el('corePcComputeUrl').value.trim() : ''
      },
      aiRouter: {
        provider: 'opencode',
        preferPcCompute: true,
        opencodeModel: el('coreOcModel') ? el('coreOcModel').value.trim() : 'opencode/deepseek-v4.1-flash-free',
        pcAiModel: el('corePcAiModel') ? el('corePcAiModel').value.trim() : '',
        cloudApiBase: el('coreCloudBase') ? el('coreCloudBase').value.trim() : '',
        cloudModel: el('coreCloudModel') ? el('coreCloudModel').value.trim() : ''
      }
    };
    const keyVal = el('coreCloudKey') ? el('coreCloudKey').value.trim() : '';
    if (keyVal) payload.aiRouter.cloudApiKey = keyVal;

    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/core/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const d = await res.json();
      if (typeof showToast === 'function') showToast(d.msg || (d.ok ? '已保存' : '保存失败'));
      if (d.ok && typeof pollStatus === 'function') setTimeout(pollStatus, 350);
    } catch (_) {
      if (typeof showToast === 'function') showToast('保存中枢节点配置失败');
    }
  };

  window.triggerWakeOnLan = async function () {
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/wol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const d = await res.json();
      if (typeof showToast === 'function') showToast(d.msg || (d.ok ? '⚡ WOL 魔术包已发送' : '发送失败'));
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 300);
    } catch (_) {
      if (typeof showToast === 'function') showToast('发送 WOL 魔术包失败');
    }
  };

  window.triggerVoiceHudDemo = async function () {
    if (el('modalCore')) el('modalCore').classList.remove('open');
    if (typeof doAction === 'function') await doAction('demo-voice');
  };

  window.sendVoiceTextCommand = async function () {
    const inp = el('coreVoiceTestInput');
    const txt = inp ? inp.value.trim() : '';
    if (!txt) {
      if (typeof showToast === 'function') showToast('请输入一条语音指令进行测试');
      return;
    }
    if (el('modalCore')) el('modalCore').classList.remove('open');
    try {
      const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
      const res = await fetcher('./api/assistant/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: txt, wakeWord: '小七小七' })
      });
      const d = await res.json();
      if (inp) inp.value = '';
      if (typeof pollStatus === 'function') setTimeout(pollStatus, 250);
      if (typeof showToast === 'function') showToast(d.reply || (d.ok ? '已执行' : '执行失败'));
    } catch (_) {
      if (typeof showToast === 'function') showToast('指令发送失败');
    }
  };
})();
