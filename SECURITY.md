# Security Policy / 安全策略

## Supported Versions / 支持版本

| Version | Supported |
| :--- | :---: |
| `v2.2.x` | ✅ Active（功能更新 + 安全修复） |
| `v2.1.x` | ⚠️ Security fixes only |
| `< v2.1.0` | ❌ Unsupported |

## Security Model & Boundaries / 安全模型与边界

- **Network Perimeter & Transport Security（网络边界与传输加密）**：
  - Desk Core 仅设计用于回环、受信任私有局域网或 Tailscale（`100.64.0.0/10`）。**切勿将 `8890` 端口直接暴露到公网。**
  - 默认以 HTTP 监听局域网以便旧平板/ESP32 零配置接入；在非完全隔离的家庭/宿舍/办公 Wi-Fi 下，强烈推荐以下任意一种传输加密方式：
    1. **Tailscale WireGuard 加密网段**（`100.64.0.0/10`，零证书配置，开箱即加密）；
    2. **原生 HTTPS TLS**：配置 `DESK_CORE_TLS_CERT=/path/to/fullchain.pem` 与 `DESK_CORE_TLS_KEY=/path/to/privkey.pem`（启动与 `npm run doctor` 均强制校验私钥配对与有效期，可再叠加 `DESK_CORE_REQUIRE_TLS=1` 禁止明文回退）；
    3. **前置 Caddy / Nginx HTTPS 反向代理**（注意代理转发请求带有 `X-Forwarded-For` 时，服务端会自动禁用本机回环免密豁免）。
- **Auth & Least Privilege（鉴权与最小权限）**：
  - 全局管理员口令（`data/auth-token`，`0600`）经单点默认拒绝 Fail-Closed 出口守卫所有 `/api/*`；持有全局管理员口令的已认证设备具备完整管理与审批权限（包括远端浏览器审批），请妥善保管；无口令开放模式下高风险审批仍强制收紧至本机浏览器。前后端双向默认禁用 `?token=` 查询串，全部浏览器与 SSE 长连接均走请求头（`X-DeskCore-Token`）。
  - 写接口启用严格 JSON `Content-Type` 校验（表单/纯文本请求返回 `415 Unsupported Media Type`），并禁用 `GET /api/notify` 写副作用（返回 `405`）。
  - 在多用户共享主机上，建议设置 `DESK_REQUIRE_LOOPBACK_TOKEN=1` 关闭本机回环免密豁免。
  - 专用外设口令（`data/sensor-token`，`X-DeskSensor-Token`）严格限定于 `POST /api/sensor/report`，无状态读取、配置修改或审批权限。
- **Outbound SSRF & Supply Chain Integrity（出站与供应链完整性）**：
  - `src/security.js` 与 `src/outbound-fetch.js` 默认均拒绝回环与私有局域网（`allowLocalhost=false, allowPrivateLan=false`），由调用方按场景显式分权并在连接层执行 DNS 全量校验 + IP Pinning + 禁止 3xx 跳转 + 真网卡自递归拦截：
    - **严格公网（`allowPrivateLan=false`）**：天气/地理编码（`src/core-runtime.js`）、OpenCode Go 远程目录（`src/ai/providers.js`，且限定 `https://opencode.ai` 同域）；
    - **显式授权私网（`allowPrivateLan=true`）**：用户配置的 PC 算力坞（`pc-dock.js` / `pc-wake.js`）、局域网本地 AI/TTS（`tts-router.js` / `providers.js`）、用户显式保存的 Webhook 宏与 JSON 数据小组件（`action-routes.js` / `widgets.js`，默认仍禁回环）。
  - 全部 GitHub Actions 锁定 40 位 Commit SHA 且 `persist-credentials: false`；全部 7 个第三方 Android Sherpa-ONNX 构建输入（含缓存命中路径）每次构建均强制执行完整 `sha256sum -c android-voice/third-party-digests.sha256`。
  - 正式 Tag Release APK 强制核验固定发布证书 SHA-256 指纹（`7ddf76b8774c1c689384480fe419363c7f6aa2a92c89db1c188b6a7411193a33`）并附带 `SHA256SUMS.txt`。
- **Voiceprint Threat Model（声纹威胁模型）**：
  - CAM++ 声纹识别用于区分家庭成员与过滤电视/音乐背景声，提供日常防误触保护，并不等价于抗专业录音重放或语音克隆攻击的密码学认证；高风险审批请配合桌面触摸确认或口令保护。

## Reporting a Vulnerability & Response SLA / 漏洞上报与响应 SLA

请通过 GitHub **Private Vulnerability Reporting**（[Security Advisories](https://github.com/Sansana50/desk-core/security/advisories/new)）私密上报疑似安全漏洞，切勿在公开 Issue 中贴出利用载荷或私密凭证。

- **确认响应（Acknowledgement SLA）**：收到报告后 **48 小时内** 确认受理并反馈初步定级；
- **修复与缓解（Remediation SLA）**：确认有效的 P0/P1 高危漏洞在 **7 个自然日内** 发布修复版本或明确缓解措施，并同步更新 `CHANGELOG.md` 与 `SECURITY.md`。
