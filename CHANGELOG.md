# 更新日志 / Changelog

本文档记录 **Desk Core**（边缘桌面中枢壳 + `Desk Voice` 安卓离线语音伴侣 + `ESP32-S3` 边缘传感器节点）的所有重要版本变更。

---

## [2.2.0] - 2027-01-03

### 架构深度瘦身（后端/前端去巨石）、零 Query Token 全栈收口与供应链完整性闭环
- **后端彻底去巨石化（`server.js` 1,395 行 → ~515 行纯装配外壳，`assistant.js` 36KB → ~11KB）**：
  - 新增 6 个高内聚业务模块：`src/notifications.js`、`src/sensor-manager.js`、`src/network-qr.js`、`src/status-builder.js`、`src/core-runtime.js` 与 `src/ai/providers.js`，职责单一、便于独立单测与社区贡献。
- **零构建前端模块化 + 全栈淘汰明文 Query Token**：
  - 将 135KB 的 `public/app.js` 拆分为 `public/js/i18n.js`、`public/js/sse-client.js`、`public/js/settings-and-controls.js`、`public/js/demo-mode.js` 与轻量主脚本 `public/app.js`（~58KB），并将 `public/core-addon.js` 进一步拆出 `public/js/core-voice-approval.js`（全仓无 >60KB 单文件），同步纳入双仓 **15 文件** `shared-ui.manifest.json`（含 `src/outbound-fetch.js` 同步赋能 `desk-hub`）与 DOM 契约强校验；
  - 前后端双向彻底关闭 `?token=` 查询串鉴权：`public/js/sse-client.js` 基于原生 `fetch` + `ReadableStream` 经 `X-DeskCore-Token` / `X-DeskHub-Token` 请求头建立 SSE 长连接，服务端 `isRequestAuthorized` 原语级默认 `allowUnauthenticated: false`、`allowQueryToken: false`（严格 Fail-Closed）。
- **安全纵深、前端 XSS/资源泄漏修复与外设最小权限终极收口**：
  - `hardware/esp32-desk-sensor/`（`.ino` 固件、`esphome-desk-sensor.yaml` 与 README）全部改为默认使用低权限专用外设口令 `DESK_SENSOR_TOKEN` + `X-DeskSensor-Token`（`data/sensor-token`，仅放行 `POST /api/sensor/report`），不再引导将全局管理员口令写入明文 HTTP 固件；
  - `src/security.js` 收紧 IPv6 ULA 判定、将 `DESK_CORE_PUBLIC_HOST`/`DESK_ADVERTISE_HOST` 纳入真网卡自递归集合、为 `createRateLimiter` 增加 5 秒清扫节流与真 LRU 活跃度刷新；`src/sensor-manager.js` 为 `sensorMap` 增设 32 设备上限；`src/ai/providers.js` 将远程模型目录 `meta.baseUrl` 锁定在 `https://opencode.ai` 同域且禁私网；
  - 前端修复 `detGpuMeta` 显卡字段 DOM XSS 转义、`coverDataUrl` 严格 base64 图片 allowlist、`openUrl`/快捷宏仅放行 `http(s)://` 且强制 `noopener,noreferrer`、SSE 非 2xx 流取消与 401/503 15s 退避、TTS 试听与浏览器播报 Blob URL 竞态/泄漏。
- **供应链 SHA-256 全链路校验、CI 加固与开源社区标准配套**：
  - 新增 `android-voice/third-party-digests.sha256` 锁定全部 7 个外部 Sherpa-ONNX 模型/AAR 真 SHA-256 摘要，并同步赋能 `fetch-models.ps1`、跨平台 `fetch-models.sh` 与 GitHub Actions（含缓存命中二次校验、Release 签名证书指纹 Fail-Closed、`umask 077` keystore 权限隔离与全量 `persist-credentials: false`）；
  - 双仓 `scripts/check-all.js` 自动枚举全仓 `.js` 语法检查 + CI 严格门禁 + `.gitignore`/`.dockerignore` 对齐；新增 `SECURITY.md`、`CONTRIBUTING.md`、GitHub Issue/PR 模板与 `test/v22-architecture-and-guards.test.js`。

---

## [2.1.1] - 2027-01-03

### 生产级出站全生命周期加固、配置原子提交与零盲区封口
- **彻底封堵生产态 TTS / PC 联动 / 封面代理出站盲区**：
  - 修复 `src/tts-router.js` 中 `synthesizeWithFallback` 默认参数误传 `fetch` 导致生产链路绕过 `pinnedFetch` 与 DNS 校验的问题（改为 `fetchImpl = null` 默认走连接级 IP Pinning）；
  - `src/pc-wake.js`、`src/pc-dock.js`（`probePcAiService` / `proxyPcJson`）与 `/api/media/cover` 全面接入 `pinnedFetch`，媒体封面代理新增严格 `image/(png|jpeg|webp|gif)` 白名单、4MB 字节上限与 `X-Content-Type-Options: nosniff`；`assistant.js` 目录拉取补齐 `redirect: 'error'` 并对齐 `DeskCore/2.1` UA；
  - `src/security.js`（双仓共享）补充拦截 AWS IPv6 IMDS (`fd00:ec2::254`)。
- **`src/outbound-fetch.js` 全生命周期资源与超时加固**：
  - 单一总截止计时器贯通 DNS 解析、响应头与完整正文/SSE 读取阶段（仅在 `end`/`close`/`error` 清理，慢速滴漏响应按时熔断）；
  - 显式设置 `agent: false` 禁用全局连接池复用、对外暴露 `destroy()`，在 Webhook / TTS 异常分支 / 小组件错误分支 / PC 探测中主动销毁未消费响应，根治长驻平板套接字泄漏；
  - 为 `r.body` Web Stream 补齐 `PassThrough` 字节计数上限与 `consumed` 锁，修复 `readSseTextStream` 异常退出 `reader.cancel()` 与空 SSE 误落入 `r.json()`；修正 IPv4-mapped IPv6 DNS 记录的 `family` 判定并保留多记录 `addresses` 供 Node Happy Eyeballs 复用。
- **配置守卫零绕过与原子提交**：
  - `src/routes/config-routes.js` 统一使用严格非空明文密钥判定（彻底封死纯空白字符串或非字符串绕过防密钥外泄守卫），将 `pcNode.wakeServiceUrl` 纳入防改址窃密守卫并对 `pcNode.computeUrl` 启用 URL 校验；
  - `POST /api/core/config` 改为先全量校验再原子提交，消除校验失败时的内存半提交污染，并在开启 `lifeMemory`/`miHealth` 拓展时同步拉取 PC 数据；
  - `getSensorToken()` 正确识别 `off/none/false/0` 关闭语义，`scripts/doctor.js` 在 `--json` 报告中暴露 `configCorrupt` 与 `sensorTokenEnabled`。

---

## [2.1.0] - 2027-01-03

### 架构拆层与连接级 DNS IP Pinning 纵深防御
- **连接级 DNS IP Pinning 安全出站引擎 (`src/outbound-fetch.js`)**：
  - 零 npm 第三方依赖（纯 Node.js 原生 `http`/`https`/`dns`/`net`），统一接管 OpenAI TTS（`src/tts-router.js`）、云端/本地 AI 调用（`assistant.js`）、自定义 Webhook 宏（`src/routes/action-routes.js`）与 JSON 数据小组件（`src/widgets.js`）；
  - 全量校验 DNS 解析返回的全部 A/AAAA 记录且**解析异常严格 Fail-Closed**，随后通过自定义 `lookup` 回调将实际 TCP/TLS 建连固定到已校验通过的 `{ address, family }`（保留原始 `Host` 与 HTTPS TLS SNI），彻底消除 DNS Rebinding TOCTOU 窗口；同步阻断一切 3xx 跳转并强制流式字节上限。
- **`server.js` 分域路由模块化拆分（2,507 行 → ~1,380 行轻量外壳 + 4 个高内聚路由模块）**：
  - 拆分为 `src/routes/config-routes.js`（内置单点 `guardBaseUrlSecretChange` 统一封死 `pcNode`/`aiRouter`/`tts`/`/api/ai/test` 的两段式改址窃密）、`src/routes/voice-routes.js`、`src/routes/data-routes.js`、`src/routes/action-routes.js`；
  - 全部新增路由与出站模块纳入 `npm run check` 语法门禁。
- **运维可观测与持久外设隔离**：
  - `DESK_SENSOR_TOKEN` 支持 `data/sensor-token` 持久化文件与环境变量双来源；
  - `/api/health` 新增 `configCorrupt` 与 `sensorTokenEnabled` 状态字段，`scripts/doctor.js` 在检测到配置损坏备份时主动告警提示。

---

## [2.0.1] - 2027-01-03

### 终审精细封口：配置防窃取一致性、DNS 解析层 SSRF、外设最小权限与冷启动零堵点
- **安全与可靠性闭环**：
  - `POST /api/core/config` 与 `POST /api/tts/config` 统一补齐与 `/api/ai/test` 一致的防密钥外泄与 URL 校验不变量（修改 `pcNode.baseUrl` / `cloudApiBase` / `opencodeGoBaseUrl` / `tts.openaiBaseUrl` 未显式提供新密钥或清除旧密钥时拒绝 `400` + 审计）；
  - 新增可选低权限外设口令 `DESK_SENSOR_TOKEN`（仅放行 `POST /api/sensor/report`，彻底隔离 ESP32 与状态读取/审批权限）；收紧无口令模式下非回环端获取 `browserNonce`/`voiceNonce` 与高风险审批边界；
  - `src/voice-bus.js` 严格禁止外部客户端在活跃提问期间或以 `state: 'asking'` 覆写 `ask` 元数据（一律返回 `409 Conflict`）；
  - `src/security.js`（双仓共享）与 `src/tts-router.js` 统一域名尾点归一化、IPv4-mapped IPv6 解码、`fe80::/10` 链路本地拦截与出站 DNS 解析校验（阻断 `*.nip.io` / `metadata.google.internal.` 绕过），并在 `assistant.js`、Webhook 与 `src/widgets.js` 统一启用 `redirect: 'error'`；
  - `src/config.js` 的 `loadConfig()` 在配置文件损坏时先备份 `.corrupt.<ts>.bak` 且绝不覆盖原文件，避免误丢已存 API Key；统一 `normalizeAiRouter` 默认值与空云端配置提示。
- **开箱体验与跨端细节修复**：
  - 修复新装 `pcNode.enabled: false` 在网页端保存 PC 地址后未自动激活的问题；修复启动终端二维码调用不存在的 `qr.toTerminal` 导致静默空白的问题，并为 Docker 桥接模式补齐口令指引与宿主机 401/200 冒烟验证；
  - 提升 `.ask-approval-card`（`z-index: 985`）与 `.audio-unlock-banner`（`990`）层级防弹窗遮挡，将 `.qs-banner` 移至顶栏下方防压住底部座舱；清理 `public/app.js` `confirmLock()` 残留演示代码并补齐 URL 宏校验；
  - 修复 `VoiceWakeService.getTtsProvider()` 与 `MainActivity` 调语速时覆写网页端 `openai` TTS 的问题；优化 ESP32 固件按 `Content-Length` 提前结束读流消除 400ms keep-alive 空等。

---

## [2.0.0] - 2027-01-03

### 安全边界彻底封口、跨端契约锁死与 3 分钟开源冷启动体验
- **零 P0 能力令牌与跨端声纹契约加固**：
  - 修复 Android `VoiceprintStore.MatchResult.toJson()` 缺失 `isOwner` 字段与服务端未走 `sanitizeSpeakerByOrigin()` 导致的真实主人 403 / 伪造绕过风险；引入按角色隔离的一次性能力令牌（`browserNonce` 仅给 `role=ui` SSE 与已认证 `/api/status`，`voiceNonce` 仅给 `role=voice` SSE），阻断局域网或受陷 ESP32 伪造浏览器/语音审批回复；
  - 根治启用全局口令后 `knownEnrolledCount` 静默归零漏洞，并在 `enqueueVoiceAsk` 时快照 `voiceprintPolicy` 与 `knownEnrolledCount`；`/api/voice/ask/reply` 补齐 `voice` 拓展开关守卫，`/api/voice/config` 禁止非本机节点改写 `knownEnrolledCount`；
  - `/api/voice/state` 与 `demo-voice` 在存在活跃审批时返回 `409 Conflict` 保护状态机不被客户端冲回 `idle`，Android `VoiceWakeService` 移除答复后盲发 `idle` 并将 `splitSentencesForTts` / `cosineSimilarity` 统一收拢至 `DeskVoiceProtocol`；
  - `/api/ai/test` 拦截自定义 BaseURL 窃取已存明文 API Key（返回 `400` + 审计落盘）及云元数据/本机回环 SSRF；`tts-router.js` 封锁 3xx 跳转、强制 `audio/*` 与 8MB 流式上限、拦截 IPv4-mapped IPv6 元数据及 `selfPort` 自递归，`/api/tts/synthesize` 下发 `X-Content-Type-Options: nosniff`；
  - 根除 `public/app.js`（同步双仓 `desk-hub`）、`public/core-addon.js` 与双仓 `/qr` 页面的全部动态插值内联 `onclick` DOM XSS 风险。
- **开源 3 分钟冷启动体验与端到端 CI 验证**：
  - 新增非阻塞 3 步新手上手向导（一键解锁浏览器语音 → 复制当前域名 MCP JSON → 试驾真实审批卡）、浏览器 Autoplay 拦截轻量解锁条 + Web Speech API 离线回退朗读，以及设置页 OpenAI 兼容 TTS 完整配置表单（Android 端同步保留 `openai` 选项）；
  - 全新安装默认关闭未配置 PC 节点 (`pcNode.enabled: false`) 与 `cloud` AI 默认路由，`doctor.js` 对齐 Node `>= 20` 并将未启用 PC 联动判定为 `PASS (可选)`；
  - `docker-compose.yml` 切换为 Docker 命名卷（根治 Linux 挂载权限 `EACCES`）、支持 `DESK_CORE_PUBLIC_HOST` 宿主机扫码地址并启用 `cap_drop: [ALL]` 与 `no-new-privileges`；CI 新增 `docker-verify` 全容器冒烟门禁，`android-apk.yml` 在正式 Tag 发布时强校验固定发布签名 Secrets；
  - `boot-termux.sh`/`start-termux.sh`/`stop-termux.sh` 自动推导目录并捕获信号同步停止子进程；ESP32 固件改为 512B 有界读取响应体并缩短 `pendingAsk.askId` 绑定窗口至 5s。

---

## [1.8.0] - 2027-01-02

### 核心架构升级：协议零倒置、具身审批驾驶舱、TTS 热备与开源 3 分钟部署
- **单点语音总线与状态机 (`src/voice-bus.js`)**：
  - 将 SSE 客户端池、角色配额、`ui-cmd` 16 槽环形重放队列（支持 `?sinceCmd=`）、独立 `state: 'asking'` 状态与 `pendingVoiceAsks` 串行队列收拢至单点模块；
  - `settlePendingVoiceAsk` 严格按「清理 → 写审计 → 先广播 `ask-settled` → `resolve` → 激活下一题 / 回 `idle`」执行，彻底消除多题队列时序倒置及 `timeout` / `no_voice_client` / `caller_disconnected` 三条漏发路径。
- **具身 AI 审批驾驶舱 & L1 纯浏览器零门槛闭环**：
  - 平板/浏览器端订阅 `ask` / `ask-settled` / `speak`，新增零 `blur` 琥珀色审批浮卡（支持 `confirm` 触摸批准/拒绝、`open` 文本回复、GPU `scaleX` 倒计时条、刷新自动恢复 `activeAsk`），在无 Android APK 的 L1 模式下支持浏览器端认证拉取音频直接播报与触摸审批；
  - 新增 `riskLevel: "low" | "high"` 风险分级（高风险禁止裸旋钮一键批准，且语音回复强制校验 `voiceprintPolicy`）与环形 JSONL 审计账本（`src/audit-log.js`、`GET /api/audit-log` 及面板查看）。
- **OpenAI-compatible TTS 二级容灾 (`src/tts-router.js`)**：
  - 支持接入标准 `/v1/audio/speech`（兼容 PC 本地 Kokoro / CosyVoice / FishSpeech 或云端 TTS），作为首选或 Edge TTS 失效时的热备兜底，彻底消灭 Web 端 502 静音单点。
- **多端闭环、CI 门禁与开源一键部署**：
  - Android 端抽出零依赖纯逻辑 `DeskVoiceProtocol.kt` 与 JUnit 单元测试；`VoiceWakeService.kt` 串行化试听播放、消费 `ui-cmd` 亮屏、按 `activeExtAskId` 精准打断、SSE 在线时跳过冗余 200ms 轮询并统一请求头 `X-DeskCore-Token`；
  - `.github/workflows/ci.yml` 新增 `android-verify`（每次 push/PR 真编 Release Kotlin + 跑 JUnit 单测）；`android-apk.yml` 改用 `apksigner verify --print-certs` 强制校验 v2/v3 证书并 `if: always()` 清理临时 keystore；
  - ESP32-S3 固件升级为双核安全 `portMUX_TYPE`、按钮优先级暂存保护、解析回传 `pendingAsk.askId`、板载 `RGB_BUILTIN` 状态灯与连续重连 `WiFi.begin()` 兜底；
  - 新增 `Dockerfile`、`docker-compose.yml`、Termux 崩溃退避 watchdog + 2MB 日志轮转，新装默认面保持干净（`esp32`/`miHealth`/`lifeMemory` 默认关闭，存量配置不受影响），Node `engines` 升至 `>=20.0.0`。

---

## [1.7.0] - 2026-12-29

### 🏗️ 模块化架构重构：极简核心底座 + 统一「🧩 拓展中心」（`⚙️ 设置 → 🧩 拓展`）
- **核心底座与可选拓展彻底解耦**：
  - **核心自带**：StandBy 三套表盘、天气/护屏、24h 通知中心 & 验证码、便签、番茄钟、定时提醒、自定义 JSON 小组件、快捷宏与主力 PC 算力坞（WOL）。
  - **左侧中枢弹窗 (`#modalCore`) 深度瘦身**：精简为干净一屏的「节点状态 + PC 算力坞/WOL 参数 + 通知接口」，附带「🧩 拓展中心」直达入口，彻底告别超长混杂表单。
  - **右上角 `⚙️ 设置中心` 新增「🧩 拓展」主分页（双仓同源 `Desk Hub v4.2.0`）**：采用卡片式列表 + 纯 GPU 滑动开关 + 独立二级配置子页，统一收纳 4 大可选拓展：
    1. **🎙️ AI 语音助手（小七 · Desk Voice）**：AI 模型路由、16 套 Edge 音色、声纹权限、连续追问/媒体暂避/多轮记忆与指令测试；
    2. **🌡️ ESP32-S3 硬件外设**：毫米波雷达落座亮屏/离座护屏联动与在线节点状态；
    3. **⌚ 小米手环健康（Mi Health Pro）**：内置 4 格实时 KPI 卡片（步数 / 睡眠 / 心率 / 血氧归档）与 24h 离线同步；
    4. **📚 Muse 共享生活记忆（DeskMemory）**：双向同步状态与手动同步。
- **前后端联动“真·模块开关”（`GET/POST /api/extensions`）**：
  - 关闭 **AI 语音助手** 时，后端自动拦截 `/api/assistant/command`、`/api/voice/state`、`/api/tts/synthesize` 与 `voiceDuck`，定时提醒仅弹视觉卡片不再触发语音播报，前端浮窗与四边流光一并彻底静默；
  - 关闭 **ESP32 / 小米手环 / Muse 共享记忆** 时，对应轮询、雷达联动与小七 Prompt 注入同步停用，省电省 Token 且保留已有本地数据不丢失。

---

## [1.6.2] - 2026-12-29

### ✨ 新增小米手环健康数据 24h 离线缓存与小七语音健康问答 (`src/mi-health.js`)
- **24h 穿戴健康离线缓存（联动 `Desk Hub v4.1.0` + `Mi Health Pro`）**：
  - 主力电脑在线运行 `Mi Health Pro`（仅监听本机回环 `:8000`，零额外局域网端口暴露）时，`Desk Hub` 自动桥接小米手环步数、心率/静息心率、睡眠分期与评分、血氧、压力与近 7 日趋势，同步推送给平板 `Desk Core` 并原子持久化至本地 `data/mi-health.json`（电脑关机后 24h 仍可读，绝不被空值/离线态覆盖）。
  - 同时自动生成 `Documents\DeskMemory\health.md` 与电脑 Muse 共享；并将 `life-memory.js` 上下文预算由 `3200` 扩充至 `4600` 字，避免多份记忆文件截断。
- **小七语音健康问答 & 中枢管理面板联动**：
  - `assistant.js` 自动注入主人穿戴健康离线摘要，支持直接语音问小七「我今天走了多少步」「昨晚睡了多久 / 深睡多长」「最近心率怎么样」；
  - 新增 `GET /api/mi-health`、`POST /api/mi-health/sync` 接口与中枢弹窗 `⌚ 小米手环健康数据缓存` 实时状态行与一键同步按钮，并补齐双仓自动化单元测试。

---

## [1.6.1] - 2026-12-28

### 🐛 彻底修复唤醒词（如 “Gemini” / “小七小七”）命中后“还没说话就立刻结束检测” Bug (`Desk Voice v1.6.1` · `versionCode 9`)
- **定位并修复 `enrollCancel` 粘滞状态污染 (`VoiceWakeService.kt`)**：
  - 此前触发任意一次语音打断（点击悬浮窗 `⏹ 退出` / App 停止 / 通知栏打断）时，`triggerInterrupt()` 会无条件同时置位 `interruptRequested = true` 与 `enrollCancel = true`；但后续再次唤醒时仅清除了 `interruptRequested`，未清除 `enrollCancel`，导致 `drainWarmupFrames()`、`recordCommandWithVoiceprintGuard()` 与 `recordCommandWithVad()` 在开麦瞬间（~26ms）直接秒退返回空音频，且直到重启 App 才恢复。
  - **三层根治**：
    1. `triggerInterrupt()` 改为仅在真正处于声纹录入/强化/校准阶段（`if (enrolling)`）才置位 `enrollCancel`；
    2. `startLoop()`、定时提醒触发与唤醒词命中入口均同时重置 `interruptRequested.set(false)` 与 `enrollCancel.set(false)`；
    3. 正常指令拾音（`recordCommandWithVoiceprintGuard`）彻底与 `enrollCancel` 解耦；`drainWarmupFrames` 与 `recordCommandWithVad` 默认 `checkEnrollCancel = false`，仅录入/强化/校准流程显式传入 `checkEnrollCancel = true`。
- **双端版本号统一与回归测试守护**：
  - 将 `Desk Core` 服务端与 `Desk Voice` 安卓客户端统一对齐至 **`v1.6.1`**（`versionCode = 9`），并在单元测试中新增双端版本号强一致校验与 `VoiceWakeService.kt` 防 `enrollCancel` 污染静态回归守卫（38/38 全绿）。

---

## [1.6.0] - 2026-12-28

### ✨ 无边界 Apple StandBy 硬件美学全面重构 (Synced with Desk Hub v4.0.0)
- **彻底去框化的黑曜石悬浮画布**：移除顶栏和中央主时钟的厚重旧式圆角外框与强反光边，改用极简无边界暗夜黑曜石画布 + 轻盈胶囊悬浮控件，PC 离线自治 WOL 座舱同步升级为胶囊高光按钮与精简仪器仪表风格。
- **内置三套可一键切换的高辨识度硬件表盘（`clockFace`: `minimal` / `flip` / `analog`）**：
  - **极简大字 (`minimal`)**：`11.2rem` 粗细反差（`800` 小时 / `300` 分钟）立体排版 + 分钟跳变丝滑翻滚 + 悬浮秒数胶囊；
  - **3D 机械翻页时钟 (`flip`)**：实体中缝 + 金属侧铰链 + 纯 GPU 3D `perspective rotateX` 翻页动画；
  - **Braun / StandBy 极简指针双栏 (`analog`)**：60 刻度纯 SVG 精密模拟表盘 + 暖琥珀秒针 + 右侧大号日期/农历/天气信息栏（竖屏自动优雅堆叠）。
  - 轻点主时钟、点击底部微光指示条、按键盘 `C` 键或在设置中心均可秒切并持久化（`src/config-schema.js` 双仓同源支持）。
- **全视口黑胶沉浸听歌舞台 & 舒展底部座舱**：
  - `24×24` 离屏微缩色彩氛围引擎升级为全视口级高饱和（`1.68×`）柔光晕染（依旧 **0 `backdrop-filter`、0 CSS `filter: blur()`**）；
  - 播放时唱片盒右侧自动滑出微旋实体黑胶唱片并激活 4 柱 GPU 声波律动（待机与时钟模式下彻底卸载 0 耗电）；底部播放器精简为三键圆心聚焦布局，彻底告别歌名截断。

---

## [1.5.0] - 2026-12-28

### ✨ 工业级 UI 质感、丝滑动效与极限低功耗升级 (UI, Motion & GPU Craftsmanship)
- **零请求内联单色线性 SVG 矢量图标体系 (`public/index.html`, `public/style.css`, `public/app.js`)**：
  - 顶栏交互组、媒体播控、黑胶唱片占位符、抽屉分页、弹窗关闭键及独立自治座舱（芯片徽标 + WOL 闪电图标）全面由系统彩色 Emoji 升级为 `stroke="currentColor"` 单色线性矢量图标（同时写入 `href` 与 `xlink:href` 兼容 Android 8+ 旧版 WebView），彻底消除旧安卓平板彩色 Emoji 廉价感与跨系统基线偏移。
- **顶栏视觉层级减重 & 巨型时钟陶瓷明度微雕**：
  - 顶栏中部只读服务状态（`副屏` / `Sunshine` / `RDP`）去除独立厚边框与投影，收敛为轻量微光指示簇，与右侧立体交互按钮和左侧中枢状态胶囊形成清晰层级；
  - 巨型主时钟支持 5 套主题自适应纵向明度微渐变（`--clock-grad`）+ 独立背光阴影层（零 `text-shadow` 透色混浊）+ 冒号 `-0.072em` 光学垂直居中，每分钟仅静态更新一次。
- **全量进度条纯 GPU `transform: scaleX()` 合成 & 专辑封面 `24×24` 离屏柔光（零 CSS `filter: blur`）**：
  - 听歌进度条、番茄钟、主机硬件条以及 **PC 离线独立自治 4 格仪表（`core-addon.js`）** 全部由 `.style.width` 升级为带记忆去重的 `setBarProgress` (`transform: scaleX`)，听歌与轮询期间 **零 Layout、零 Paint**；
  - 彻底移除 `.hero-music-bg` 与 `.np-ambient` 的大面积 CSS `filter: blur(22px/14px)`，改为切歌时一次性在 `24×24` 离屏 `<canvas>` 烘焙柔化高饱和色彩纹理并交由 GPU 双线性采样放大，显存占用降至 ~1/50。
- **「大时钟 ↔ 沉浸听歌舞台」交叉缩放过渡 & 全弹窗双向弹性动效统一**：
  - 主舞台切换由 `display: none` 硬切升级为 `opacity + scale` 空间交叉过渡；基础样式表统一接管全部 5 个弹窗（含中枢节点管理弹窗 `#modalCore`）的打开与关闭双向 GPU 阻尼弹性过渡，并在单元测试中新增零 CSS `blur`、零 `.style.width` 与 SVG `<symbol>` 引用闭合红线校验（36/36 全绿）。

---

## [1.4.0] - 2026-12-28

### ✨ 新增功能与架构升级 (Added)
- **零协议改动「流式 LLM + 服务端首句 TTS 内存预热」引擎 (`assistant.js`, `edge-tts.js`)**：
  - OpenAI 兼容 / OpenCode Go (`chat-completions` / Anthropic `messages` / OpenAI `responses`) 全面升级为 SSE 流式接收（遇非流式网关自动无感回退）；
  - 服务端在流式吐字过程中实时使用与安卓端 100% 算法对齐的 `splitSentencesForTts` 检测前序自然句闭合，**首句刚生成完立即后台异步触发 `synthesizeEdgeTts` 预热进 48 槽内存 LRU 缓存**（单句缓存上限扩至 120 字）——当完整回复返回给 `Desk Voice` 请求音频时，首句直接 `<5ms` 内存命中秒出 MP3，端到端开口延迟大幅降低。
- **ESP32-S3 + LD2410 毫米波雷达开源固件套件 & 桌前存在感知联动 (`hardware/esp32-desk-sensor/`)**：
  - 提供零第三方库依赖的 Arduino 直刷固件 (`esp32_desk_sensor.ino`) 与 ESPHome 配置 (`esphome-desk-sensor.yaml`)，支持 `LD2410` 静态人体存在检测 + 可选 `SHT30` 温湿度 / `BH1750` 光照；
  - 服务端新增 `sensorAutomation` 联动并经 SSE `event: ui-cmd` 毫秒级直推前端：主人落座 (`presence: true`) 自动唤醒平板退出屏保，离座超时可自动进入防残影护屏屏保，中枢管理弹窗支持可视化配置。
- **24h 自定义 JSON 数据小组件 (`GET /api/widgets`, `customWidgets`)**：
  - 与 `Desk Hub v3.8.0` 同源支持最多 4 个服务端防跨域缓存 JSON 指标卡片（点路径安全提取、免疫原型链污染、内置 SSRF 防护），主力电脑关机时平板仍可 24h 独立刷新展示。
- **GitHub Actions 自动打包发布 Android Release APK (`.github/workflows/android-apk.yml`)**：
  - 支持手动 `workflow_dispatch` 或推送 `v*` 版本 Tag 时自动缓存并拉取 Sherpa-ONNX 2.0.4 与全部 6 套离线模型，编译产出 `DeskVoice-arm64-release.apk` 并自动挂载到 GitHub Release Assets。
- **双仓零构建同源校验机制 (`scripts/sync-shared-ui.js`)**：
  - 统一 `Desk Hub` 与 `Desk Core` 的 9 个共享前端与基础安全模块，`npm test` 自动执行 SHA-256 一致性与 HTML 唯一 DOM ID 校验，彻底消除双仓复制漂移。

### 🛡️ 安全加固与关键 Bug 修复 (Fixed & Hardened)
- **全链路 `DESK_CORE_TOKEN` / `DESK_HUB_TOKEN` 鉴权闭环 (`Desk Core` + `Desk Voice v1.4.0`)**：
  - 安卓 `Desk Voice` (`versionCode 8`) 底部新增 `DESK_CORE_TOKEN` 密码配置框与即时重连 (`ACTION_RECONNECT_CORE`)，所有 HTTP `GET`/`POST` 与 SSE 流均自动携带 `X-DeskHub-Token`，同时修复 `HttpURLConnection.errorStream == null` 空指针风险与 `401` 明确语音/日志提醒；
  - 修复 `GET /api/life-memory`、`POST /api/voice/duck`、`GET /api/voice/stream` 在开启口令时未做鉴权的盲区；网页端 SSE 自动携带本地口令并在修改口令时热重连；中枢弹窗补齐主力机 `pcNode.token` 脱敏配置与一键清除。
- **声纹来源可信度防伪造 & 间接 Prompt Injection 纵深防御 (`src/ai/actions.js`)**：
  - 新增 `sanitizeSpeakerByOrigin` + 本机 `knownEnrolledCount` 持久化记忆：未开启全局口令时，非本机回环 (`127.0.0.1`) 的局域网请求无法通过伪造 `speaker.isOwner` 或省略 `speaker` 字段绕过已录入声纹保护；
  - 外部通知上下文采用 `<untrusted_notifications>` 隔离清洗，并新增 `verifyHighRiskActionIntent` 用户原句意图交叉守卫，阻断纯查询语境（如“念一下最新通知”）下被恶意通知文本诱导吐出的高危控机标签（`open-url` / `lock-pc` / `wol` / `clear-notify` 等）。
- **修复前端两处隐藏 Bug**：
  - 修复 `uiCommand` 因初始 `lastHandledUiCmdId === 0` 导致开机后首条语音番茄钟指令被静默吞掉的问题；
  - 修复 `APP_VERSION` 静态常量不一致导致每次新开标签页首屏强制二次 `location.reload()` 的问题，以及服务胶囊显示/隐藏布尔值归一化不匹配和 HTML 重复 `id` 问题。
- **极端运行时防护**：全量配置文件改用原子写入 (`writeJsonAtomicSync`)、多包 UTF-8 安全请求体读取与 `413` 限流、顶层 HTTP 防崩溃护盾、兄弟目录前缀穿越拦截、WOL 已关闭 UDP Socket 延迟回调防崩，以及抗系统代理漂移天气定位；单元测试扩展至 36 项。

---

## [1.3.3] - 2026-12-27

### 🐛 语音打断与声画同步修复 (Fixed)
- **修复回复文字浮窗与播报声音消失不同步**：
  - 将 `server.js` `speaking` 状态的异常兜底超时从 14 秒放宽至 95 秒，杜绝播报课表等长回复时中途提前藏窗；
  - 短回复真实播报完成后将延迟收窗从 `1000ms` 缩短至 `120ms`，让文字浮窗与语音结束精准同频退场。
- **彻底修复点击「⏹ 退出」后仍继续朗读且播完又弹出追问窗口**：
  - `Desk Voice` 的 SSE 通道新增 35 秒读超时与服务端 15 秒心跳自动重连，避免中枢热重启后出现半开僵死连接；
  - 新增 **SSE 秒推 + 播报期 `200ms` `cancelSeq` 实时校对 + `X-Voice-Cancel-Seq` 响应头** 三重取消保险，哪怕 SSE 瞬断也能在 `≤200ms` 内掐断播报并彻底跳过后续追问窗口；
  - 修复 `VoiceEngine.kt` `MediaPlayer` 准备/播放期的线程锁竞态，`stopSpeaking()` 立即置零音量、停播并唤醒 `CountDownLatch`；
  - 网页前端「⏹ 退出」按钮增大触控区并增加 3.2 秒防轮询回弹保护窗与 `event: cancel` 同步监听。

---

## [1.3.2] - 2026-12-27

### ✨ 新增功能 (Added)
- **与电脑 Muse 双向互联（共享生活记忆库 `DeskMemory` + Muse 动态沉淀 + 语音唤起）**：
  - 新增 `src/life-memory.js` 与 `Desk Hub v3.7.0` 联动：自动按变更指纹增量同步电脑 `Documents\DeskMemory\*.md`（课表、习惯、备忘）并持久化缓存至平板本地，**电脑关机也能 24h 问小七课表与安排**。
  - 支持双向离线回写队列：对小七说「帮我记一下 XXX」立即写入平板本地记忆与便签，电脑在线时秒同步回 `DeskMemory\memo.md` 供 Muse 读取，电脑关机时自动排队待开机补写。
  - 自动沉淀最近 15 条来自 Muse 的 Windows 推送动态注入小七上下文，并新增受主人声纹保护的「打开 Muse」（`hatch:` 协议）语音快捷启动。
  - 中枢管理弹窗新增共享记忆状态行与「🔄 立即同步」按钮，新增 `GET /api/life-memory`、`POST /api/life-memory/sync`、`POST /api/life-memory/memo` 接口。
- **多原型离线声纹库 + 「💪 强化追加训练」+ 防漂移自进化学习 (`Desk Voice v1.3.2`)**：
  - [VoiceprintStore.kt](android-voice/app/src/main/java/com/deskcore/voice/VoiceprintStore.kt) 由单向量中心升级为 **多原型声纹库**（原始手动锚点中心 + 最多 12 条手动/强化原型 + 最多 8 条自进化原型），无损向后兼容旧版 `voiceprints.json`；采用 `0.50 × 最佳场景原型 + 0.25 × Top-2 均值 + 0.25 × 综合中心` 融合打分（骁龙 660 单次 `<0.05ms`），显著改善靠后远距、夜间轻声、早晚音色变化时的识别率。
  - 每个已录入声纹行新增 **「💪 强化」** 按钮：不覆盖旧声纹，引导补录「靠后自然 / 夜间轻声 / 干脆快语速」3 种场景，每句入库前均做锚点一致性校验（`<42%` 自动拒收防噪音污染）。
  - 新增 **「🧬 越用越准」防漂移在线自学习**（默认开启，可随时开关与一键「清自学」重置）：日常语音净时长 ≥ `1.2s`、背景纯净、与原始手动锚点匹配 ≥ `70%` 且覆盖新场景（`<90%`）时自动吸收，每日上限 3 条，原始手动锚点永不被覆盖。

---

## [1.3.1] - 2026-12-27

### ✨ 新增能力 (Added)
- **语音安全拉起电脑网页、站内搜索、白名单应用与自定义快捷宏**：
  - 配合 `Desk Hub v3.6.2+` 的无依赖 `explorer.exe` 启动接收器，支持在平板直接语音说「打开 B 站」「去 B 站搜一下 XXX」「百度搜 XXX」「打开计算器 / 任务管理器 / Steam / VS Code」「截个图」或直接喊出你配置的自定义快捷宏名称，`<50ms` 快车道或 AI 车道安全在电脑端打开；全部纳入主人声纹权限保护（`tiered` / `strict` 策略下访客不可触发）。

### 🐛 体验修复 (Fixed)
- **彻底修复“唤醒词命中后还没开口说指令就早退”的问题 (`VoiceWakeService.kt`)**：
  - 播放唤醒提示音 / 追问提示音后新增 **160ms / 110ms 声学回振等待**，并在重开麦克风瞬间主动丢弃前 4~6 帧硬件瞬态与提示音尾波（`drainWarmupFrames`），杜绝提示音回声误触发 Silero VAD。
  - 新增 **连续语音帧门限（≥5 帧 / ~160ms）+ 384ms 预缓冲**：单帧噪声/点击不再错误锁定“已开始说话”并触发提前静音截断。
  - 修复纯净听写模式下 `<0.6s` 短片段跳过声纹校验直接退出的漏洞：背景音乐、外放视频或短促噪声若未命中已录入声纹，会静默丢弃并重置 VAD，继续在充裕的 **6.8s** 聆听窗口内安心等待主人开口；自然停顿容忍度提升至 `1.25s~1.30s`。
- **彻底解决“唤醒语音助手中断电脑音乐播放”的问题**：
  - `autoDuckPcMedia`（唤醒自动暂停电脑媒体）默认改为 **关闭**（保持当前音乐/视频流畅播放；有需要时可在网页中枢或平板 App 一键按需开启）。
  - 重构 `src/voice-duck.js` 串行化状态机与 `Desk Voice` 单线程 `duckExecutor`：杜绝 `begin` / `end` 并发竞态与 Windows SMTC 轮询同步延迟导致音乐停住不恢复的问题。
- **修复 `sanitizeForSpeech` 在动作标签换行后残留尾逗号的问题**。

### 🏗️ 工程架构加固与自动化 CI (Refactor & CI)
- **后端按职责模块化拆分 (`src/`)**：将 `server.js` 与 `assistant.js` 的核心子系统清晰拆分为 `src/config.js`、`src/reminders.js`、`src/voice-duck.js`、`src/pc-dock.js`、`src/ai/actions.js`、`src/ai/memory.js`，保持零第三方依赖与 100% HTTP 接口兼容。
- **固化零依赖自动化测试 (`npm test` / `node --test`)**：新增 `test/` 套件（26 项用例），覆盖中文提醒解析与持久化、Track 1 语音路由与声纹权限、Auto-Ducking 防竞态与 SMTC 补偿、IP 白名单及源码敏感凭证防泄漏扫描。
- **新增 GitHub Actions CI (`.github/workflows/ci.yml`)**：每次 push / PR 自动在 Node 20 & 22 下执行全量语法检查与单元测试。

---

## [1.3.0] - 2026-12-27

### ✨ 新增功能 (Added)
- **短时多轮对话记忆 + 免唤醒连续追问**：
  - `assistant.js` 新增 **3 分钟滑动短时对话记忆**（保留最近 5 轮上下文，自动适配 OpenCode Go / OpenAI Chat Completions / Anthropic Messages / OpenAI Responses / OpenCode CLI 四类接口），支持自然追问上下文；说出「清空记忆 / 重新开始 / 算了 / 退下」自动清记忆，网页端亦可一键查看轮数并清空。
  - `Desk Voice` 新增 **AI 回复后 5 秒免唤醒连续追问窗口**（最多连追 4 轮，可设 4s/5s/7s 或关闭，平板 App 与网页中枢双向同步）：播报结束后自动轻响提示音并进入轻听，继续开口无需再喊唤醒词，无新语音自动安静退回待机。
- **Edge 24kHz 神经语音分句流水线播报**：
  - `VoiceWakeService.kt` 新增智能中英切句与 **2 路并行预合成流水线**——长回复按句号/问号/感叹号切句，第 1 句与第 2 句同时发起、首句到达立即开播、后续句在播报间隙后台无缝预取，首字出声延迟大幅缩短；短句（≤28 字）直走单次请求最大化命中缓存；打断瞬间同步中止全部在途 HTTP 连接。
- **唤醒自动暂避电脑媒体（Auto-Ducking）**：
  - 新增 `POST /api/voice/duck` 接口：唤醒命中瞬间，若 PC 算力坞在线且 Windows SMTC 正在播放音视频，立即自动暂停电脑媒体，待整轮对话（含连续追问）结束或打断后二次校验状态并自动恢复。
  - 智能防冲突处理：语音下达「暂停音乐 / 停止播放」时自动取消本次恢复；语音下达「继续播放」时立刻恢复并解除暂避。
- **24h 持久化自然语言定时提醒 / 闹钟**：
  - 新增 `data/reminders.json` 持久化调度器与每秒精确轮询；快车道 + AI 车道双支持中文口语相对/绝对时间解析（如「15 分钟后提醒我拿外卖」「30 秒后测试提醒」「晚上 10 点半提醒我睡觉」「明天早上 8 点 15 提醒我开会」），支持语音查询与按关键词/全部取消。
  - 到点后自动弹出高亮特效通知卡片，并通过 SSE `event: reminder` 实时唤醒 `Desk Voice` 响三连铃音 + 24kHz 自然语音播报；控台抽屉新增可视化「⏰ 定时提醒」卡片支持快捷增删与实时倒计时。
- **60 FPS 纯 GPU 丝滑微动效升级**：
  - 语音流光与悬浮 HUD 扩展至 **5 态丝滑过渡**（冰蓝聆听 / 青紫连续追问 + 底部 GPU `scaleX` 激光倒计时进度条 / 紫金思考扫光 / 翡翠播报 / 琥珀金闹钟到点态），台词与回复切换带柔滑浮现动画。
  - 定时提醒条目支持弹性滑入（`remSlideIn`）、删除滑出（`rem-exit`）、抽屉打开时微摆铃铛与暖金计数徽章；顶部状态胶囊变形回弹、独立自治 ↔ 算力坞座舱平滑切换、WOL 唤醒能量扫光与弹窗弹性入场全量基于 `transform` / `opacity` 合成层，全面支持 `prefers-reduced-motion` 且待机零唤醒。
- **新增 HTTP 接口**：`GET/POST /api/voice/config`、`POST /api/voice/memory/clear`、`POST /api/voice/duck`、`GET/POST /api/reminders`、`POST /api/reminders/delete`。

---

## [1.2.0] - 2026-12-26

### ✨ 新增功能 (Added)
- **微软 Edge 24kHz 自然神经语音引擎 (`edge-tts.js`)**：
  - 零第三方 npm 依赖（仅用 Node.js 内置 `tls` + `crypto`），完整实现最新 `Sec-MS-GEC v2` 鉴权与服务器时间偏差自动校准，免 API Key、无需开电脑即可直连合成自然流畅人声。
  - 内置 **16 套高口碑自然音色**（晓晓、晓伊、云希、云健、云扬、云夏、东北话晓北、陕西话晓妮、台湾腔晓臻/晓雨/云哲、粤语晓曼/云龙、中英双语 Emma/Andrew、日语 Nanami）与 5 档语速调节，支持网页中枢与平板 App 双向同步与试听。
  - 内置 32 条短句 LRU 内存缓存（高频控制反馈二次命中 `<65ms`），断网或异常时自动无感回退至平板本地离线 VITS。
  - 新增 HTTP 接口：`GET /api/tts/voices`、`GET/POST /api/tts/config`、`GET/POST /api/tts/synthesize`。
- **中英双引擎离线唤醒 + 双轨声学校准**：
  - 引入纯英文专用 BPE 模型 `sherpa-onnx-kws-zipformer-gigaspeech-3.3M`（5.2 MB），与中文引擎 `zh-en-3M` 并行运行：中文唤醒词走 `zh-en-3M`，纯英文唤醒词（`Gemini`、`Hey Gemini`、`Jarvis`、`Claude`、`DeepSeek`、`Kimi`、`Hey Siri` 等）走独立英文 BPE 引擎，彻底消除中文四声与英文重音数字的词表竞争；未配置英文词时自动释放英文引擎零开销。
  - 新增 **「🎙️ 校准发音」** 一键双轨声学学习：复用当前 KWS 模型反推用户真实发音音素并回放自测，0 额外模型体积即可适配任意个人口音与自定义名称。
- **「🎙️ 仅听已录入声纹」纯净听写（抗视频/旁人干扰）**：
  - 录制指令阶段启用 **实时 CAM++ 声纹早停**：每 0.45 秒校验最近 1 秒声纹，主人说完后一旦背景视频或旁人接话，约 1.1 秒立即截断停录；若刚唤醒时被背景视频抢话，自动丢弃并继续等待已录入成员开口。
  - 录后执行 **自适应滑动窗口 CAM++ 声纹提纯**（1.0s 滑窗 / 0.32s 步长），仅保留已录入声纹片段送入 Paraformer 识别，并自动尝试开启系统硬件降噪 `NoiseSuppressor`。
  - 声纹录入完成后新增 3 句一致性环境质量检测与低一致性提醒。

### 🔧 修复与优化 (Fixed & Improved)
- **彻底修复「🖥️ 打开中枢」跳转黑屏**：`server.js` 新增浏览器活跃心跳字段 `lastUiSeenAgoSec`，平板已打开中枢时直接通过 `LAUNCHER` Intent 将现有浏览器任务切回前台（绕开 Via 浏览器全屏状态下 `Trampoline` 新建重复标签导致的黑色遮罩 Bug），长按按钮支持强制重新加载地址。
- **修复多词唤醒词标签解析异常**：自动转义 `@label` 中的空格（如 `Hey Gemini`、`Hey Siri`），防止 Sherpa-ONNX 词表解析报错。
- **提升轻声英文起音灵敏度**：能量门限微调至 `0.0035`，并将双引擎 KWS 的 `maxActivePaths` 提升至 `8`。

---

## [1.1.0] - 2026-12-26

### ✨ 新增功能 (Added)
- **双轨 AI 语音大脑 (`assistant.js`)**：
  - **Track 1 本地快车道 (`<50ms`)**：纯离线秒控台式机远程开机（WOL）、切歌/音量、息屏/锁屏、副屏开关、番茄钟、时间/天气/硬件查询、测试推送卡片、自定义通知提醒与本地便签。
  - **Track 2 智能算力路由**：按优先级自动调度 **主机本地 GPU (Ollama)** → **OpenCode Go API Key 直连**（自动适配 `chat-completions` / Anthropic `messages` / OpenAI `responses` 三协议，支持工作区模型目录拉取与连通性测速）→ **本机 Termux OpenCode CLI（免费内置模型）** → **通用 OpenAI 兼容云端 API**。
- **Desk Voice 安卓离线语音伴侣 (`android-voice/`)**：
  - 24 小时低功耗前台麦克风服务（RMS 能量门限 + 512ms 环形预缓冲，安静待机总 CPU 仅 `~0.4%`）。
  - 集成 **3D-Speaker CAM++** 192 维离线声纹引擎：支持机载 3 句引导录入与成员管理，提供 `tiered`（分级权限：高危控机仅认主人）、`strict`（严格仅认主人）、`identify`（仅识别称呼）三种本地安全策略并与网页端双向同步。
  - 毫秒级 SSE 语音状态流（`GET /api/voice/stream`）驱动 **纯 GPU 四边流光呼吸罩 + 7 柱声浪浮窗 HUD**（即使在 15 秒低功耗屏保下也能 `<50ms` 响应唤醒），支持可选自动亮屏。
  - **4 路毫秒级即时打断 & 语音退出**：支持浮窗红色「⏹ 停止」按钮（SSE `event: cancel`）、App/通知栏「⏹ 打断」、电脑 `Esc` 键（`<40ms` 掐断播报与在途 HTTP 请求），以及「算了 / 没事 / 退下 / 取消 / 退出 / 闭嘴」`<10ms` 安静退场。

### 🔧 修复与优化 (Fixed & Improved)
- **消除 Android 16 16KB 兼容弹窗**：改为非调试 Release 签名打包 + `jniLibs.useLegacyPackaging = true`，彻底消除 Android 16 对未压缩 `.so` 的 16KB 兼容警告框。
- **纯 GPU 零重绘动画优化**：通知高亮卡片与语音声浪条全面迁移至 `transform` / `opacity` 合成层。
- **一键部署提速**：`deploy-to-pad.ps1` 自动排除 `android-voice/`，单次同步体积缩至 `~430 KB`（`~3s` 完成热更新）。

---

## [1.0.0] - 2026-12-25

### 🎉 首次开源发布 (Initial Release)
- 零第三方依赖纯 Node.js 24/7 边缘中枢核心（`server.js`、`wol.js`、`qr.js`），支持旧安卓平板（Termux + Termux:Boot 开机自启）、香橙派/树莓派及任意 Linux/Windows 设备。
- **独立自治 + PC 无线算力坞热挂载**：主机休眠时无缝切换独立自治座舱（本地时钟、实时天气、24h 手机通知中心与验证码提取、本地便签、番茄钟、一键 UDP Wake-on-LAN 唤醒）；主机上线后自动热挂载 [Desk Hub](https://github.com/Sansana50/desk-hub) 硬件监控、专辑封面与双向剪贴板。
- 预留 ESP32-S3 温湿度/人体感应上报接口（`POST /api/sensor/report`）与 AI 语音状态总线（`POST /api/voice/state`）。
