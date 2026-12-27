// 零依赖纯 Node.js Wake-on-LAN (WOL) 魔术包发射器
// 构造标准 102 字节魔术封包 (6x 0xFF + 16x MAC) 并向局域网广播地址双端口发送
'use strict';

const dgram = require('dgram');

/**
 * 解析并校验 MAC 地址字符串，返回 6 字节 Buffer
 * 支持 AA:BB:CC:DD:EE:FF、AA-BB-CC-DD-EE-FF、AABBCCDDEEFF
 */
function parseMac(macStr) {
  const cleaned = String(macStr || '').trim().replace(/[:-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(cleaned)) {
    throw new Error('无效的 MAC 地址格式，示例：AA:BB:CC:DD:EE:FF');
  }
  return Buffer.from(cleaned, 'hex');
}

/**
 * 构造标准 102 字节 WOL Magic Packet
 */
function buildMagicPacket(macStr) {
  const macBuf = parseMac(macStr);
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBuf.copy(packet, 6 + i * 6);
  }
  return packet;
}

/**
 * 发送 Wake-on-LAN 魔术包
 * @param {string} mac 目标主机有线网卡 MAC 地址
 * @param {object} [opts]
 * @param {string} [opts.broadcast='255.255.255.255'] 子网广播地址（如 192.168.1.255）
 * @param {number[]} [opts.ports=[9, 7]] 目标 UDP 端口
 * @param {number} [opts.repeats=2] 连发次数（提高 Wi-Fi → 路由器 → 有线转发成功率）
 */
function sendWakeOnLan(mac, opts = {}) {
  const packet = buildMagicPacket(mac);
  const targets = Array.from(new Set([
    opts.broadcast || '255.255.255.255',
    '255.255.255.255'
  ].filter(Boolean)));
  const ports = Array.isArray(opts.ports) && opts.ports.length ? opts.ports : [9, 7];
  const repeats = Math.max(1, Math.min(4, Number(opts.repeats) || 2));

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const sent = [];
    const errors = [];
    let closed = false;

    function safeClose() {
      if (closed) return;
      closed = true;
      try { socket.close(); } catch (_) {}
    }

    socket.on('error', (err) => {
      const wasClosed = closed;
      safeClose();
      if (!wasClosed) reject(err);
    });

    socket.bind(0, () => {
      if (closed) return;
      try {
        socket.setBroadcast(true);
      } catch (e) {
        errors.push(e.message);
      }

      const tasks = [];
      for (let r = 0; r < repeats; r++) {
        for (const addr of targets) {
          for (const port of ports) {
            tasks.push({ addr, port, delay: r * 120 });
          }
        }
      }

      let remaining = tasks.length;
      if (remaining === 0) {
        safeClose();
        return resolve({ ok: true, mac, sent, errors });
      }

      for (const t of tasks) {
        setTimeout(() => {
          if (closed) return;
          try {
            socket.send(packet, 0, packet.length, t.port, t.addr, (err) => {
              if (err) {
                errors.push(`${t.addr}:${t.port} -> ${err.message}`);
              } else {
                sent.push(`${t.addr}:${t.port}`);
              }
              remaining--;
              if (remaining === 0 && !closed) {
                safeClose();
                if (sent.length > 0) {
                  resolve({ ok: true, mac, sent, errors });
                } else {
                  reject(new Error(errors.join('; ') || 'WOL 发送失败'));
                }
              }
            });
          } catch (e) {
            errors.push(`${t.addr}:${t.port} -> ${e.message}`);
            remaining--;
            if (remaining === 0 && !closed) {
              safeClose();
              if (sent.length > 0) resolve({ ok: true, mac, sent, errors });
              else reject(new Error(errors.join('; ') || 'WOL 发送失败'));
            }
          }
        }, t.delay);
      }
    });
  });
}

module.exports = { parseMac, buildMagicPacket, sendWakeOnLan };
