# 更新日志 / Changelog

本文档记录 **Desk Core**（边缘桌面中枢壳 + `Desk Voice` 安卓离线语音伴侣）的所有重要版本变更。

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
