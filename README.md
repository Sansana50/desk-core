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

## HTTP API Reference

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Core health check & current mode (`pc-docked` / `autonomous`) |
| `/api/status` | `GET` | Unified status payload (edge telemetry, PC hot-mount data, weather, sensors, voice HUD) |
| `/api/wol` | `POST` | Broadcasts 102-byte UDP Magic Packet (`ports 9 & 7`) to wake the configured PC |
| `/api/core/config` | `GET` / `POST` | Read/update PC Node URL, WOL MAC/broadcast, and AI Compute Router |
| `/api/notify` | `POST` / `GET` | 24h notification intake (SmsForwarder / MacroDroid / Webhooks) with OTP extraction |
| `/api/sensor/report` | `POST` | ESP32 / IoT sensor telemetry (`{ device, label, tempC, humidity, presence }`) |
| `/api/voice/state` | `POST` | Push AI voice assistant HUD state (`listening` / `thinking` / `speaking` / `idle`) |

## Security & Privacy
- Only allows requests from loopback, private LAN (`192.168.x.x`, `10.x.x.x`, `172.16–31.x.x`), and Tailscale (`100.64.0.0/10`).
- Optional bearer/header token authentication via `DESK_CORE_TOKEN`.
- Runtime configs, API keys, cached weather, and `public/local-theme.css` are strictly gitignored.

## License
MIT
