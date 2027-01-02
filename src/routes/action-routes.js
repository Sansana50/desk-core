// =========================================================================
// Desk Core · 唤醒 (WOL)、快捷控制与自定义宏 Webhook 路由 (src/routes/action-routes.js)
// =========================================================================

'use strict';

const { pinnedFetch } = require('../outbound-fetch');

function createActionRoutes(deps) {
  const {
    PORT,
    getAppConfig,
    validateExternalHttpUrl,
    smartWakePc,
    wol,
    pcDock,
    pcState,
    voiceBus,
    updateVoiceState,
    sampleEdgeTelemetry,
    sampleWeather,
    getLocalWeather,
    refreshWidgets,
    readBody,
    sendJson
  } = deps;

  async function executeCoreWebhook(urlStr, method = 'POST', rawBody = '') {
    const allowLoopback = process.env.DESK_ALLOW_WEBHOOK_LOOPBACK === '1';
    const urlCheck = validateExternalHttpUrl(urlStr, { selfPort: PORT, allowLocalhost: allowLoopback, allowPrivateLan: true });
    if (!urlCheck.ok) throw new Error(urlCheck.msg);
    const effMethod = String(method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
    const headers = { 'User-Agent': 'DeskCore/2.2' };
    const opts = {
      method: effMethod,
      timeoutMs: 5000,
      selfPort: PORT,
      allowLocalhost: allowLoopback,
      allowPrivateLan: true,
      maxBytes: 128 * 1024,
      headers
    };
    if (effMethod === 'POST') {
      if (rawBody) {
        opts.body = rawBody;
        headers['Content-Type'] = rawBody.trim().startsWith('{') ? 'application/json' : 'text/plain; charset=utf-8';
      } else {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify({ source: 'desk-core', ts: Date.now() });
      }
    }
    const r = await pinnedFetch(urlCheck.url, opts);
    const ok = r.ok;
    const status = r.status;
    if (typeof r.destroy === 'function') r.destroy();
    return { ok, msg: ok ? `Webhook 触发成功 (HTTP ${status})` : `Webhook 返回 HTTP ${status}` };
  }

  async function handleActionRoutes(ctx) {
    const { req, res, urlPath } = ctx;
    const appConfig = getAppConfig();

    // 智能两阶段唤醒：先尝试经 Wake Guard 拉起 Desk Hub，确认主机确实离线才发 UDP WOL 魔术包
    if (urlPath === '/api/wol' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      try {
        const r = await smartWakePc({
          pcNode: appConfig.pcNode,
          mac: body.mac,
          broadcast: body.broadcast,
          forceWol: body.forceWol === true,
          selfPort: PORT,
          getPcHeaders: () => pcDock.getPcHeaders(),
          pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
          markWaking: (ms) => pcDock.markWaking(ms),
          sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
        });
        const status = r.ok ? 200 : (r.stage === 'missing-mac' ? 400 : (r.authError ? 401 : 409));
        sendJson(res, status, r);
      } catch (err) {
        sendJson(res, 500, { ok: false, msg: '唤醒失败：' + (err && err.message) });
      }
      return true;
    }

    // 快捷操作
    if (urlPath === '/api/action' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const act = String(body.action || '');
      if (act === 'refresh-all') {
        sampleEdgeTelemetry();
        await Promise.all([pcDock.pollPcNodeOnce(), sampleWeather(false), refreshWidgets(true)]);
        sendJson(res, 200, { ok: true, msg: pcState.online ? '已刷新中枢与主机状态' : '已刷新中枢独立状态' });
        return true;
      }
      if (act === 'wol-pc') {
        try {
          const r = await smartWakePc({
            pcNode: appConfig.pcNode,
            forceWol: body.forceWol === true,
            selfPort: PORT,
            getPcHeaders: () => pcDock.getPcHeaders(),
            pollPcNodeOnce: () => pcDock.pollPcNodeOnce(),
            markWaking: (ms) => pcDock.markWaking(ms),
            sendWakeOnLan: (m, o) => wol.sendWakeOnLan(m, o)
          });
          const status = r.ok ? 200 : (r.stage === 'missing-mac' ? 400 : (r.authError ? 401 : 409));
          sendJson(res, status, r);
        } catch (e) {
          sendJson(res, 500, { ok: false, msg: '唤醒失败：' + e.message });
        }
        return true;
      }
      if (act === 'demo-voice') {
        if (voiceBus.getActiveVoiceAskId()) {
          sendJson(res, 409, { ok: false, conflict: true, msg: '当前存在活跃的审批/提问，请先处理或取消后再演示语音' });
          return true;
        }
        const route = pcDock.getComputeRouteInfo();
        const localWeather = getLocalWeather();
        updateVoiceState({
          state: 'listening',
          wakeWord: '小七小七',
          transcript: '正在聆听指令…',
          reply: '',
          computeSource: route.activeRoute,
          speaker: null
        });
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({
            state: 'thinking',
            wakeWord: '小七小七',
            transcript: '帮我看一下今天天气和主机算力状态',
            reply: '',
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 2000).unref();
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          const wTxt = localWeather ? `${localWeather.city} ${localWeather.tempC}°C ${localWeather.text}` : '天气就绪';
          const pcTxt = pcState.online ? `主力主机算力坞已挂载（${route.labelZh}）` : '主机当前休眠，需要时一句话即可 WOL 唤醒';
          updateVoiceState({
            state: 'speaking',
            wakeWord: '小七小七',
            transcript: '帮我看一下今天天气和主机算力状态',
            reply: `${wTxt}；${pcTxt}。`,
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 3800).unref();
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({
            state: 'listening',
            wakeWord: '💬 继续追问',
            transcript: '可直接继续说话（5秒无声自动退回）…',
            reply: '',
            computeSource: route.activeRoute,
            speaker: { provided: true, name: '主人', role: 'owner', score: 0.93, verified: true, isOwner: true, enrolledCount: 1 }
          });
        }, 6600).unref();
        setTimeout(() => {
          if (voiceBus.getActiveVoiceAskId()) return;
          updateVoiceState({ state: 'idle', wakeWord: '', transcript: '', reply: '', speaker: null });
        }, 11600).unref();
        sendJson(res, 200, { ok: true, msg: '已触发 AI 语音四边流光与免唤醒追问演示' });
        return true;
      }
      const pr = await pcDock.proxyPcJson('/api/action', 'POST', { action: act });
      sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
      return true;
    }

    // 自定义快捷宏
    if (urlPath === '/api/custom-action' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const id = String(body.id || '');
      const list = (appConfig.ui && appConfig.ui.customActions) || [];
      const item = list.find(x => x.id === id);
      if (!item) { sendJson(res, 404, { ok: false, msg: '未找到该快捷宏' }); return true; }
      if (item.type === 'webhook') {
        try {
          const r = await executeCoreWebhook(item.target, item.method, item.body);
          sendJson(res, r.ok ? 200 : 502, r);
        } catch (err) {
          sendJson(res, 500, { ok: false, msg: 'Webhook 执行失败：' + err.message });
        }
        return true;
      }
      if (item.type === 'pc-url') {
        const pr = await pcDock.proxyPcJson('/api/action', 'POST', { action: 'open-url:' + item.target });
        sendJson(res, pr.ok ? 200 : (pr.offline ? 503 : 400), pr);
        return true;
      }
      const pr = await pcDock.proxyPcJson('/api/custom-action', 'POST', { id });
      if (pr && pr.openUrl && !/^https?:\/\//i.test(String(pr.openUrl).trim())) {
        delete pr.openUrl;
      }
      sendJson(res, pr.ok ? 200 : 400, pr);
      return true;
    }

    return false;
  }

  return { executeCoreWebhook, handleActionRoutes };
}

module.exports = { createActionRoutes };
