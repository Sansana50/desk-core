// =========================================================================
// Desk Core · 本地传感器总线、毫米波雷达在场联动与 EC11 物理旋钮控制 (src/sensor-manager.js)
// =========================================================================

'use strict';

const fs = require('fs');

function createSensorManager({
  sensorsFile,
  isExtEnabled,
  getSensorAutomation,
  writeJsonAtomicSync,
  dispatchUiCommand,
  broadcastVoiceCancel,
  voiceBus,
  settlePendingVoiceAsk,
  auditLog,
  pcState,
  pcDock
}) {
  let sensorMap = loadSensors();
  let leaveStandbyTimer = null;
  let lastKnobForwardErrLogAt = 0;

  function loadSensors() {
    try {
      if (fs.existsSync(sensorsFile)) {
        const obj = JSON.parse(fs.readFileSync(sensorsFile, 'utf8'));
        if (obj && typeof obj === 'object') return obj;
      }
    } catch (_) {}
    return {};
  }

  function saveSensors() {
    writeJsonAtomicSync(sensorsFile, sensorMap);
  }

  function clearLeaveStandbyTimer() {
    if (leaveStandbyTimer) {
      clearTimeout(leaveStandbyTimer);
      leaveStandbyTimer = null;
    }
  }

  function handlePresenceTransition(prevPresence, nextPresence, device) {
    if (!isExtEnabled('esp32')) {
      clearLeaveStandbyTimer();
      return;
    }
    if (typeof nextPresence !== 'boolean') return;
    const autoCfg = getSensorAutomation();
    if (nextPresence === true) {
      clearLeaveStandbyTimer();
      if (prevPresence !== true && autoCfg.wakeOnPresence) {
        dispatchUiCommand('wake-standby', { device });
      }
    } else if (nextPresence === false && prevPresence === true) {
      clearLeaveStandbyTimer();
      if (autoCfg.standbyOnLeaveSec > 0) {
        leaveStandbyTimer = setTimeout(() => {
          leaveStandbyTimer = null;
          dispatchUiCommand('enter-standby', { device });
        }, autoCfg.standbyOnLeaveSec * 1000);
        if (typeof leaveStandbyTimer.unref === 'function') leaveStandbyTimer.unref();
      }
    }
  }

  function forwardKnobVolumeToPc(pcAct, steps) {
    let chain = Promise.resolve();
    for (let i = 0; i < steps; i++) {
      chain = chain.then(() => pcDock.proxyPcJson('/api/action', 'POST', { action: pcAct }, 2500));
    }
    chain.catch((err) => {
      const now = Date.now();
      if (now - lastKnobForwardErrLogAt > 10000) {
        lastKnobForwardErrLogAt = now;
        console.warn(`[esp32-knob] forward ${pcAct} x${steps} failed:`, (err && err.message) || err);
      }
    });
  }

  function handleSensorKnobEvent(knobEventRaw, device, knobStepsRaw, targetAskIdRaw) {
    const ev = String(knobEventRaw || '').trim().toLowerCase();
    if (!ev) return null;
    const steps = Math.max(1, Math.min(3, parseInt(knobStepsRaw, 10) || 1));
    const requestedAskId = String(targetAskIdRaw || '').trim().slice(0, 64);
    const knobActor = { channel: 'esp32-knob', device, verified: false, isOwner: null, score: null };

    if (ev === 'click') {
      const activeAskId = voiceBus.getActiveVoiceAskId();
      if (activeAskId && voiceBus.hasPendingVoiceAsk(activeAskId)) {
        const targetAskId = activeAskId;
        const activeEntry = voiceBus.getPendingVoiceAsk(targetAskId);
        // 若调用方显式指定 askId 且已过期/不匹配，直接忽略，避免误批下一题
        if (requestedAskId && requestedAskId !== targetAskId) {
          return { event: 'click', action: 'stale_ask_ignored', requestedAskId, activeAskId: targetAskId };
        }
        // 仅确认/审批型提问（kind === 'confirm'）允许物理旋钮短按批准；开放式提问只唤醒屏幕
        if (!activeEntry || activeEntry.kind !== 'confirm') {
          dispatchUiCommand('wake-standby', 'esp32-knob');
          return { event: 'click', action: 'wake_only_open_ask', askId: targetAskId, kind: (activeEntry && activeEntry.kind) || 'open' };
        }
        // 高风险审批（riskLevel === 'high'）禁止裸旋钮一键批准，必须由主人声纹或已认证屏幕触摸确认
        if (activeEntry.riskLevel === 'high') {
          dispatchUiCommand('wake-standby', 'esp32-knob-high-risk');
          auditLog.append({
            type: 'knob_high_risk_blocked',
            askId: targetAskId,
            kind: activeEntry.kind,
            riskLevel: 'high',
            source: activeEntry.source,
            reason: 'high_risk_requires_voice_or_touch',
            speaker: knobActor
          });
          return { event: 'click', action: 'high_risk_blocked', askId: targetAskId, riskLevel: 'high' };
        }
        const settled = settlePendingVoiceAsk(targetAskId, {
          ok: true,
          askId: targetAskId,
          answered: true,
          approved: true,
          inputMethod: 'knob',
          text: '已通过物理旋钮确认批准',
          reason: 'knob_confirm',
          speaker: knobActor
        });
        dispatchUiCommand('wake-standby', 'esp32-knob-confirm');
        return { event: 'click', action: 'ask_confirmed', askId: targetAskId, settled };
      }
      if (requestedAskId) {
        return { event: 'click', action: 'stale_ask_ignored', requestedAskId, activeAskId: null };
      }
      dispatchUiCommand('wake-standby', 'esp32-knob');
      return { event: 'click', action: 'wake' };
    }

    if (ev === 'long_press') {
      const activeAskId = voiceBus.getActiveVoiceAskId();
      if (activeAskId && voiceBus.hasPendingVoiceAsk(activeAskId)) {
        const targetAskId = activeAskId;
        if (requestedAskId && requestedAskId !== targetAskId) {
          return { event: 'long_press', action: 'stale_ask_ignored', requestedAskId, activeAskId: targetAskId };
        }
        const settled = settlePendingVoiceAsk(targetAskId, {
          ok: true,
          askId: targetAskId,
          answered: false,
          approved: false,
          inputMethod: 'knob',
          text: '',
          reason: 'knob_reject',
          speaker: knobActor
        });
        return { event: 'long_press', action: 'ask_rejected', askId: targetAskId, settled };
      }
      if (requestedAskId) {
        return { event: 'long_press', action: 'stale_ask_ignored', requestedAskId, activeAskId: null };
      }
      const seq = broadcastVoiceCancel('esp32-knob');
      return { event: 'long_press', action: 'voice_canceled', seq };
    }

    if (ev === 'cw' || ev === 'ccw') {
      const pcAct = ev === 'cw' ? 'vol-up' : 'vol-down';
      if (pcState.online) {
        forwardKnobVolumeToPc(pcAct, steps);
        return { event: ev, action: pcAct, steps, forwardedToPc: true };
      }
      return { event: ev, action: pcAct, steps, forwardedToPc: false };
    }

    return null;
  }

  const MAX_SENSOR_DEVICES = 32;

  function pruneSensorMap() {
    const keys = Object.keys(sensorMap);
    if (keys.length <= MAX_SENSOR_DEVICES) return;
    keys.sort((a, b) => Number((sensorMap[a] && sensorMap[a].updatedAt) || 0) - Number((sensorMap[b] && sensorMap[b].updatedAt) || 0));
    const excess = keys.length - MAX_SENSOR_DEVICES;
    for (let i = 0; i < excess; i++) {
      delete sensorMap[keys[i]];
    }
  }

  function reportSensor(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const device = String(p.device || p.id || 'esp32-desk').trim().slice(0, 32) || 'esp32-desk';
    const prev = sensorMap[device] || null;
    const prevPresence = prev ? prev.presence : null;
    const hasTelemetry = (p.tempC != null && Number.isFinite(Number(p.tempC)))
      || (p.humidity != null && Number.isFinite(Number(p.humidity)))
      || (p.lightLux != null && Number.isFinite(Number(p.lightLux)))
      || (p.batteryPct != null && Number.isFinite(Number(p.batteryPct)));
    const presenceProvided = typeof p.presence === 'boolean';
    const presenceChanged = presenceProvided && p.presence !== prevPresence;
    const isPureKnobEvent = !!String(p.knobEvent || '').trim() && !hasTelemetry && !presenceChanged;

    const entry = {
      device,
      label: String(p.label || (prev && prev.label) || device).trim().slice(0, 24),
      tempC: p.tempC != null && Number.isFinite(Number(p.tempC)) ? +Number(p.tempC).toFixed(1) : (prev ? prev.tempC : null),
      humidity: p.humidity != null && Number.isFinite(Number(p.humidity)) ? Math.round(Number(p.humidity)) : (prev ? prev.humidity : null),
      presence: presenceProvided ? p.presence : (prev ? prev.presence : null),
      lightLux: p.lightLux != null && Number.isFinite(Number(p.lightLux)) ? Math.round(Number(p.lightLux)) : (prev ? prev.lightLux : null),
      batteryPct: p.batteryPct != null && Number.isFinite(Number(p.batteryPct)) ? Math.round(Number(p.batteryPct)) : (prev ? prev.batteryPct : null),
      updatedAt: Date.now()
    };
    sensorMap[device] = entry;
    pruneSensorMap();
    // 纯旋钮控制事件跳过同步写盘，降低 Flash 写入与按键延迟
    if (!isPureKnobEvent) saveSensors();
    handlePresenceTransition(prevPresence, entry.presence, device);
    const knobAction = handleSensorKnobEvent(p.knobEvent, device, p.knobSteps, p.askId);
    return { entry, knobAction };
  }

  function getSensorsSummary() {
    if (!isExtEnabled('esp32')) {
      return { primary: null, list: [], disabled: true };
    }
    const now = Date.now();
    const list = Object.values(sensorMap).map(s => ({
      ...s,
      online: (now - (s.updatedAt || 0)) < 5 * 60 * 1000
    })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const primary = list.find(s => s.online && (s.tempC != null || s.humidity != null || s.presence !== null)) || list[0] || null;
    return { primary, list };
  }

  return {
    reportSensor,
    getSensorsSummary,
    clearLeaveStandbyTimer
  };
}

module.exports = { createSensorManager };
