// =========================================================================
// Desk Core · 两阶段智能开机引擎 (src/pc-wake.js)
// 策略：
//   0) 先复检 Desk Hub (:8899) 是否已在线（避免轮询间隙误操作）
//   1) 优先尝试经 PC 端唤醒守卫 (默认同主机 :8898/api/wake-service) 隔空拉起 Desk Hub 服务
//   2) 若唤醒守卫不可达，再综合 TCP RST (ECONNREFUSED) + 辅助端口 + ICMP Ping 确认主机是否真离线：
//      - 明确检测到主机仍在线 -> 不盲发 WOL，如实回报（允许用户二次确认 forceWol）
//      - 确认主机确实离线/休眠 -> 广播 UDP Wake-on-LAN 魔术包真正开机
// =========================================================================

'use strict';

const net = require('net');
const { execFile } = require('child_process');
const { pinnedFetch } = require('./outbound-fetch');

const DEFAULT_WAKE_GUARD_PORT = parseInt(process.env.DESK_PC_WAKE_GUARD_PORT || '8898', 10);

function parseHostPort(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
    if (!u.hostname || !Number.isFinite(port) || port <= 0) return null;
    return { host: u.hostname, port, protocol: u.protocol };
  } catch (_) {
    return null;
  }
}

function deriveWakeServiceUrl(pcNode, defaultPort = DEFAULT_WAKE_GUARD_PORT) {
  const cfg = pcNode && typeof pcNode === 'object' ? pcNode : {};
  const explicit = String(cfg.wakeServiceUrl || '').trim();
  if (explicit) {
    try {
      const u = new URL(explicit);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (!u.pathname || u.pathname === '/') u.pathname = '/api/wake-service';
        return u.toString();
      }
    } catch (_) {}
  }
  const base = parseHostPort(cfg.baseUrl);
  if (!base) return '';
  const port = Number.isFinite(Number(defaultPort)) && Number(defaultPort) > 0 ? Number(defaultPort) : 8898;
  return `${base.protocol}//${base.host}:${port}/api/wake-service`;
}

function probeTcpPort(host, port, timeoutMs = 850) {
  return new Promise((resolve) => {
    if (!host || !port) return resolve('invalid');
    let settled = false;
    const done = (status) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      resolve(status);
    };
    const sock = new net.Socket();
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done('open'));
    sock.once('timeout', () => done('timeout'));
    sock.once('error', (err) => {
      const code = err && err.code ? String(err.code) : '';
      if (code === 'ECONNREFUSED') return done('refused');
      if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN') return done('unreachable');
      return done('error');
    });
    try {
      sock.connect(port, host);
    } catch (_) {
      done('error');
    }
  });
}

function isSafePingHost(host) {
  const h = String(host || '').trim();
  return /^[A-Za-z0-9.\-:]+$/.test(h) && h.length <= 128 && !h.startsWith('-');
}

function probeIcmpPing(host, timeoutMs = 1100) {
  return new Promise((resolve) => {
    if (!isSafePingHost(host)) return resolve(false);
    const isWin = process.platform === 'win32';
    const isDarwin = process.platform === 'darwin';
    const args = isWin
      ? ['-n', '1', '-w', String(Math.max(500, timeoutMs)), host]
      : (isDarwin
        ? ['-c', '1', '-W', String(Math.max(500, timeoutMs)), host]
        : ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host]);
    try {
      execFile('ping', args, { timeout: timeoutMs + 500, windowsHide: true }, (err) => {
        resolve(!err);
      });
    } catch (_) {
      resolve(false);
    }
  });
}

async function fetchStatusWithTimeout(url, opts, timeoutMs, fetchImpl = null, selfPort = 0) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const resp = typeof fetchImpl === 'function'
      ? await fetchImpl(url, { ...opts, redirect: 'error', signal: ctrl.signal })
      : await pinnedFetch(url, { ...opts, timeoutMs, selfPort, allowLocalhost: true, allowPrivateLan: true, maxBytes: 256 * 1024, signal: ctrl.signal });
    let data = null;
    try { data = await resp.json(); } catch (_) {}
    if (typeof resp.destroy === 'function') {
      try { resp.destroy(); } catch (_) {}
    }
    return { ok: resp.ok, status: resp.status, data, networkError: null };
  } catch (err) {
    const causeCode = (err && err.cause && err.cause.code) || (err && err.code) || '';
    return {
      ok: false,
      status: 0,
      data: null,
      networkError: causeCode || (err && err.name === 'AbortError' ? 'ETIMEDOUT' : 'NETWORK_ERROR'),
      errorMsg: err && err.message ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

async function smartWakePc({
  pcNode,
  mac,
  broadcast,
  forceWol = false,
  wakeGuardPort = DEFAULT_WAKE_GUARD_PORT,
  selfPort = 0,
  getPcHeaders = () => ({}),
  pollPcNodeOnce = async () => {},
  markWaking = () => {},
  sendWakeOnLan,
  fetchImpl = null,
  tcpProbe = probeTcpPort,
  icmpProbe = probeIcmpPing
}) {
  const nodeCfg = pcNode && typeof pcNode === 'object' ? pcNode : {};
  const effMac = String(mac || nodeCfg.mac || '').trim();
  const effBroadcast = String(broadcast || nodeCfg.broadcast || '255.255.255.255').trim() || '255.255.255.255';
  const pcName = nodeCfg.name || effMac || '主力主机';
  const baseUrl = String(nodeCfg.baseUrl || '').trim().replace(/\/+$/, '');
  const baseTarget = parseHostPort(baseUrl);
  const headers = getPcHeaders() || {};

  async function runWolSend(reasonPrefix) {
    if (!effMac) {
      return {
        ok: false,
        stage: 'missing-mac',
        hostOnline: false,
        serviceWoken: false,
        wolSent: false,
        msg: '尚未配置主力主机 MAC 地址，无法发送 WOL 开机包'
      };
    }
    const r = await sendWakeOnLan(effMac, { broadcast: effBroadcast, ports: [9, 7], repeats: 2 });
    markWaking(90000);
    return {
      ok: true,
      stage: 'wol-sent',
      hostOnline: false,
      serviceWoken: false,
      wolSent: true,
      forced: !!forceWol,
      mac: r && r.mac ? r.mac : effMac,
      sent: r && r.sent ? r.sent : 4,
      msg: `${reasonPrefix}已向 ${pcName} 发送 WOL 魔术包，等待开机上线…`
    };
  }

  if (forceWol) {
    return await runWolSend('⚡ 强制唤醒：');
  }

  // 阶段 0：先复检 Desk Hub 本身是否已经在线（防止轮询窗口延迟导致误发 WOL）
  if (baseUrl) {
    const hubCheck = await fetchStatusWithTimeout(
      baseUrl + '/api/health',
      { method: 'GET', headers },
      1100,
      fetchImpl,
      selfPort
    );
    if (hubCheck.ok && hubCheck.data && hubCheck.data.ok) {
      await pollPcNodeOnce();
      return {
        ok: true,
        stage: 'already-online',
        hostOnline: true,
        serviceWoken: false,
        wolSent: false,
        msg: `✅ ${pcName} 与 Desk Hub 已在线，已立即重新挂载`
      };
    }
  }

  // 阶段 1：优先尝试通过 PC 端唤醒守卫隔空拉起 Desk Hub 服务
  let confirmedHostOnline = false;
  const wakeUrl = deriveWakeServiceUrl(nodeCfg, wakeGuardPort);
  if (wakeUrl) {
    const wakeRes = await fetchStatusWithTimeout(
      wakeUrl,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}'
      },
      6500,
      fetchImpl,
      selfPort
    );
    if (wakeRes.ok && wakeRes.data && wakeRes.data.ok) {
      await pollPcNodeOnce();
      return {
        ok: true,
        stage: wakeRes.data.alreadyRunning ? 'already-online' : 'service-woken',
        hostOnline: true,
        serviceWoken: !wakeRes.data.alreadyRunning,
        wolSent: false,
        msg: wakeRes.data.alreadyRunning
          ? `✅ ${pcName} 的 Desk Hub 服务已在线，已重新挂载`
          : `✨ 检测到 ${pcName} 在线，已自动拉起 Desk Hub 服务并重新挂载`
      };
    }
    if (wakeRes.status === 401 || wakeRes.status === 403) {
      return {
        ok: false,
        stage: 'service-auth-error',
        hostOnline: true,
        serviceWoken: false,
        wolSent: false,
        authError: true,
        msg: `🔐 检测到 ${pcName} 在线，但唤醒守卫口令校验失败，请核对主力机访问口令`
      };
    }
    if (wakeRes.status >= 500 || wakeRes.networkError === 'ECONNREFUSED') {
      confirmedHostOnline = true;
    }
  }

  // 阶段 2：若尚未证实主机在线，并行执行 TCP 端口探针 + 辅助算力端口探针 + ICMP Ping
  if (!confirmedHostOnline && baseTarget) {
    const probes = [tcpProbe(baseTarget.host, baseTarget.port, 850)];
    const computeTarget = parseHostPort(nodeCfg.computeUrl);
    if (computeTarget && computeTarget.host === baseTarget.host) {
      probes.push(tcpProbe(computeTarget.host, computeTarget.port, 850));
    }
    const [tcpStatuses, pingAlive] = await Promise.all([
      Promise.all(probes),
      icmpProbe(baseTarget.host, 1000)
    ]);
    if (pingAlive || tcpStatuses.some((s) => s === 'open' || s === 'refused')) {
      confirmedHostOnline = true;
    }
  }

  if (confirmedHostOnline) {
    return {
      ok: false,
      stage: 'host-online-service-down',
      hostOnline: true,
      serviceWoken: false,
      wolSent: false,
      canForceWol: !!effMac,
      msg: `💻 检测到 ${pcName} 仍处于开机在线状态，但 Desk Hub 服务与唤醒守卫均未运行；请启动电脑端服务，或再次点击强制发送 WOL`
    };
  }

  // 阶段 3：确认主机确实关机 / 休眠离线，广播 Wake-on-LAN 魔术包
  return await runWolSend('⚡ 确认主机已离线，');
}

module.exports = {
  DEFAULT_WAKE_GUARD_PORT,
  parseHostPort,
  deriveWakeServiceUrl,
  probeTcpPort,
  probeIcmpPing,
  smartWakePc
};
