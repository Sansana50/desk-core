// =========================================================================
// Desk Core · 语音总线、SSE 实时流、MCP 提问/审批、TTS 合成与双轨对话路由 (src/routes/voice-routes.js)
// =========================================================================

'use strict';

function createVoiceRoutes(deps) {
  const {
    PORT,
    CONFIG_FILE,
    getAppConfig,
    saveConfig,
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
    addLocalNotification,
    getMergedNotifications,
    clearAllNotifications,
    buildUnifiedStatus,
    readNotes,
    writeNotes,
    appendSharedLifeMemo,
    executeCoreWebhook,
    dispatchUiCommand,
    broadcastSseRaw,
    broadcastVoiceCancel,
    settlePendingVoiceAsk,
    updateVoiceState,
    getConnectedVoiceClientCount,
    getConnectedUiClientCount,
    readBody,
    sendJson
  } = deps;

  return async function handleVoiceRoutes(ctx) {
    const { req, res, urlPath, parsedUrl, remoteIp, expectedTok } = ctx;
    const appConfig = getAppConfig();

    // PC 媒体自动暂避（串行化防竞态状态机）
    if (urlPath === '/api/voice/duck' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 200, { ok: true, skipped: true, disabled: true });
        return true;
      }
      const body = await readBody(req, res);
      if (!body) return true;
      const act = String((body && body.action) || '').trim().toLowerCase();
      if (act === 'begin' || act === 'pause') {
        sendJson(res, 200, await voiceDuck.begin());
        return true;
      }
      sendJson(res, 200, await voiceDuck.end((body && body.reason) || 'voice-done'));
      return true;
    }

    // 神经语音合成（Edge + OpenAI 兼容热备 + 限流/并发保护）
    if (urlPath === '/api/tts/synthesize' && (req.method === 'POST' || req.method === 'GET')) {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, msg: 'AI 语音助手拓展已关闭' });
        return true;
      }
      const rateLimit = ttsRateLimiter.check(remoteIp, isLoopbackIP(remoteIp) ? 120 : 45);
      if (!rateLimit.allowed) {
        res.setHeader('Retry-After', String(rateLimit.retryAfterSec));
        sendJson(res, 429, {
          ok: false,
          rateLimited: true,
          retryAfterSec: rateLimit.retryAfterSec,
          msg: `语音合成请求过于频繁，请 ${rateLimit.retryAfterSec} 秒后再试`
        });
        return true;
      }
      const body = req.method === 'POST'
        ? await readBody(req, res, { tooLargeMsg: '待合成文本过大' })
        : {};
      if (!body) return true;
      const ttsCfg = normalizeTtsConfig(appConfig.tts);
      const text = String((req.method === 'POST' ? body.text : parsedUrl.searchParams.get('text')) || '').trim();
      const voice = String((req.method === 'POST' ? body.voice : parsedUrl.searchParams.get('voice')) || ttsCfg.edgeVoice).trim();
      const rate = String((req.method === 'POST' ? body.rate : parsedUrl.searchParams.get('rate')) || ttsCfg.edgeRate).trim();
      const pitch = String((req.method === 'POST' ? body.pitch : parsedUrl.searchParams.get('pitch')) || ttsCfg.edgePitch).trim();
      if (!text) {
        sendJson(res, 400, { ok: false, msg: '缺少待合成文本' });
        return true;
      }
      const releaseSlot = ttsConcurrencyLimiter.acquire();
      if (!releaseSlot) {
        res.setHeader('Retry-After', '2');
        sendJson(res, 429, { ok: false, busy: true, retryAfterSec: 2, msg: '语音合成并发已达上限，请稍后重试' });
        return true;
      }
      try {
        const synth = await synthesizeWithFallback(text, {
          ttsConfig: ttsCfg,
          voiceOverride: voice,
          rateOverride: rate,
          pitchOverride: pitch,
          edgeSynthesizer: edgeTts.synthesizeEdgeTts,
          timeoutMs: 8500,
          selfPort: PORT
        });
        res.writeHead(200, {
          'Content-Type': synth.contentType || 'audio/mpeg',
          'Content-Length': synth.buffer.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': 'inline',
          'X-TTS-Provider': synth.usedProvider || 'edge',
          'X-TTS-Fallback': synth.fallbackUsed ? '1' : '0',
          'X-Voice-Cancel-Seq': String(voiceBus.getVoiceCancelSeq())
        });
        res.end(synth.buffer);
      } catch (err) {
        sendJson(res, 502, { ok: false, msg: 'TTS 合成失败：' + (err && err.message) });
      } finally {
        releaseSlot();
      }
      return true;
    }

    // AI 语音助手毫秒级 SSE 实时状态流（分角色配额保护、支持 sinceCmd 重放与完整异常清理）
    if (urlPath === '/api/voice/stream' && req.method === 'GET') {
      const roleRaw = String(parsedUrl.searchParams.get('role') || 'other').trim().toLowerCase();
      const isLocalSse = isSafeLoopbackBypass(req, remoteIp);
      // 无全局口令模式下，非本机局域网客户端禁止自报 ui/voice 角色窃取一次性能力令牌
      const role = ((roleRaw === 'ui' || roleRaw === 'voice') && (!!expectedTok || isLocalSse)) ? roleRaw : 'other';
      if (!voiceBus.canAcceptSse(role)) {
        res.setHeader('Retry-After', '5');
        sendJson(res, 503, { ok: false, msg: '实时语音事件流连接数已达上限，请稍后重试' });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      let closed = false;
      let keepAlive = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (keepAlive) clearInterval(keepAlive);
        keepAlive = null;
        voiceBus.unregisterSseClient(res);
        try { if (!res.writableEnded) res.end(); } catch (_) {}
      };
      voiceBus.registerSseClient(res, role, cleanup);
      try {
        res.write(`event: voice\ndata: ${JSON.stringify({ voice: voiceBus.getVoiceState(), compute: pcDock.getComputeRouteInfo() })}\n\n`);
        const activeAsk = voiceBus.getActiveAskSnapshot({ includeBrowserNonce: role === 'ui' });
        if (activeAsk && role === 'ui') {
          res.write(`event: ask\ndata: ${JSON.stringify(activeAsk)}\n\n`);
        }
        const sinceCmd = parseInt(parsedUrl.searchParams.get('sinceCmd') || '0', 10) || 0;
        if (sinceCmd > 0) {
          for (const missed of voiceBus.getUiCommandsSince(sinceCmd)) {
            res.write(`event: ui-cmd\ndata: ${JSON.stringify(missed)}\n\n`);
          }
        }
      } catch (_) {
        cleanup();
        return true;
      }
      keepAlive = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': ping\n\n'); } catch (_) { cleanup(); }
      }, 15000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();
      req.on('close', cleanup);
      req.on('aborted', cleanup);
      res.on('error', cleanup);
      res.on('close', cleanup);
      return true;
    }

    // 外部 Agent / MCP 主动语音播报接口（优先 Desk Voice，L1 模式下在线浏览器也可接管发声）
    if (urlPath === '/api/voice/speak' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, msg: 'AI 语音助手拓展已关闭' });
        return true;
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '播报文本过大' });
      if (!body) return true;
      const text = String(body.text || '').trim().slice(0, 600);
      if (!text) { sendJson(res, 400, { ok: false, msg: '缺少待播报文本 text' }); return true; }
      const source = String(body.source || 'MCP').trim().slice(0, 24) || 'MCP';
      const wakeWord = String(body.wakeWord || `🔊 ${source}`).trim().slice(0, 24);
      const chime = body.chime === true;
      const wakeScreen = body.wakeScreen !== false;
      const fallbackNotify = body.fallbackNotify !== false;
      const voiceClients = getConnectedVoiceClientCount();
      const uiClients = getConnectedUiClientCount();
      const hasLiveTarget = voiceClients > 0 || uiClients > 0;
      const id = 'spk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);

      let fallbackItem = null;
      if (hasLiveTarget) {
        broadcastSseRaw('speak', {
          id,
          text,
          source,
          wakeWord,
          chime,
          wakeScreen,
          deliveryTarget: voiceClients > 0 ? 'voice' : 'browser',
          ts: Date.now()
        });
        updateVoiceState({
          state: 'speaking',
          wakeWord,
          transcript: source,
          reply: text,
          computeSource: 'mcp'
        });
      } else if (fallbackNotify) {
        fallbackItem = addLocalNotification({
          source,
          title: `🔊 ${source} 语音消息（终端离线，已转卡片）`,
          body: text
        });
      }
      sendJson(res, 200, {
        ok: true,
        id,
        text,
        source,
        voiceClients,
        uiClients,
        deliveredToVoice: voiceClients > 0,
        deliveredToBrowser: voiceClients === 0 && uiClients > 0,
        fallbackNotified: !!fallbackItem,
        msg: voiceClients > 0
          ? `已下发至 ${voiceClients} 台 Desk Voice 语音伴侣播报`
          : (uiClients > 0
            ? `已下发至 ${uiClients} 个桌面浏览器终端播报`
            : (fallbackItem ? '当前无在线语音或浏览器终端，已自动降级为桌面通知卡片' : '当前无在线语音或浏览器终端'))
      });
      return true;
    }

    // 外部 Agent / MCP 主动语音提问与物理/浏览器审批接口
    if (urlPath === '/api/voice/ask' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        voiceClients: getConnectedVoiceClientCount(),
        uiClients: getConnectedUiClientCount(),
        activeAskId: voiceBus.getActiveVoiceAskId(),
        activeAsk: voiceBus.getActiveAskSnapshot(),
        pending: voiceBus.listPendingAsks()
      });
      return true;
    }
    if (urlPath === '/api/voice/ask' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, answered: false, reason: 'voice_disabled', msg: 'AI 语音助手拓展已关闭' });
        return true;
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '提问内容过大' });
      if (!body) return true;
      const prompt = String(body.prompt || body.question || body.text || '').trim().slice(0, 400);
      if (!prompt) { sendJson(res, 400, { ok: false, msg: '缺少提问内容 prompt' }); return true; }
      const timeoutSec = Math.max(5, Math.min(60, parseInt(body.timeoutSec, 10) || 20));
      const source = String(body.source || 'MCP').trim().slice(0, 24) || 'MCP';
      const kind = String(body.kind || 'open').trim().toLowerCase() === 'confirm' ? 'confirm' : 'open';
      const riskLevel = String(body.riskLevel || 'low').trim().toLowerCase() === 'high' ? 'high' : 'low';
      const wakeWord = String(body.wakeWord || `🎙️ ${source}`).trim().slice(0, 24);
      const wakeScreen = body.wakeScreen !== false;
      const fallbackNotify = body.fallbackNotify !== false;
      const wait = body.wait !== false;

      const enq = voiceBus.enqueueVoiceAsk({
        prompt,
        kind,
        riskLevel,
        timeoutSec,
        source,
        wakeWord,
        wakeScreen,
        fallbackNotify,
        securitySnapshot: {
          voiceprintPolicy: normalizeAiRouter(appConfig.aiRouter).voiceprintPolicy,
          knownEnrolledCount: normalizeVoicePrefs(appConfig.voice).knownEnrolledCount
        }
      });
      if (enq.immediate) { sendJson(res, 200, enq.immediate); return true; }
      if (enq.queueFull) {
        sendJson(res, 429, {
          ok: false,
          answered: false,
          reason: 'queue_full',
          voiceClients: enq.voiceClients,
          uiClients: enq.uiClients,
          msg: '当前语音提问队列已满，请稍后再试'
        });
        return true;
      }

      if (!wait) {
        sendJson(res, 200, {
          ok: true,
          askId: enq.askId,
          dispatched: !enq.queued,
          queued: enq.queued,
          deliveryTarget: enq.deliveryTarget,
          voiceClients: enq.voiceClients,
          uiClients: enq.uiClients,
          timeoutSec: enq.timeoutSec
        });
        return true;
      }
      const onClientClose = () => {
        if (res.writableEnded) return;
        settlePendingVoiceAsk(enq.askId, {
          ok: true,
          askId: enq.askId,
          answered: false,
          text: '',
          reason: 'caller_disconnected',
          speaker: null
        });
      };
      res.once('close', onClientClose);
      const result = await enq.replyPromise;
      res.removeListener('close', onClientClose);
      if (res.writableEnded || res.destroyed) return true;
      sendJson(res, 200, {
        ...result,
        voiceClients: getConnectedVoiceClientCount(),
        uiClients: getConnectedUiClientCount()
      });
      return true;
    }

    if (urlPath === '/api/voice/ask/reply' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, settled: false, msg: 'AI 语音助手拓展已关闭' });
        return true;
      }
      const body = await readBody(req, res, { maxBytes: 32 * 1024, tooLargeMsg: '回复内容过大' });
      if (!body) return true;
      const askId = String(body.askId || '').trim();
      if (!askId) { sendJson(res, 400, { ok: false, msg: '缺少 askId' }); return true; }
      const activeAskId = voiceBus.getActiveVoiceAskId();
      if (voiceBus.hasPendingVoiceAsk(askId) && askId !== activeAskId) {
        sendJson(res, 409, { ok: false, askId, settled: false, queued: true, msg: '该提问仍在排队中，尚未激活播报' });
        return true;
      }
      const activeEntry = voiceBus.getPendingVoiceAsk(askId);
      const inputMethod = String(body.inputMethod || '').trim().toLowerCase() === 'browser' ? 'browser' : 'voice';
      const text = String(body.text || '').trim().slice(0, 600);
      const hasApprovedFlag = typeof body.approved === 'boolean';
      const answered = body.answered === true && (text.length > 0 || (inputMethod === 'browser' && hasApprovedFlag));
      const reason = String(body.reason || (inputMethod === 'browser' ? (body.approved === false ? 'browser_reject' : 'browser_reply') : (answered ? 'ok' : 'empty'))).trim().slice(0, 32);

      // 浏览器审批通道校验：必须通过绑定当前 askId 的 browserNonce；且无全局口令模式下高风险操作仅限本机回环浏览器
      if (activeEntry && inputMethod === 'browser') {
        const isLocalBrowser = isSafeLoopbackBypass(req, remoteIp);
        if (!voiceBus.verifyBrowserAskNonce(askId, body.browserNonce) || (!expectedTok && activeEntry.riskLevel === 'high' && !isLocalBrowser)) {
          auditLog.append({
            type: 'voice_ask_nonce_blocked',
            askId,
            kind: activeEntry.kind,
            riskLevel: activeEntry.riskLevel,
            source: activeEntry.source,
            reason: 'invalid_browser_nonce'
          });
          sendJson(res, 403, {
            ok: false,
            askId,
            settled: false,
            reason: 'invalid_browser_nonce',
            msg: '浏览器审批凭证无效或无口令模式下禁止非本机高风险审批'
          });
          return true;
        }
      }

      let speaker = null;
      if (inputMethod === 'browser') {
        speaker = { channel: 'browser-hud', verified: true, isOwner: null, score: null };
      } else {
        const isLocalVoice = isSafeLoopbackBypass(req, remoteIp);
        const hasValidVoiceNonce = voiceBus.verifyVoiceAskNonce(askId, body.voiceNonce);
        if (isLocalVoice && body.speaker && Number.isInteger(Number(body.speaker.enrolledCount))) {
          const nextCnt = Math.max(0, Math.min(50, parseInt(body.speaker.enrolledCount, 10) || 0));
          if (nextCnt !== appConfig.voice.knownEnrolledCount) {
            appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, knownEnrolledCount: nextCnt });
            saveConfig(CONFIG_FILE, appConfig);
          }
        }
        const snap = (activeEntry && activeEntry.securitySnapshot) || {};
        const vpPolicy = snap.voiceprintPolicy || normalizeAiRouter(appConfig.aiRouter).voiceprintPolicy;
        const snapEnrolled = Math.max(Number(snap.knownEnrolledCount) || 0, normalizeVoicePrefs(appConfig.voice).knownEnrolledCount);
        const voiceNonceMismatch = body.voiceNonce !== undefined && String(body.voiceNonce || '').trim() !== '' && !hasValidVoiceNonce;
        const isTrustedVoiceOrigin = !voiceNonceMismatch && (isLocalVoice || (!!expectedTok && hasValidVoiceNonce));
        speaker = sanitizeSpeakerByOrigin(body.speaker, {
          isTrustedOrigin: isTrustedVoiceOrigin,
          knownEnrolledCount: snapEnrolled
        });
        const effEnrolled = Math.max(snapEnrolled, speaker.enrolledCount || 0);
        const requireOwner = effEnrolled > 0 && vpPolicy !== 'identify' && vpPolicy !== 'off' && (activeEntry && (activeEntry.riskLevel === 'high' || vpPolicy === 'strict'));
        if (activeEntry && answered && requireOwner && !speaker.isOwner) {
          auditLog.append({
            type: 'voice_ask_vp_blocked',
            askId,
            kind: activeEntry.kind,
            riskLevel: activeEntry.riskLevel,
            source: activeEntry.source,
            reason: 'voiceprint_owner_required',
            speaker
          });
          sendJson(res, 403, {
            ok: false,
            askId,
            settled: false,
            reason: 'voiceprint_owner_required',
            msg: '该提问要求主人声纹验证或已认证屏幕触摸确认'
          });
          return true;
        }
      }

      const settled = settlePendingVoiceAsk(askId, {
        ok: true,
        askId,
        answered,
        approved: hasApprovedFlag ? body.approved : undefined,
        inputMethod,
        text: text || (inputMethod === 'browser' && body.approved === true ? '已在桌面浏览器确认批准' : ''),
        reason,
        speaker,
        repliedAt: Date.now()
      });
      sendJson(res, settled ? 200 : 404, settled
        ? { ok: true, askId, settled: true }
        : { ok: false, askId, settled: false, msg: '该提问已超时或不存在' });
      return true;
    }

    // AI 语音助手状态总线
    if (urlPath === '/api/voice/state' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, voice: voiceBus.getVoiceState(), cancelSeq: voiceBus.getVoiceCancelSeq(), compute: pcDock.getComputeRouteInfo() });
      return true;
    }
    if (urlPath === '/api/voice/cancel-seq' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, seq: voiceBus.getVoiceCancelSeq() });
      return true;
    }
    if (urlPath === '/api/voice/state' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, voice: { ...voiceBus.getVoiceState(), state: 'idle' }, cancelSeq: voiceBus.getVoiceCancelSeq() });
        return true;
      }
      const body = await readBody(req, res);
      if (!body) return true;
      const resState = voiceBus.updateVoiceState(body, { fromClient: true });
      if (resState.conflict) {
        sendJson(res, 409, {
          ok: false,
          conflict: true,
          voice: resState.voice,
          cancelSeq: voiceBus.getVoiceCancelSeq(),
          msg: '当前存在活跃的审批/提问，或禁止外部客户端伪造 asking 状态'
        });
        return true;
      }
      sendJson(res, 200, { ok: true, voice: resState.voice, cancelSeq: voiceBus.getVoiceCancelSeq() });
      return true;
    }

    // 一键打断 / 退出当前 AI 语音交互
    if (urlPath === '/api/voice/cancel' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const seq = broadcastVoiceCancel((body && body.reason) || 'ui');
      sendJson(res, 200, { ok: true, seq, msg: '已打断并退出语音助手' });
      return true;
    }

    // 双轨 AI 语音指令处理入口（流式首句 TTS 预热 + 声纹来源可信保护 + 间接注入拦截）
    if (urlPath === '/api/assistant/command' && req.method === 'POST') {
      if (!isExtEnabled('voice')) {
        sendJson(res, 503, { ok: false, disabled: true, reply: '', msg: 'AI 语音助手拓展已关闭' });
        return true;
      }
      const body = await readBody(req, res, { tooLargeMsg: '指令文本过大' });
      if (!body) return true;
      const cmdText = String(body.text || body.transcript || '').trim();
      const wakeWord = String(body.wakeWord || '小七小七').trim().slice(0, 20);
      const speaker = body.speaker && typeof body.speaker === 'object' ? body.speaker : null;
      const loopbackTokRequired = isLoopbackTokenRequired(['DESK_REQUIRE_LOOPBACK_TOKEN', 'DESK_CORE_REQUIRE_LOOPBACK_TOKEN']);
      const isLocalLoopback = isSafeLoopbackBypass(req, remoteIp);
      const fromLoopback = !loopbackTokRequired && isLocalLoopback;
      const isTrustedOrigin = fromLoopback || (!!expectedTok && isRequestAuthorized(req, parsedUrl, expectedTok));

      if (isLocalLoopback && speaker && Number.isInteger(Number(speaker.enrolledCount))) {
        const nextCnt = Math.max(0, Math.min(50, parseInt(speaker.enrolledCount, 10) || 0));
        if (nextCnt !== appConfig.voice.knownEnrolledCount) {
          appConfig.voice = normalizeVoicePrefs({ ...appConfig.voice, knownEnrolledCount: nextCnt });
          saveConfig(CONFIG_FILE, appConfig);
        }
      }

      const ttsCfg = normalizeTtsConfig(appConfig.tts);
      const prewarmTts = ttsCfg.provider === 'edge'
        ? (sentence) => {
            edgeTts.synthesizeEdgeTts(sentence, {
              voice: ttsCfg.edgeVoice,
              rate: ttsCfg.edgeRate,
              pitch: ttsCfg.edgePitch,
              timeoutMs: 7500
            }).catch(() => {});
          }
        : null;

      const result = await assistant.handleVoiceCommand(cmdText, {
        wakeWord,
        speaker,
        isTrustedOrigin,
        knownEnrolledCount: appConfig.voice.knownEnrolledCount || 0,
        memoryEnabled: normalizeVoicePrefs(appConfig.voice).memoryEnabled,
        prewarmTts,
        getStatus: () => buildUnifiedStatus(),
        getNotifications: () => getMergedNotifications(),
        getReminders: () => reminders.getActive(),
        getLifeMemoryPrompt: () => isExtEnabled('lifeMemory') ? lifeMemory.buildPromptContext() : '',
        getHealthPrompt: () => isExtEnabled('miHealth') ? miHealth.buildPromptContext() : '',
        getAiConfig: () => appConfig.aiRouter,
        getPcComputeInfo: () => ({
          pcOnline: pcState.online,
          pcAiServiceOnline: pcState.aiServiceOnline,
          computeUrl: appConfig.pcNode.computeUrl
        }),
        setVoiceState: (patch) => updateVoiceState(patch),
        executeAction: async (act) => {
          const a = String(act || '').trim();
          if (a === 'wol' || a === 'wol-pc') {
            try {
              return await smartWakePc({
                pcNode: appConfig.pcNode,
                selfPort: PORT,
                getPcHeaders: () => pcDock.getPcHeaders(),
                pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
                markWaking: (ms) => pcDock.markWaking(ms),
                sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
              });
            } catch (e) {
              return { ok: false, msg: e.message };
            }
          }
          if (a === 'media-pause') {
            if (voiceDuck.isActive()) {
              voiceDuck.disarm();
              return { ok: true, msg: '媒体已保持暂停' };
            }
            if (pcState.online && pcState.status && pcState.status.media && !pcState.status.media.playing) {
              return { ok: true, msg: '当前媒体已经是暂停状态' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
          }
          if (a === 'media-resume') {
            if (voiceDuck.isActive()) voiceDuck.disarm();
            if (pcState.online && pcState.status && pcState.status.media && pcState.status.media.playing) {
              return { ok: true, msg: '媒体正在播放中' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'media-playpause' });
          }
          if (a.startsWith('pomo:')) {
            const mins = Math.max(1, Math.min(180, parseInt(a.slice(5), 10) || 25));
            dispatchUiCommand('start-pomo', mins);
            return { ok: true, msg: `已启动 ${mins} 分钟番茄钟` };
          }
          if (a.startsWith('remind-ts:')) {
            const raw = a.slice(10).trim();
            const sep = raw.indexOf('|');
            const ts = Number(sep >= 0 ? raw.slice(0, sep) : raw);
            const text = (sep >= 0 ? raw.slice(sep + 1) : '定时提醒').trim();
            return reminders.add({ text, triggerAt: ts, source: 'voice' });
          }
          if (a.startsWith('remind:')) {
            const parsed = parseReminderActionSpec(a.slice(7));
            if (!parsed) return { ok: false, msg: '未能解析提醒时间格式' };
            return reminders.add({ text: parsed.text, triggerAt: parsed.triggerAt, source: 'ai' });
          }
          if (a.startsWith('remind-cancel:')) {
            return reminders.cancelByKeyword(a.slice(14));
          }
          if (a === 'test-notify') {
            const item = addLocalNotification({
              source: 'AI · 小七',
              title: '✨ 语音推送测试成功',
              body: `这是由小七实时触发的桌面通知卡片（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`
            });
            return { ok: true, msg: '已发送测试通知', item };
          }
          if (a.startsWith('notify:')) {
            const raw = a.slice(7).trim();
            const sepIdx = raw.indexOf('|');
            const title = (sepIdx >= 0 ? raw.slice(0, sepIdx) : '小七提醒').trim() || '小七提醒';
            const bodyTxt = (sepIdx >= 0 ? raw.slice(sepIdx + 1) : raw).trim();
            const item = addLocalNotification({ source: 'AI · 小七', title, body: bodyTxt });
            return { ok: true, msg: '已发送自定义通知', item };
          }
          if (a.startsWith('memory:')) {
            const memoLine = a.slice(7).trim();
            if (!memoLine) return { ok: false, msg: '备忘内容为空' };
            const prev = readNotes();
            const tsStr = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
            writeNotes(prev.text ? `${prev.text.trimEnd()}\n[${tsStr}] ${memoLine}` : `[${tsStr}] ${memoLine}`);
            return await appendSharedLifeMemo(memoLine, 'memo.md');
          }
          if (a.startsWith('note:')) {
            const noteLine = a.slice(5).trim();
            if (noteLine) {
              const prev = readNotes();
              const tsStr = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
              writeNotes(prev.text ? `${prev.text.trimEnd()}\n[${tsStr}] ${noteLine}` : `[${tsStr}] ${noteLine}`);
              await appendSharedLifeMemo(noteLine, 'memo.md');
              return { ok: true, msg: '已追加到本地便签并同步共享记忆' };
            }
            return { ok: false, msg: '便签内容为空' };
          }
          if (a.startsWith('open-url:')) {
            const rawUrl = a.slice(9).trim();
            let parsed;
            try { parsed = new URL(rawUrl); } catch (_) { return { ok: false, msg: '网址格式无效' }; }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              return { ok: false, msg: '安全限制：仅允许打开 http/https 网址' };
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + parsed.toString() });
          }
          if (a.startsWith('launch-app:')) {
            const alias = a.slice(11).trim();
            const localList = (appConfig.ui && appConfig.ui.customActions) || [];
            const localHit = localList.find(x => x && x.type === 'webhook' && String(x.label || '').trim().toLowerCase() === alias.toLowerCase());
            if (localHit) {
              try { return await executeCoreWebhook(localHit.target, localHit.method, localHit.body); } catch (e) { return { ok: false, msg: e.message }; }
            }
            return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'launch-app:' + alias });
          }
          if (a.startsWith('custom-action:')) {
            const cid = a.slice(14).trim();
            const localList = (appConfig.ui && appConfig.ui.customActions) || [];
            const item = localList.find(x => x && x.id === cid);
            if (item && item.type === 'webhook') {
              try { return await executeCoreWebhook(item.target, item.method, item.body); } catch (e) { return { ok: false, msg: e.message }; }
            }
            if (item && item.type === 'pc-url') {
              return await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + item.target });
            }
            return await pcDock.proxyPcJson('/api/custom-action', 'POST', { id: cid });
          }
          if (a === 'clear-notify') {
            clearAllNotifications();
            return { ok: true, msg: '通知已清空' };
          }
          return await pcDock.proxyPcJson('/api/action', 'POST', { action: a });
        }
      });
      sendJson(res, 200, { ...result, cancelSeq: voiceBus.getVoiceCancelSeq() });
      return true;
    }

    return false;
  };
}

module.exports = { createVoiceRoutes };
