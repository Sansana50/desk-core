// =========================================================================
// Desk Core · 数据持久化与遥测路由：共享记忆、手环健康、提醒、天气、通知、剪贴板、便签、传感器与审计 (src/routes/data-routes.js)
// =========================================================================

'use strict';

const { pinnedFetch } = require('../outbound-fetch');

const ALLOWED_COVER_CT_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;

function createDataRoutes(deps) {
  const {
    PORT = 0,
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
    sampleWeather,
    getLocalWeather,
    geocodeCity,
    fetchJsonWithTimeout,
    getMergedNotifications,
    getNotifyClearedBefore,
    clearAllNotifications,
    addLocalNotification,
    getLocalClipboard,
    setLocalClipboard,
    readNotes,
    writeNotes,
    reportSensor,
    getSensorsSummary,
    readBody,
    sendJson
  } = deps;

  return async function handleDataRoutes(ctx) {
    const { req, res, urlPath, parsedUrl } = ctx;
    const appConfig = getAppConfig();

    // 24h 共享生活记忆库（Muse ⇄ Desk Core）
    if (urlPath === '/api/life-memory' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...lifeMemory.getFullData() });
      return true;
    }
    if (urlPath === '/api/life-memory/sync' && req.method === 'POST') {
      const r = await syncLifeMemoryWithPc();
      sendJson(res, r.ok ? 200 : 503, r.ok ? { ...r, msg: `已同步 ${r.summary.fileCount} 份共享记忆文件` } : { ok: false, msg: r.offline ? '主机当前离线，平板继续使用本地缓存记忆' : (r.msg || '同步失败') });
      return true;
    }
    if (urlPath === '/api/life-memory/memo' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const r = await appendSharedLifeMemo(body.text || '', body.file || 'memo.md');
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }

    // 24h 小米手环健康离线缓存
    if (urlPath === '/api/mi-health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...miHealth.getSnapshot() });
      return true;
    }
    if (urlPath === '/api/mi-health/sync' && req.method === 'POST') {
      const r = await syncMiHealthWithPc();
      if (r.ok && r.miHealth && r.miHealth.hasData) {
        sendJson(res, 200, { ...r, msg: `手环健康已同步（今日 ${r.miHealth.steps || 0} 步）` });
        return true;
      }
      if (r.ok) {
        sendJson(res, 200, { ...r, msg: r.miHealth && r.miHealth.available ? 'Mi Health Pro 正在回填历史数据…' : '主机未运行 Mi Health Pro' });
        return true;
      }
      sendJson(res, 503, { ...r, msg: r.offline ? '主机当前离线，平板继续使用本地健康缓存' : (r.msg || '同步失败') });
      return true;
    }

    // 24h 定时提醒 / 闹钟接口
    if (urlPath === '/api/reminders' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, items: reminders.getActive() });
      return true;
    }
    if (urlPath === '/api/reminders' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      let triggerAt = Number(body.triggerAt);
      if (!Number.isFinite(triggerAt) || triggerAt <= 0) {
        if (body.delaySec != null && Number.isFinite(Number(body.delaySec))) {
          triggerAt = Date.now() + Math.max(3, Number(body.delaySec)) * 1000;
        } else if (body.delayMin != null && Number.isFinite(Number(body.delayMin))) {
          triggerAt = Date.now() + Math.max(1, Number(body.delayMin)) * 60000;
        }
      }
      const r = reminders.add({ text: body.text || '定时提醒', triggerAt, source: body.source || 'web' });
      sendJson(res, r.ok ? 200 : 400, r.ok ? { ...r, msg: '定时提醒已创建' } : r);
      return true;
    }
    if (urlPath === '/api/reminders/delete' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      const r = reminders.deleteById(body.id);
      sendJson(res, r.ok ? 200 : 404, r.ok ? { ...r, msg: '提醒已取消' } : r);
      return true;
    }

    // ESP32 / 外部传感器上报、查询与审计账本
    if (urlPath === '/api/sensor/report' && req.method === 'POST') {
      if (!isExtEnabled('esp32')) {
        sendJson(res, 503, { ok: false, disabled: true, msg: 'ESP32 硬件外设拓展已关闭' });
        return true;
      }
      const body = await readBody(req, res);
      if (!body) return true;
      const { entry, knobAction } = reportSensor(body);
      const activeAsk = isExtEnabled('voice') ? voiceBus.getActiveAskSnapshot() : null;
      sendJson(res, 200, {
        ok: true,
        sensor: entry,
        knobAction,
        pendingAsk: activeAsk ? { askId: activeAsk.askId, kind: activeAsk.kind, riskLevel: activeAsk.riskLevel } : null
      });
      return true;
    }
    if (urlPath === '/api/sensors' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...getSensorsSummary() });
      return true;
    }
    if (urlPath === '/api/audit-log' && req.method === 'GET') {
      const limit = parseInt(parsedUrl.searchParams.get('limit') || '50', 10) || 50;
      sendJson(res, 200, { ok: true, total: auditLog.getCount(), items: auditLog.list(limit) });
      return true;
    }

    // 独立天气城市切换
    if (urlPath === '/api/weather/city' && req.method === 'POST') {
      const body = await readBody(req, res);
      if (!body) return true;
      if (body.auto) {
        appConfig.weather = { auto: true, city: '', lat: null, lon: null };
        saveConfig(CONFIG_FILE, appConfig);
        await sampleWeather(true);
        const w = getLocalWeather();
        sendJson(res, 200, { ok: true, msg: '已切换为自动定位：' + (w ? w.city : '本地'), weather: w });
        return true;
      }
      const cityName = String(body.city || '').trim();
      if (!cityName) { sendJson(res, 400, { ok: false, msg: '请输入城市名称' }); return true; }
      try {
        const loc = await geocodeCity(cityName, fetchJsonWithTimeout);
        if (!loc) { sendJson(res, 404, { ok: false, msg: '未找到城市：' + cityName }); return true; }
        appConfig.weather = { auto: false, city: loc.city, lat: loc.lat, lon: loc.lon };
        saveConfig(CONFIG_FILE, appConfig);
        await sampleWeather(false);
        sendJson(res, 200, { ok: true, msg: '天气城市已切换为 ' + loc.city, weather: getLocalWeather() });
      } catch (_) {
        sendJson(res, 500, { ok: false, msg: '天气服务暂时不可用' });
      }
      return true;
    }

    // 媒体封面透明代理（连接级 DNS Pinning + 4MB 上限 + 严格 image/* 白名单 + nosniff）
    if (urlPath === '/api/media/cover' && req.method === 'GET') {
      if (!pcState.online || !appConfig.pcNode.baseUrl) {
        res.writeHead(404);
        res.end();
        return true;
      }
      try {
        const r = await pinnedFetch(appConfig.pcNode.baseUrl + '/api/media/cover' + (parsedUrl.search || ''), {
          timeoutMs: 3000,
          selfPort: PORT,
          allowLocalhost: true,
          allowPrivateLan: true,
          maxBytes: 4 * 1024 * 1024,
          headers: pcDock.getPcHeaders()
        });
        if (!r.ok) {
          if (typeof r.destroy === 'function') r.destroy();
          res.writeHead(404);
          res.end();
          return true;
        }
        const rawCt = String((r.headers && r.headers.get && r.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_COVER_CT_RE.test(rawCt)) {
          if (typeof r.destroy === 'function') r.destroy();
          res.writeHead(404);
          res.end();
          return true;
        }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': rawCt,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=3600',
          'Content-Length': buf.length
        });
        res.end(buf);
      } catch (_) {
        res.writeHead(404);
        res.end();
      }
      return true;
    }

    // 24h 统一通知中心
    if (urlPath === '/api/notifications' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, items: getMergedNotifications(), clearedBefore: getNotifyClearedBefore() });
      return true;
    }
    if (urlPath === '/api/notifications/clear' && req.method === 'POST') {
      clearAllNotifications();
      sendJson(res, 200, { ok: true, msg: '通知列表已清空' });
      return true;
    }
    if (urlPath === '/api/notify' && req.method === 'GET') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { ok: false, msg: '已禁用 GET /api/notify 写副作用，请使用 POST /api/notify 发送 JSON' });
      return true;
    }
    if (urlPath === '/api/notify' && req.method === 'POST') {
      const payload = await readBody(req, res, { tooLargeMsg: '通知内容超出上限' });
      if (!payload) return true;
      const item = addLocalNotification(payload);
      sendJson(res, 200, { ok: true, item });
      return true;
    }

    // 剪贴板
    if (urlPath === '/api/clipboard' && req.method === 'GET') {
      if (pcState.online) {
        const r = await pcDock.proxyPcJson('/api/clipboard', 'GET');
        if (r.ok) {
          setLocalClipboard(r.text || '');
          sendJson(res, 200, { ok: true, text: getLocalClipboard(), source: 'pc' });
          return true;
        }
      }
      sendJson(res, 200, { ok: true, text: getLocalClipboard(), source: 'core' });
      return true;
    }
    if (urlPath === '/api/clipboard' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 256 * 1024, tooLargeMsg: '剪贴板文本超出 256KB 上限' });
      if (!body) return true;
      const nextClip = String(body.text || '');
      setLocalClipboard(nextClip);
      if (pcState.online) {
        const r = await pcDock.proxyPcJson('/api/clipboard', 'POST', { text: nextClip });
        sendJson(res, 200, { ok: !!r.ok, msg: r.ok ? '已同步写入主机与中枢剪贴板' : '已存入中枢缓存（主机写入失败）' });
        return true;
      }
      sendJson(res, 200, { ok: true, msg: '主机离线，已暂存至中枢本地剪贴板' });
      return true;
    }

    // 24h 本地便签
    if (urlPath === '/api/notes' && req.method === 'GET') {
      sendJson(res, 200, readNotes());
      return true;
    }
    if (urlPath === '/api/notes' && req.method === 'POST') {
      const body = await readBody(req, res, { maxBytes: 128 * 1024, tooLargeMsg: '便签内容超出上限' });
      if (!body) return true;
      sendJson(res, 200, writeNotes(body.text || ''));
      return true;
    }

    return false;
  };
}

module.exports = { createDataRoutes };
