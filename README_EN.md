# Desk Core

<p align="center">
  <strong>Always-On Offline Voice Desk Companion for Old Android Tablets — Works Even When Your PC Is Off</strong><br/>
  24/7 autonomous edge hub + on-device bilingual wake word & speaker filtering + on-demand PC compute dock
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.7.0-0ea5e9?style=flat-square" alt="Version v1.7.0" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml"><img src="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml/badge.svg" alt="Desk Core CI" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/android-apk.yml"><img src="https://img.shields.io/badge/Android-Desk%20Voice%20v1.7.0%20APK-6366f1?style=flat-square" alt="Android Desk Voice" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-10b981?style=flat-square" alt="Node.js >= 18" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong> | <a href="./CHANGELOG.md">Changelog</a>
</p>

> **Relationship to [Desk Hub](https://github.com/Sansana50/desk-hub)**: `Desk Core` is the 24/7 central service running on your spare tablet or mini Linux box, while `Desk Hub` acts as its optional lightweight PC host agent. When your PC is asleep or powered off, `Desk Core` continues running autonomously (clock, weather, notifications, reminders, voice assistant, Wake-on-LAN); when the PC powers on, it automatically hot-mounts PC telemetry, SMTC media controls, clipboard, and optional local GPU inference.

---

## Why Desk Core Exists

- Compared with PC-tethered desk dashboards (e.g., `PhoneBox` / `Macro Deck`): **your tablet stays alive 24/7 when your PC is off** and can wake the PC via Wake-on-LAN.
- Compared with ESP32 voice hardware kits (e.g., `xiaozhi-esp32`): **reuses an old Android tablet you already own**, with screen, mic, and speaker included.
- Compared with smart-home-first panels (e.g., `Home Assistant Assist` / `dash-voice`): built specifically around a **personal desk + PC workflow** (bilingual wake words, reminders, cross-device notifications, WOL, and desktop triggers).

> **Deployment note**: On Android, `Desk Core` currently runs via **Termux + browser + the `Desk Voice` companion APK**. It is geared toward tinkerers repurposing spare tablets rather than a one-tap consumer app store install.

---

## Offline vs. Online Boundaries

| Component | Where It Runs | Requires Internet? | Notes |
|---|---|---|---|
| **Bilingual Wake Word** (Sherpa-ONNX) | On-device (tablet) | **100% Offline** | `zh-en-3M` + English BPE `gigaspeech-3.3M` |
| **Speech-to-Text (ASR) & Speaker Filter (CAM++)** | On-device (tablet) | **100% Offline** | Multi-prototype voiceprint filtering; stored locally only |
| **Fast-Track Local Commands / Alarms / WOL** | On-device (tablet) | **100% Offline** (LAN for WOL) | Persistent reminders, Pomodoro, local actions |
| **Synced Life Memory & Health Cache Reads** | On-device (tablet) | **Readable Offline** | Periodically cached locally from PC agent |
| **Primary LLM Reasoning** | Cloud or LAN PC | **Cloud requires internet** | Supports OpenCode Go / OpenAI / Anthropic; optional LAN Ollama when PC is awake |
| **Neural TTS** | Edge TTS (default) / VITS (fallback) | **Default online; offline fallback** | Default uses the unofficial Microsoft Edge TTS endpoint (subject to rate limits/changes); switchable to fully offline VITS anytime |

---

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

## Quick Start

### Option A: Linux / macOS / Windows / SBC (Node.js >= 18)

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
node server.js
```

Open `http://127.0.0.1:8890/`, click the top Core status pill, and configure your PC Node (`Desk Hub`), Ethernet MAC (WOL), AI provider, and TTS voice. All settings persist locally in gitignored `data/core-config.json`.

### Option B: 24/7 on an Android Tablet via Termux + Termux:Boot

1. Install matching-signature **Termux** and **Termux:Boot** from GitHub Releases and disable battery optimization for both.
2. Inside Termux:
   ```sh
   pkg update && pkg upgrade -y
   pkg install -y nodejs-lts git
   git clone https://github.com/Sansana50/desk-core.git ~/desk-core
   mkdir -p ~/.termux/boot
   cp ~/desk-core/boot-termux.sh ~/.termux/boot/start-desk-core.sh
   chmod 755 ~/desk-core/*.sh ~/.termux/boot/start-desk-core.sh
   sh ~/desk-core/start-termux.sh
   ```
3. Open `http://127.0.0.1:8890/` in your tablet browser (Via Browser fullscreen recommended).
4. To verify long-term memory stability on constrained tablets, run the included 72-hour soak monitor (tracks Linux `MemAvailable` and per-process PSS):
   ```sh
   sh ~/desk-core/scripts/soak-monitor-pad.sh
   ```

### Option C: Install or Build the Desk Voice Companion (`android-voice/`)

Download `DeskVoice-arm64-release.apk` from **[GitHub Releases](https://github.com/Sansana50/desk-core/releases)**, or fetch models and build locally:

```powershell
cd android-voice
powershell -ExecutionPolicy Bypass -File .\fetch-models.ps1
.\gradlew.bat :app:assembleRelease
adb install -r .\app\build\outputs\apk\release\app-release.apk
```

---

## Security & Privacy Boundaries

- **Network allowlist**: Only permits loopback, RFC1918 private LANs, and Tailscale (`100.64.0.0/10`). Do not expose directly to the public internet.
- **Token auth & QR pairing**: Strongly recommended on shared Wi-Fi via `DESK_CORE_TOKEN`. When configured, QR codes displayed in the terminal, on localhost `/qr`, or in Settings of an authenticated device embed `#token=...` automatically; scanning stores the token locally and strips it from the URL. Unauthenticated LAN clients never receive embedded tokens.
- **Voiceprint storage & threat model**:
  - Voiceprint feature profiles (`voiceprints.json`) remain strictly on-device in private app storage and are never uploaded; runtime configs, API keys, cached weather, and `public/local-theme.css` are gitignored.
  - **Important**: CAM++ speaker recognition is designed to filter background audio and distinguish household speakers for convenience. It is **not cryptographically resistant to replay or voice-cloning attacks** and should not replace network token authentication.

---

## Roadmap

1. **72-hour low-RAM soak verification**: Measure real `MemAvailable` and per-process PSS (Node, `Desk Voice`, WebView) on 4 GB devices like Mi Pad 4 to prevent silent Android `lmkd` kills.
2. **Interoperability over duplication**: Allow `Desk Voice` to act as a standalone voice endpoint (Webhook / MQTT) usable alongside dashboards such as `PhoneBox` or Home Assistant.
3. **MCP physical voice & presence server**: Expose speech playback, offline wake-word Q&A, mmWave presence, and Wake-on-LAN to desktop AI agents (Claude Code, Antigravity, Codex) via standard MCP.

---

## HTTP API Summary

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Health check, mode (`pc-docked` / `autonomous`), version, and UI heartbeat |
| `/api/status` | `GET` | Unified status (accurate edge memory/CPU, PC dock telemetry, weather, sensors, voice state) |
| `/qr` / `/api/network` | `GET` | QR pairing page and LAN/Tailscale URLs (auto-embeds token for trusted origins) |
| `/api/wol` | `POST` | Broadcasts UDP Wake-on-LAN magic packet (ports 9 & 7) |
| `/api/core/config` | `GET` / `POST` | Read/update PC Node, WOL, AI router, voiceprint policy, and TTS config |
| `/api/extensions` | `GET` / `POST` | Toggle Voice, ESP32, Xiaomi Band Health, and Shared Life Memory modules |
| `/api/assistant/command` | `POST` | Dual-track voice command handler with speaker policy & actions |
| `/api/voice/stream` | `GET` | Real-time SSE stream (`voice`, `cancel`, `reminder`, `ui-cmd`) |
| `/api/voice/cancel` | `POST` | Aborts speech playback, dismisses HUD, and restores ducked media |
| `/api/reminders` | `GET` / `POST` | List or create persistent scheduled reminders |
| `/api/tts/synthesize` | `GET` / `POST` | Synthesizes 24 kHz `audio/mpeg` speech with in-memory LRU cache |
| `/api/notify` | `GET` / `POST` | 24h notification intake with automatic OTP extraction |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry with presence wake |

## License

[MIT](./LICENSE)
