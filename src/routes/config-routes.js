// =========================================================================
// Desk Core · 配置、拓展开关、声纹策略、TTS 与 AI 连通测试路由 (src/routes/config-routes.js)
// 单点守卫：统一执行改址防密钥外泄与出站 URL / DNS 安全校验，杜绝跨路由策略漂移。
// =========================================================================

'use strict';

function normalizeBaseUrlStr(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

/**
 * 严格判定请求体中是否提供了真实非空明文密钥（拦截纯空白字符串与非字符串类型绕过）
 */
function isExplicitSecret(val) {
  return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '******';
}

function createConfigRoutes(deps) {
  const {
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
    broadcastVoiceCancel,
    clearLeaveStandbyTimer,
    syncLifeMemoryWithPc,
    syncMiHealthWithPc,
    readBody,
    sendJson
  } = deps;

  /**
   * 统一不变量：修改任何带密钥的远程 BaseURL 时，必须显式提供新密钥或显式清除旧密钥，
   * 严禁将已存储的明文 API Key / 口令静默带往新地址（同步阻断两段式清空再设址绕过）。
   */
  function guardBaseUrlSecretChange({
    field,
    nextUrl,
    prevUrl,
    hasExplicitSecret,
    wantsClearSecret,
    hasSavedSecret,
    label,
    auditType = 'config_key_exfil_blocked'
  }) {
    const nextNorm = normalizeBaseUrlStr(nextUrl);
    const prevNorm = normalizeBaseUrlStr(prevUrl);
    if (nextNorm) {
      const chk = isSafeTtsEndpointUrl(nextNorm, { selfPort: PORT });
      if (!chk.ok) {
        return {
          ok: false,
          status: 400,
          payload: { ok: false, reason: 'invalid_base_url', msg: `${label} 校验失败：${chk.msg}` }
        };
      }
    }
    if (nextNorm && nextNorm !== prevNorm && !hasExplicitSecret && !wantsClearSecret && hasSavedSecret) {
      auditLog.append({ type: auditType, field, reason: 'custom_base_requires_explicit_key' });
      return {
        ok: false,
        status: 400,
        payload: {
          ok: false,
          reason: 'custom_base_requires_explicit_key',
          msg: `修改 ${label} 时，请显式填写新密钥或先清除旧密钥`
        }
      };
    }
    return { ok: true, nextNorm };
  }

  return async function handleConfigRoutes(ctx) {
    const { req, res, urlPath, parsedUrl, remoteIp, expectedTok } = ctx;
    const appConfig = getAppConfig();

    // 读取/保存 UI 配置
    if (urlPath === '/api/config' && req.method === 'GET') {
      const authReq = typeof isAuthRequired === 'function' ? !!isAuthRequired() : !!expectedTok;
      sendJson(res, 200, { ok: true, ui: appConfig.ui, authRequired: authReq });
      return true;
    }
    if (urlPath === '/api/config' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024, tooLargeMsg: '配置请求体过大' });
      if (!body) return true;
      const candidateUi = normalizeUiConfig({ ...appConfig.ui, ...(body.ui || body) });
      const guarded = guardCustomActionsWrite(candidateUi.customActions, appConfig.ui.customActions, {
        isLoopback: isSafeLoopbackBypass(req, remoteIp),
        tokenConfigured: !!expectedTok
      });
      candidateUi.customActions = guarded.actions;
      appConfig.ui = candidateUi;
      saveConfig(CONFIG_FILE, appConfig);
      refreshWidgets(true).catch(() => {});
      sendJson(res, 200, {
        ok: true,
        msg: guarded.blockedAppWrite ? '配置已保存（未配置口令时仅允许在本机新增应用路径宏）' : '中枢界面配置已保存',
        ui: appConfig.ui,
        blockedAppWrite: guarded.blockedAppWrite
      });
      return true;
    }

    // 读取/保存中枢核心节点与算力路由配置
    if (urlPath === '/api/core/config' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        pcNode: {
          ...appConfig.pcNode,
          token: '',
          hasToken: !!appConfig.pcNode.token,
          tokenMask: maskSecret(appConfig.pcNode.token)
        },
        aiRouter: {
          provider: appConfig.aiRouter.provider,
          preferPcCompute: appConfig.aiRouter.preferPcCompute,
          opencodeGoModel: appConfig.aiRouter.opencodeGoModel,
          opencodeGoBaseUrl: appConfig.aiRouter.opencodeGoBaseUrl,
          hasOpencodeGoKey: !!appConfig.aiRouter.opencodeGoApiKey,
          opencodeGoKeyMask: maskSecret(appConfig.aiRouter.opencodeGoApiKey),
          opencodeModel: appConfig.aiRouter.opencodeModel,
          opencodeServerUrl: appConfig.aiRouter.opencodeServerUrl,
          pcAiModel: appConfig.aiRouter.pcAiModel,
          cloudApiBase: appConfig.aiRouter.cloudApiBase,
          cloudModel: appConfig.aiRouter.cloudModel,
          hasCloudKey: !!appConfig.aiRouter.cloudApiKey,
          cloudKeyMask: maskSecret(appConfig.aiRouter.cloudApiKey),
          voiceprintPolicy: appConfig.aiRouter.voiceprintPolicy || 'tiered'
        },
        tts: sanitizeTtsConfigForPublic(appConfig.tts),
        voice: normalizeVoicePrefs(appConfig.voice),
        sensorAutomation: normalizeSensorAutomation(appConfig.sensorAutomation),
        extensions: normalizeExtensions(appConfig.extensions)
      });
      return true;
    }

    if (urlPath === '/api/core/config' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024 });
      if (!body) return true;

      // 暂存全部待提交片段，确保任一字段校验失败时内存 appConfig 零半提交污染
      let nextPcNode = null;
      let nextAiRouter = null;
      let nextTts = null;
      let nextVoice = null;
      let nextSensorAutomation = null;
      let nextExtensions = null;

      if (body.pcNode) {
        const mergedPc = { ...appConfig.pcNode, ...body.pcNode };
        const hasExplicitPcTok = isExplicitSecret(body.pcNode.token);
        const gPc = guardBaseUrlSecretChange({
          field: 'pcNode.baseUrl',
          nextUrl: mergedPc.baseUrl,
          prevUrl: appConfig.pcNode.baseUrl,
          hasExplicitSecret: hasExplicitPcTok,
          wantsClearSecret: !!body.pcNode.clearToken,
          hasSavedSecret: !!appConfig.pcNode.token,
          label: '主力机地址'
        });
        if (!gPc.ok) { sendJson(res, gPc.status, gPc.payload); return true; }

        const gWake = guardBaseUrlSecretChange({
          field: 'pcNode.wakeServiceUrl',
          nextUrl: mergedPc.wakeServiceUrl,
          prevUrl: appConfig.pcNode.wakeServiceUrl,
          hasExplicitSecret: hasExplicitPcTok,
          wantsClearSecret: !!body.pcNode.clearToken,
          hasSavedSecret: !!appConfig.pcNode.token,
          label: '唤醒守卫地址'
        });
        if (!gWake.ok) { sendJson(res, gWake.status, gWake.payload); return true; }

        if (mergedPc.computeUrl) {
          const chkCompute = isSafeTtsEndpointUrl(mergedPc.computeUrl, { selfPort: PORT });
          if (!chkCompute.ok) {
            sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: '主机算力地址校验失败：' + chkCompute.msg });
            return true;
          }
        }

        if (body.pcNode.clearToken) {
          mergedPc.token = '';
        } else if (!hasExplicitPcTok) {
          mergedPc.token = appConfig.pcNode.token;
        }
        if (body.pcNode.baseUrl !== undefined && body.pcNode.enabled === undefined) {
          mergedPc.enabled = !!gPc.nextNorm;
        }
        nextPcNode = normalizePcNode(mergedPc);
      }

      if (body.aiRouter) {
        const mergedAi = { ...appConfig.aiRouter, ...body.aiRouter };
        const hasExplicitGoKey = isExplicitSecret(body.aiRouter.opencodeGoApiKey);
        const hasExplicitCloudKey = isExplicitSecret(body.aiRouter.cloudApiKey);

        const gGo = guardBaseUrlSecretChange({
          field: 'aiRouter.opencodeGoBaseUrl',
          nextUrl: mergedAi.opencodeGoBaseUrl,
          prevUrl: appConfig.aiRouter.opencodeGoBaseUrl,
          hasExplicitSecret: hasExplicitGoKey,
          wantsClearSecret: !!body.aiRouter.clearOpencodeGoKey,
          hasSavedSecret: !!appConfig.aiRouter.opencodeGoApiKey,
          label: 'OpenCode Go Base URL'
        });
        if (!gGo.ok) { sendJson(res, gGo.status, gGo.payload); return true; }

        const gCloud = guardBaseUrlSecretChange({
          field: 'aiRouter.cloudApiBase',
          nextUrl: mergedAi.cloudApiBase,
          prevUrl: appConfig.aiRouter.cloudApiBase,
          hasExplicitSecret: hasExplicitCloudKey,
          wantsClearSecret: !!body.aiRouter.clearCloudKey,
          hasSavedSecret: !!appConfig.aiRouter.cloudApiKey,
          label: 'Cloud API Base URL'
        });
        if (!gCloud.ok) { sendJson(res, gCloud.status, gCloud.payload); return true; }

        if (mergedAi.opencodeServerUrl) {
          const chkOc = isSafeTtsEndpointUrl(mergedAi.opencodeServerUrl, { selfPort: PORT });
          if (!chkOc.ok) {
            sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Server URL 校验失败：' + chkOc.msg });
            return true;
          }
        }
        if (body.aiRouter.clearOpencodeGoKey) {
          mergedAi.opencodeGoApiKey = '';
        } else if (!hasExplicitGoKey) {
          mergedAi.opencodeGoApiKey = appConfig.aiRouter.opencodeGoApiKey;
        }
        if (body.aiRouter.clearCloudKey) {
          mergedAi.cloudApiKey = '';
        } else if (!hasExplicitCloudKey) {
          mergedAi.cloudApiKey = appConfig.aiRouter.cloudApiKey;
        }
        nextAiRouter = normalizeAiRouter(mergedAi);
      }

      if (body.tts) {
        const nextTtsBase = body.tts.openaiBaseUrl !== undefined ? body.tts.openaiBaseUrl : appConfig.tts.openaiBaseUrl;
        const hasExplicitTtsKey = isExplicitSecret(body.tts.openaiApiKey);
        const gTts = guardBaseUrlSecretChange({
          field: 'tts.openaiBaseUrl',
          nextUrl: nextTtsBase,
          prevUrl: appConfig.tts.openaiBaseUrl,
          hasExplicitSecret: hasExplicitTtsKey,
          wantsClearSecret: !!body.tts.clearOpenaiApiKey,
          hasSavedSecret: !!appConfig.tts.openaiApiKey,
          label: 'OpenAI TTS Base URL'
        });
        if (!gTts.ok) { sendJson(res, gTts.status, gTts.payload); return true; }
        nextTts = normalizeTtsConfig(body.tts, appConfig.tts);
      }

      if (body.voice) {
        nextVoice = normalizeVoicePrefs({
          ...appConfig.voice,
          ...body.voice,
          knownEnrolledCount: appConfig.voice.knownEnrolledCount
        });
      }
      if (body.sensorAutomation) {
        nextSensorAutomation = normalizeSensorAutomation({ ...appConfig.sensorAutomation, ...body.sensorAutomation });
      }
      const prevVoice = isExtEnabled('voice');
      if (body.extensions) {
        nextExtensions = normalizeExtensions({ ...appConfig.extensions, ...body.extensions });
      }

      // 全部校验通过后再原子提交至内存与磁盘
      if (nextPcNode) appConfig.pcNode = nextPcNode;
      if (nextAiRouter) appConfig.aiRouter = nextAiRouter;
      if (nextTts) appConfig.tts = nextTts;
      if (nextVoice) appConfig.voice = nextVoice;
      if (nextSensorAutomation) appConfig.sensorAutomation = nextSensorAutomation;
      if (nextExtensions) appConfig.extensions = nextExtensions;

      saveConfig(CONFIG_FILE, appConfig);
      if (nextExtensions) {
        if (prevVoice && !appConfig.extensions.voice) {
          broadcastVoiceCancel('ext-disabled');
        }
        if (!appConfig.extensions.esp32) {
          clearLeaveStandbyTimer();
        }
        if (appConfig.extensions.lifeMemory && pcState.online) syncLifeMemoryWithPc().catch(() => {});
        if (appConfig.extensions.miHealth && pcState.online) syncMiHealthWithPc().catch(() => {});
      }
      pcDock.pollPcNodeOnce();
      sendJson(res, 200, { ok: true, extensions: appConfig.extensions, msg: '配置已保存并立即生效' });
      return true;
    }

    // 统一拓展模块开关接口（与 Desk Hub 同源）
    if (urlPath === '/api/extensions' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, extensions: normalizeExtensions(appConfig.extensions) });
      return true;
    }
    if (urlPath === '/api/extensions' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const patch = body.extensions && typeof body.extensions === 'object' ? body.extensions : body;
      const prevVoice = isExtEnabled('voice');
      appConfig.extensions = normalizeExtensions({ ...appConfig.extensions, ...patch });
      saveConfig(CONFIG_FILE, appConfig);
      if (prevVoice && !appConfig.extensions.voice) {
        broadcastVoiceCancel('ext-disabled');
      }
      if (!appConfig.extensions.esp32) {
        clearLeaveStandbyTimer();
      }
      if (appConfig.extensions.lifeMemory && pcState.online) syncLifeMemoryWithPc().catch(() => {});
      if (appConfig.extensions.miHealth && pcState.online) syncMiHealthWithPc().catch(() => {});
      sendJson(res, 200, { ok: true, extensions: appConfig.extensions, msg: '拓展模块状态已更新' });
      return true;
    }

    // 语音高级交互偏好同步
    if (urlPath === '/api/voice/config' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, voice: normalizeVoicePrefs(appConfig.voice), memory: assistant.getMemoryStats() });
      return true;
    }
    if (urlPath === '/api/voice/config' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const incoming = body.voice || body;
      const canEditEnrolled = isSafeLoopbackBypass(req, remoteIp);
      appConfig.voice = normalizeVoicePrefs({
        ...appConfig.voice,
        ...incoming,
        knownEnrolledCount: (canEditEnrolled && incoming.knownEnrolledCount !== undefined)
          ? incoming.knownEnrolledCount
          : appConfig.voice.knownEnrolledCount
      });
      saveConfig(CONFIG_FILE, appConfig);
      sendJson(res, 200, { ok: true, voice: appConfig.voice, msg: '语音交互偏好已保存并同步' });
      return true;
    }
    if (urlPath === '/api/voice/memory/clear' && req.method === 'POST') {
      assistant.clearConversationMemory();
      sendJson(res, 200, { ok: true, msg: '短时对话记忆已清空' });
      return true;
    }

    // OpenCode Go 官方实时模型目录
    if (urlPath === '/api/ai/opencode-go/models' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const data = await assistant.fetchOpenCodeGoModels(force, appConfig.aiRouter.opencodeGoApiKey);
      sendJson(res, 200, data);
      return true;
    }

    // 双向同步声纹策略
    if (urlPath === '/api/voice/policy' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, policy: appConfig.aiRouter.voiceprintPolicy || 'tiered' });
      return true;
    }
    if (urlPath === '/api/voice/policy' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const p = String(body.policy || '').trim();
      if (!['tiered', 'strict', 'identify'].includes(p)) {
        sendJson(res, 400, { ok: false, msg: '无效的声纹策略（支持 tiered / strict / identify）' });
        return true;
      }
      appConfig.aiRouter.voiceprintPolicy = p;
      saveConfig(CONFIG_FILE, appConfig);
      sendJson(res, 200, { ok: true, policy: p, msg: '声纹安全策略已同步更新' });
      return true;
    }

    // 微软 Edge / OpenAI TTS 音色清单与配置同步
    if (urlPath === '/api/tts/voices' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, voices: edgeTts.EDGE_VOICES, config: sanitizeTtsConfigForPublic(appConfig.tts) });
      return true;
    }
    if (urlPath === '/api/tts/config' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, tts: sanitizeTtsConfigForPublic(appConfig.tts) });
      return true;
    }
    if (urlPath === '/api/tts/config' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const incomingTts = body.tts || body;
      const nextTtsBase = incomingTts.openaiBaseUrl !== undefined ? incomingTts.openaiBaseUrl : appConfig.tts.openaiBaseUrl;
      const hasExplicitTtsKey = isExplicitSecret(incomingTts.openaiApiKey);
      const gTts = guardBaseUrlSecretChange({
        field: 'tts.openaiBaseUrl',
        nextUrl: nextTtsBase,
        prevUrl: appConfig.tts.openaiBaseUrl,
        hasExplicitSecret: hasExplicitTtsKey,
        wantsClearSecret: !!incomingTts.clearOpenaiApiKey,
        hasSavedSecret: !!appConfig.tts.openaiApiKey,
        label: 'OpenAI TTS Base URL'
      });
      if (!gTts.ok) { sendJson(res, gTts.status, gTts.payload); return true; }
      appConfig.tts = normalizeTtsConfig(incomingTts, appConfig.tts);
      saveConfig(CONFIG_FILE, appConfig);
      sendJson(res, 200, { ok: true, tts: sanitizeTtsConfigForPublic(appConfig.tts), msg: '语音音色配置已保存并同步' });
      return true;
    }

    // 测试 AI 引擎连通性（防自定义 BaseURL 窃取已存 API Key + 连接级 DNS 校验）
    if (urlPath === '/api/ai/test' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const rawIn = (body.aiRouter && typeof body.aiRouter === 'object') ? body.aiRouter : (body || {});
      const hasExplicitGoKey = isExplicitSecret(rawIn.opencodeGoApiKey);
      const hasExplicitCloudKey = isExplicitSecret(rawIn.cloudApiKey);
      const mergedAi = normalizeAiRouter({
        ...appConfig.aiRouter,
        ...rawIn
      });

      const gGo = guardBaseUrlSecretChange({
        field: 'aiRouter.opencodeGoBaseUrl',
        nextUrl: mergedAi.opencodeGoBaseUrl,
        prevUrl: appConfig.aiRouter.opencodeGoBaseUrl,
        hasExplicitSecret: hasExplicitGoKey,
        wantsClearSecret: false,
        hasSavedSecret: !!appConfig.aiRouter.opencodeGoApiKey,
        label: 'OpenCode Go Base URL',
        auditType: 'ai_test_key_exfil_blocked'
      });
      if (!gGo.ok) { sendJson(res, gGo.status, gGo.payload); return true; }

      const gCloud = guardBaseUrlSecretChange({
        field: 'aiRouter.cloudApiBase',
        nextUrl: mergedAi.cloudApiBase,
        prevUrl: appConfig.aiRouter.cloudApiBase,
        hasExplicitSecret: hasExplicitCloudKey,
        wantsClearSecret: false,
        hasSavedSecret: !!appConfig.aiRouter.cloudApiKey,
        label: 'Cloud API Base URL',
        auditType: 'ai_test_key_exfil_blocked'
      });
      if (!gCloud.ok) { sendJson(res, gCloud.status, gCloud.payload); return true; }

      if (mergedAi.opencodeGoBaseUrl) {
        const chkGo = await verifyResolvedEndpointDns(mergedAi.opencodeGoBaseUrl, { selfPort: PORT });
        if (!chkGo.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'opencode-go', reason: chkGo.msg });
          sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Go Base URL 校验未通过：' + chkGo.msg });
          return true;
        }
      }
      if (mergedAi.cloudApiBase) {
        const chkCloud = await verifyResolvedEndpointDns(mergedAi.cloudApiBase, { selfPort: PORT });
        if (!chkCloud.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'cloud', reason: chkCloud.msg });
          sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'Cloud API Base URL 校验未通过：' + chkCloud.msg });
          return true;
        }
      }
      if (mergedAi.opencodeServerUrl) {
        const chkOcSrv = await verifyResolvedEndpointDns(mergedAi.opencodeServerUrl, { selfPort: PORT });
        if (!chkOcSrv.ok) {
          auditLog.append({ type: 'ai_test_ssrf_blocked', provider: 'opencode', reason: chkOcSrv.msg });
          sendJson(res, 400, { ok: false, reason: 'invalid_base_url', msg: 'OpenCode Server URL 校验未通过：' + chkOcSrv.msg });
          return true;
        }
      }
      const goBaseChanged = normalizeBaseUrlStr(mergedAi.opencodeGoBaseUrl) !== normalizeBaseUrlStr(appConfig.aiRouter.opencodeGoBaseUrl);
      const cloudBaseChanged = normalizeBaseUrlStr(mergedAi.cloudApiBase) !== normalizeBaseUrlStr(appConfig.aiRouter.cloudApiBase);
      if (!hasExplicitGoKey) {
        mergedAi.opencodeGoApiKey = goBaseChanged ? '' : appConfig.aiRouter.opencodeGoApiKey;
      }
      if (!hasExplicitCloudKey) {
        mergedAi.cloudApiKey = cloudBaseChanged ? '' : appConfig.aiRouter.cloudApiKey;
      }
      const r = await assistant.testAiConnection(mergedAi);
      sendJson(res, r.ok ? 200 : 502, r);
      return true;
    }

    return false;
  };
}

module.exports = { createConfigRoutes };
