# Desk Core

<p align="center">
  <strong>24/7 Standalone Edge Hub Shell + On-Demand PC Compute Dock + Offline Voiceprint &amp; Neural TTS Assistant</strong><br/>
  Zero-dependency pure Node.js central hub built for repurposed Android tablets (Termux) and low-power Linux SBCs
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.2.0-0ea5e9?style=flat-square" alt="Version v1.2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-10b981?style=flat-square" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Android-Desk%20Voice%20(Sherpa--ONNX)-6366f1?style=flat-square" alt="Android Desk Voice" />
  <img src="https://img.shields.io/badge/TTS-Edge%2024kHz%20%2B%20Offline%20VITS-8b5cf6?style=flat-square" alt="Edge Neural TTS" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong> | <a href="./CHANGELOG.md">Changelog</a>
</p>

> Sibling project to **[Desk Hub](https://github.com/Sansana50/desk-hub)**: `Desk Hub` stays a lightweight zero-dependency Windows companion dashboard, while **`Desk Core`** turns your tablet or mini Linux box into a **24/7 autonomous central controller** with an offline voice assistant that seamlessly hot-mounts your Windows PC whenever it powers on.

---

## What's New in v1.2.0

- **Dual-Engine Bilingual Offline Wake Word + 1-Tap Acoustic Calibration**: Powered by **Sherpa-ONNX 2.0.4** running Chinese/mixed wake words on `zh-en-3M` alongside a dedicated pure-English BPE engine (`gigaspeech-3.3M`, 5.2 MB) for English wake words (`Gemini`, `Hey Gemini`, `Jarvis`, `Claude`, `DeepSeek`, `Kimi`, `Hey Siri`) with zero tone/stress competition, `~0.5s` hot-reload, 1-tap dual-engine acoustic pronunciation calibration (`🎙️ 校准发音`), and `~0.4%` idle CPU via an RMS pre-roll gate.
- **On-Device CAM++ Voiceprint Verification & Pure-Listen Background Filtering**: Extracts 192-dim speaker embeddings locally (never uploaded) with 3 policies (`tiered` / `strict` / `identify`). With **Pure-Listen (`仅听已录入声纹`)** enabled, real-time CAM++ early-stop + post-recording adaptive sliding-window purification strips out background TV/video playback and non-enrolled voices before ASR transcription.
- **Zero-Dependency 24 kHz Microsoft Edge Neural TTS (`edge-tts.js`)**: Pure Node.js `tls` + `crypto` implementation of `Sec-MS-GEC v2` with automatic server clock-skew correction and a 32-phrase LRU cache (`<65ms` cached hits). Offers **16 curated natural Chinese, dialect, and bilingual voices** with 5 speed presets and automatic fallback to on-device offline VITS when disconnected.
- **Dual-Track AI Brain, Millisecond SSE Voice Aura & 4-Way Instant Interrupt**:
  - **Track 1 Fast-Track (`<50ms`)**: Offline instant execution for Wake-on-LAN, media & volume control, lock/display-off, Pomodoro, weather/hardware queries, test notifications, custom reminders, quick notes, and `<10ms` voice exit phrases.
  - **Track 2 Smart AI Router**: Automatically routes across **PC Local GPU (Ollama)** → **OpenCode Go Direct API** (Chat Completions / Anthropic Messages / OpenAI Responses + workspace model catalog) → **Local Termux OpenCode CLI** → **Generic OpenAI-Compatible Cloud API**.
  - **Zero-Drain Visual HUD & `<30ms` Interrupt**: `/api/voice/stream` drives a pure-GPU 4-edge neon breathing aura + 7-bar audio HUD even during StandBy; interrupt anytime from the HUD stop button, Android app/notification, or `Esc`.

---

## Core Architecture: Edge Autonomy + Wireless PC Compute Dock

```text
  ┌────────── Interaction & Edge Sensors ──────────┐
  │  • Tablet Browser (http://127.0.0.1:8890/)     │
  │  • Desk Voice APK (Dual KWS + CAM++ + ASR/TTS) │
  │  • ESP32-S3 Nodes (Temp/Humidity/Radar/Light)  │
  └──────────────────────┬─────────────────────────┘
                         ▼
  ┌──────── Desk Core v1.2.0 (24/7 Tablet / SBC) ──┐
  │  • Autonomous Clock, Weather, Pomodoro, Notes  │
  │  • 24h Phone Notification Inbox + OTP Extract  │
  │  • Native UDP Wake-on-LAN Magic Packet Sender  │
  │  • Dual-Track AI Brain + 24kHz Edge Neural TTS │
  │  • Millisecond SSE Voice Aura & Policy Sync    │
  └──────────────────────┬─────────────────────────┘
                         │ Auto-Heartbeat (Hot-Mount)
                         ▼
  ┌────────── Windows PC Node (On-Demand) ─────────┐
  │  • Desk Hub (:8899) -> CPU/GPU/SMTC/Clipboard  │
  │  • Optional Local GPU AI Port (e.g. Ollama)    │
  └────────────────────────────────────────────────┘
```

### Graceful Mode Switching
- **PC Offline / Sleeping (`Autonomous Mode`)**: Top bar calmly switches to `● 独立自治`; the bottom dock morphs into an autonomous cockpit with a one-tap **⚡ Wake-on-LAN** button and live indoor/outdoor telemetry while weather, 24h notifications, notes, Pomodoro, voice assistant, and webhooks stay online.
- **PC Online (`PC Compute Dock Mounted`)**: Automatically hot-mounts your Windows PC running **[Desk Hub](https://github.com/Sansana50/desk-hub)** over LAN/Tailscale to expand CPU/GPU/RAM/Disk monitors, SMTC album art & playback controls, bidirectional clipboard, and optional local GPU AI inference.

---

## Quick Start

### Option A: Any Linux / macOS / Windows / SBC (Node.js >= 18)

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
node server.js
```

Open `http://127.0.0.1:8890/`, click the top **Core status pill**, and configure your PC Node URL, Ethernet MAC (WOL), AI provider, and Edge Neural TTS voice. All settings persist locally in gitignored `data/core-config.json`.

### Option B: 24/7 on an Android Tablet via Termux + Termux:Boot

1. Install matching-signature **Termux** and **Termux:Boot** from official GitHub Releases (disable battery optimization for both).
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
4. Optional Windows wireless ADB one-click deploy:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\deploy-to-pad.ps1 -Target <TABLET_IP>:<ADB_PORT>
   ```

### Option C: Build the Desk Voice Android Companion (`android-voice/`)

Model binaries (`.onnx` / `.aar`) are excluded from Git. Fetch all 6 offline models automatically before building:

```powershell
cd android-voice
powershell -ExecutionPolicy Bypass -File .\fetch-models.ps1
.\gradlew.bat :app:assembleRelease
adb install -r .\app\build\outputs\apk\release\app-release.apk
```

---

## HTTP API Reference

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Core health check, version, mode (`pc-docked` / `autonomous`), and browser heartbeat |
| `/api/status` | `GET` | Unified status payload (edge telemetry, PC hot-mount data, weather, sensors, voice HUD) |
| `/api/wol` | `POST` | Broadcasts 102-byte UDP Magic Packet (`ports 9 & 7`) to wake the configured PC |
| `/api/core/config` | `GET` / `POST` | Read/update PC Node, WOL, AI Router, voiceprint policy, and TTS config |
| `/api/ai/opencode-go/models` | `GET` | Proxies live OpenCode Go chat model catalog (workspace-scoped when API key is set) |
| `/api/ai/test` | `POST` | Tests active AI provider connectivity and end-to-end latency |
| `/api/assistant/command` | `POST` | Dual-track voice command processor with speaker voiceprint guard & action execution |
| `/api/voice/stream` | `GET` | Millisecond SSE stream for voice HUD (`event: voice`) and instant cancel (`event: cancel`) |
| `/api/voice/state` | `GET` / `POST` | Read/push AI voice HUD state (`listening` / `thinking` / `speaking` / `idle`) |
| `/api/voice/cancel` | `POST` | Broadcasts cancel event to abort TTS/HTTP and dismiss the voice aura immediately |
| `/api/voice/policy` | `GET` / `POST` | Two-way sync of voiceprint security policy (`tiered` / `strict` / `identify`) |
| `/api/tts/voices` | `GET` | Lists the 16 curated 24 kHz Microsoft Edge neural voices and current TTS config |
| `/api/tts/config` | `GET` / `POST` | Two-way sync of TTS provider (`edge` / `offline`), voice, and speech rate |
| `/api/tts/synthesize` | `GET` / `POST` | Synthesizes 24 kHz `audio/mpeg` speech via Edge TTS with in-memory LRU cache |
| `/api/notify` | `GET` / `POST` | 24h notification intake (SmsForwarder / MacroDroid / Webhooks) with OTP extraction |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry (`{ device, label, tempC, humidity, presence }`) |

---

## Security & Privacy
- Only allows requests from loopback, private LAN (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`), and Tailscale (`100.64.0.0/10`).
- Optional bearer/header token authentication via `DESK_CORE_TOKEN`.
- Voiceprint profiles (`voiceprints.json`) remain strictly on-device; runtime configs, API keys, cached weather, and `public/local-theme.css` are gitignored.

## License
MIT
