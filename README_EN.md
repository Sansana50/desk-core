# Desk Core

<p align="center">
  <strong>Always-On Offline Voice Desk Companion for Old Android Tablets — Works Even When Your PC Is Off</strong><br/>
  24/7 autonomous edge hub + on-device bilingual wake word & speaker filtering + on-demand PC compute dock
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v2.2.0-0ea5e9?style=flat-square" alt="Version v2.2.0" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml"><img src="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml/badge.svg" alt="Desk Core CI" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/android-apk.yml"><img src="https://img.shields.io/badge/Android-Desk%20Voice%20v2.2.0%20APK-6366f1?style=flat-square" alt="Android Desk Voice" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-10b981?style=flat-square" alt="Node.js >= 20" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong> | <a href="./ARCHITECTURE.md">Architecture</a> | <a href="./CHANGELOG.md">Changelog</a> | <a href="./SECURITY.md">Security</a> | <a href="https://sansana50.github.io/desk-hub/?demo=1"><strong>🚀 30s Live Demo</strong></a>
</p>

> **Try in 30 Seconds (Zero Install)**: Open the [Interactive Browser Demo](https://sansana50.github.io/desk-hub/?demo=1) right away, or start a live local container with `git clone https://github.com/Sansana50/desk-core.git && cd desk-core && docker compose up -d`.
>
> **Relationship to [Desk Hub](https://github.com/Sansana50/desk-hub)**: `Desk Core` is the 24/7 central service running on your spare tablet or mini Linux box, while `Desk Hub` acts as its optional lightweight PC host agent. When your PC is asleep or powered off, `Desk Core` continues running autonomously (clock, weather, notifications, reminders, voice assistant, Wake-on-LAN); when the PC powers on, it automatically hot-mounts PC telemetry, SMTC media controls, clipboard, and optional local GPU inference.

---

## Interface Preview (Sanitized Demo)

<p align="center">
  <img src="./docs/screenshots/desk-core-flow.gif" alt="Desk Core workflow demo: autonomous standby -> voice reply -> Wake-on-LAN -> PC docked vinyl stage" width="760" />
  <br/>
  <sub>UI flow preview (sanitized demo data): PC-off autonomous mode → offline wake & speaker-verified reply → Wake-on-LAN → PC hot-mounted vinyl stage</sub>
</p>

| PC Off · Autonomous Mode + ESP32 Desk Sensors | On-Device Wake + Speaker Badge + Voice HUD |
| :---: | :---: |
| ![Autonomous Mode](./docs/screenshots/core-autonomous.png) | ![Voice HUD](./docs/screenshots/core-autonomous-voice.png) |

| PC Online · Hot-Mounted Telemetry & Vinyl Stage | Settings → Extensions Hub (Per-Module Switches) |
| :---: | :---: |
| ![PC Docked Vinyl Stage](./docs/screenshots/core-pc-docked-vinyl.png) | ![Extensions Hub](./docs/screenshots/core-extensions-hub.png) |

---

## Why Desk Core Exists

- Compared with PC-tethered desk dashboards (e.g., `PhoneBox` / `Macro Deck`): **your tablet stays alive 24/7 when your PC is off** and can wake the PC via Wake-on-LAN.
- Compared with ESP32 voice hardware kits (e.g., `xiaozhi-esp32`): **reuses an old Android tablet you already own**, with screen, mic, and speaker included.
- Compared with smart-home-first panels (e.g., `Home Assistant Assist` / `dash-voice`): built specifically around a **personal desk + PC workflow** (bilingual wake words, reminders, cross-device notifications, WOL, and desktop triggers).

> **Progressive 3-Level Adoption (3-Minute Quickstart)**:
> - **L1 · 3-Minute Browser Quickstart (Start here)**: Run `npm start` or `docker compose up -d` on your PC/Mac/Linux box, then open the QR URL on any spare tablet/phone browser to get the StandBy display + **MCP voice playback & touch approval cockpit** (no Termux or APK required; requires host online and has no offline background wake word).
> - **L2 · 24/7 Autonomous Old Tablet**: Deploy Termux + `Desk Voice` APK on a 64-bit Android 8.0+ (`arm64-v8a`) tablet for PC-off autonomy, offline bilingual wake word, speaker filtering, and two-stage WOL.
> - **L3 · Physical Desk Hardware**: Add an ESP32-S3 mmWave radar + EC11 rotary approval knob (~$5) for presence wake and tactile approvals.
>
> **Dependency scope**: The companion repo **[Desk Hub](https://github.com/Sansana50/desk-hub)** stays strictly zero-dependency; `Desk Core`'s Node server stays lightweight (no `npm install` needed), while its full edge stack includes Sherpa-ONNX models in the Android companion and optional OpenAI-compatible / Edge TTS & LLM providers.

---

## Offline vs. Online Boundaries

| Component | Where It Runs | Requires Internet? | Notes |
|---|---|---|---|
| **Bilingual Wake Word** (Sherpa-ONNX) | On-device (tablet) | **100% Offline** | `zh-en-3M` + English BPE `gigaspeech-3.3M` |
| **Speech-to-Text (ASR) & Speaker Filter (CAM++)** | On-device (tablet) | **100% Offline** | Multi-prototype voiceprint filtering; stored locally only |
| **Fast-Track Local Commands / Alarms / WOL** | On-device (tablet) | **100% Offline** (LAN for WOL) | Persistent reminders, Pomodoro, local actions |
| **Synced Life Memory & Health Cache Reads** | On-device (tablet) | **Readable Offline** | Periodically cached locally from PC agent |
| **Primary LLM Reasoning** | Cloud or LAN PC | **Cloud requires internet** | Supports OpenCode Go / OpenAI / Anthropic; optional LAN Ollama when PC is awake |
| **Neural TTS** | Edge TTS / OpenAI-Compatible TTS / Offline VITS | **Configurable (with fallback)** | Supports free Edge TTS, standard `/v1/audio/speech` (local Kokoro/CosyVoice or cloud fallback), and on-device offline VITS |

---

## Verified Hardware, OS & Transport Security Matrix

| Tier | Verified Target | Measured Footprint & Notes |
| :--- | :--- | :--- |
| **L1 Browser / Docker** | Windows 11 / Ubuntu 24.04 Docker (`node:20-alpine` / `node:22`) | Zero npm deps, ~10s image build, ~38 MB RSS, verified on every CI push |
| **L2 Spare Android Tablet** | Xiaomi Mi Pad 4 (Snapdragon 660, Android 8.1 `arm64-v8a` + Termux) | Node edge hub ~45 MB RAM; `Desk Voice` APK ~82 MB (offline KWS+VAD+CAM+++ASR+VITS), 24/7 foreground service |
| **L3 Physical Desk Node** | ESP32-S3 + LD2410C mmWave + SHT30/BH1750 + EC11 knob (BOM ~\$5–\$8) | Uses scoped least-privilege `X-DeskSensor-Token` (strictly limited to `POST /api/sensor/report`) |
| **Transport Encryption** | **Tailscale (`100.64/10`)** / **Native HTTPS (`DESK_CORE_TLS_CERT` + `DESK_CORE_TLS_KEY`)** / Caddy reverse proxy | Recommended for non-isolated Wi-Fi; set `DESK_REQUIRE_LOOPBACK_TOKEN=1` on shared multi-user hosts |

## Architecture: Edge Autonomy + Optional PC Dock

```text
  ┌────────── Interaction & Edge Sensors ──────────┐
  │  • Tablet Browser (http://127.0.0.1:8890/)     │
  │  • Desk Voice APK (Dual KWS + CAM++ + ASR/TTS) │
  │  • Optional ESP32-S3 Radar / Climate Nodes     │
  └──────────────────────┬─────────────────────────┘
                         ▼
  ┌──────── Desk Core (24/7 Tablet / SBC) ─────────┐
  │  • Autonomous Clock, Weather, Notes, Reminders │
  │  • 24h Notification Inbox + OTP Extraction     │
  │  • Native UDP Wake-on-LAN Magic Packet Sender  │
  │  • Dual-Track Voice Brain + Streaming TTS LRU  │
  │  • SSE Voice Aura, Alarms & UI Commands        │
  └──────────────────────┬─────────────────────────┘
                         │ Auto-Heartbeat (Hot-Mount)
                         ▼
  ┌────────── PC Node (Optional · Desk Hub) ───────┐
  │  • Desk Hub (:8899) -> Telemetry / SMTC / Clip │
  │  • Optional Local GPU Endpoint (e.g. Ollama)   │
  └────────────────────────────────────────────────┘
```

- **Autonomous Mode (PC Offline)**: Switches smoothly to `● Autonomous`, presenting one-tap **Wake-on-LAN**, stand-alone clock faces (Minimal / 3D Split-Flap / Analog Split), weather, notifications, reminders, and voice controls.
- **PC Docked Mode (PC Online)**: Automatically hot-mounts **[Desk Hub](https://github.com/Sansana50/desk-hub)** for CPU/GPU/disk stats, SMTC music stage, shared clipboard, and allowlisted PC app/URL launching. Optional modules (Voice, ESP32, Xiaomi Band Health, Shared Life Memory) can be toggled individually under **Settings → Extensions** (full release history in [CHANGELOG.md](./CHANGELOG.md)).

---

## MCP Physical Desk Peripheral (`mcp/server.js`)

Includes a zero-dependency stdio **Model Context Protocol (MCP)** server that exposes your always-on tablet as a physical voice, display, and presence peripheral for **Claude Code**, **Antigravity**, **Cursor**, and **Codex** (details in [mcp/README.md](./mcp/README.md)):

| Tool | Purpose |
| :--- | :--- |
| `speak` | Speak aloud on the tablet speaker or L1 browser cockpit via Edge / OpenAI-compatible TTS / offline VITS (with Web Speech & notification fallback) |
| `ask_user_by_voice` | Ask an open question or request `confirm` / `high`-risk approval via L1 browser touch cockpit, L2 on-device voice + speaker verification, or L3 ESP32 rotary knob |
| `get_desk_presence` | Read mmWave desk presence, room climate/lux, PC dock status/media, connected voice client count, tablet RAM, and optional Xiaomi Band summary |
| `notify_card` | Display a highlight notification card on the tablet screen (with automatic OTP detection) |
| `wake_pc` | Broadcast a Wake-on-LAN magic packet from the 24/7 tablet to wake the desk PC |
| `create_reminder` | Schedule a persistent 24/7 offline tablet reminder that fires even when the PC is off |

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://192.168.1.100:8890",
        "DESK_CORE_TOKEN": "optional-token"
      }
    }
  }
}
```

---

## Empirical Old-Tablet Measurements (Mi Pad 4 · Snapdragon 660 / 3.6 GB RAM)

Measured on-device via `dumpsys meminfo` (Android 8.1, Termux + Via fullscreen + `Desk Voice` foreground service):

| Metric | Previous (All Models Resident) | Current (Lazy VITS/ASR + `filesDir` Read) | Notes |
| :--- | ---: | ---: | :--- |
| `Desk Voice` Standby PSS | `393.4 MB` | **`171.6 MB`** (-56.4%) | Only KWS + VAD + CAM++ resident |
| `Desk Voice` Post-120s Idle Release PSS | `393.4 MB` | **`206.9 MB`** (-47.4%) | Auto-releases idle native sessions |
| `Node` Edge Server `VmRSS` | `41.5 MB` (47h continuous) | **`~42–52 MB`** | Zero npm dependencies, flat memory curve |
| `Paraformer int8` (78 MB) Cold Load | `4,916 ms` (APK stream) | **`4,587 ms`** (`filesDir` direct) | One-time 349ms disk extract; hidden behind wake-time parallel prewarm, 0ms within 120s follow-up |

---

## Quick Start

### Option A: L1 3-Minute Quickstart — Docker or Node.js >= 20 (Linux / macOS / Windows / SBC)

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
# Either run directly with Node.js >= 20:
npm start
# Or start with Docker Compose (auto-generates a 24-char random token on first run; never use static demo tokens or "off" in bridge mode):
DESK_CORE_PUBLIC_HOST=192.168.1.50 docker compose up -d
docker exec desk-core cat /app/data/auth-token
# Or supply your own generated strong token:
# DESK_CORE_TOKEN="$(openssl rand -hex 16)" DESK_CORE_PUBLIC_HOST=192.168.1.50 docker compose up -d
```

Open `http://127.0.0.1:8890/` and follow the built-in 3-step Quickstart Wizard to unlock browser TTS, copy your MCP JSON, and test a live approval card in under 3 minutes. All settings persist locally in gitignored `data/core-config.json`.

### Option B: 24/7 on an Android Tablet via Termux + Termux:Boot

1. Install matching-signature **Termux** and **Termux:Boot** from GitHub Releases and disable battery optimization for both.
2. Run the idempotent one-line bootstrapper inside Termux (installs dependencies, configures `Termux:Boot`, starts Desk Core, and runs `npm run doctor`; safe to re-run for upgrades):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/Sansana50/desk-core/main/scripts/install-termux.sh | sh
   ```
3. Open `http://127.0.0.1:8890/` in your tablet browser (Via Browser fullscreen recommended). Run `npm run doctor` (or `npm run doctor -- --json`) anytime to inspect auth, Fail-Closed, PC dock, and manifest health.
4. To verify long-term memory stability on constrained tablets, run the included 72-hour soak monitor (tracks Linux `MemAvailable` and per-process PSS):
   ```sh
   sh ~/desk-core/scripts/soak-monitor-pad.sh
   ```

### Option C: Install or Build the Desk Voice Companion (`android-voice/`)

Download `DeskVoice-arm64-release.apk` from **[GitHub Releases](https://github.com/Sansana50/desk-core/releases)**, or fetch models and build locally:

> **Persistent release signing for in-place upgrades**: `android-voice/app/build.gradle.kts` reads a persistent release keystore from gitignored `android-voice/keystore.properties` or CI secrets (`DESK_VOICE_KEYSTORE_BASE64`, `DESK_VOICE_STORE_PASSWORD`, `DESK_VOICE_KEY_ALIAS`, `DESK_VOICE_KEY_PASSWORD`) so updates preserve local CAM++ voiceprints. Unconfigured local developer builds gracefully fall back to the local debug keystore.

```powershell
cd android-voice
powershell -ExecutionPolicy Bypass -File .\fetch-models.ps1
.\gradlew.bat :app:assembleRelease
adb install -r .\app\build\outputs\apk\release\app-release.apk
```

---

## Security & Privacy Boundaries

- **Network allowlist**: Only permits loopback, RFC1918 private LANs, and Tailscale (`100.64.0.0/10`). Do not expose directly to the public internet.
- **Default-deny token auth, Fail-Closed & scoped sensor isolation**: Fresh installs automatically generate and persist a random 24-char token to `data/auth-token` (`0600`). Except `/api/health`, `/api/network`, and `/api/auth/enable`, **every `/api/*` endpoint enforces a single centralized default-deny auth gate** (Fail-Closed primitive, `?token=` query auth disabled by default, verified by static route coverage tests); if `data/auth-token` becomes unreadable or corrupted, the server keeps its in-memory cached token or enters Fail-Closed `503` mode. In Docker bridge mode, always keep token auth enabled (never set `DESK_CORE_TOKEN=off`). ESP32 & ESPHome sketches default to a scoped `DESK_SENSOR_TOKEN` / `data/sensor-token` (`0600`) via `X-DeskSensor-Token` (**note: sensor transport is plain LAN HTTP — keep ESP32 on a trusted/isolated local Wi-Fi and never expose over public internet**). All browser requests and SSE streams (`public/js/sse-client.js`) authenticate via HTTP headers with zero `?token=` query strings; `/qr` embeds `#token=...` and strips it immediately on load. Outbound requests use `src/outbound-fetch.js` with connection-level DNS IP pinning, strict default-deny loopback/private-LAN policies, and real NIC self-recursion guards; all 7 Android Sherpa-ONNX build inputs are SHA-256 pinned in `android-voice/third-party-digests.sha256`.
- **Voiceprint storage & threat model**:
  - Voiceprint feature profiles (`voiceprints.json`) remain strictly on-device in private app storage and are never uploaded; runtime configs, API keys, cached weather, and `public/local-theme.css` are gitignored.
  - **Important**: CAM++ speaker recognition is designed to filter background audio and distinguish household speakers for convenience. It is **not cryptographically resistant to replay or voice-cloning attacks** and should not replace network token authentication.

---

## Roadmap

1. **Interoperability over duplication**: Allow `Desk Voice` to act as a standalone voice endpoint (Webhook / MQTT) usable alongside dashboards such as `PhoneBox` or Home Assistant.
2. **Lower Android install friction**: Consolidate the web shell and lightweight edge runtime into a single APK to reduce reliance on Termux.
3. **Per-device approval sessions**: Build on `DESK_CORE_TOKEN` + `DESK_SENSOR_TOKEN` scoping with short-lived per-device session tokens for multi-device households.

---

## HTTP API Summary

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Health check: unauthenticated returns minimal 5 fields (`ok`, `isCore`, `version`, `authRequired`, `authError`); authenticated/loopback returns full telemetry (`mode`, `configCorrupt`, `sensorTokenEnabled`, `voiceClients`) |
| `/api/status` | `GET` | Unified status (accurate edge memory/CPU, PC dock telemetry, weather, sensors, voice state) |
| `/qr` / `/api/network` | `GET` | QR pairing page and LAN/Tailscale URLs (auto-embeds token for trusted origins) |
| `/api/wol` | `POST` | Two-stage smart wake: first tries waking PC `Desk Hub` via Wake Guard (`:8898`), sending UDP WOL only when host is confirmed offline |
| `/api/core/config` | `GET` / `POST` | Read/update PC Node, WOL, AI router, voiceprint policy, and TTS config |
| `/api/extensions` | `GET` / `POST` | Toggle Voice, ESP32, Xiaomi Band Health, and Shared Life Memory modules |
| `/api/assistant/command` | `POST` | Dual-track voice command handler with speaker policy & actions |
| `/api/voice/stream` | `GET` | Real-time SSE stream (`voice`, `cancel`, `reminder`, `speak`, `ask`, `ui-cmd`, optional `?role=voice`) |
| `/api/voice/speak` | `POST` | Push proactive TTS playback to connected `Desk Voice` clients or L1 browser dashboards (falls back to notification card if offline) |
| `/api/voice/ask` | `GET` / `POST` | Push a spoken/browser approval prompt and await spoken or click reply (delivered via capability-scoped `/api/voice/ask/reply`) |
| `/api/voice/cancel` | `POST` | Aborts speech playback, cancels pending asks, dismisses HUD, and restores ducked media |
| `/api/auth/enable` | `POST` | One-click persisted random token activation for existing installations |
| `/api/reminders` | `GET` / `POST` | List or create persistent scheduled reminders |
| `/api/tts/synthesize` | `GET` / `POST` | Synthesizes 24 kHz `audio/mpeg` speech with in-memory LRU cache |
| `/api/notify` | `POST` | 24h notification intake with automatic OTP extraction (`application/json` only; `GET` returns `405`, non-JSON returns `415`) |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry with presence wake |

## Contributing & License

See **[ARCHITECTURE.md](./ARCHITECTURE.md)** and **[CONTRIBUTING.md](./CONTRIBUTING.md)** for the modular codebase map, zero-dependency rules, and shared-UI sync workflow.

[MIT](./LICENSE)
