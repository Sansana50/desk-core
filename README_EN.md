# Desk Core

<p align="center">
  <strong>24/7 Standalone Edge Hub Shell + On-Demand PC Compute Dock + Optional Offline Voiceprint Assistant</strong><br/>
  Zero-npm-dependency pure Node.js core hub (runs standalone out of the box), with optional offline voice companion & AI extensions
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.7.0-0ea5e9?style=flat-square" alt="Version v1.7.0" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml"><img src="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml/badge.svg" alt="Desk Core CI" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/android-apk.yml"><img src="https://img.shields.io/badge/Android-Desk%20Voice%20v1.7.0%20APK-6366f1?style=flat-square" alt="Android Desk Voice" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-10b981?style=flat-square" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/TTS-Stream--Prewarmed%20Edge%2024kHz%20%2B%20VITS-8b5cf6?style=flat-square" alt="Stream-Prewarmed Edge Neural TTS" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong> | <a href="./CHANGELOG.md">Changelog</a>
</p>

> Sibling project to **[Desk Hub](https://github.com/Sansana50/desk-hub)**: `Desk Hub` stays a lightweight zero-dependency Windows companion dashboard, while **`Desk Core`** turns your tablet or mini Linux box into a **24/7 autonomous central controller** with an offline voice assistant that seamlessly hot-mounts your Windows PC whenever it powers on.

---

## What's New in v1.7.0

- **Modular Core + Unified Extensions Hub (`⚙️ Settings → 🧩 Extensions`, synced with `Desk Hub v4.2.0`)**: Slimmed the Core node modal to a clean single-screen PC Dock & WOL view and organized **AI Voice Assistant (Xiaoqi)**, **ESP32-S3 Hardware Peripherals**, **Xiaomi Band Health**, and **Muse Shared Life Memory** into toggleable extension cards with dedicated subpages and true backend switches (`GET/POST /api/extensions` — disabling Voice silences HUD, TTS, voice commands & spoken reminders end-to-end).

- **24/7 Xiaomi Band Offline Health Cache & Voice Q&A (`src/mi-health.js`, paired with `Desk Hub v4.1.0` + `Mi Health Pro`)**: Automatically bridges steps, heart rate / resting HR, sleep stages & score, SpO2, stress, and 7-day trends from local `Mi Health Pro` into `DeskMemory\health.md` and an atomic tablet cache — ask Xiaoqi about your sleep or daily steps 24/7 even when your PC is asleep.

- **Fixed Wake-Word Instant-Stop Regression (`Desk Voice v1.6.1`, `versionCode 9`)**: Decoupled normal voice interruption (`interruptRequested`) from enrollment cancellation (`enrollCancel`) in `VoiceWakeService.kt`, preventing a prior "Stop / Interrupt" action from leaving `enrollCancel` stuck `true` and causing subsequent `"Gemini"` / `"Xiaoqi"` wake-word captures to abort in ~26ms before the user could speak. Unified `Desk Core` and `Desk Voice` versioning to `v1.6.1`.

- **Borderless Apple StandBy Overhaul + 3 Clock Faces + Full-Viewport Vinyl Immersive Stage (Synced with `Desk Hub v4.0.0`)**: Removed heavy legacy topbar & clock borders in favor of a frameless obsidian canvas with **StandBy Minimal (bold/light editorial digits)**, **3D Mechanical Split-Flap**, and **Braun-inspired Analog Split** faces (tap clock or press `C` to cycle); upgraded Immersive Music Mode with full-viewport `24×24` offscreen ambient washes (`0 backdrop-filter`, `0 CSS blur`), peeking spinning vinyl disc & 4-bar GPU equalizer, streamlined bottom dock, and pure-GPU `scaleX` telemetry bars.

- **Streaming LLM + Server-Side First-Sentence TTS Cache Prewarming**: Streams LLM tokens over SSE across OpenAI-compatible, Anthropic Messages, and OpenAI Responses protocols, **asynchronously pre-synthesizing sentence #1 into the in-memory Edge TTS LRU cache the instant it closes** — delivering `<5ms` cache-hit audio to `Desk Voice` and cutting time-to-first-speech roughly in half.
- **ESP32-S3 Millimeter-Wave Radar Firmware & Presence Automation (`hardware/esp32-desk-sensor/`)**: Ships zero-external-lib Arduino firmware (`esp32_desk_sensor.ino`) and ESPHome YAML (`esphome-desk-sensor.yaml`) for `HLK-LD2410` + `SHT30` + `BH1750` — automatically waking the tablet from StandBy via SSE `event: ui-cmd` within `<100ms` when you sit down.
- **24/7 Custom JSON Data Widgets + Automated APK Releases**: Configure up to 4 server-cached JSON metric tiles (`GET /api/widgets`) with safe dot-path extraction; new `.github/workflows/android-apk.yml` automatically builds and attaches `DeskVoice-arm64-release.apk` to GitHub Releases.
- **End-to-End Security & Token Hardening**: Full `DESK_CORE_TOKEN` support across `Desk Voice v1.6.1` and web SSE, origin-aware voiceprint anti-spoofing (`sanitizeSpeakerByOrigin`), indirect prompt-injection intent verification (`verifyHighRiskActionIntent`), atomic JSON writes, and 38 automated unit & HTTP integration tests.
- **Short-Term Multi-Turn Memory + Hands-Free Follow-Up Window**: Maintains a sliding **3-minute / 5-turn** conversation history across OpenCode Go, OpenAI Chat Completions, Anthropic Messages, OpenAI Responses, and OpenCode CLI. After speaking a reply, `Desk Voice` gently opens a configurable **5-second hands-free follow-up window** (up to 4 chained turns) accompanied by a **60 FPS GPU `scaleX` laser countdown bar** on the floating HUD.
- **Pipelined Sentence-Level 24 kHz Microsoft Edge Neural TTS (`edge-tts.js`)**: Zero-dependency `Sec-MS-GEC v2` client with 16 curated voices and 32-phrase LRU cache. Multi-sentence replies are automatically split and **prefetched 2-wide in parallel** so sentence #1 plays immediately while subsequent sentences synthesize in the background, slashing time-to-first-audio; instant interrupt aborts all in-flight fetches and offline VITS seamlessly takes over when disconnected.
- **Optional PC Media Ducking (`Auto-Ducking`, Serialized & Race-Free)**: Off by default so waking the assistant never interrupts your music; when enabled in settings, pauses active Windows SMTC playback on wake and safely resumes after SMTC state verification once the turn completes.
- **Bidirectional Shared Life-Memory (`DeskMemory` · Muse Sync)**: Incrementally syncs Markdown life notes (`schedule.md`, `profile.md`, `memo.md`) from your PC's `Documents/DeskMemory` via `Desk Hub v3.7.0+` and persists them locally on the tablet so Xiaoqi still remembers your class schedule and plans 24/7 even when your PC is asleep — plus offline write-back queueing, Muse notification archival, and voice launch (`hatch:`).
- **Safe Voice PC Launcher (Websites, Search, Whitelisted Tools & Custom Macros)**: Say *"open Bilibili"*, *"search Bilibili for ..."*, *"open Calculator / Snipping Tool / Steam / VS Code"*, or invoke your own `customActions` by name — strictly validated `http/https` + whitelisted aliases invoked via Windows `explorer.exe` (zero shell parsing) and guarded by Owner voiceprint.
- **Modular Backend Architecture + Zero-Dependency Tests & CI**: Core backend cleanly decomposed into `src/config.js`, `src/reminders.js`, `src/voice-duck.js`, `src/pc-dock.js`, `src/ai/actions.js`, and `src/ai/memory.js`, backed by built-in `npm test` (`node --test` covering reminder parsing, voice routing/permissions, ducking state machine, and privacy leak scanning) and GitHub Actions CI.
- **24/7 Persistent Natural-Language Reminders & Voice Alarms**: Say phrases like *"remind me in 15 minutes to grab dinner"* or *"remind me at 10:30 PM to sleep"*, list or cancel reminders by voice, or manage them from the control drawer with spring slide-in/slide-out transitions. Due reminders trigger a highlighted card, amber-gold edge aura, 4-note chime, and live neural voice announcement via SSE `event: reminder`.
- **Dual-Engine Bilingual Wake Word, CAM++ Pure-Listen & Silky 60 FPS GPU Animations**:
  - **Sherpa-ONNX 2.0.4** runs `zh-en-3M` alongside pure-English BPE `gigaspeech-3.3M` with 1-tap acoustic calibration (`~0.4%` idle CPU) and an on-device **multi-prototype CAM++** voiceprint engine (with **💪 Reinforcement Training** + anti-drift **🧬 Self-Evolving Online Learning** and pure-listen filtering).
  - Pure-GPU `transform`/`opacity` 5-state voice aura (`listening` / `followup` / `thinking` / `speaking` / `reminder`), spring modals, smooth cockpit morphing, and `prefers-reduced-motion` support with zero idle wakeups.

---

## Core Architecture: Edge Autonomy + Wireless PC Compute Dock

```text
  ┌────────── Interaction & Edge Sensors ──────────┐
  │  • Tablet Browser (http://127.0.0.1:8890/)     │
  │  • Desk Voice APK (Dual KWS + CAM++ + ASR/TTS) │
  │  • ESP32-S3 Nodes (Temp/Humidity/Radar/Light)  │
  └──────────────────────┬─────────────────────────┘
                         ▼
  ┌──────── Desk Core v1.7.0 (24/7 Tablet / SBC) ──┐
  │  • Autonomous Clock, Weather, Notes, Reminders │
  │  • 24h Phone Notification Inbox + OTP Extract  │
  │  • Native UDP Wake-on-LAN Magic Packet Sender  │
  │  • Multi-Turn AI Brain + Pipelined 24kHz TTS   │
  │  • SSE 5-State Aura, Alarms & PC Auto-Ducking  │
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

### Option C: Install or Build the Desk Voice Android Companion (`android-voice/`)

Download the prebuilt `DeskVoice-arm64-release.apk` directly from **[GitHub Releases](https://github.com/Sansana50/desk-core/releases)** (built automatically via `.github/workflows/android-apk.yml`), or fetch all 6 offline models to build locally:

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
| `/api/voice/stream` | `GET` | Millisecond SSE stream (`event: voice`, `event: cancel`, `event: reminder`) |
| `/api/voice/state` | `GET` / `POST` | Read/push AI voice HUD state (`listening` / `thinking` / `speaking` / `idle`) |
| `/api/voice/cancel` | `POST` | Broadcasts cancel event to abort TTS/HTTP, dismiss aura, and restore ducked PC media |
| `/api/voice/config` | `GET` / `POST` | Two-way sync of multi-turn memory, follow-up window seconds, and PC auto-ducking |
| `/api/voice/memory/clear` | `POST` | Clears the active 3-minute sliding multi-turn conversation memory |
| `/api/voice/duck` | `POST` | Auto-ducks/restores Windows PC SMTC media (`{ action: "begin" \| "end" }`) |
| `/api/voice/policy` | `GET` / `POST` | Two-way sync of voiceprint security policy (`tiered` / `strict` / `identify`) |
| `/api/reminders` | `GET` / `POST` | Lists upcoming reminders or creates a persistent scheduled voice reminder |
| `/api/reminders/delete` | `POST` | Deletes/cancels a scheduled reminder by ID |
| `/api/tts/voices` | `GET` | Lists the 16 curated 24 kHz Microsoft Edge neural voices and current TTS config |
| `/api/tts/config` | `GET` / `POST` | Two-way sync of TTS provider (`edge` / `offline`), voice, and speech rate |
| `/api/tts/synthesize` | `GET` / `POST` | Synthesizes 24 kHz `audio/mpeg` speech via Edge TTS with in-memory LRU cache |
| `/api/notify` | `GET` / `POST` | 24h notification intake (SmsForwarder / MacroDroid / Webhooks) with OTP extraction |
| `/api/widgets` | `GET` | Evaluates custom JSON data widgets with dot-path extraction & server-side TTL cache |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry (`{ device, label, tempC, humidity, presence, lightLux }`) with presence wake |

---

## Security & Privacy
- Only allows requests from loopback, private LAN (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`), and Tailscale (`100.64.0.0/10`).
- Optional bearer/header token authentication via `DESK_CORE_TOKEN`.
- Voiceprint profiles (`voiceprints.json`) remain strictly on-device; runtime configs, API keys, cached weather, and `public/local-theme.css` are gitignored.

## License
MIT
