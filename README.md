# Desk Core

<p align="center">
  <strong>24 小时独立边缘桌面中枢壳 + PC 无线算力坞 + 离线声纹双语语音助手</strong><br/>
  零第三方 npm 依赖纯 Node.js · 专为旧安卓平板（Termux）与低功耗 Linux 小盒子打造
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.2.0-0ea5e9?style=flat-square" alt="Version v1.2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-10b981?style=flat-square" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Android-Desk%20Voice%20(Sherpa--ONNX)-6366f1?style=flat-square" alt="Android Desk Voice" />
  <img src="https://img.shields.io/badge/TTS-Edge%2024kHz%20%2B%20Offline%20VITS-8b5cf6?style=flat-square" alt="Edge Neural TTS" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a> | <a href="./CHANGELOG.md">更新日志 (Changelog)</a>
</p>

> 与 **[Desk Hub](https://github.com/Sansana50/desk-hub)** 互为姊妹项目：`Desk Hub` 保持轻量化零依赖 Windows 副屏伴侣定位，而 **`Desk Core`** 让闲置平板或小主机直接成为 **24 小时不关机的桌面控制中枢**——主力电脑关机时独立运行并自带 AI 语音管家，电脑开机瞬间自动热挂载显卡监控、音乐封面、剪贴板与本地 GPU 算力。

---

## v1.2.0 核心亮点

- **🎙️ 24h 低功耗离线双语唤醒 + 一键校准发音**：基于 `Sherpa-ONNX 2.0.4` 双引擎架构——中文唤醒词走 `zh-en-3M`，纯英文唤醒词（`Gemini`、`Hey Gemini`、`Jarvis`、`Claude`、`DeepSeek`、`Kimi` 等）走独立纯英文 BPE 模型 `gigaspeech-3.3M`，支持 **0.5 秒热生效**与 **「🎙️ 校准发音」** 真实声学音素学习；安静待机总 CPU 仅 **~0.4%**。
- **🛡️ 离线声纹识别 +「仅听已录入声纹」纯净听写**：本地运行 **3D-Speaker CAM++**（192 维声纹，绝不上传云端），支持机载 3 句录入与 **分级权限 / 严格仅认主人 / 仅识别称呼** 三种策略；开启「仅听已录入声纹」后，通过 **实时 CAM++ 早停 + 滑动窗口声纹提纯** 自动剔除旁边外放视频、电视或路人说话干扰。
- **🔊 24kHz 自然神经语音（免 Key 免费 · 16 套音色 · 断网兜底）**：内置零依赖微软 Edge 神经语音引擎（`edge-tts.js`，完整实现 `Sec-MS-GEC v2` + 自动校时 + 短句 LRU 缓存），支持晓晓、晓伊、云希、云健、东北话晓北、台湾腔晓臻、粤语晓曼等 16 套自然音色与 5 档语速调节，断网自动无感退回平板本地离线 VITS。
- **🧠 双轨 AI 语音大脑 + 毫秒级四边流光 & 4 路秒打断**：
  - **快车道 (`<50ms`)**：本地直控台式机远程开机（WOL）、切歌/音量、息屏/锁屏、副屏开关、番茄钟、查天气/硬件、发测试通知、记便签与语音退出（「算了 / 退下 / 退出」）。
  - **AI 车道**：自动路由 **主机本地 GPU (Ollama)** → **OpenCode Go API Key 直连**（自动适配 OpenAI / Anthropic / Responses 三协议）→ **本机免费 OpenCode CLI** → **通用 OpenAI 兼容云端 API**。
  - **零耗电视觉反馈 & 秒打断**：通过 `/api/voice/stream` SSE 毫秒级点亮纯 GPU 四边流光与 7 柱声浪浮窗；支持浮窗「⏹ 停止」、App/通知栏「⏹ 打断」、电脑 `Esc` 键在 **<30ms** 内掐断播报。

---

## 核心架构：边缘自治 + PC 无线算力坞

```text
  ┌──────────── 交互终端 & 离线语音 / 边缘传感器 ────────────┐
  │  • 平板全屏中枢界面 (http://127.0.0.1:8890/)             │
  │  • Desk Voice 安卓伴侣（双引擎 KWS + CAM++ 声纹 + ASR）  │
  │  • ESP32-S3 传感器节点（温湿度 / 人体雷达 / 光照）       │
  └───────────────────────────┬──────────────────────────────┘
                              ▼
  ┌─────────── Desk Core v1.2.0 (24/7 平板 Termux / SBC) ────┐
  │  • 独立自治：时钟 / 天气 / 24h 通知收件箱+验证码 / 便签  │
  │  • 硬件唤醒：原生 UDP Wake-on-LAN 魔术包一键开台式机     │
  │  • 语音中枢：双轨 AI 大脑 + 微软 Edge 24kHz 神经语音合成 │
  │  • 实时总线：SSE 四边流光事件流 + 声纹策略/音色双向同步  │
  └───────────────────────────┬──────────────────────────────┘
                              │ 局域网 / Tailscale 自动心跳热挂载
                              ▼
  ┌────────── Windows 主力 PC 节点（按需开机挂载）───────────┐
  │  • Desk Hub (:8899) -> CPU / GPU / 磁盘 / 音乐封面 / 遥控│
  │  • 可选本地 GPU 算力端口（如 Ollama 11434）              │
  └──────────────────────────────────────────────────────────┘
```

### 优雅的双形态无缝切换
- **PC 休眠 / 离线（`● 独立自治`）**：顶部状态胶囊平静显示独立自治，底部座舱自动变形为 **边缘自治 + 一键 ⚡ WOL 开机面板**，右侧仪表展示室内传感器/室外天气、中枢内存与 AI 算力路由；天气、24h 手机通知、番茄钟、本地便签、语音助手与智能家居 Webhook 全天候在线。
- **PC 开机 / 在线（`● 算力坞已挂载`）**：心跳探测到主力机上线后，秒级热挂载 CPU/GPU/内存/磁盘监控、Windows SMTC 专辑封面播放控制、双向剪贴板与快捷遥控，并优先卸载 AI 推理至主机本地算力。

---

## 快速开始

### 方式一：任意 Linux / macOS / Windows / 小盒子直接运行（Node.js >= 18）

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core
node server.js
```

浏览器打开 `http://127.0.0.1:8890/`，点击顶部中枢状态胶囊（`● 独立自治`），填写主力电脑的 Desk Hub 地址、有线网卡 MAC（用于 WOL 开机）、AI 引擎（OpenCode Go Key 或云端 API）以及偏好的 Edge 神经音色。所有配置均保存在本地 `data/core-config.json`（已被 `.gitignore` 严格忽略）。

### 方式二：旧安卓平板 24/7 常驻运行（Termux + Termux:Boot 开机自启）

1. 从 GitHub Releases 安装同签名的 **Termux** 与 **Termux:Boot**，并在系统电池设置中设为「不受限制」。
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
3. 在平板浏览器（推荐 Via 浏览器全屏模式）打开 `http://127.0.0.1:8890/`。
4. Windows 端也提供无线 ADB 一键增量热部署脚本（自动排除大体积安卓工程，约 3 秒完成更新）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\deploy-to-pad.ps1 -Target <平板IP>:<ADB端口>
   ```

### 方式三：编译安装 Desk Voice 安卓离线语音伴侣 (`android-voice/`)

仓库不包含任何大体积 `.onnx` / `.aar` 二进制模型文件，首次编译前运行一键拉取脚本即可自动就位全部 6 套离线模型（`zh-en-3M`、`gigaspeech-3.3M`、`Silero VAD`、`3D-Speaker CAM++`、`Paraformer int8`、`VITS aishell3`）：

```powershell
cd android-voice
# 若需代理可加 -Proxy http://127.0.0.1:7899
powershell -ExecutionPolicy Bypass -File .\fetch-models.ps1
.\gradlew.bat :app:assembleRelease
adb install -r .\app\build\outputs\apk\release\app-release.apk
```

安装后打开「小七语音」授予麦克风与通知权限，即可：
1. 在唤醒词卡片输入任意中文或英文唤醒词（如 `小七小七, 你好小七, Hey Gemini`），点 **「💾 热生效」** 或 **「🎙️ 校准发音」**。
2. 在音色卡片下拉选择 **晓晓 / 晓伊 / 云希 / 晓臻 / 晓北** 等 16 套 24kHz 自然神经音色并点击 **「🔊 试听」**。
3. 在安静环境下点击 **「👑 录入主人声纹」** 朗读 3 句，并保持 **「🎙️ 仅听已录入声纹：开」**，即可过滤周围外放视频与路人声音并保护远程开关机安全。

---

## HTTP API 参考

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/health` | `GET` | 健康检查、当前模式（`pc-docked` / `autonomous`）、版本号与浏览器活跃心跳 |
| `/api/status` | `GET` | 统一实时状态（边缘遥测、PC 热挂载硬件/媒体、天气、传感器、语音浮窗状态） |
| `/api/wol` | `POST` | 发送 102 字节 UDP Wake-on-LAN 魔术包（端口 9 & 7）唤醒主力主机 |
| `/api/core/config` | `GET` / `POST` | 读写 PC 节点、WOL、AI 路由（OpenCode Go / CLI / Cloud）、声纹策略与 TTS 配置 |
| `/api/ai/opencode-go/models` | `GET` | 实时拉取 OpenCode Go 模型目录（已填 Key 时精准查询工作区开通清单） |
| `/api/ai/test` | `POST` | 测试当前 AI 引擎连通性与端到端响应耗时 |
| `/api/assistant/command` | `POST` | 双轨 AI 语音指令处理入口（声纹鉴权 + 本地快车道 + AI 动作执行） |
| `/api/voice/stream` | `GET` | 毫秒级 SSE 语音状态与打断事件流（`event: voice` / `event: cancel`） |
| `/api/voice/state` | `GET` / `POST` | 读取或推送语音助手浮窗状态（`listening` / `thinking` / `speaking` / `idle`） |
| `/api/voice/cancel` | `POST` | 广播打断事件，秒停本机播报并收起四边流光浮窗 |
| `/api/voice/policy` | `GET` / `POST` | 声纹安全策略双向同步（`tiered` / `strict` / `identify`） |
| `/api/tts/voices` | `GET` | 获取 16 套微软 Edge 自然神经音色列表与当前配置 |
| `/api/tts/config` | `GET` / `POST` | 语音播报引擎、音色与语速双向同步 |
| `/api/tts/synthesize` | `GET` / `POST` | 实时合成 24kHz `audio/mpeg` 自然神经语音（含短句 LRU 缓存） |
| `/api/notify` | `GET` / `POST` | 24h 通用通知写入（兼容短信转发器 / MacroDroid / Webhook，自动提取验证码） |
| `/api/sensor/report` | `POST` | ESP32 / IoT 传感器上报（`{ device, label, tempC, humidity, presence }`） |

---

## 安全与隐私

- 服务端默认仅放行回环地址、私有局域网（`192.168.x.x`、`10.x.x.x`、`172.16–31.x.x`）与 Tailscale（`100.64.0.0/10`）。
- 支持通过环境变量 `DESK_CORE_TOKEN` 开启接口访问口令保护。
- 所有声纹档案（`voiceprints.json`）仅加密存于平板本机私有目录，绝不上传云端；运行配置、API Key、缓存天气与 `public/local-theme.css` 均已加入 `.gitignore`。

## License
MIT
