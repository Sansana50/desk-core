# Desk Core

<p align="center">
  <strong>PC 关机也不断线的中文旧平板离线语音桌面伴侣</strong><br/>
  24 小时独立运行的边缘桌面中枢 + 端侧离线中英唤醒与声纹过滤 + 按需挂载 PC 算力坞
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.7.0-0ea5e9?style=flat-square" alt="Version v1.7.0" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml"><img src="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml/badge.svg" alt="Desk Core CI" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/android-apk.yml"><img src="https://img.shields.io/badge/Android-Desk%20Voice%20v1.7.0%20APK-6366f1?style=flat-square" alt="Android Desk Voice" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-10b981?style=flat-square" alt="Node.js >= 18" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a> | <a href="./CHANGELOG.md">更新日志 (Changelog)</a>
</p>

> **与 [Desk Hub](https://github.com/Sansana50/desk-hub) 的关系**：`Desk Core` 是运行在旧平板或小主机上的 24 小时主中枢；`Desk Hub` 是其可选的 PC 端轻量代理。电脑关机时 `Desk Core` 独立工作（时钟、天气、通知、提醒、语音助手、Wake-on-LAN 开机）；电脑开机后自动热挂载 PC 硬件监控、音乐封面、剪贴板与本地 GPU 算力。

---

## 为什么做它（与同类项目的差异）

- 相比依赖电脑开机的桌面监控面板（如 `PhoneBox` / `Macro Deck`）：**PC 关机或休眠后，旧平板仍 24 小时独立运行**，不黑屏断连，并能用语音或按钮通过 Wake-on-LAN 唤醒主机。
- 相比需要单独购买硬件开发板的语音伴侣（如 `xiaozhi-esp32`）：**直接复用闲置旧安卓平板**，自带大屏、麦克风与扬声器。
- 相比围绕智能家居设计的语音面板（如 `Home Assistant Assist` / `dash-voice`）：更偏向**个人书桌与 PC 联动场景**（中文唤醒、定时提醒、跨端通知、远程开机与桌面指令）。

> **诚实说明部署门槛**：当前安卓端采用 **Termux + 浏览器 + `Desk Voice` 伴侣 APK** 组合，适合愿意折腾旧平板的进阶玩家，尚未打包成免 Termux 的单 APK 产品。

---

## 离线与联网边界（如实说明）

| 模块 | 运行位置 | 是否需要联网 | 说明 |
|---|---|---|---|
| **中英双引擎语音唤醒**（Sherpa-ONNX） | 平板端侧 | **完全离线** | 中文 `zh-en-3M` + 英文 BPE `gigaspeech-3.3M` |
| **语音转文字 (ASR) 与声纹过滤 (CAM++)** | 平板端侧 | **完全离线** | 多样本声纹过滤外放音与路人声，仅存本机 |
| **本地快车道控制 / 闹钟提醒 / WOL 开机** | 平板端侧 | **完全离线**（WOL 需局域网） | 闹钟、番茄钟、常用控制、定时提醒持久化 |
| **已同步的共享记忆与健康缓存查询** | 平板端侧 | **可离线读取** | 由 PC 代理定时缓存至平板本地 |
| **主力大模型对话** | 云端或局域网 PC | **云端需联网** | 支持 OpenCode Go / OpenAI / Anthropic；主机跑 Ollama 时可走局域网本地算力 |
| **自然神经语音合成 (TTS)** | Edge TTS（默认） / VITS（兜底） | **默认需联网，断网自动回退离线** | 默认使用 Microsoft Edge TTS 非官方接口（存在限流或协议变更风险），随时可在设置中切为纯离线 VITS |

---

## 核心架构与双态切换

```text
  ┌──────────── 交互终端 & 离线语音 / 边缘传感器 ────────────┐
  │  • 平板全屏界面 (http://127.0.0.1:8890/)                 │
  │  • Desk Voice 安卓伴侣（双引擎 KWS + CAM++ 声纹 + ASR）  │
  │  • 可选 ESP32-S3 毫米波雷达 / 温湿度节点                 │
  └───────────────────────────┬──────────────────────────────┘
                              ▼
  ┌─────────── Desk Core (24/7 平板 Termux / SBC) ───────────┐
  │  • 独立自治：时钟 / 天气 / 24h 通知+验证码 / 定时提醒    │
  │  • 硬件唤醒：UDP Wake-on-LAN 魔术包一键开台式机          │
  │  • 语音中枢：双轨指令路由 + 多轮记忆 + 分句流式 TTS 缓存 │
  │  • 实时总线：SSE 五态提示流光 & 提醒播报                 │
  └───────────────────────────┬──────────────────────────────┘
                              │ 局域网 / Tailscale 自动心跳挂载
                              ▼
  ┌────────── 主力 PC 节点（可选 · 运行 Desk Hub）───────────┐
  │  • Desk Hub (:8899) -> 硬件遥测 / SMTC 媒体 / 剪贴板     │
  │  • 可选本地 GPU 推理端口（如 Ollama 11434）              │
  └──────────────────────────────────────────────────────────┘
```

- **独立自治（PC 离线）**：顶部显示 `● 独立自治`，底部提供一键 WOL 开机与边缘状态；时钟表盘（极简 / 3D 翻页 / 模拟指针）、天气、24h 手机通知、便签、定时提醒与语音助手照常运行。
- **算力坞已挂载（PC 在线）**：检测到 `Desk Hub` 上线后自动挂载 CPU/GPU/磁盘监控、SMTC 听歌舞台、双向剪贴板与白名单应用启动；支持在「设置 → 拓展」中按需单独开关语音助手、ESP32 传感器、小米手环健康缓存和 `DeskMemory` 共享记忆（完整迭代记录见 [CHANGELOG.md](./CHANGELOG.md)）。

---

## 核心能力概览

- **端侧双语唤醒与声纹过滤 (`android-voice/`)**：基于 Sherpa-ONNX 同时支持中文唤醒词与英文唤醒词（支持发音校准），配合 CAM++ 192 维多样本声纹库与早停/滑窗提纯，减少外放视频与旁人误触发；支持「💪 强化」追加样本与防漂移在线学习。
- **低延迟流式语音对话**：支持 3 分钟 / 5 轮短时上下文与 5 秒免唤醒连续追问；服务端按 SSE 边收 LLM 回复边预热首句 TTS 缓存，配合 Android 端分句并发预取与打断即时中止；提供可选 PC 媒体自动暂避（默认关闭，不打断音乐）。
- **持久化自然语言提醒**：支持语音创建、查询与取消提醒（如「15 分钟后提醒我拿外卖」「晚上 10 点半提醒我睡觉」），到点弹出提示卡片并触发铃音与播报。
- **可扩展的桌面生态**：内置 `hardware/esp32-desk-sensor/`（LD2410 人体存在雷达落座唤醒屏保 + SHT30 温湿度）、服务端缓存 JSON 数据小组件、以及可选的 `DeskMemory` Markdown 双向同步与小米手环健康离线缓存。

---

## 快速开始

### 方式一：任意 Linux / macOS / Windows / 小主机运行（Node.js >= 18）

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
node server.js
```

打开 `http://127.0.0.1:8890/`，点击顶部中枢状态胶囊配置 PC 代理地址（`Desk Hub`）、网卡 MAC（WOL）、AI 引擎与 TTS 音色。所有配置保存在本地 `data/core-config.json`（已 `.gitignore`）。

### 方式二：旧安卓平板 24/7 常驻运行（Termux + Termux:Boot）

1. 从官方 GitHub Releases 安装同签名的 **Termux** 与 **Termux:Boot**，并在系统电池设置中设为「不受限制」。
2. 在 Termux 中执行：
   ```sh
   pkg update && pkg upgrade -y
   pkg install -y nodejs-lts git
   git clone https://github.com/Sansana50/desk-core.git ~/desk-core
   mkdir -p ~/.termux/boot
   cp ~/desk-core/boot-termux.sh ~/.termux/boot/start-desk-core.sh
   chmod 755 ~/desk-core/*.sh ~/.termux/boot/start-desk-core.sh
   sh ~/desk-core/start-termux.sh
   ```
3. 使用平板浏览器（推荐 Via 浏览器全屏）打开 `http://127.0.0.1:8890/`。
4. 如需验证老平板长期常驻内存稳定性，可运行内置 72 小时压测记录脚本（采集真实 `MemAvailable` 与各进程 PSS）：
   ```sh
   sh ~/desk-core/scripts/soak-monitor-pad.sh
   ```

### 方式三：安装或编译 Desk Voice 安卓离线语音伴侣 (`android-voice/`)

可直接从 **[GitHub Releases](https://github.com/Sansana50/desk-core/releases)** 下载 `DeskVoice-arm64-release.apk`；自行编译请先运行模型拉取脚本（仓库不含大体积 `.onnx` / `.aar` 文件）：

```powershell
cd android-voice
# 如需代理可加 -Proxy http://127.0.0.1:7890
powershell -ExecutionPolicy Bypass -File .\fetch-models.ps1
.\gradlew.bat :app:assembleRelease
adb install -r .\app\build\outputs\apk\release\app-release.apk
```

---

## 安全与隐私边界

- **局域网白名单**：服务端仅放行回环地址、RFC1918 私有局域网与 Tailscale（`100.64.0.0/10`），请勿暴露到公网。
- **访问口令与扫码自动配对**：强烈建议在校园网或共享 Wi-Fi 下设置环境变量 `DESK_CORE_TOKEN`。开启后，终端二维码与本机 `/qr`（或已认证设备设置页）生成的二维码会自动以 `#token=...` 内嵌配对口令，扫码后自动写入并清洗地址栏；未认证的局域网设备无法从 `/qr` 或 `/api/network` 读取口令。
- **声纹存储与安全边界**：
  - 所有声纹特征档案（`voiceprints.json`）仅保存在平板本机应用私有目录，绝不上传云端；运行配置、API Key、缓存天气与 `public/local-theme.css` 均已加入 `.gitignore`。
  - **重要说明**：CAM++ 声纹识别用于区分家庭成员、过滤外放音频与防止旁人误触发，**不具备防录音回放或防语音合成攻击的密码学安全能力**。请将其视为便利层，而非替代网络口令或设备信任的硬安全凭证。

---

## 后续方向

1. **老设备 72 小时常驻稳定性验证**：持续跟踪 Mi Pad 4（3.6 GB 可用内存）下 `MemAvailable` 与 Node / `Desk Voice` / WebView 三进程 PSS 曲线，消除长期运行被安卓 `lmkd` 回收的风险。
2. **开放兼容而非重造轮子**：推动 `Desk Voice` 语音伴侣支持作为独立外部语音节点（Webhook / MQTT），便于与 `PhoneBox`、Home Assistant 等现有桌面面板配合使用。
3. **MCP 物理语音与在场终端**：探索通过标准 MCP Server 向 Claude Code / Antigravity 等 AI Agent 暴露语音播报、离线唤醒对话、毫米波在场感知与远程开机能力。

---

## HTTP API 参考

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/health` | `GET` | 健康检查、模式（`pc-docked` / `autonomous`）、版本号与浏览器活跃心跳 |
| `/api/status` | `GET` | 统一实时状态（边缘真实内存与负载、PC 挂载遥测、天气、传感器、语音状态） |
| `/qr` / `/api/network` | `GET` | 扫码连接页与局域网/Tailscale 地址列表（本机与已认证端自动内嵌配对口令） |
| `/api/wol` | `POST` | 发送 UDP Wake-on-LAN 魔术包（端口 9 & 7）唤醒主力主机 |
| `/api/core/config` | `GET` / `POST` | 读写 PC 节点、WOL、AI 路由、声纹策略与 TTS 配置 |
| `/api/extensions` | `GET` / `POST` | 启停语音助手、ESP32 传感器、小米手环健康、共享记忆拓展模块 |
| `/api/assistant/command` | `POST` | 双轨语音指令入口（声纹分级 + 本地快车道 + AI 动作） |
| `/api/voice/stream` | `GET` | SSE 实时事件流（`voice` / `cancel` / `reminder` / `ui-cmd`） |
| `/api/voice/cancel` | `POST` | 广播打断事件，立即中止播报、收起浮窗并恢复暂避的媒体 |
| `/api/reminders` | `GET` / `POST` | 查询或创建持久化定时提醒 |
| `/api/tts/synthesize` | `GET` / `POST` | 合成 24kHz `audio/mpeg` 神经语音（带内存 LRU 缓存） |
| `/api/notify` | `GET` / `POST` | 24h 通知写入与验证码自动提取 |
| `/api/sensor/report` | `POST` | ESP32 / IoT 传感器上报与落座自动亮屏联动 |

## License

[MIT](./LICENSE)
