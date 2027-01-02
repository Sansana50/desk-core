# Desk Core

<p align="center">
  <strong>PC 关机也不断线的中文旧平板离线语音桌面伴侣</strong><br/>
  24 小时独立运行的边缘桌面中枢 + 端侧离线中英唤醒与声纹过滤 + 按需挂载 PC 算力坞
</p>

<p align="center">
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v2.2.0-0ea5e9?style=flat-square" alt="Version v2.2.0" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml"><img src="https://github.com/Sansana50/desk-core/actions/workflows/ci.yml/badge.svg" alt="Desk Core CI" /></a>
  <a href="https://github.com/Sansana50/desk-core/actions/workflows/android-apk.yml"><img src="https://img.shields.io/badge/Android-Desk%20Voice%20v2.2.0%20APK-6366f1?style=flat-square" alt="Android Desk Voice" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-10b981?style=flat-square" alt="Node.js >= 20" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a> | <a href="./ARCHITECTURE.md">架构速查 (Architecture)</a> | <a href="./CHANGELOG.md">更新日志 (Changelog)</a> | <a href="./SECURITY.md">安全策略</a> | <a href="https://sansana50.github.io/desk-hub/?demo=1"><strong>🚀 30秒在线 Demo</strong></a>
</p>

> **30 秒极速试驾（零安装）**：直接打开 [在线交互 Demo](https://sansana50.github.io/desk-hub/?demo=1) 体验 StandBy 表盘与黑胶沉浸舞台；或克隆后一行拉起真实容器（首次自动生成 24 位随机口令，绝不使用固定弱口令）：
> ```bash
> git clone --depth 1 https://github.com/Sansana50/desk-core.git && cd desk-core && docker compose up -d && docker exec desk-core cat /app/data/auth-token
> ```
>
> **与 [Desk Hub](https://github.com/Sansana50/desk-hub) 的关系**：`Desk Core` 是运行在旧平板或小主机上的 24 小时主中枢；`Desk Hub` 是其可选的 PC 端轻量代理。电脑关机时 `Desk Core` 独立工作（时钟、天气、通知、提醒、语音助手、Wake-on-LAN 开机）；电脑开机后自动热挂载 PC 硬件监控、音乐封面、剪贴板与本地 GPU 算力。

---

## 界面预览（脱敏界面演示）

<p align="center">
  <img src="./docs/screenshots/desk-core-flow.gif" alt="Desk Core 场景流转演示：独立自治 → 语音唤醒回复 → WOL 唤醒 → PC 热挂载黑胶舞台" width="760" />
  <br/>
  <sub>界面流转演示（脱敏数据）：PC 休眠独立自治 → 离线唤醒与声纹流光回复 → WOL 唤醒电脑 → 自动热挂载黑胶舞台</sub>
</p>

| PC 离线 · 独立自治与 ESP32 环境融合 | 端侧唤醒 + 声纹校验 + 四边语音流光浮窗 |
| :---: | :---: |
| ![独立自治模式](./docs/screenshots/core-autonomous.png) | ![离线语音流光浮窗](./docs/screenshots/core-autonomous-voice.png) |

| PC 上线 · 自动热挂载硬件遥测与黑胶舞台 | 设置 → 🧩 拓展中心（按需开关与真静默） |
| :---: | :---: |
| ![PC 热挂载黑胶舞台](./docs/screenshots/core-pc-docked-vinyl.png) | ![模块化拓展中心](./docs/screenshots/core-extensions-hub.png) |

---

## 为什么做它（与同类项目的差异）

- 相比依赖电脑开机的桌面监控面板（如 `PhoneBox` / `Macro Deck`）：**PC 关机或休眠后，旧平板仍 24 小时独立运行**，不黑屏断连，并能用语音或按钮通过 Wake-on-LAN 唤醒主机。
- 相比需要单独购买硬件开发板的语音伴侣（如 `xiaozhi-esp32`）：**直接复用闲置旧安卓平板**，自带大屏、麦克风与扬声器。
- 相比围绕智能家居设计的语音面板（如 `Home Assistant Assist` / `dash-voice`）：更偏向**个人书桌与 PC 联动场景**（中文唤醒、定时提醒、跨端通知、远程开机与桌面指令）。

> **渐进式三层上手（3 分钟即可跑通）**：
> - **L1 · 3 分钟纯浏览器零门槛（推荐新人先试）**：主机运行 `npm start` 或 `docker compose up -d`，任意旧平板/手机浏览器扫码即享 StandBy 屏 + **MCP 语音播报与具身触摸审批驾驶舱**（免 Termux、免装 APK；依赖主机在线，无离线后台唤醒）。
> - **L2 · 24/7 旧平板独立自治**：在 64 位 Android 8.0+ (`arm64-v8a`) 旧平板部署 Termux + `Desk Voice` APK，实现 PC 关机仍常驻、离线中英唤醒、声纹过滤与两阶段 WOL。
> - **L3 · 硬核物理桌搭**：接入约 ¥30 的 ESP32-S3 毫米波雷达 + EC11 物理旋钮，实现落座亮屏、旋钮物理审批与板载灯回执。
>
> **依赖边界诚实说明**：兄弟仓 **[Desk Hub](https://github.com/Sansana50/desk-hub)** 坚持零依赖；`Desk Core` 服务端保持轻量（无需 `npm install`），但完整形态包含端侧 Sherpa-ONNX 语音模型及可选 OpenAI-compatible / Edge TTS 与云端/本地大模型。

---

## 离线与联网边界（如实说明）

| 模块 | 运行位置 | 是否需要联网 | 说明 |
|---|---|---|---|
| **中英双引擎语音唤醒**（Sherpa-ONNX） | 平板端侧 | **完全离线** | 中文 `zh-en-3M` + 英文 BPE `gigaspeech-3.3M` |
| **语音转文字 (ASR) 与声纹过滤 (CAM++)** | 平板端侧 | **完全离线** | 多样本声纹过滤外放音与路人声，仅存本机 |
| **本地快车道控制 / 闹钟提醒 / WOL 开机** | 平板端侧 | **完全离线**（WOL 需局域网） | 闹钟、番茄钟、常用控制、定时提醒持久化 |
| **已同步的共享记忆与健康缓存查询** | 平板端侧 | **可离线读取** | 由 PC 代理定时缓存至平板本地 |
| **主力大模型对话** | 云端或局域网 PC | **云端需联网** | 支持 OpenCode Go / OpenAI / Anthropic；主机跑 Ollama 时可走局域网本地算力 |
| **自然神经语音合成 (TTS)** | Edge TTS / OpenAI 兼容 TTS / 离线 VITS | **按所选后端决定（支持断网回退）** | 支持免费 Edge TTS、标准 `/v1/audio/speech`（本地 Kokoro/CosyVoice 或云端热备）及平板离线 VITS |

## 实测硬件、系统与传输安全矩阵

| 层级 | 实测设备 / 环境 | 实测开销与验证结论 |
| :--- | :--- | :--- |
| **L1 浏览器与容器** | Windows 11 / Ubuntu 24.04 Docker (`node:20-alpine` / `node:22`) | 零 npm 依赖，容器构建 ~10s，常驻内存 ~38 MB，CI 自动冒烟验证 |
| **L2 旧安卓平板** | 小米平板 4 (Snapdragon 660 / Android 8.1 `arm64-v8a` + Termux) | Node 后端 ~45 MB RAM；`Desk Voice` APK ~82 MB（全离线 KWS+VAD+CAM+++ASR+VITS），24/7 常驻保活 |
| **L3 桌搭外设** | ESP32-S3 + LD2410C 毫米波雷达 + SHT30/BH1750 + EC11 旋钮（BOM ~¥35 / \$5–\$8） | 通过独立低权限 `X-DeskSensor-Token` 上报在席/环境与旋钮物理审批 |
| **传输加密选项** | **Tailscale (`100.64/10`)** / **原生 HTTPS (`DESK_CORE_TLS_CERT` + `DESK_CORE_TLS_KEY`)** / Caddy 反代 | 跨设备访问推荐 Tailscale 或原生 TLS；多用户宿主机可设 `DESK_REQUIRE_LOOPBACK_TOKEN=1` |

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

## MCP 桌面物理终端（`mcp/server.js`）

内置零依赖标准 **MCP（Model Context Protocol）stdio Server**，可将 24 小时常驻的旧平板暴露为 **Claude Code / Antigravity / Cursor / Codex** 的桌面物理输入输出外设（详细说明见 [mcp/README.md](./mcp/README.md)）：

| 工具名 | 能力说明 |
| :--- | :--- |
| `speak` | 通过平板扬声器或 L1 在线浏览器播报自然神经语音（Edge / OpenAI TTS / 离线 VITS / Web Speech 兜底），全离线时自动降级为通知卡片 |
| `ask_user_by_voice` | 发起语音提问或 `confirm` / `high` 风险审批（支持 L1 浏览器触摸审批、L2 平板口头回复+声纹校验、L3 ESP32 物理旋钮审批与审计日志） |
| `get_desk_presence` | 读取桌前毫米波在场状态、室内温湿度光照、PC 在线/硬件/在播媒体、在线语音客户端数与可选手环健康摘要 |
| `notify_card` | 在平板屏幕上弹出高亮通知卡片（支持自动识别验证码） |
| `wake_pc` | 由 24h 常驻平板发送 Wake-on-LAN 魔术包远程唤醒台式机 |
| `create_reminder` | 写入平板持久化 24h 离线定时提醒（电脑关机后到点仍亮屏播报） |

在 Claude Code / Antigravity / Cursor 的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://192.168.1.100:8890",
        "DESK_CORE_TOKEN": "如已启用口令则填写"
      }
    }
  }
}
```

---

## 老旧平板实测数据（小米平板 4 · 骁龙 660 / 3.6 GB 内存）

在 2018 年小米平板 4（Android 8.1，3.6 GB 可用物理内存，Termux + Via 全屏 + `Desk Voice` 常驻）上的实机 `dumpsys meminfo` 测量结果：

| 指标 | 旧版（全模型常驻） | 现版（VITS/ASR 按需懒加载 + `filesDir` 直读） | 说明 |
| :--- | ---: | ---: | :--- |
| `Desk Voice` 启动待机 PSS | `393.4 MB` | **`171.6 MB`**（-56.4%） | 仅常驻 KWS + VAD + CAM++ |
| `Desk Voice` 唤醒后 120s 释放稳态 PSS | `393.4 MB` | **`206.9 MB`**（-47.4%） | 空闲自动 `release()` 归还原生堆 |
| `Node` 中枢后端 `VmRSS` | `41.5 MB`（连跑 47h） | **`~42–52 MB`** | 纯原生 Node.js 后端，无需 `npm install`，长期无泄漏 |
| `Paraformer int8`（78 MB）首次冷加载 | `4,916 ms`（APK 流式） | **`4,587 ms`**（`filesDir` 直读） | 首次后台 349ms 预解压；唤醒并行预热掩盖大部分耗时，120s 内连续追问 0ms |

---

## 快速开始

### 方式一：L1 3 分钟快速体验 — Docker 或 Node.js >= 20（Linux / macOS / Windows / 小主机）

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core

# 方式 A：直接运行（无需 npm install）
npm start

# 方式 B：Docker Compose 一键启动（首次自动生成 24 位随机口令；也可通过 openssl rand -hex 16 显式传入强口令）
DESK_CORE_PUBLIC_HOST=192.168.1.50 docker compose up -d
# 查看容器自动生成的强随机访问口令（切勿在生产环境使用静态弱示例口令）
docker exec desk-core cat /app/data/auth-token
# 如需自行指定强随机口令：DESK_CORE_TOKEN="$(openssl rand -hex 16)" DESK_CORE_PUBLIC_HOST=192.168.1.50 docker compose up -d
```

> **Docker 安全提示**：Docker 桥接模式下宿主机请求会经 NAT 映射为容器网桥网关 IP，因此**切勿在 Docker 部署中设置 `DESK_CORE_TOKEN=off`**；如需隔离 ESP32 等低权限外设，可额外配置 `DESK_SENSOR_TOKEN`（仅放行 `POST /api/sensor/report`）。

打开 `http://127.0.0.1:8890/`，跟随首屏「🚀 3 分钟上手向导」即可一键解锁浏览器语音播报、复制 MCP JSON 并试驾具身审批卡片。所有配置保存在本地 `data/core-config.json`（已 `.gitignore`），支持在设置页随时接入 OpenAI 兼容 TTS、云端/本地大模型与可选 PC 算力坞（`Desk Hub`）。

### 方式二：旧安卓平板 24/7 常驻运行（Termux + Termux:Boot）

1. 从官方 GitHub Releases 安装同签名的 **Termux** 与 **Termux:Boot**，并在系统电池设置中设为「不受限制」。
2. 在 Termux 中粘贴一行命令即可完成依赖安装、开机自启配置、启动中枢并运行内置 `doctor` 体检（后续升级也可重复执行同一条命令）：
   ```sh
   curl -fsSL https://raw.githubusercontent.com/Sansana50/desk-core/main/scripts/install-termux.sh | sh
   ```
   > 若需国内镜像或手动分步安装，可先 `pkg install -y nodejs-lts git && git clone https://github.com/Sansana50/desk-core.git ~/desk-core`，再执行 `sh ~/desk-core/scripts/install-termux.sh`。
3. 使用平板浏览器（推荐 Via 浏览器全屏）打开 `http://127.0.0.1:8890/`；任意时刻可运行 `npm run doctor`（支持 `--json`）一键诊断端口、口令 / Fail-Closed、PC 联动与共享清单状态。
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

> **关于跨版本无损覆盖升级签名**：`android-voice/app/build.gradle.kts` 优先读取本地 `android-voice/keystore.properties`（已 `.gitignore`）或 CI 环境变量 `DESK_VOICE_KEYSTORE_PATH` / `DESK_VOICE_STORE_PASSWORD` / `DESK_VOICE_KEY_ALIAS` / `DESK_VOICE_KEY_PASSWORD`；在 GitHub Actions 配置 `DESK_VOICE_KEYSTORE_BASE64` 等 4 项 Secrets 后，每次发版均保持同一签名证书，可直接覆盖安装升级而不丢失 CAM++ 主人声纹档案（本地个人开发未配置时自动回退本机 `debug` 签名）。

---

## 安全与隐私边界

- **局域网白名单**：服务端仅放行回环地址、RFC1918 私有局域网与 Tailscale（`100.64.0.0/10`），请勿暴露到公网。
- **访问口令、最小权限隔离与默认拒绝策略**：全新安装时自动生成 24 位随机口令并持久化至 `data/auth-token`（`0600`）；存量老配置升级后仅本机安全回环可继续管理，可在设置页点击「🔑 一键启用」或通过环境变量 `DESK_CORE_TOKEN` 启用（远端局域网未配口令前严格拒绝；显式设为 `off` 可关闭，Docker 桥接模式严禁关闭）。除 `/api/health`、`/api/network` 与 `/api/auth/enable` 外，**全部 `/api/*` 读写接口均受单点默认拒绝守卫保护**（鉴权原语严格 Fail-Closed、服务端默认拒绝 `?token=` 查询串，并由静态测试审计覆盖率）；若口令文件异常不可读或被误删，服务沿用内存缓存或自动进入 Fail-Closed 熔断。ESP32 / ESPHome 外设固件与文档默认采用低权限 `DESK_SENSOR_TOKEN` / `data/sensor-token` + `X-DeskSensor-Token`（仅放行 `POST /api/sensor/report`，**注意：传感器链路为局域网明文 HTTP，仅限受信任/隔离家庭内网 Wi-Fi，严禁跨公网暴露**）。前端所有请求与 SSE 长连接（`public/js/sse-client.js`）均通过 HTTP Header 鉴权，零 `?token=` 查询串泄露；扫码配对使用 `#token=` 并立即清洗地址栏。全部出站请求经 `src/outbound-fetch.js` 连接级 DNS IP Pinning（默认禁回环/私网，按调用方显式分权）与真网卡自递归拦截；Android 构建输入（AAR 与全部 6 个 Sherpa-ONNX 模型）均在 `android-voice/third-party-digests.sha256` 锁定 SHA-256 摘要。
- **声纹存储与安全边界**：
  - 所有声纹特征档案（`voiceprints.json`）仅保存在平板本机应用私有目录，绝不上传云端；运行配置、API Key、缓存天气与 `public/local-theme.css` 均已加入 `.gitignore`。
  - **重要说明**：CAM++ 声纹识别用于区分家庭成员、过滤外放音频与防止旁人误触发，**不具备防录音回放或防语音合成攻击的密码学安全能力**。请将其视为便利层，而非替代网络口令或设备信任的硬安全凭证。

---

## 后续方向

1. **开放兼容而非重造轮子**：推动 `Desk Voice` 语音伴侣支持作为独立外部语音节点（Webhook / MQTT），便于与 `PhoneBox`、Home Assistant 等现有桌面面板配合使用。
2. **降低安卓端部署门槛**：探索将前端 WebView 与轻量边缘自治收拢进单 APK，逐步摆脱对 Termux 的重度依赖。
3. **多设备独立审批会话**：在现有 `DESK_CORE_TOKEN` / `DESK_SENSOR_TOKEN` 隔离基础上，探索按设备签发短生命周期审批会话令牌。

---

## HTTP API 参考

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/health` | `GET` | 健康检查：未认证返回最小存活 5 字段（`ok` / `isCore` / `version` / `authRequired` / `authError`），已认证/本机返回完整遥测（`mode` / `configCorrupt` / `sensorTokenEnabled` / `voiceClients` 等） |
| `/api/status` | `GET` | 统一实时状态（边缘真实内存与负载、PC 挂载遥测、天气、传感器、语音状态） |
| `/qr` / `/api/network` | `GET` | 扫码连接页与局域网/Tailscale 地址列表（本机与已认证端自动内嵌配对口令） |
| `/api/wol` | `POST` | 两阶段智能唤醒：先尝试经 PC 唤醒守卫（`:8898`）拉起 `Desk Hub` 服务，确认主机确实离线才发 UDP WOL 魔术包 |
| `/api/core/config` | `GET` / `POST` | 读写 PC 节点、WOL、AI 路由、声纹策略与 TTS 配置 |
| `/api/extensions` | `GET` / `POST` | 启停语音助手、ESP32 传感器、小米手环健康、共享记忆拓展模块 |
| `/api/assistant/command` | `POST` | 双轨语音指令入口（声纹分级 + 本地快车道 + AI 动作） |
| `/api/voice/stream` | `GET` | SSE 实时事件流（`voice` / `cancel` / `reminder` / `speak` / `ask` / `ui-cmd`，支持 `?role=voice`） |
| `/api/voice/speak` | `POST` | 主动下发语音播报至在线 `Desk Voice` 伴侣或 L1 浏览器终端（全离线自动降级为通知卡片） |
| `/api/voice/ask` | `GET` / `POST` | 下发语音/浏览器审批提问并等待用户口头或按钮回复（经 `/api/voice/ask/reply` 验签回传） |
| `/api/voice/cancel` | `POST` | 广播打断事件，立即中止播报、取消待答提问、收起浮窗并恢复暂避的媒体 |
| `/api/auth/enable` | `POST` | 为存量配置一键生成并启用持久化随机访问口令 |
| `/api/reminders` | `GET` / `POST` | 查询或创建持久化定时提醒 |
| `/api/tts/synthesize` | `GET` / `POST` | 合成 24kHz `audio/mpeg` 神经语音（带内存 LRU 缓存） |
| `/api/notify` | `POST` | 24h 通知写入与验证码自动提取（仅接受 `application/json`，已禁用 `GET` 返回 `405`、非 JSON 返回 `415`） |
| `/api/sensor/report` | `POST` | ESP32 / IoT 传感器上报与落座自动亮屏联动 |

## 参与贡献与 License

欢迎查阅 **[ARCHITECTURE.md](./ARCHITECTURE.md)** 与 **[CONTRIBUTING.md](./CONTRIBUTING.md)** 了解模块化结构、零依赖约束与双仓同步规范。

[MIT](./LICENSE)
