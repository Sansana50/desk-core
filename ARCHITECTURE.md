# Desk Core & Desk Hub 统一架构速查（一页看懂）

> **一句话定位**：`desk-core` 是运行在 24/7 旧平板上的**唯一主中枢 & 共享源码真相源**；`desk-hub` 是运行在主力 PC 上的**可选轻量宿主机代理 + 唤醒守卫**。永远是 `desk-core` 主动拉取/调用 `desk-hub`，`desk-hub` 绝不反向调用 `desk-core`。

---

## 1. 服务、端口与单向调用拓扑

```text
  [AI Agent / Antigravity / Claude Code]
        │  MCP (stdio, 读 desk-core/mcp/server.js)
        ▼
  ┌─────────────────── 小米平板 4 / 旧安卓 (24/7) ───────────────────┐
  │  Desk Core (server.js)        :8890   HTTP + SSE (/api/voice/stream)
  │    ▲                          ▲
  │    │ SSE(?role=voice)         │ POST /api/sensor/report
  │  Desk Voice APK               ESP32-S3 节点 (LD2410C + SHT30/BH1750 + EC11)
  └───────────────────────────────┬──────────────────────────────────┘
                                  │ 仅 Core 主动调用 PC（局域网 / Tailscale）
                                  ▼
  ┌─────────────────── Windows / Mac / Linux 主力 PC ─────────────────┐
  │  Desk Hub   (server.js)       :8899   硬件遥测 / host-agent.ps1(SMTC) / WPN通知 / DeskMemory
  │  Wake Guard (wake-guard.js)   :8898   主机在线但 :8899 停机时隔空拉起 Desk Hub
  │  Mi Health  (独立仓库，可选)   :8000   仅本机回环；由 Desk Hub 桥接至 DeskMemory 与平板缓存
  └───────────────────────────────────────────────────────────────────┘
```

| 服务 | 仓库 | 默认端口 | 端口环境变量 | 作用 |
| :--- | :--- | :---: | :--- | :--- |
| **Desk Core** | `desk-core` | `8890` | `DESK_CORE_PORT` | 24h 主中枢、语音大脑、MCP 物理终端、智能唤醒发起方 |
| **Desk Hub** | `desk-hub` | `8899` | `DESK_HUB_PORT` | PC 硬件/媒体/通知/记忆代理（独立 Web UI 已冻结，仅同步镜像） |
| **Wake Guard** | `desk-hub` | `8898` | `DESK_HUB_WAKE_PORT` | 独立守护进程，供 `Desk Core` 两阶段唤醒优先拉起服务再 WOL |
| **Mi Health Pro** | 独立项目 | `8000` | `MI_HEALTH_PRO_URL` | 可选小米手环桥接源（仅 `127.0.0.1`） |

---

## 2. 口令（Token）归属表

两台设备各自独立持久化 24 位随机口令，默认启用声明式默认拒绝 + Fail-Closed：

| 凭证位置 | 保护对象 | 消费方 | 请求头 |
| :--- | :--- | :--- | :--- |
| `desk-core/data/auth-token` | 平板 `:8890` | 平板前端、`Desk Voice APK`、本机 MCP（`DESK_CORE_TOKEN_FILE` 热读） | `X-DeskCore-Token` |
| `desk-core/data/sensor-token`（推荐） | 仅限 `POST /api/sensor/report` | ESP32-S3 / ESPHome 等低权限硬件外设（与状态/审批彻底隔离） | `X-DeskSensor-Token` |
| `desk-hub/data/auth-token` | PC `:8899` 与 `:8898`（共用） | 平板 `Desk Core`（填入 `core-config.json` 的 `pcNode.token`） | `X-DeskHub-Token` |

---

## 3. 仓库子系统边界与日常修改纪律

- **`desk-core` 内的 4 条线**：
  1. `server.js`（`<550` 行纯装配外壳、可选原生 TLS 与集中默认拒绝鉴权）+ `src/core-runtime.js` + `src/routes/{index,config,voice,data,action}-routes.js`（入口 `REQUIRED_CTX_KEYS` 强断言）+ `src/{notifications,sensor-manager,network-qr,status-builder}.js` + `src/outbound-fetch.js`（默认禁回环/私网的连接级 DNS Pinning 出站引擎）+ `src/voice-bus.js` / `src/tts-router.js` / `assistant.js` + `src/ai/{providers,actions,memory}.js`：24/7 零 npm 依赖边缘 Node 后端；
  2. `public/`：零构建模块化前端（`public/js/{i18n,sse-client,settings-and-controls,demo-mode,core-voice-approval}.js` + `public/app.js` + `public/core-addon.js`，全链路 Header 鉴权零 `?token=` 查询串，15 个共享文件同步给 `desk-hub`）；
  3. `android-voice/`：Kotlin 端侧离线语音伴侣 APK（`VoiceWakeService.kt` 等，全部 7 个 Sherpa-ONNX 输入强制 `sha256sum -c third-party-digests.sha256`）；
  4. `hardware/esp32-desk-sensor/` & `mcp/`：ESP32-S3 物理外设固件（默认低权限 `X-DeskSensor-Token`）与 MCP stdio 桥接。
- **`desk-hub` 内的定位**：
  - 宿主机采集与控制核心：`server.js`、`wake-guard.js`、`host-agent.ps1`、`src/platform.js`、`src/health-bridge.js`；
  - Windows 运维入口：根目录仅保留 6 个 `.bat`（`tray.bat`/`start.bat`/`stop-desk-hub.bat`/`allow-firewall.bat`/`install-startup.bat`/`uninstall-startup.bat`），内部 `.ps1`/`.vbs` 统一收拢于 `scripts/win/`。
- **单源同步铁律（最重要）**：
  - 15 个共享文件（见 `shared-ui.manifest.json`：`qr.js`、`public/js/{i18n,sse-client,settings-and-controls,demo-mode}.js`、`public/{app.js,style.css,highlight-card.css}`、`src/{security,outbound-fetch,doctor-kit,config-schema,otp,weather,widgets}.js`）**永远只在 `desk-core` 修改**，改完在 `desk-core` 执行 `npm run sync-ui`，再分别跑 `npm run check && npm test`（全仓自动枚举语法校验 + 敏感文件防跟踪 + 共享清单闭环）。
  - 日常 90% 的功能与界面工作只看 `desk-core`；仅调整 Windows 宿主机采集、托盘或唤醒守卫时才修改 `desk-hub`。

---

## 4. L1 / L2 / L3 渐进部署矩阵与本地优先隐私边界

| 层级 | 硬件 / 环境要求 | 预估成本 (BOM) | 解锁核心能力 | 数据流向与隐私边界 |
| :--- | :--- | :---: | :--- | :--- |
| **L1 浏览器极速版** | 任意 PC / Mac / Linux / Docker + 浏览器 | \$0 | StandBy 屏、通知 OTP、MCP 审批浮卡、浏览器认证 TTS | 全部状态与审计日志仅落盘本地 `data/`，零遥测上报 |
| **L2 24/7 独立平板** | 闲置 64 位 Android 8.0+ 平板 + Termux + `Desk Voice` APK | \$0（复用旧机） | PC 关机独立自治、离线中英唤醒、CAM++ 声纹过滤、两阶段 WOL | 声纹特征、离线 ASR/KWS 100% 端侧运行不出机；仅用户主动触发 AI 对话时按所选 Provider 出站 |
| **L3 物理桌搭硬件** | ESP32-S3 + LD2410C 毫米波 + SHT30/BH1750 + EC11 旋钮 | ~¥35 / \$5–\$8 | 人来自动亮屏、桌边温湿度、低风险旋钮物理审批（高风险自动禁止裸旋钮） | 仅持低权限 `X-DeskSensor-Token` 内网直连 `POST /api/sensor/report`，无云端中转 |
