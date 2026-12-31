# Desk Core MCP Server

Zero-dependency stdio **Model Context Protocol (MCP)** server that turns your always-on `Desk Core` tablet into a physical voice, screen, and presence peripheral for desktop AI agents (**Claude Code**, **Antigravity**, **Cursor**, **Codex**).

## Exposed Tools

| Tool | Purpose |
| :--- | :--- |
| `speak` | Speak aloud on the tablet speaker via 24 kHz Edge Neural TTS (offline VITS fallback). Automatically falls back to a notification card if `Desk Voice` is offline. |
| `ask_user_by_voice` | Speak a question aloud and capture the user's spoken reply via on-device Paraformer ASR + CAM++ speaker verification — ideal for hands-free approvals or follow-up questions. |
| `get_desk_presence` | Read live desk context: ESP32 mmWave presence, room temperature/humidity/lux, PC dock status (online/sleeping, CPU/GPU, active media), connected voice clients, edge tablet RAM, and optional Xiaomi Band health metrics. |
| `notify_card` | Display a highlight notification card on the tablet screen (with automatic OTP detection). |
| `wake_pc` | Broadcast a UDP Wake-on-LAN magic packet from the 24/7 tablet to wake your desk PC. |
| `create_reminder` | Schedule a persistent 24/7 offline tablet reminder that fires even when your PC is off. |

---

## Configuration

Set `DESK_CORE_URL` to your tablet's LAN or Tailscale address (default `http://127.0.0.1:8890`). If your tablet has token protection enabled, also pass `DESK_CORE_TOKEN`.

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://192.168.1.100:8890",
        "DESK_CORE_TOKEN": "your-token-if-enabled"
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
