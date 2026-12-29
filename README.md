# Desk Core

<p align="center">
  <strong>24 小时独立边缘桌面中枢壳 + PC 无线算力坞 + 可选离线声纹连续对话语音助手</strong><br/>
  纯 Node.js 零 npm 依赖核心底座（可独立裸跑），按需扩展离线语音伴侣与 AI 大脑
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
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a> | <a href="./CHANGELOG.md">更新日志 (Changelog)</a>
</p>

> 与 **[Desk Hub](https://github.com/Sansana50/desk-hub)** 互为姊妹项目：`Desk Hub` 保持轻量化零依赖 Windows 副屏伴侣定位，而 **`Desk Core`** 让闲置平板或小主机直接成为 **24 小时不关机的桌面控制中枢**——主力电脑关机时独立运行并自带 AI 语音管家，电脑开机瞬间自动热挂载显卡监控、音乐封面、剪贴板与本地 GPU 算力。

---

## v1.7.0 核心亮点

- **🧩 极简核心底座 + 统一拓展中心（`⚙️ 设置 → 🧩 拓展` · 同源 `Desk Hub v4.2.0`）**：将 **AI 语音助手（小七）**、**ESP32-S3 硬件外设**、**小米手环健康**、**Muse 共享生活记忆** 统一收拢为带真实前后端开关与二级配置页的可插拔拓展模块；左侧中枢弹窗瘦身为纯净一屏算力坞状态，关闭语音拓展时浮窗、播报与语音接口一并彻底静默。

- **⌚ 小米手环健康数据 24h 离线缓存 + 小七语音健康问答（联动 `Desk Hub v4.1.0` + `Mi Health Pro`）**：主力机本地回环同步小米手环步数、心率/静息心率、睡眠分期与评分、血氧与近 7 日趋势，自动写入 `DeskMemory\health.md` 并原子缓存至平板本地——电脑关机也能 24h 问小七「我昨晚睡了多久 / 今天走了多少步」。

- **🎙️ 修复唤醒词（如 “Gemini” / “小七小七”）命中后秒退停止检测的粘滞状态 Bug（`Desk Voice v1.6.1`）**：彻底解耦日常打断与声纹录入取消标志（`enrollCancel`），解决点击一次「⏹ 退出 / 打断」后后续每次唤醒开麦 ~26ms 即异常结束拾音的问题，并与 `Desk Core` 统一版本号至 `v1.6.1`（`versionCode 9`）。

- **🎨 无边界 Apple StandBy 硬件重构 + 三套表盘 + 全视口黑胶沉浸舞台（同源 `Desk Hub v4.0.0`）**：彻底拆掉顶栏与中央大时钟厚重外框，带来 **StandBy 极简大字（粗细反差排版）/ 3D 机械翻页时钟 / Braun 极简模拟指针双栏** 三套可轻点秒切的硬件表盘；听歌沉浸模式升级全视口高饱和 `24×24` 离屏柔光晕染 + 播放时自动滑出微旋的实体黑胶唱片与 4 柱 GPU 声波律动；全站严守 **0 `backdrop-filter`、0 CSS `filter: blur()`** 与全量纯 GPU `scaleX` 进度条。

- **🚀 流式 LLM 首句 TTS 内存预热 + 分句流水线 24kHz 自然神经语音**：服务端以 SSE 流式接收模型回复，**第一句话刚闭合瞬间立即在后台预合成 MP3 写入内存 LRU 缓存**，配合 `Desk Voice` 双路并行分句流水线，首句音频 `<5ms` 缓存命中即刻出声（内置晓晓、晓伊、云希、东北话晓北、台湾腔晓臻、粤语晓曼等 16 套免费免 Key 音色，断网无感回退离线 VITS）。
- **🏃 ESP32-S3 毫米波雷达开源固件 & 桌前存在感知联动（`hardware/esp32-desk-sensor/`）**：提供零第三方库 Arduino 固件与 ESPHome 配置，接上 `LD2410` 人体存在雷达 + `SHT30` 温湿度后，**人坐到书桌前 `<100ms` 自动唤醒平板退出屏保**，离开超时自动护屏，电脑关机时 24h 显示真实书房温湿度。
- **📊 24h 自定义 JSON 数据小组件 + 同源跨平台算力坞（`Desk Hub v3.8.0+`）**：支持配置最多 4 个服务端防跨域缓存拉取的实时 JSON 指标卡（点路径提取如 GitHub Stars / NAS / 传感器）；联动支持 Windows（`<5ms` 常驻守护）/ macOS / Linux 主机热挂载。
- **🛡️ 纵深安全加固与全链路 Token 闭环**：内置声纹来源防伪造（阻断非本机伪造 `owner` 或省略 `speaker` 绕过）、外部通知间接 Prompt 注入意图交叉守卫、原子 JSON 落盘与 SSRF 防护；平板 `Desk Voice v1.6.1` 与网页 SSE 完整支持 `DESK_CORE_TOKEN`，GitHub Actions 支持自动构建发布 Release APK。
- **💬 短时多轮对话记忆 + 5 秒免唤醒连续追问**：保留最近 **3 分钟 / 5 轮**对话上下文（兼容 OpenCode Go / OpenAI / Anthropic / Responses / CLI），AI 说完后自动开启轻听追问窗口，悬浮 HUD 底部实时呈现 **60 FPS GPU 激光倒计时进度条**，直接接着说就能连聊 4 轮，无声自动安静退回待机。
- **🔇 可选电脑媒体暂避（Auto-Ducking · 串行防竞态）**：默认保持电脑音乐流畅播放不打断；若在设置中按需开启，唤醒命中瞬间会自动暂停 PC 正在播放的音视频，整轮对话结束或打断后经 SMTC 二次校验自动恢复，语音主动说「暂停音乐」时智能解除恢复不冲突。
- **⏰ 24h 持久化自然语言定时提醒 / 闹钟**：直接说「15 分钟后提醒我拿外卖」「晚上 10 点半提醒我睡觉」「我有哪些提醒」「取消拿外卖的提醒」，持久化保存至本地；到点自动弹出高亮特效卡片并亮起琥珀金流光，同步推送 `Desk Voice` 响悦耳三连铃音 + 自然语音播报；右侧控台抽屉支持可视化增删与弹性滑入/滑出动画。
- **📚 与桌面助手（如 Muse）双向共享生活记忆（`DeskMemory`）**：通过 `Desk Hub v3.7.0+` 自动同步电脑 `Documents\DeskMemory\` 中的课表/偏好/备忘 Markdown 到平板本地持久缓存，**电脑关机也能 24h 查课表**；口头让小七「记一下 XXX」支持双向回写并带断网排队补写；同步沉淀 Muse 近期推送动态且支持语音唤起 Muse。
- **🌐 语音安全控机打开网页 / 搜索 / 白名单应用（联动 Desk Hub）**：支持直接喊「打开 B 站」「去 B 站搜 XXX」「打开计算器 / 截图 / Steam / VS Code」或喊名字触发已配置的自定义快捷宏，电脑端仅经系统自带 `explorer.exe` 安全执行（无 Shell 注入）且全量受主人声纹保护。
- **🏗️ 模块化后端 + 零依赖自动化测试 & CI**：核心后端按职责拆分为 `src/config.js`、`src/reminders.js`、`src/voice-duck.js`、`src/pc-dock.js`、`src/ai/actions.js`、`src/ai/memory.js`，内置 `npm test`（Node 原生 `node --test`，覆盖中文提醒解析、语音路由与声纹权限、Auto-Duck 状态机及隐私防泄漏扫描）并接入 GitHub Actions CI。
- **🎙️ 24h 低功耗离线双语唤醒 + 声纹纯净听写 + 60 FPS GPU 丝滑动效**：
  - 基于 `Sherpa-ONNX 2.0.4` 双引擎——中文走 `zh-en-3M`，纯英文唤醒词（`Gemini`、`Hey Gemini`、`Jarvis`、`Claude`、`DeepSeek`、`Kimi` 等）走独立纯英文 BPE 模型 `gigaspeech-3.3M`，支持 0.5 秒热生效与 **「🎙️ 校准发音」**；安静待机总 CPU 仅 **~0.4%**。
  - 本地运行 **3D-Speaker CAM++** 192 维离线多原型声纹库（支持 **「💪 强化」** 多场景追加训练 + **「🧬 越用越准」** 防漂移在线自进化学习与一键重置），开启「仅听已录入声纹」后通过 **实时早停 + 滑动窗口提纯** 自动过滤周围外放视频与路人声音。
  - `/api/voice/stream` SSE 毫秒级驱动 **5 态纯 GPU 四边流光**（聆听 / 连续追问 / 思考 / 播报 / 定时提醒），支持浮窗「⏹ 停止」、App/通知栏「⏹ 打断」、`Esc` 在 `<30ms` 内掐断播报；提醒卡片、状态胶囊、座舱切换与弹窗全面升级纯 `transform` / `opacity` 60 FPS 弹性动效。

---

## 核心架构：边缘自治 + PC 无线算力坞

```text
  ┌──────────── 交互终端 & 离线语音 / 边缘传感器 ────────────┐
  │  • 平板全屏中枢界面 (http://127.0.0.1:8890/)             │
  │  • Desk Voice 安卓伴侣（双引擎 KWS + CAM++ 声纹 + ASR）  │
  │  • ESP32-S3 传感器节点（温湿度 / 人体雷达 / 光照）       │
  └───────────────────────────┬──────────────────────────────┘
                              ▼
  ┌─────────── Desk Core v1.7.0 (24/7 平板 Termux / SBC) ────┐
  │  • 独立自治：时钟 / 天气 / 24h 通知+验证码 / 定时提醒    │
  │  • 硬件唤醒：原生 UDP Wake-on-LAN 魔术包一键开台式机     │
  │  • 语音中枢：多轮记忆 AI 大脑 + 分句 Edge 24kHz 神经语音 │
  │  • 实时总线：SSE 五态流光 & 提醒播报 + PC 媒体自动暂避   │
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

### 方式三：安装或自行编译 Desk Voice 安卓离线语音伴侣 (`android-voice/`)

可直接从本仓库 **[GitHub Releases](https://github.com/Sansana50/desk-core/releases)**（或 Actions 构建产物）下载预编译好的 `DeskVoice-arm64-release.apk` 安装；若需本地自行编译，仓库不包含大体积 `.onnx` / `.aar` 二进制文件，运行一键拉取脚本即可自动就位全部 6 套离线模型：

```powershell
cd android-voice
# 若需代理可加 -Proxy http://127.0.0.1:7890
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
| `/api/voice/stream` | `GET` | 毫秒级 SSE 实时事件流（`event: voice` / `event: cancel` / `event: reminder`） |
| `/api/voice/state` | `GET` / `POST` | 读取或推送语音助手浮窗状态（`listening` / `thinking` / `speaking` / `idle`） |
| `/api/voice/cancel` | `POST` | 广播打断事件，秒停本机播报、收起流光并恢复暂避的电脑媒体 |
| `/api/voice/config` | `GET` / `POST` | 语音进阶偏好双向同步（3 分钟多轮记忆、免唤醒追问秒数、唤醒暂避电脑媒体） |
| `/api/voice/memory/clear` | `POST` | 一键清空当前短时多轮对话记忆 |
| `/api/voice/duck` | `POST` | PC 媒体自动暂避接口（`{ action: "begin" \| "end" }`，唤醒暂停、说完恢复） |
| `/api/voice/policy` | `GET` / `POST` | 声纹安全策略双向同步（`tiered` / `strict` / `identify`） |
| `/api/reminders` | `GET` / `POST` | 查询待触发定时提醒或创建新提醒（`{ text, delayMin \| delaySec \| triggerAt }`） |
| `/api/reminders/delete` | `POST` | 按 ID 取消指定定时提醒 |
| `/api/tts/voices` | `GET` | 获取 16 套微软 Edge 自然神经音色列表与当前配置 |
| `/api/tts/config` | `GET` / `POST` | 语音播报引擎、音色与语速双向同步 |
| `/api/tts/synthesize` | `GET` / `POST` | 实时合成 24kHz `audio/mpeg` 自然神经语音（含短句 LRU 缓存） |
| `/api/notify` | `GET` / `POST` | 24h 通用通知写入（兼容短信转发器 / MacroDroid / Webhook，自动提取验证码） |
| `/api/widgets` | `GET` | 拉取并按点路径评估自定义 JSON 数据小组件（带服务端 TTL 缓存与 SSRF 防护） |
| `/api/sensor/report` | `POST` | ESP32 / IoT 传感器上报（`{ device, label, tempC, humidity, presence, lightLux }`，支持落座亮屏联动） |

---

## 安全与隐私

- 服务端默认仅放行回环地址、私有局域网（`192.168.x.x`、`10.x.x.x`、`172.16–31.x.x`）与 Tailscale（`100.64.0.0/10`）。
- 支持通过环境变量 `DESK_CORE_TOKEN` 开启接口访问口令保护。
- 所有声纹档案（`voiceprints.json`）仅加密存于平板本机私有目录，绝不上传云端；运行配置、API Key、缓存天气与 `public/local-theme.css` 均已加入 `.gitignore`。

## License
MIT
