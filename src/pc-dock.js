// =========================================================================
// Desk Core · PC 无线算力坞心跳探测、热挂载代理与算力路由模块 (src/pc-dock.js)
// =========================================================================

'use strict';

const { pinnedFetch } = require('./outbound-fetch');

function createPcDockController({
  getPcNodeConfig,
  getAiRouterConfig,
  fetchJson,
  selfPort = 0,
  onPcNotifications,
  onPcMemoryMeta,
  onPcOnline,
  onPcStatus,
  nowFn = () => Date.now()
}) {
  const pcState = {
    online: false,
    latencyMs: null,
    lastSeenAt: 0,
    lastError: '',
    wakingUntil: 0,
    status: null,
    aiServiceOnline: false,
    lastAiProbeAt: 0
  };

  let lastPcNotifyId = '';
  let lastPcMemoryVer = '';
  let pcPollTimer = null;

  function getPcHeaders() {
    const nodeCfg = getPcNodeConfig() || {};
    const h = { 'User-Agent': 'DeskCore/2.1' };
    if (nodeCfg.token) {
      h['X-DeskHub-Token'] = nodeCfg.token;
    }
    return h;
  }

  async function probePcAiService() {
    const nodeCfg = getPcNodeConfig() || {};
    const url = nodeCfg.computeUrl;
    if (!url || !pcState.online) {
      pcState.aiServiceOnline = false;
      return;
    }
    const now = nowFn();
    if (now - pcState.lastAiProbeAt < 15000) return;
    pcState.lastAiProbeAt = now;
    try {
      const target = /\/(api|health)/i.test(url) ? url : (url + '/api/tags');
      const r = await pinnedFetch(target, { timeoutMs: 1200, selfPort, allowLocalhost: true, allowPrivateLan: true, maxBytes: 128 * 1024 });
      pcState.aiServiceOnline = r.ok;
      if (typeof r.destroy === 'function') r.destroy();
    } catch (_) {
      pcState.aiServiceOnline = false;
    }
  }

  async function fetchFreshStatus(timeoutMs = 1100) {
    const nodeCfg = getPcNodeConfig() || {};
    if (!nodeCfg.baseUrl) return null;
    try {
      const fresh = await fetchJson(nodeCfg.baseUrl + '/api/status', timeoutMs, getPcHeaders());
      if (fresh && fresh.host) {
        pcState.status = fresh;
        pcState.lastSeenAt = nowFn();
        return fresh;
      }
    } catch (_) {}
    return null;
  }

  async function pollPcNodeOnce() {
    const nodeCfg = getPcNodeConfig();
    if (!nodeCfg || !nodeCfg.enabled || !nodeCfg.baseUrl) {
      pcState.online = false;
      pcState.status = null;
      pcState.aiServiceOnline = false;
      return;
    }
    const t0 = nowFn();
    try {
      const data = await fetchJson(nodeCfg.baseUrl + '/api/status', 2600, getPcHeaders());
      if (data && data.host) {
        const wasOffline = !pcState.online;
        pcState.online = true;
        pcState.latencyMs = nowFn() - t0;
        pcState.lastSeenAt = nowFn();
        pcState.lastError = '';
        pcState.wakingUntil = 0;
        pcState.status = data;
        if (typeof onPcStatus === 'function') {
          try { onPcStatus(data); } catch (_) {}
        }

        const latestPcId = data.notifyMeta && data.notifyMeta.latestId ? String(data.notifyMeta.latestId) : '';
        if (wasOffline || (latestPcId && latestPcId !== lastPcNotifyId)) {
          lastPcNotifyId = latestPcId;
          try {
            const nr = await fetchJson(nodeCfg.baseUrl + '/api/notifications', 2600, getPcHeaders());
            if (nr && Array.isArray(nr.items) && typeof onPcNotifications === 'function') {
              onPcNotifications(nr.items.map(item => ({ ...item, id: 'pc-' + item.id })));
            }
          } catch (_) {}
        }

        // 同步共享生活记忆目录（仅当 PC 首次上线或文件指纹发生变化时拉取）
        const memMeta = data.memoryMeta && typeof data.memoryMeta === 'object' ? data.memoryMeta : null;
        const memVer = memMeta && memMeta.version ? String(memMeta.version) : '';
        if (wasOffline && typeof onPcOnline === 'function') {
          Promise.resolve(onPcOnline(memMeta)).catch(() => {});
        } else if (memMeta && memMeta.exists && memVer !== lastPcMemoryVer && typeof onPcMemoryMeta === 'function') {
          lastPcMemoryVer = memVer;
          Promise.resolve(onPcMemoryMeta(memMeta)).catch(() => {});
        }
        if (memVer) lastPcMemoryVer = memVer;

        probePcAiService();
        return;
      }
      throw new Error('Invalid PC status payload');
    } catch (err) {
      pcState.online = false;
      pcState.latencyMs = null;
      pcState.lastError = err && err.message ? err.message : 'unreachable';
      pcState.aiServiceOnline = false;
    }
  }

  function schedulePcPoll() {
    clearTimeout(pcPollTimer);
    const now = nowFn();
    const waking = pcState.wakingUntil > now;
    const delay = waking ? 2000 : (pcState.online ? 3000 : 8000);
    pcPollTimer = setTimeout(async () => {
      await pollPcNodeOnce();
      schedulePcPoll();
    }, delay);
  }

  function markWaking(durationMs = 90000) {
    pcState.wakingUntil = nowFn() + durationMs;
    schedulePcPoll();
  }

  function stopPolling() {
    clearTimeout(pcPollTimer);
    pcPollTimer = null;
  }

  async function proxyPcJson(endpoint, method = 'GET', bodyObj = null, timeoutMs = 4500) {
    const nodeCfg = getPcNodeConfig() || {};
    if (!pcState.online || !nodeCfg.baseUrl) {
      return { ok: false, offline: true, msg: '主力主机当前离线，请先点击「⚡ 一键开机」唤醒' };
    }
    try {
      const opts = {
        method,
        timeoutMs,
        selfPort,
        allowLocalhost: true,
        allowPrivateLan: true,
        maxBytes: 4 * 1024 * 1024,
        headers: { ...getPcHeaders() }
      };
      if (bodyObj !== null && method !== 'GET') {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(bodyObj);
      }
      const r = await pinnedFetch(nodeCfg.baseUrl + endpoint, opts);
      const data = await r.json().catch(() => ({ ok: r.ok }));
      return { status: r.status, ...data };
    } catch (err) {
      return { ok: false, msg: '连接主机节点失败：' + (err && err.message) };
    }
  }

  function getComputeRouteInfo() {
    const ai = getAiRouterConfig() || {};
    const goConfigured = !!String(ai.opencodeGoApiKey || '').trim();
    const cloudConfigured = goConfigured || !!(ai.cloudApiBase && ai.cloudApiKey);
    const pcGpuName = (pcState.online && pcState.status && pcState.status.host && pcState.status.host.gpu && pcState.status.host.gpu.name)
      ? pcState.status.host.gpu.name : null;

    let activeRoute = 'edge-only';
    let labelZh = '边缘自治';
    let labelEn = 'Edge Only';

    if (pcState.online && ai.preferPcCompute && pcState.aiServiceOnline && ai.pcAiModel) {
      activeRoute = 'pc-gpu-ai';
      labelZh = pcGpuName ? `${pcGpuName} AI 在线` : '主机本地 AI';
      labelEn = pcGpuName ? `${pcGpuName} AI Ready` : 'PC Local AI';
    } else if (ai.provider === 'opencode-go' && goConfigured) {
      activeRoute = 'opencode-go';
      const shortGo = (ai.opencodeGoModel || 'deepseek-v4.1-flash').split('/').pop();
      labelZh = `Go · ${shortGo}`;
      labelEn = `Go · ${shortGo}`;
    } else if (pcState.online && ai.preferPcCompute) {
      if (pcGpuName) {
        activeRoute = 'pc-docked';
        labelZh = `${pcGpuName} 算力坞`;
        labelEn = `${pcGpuName} Docked`;
      } else {
        activeRoute = 'pc-docked';
        labelZh = '主机算力已挂载';
        labelEn = 'PC Docked';
      }
    } else if (goConfigured && ai.provider !== 'cloud-only' && ai.provider !== 'cloud') {
      activeRoute = 'opencode-go';
      const shortGo = (ai.opencodeGoModel || 'deepseek-v4.1-flash').split('/').pop();
      labelZh = `Go · ${shortGo}`;
      labelEn = `Go · ${shortGo}`;
    } else if (cloudConfigured) {
      activeRoute = 'cloud';
      labelZh = ai.cloudModel ? `云端 · ${ai.cloudModel}` : '云端 AI 待命';
      labelEn = ai.cloudModel ? `Cloud · ${ai.cloudModel}` : 'Cloud AI Ready';
    } else if (ai.provider === 'opencode') {
      activeRoute = 'opencode';
      const shortOc = (ai.opencodeModel || 'opencode').split('/').pop();
      labelZh = `OpenCode · ${shortOc}`;
      labelEn = `OpenCode · ${shortOc}`;
    } else if (ai.provider === 'cloud' || ai.provider === 'cloud-only') {
      activeRoute = 'edge-only';
      labelZh = '云端 AI 待配置';
      labelEn = 'Cloud AI Setup';
    } else {
      activeRoute = 'edge-only';
      labelZh = '独立自治中';
      labelEn = 'Autonomous';
    }

    return {
      activeRoute,
      labelZh,
      labelEn,
      gpuName: pcGpuName,
      pcAiServiceOnline: pcState.aiServiceOnline,
      goConfigured,
      cloudConfigured,
      voiceprintPolicy: ai.voiceprintPolicy || 'tiered',
      preferPcCompute: ai.preferPcCompute !== false
    };
  }

  return {
    state: pcState,
    getPcHeaders,
    probePcAiService,
    fetchFreshStatus,
    pollPcNodeOnce,
    schedulePcPoll,
    markWaking,
    stopPolling,
    proxyPcJson,
    getComputeRouteInfo
  };
}

module.exports = {
  createPcDockController
};
