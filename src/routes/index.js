// =========================================================================
// Desk Core · 分域 HTTP 路由总装配入口 (src/routes/index.js)
// =========================================================================

'use strict';

const { createActionRoutes } = require('./action-routes');
const { createConfigRoutes } = require('./config-routes');
const { createVoiceRoutes } = require('./voice-routes');
const { createDataRoutes } = require('./data-routes');

const REQUIRED_CTX_KEYS = [
  'PORT', 'CONFIG_FILE', 'getAppConfig', 'saveConfig', 'isAuthRequired', 'isExtEnabled',
  'isLoopbackIP', 'isSafeLoopbackBypass', 'isLoopbackTokenRequired', 'isRequestAuthorized',
  'validateExternalHttpUrl', 'guardCustomActionsWrite', 'normalizeUiConfig', 'normalizeExtensions',
  'normalizePcNode', 'normalizeAiRouter', 'normalizeTtsConfig', 'sanitizeTtsConfigForPublic',
  'normalizeVoicePrefs', 'normalizeSensorAutomation', 'maskSecret', 'isSafeTtsEndpointUrl',
  'verifyResolvedEndpointDns', 'sanitizeSpeakerByOrigin', 'ttsRateLimiter', 'ttsConcurrencyLimiter',
  'synthesizeWithFallback', 'edgeTts', 'voiceBus', 'voiceDuck', 'auditLog', 'assistant',
  'pcDock', 'pcState', 'wol', 'smartWakePc', 'reminders', 'parseReminderActionSpec',
  'lifeMemory', 'miHealth', 'notifyMgr', 'sensorMgr', 'statusBuilder', 'geocodeCity',
  'fetchPublicJsonWithTimeout', 'syncLifeMemoryWithPc', 'appendSharedLifeMemo',
  'syncMiHealthWithPc', 'refreshWidgets', 'getLocalClipboard', 'setLocalClipboard',
  'readBody', 'sendJson'
];

function createCoreRouteHandlers(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('createCoreRouteHandlers requires a context object');
  }
  const missingKeys = REQUIRED_CTX_KEYS.filter(k => ctx[k] === undefined);
  if (missingKeys.length > 0) {
    throw new Error(`createCoreRouteHandlers missing required context keys: ${missingKeys.join(', ')}`);
  }
  const {
    PORT,
    CONFIG_FILE,
    getAppConfig,
    saveConfig,
    isAuthRequired,
    isExtEnabled,
    isLoopbackIP,
    isSafeLoopbackBypass,
    isLoopbackTokenRequired,
    isRequestAuthorized,
    validateExternalHttpUrl,
    guardCustomActionsWrite,
    normalizeUiConfig,
    normalizeExtensions,
    normalizePcNode,
    normalizeAiRouter,
    normalizeTtsConfig,
    sanitizeTtsConfigForPublic,
    normalizeVoicePrefs,
    normalizeSensorAutomation,
    maskSecret,
    isSafeTtsEndpointUrl,
    verifyResolvedEndpointDns,
    sanitizeSpeakerByOrigin,
    ttsRateLimiter,
    ttsConcurrencyLimiter,
    synthesizeWithFallback,
    edgeTts,
    voiceBus,
    voiceDuck,
    auditLog,
    assistant,
    pcDock,
    pcState,
    wol,
    smartWakePc,
    reminders,
    parseReminderActionSpec,
    lifeMemory,
    miHealth,
    notifyMgr,
    sensorMgr,
    statusBuilder,
    geocodeCity,
    fetchPublicJsonWithTimeout,
    syncLifeMemoryWithPc,
    appendSharedLifeMemo,
    syncMiHealthWithPc,
    refreshWidgets,
    getLocalClipboard,
    setLocalClipboard,
    readBody,
    sendJson
  } = ctx;

  const { executeCoreWebhook, handleActionRoutes } = createActionRoutes({
    PORT,
    getAppConfig,
    validateExternalHttpUrl,
    smartWakePc,
    wol,
    pcDock,
    pcState,
    voiceBus,
    updateVoiceState: (patch) => voiceBus.updateVoiceState(patch),
    sampleEdgeTelemetry: () => statusBuilder.sampleEdgeTelemetry(),
    sampleWeather: (force) => statusBuilder.sampleWeather(force),
    getLocalWeather: () => statusBuilder.getLocalWeather(),
    refreshWidgets,
    readBody,
    sendJson
  });

  const handleConfigRoutes = createConfigRoutes({
    PORT,
    CONFIG_FILE,
    getAppConfig,
    saveConfig,
    isAuthRequired,
    isExtEnabled,
    isSafeLoopbackBypass,
    guardCustomActionsWrite,
    normalizeUiConfig,
    normalizeExtensions,
    normalizePcNode,
    normalizeAiRouter,
    normalizeTtsConfig,
    sanitizeTtsConfigForPublic,
    normalizeVoicePrefs,
    normalizeSensorAutomation,
    maskSecret,
    isSafeTtsEndpointUrl,
    verifyResolvedEndpointDns,
    auditLog,
    assistant,
    edgeTts,
    pcDock,
    pcState,
    refreshWidgets,
    broadcastVoiceCancel: (reason) => voiceBus.broadcastVoiceCancel(reason),
    clearLeaveStandbyTimer: () => sensorMgr.clearLeaveStandbyTimer(),
    syncLifeMemoryWithPc,
    syncMiHealthWithPc,
    readBody,
    sendJson
  });

  const handleVoiceRoutes = createVoiceRoutes({
    PORT,
    CONFIG_FILE,
    getAppConfig,
    saveConfig,
    isAuthRequired,
    isExtEnabled,
    isLoopbackIP,
    isSafeLoopbackBypass,
    isLoopbackTokenRequired,
    isRequestAuthorized,
    normalizeAiRouter,
    normalizeTtsConfig,
    normalizeVoicePrefs,
    sanitizeSpeakerByOrigin,
    ttsRateLimiter,
    ttsConcurrencyLimiter,
    synthesizeWithFallback,
    edgeTts,
    voiceBus,
    voiceDuck,
    auditLog,
    assistant,
    pcDock,
    pcState,
    wol,
    smartWakePc,
    reminders,
    parseReminderActionSpec,
    lifeMemory,
    miHealth,
    addLocalNotification: (p) => notifyMgr.addLocalNotification(p),
    getMergedNotifications: () => notifyMgr.getMergedNotifications(),
    clearAllNotifications: () => notifyMgr.clearAllNotifications(),
    buildUnifiedStatus: (opts) => statusBuilder.buildUnifiedStatus(opts),
    readNotes: () => notifyMgr.readNotes(),
    writeNotes: (t) => notifyMgr.writeNotes(t),
    appendSharedLifeMemo,
    executeCoreWebhook,
    dispatchUiCommand: (a, p) => voiceBus.dispatchUiCommand(a, p),
    broadcastSseRaw: (e, p, o) => voiceBus.broadcastSseRaw(e, p, o),
    broadcastVoiceCancel: (r) => voiceBus.broadcastVoiceCancel(r),
    settlePendingVoiceAsk: (id, r) => voiceBus.settlePendingVoiceAsk(id, r),
    updateVoiceState: (p) => voiceBus.updateVoiceState(p),
    getConnectedVoiceClientCount: () => voiceBus.getConnectedVoiceClientCount(),
    getConnectedUiClientCount: () => voiceBus.getConnectedUiClientCount(),
    readBody,
    sendJson
  });

  const handleDataRoutes = createDataRoutes({
    PORT,
    CONFIG_FILE,
    getAppConfig,
    saveConfig,
    isExtEnabled,
    lifeMemory,
    miHealth,
    reminders,
    voiceBus,
    auditLog,
    pcDock,
    pcState,
    syncLifeMemoryWithPc,
    appendSharedLifeMemo,
    syncMiHealthWithPc,
    sampleWeather: (force) => statusBuilder.sampleWeather(force),
    getLocalWeather: () => statusBuilder.getLocalWeather(),
    geocodeCity,
    fetchJsonWithTimeout: fetchPublicJsonWithTimeout,
    getMergedNotifications: () => notifyMgr.getMergedNotifications(),
    getNotifyClearedBefore: () => notifyMgr.getClearedBefore(),
    clearAllNotifications: () => notifyMgr.clearAllNotifications(),
    addLocalNotification: (p) => notifyMgr.addLocalNotification(p),
    getLocalClipboard,
    setLocalClipboard,
    readNotes: () => notifyMgr.readNotes(),
    writeNotes: (t) => notifyMgr.writeNotes(t),
    reportSensor: (p) => sensorMgr.reportSensor(p),
    getSensorsSummary: () => sensorMgr.getSensorsSummary(),
    readBody,
    sendJson
  });

  return [handleConfigRoutes, handleVoiceRoutes, handleDataRoutes, handleActionRoutes];
}

module.exports = { createCoreRouteHandlers };
