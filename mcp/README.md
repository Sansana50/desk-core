# Desk Core MCP Server

Zero-dependency stdio **Model Context Protocol (MCP)** server that turns your always-on `Desk Core` tablet into a physical voice, screen, and presence peripheral for desktop AI agents (**Claude Code**, **Antigravity**, **Cursor**, **Codex**).

## Exposed Tools

| Tool | Purpose |
| :--- | :--- |
| `speak` | Speak aloud on the tablet speaker via 24 kHz Edge Neural TTS (offline VITS fallback). Automatically falls back to a notification card if `Desk Voice` is offline. |
| `ask_user_by_voice` | Speak a question aloud and capture the user's spoken reply via on-device Paraformer ASR + CAM++ speaker verification. Set `kind: "confirm"` for yes/no approvals so the user may also short-press the ESP32 EC11 knob (`reason: "knob_confirm"`, `approved: true`); default `kind: "open"` only wakes the screen on short press. |
| `get_desk_presence` | Read live desk context: ESP32 mmWave presence, room temperature/humidity/lux, PC dock status (online/sleeping, CPU/GPU, active media), connected voice clients, edge tablet RAM, and optional Xiaomi Band health metrics. |
| `notify_card` | Display a highlight notification card on the tablet screen (with automatic OTP detection). |
| `wake_pc` | Two-stage smart PC wake: probes `Desk Hub (:8899)` → triggers `Wake Guard (:8898)` to start the service if host is online → broadcasts UDP Wake-on-LAN only when host is confirmed offline (or `forceWol: true`). |
| `create_reminder` | Schedule a persistent 24/7 offline tablet reminder that fires even when your PC is off. |

---

## Configuration

Set `DESK_CORE_URL` to your tablet's LAN or Tailscale address (default `http://127.0.0.1:8890`). Authentication token lookup order:
1. `DESK_CORE_TOKEN_FILE` (recommended for long-lived MCP sessions — re-read on every request so tablet token rotation takes effect without restarting the MCP server);
2. `DESK_CORE_TOKEN` (or fallback `DESK_HUB_TOKEN`);
3. When `DESK_CORE_URL` points to loopback (`127.0.0.1`/`localhost`) and neither env var is set, automatically reads `desk-core/data/auth-token`.

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://192.168.1.100:8890",
        "DESK_CORE_TOKEN_FILE": "/path/to/desk-core/data/pad-auth-token"
      }
    }
  }
}
```

### Antigravity / Cursor / Generic MCP Client

Point the stdio server command to `node <path-to-desk-core>/mcp/server.js` with the same `DESK_CORE_URL` (and optional `DESK_CORE_TOKEN`) environment variables.

## Quick Local Smoke Test

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | node mcp/server.js
```
