// =========================================================================
// Desk Core · 本地天气采样、边缘硬件遥测与 /api/status 统一状态装配 (src/status-builder.js)
// =========================================================================

'use strict';

const fs = require('fs');
const os = require('os');

function getCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

function createStatusBuilder(deps) {
  const {
    CORE_VERSION,
    PORT,
    CONFIG_FILE,
    WEATHER_CACHE_FILE,
    DEFAULT_CORE_CONFIG,
    getAppConfig,
    saveConfig,
    getAuthToken,
  isAuthRequired,
    isExtEnabled,
    normalizeSensorAutomation,
    normalizeExtensions,
    normalizeVoicePrefs,
    writeJsonAtomicSync,
    readEdgeMemory,
    mapWmoWeather,
    resolveAutoLocation,
    fetchPublicJson,
    getCachedWidgets,
    getMergedNotifications,
    getSensorsSummary,
    getNetworkUrls,
    pcDock,
    pcState,
    voiceBus,
    voiceDuck,
    assistant,
    lifeMemory,
    miHealth,
    reminders
  } = deps;

  let localWeather = null;
  try {
    if (fs.existsSync(WEATHER_CACHE_FILE)) {
      const cachedW = JSON.parse(fs.readFileSync(WEATHER_CACHE_FILE, 'utf8'));
      if (cachedW && typeof cachedW.tempC === 'number') localWeather = cachedW;
    }
  } catch (_) {}

  let prevEdgeCpu = getCpuTotals();
  let edgeTelemetry = {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuCores: (os.cpus() || []).length || 1,
    cpuPercent: 0,
    memTotalGB: 0,
    memUsedGB: 0,
    memAvailableGB: 0,
    memFreeGB: 0,
    memCacheGB: 0,
    memPercent: 0,
    swapTotalGB: 0,
    swapUsedGB: 0,
    memSource: 'os-freemem',
    uptimeSec: 0
  };

  function sampleEdgeTelemetry() {
    const now = getCpuTotals();
    const dTotal = now.total - prevEdgeCpu.total;
    const dIdle = now.idle - prevEdgeCpu.idle;
    prevEdgeCpu = now;
    const pct = dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0;
    const mem = readEdgeMemory();
    edgeTelemetry = {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuCores: (os.cpus() || []).length || 1,
      cpuPercent: pct,
      ...mem,
      uptimeSec: Math.floor(process.uptime())
    };
  }

  async function sampleWeather(forceGeo = false) {
    try {
      const appConfig = getAppConfig();
      if (!appConfig.weather) appConfig.weather = { ...DEFAULT_CORE_CONFIG.weather };
      const wCfg = appConfig.weather;
      if (wCfg.auto && (forceGeo || wCfg.lat == null || wCfg.lon == null)) {
        const loc = await resolveAutoLocation(fetchPublicJson);
        if (loc) {
          wCfg.city = loc.city;
          wCfg.lat = loc.lat;
          wCfg.lon = loc.lon;
          saveConfig(CONFIG_FILE, appConfig);
        }
      }
      if (wCfg.lat == null || wCfg.lon == null) return false;
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${wCfg.lat}&longitude=${wCfg.lon}`
        + `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day`
        + `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max`
        + `&timezone=auto&forecast_days=1`;
      const data = await fetchPublicJson(u, 10000);
      if (data && data.current) {
        const cur = data.current;
        const daily = data.daily || {};
        const desc = mapWmoWeather(cur.weather_code, cur.is_day);
        localWeather = {
          city: wCfg.city || '本地',
          auto: !!wCfg.auto,
          tempC: Math.round(Number(cur.temperature_2m)),
          feelsC: Math.round(Number(cur.apparent_temperature)),
          humidity: Math.round(Number(cur.relative_humidity_2m)),
          windKmh: Math.round(Number(cur.wind_speed_10m)),
          highC: Array.isArray(daily.temperature_2m_max) ? Math.round(Number(daily.temperature_2m_max[0])) : null,
          lowC: Array.isArray(daily.temperature_2m_min) ? Math.round(Number(daily.temperature_2m_min[0])) : null,
          rainProb: Array.isArray(daily.precipitation_probability_max) ? Math.round(Number(daily.precipitation_probability_max[0])) : null,
          text: desc.text,
          icon: desc.icon,
          isDay: cur.is_day !== 0,
          updatedAt: Date.now()
        };
        writeJsonAtomicSync(WEATHER_CACHE_FILE, localWeather);
        return true;
      }
    } catch (err) {
      console.error('[DeskCore] Weather error:', err && err.message);
    }
    return false;
  }

  function buildUnifiedStatus({ includeBrowserNonce = false, scheme = 'http' } = {}) {
    const appConfig = getAppConfig();
    const pc = pcState.online && pcState.status ? pcState.status : null;
    const mergedNotifies = getMergedNotifications();
    const sensors = getSensorsSummary();
    const compute = pcDock.getComputeRouteInfo();
    const waking = !pcState.online && pcState.wakingUntil > Date.now();
    const effScheme = scheme === 'https' ? 'https' : 'http';
    const urls = getNetworkUrls({ scheme: effScheme });
    const primaryLan = urls.find(u => u.type === 'lan') || urls[0];

    const baseHost = pc && pc.host ? pc.host : {
      hostname: edgeTelemetry.hostname,
      systemDrive: 'EDGE',
      cpuModel: 'Edge Core (' + edgeTelemetry.arch + ')',
      cpuCores: edgeTelemetry.cpuCores,
      cpuPercent: edgeTelemetry.cpuPercent,
      cpuHistory: [],
      memTotalGB: edgeTelemetry.memTotalGB,
      memUsedGB: edgeTelemetry.memUsedGB,
      memFreeGB: edgeTelemetry.memAvailableGB || +(Math.max(0, edgeTelemetry.memTotalGB - edgeTelemetry.memUsedGB)).toFixed(1),
      memPercent: edgeTelemetry.memPercent,
      uptimeSec: edgeTelemetry.uptimeSec,
      gpu: null,
      disks: [],
      net: { rxBps: 0, txBps: 0, history: [] }
    };

    const cachedWidgets = getCachedWidgets();
    const effWidgets = cachedWidgets.length > 0
      ? cachedWidgets
      : ((pc && Array.isArray(pc.widgets)) ? pc.widgets : []);

    return {
      appVersion: CORE_VERSION,
      authRequired: typeof isAuthRequired === 'function' ? !!isAuthRequired() : !!getAuthToken(),
      uiConfig: appConfig.ui,
      detected: pc && pc.detected ? pc.detected : {
        tailscale: false,
        spacedesk: false,
        sunshine: false,
        rdp: false,
        gpuNvidia: false
      },
      host: baseHost,
      services: pc && pc.services ? pc.services : {
        tailscale: false,
        spacedesk: false,
        sunshine: false,
        rdp: false
      },
      tailscale: pc && pc.tailscale ? pc.tailscale : { self: null, peers: [], updatedAt: 0 },
      widgets: effWidgets,
      weather: localWeather || (pc && pc.weather) || null,
      media: pc && pc.media ? pc.media : {
        active: false,
        playing: false,
        title: '',
        artist: '',
        album: '',
        app: '',
        hasCover: false,
        coverVer: 0
      },
      notifyMeta: {
        count: mergedNotifies.length,
        latestId: mergedNotifies[0] ? mergedNotifies[0].id : '',
        latest: mergedNotifies[0] || null
      },
      core: {
        isCore: true,
        version: CORE_VERSION,
        mode: pcState.online ? 'pc-docked' : (waking ? 'waking' : 'autonomous'),
        pcOnline: pcState.online,
        pcName: appConfig.pcNode.name,
        pcBaseUrl: appConfig.pcNode.baseUrl,
        pcMac: appConfig.pcNode.mac,
        pcBroadcast: appConfig.pcNode.broadcast,
        pcComputeUrl: appConfig.pcNode.computeUrl,
        pcLatencyMs: pcState.latencyMs,
        pcLastSeenAt: pcState.lastSeenAt,
        waking,
        edge: {
          ...edgeTelemetry,
          lanIp: primaryLan ? primaryLan.ip : '127.0.0.1',
          port: PORT,
          scheme: effScheme
        },
        compute,
        sensors,
        sensorAutomation: normalizeSensorAutomation(appConfig.sensorAutomation),
        extensions: normalizeExtensions(appConfig.extensions),
        voice: isExtEnabled('voice') ? voiceBus.getVoiceState() : { ...voiceBus.getVoiceState(), state: 'idle', ask: null, disabled: true },
        voiceClients: voiceBus.getConnectedVoiceClientCount(),
        uiClients: voiceBus.getConnectedUiClientCount(),
        activeAsk: isExtEnabled('voice') ? voiceBus.getActiveAskSnapshot({ includeBrowserNonce }) : null,
        voicePrefs: normalizeVoicePrefs(appConfig.voice),
        memory: assistant.getMemoryStats(),
        lifeMemory: { ...lifeMemory.getSummary(), disabled: !isExtEnabled('lifeMemory') },
        miHealth: { ...miHealth.getSnapshot(), disabled: !isExtEnabled('miHealth') },
        reminders: reminders.getActive().slice(0, 12),
        pcMediaDucked: voiceDuck.isActive(),
        uiCommand: voiceBus.getLatestUiCommand()
      },
      updatedAt: Date.now()
    };
  }

  return {
    sampleEdgeTelemetry,
    sampleWeather,
    getLocalWeather: () => localWeather,
    buildUnifiedStatus
  };
}

module.exports = { createStatusBuilder };
