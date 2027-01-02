#!/usr/bin/env node
// =========================================================================
// Desk Core MCP Server (Zero-Dependency JSON-RPC 2.0 over stdio)
// 将 24h 旧平板桌面中枢封装为 AI Agent（Claude Code / Antigravity / Cursor / Codex）
// 的桌面物理输入输出外设：语音播报、语音提问、桌前在场感知、流光通知卡、WOL 开机与离线提醒。
//
// 环境变量：
//   DESK_CORE_URL        默认 http://127.0.0.1:8890（例如 http://192.168.1.88:8890）
//   DESK_CORE_TOKEN      可选访问口令（平板开启 DESK_CORE_TOKEN 时必填）
//   DESK_CORE_TOKEN_FILE 可选口令文件路径
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');

const SERVER_NAME = 'desk-core-mcp';
let SERVER_VERSION = '2.1.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  if (pkg && pkg.version) SERVER_VERSION = String(pkg.version);
} catch (_) {}

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'speak',
    description: 'Speak a message aloud on the Desk Core tablet speaker using 24 kHz Edge Neural TTS (with offline VITS fallback) and illuminate the desk voice HUD. Automatically falls back to a notification card if no Desk Voice companion is connected.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Plain natural-language text to speak aloud (max 600 chars).'
        },
        source: {
          type: 'string',
          description: 'Caller label shown on the tablet HUD (e.g., "Claude Code", "Antigravity"). Default: "AI Agent".'
        },
        chime: {
          type: 'boolean',
          description: 'Play a soft attention chime before speaking. Default: false.'
        },
        wakeScreen: {
          type: 'boolean',
          description: 'Wake the tablet screen briefly before speaking. Default: true.'
        },
        fallbackNotify: {
          type: 'boolean',
          description: 'Post a visible notification card if Desk Voice is currently offline. Default: true.'
        }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'ask_user_by_voice',
    description: 'Speak a question aloud on the Desk Core tablet and listen for the user\'s spoken reply via on-device Paraformer ASR + CAM++ speaker verification. Set `kind: "confirm"` for yes/no approvals so the user may also short-press the physical EC11 knob to approve (`reason: "knob_confirm"`, `approved: true`, `inputMethod: "knob"`, `speaker.channel: "esp32-knob"` with no voiceprint score). Default `kind: "open"` prevents physical short-presses from answering open-ended questions. IMPORTANT: Always inspect `answered === true` (and `approved` / `inputMethod` when relevant), not just `ok === true`.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Concise question to speak aloud to the user (max 400 chars).'
        },
        kind: {
          type: 'string',
          enum: ['open', 'confirm'],
          description: 'Question type: "confirm" for approval/yes-no prompts (allows physical EC11 knob short-press approval for low-risk prompts, or browser HUD touch approval), or "open" for free-form spoken/text answers (default: "open").'
        },
        riskLevel: {
          type: 'string',
          enum: ['low', 'high'],
          description: 'Risk level for approval prompts: "high" blocks bare physical knob approval and requires owner voiceprint or authenticated screen touch confirmation (default: "low").'
        },
        timeoutSec: {
          type: 'integer',
          minimum: 5,
          maximum: 60,
          description: 'Seconds to wait for the user to start speaking after the prompt finishes. Default: 20.'
        },
        source: {
          type: 'string',
          description: 'Caller label shown on the tablet HUD. Default: "AI Agent".'
        },
        wakeScreen: {
          type: 'boolean',
          description: 'Wake the tablet screen before asking. Default: true.'
        },
        fallbackNotify: {
          type: 'boolean',
          description: 'Push a notification card immediately if no Desk Voice client is connected. Default: true.'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'get_desk_presence',
    description: 'Read live physical desk context from Desk Core: mmWave presence sensor (whether the user is at the desk), room temperature/humidity/lux, PC dock status (online/sleeping, CPU/GPU, active media), connected Desk Voice count, edge tablet memory, and optional Xiaomi Band health summary.',
    inputSchema: {
      type: 'object',
      properties: {
        includeHealth: {
          type: 'boolean',
          description: 'Include cached daily Xiaomi Band health metrics (steps, heart rate, sleep, SpO2). Default: false.'
        },
        includeReminders: {
          type: 'boolean',
          description: 'Include upcoming scheduled reminders stored on the tablet. Default: true.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'notify_card',
    description: 'Display a prominent notification card on the Desk Core tablet screen (supports highlight styling for AI sources like Claude/Antigravity and automatic OTP extraction).',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Card headline (max 120 chars).'
        },
        body: {
          type: 'string',
          description: 'Optional card detail body (max 600 chars).'
        },
        source: {
          type: 'string',
          description: 'Sender badge label (e.g., "Claude", "Antigravity", "CI"). Default: "AI Agent".'
        }
      },
      required: ['title'],
      additionalProperties: false
    }
  },
  {
    name: 'wake_pc',
    description: 'Smart two-stage PC wake from Desk Core: first checks/wakes the PC Desk Hub service if the PC is actually online, and only broadcasts a UDP Wake-on-LAN magic packet when the host is confirmed offline (unless forceWol is true).',
    inputSchema: {
      type: 'object',
      properties: {
        mac: {
          type: 'string',
          description: 'Optional Ethernet MAC address (AA:BB:CC:DD:EE:FF). Omit to use the PC MAC already configured in Desk Core.'
        },
        broadcast: {
          type: 'string',
          description: 'Optional LAN broadcast IPv4 address (e.g., "192.168.1.255"). Omit to use Desk Core default.'
        },
        forceWol: {
          type: 'boolean',
          description: 'Skip host/service checks and force sending the UDP WOL magic packet immediately. Default: false.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'create_reminder',
    description: 'Create a persistent 24/7 offline reminder on the Desk Core tablet. Fires with screen wake, chime, notification card, and spoken alert even if the PC is powered off.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Reminder message text.'
        },
        delayMin: {
          type: 'number',
          description: 'Minutes from now until the reminder triggers (mutually optional with delaySec / triggerAt).'
        },
        delaySec: {
          type: 'number',
          description: 'Seconds from now until the reminder triggers (minimum 3).'
        },
        triggerAt: {
          type: 'number',
          description: 'Exact Unix timestamp in milliseconds when the reminder should trigger.'
        },
        source: {
          type: 'string',
          description: 'Creator tag. Default: "mcp".'
        }
      },
      required: ['text'],
      additionalProperties: false
    }
  }
];

function isLoopbackUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch (_) {
    return false;
  }
}

function readTokenFileSafe(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(String(filePath).trim(), 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function resolveRuntimeConfig(env = process.env) {
  const rawUrl = String(env.DESK_CORE_URL || 'http://127.0.0.1:8890').trim().replace(/\/+$/, '');
  const envToken = String(env.DESK_CORE_TOKEN || env.DESK_HUB_TOKEN || '').trim();
  let tokenFile = String(env.DESK_CORE_TOKEN_FILE || '').trim();
  if (!envToken && !tokenFile && isLoopbackUrl(rawUrl)) {
    const localTokenPath = path.join(__dirname, '..', 'data', 'auth-token');
    if (fs.existsSync(localTokenPath)) {
      tokenFile = localTokenPath;
      process.stderr.write('[desk-core-mcp] Using local loopback auth-token file for automatic authentication.\n');
    }
  }
  const token = envToken || readTokenFileSafe(tokenFile);
  return { coreUrl: rawUrl || 'http://127.0.0.1:8890', coreToken: token, tokenFile };
}

function summarizeDeskPresence(statusData, { includeHealth = false, includeReminders = true } = {}) {
  const core = (statusData && statusData.core) || {};
  const sensors = core.sensors || {};
  const primarySensor = sensors.primary || null;
  const host = (statusData && statusData.host) || {};
  const media = (statusData && statusData.media) || {};
  const weather = (statusData && statusData.weather) || null;
  const edge = core.edge || {};

  const out = {
    mode: core.mode || 'unknown',
    pcOnline: !!core.pcOnline,
    pcName: core.pcName || '',
    pcLatencyMs: core.pcLatencyMs != null ? core.pcLatencyMs : null,
    voiceEnabled: !(core.extensions && core.extensions.voice === false),
    voiceClientsOnline: Number(core.voiceClients || 0),
    voiceState: core.voice ? core.voice.state : 'idle',
    presence: {
      esp32Enabled: !(core.extensions && core.extensions.esp32 === false),
      sensorOnline: !!(primarySensor && primarySensor.online),
      atDesk: primarySensor && typeof primarySensor.presence === 'boolean' ? primarySensor.presence : null,
      tempC: primarySensor && primarySensor.tempC != null ? primarySensor.tempC : null,
      humidity: primarySensor && primarySensor.humidity != null ? primarySensor.humidity : null,
      lightLux: primarySensor && primarySensor.lightLux != null ? primarySensor.lightLux : null,
      device: primarySensor ? (primarySensor.label || primarySensor.device) : null,
      updatedAt: primarySensor ? primarySensor.updatedAt : null
    },
    pc: core.pcOnline ? {
      hostname: host.hostname || '',
      cpuPercent: host.cpuPercent != null ? host.cpuPercent : null,
      memPercent: host.memPercent != null ? host.memPercent : null,
      gpuName: host.gpu ? host.gpu.name : (core.compute ? core.compute.gpuName : null),
      gpuTempC: host.gpu && host.gpu.tempC != null ? host.gpu.tempC : null,
      mediaPlaying: !!media.playing,
      mediaApp: media.app || '',
      mediaTitle: media.title || '',
      mediaArtist: media.artist || ''
    } : null,
    weather: weather ? {
      city: weather.city || '',
      tempC: weather.tempC,
      text: weather.text || '',
      humidity: weather.humidity
    } : null,
    edgeTablet: {
      version: core.version || '',
      memPercent: edge.memPercent != null ? edge.memPercent : null,
      memAvailableGB: edge.memAvailableGB != null ? edge.memAvailableGB : null,
      swapUsedGB: edge.swapUsedGB != null ? edge.swapUsedGB : null,
      uptimeSec: edge.uptimeSec != null ? edge.uptimeSec : null
    }
  };

  if (includeReminders) {
    out.reminders = Array.isArray(core.reminders) ? core.reminders.map(r => ({
      id: r.id,
      text: r.text,
      triggerAt: r.triggerAt
    })) : [];
  }

  if (includeHealth && core.miHealth && core.miHealth.hasData && !core.miHealth.disabled) {
    const h = core.miHealth;
    out.miHealth = {
      date: h.date || '',
      steps: h.steps,
      stepGoal: h.stepGoal,
      heartLatest: h.heartLatest,
      heartResting: h.heartResting,
      sleepText: h.sleepText || '',
      spo2Latest: h.spo2Latest,
      stale: !!h.stale
    };
  }
  return out;
}

function createMcpHandler({ coreUrl, coreToken = '', tokenFile = '', fetchImpl = fetch } = {}) {
  const baseUrl = String(coreUrl || 'http://127.0.0.1:8890').replace(/\/+$/, '');
  const staticToken = String(coreToken || '').trim();
  const dynamicTokenFile = String(tokenFile || '').trim();

  let warnedFallbackToken = false;

  function getActiveToken() {
    // 优先动态读取 tokenFile，支持写入或轮换平板口令后无需重启 MCP 进程即可热生效
    if (dynamicTokenFile) {
      const fileTok = readTokenFileSafe(dynamicTokenFile);
      if (fileTok) {
        warnedFallbackToken = false;
        return fileTok;
      }
      if (staticToken && !warnedFallbackToken) {
        warnedFallbackToken = true;
        process.stderr.write('[desk-core-mcp] Token file is empty or unreadable; falling back to static token.\n');
      }
    }
    return staticToken;
  }

  async function callCoreApi(endpoint, method = 'GET', body = null, timeoutMs = 10000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = {
      'Accept': 'application/json',
      'User-Agent': `${SERVER_NAME}/${SERVER_VERSION}`
    };
    const token = getActiveToken();
    if (token) {
      headers['X-DeskCore-Token'] = token;
      headers['Authorization'] = `Bearer ${token}`;
    }
    const opts = { method, headers, signal: ctrl.signal };
    if (body !== null && method !== 'GET') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      opts.body = JSON.stringify(body);
    }
    try {
      const resp = await fetchImpl(baseUrl + endpoint, opts);
      const rawText = await resp.text();
      let data = null;
      try { data = rawText ? JSON.parse(rawText) : {}; } catch (_) { data = { raw: rawText }; }
      if (!resp.ok) {
        const msg = (data && data.msg) || `HTTP ${resp.status}`;
        const hint = resp.status === 401
          ? (dynamicTokenFile
              ? ` (save tablet Desk Core token into ${dynamicTokenFile} or set DESK_CORE_TOKEN)`
              : ' (check DESK_CORE_TOKEN / DESK_CORE_TOKEN_FILE environment variable)')
          : '';
        throw new Error(`Desk Core ${method} ${endpoint} failed: ${msg}${hint}`);
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(`Desk Core ${method} ${endpoint} timed out after ${Math.round(timeoutMs / 1000)}s (${baseUrl})`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function executeTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    if (name === 'speak') {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('Parameter "text" is required and must be non-empty.');
      const res = await callCoreApi('/api/voice/speak', 'POST', {
        text,
        source: String(args.source || 'AI Agent').trim().slice(0, 24),
        chime: args.chime === true,
        wakeScreen: args.wakeScreen !== false,
        fallbackNotify: args.fallbackNotify !== false
      }, 10000);
      return res;
    }

    if (name === 'ask_user_by_voice') {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('Parameter "prompt" is required and must be non-empty.');
      const timeoutSec = Math.max(5, Math.min(60, parseInt(args.timeoutSec, 10) || 20));
      const kind = args.kind === 'confirm' ? 'confirm' : 'open';
      const riskLevel = args.riskLevel === 'high' ? 'high' : 'low';
      // 预留排队等待安全裕量，避免前序提问未结束时当前调用提前 Abort
      const res = await callCoreApi('/api/voice/ask', 'POST', {
        prompt,
        kind,
        riskLevel,
        timeoutSec,
        source: String(args.source || 'AI Agent').trim().slice(0, 24),
        wakeScreen: args.wakeScreen !== false,
        fallbackNotify: args.fallbackNotify !== false,
        wait: true
      }, (timeoutSec + 65) * 1000);
      return res;
    }

    if (name === 'get_desk_presence') {
      const statusData = await callCoreApi('/api/status', 'GET', null, 8000);
      return summarizeDeskPresence(statusData, {
        includeHealth: args.includeHealth === true,
        includeReminders: args.includeReminders !== false
      });
    }

    if (name === 'notify_card') {
      const title = String(args.title || '').trim();
      if (!title) throw new Error('Parameter "title" is required and must be non-empty.');
      const res = await callCoreApi('/api/notify', 'POST', {
        source: String(args.source || 'AI Agent').trim().slice(0, 20),
        title,
        body: String(args.body || '').trim()
      }, 8000);
      return res;
    }

    if (name === 'wake_pc') {
      const payload = {};
      if (args.mac) payload.mac = String(args.mac).trim();
      if (args.broadcast) payload.broadcast = String(args.broadcast).trim();
      if (args.forceWol === true) payload.forceWol = true;
      const res = await callCoreApi('/api/wol', 'POST', payload, 12000);
      return res;
    }

    if (name === 'create_reminder') {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('Parameter "text" is required and must be non-empty.');
      const payload = { text, source: String(args.source || 'mcp').trim().slice(0, 20) };
      if (args.triggerAt != null) payload.triggerAt = Number(args.triggerAt);
      else if (args.delaySec != null) payload.delaySec = Number(args.delaySec);
      else if (args.delayMin != null) payload.delayMin = Number(args.delayMin);
      else throw new Error('Provide one of "delayMin", "delaySec", or "triggerAt".');
      const res = await callCoreApi('/api/reminders', 'POST', payload, 8000);
      return res;
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = String(msg.method || '');

    // JSON-RPC Notification (no response expected)
    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      const clientVer = msg.params && msg.params.protocolVersion ? String(msg.params.protocolVersion) : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer)
        ? clientVer
        : SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION
          },
          instructions: 'Desk Core physical desk peripheral: speak aloud on the desk tablet, ask hands-free voice questions, read mmWave desk presence & room sensors, display notification cards, schedule offline tablet reminders, or Wake-on-LAN the desk PC.'
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: TOOLS }
      };
    }

    if (method === 'tools/call') {
      const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};
      const toolName = String(params.name || '').trim();
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const resultData = await executeTool(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(resultData, null, 2)
              }
            ],
            structuredContent: resultData,
            isError: false
          }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: `Error executing "${toolName}": ${(err && err.message) || String(err)}`
              }
            ],
            isError: true
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  return {
    TOOLS,
    executeTool,
    handleJsonRpcMessage
  };
}

function startStdioServer(handler, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;

  function sendResponse(obj) {
    if (!obj) return;
    const json = JSON.stringify(obj);
    if (useContentLengthFraming) {
      const bytes = Buffer.byteLength(json, 'utf8');
      stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      stdout.write(json + '\n');
    }
  }

  async function processRawJson(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      sendResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      });
      return;
    }
    try {
      const resp = await handler.handleJsonRpcMessage(parsed);
      if (resp) sendResponse(resp);
    } catch (err) {
      stderr.write(`[${SERVER_NAME}] Internal error: ${(err && err.message) || err}\n`);
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined) {
        sendResponse({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32603, message: 'Internal error' }
        });
      }
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Skip leading whitespace before checking framing type
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) return;
      }

      // Check LSP-style Content-Length framing
      const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        useContentLengthFraming = true;
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerStr = buffer.subarray(0, sepIdx).toString('ascii');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = parseInt(match[1], 10);
        const total = sepIdx + 4 + len;
        if (buffer.length < total) return;
        const payload = buffer.subarray(sepIdx + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        processRawJson(payload);
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      processRawJson(line);
    }
  }

  stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, buf]);
    drainBuffer();
  });

  stdin.on('end', () => {
    if (buffer.length > 0) {
      const rem = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (rem && rem.startsWith('{')) processRawJson(rem);
    }
  });
}

if (require.main === module) {
  const cfg = resolveRuntimeConfig(process.env);
  const handler = createMcpHandler(cfg);
  process.stderr.write(`[${SERVER_NAME}] v${SERVER_VERSION} ready -> ${cfg.coreUrl}${cfg.coreToken ? ' (token auth)' : ''}\n`);
  startStdioServer(handler);
}

module.exports = {
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  resolveRuntimeConfig,
  summarizeDeskPresence,
  createMcpHandler,
  startStdioServer
};
