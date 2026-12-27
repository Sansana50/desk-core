// =========================================================================
// Desk Core · 零依赖微软 Edge 神经语音合成引擎 (edge-tts.js)
// 完整实现最新 Sec-MS-GEC v2 (CS64 + SHA256) 与服务器时间偏差自动校准
// 仅依赖 Node.js 内置 tls / crypto，0 第三方 npm 包，支持 24kHz 自然人声 MP3
// =========================================================================

'use strict';

const tls = require('tls');
const crypto = require('crypto');

const EDGE_HOST = 'speech.platform.bing.com';
const EDGE_PORT = 443;
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = '143';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;

const WIN_EPOCH = 11644473600;
const U32 = 0xFFFFFFFF;

const SHA256_INITIAL = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19
];
const SHA256_STATE = [
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
  0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2
];
const SHA256_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
  0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
  0xD258B060, 0x72766564
];
const SHA256_K = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2
];
const SHA256_ADJUSTMENT = 0xC9DC06A7;
const SHA256_BLOCK_K = [...SHA256_K.slice(0, 14), SHA256_ADJUSTMENT, ...SHA256_K.slice(15)];
const SHA256_SIGMA0_ADJ = 0x059C0B80;
const SHA256_SIGMA1_ADJ = 0x000B92C0;

const CS64_COEFFS = [
  [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038], [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA], [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167]
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJ0 = 0xF2F90B1A;
const CS64_ADJ1 = 0x0B1A0000;

// 精选 B 站高口碑自然神经音色（24kHz）
const EDGE_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓（温柔自然 · 推荐女声）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊（活泼甜美 · 少女音）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', name: '云希（阳光少年 · B站热门男声）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunjianNeural', name: '云健（磁性沉稳 · 纪录片/游戏解说）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunyangNeural', name: '云扬（清晰干练 · 专业播音男声）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏（软萌少年 · 可爱童声）', lang: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北（东北话 · 幽默亲切女声）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮（陕西话 · 爽朗女声）', lang: 'zh-CN', gender: 'Female' },
  { id: 'zh-TW-HsiaoChenNeural', name: '晓臻（台湾甜美 · 软糯女声）', lang: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-HsiaoYuNeural', name: '晓雨（台湾温柔 · 知性女声）', lang: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-YunJheNeural', name: '云哲（台湾温暖 · 柔和男声）', lang: 'zh-TW', gender: 'Male' },
  { id: 'zh-HK-HiuMaanNeural', name: '晓曼（粤语自然 · 女声）', lang: 'zh-HK', gender: 'Female' },
  { id: 'zh-HK-WanLungNeural', name: '云龙（粤语清晰 · 男声）', lang: 'zh-HK', gender: 'Male' },
  { id: 'en-US-EmmaMultilingualNeural', name: 'Emma（中英双语自然女声）', lang: 'en-US', gender: 'Female' },
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew（中英双语自然男声）', lang: 'en-US', gender: 'Male' },
  { id: 'ja-JP-NanamiNeural', name: 'Nanami（日语元气女声）', lang: 'ja-JP', gender: 'Female' }
];

let clockSkewSeconds = 0;

function u32(v) { return v >>> 0; }
function mul32(a, b) { return Math.imul(a, b) >>> 0; }
function rotr(v, n) { return ((v >>> n) | (v << (32 - n))) >>> 0; }
function rol16(v) { return (((v << 16) | (v >>> 16)) >>> 0); }
function sigma0(v) { return (rotr(v, 7) ^ rotr(v, 18) ^ (v >>> 3)) >>> 0; }
function sigma1(v) { return (rotr(v, 17) ^ rotr(v, 19) ^ (v >>> 10)) >>> 0; }

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const K = firstRound === 14 ? SHA256_BLOCK_K : SHA256_K;
  for (let i = firstRound; i < 64; i++) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = u32(h + s1 + ch + K[i] + words[i]);
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = u32(s0 + maj);
    h = g; g = f; f = e; e = u32(d + t1);
    d = c; c = b; b = a; a = u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSchedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = u32(sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]);
  }
}

function sha256Init(data7) {
  const words = new Array(64).fill(0);
  words[14] = ((data7[0] << 16) | (data7[1] << 8) | data7[2]) >>> 0;
  words[15] = data7.readUInt32BE(3);
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]);
      val = u32(val + (i === 16 ? ((s1 ^ SHA256_SIGMA1_ADJ) >>> 0) : s1));
    }
    if (i - 7 >= 14) val = u32(val + words[i - 7]);
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]);
      val = u32(val + (i === 29 ? ((s0 ^ SHA256_SIGMA0_ADJ) >>> 0) : s0));
    }
    words[i] = val;
  }
  words[30] = u32(
    sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] +
    SHA256_ADJUSTMENT - SHA256_K[14]
  );
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => u32(x + working[idx]));
}

function sha256CustomDigest(dataBuf) {
  const length = 57 + dataBuf.length;
  const rem = dataBuf.subarray(7);
  const padZeroLen = ((55 - length) % 64 + 64) % 64;
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(length) * 8n, 0);
  const padded = Buffer.concat([rem, Buffer.from([0x80]), Buffer.alloc(padZeroLen), lenBuf]);

  let state = sha256Init(dataBuf.subarray(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = new Array(64);
    for (let i = 0; i < 16; i++) words[i] = padded.readUInt32BE(off + i * 4);
    expandSchedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => u32(x + working[idx]));
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function wordsLe4Even(buf) {
  const pad = (-buf.length % 4 + 4) % 4;
  const padded = pad ? Buffer.concat([buf, Buffer.alloc(pad)]) : buf;
  const words = [];
  for (let i = 0; i < padded.length; i += 4) words.push(padded.readUInt32LE(i));
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function cs64Digest(dataBuf, digestBuf) {
  const keyA = (digestBuf.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digestBuf.readUInt32LE(4) | 1) >>> 0;
  const factors = [mul32(keyA, CS64_FACTOR), mul32(keyB, CS64_FACTOR)];
  const terms = [];
  const offsets = [];
  for (let i = 0; i < CS64_COEFFS.length; i++) {
    terms.push(mul32(CS64_COEFFS[i][0], factors[i % 2]));
    offsets.push(CS64_COEFFS[i][1]);
  }
  const dataWords = wordsLe4Even(Buffer.concat([Buffer.from([0]), dataBuf]));
  for (let i = 0; i < dataWords.length; i++) {
    const w = dataWords[i];
    let term = mul32(w, i % 2 === 0 ? keyA : keyB);
    let offset = mul32(rol16(w), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB);
    if (i === 0) {
      term = u32(term + mul32(CS64_ADJ0, factors[0]));
      offset = u32(offset + CS64_ADJ1);
    }
    terms.push(term);
    offsets.push(offset);
  }
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1];
    let t = rol16(u32(offsets[i] + x));
    let q = mul32(t, 0x76F50F34);
    swapAcc = u32(swapAcc + u32(mul32(rol16(q), 0xC3EFEA97) + q));

    t = rol16(u32(offsets[i + 1] + y));
    q = mul32(t, 0x1881CE3C);
    swapLast = u32(mul32(rol16(q), 0x35BD1EC9) + q);
    swapAcc = u32(swapAcc + swapLast);

    state = u32(mul32(state, keyA) + x);
    state = mul32(rol16(state), 0xCF98B111);
    state = mul32(rol16(state), 0x87085B9F);
    state = mul32(rol16(state), 0x12CEB96D);
    state = mul32(rol16(state), 0x257E1D83);
    acc = u32(acc + state);

    t = u32(mul32(state, keyB) + y);
    t = mul32(rol16(t), 0xA27416F5);
    t = mul32(rol16(t), 0xD38396FF);
    state = mul32(rol16(mul32(rol16(t), 0x7C932B89)), 0xBFA49F69);
    acc = u32(acc + state);
  }
  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return out.toString('hex').toUpperCase();
}

function generateSecMsGecV2() {
  let ticks = Math.floor(Date.now() / 1000 + clockSkewSeconds);
  ticks += WIN_EPOCH;
  ticks -= (ticks % 300);
  const ticks100ns = BigInt(ticks) * 10000000n;
  const strBuf = Buffer.from(ticks100ns.toString() + TRUSTED_CLIENT_TOKEN, 'ascii');
  const digest = sha256CustomDigest(strBuf);
  const cs64 = cs64Digest(strBuf, digest);
  return `${cs64}-${digest.toString('hex').toUpperCase()}`;
}

function formatEdgeTimestamp() {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(Date.now() + clockSkewSeconds * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function escapeXml(text) {
  return String(text || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  const maskKey = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  return Buffer.concat([header, masked]);
}

function synthesizeOnce(text, opts) {
  const voice = String(opts.voice || 'zh-CN-XiaoxiaoNeural').trim();
  const rate = String(opts.rate || '+5%').trim();
  const pitch = String(opts.pitch || '+0Hz').trim();
  const volume = String(opts.volume || '+0%').trim();
  const timeoutMs = Math.max(2000, Math.min(20000, Number(opts.timeoutMs || 9000)));

  return new Promise((resolve, reject) => {
    const connId = crypto.randomBytes(16).toString('hex');
    const reqId = crypto.randomBytes(16).toString('hex');
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const gec = generateSecMsGecV2();
    const wsKey = crypto.randomBytes(16).toString('base64');

    const reqPath = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${connId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const handshake = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${EDGE_HOST}`,
      `Upgrade: websocket`,
      `Connection: Upgrade`,
      `Sec-WebSocket-Key: ${wsKey}`,
      `Sec-WebSocket-Version: 13`,
      `Pragma: no-cache`,
      `Cache-Control: no-cache`,
      `Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold`,
      `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
      `Accept-Language: zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7`,
      `Cookie: muid=${muid};`,
      '', ''
    ].join('\r\n');

    let settled = false;
    let upgraded = false;
    let rxBuf = Buffer.alloc(0);
    const audioChunks = [];
    let fragOpcode = 0;
    let fragParts = [];

    const timer = setTimeout(() => {
      finishErr(new Error('Edge TTS timeout'));
    }, timeoutMs);

    const sock = tls.connect({
      host: EDGE_HOST,
      port: EDGE_PORT,
      servername: EDGE_HOST
    }, () => {
      sock.write(handshake);
    });

    function cleanup() {
      clearTimeout(timer);
      try { sock.destroy(); } catch (_) {}
    }

    function finishOk(buf) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf);
    }

    function finishErr(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }

    function handleWsMessage(opcode, payload) {
      if (opcode === 0x8) {
        if (audioChunks.length > 0) finishOk(Buffer.concat(audioChunks));
        else finishErr(new Error('Edge TTS closed without audio'));
        return;
      }
      if (opcode === 0x9) {
        try { sock.write(buildWsFrame(0xA, payload)); } catch (_) {}
        return;
      }
      if (opcode === 0x1) {
        const str = payload.toString('utf8');
        if (str.includes('Path:turn.end')) {
          if (audioChunks.length > 0) finishOk(Buffer.concat(audioChunks));
          else finishErr(new Error('Edge TTS turn.end with no audio'));
        }
        return;
      }
      if (opcode === 0x2) {
        if (payload.length < 2) return;
        const hdrLen = payload.readUInt16BE(0);
        if (2 + hdrLen > payload.length) return;
        const hdr = payload.subarray(2, 2 + hdrLen).toString('utf8');
        if (hdr.includes('Path:audio')) {
          const audioData = payload.subarray(2 + hdrLen);
          if (audioData.length > 0) audioChunks.push(Buffer.from(audioData));
        }
      }
    }

    function drainWsFrames() {
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0F;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7F;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (rxBuf.length < offset + maskLen + payloadLen) return;

        let payload = rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const mk = rxBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mk[i & 3];
          payload = unmasked;
        }
        rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);

        if (opcode >= 0x8) {
          handleWsMessage(opcode, payload);
        } else if (!fin) {
          if (opcode !== 0) {
            fragOpcode = opcode;
            fragParts = [Buffer.from(payload)];
          } else {
            fragParts.push(Buffer.from(payload));
          }
        } else {
          if (opcode === 0) {
            fragParts.push(Buffer.from(payload));
            const full = Buffer.concat(fragParts);
            const op = fragOpcode;
            fragParts = [];
            fragOpcode = 0;
            handleWsMessage(op, full);
          } else {
            handleWsMessage(opcode, payload);
          }
        }
      }
    }

    sock.on('data', (chunk) => {
      if (settled) return;
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (!upgraded) {
        const sep = rxBuf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headText = rxBuf.subarray(0, sep).toString('utf8');
        rxBuf = rxBuf.subarray(sep + 4);
        const firstLine = headText.split('\r\n')[0] || '';
        const statusMatch = firstLine.match(/HTTP\/1\.\d\s+(\d+)/);
        const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0;
        if (statusCode !== 101) {
          const dateMatch = headText.match(/^Date:\s*(.+)$/im);
          const err = new Error(`Edge TTS handshake HTTP ${statusCode}`);
          err.statusCode = statusCode;
          err.serverDate = dateMatch ? dateMatch[1].trim() : null;
          return finishErr(err);
        }
        upgraded = true;
        const ts = formatEdgeTimestamp();
        const cfgMsg =
          `X-Timestamp:${ts}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`;
        const ssml =
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
          `<voice name='${escapeXml(voice)}'>` +
          `<prosody pitch='${escapeXml(pitch)}' rate='${escapeXml(rate)}' volume='${escapeXml(volume)}'>` +
          `${escapeXml(text)}` +
          `</prosody></voice></speak>`;
        const ssmlMsg =
          `X-RequestId:${reqId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${ts}Z\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml;
        sock.write(buildWsFrame(0x1, Buffer.from(cfgMsg, 'utf8')));
        sock.write(buildWsFrame(0x1, Buffer.from(ssmlMsg, 'utf8')));
      }
      drainWsFrames();
    });

    sock.on('error', (err) => finishErr(err));
    sock.on('close', () => {
      if (!settled) {
        if (audioChunks.length > 0) finishOk(Buffer.concat(audioChunks));
        else finishErr(new Error('Edge TTS socket closed prematurely'));
      }
    });
  });
}

// 内存 LRU 缓存（缓存最近 48 条短句与流式预热分句回复，<=120 字均纳入缓存，命中 <5ms 秒出音频）
const ttsCache = new Map();
const TTS_CACHE_MAX = 48;

/**
 * 合成微软 Edge 24kHz 自然神经语音 MP3（含短句/流式预热内存缓存，遇 403 自动根据服务器 Date 校时重试一次）
 */
async function synthesizeEdgeTts(text, opts = {}) {
  const clean = String(text || '').trim().slice(0, 600);
  if (!clean) throw new Error('Empty TTS text');
  const voice = String(opts.voice || 'zh-CN-XiaoxiaoNeural').trim();
  const rate = String(opts.rate || '+5%').trim();
  const pitch = String(opts.pitch || '+0Hz').trim();
  const cacheKey = clean.length <= 120 ? `${voice}|${rate}|${pitch}|${clean}` : '';

  if (cacheKey && ttsCache.has(cacheKey)) {
    const hit = ttsCache.get(cacheKey);
    ttsCache.delete(cacheKey);
    ttsCache.set(cacheKey, hit);
    return hit;
  }

  let audioBuf;
  try {
    audioBuf = await synthesizeOnce(clean, { ...opts, voice, rate, pitch });
  } catch (err) {
    if (err && err.statusCode === 403 && err.serverDate) {
      const serverSec = Math.floor(Date.parse(err.serverDate) / 1000);
      if (Number.isFinite(serverSec) && serverSec > 1700000000) {
        const localSec = Math.floor(Date.now() / 1000);
        clockSkewSeconds = serverSec - localSec;
        audioBuf = await synthesizeOnce(clean, { ...opts, voice, rate, pitch });
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (cacheKey && audioBuf && audioBuf.length > 0 && audioBuf.length <= 200 * 1024) {
    ttsCache.set(cacheKey, audioBuf);
    while (ttsCache.size > TTS_CACHE_MAX) {
      const oldest = ttsCache.keys().next().value;
      ttsCache.delete(oldest);
    }
  }
  return audioBuf;
}

module.exports = {
  EDGE_VOICES,
  synthesizeEdgeTts
};
