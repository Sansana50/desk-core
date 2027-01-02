// =========================================================================
// Desk Core · 局域网/Tailscale 地址发现与安全扫码连接页 (src/network-qr.js)
// =========================================================================

'use strict';

const os = require('os');

function escapeHtml(raw) {
  return String(raw == null ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createNetworkQrHelper({ port, qr, buildPairingUrl, defaultScheme = 'http' }) {
  const resolveScheme = (schemeOverride) => {
    const s = String(schemeOverride || defaultScheme || 'http').toLowerCase();
    return s === 'https' ? 'https' : 'http';
  };

  function resolveAdvertisedPublicUrl(scheme) {
    const raw = String(process.env.DESK_CORE_PUBLIC_HOST || process.env.DESK_ADVERTISE_HOST || '').trim();
    if (!raw) return null;
    try {
      const withScheme = /^https?:\/\//i.test(raw) ? raw : `${scheme}://${raw}`;
      const u = new URL(withScheme);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      // 当服务端已启用原生 HTTPS 时，禁止配对二维码输出明文 http:// 死链
      if (scheme === 'https' && u.protocol === 'http:') u.protocol = 'https:';
      if (!u.port) u.port = String(port);
      const cleanUrl = `${u.protocol}//${u.host}/`;
      return {
        type: 'lan',
        iface: 'PUBLIC_HOST',
        label: '宿主机 / 外部地址',
        ip: u.hostname,
        url: cleanUrl,
        priority: 0
      };
    } catch (_) {
      return null;
    }
  }

  function getNetworkUrls({ embedToken = '', scheme } = {}) {
    const effScheme = resolveScheme(scheme);
    const ifaces = os.networkInterfaces();
    const lanList = [];
    const tsList = [];
    const seen = new Set();
    const advertised = resolveAdvertisedPublicUrl(effScheme);
    if (advertised) {
      seen.add(advertised.ip);
      lanList.push(advertised);
    }
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!Array.isArray(addrs)) continue;
      const isVirtual = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Docker|Bluetooth|dummy|rmnet/i.test(name);
      for (const a of addrs) {
        if (!a || a.family !== 'IPv4' || a.internal) continue;
        const ip = a.address;
        if (seen.has(ip) || ip.startsWith('169.254.')) continue;
        seen.add(ip);
        const parts = ip.split('.').map(Number);
        const isTs = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
        const isLan = ip.startsWith('192.168.') || ip.startsWith('10.') || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
        if (isTs) {
          tsList.push({ type: 'tailscale', iface: name, label: 'Tailscale', ip, url: `${effScheme}://${ip}:${port}/`, priority: 10 });
        } else if (isLan) {
          lanList.push({
            type: 'lan',
            iface: name,
            label: isVirtual ? name : `LAN (${name})`,
            ip,
            url: `${effScheme}://${ip}:${port}/`,
            priority: isVirtual ? 50 : (ip.startsWith('192.168.') ? 1 : 5)
          });
        }
      }
    }
    lanList.sort((a, b) => a.priority - b.priority || a.ip.localeCompare(b.ip));
    const tok = String(embedToken || '').trim();
    return [...lanList, ...tsList].map(item => {
      const qrPayload = tok ? buildPairingUrl(item.url, tok) : item.url;
      let qrSvg = '';
      try { qrSvg = qr.toSvg(qrPayload, { quiet: 3 }); } catch (_) {}
      return { ...item, qrSvg, tokenEmbedded: !!tok };
    });
  }

  function renderCoreQrConnectPage({ embedToken = '', authRequired = false, scheme } = {}) {
    const effScheme = resolveScheme(scheme);
    const tok = String(embedToken || '').trim();
    const urls = getNetworkUrls({ embedToken: tok, scheme: effScheme });
    const tokenBanner = tok
      ? `<div class="tip" style="border-color:rgba(52,211,153,.35);color:#a7f3d0">🔐 <b>已自动内嵌访问口令</b>：扫码打开后自动完成配对并清洗地址栏，无需手动输入。</div>`
      : (authRequired
        ? `<div class="tip" style="border-color:rgba(245,158,11,.35);color:#fde68a">🔒 <b>已启用口令保护</b>：请在本机打开 <code>${effScheme}://127.0.0.1:${port}/qr</code> 扫码自动配对，或在设置中手动输入 <code>DESK_CORE_TOKEN</code>。</div>`
        : '');
    const cards = urls.length ? urls.map(u => {
      const safeType = u.type === 'tailscale' ? 'tailscale' : 'lan';
      const safeIface = escapeHtml(u.iface);
      const safeUrl = escapeHtml(u.url);
      return `
    <div class="card">
      <div class="badge ${safeType}">${safeType === 'tailscale' ? 'Tailscale 异地/内网' : '局域网 Wi-Fi / LAN'}</div>
      <div class="qr">${u.qrSvg}</div>
      <div class="iface">${safeIface}</div>
      <a class="url" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeUrl}</a>
    </div>
  `;
    }).join('') : `<div class="empty">未检测到可用局域网 IPv4 地址。<br/>本机访问：<a class="url" href="${effScheme}://127.0.0.1:${port}/">${effScheme}://127.0.0.1:${port}/</a></div>`;
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Desk Core · 扫码连接 / QR Connect</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;background:#070c17;color:#e2edf9;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:28px 18px;gap:20px}
  h1{font-size:22px;font-weight:800}
  .sub{font-size:14px;color:#93a8c3;text-align:center;max-width:620px;line-height:1.6}
  .grid{display:flex;flex-wrap:wrap;justify-content:center;gap:18px;max-width:980px;width:100%}
  .card{background:rgba(15,23,42,.92);border:1px solid rgba(148,163,184,.24);border-radius:18px;padding:18px;width:270px;display:flex;flex-direction:column;align-items:center;gap:10px}
  .badge{font-size:12px;font-weight:700;padding:3px 11px;border-radius:999px;background:rgba(56,189,248,.18);color:#7dd3fc}
  .badge.tailscale{background:rgba(129,140,248,.2);color:#c7d2fe}
  .qr{width:200px;height:200px;border-radius:14px;overflow:hidden;background:#fff;padding:6px}
  .qr svg{width:100%;height:100%;display:block}
  .iface{font-size:12px;color:#94a3b8}
  .url{font-size:14px;font-weight:700;color:#7dd3fc;text-decoration:none;word-break:break-all;text-align:center}
  .tip{font-size:12.5px;color:#8ea3bd;background:rgba(15,23,42,.75);border:1px solid rgba(148,163,184,.18);border-radius:12px;padding:12px 16px;max-width:680px;line-height:1.65}
  .tip code{background:rgba(56,189,248,.14);color:#bae6fd;padding:1px 6px;border-radius:6px}
</style></head><body>
  <h1>📱 Desk Core · 扫码连接 / QR Connect</h1>
  <p class="sub">扫码打开边缘桌面中枢（端口 <b>${port}</b>）。</p>
  ${tokenBanner}
  <div class="grid">${cards}</div>
</body></html>`;
  }

  return {
    getNetworkUrls,
    renderCoreQrConnectPage
  };
}

module.exports = { escapeHtml, createNetworkQrHelper };
