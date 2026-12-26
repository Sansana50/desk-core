# Desk Core

**24/7 Standalone Edge Hub Shell + On-Demand PC Compute Dock** — a zero-dependency pure Node.js central hub designed to run directly on repurposed Android tablets (**Termux**), Orange Pi / Raspberry Pi, or any low-power Linux box.

> Sibling project to **[Desk Hub](https://github.com/Sansana50/desk-hub)**: `Desk Hub` stays a lightweight zero-dependency Windows companion dashboard, while **`Desk Core`** turns your tablet or mini Linux box into a **24/7 autonomous central controller** that hot-mounts your Windows PC whenever it powers on.

---

## Core Architecture: Edge Autonomy + Wireless PC Compute Dock

```text
  ┌────────── Interaction & Edge Sensors ──────────┐
  │  • Tablet Browser (http://127.0.0.1:8890/)     │
  │  • Future ESP32-S3 (Temp/Humidity/Radar/Voice) │
  └──────────────────────┬─────────────────────────┘
                         ▼
  ┌─────────── Desk Core (24/7 on Tablet / SBC) ───┐
  │  • Autonomous Clock, Weather, Pomodoro, Notes  │
  │  • 24h Phone Notification Inbox + OTP Extract  │
  │  • Native UDP Wake-on-LAN Magic Packet Sender  │
  │  • Sensor & AI Voice HUD Bus + Compute Router  │
  └──────────────────────┬─────────────────────────┘
                         │ Auto-Heartbeat (Hot-Mount)
                         ▼
  ┌────────── Windows PC Node (On-Demand) ─────────┐
  │  • Existing Desk Hub (:8899) -> CPU/GPU/SMTC   │
  │  • Optional Local GPU AI Port (e.g. Ollama)    │
  └────────────────────────────────────────────────┘
```

### Graceful Mode Switching
- **PC Offline / Sleeping (`Autonomous Mode`)**:
  - Top bar calmly switches to `● 独立自治` (no scary error banner).
  - Bottom dock morphs into an **Autonomous Edge Cockpit** with a one-tap **⚡ Wake-on-LAN** button + live local telemetry (Indoor/Outdoor Temp, Humidity, Edge RAM, AI Compute Route).
  - Weather, 24h phone notifications, local notes, Pomodoro timer, and smart-home webhooks keep running 24/7.
- **PC Online (`PC Compute Dock Mounted`)**:
  - Automatically hot-mounts your Windows PC running **[Desk Hub](https://github.com/Sansana50/desk-hub)** over LAN/Tailscale.
  - Seamlessly expands CPU / GPU / RAM / Disk / Network monitors, Windows SMTC album art & playback controls, bidirectional clipboard sync, PC quick actions, and optional local GPU AI routing.

---

## Quick Start

### Option A: Run on Any Linux / macOS / Windows / SBC (Node.js >= 18)

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
node server.js
```

Open `http://127.0.0.1:8890/`, click the top **Core status pill (`● 独立自治`)**, and fill in your Windows PC's Desk Hub URL, Ethernet MAC address (for Wake-on-LAN), and optional AI endpoints. Settings are persisted locally in `data/core-config.json` (gitignored).

### Option B: Run 24/7 on an Android Tablet via Termux + Termux:Boot

1. Install matching-signature **Termux** and **Termux:Boot** from their official GitHub Releases (enable battery optimization exemption for both).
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
3. Open `http://127.0.0.1:8890/` in your tablet browser (recommended: add to home screen for fullscreen kiosk mode).
4. Optional Windows ADB one-click deploy:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\deploy-to-pad.ps1 -Target <TABLET_IP>:<ADB_PORT>
   ```

---

## Offline Voice Wake, Voiceprint Verification & Dual-Track AI Brain

- **Desk Voice Android Companion (`android-voice/`)**:
  - 100% offline **Sherpa-ONNX 2.0.4** pipeline running as a 24h foreground microphone service: **KWS** wake word + **Silero VAD** + **3D-Speaker CAM++** 192-dim speaker embedding + **Paraformer** Chinese ASR + **VITS** offline Chinese TTS.
  - **Dual-Engine Bilingual Wake-Word Hot-Reload & Acoustic Calibration**: Runs Chinese/mixed wake words on `sherpa-onnx-kws-zipformer-zh-en-3M` and dedicated English wake words (`Gemini`, `Hey Gemini`, `Jarvis`, `Claude`, `DeepSeek`, `Kimi`, `Hey Siri`) on pure-English BPE `sherpa-onnx-kws-zipformer-gigaspeech-3.3M` (zero tone/stress competition) with 1-tap dual-engine acoustic calibration (`🎙️ 校准发音`), hot-reloading in ~0.5s.
  - **24 kHz Natural Neural TTS (Microsoft Edge TTS + Offline Fallback)**: Zero-dependency Node.js Edge TTS engine (`edge-tts.js`, Sec-MS-GEC v2 + automatic server clock-skew correction + LRU phrase cache) delivers 16 curated natural Chinese/dialect/bilingual voices (Xiaoxiao, Xiaoyi, Yunxi, Xiaobei, HsiaoChen, HiuMaan, etc.) directly on the tablet without an API key or PC, seamlessly falling back to on-device offline VITS when disconnected.
  - **Millisecond SSE + 4-Edge GPU Voice Aura**: `/api/voice/stream` pushes wake/thinking/speaking events to the tablet dashboard in `<50ms` (even during low-power StandBy), triggering pure-GPU 4-edge neon breathing glow + 7-bar audio waveform HUD with zero idle drain.
  - **Low-Power 24h Listening**: Lightweight RMS energy gate with a 512ms pre-roll ring buffer skips KWS decoding in quiet rooms while preserving wake-word onset, keeping 24h listening idle CPU down to ~0.4% total CPU.
  - **On-Device Voiceprint Enrollment, Pure-Listen Filtering & 3 Security Policies** (all stored locally on device, never uploaded):
    - **Pure-Listen Sliding-Window Filtering (`仅听已录入声纹`)**: Uses real-time CAM++ early-stop and post-recording adaptive sliding-window voiceprint purification to strip background video/TV playback and non-enrolled speakers before ASR transcription.
    - `tiered` (*Recommended*): Everyone can ask weather/time/chat, while sensitive PC actions (WOL, Lock PC, Display Off, Spacedesk toggle, Clear Notifications) require verified Owner voiceprint.
    - `strict`: Silently ignores unrecognized speakers and background audio/TV playback.
    - `identify`: Identifies enrolled speakers (Owner / Family / Guest) and passes identity to the AI brain without blocking controls.
- **Dual-Track AI Brain (`assistant.js`)**:
  - **Track 1 (Local Fast-Track, <50ms)**: Zero-latency offline intent routing for WOL, media controls, volume, display off/lock, Pomodoro, weather, hardware telemetry, and notifications.
  - **Track 2 (Smart AI Auto-Router)**: Supports **PC Local GPU (Ollama)** -> **OpenCode Go API Key Direct** (auto-matching OpenAI Chat Completions, Anthropic Messages, and OpenAI Responses protocols + live model catalog refresh + connectivity test) -> **Local Termux OpenCode CLI (Free Built-in Models)** -> **Generic OpenAI-Compatible Cloud API**.

---

## HTTP API Reference

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Core health check & current mode (`pc-docked` / `autonomous`) |
| `/api/status` | `GET` | Unified status payload (edge telemetry, PC hot-mount data, weather, sensors, voice HUD) |
| `/api/wol` | `POST` | Broadcasts 102-byte UDP Magic Packet (`ports 9 & 7`) to wake the configured PC |
| `/api/core/config` | `GET` / `POST` | Read/update PC Node URL, WOL MAC/broadcast, AI Router (OpenCode Go / CLI / Cloud), and voiceprint policy |
| `/api/ai/opencode-go/models` | `GET` | Proxies live OpenCode Go chat model catalog with protocol metadata |
| `/api/ai/test` | `POST` | Tests active AI provider connectivity and measures end-to-end latency |
| `/api/assistant/command` | `POST` | Dual-track voice command processor with speaker voiceprint guard & action execution |
| `/api/voice/policy` | `GET` / `POST` | Two-way sync of voiceprint security policy (`tiered` / `strict` / `identify`) |
| `/api/notify` | `POST` / `GET` | 24h notification intake (SmsForwarder / MacroDroid / Webhooks) with OTP extraction |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry (`{ device, label, tempC, humidity, presence }`) |
| `/api/voice/state` | `POST` | Push AI voice assistant HUD state (`listening` / `thinking` / `speaking` / `idle`) |

## Security & Privacy
- Only allows requests from loopback, private LAN (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`), and Tailscale (`100.64.0.0/10`).
- Optional bearer/header token authentication via `DESK_CORE_TOKEN`.
- Runtime configs, API keys, cached weather, and `public/local-theme.css` are strictly gitignored.

## License
MIT
