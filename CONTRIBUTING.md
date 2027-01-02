# 参与贡献 / Contributing to Desk Core

感谢你关注并参与 **Desk Core**！本项目坚持**后端零 npm 依赖 + 前端零构建直跑 + 双仓同源共享校验**的极简工程理念，任何贡献者只需安装 Node.js 20+ 即可在 3 分钟内完成本地开发与全部测试。

---

## 1. 本地 3 分钟开发环境

```bash
git clone https://github.com/Sansana50/desk-core.git
cd desk-core

# 1) 全仓自动语法检查 + 敏感文件防跟踪 + 双仓共享清单校验
npm run check

# 2) 运行全量单元、安全红队、静态鉴权审计与 HTTP 端到端测试
npm test

# 3) 启动本地边缘中枢（默认监听 http://127.0.0.1:8890）
npm start
```

> **依赖边界原则**：
> - `desk-core` Node 后端与 `public/` 前端严禁引入 `node_modules` 第三方运行时依赖（纯 Node.js 原生模块 + 原生浏览器 ES）。
> - `android-voice/` 使用 Sherpa-ONNX 离线语音模型与 AndroidX；模型文件与签名 Keystore 均在 `.gitignore` 中排除，切勿提交到仓库。

---

## 2. 模块化目录导航

| 路径 | 职责说明 |
| :--- | :--- |
| `server.js` | 轻量 HTTP 装配外壳（`<550` 行）：IP 白名单、集中式默认拒绝鉴权、静态文件与生命周期管理 |
| `src/security.js` | 常量时间 Fail-Closed 鉴权原语、真网卡自递归拦截、SSRF 归一化与原子 JSON I/O（双仓共享） |
| `src/outbound-fetch.js` | 零依赖连接级 DNS IP Pinning 出站引擎（默认禁回环/禁私网，按调用方显式分权，全生命周期超时） |
| `src/routes/*.js` | 按业务域拆分的 HTTP 路由：`config-routes`、`voice-routes`、`data-routes`、`action-routes` |
| `src/notifications.js` / `src/sensor-manager.js` / `src/network-qr.js` / `src/status-builder.js` | 通知与便签、ESP32 雷达与 EC11 旋钮、局域网扫码、天气与 `/api/status` 装配 |
| `src/voice-bus.js` / `src/tts-router.js` / `src/audit-log.js` | 单点 MCP 语音/审批总线、多源容灾 TTS、200 条环形审计账本 |
| `assistant.js` + `src/ai/{providers,actions,memory}.js` | 双轨语音指令编排、多协议模型传输层、声纹分级网关与短时记忆 |
| `public/js/{i18n,sse-client,settings-and-controls,demo-mode}.js` + `public/app.js` | 零构建模块化前端（Header 鉴权 SSE、双语 i18n、设置/拓展/抽屉、免后端 Demo，双仓共享） |
| `public/core-addon.js` | Desk Core 独有边缘壳扩展（语音 HUD、浏览器审批卡、3 分钟上手向导） |
| `hardware/esp32-desk-sensor/` | ESP32-S3 零第三方库固件与 ESPHome 配置（默认走低权限 `X-DeskSensor-Token`） |

---

## 3. 双仓共享文件同步规范（`desk-core` → `desk-hub`）

`desk-core` 是 15 个共享模块（`public/js/*.js`、`public/app.js`、`public/style.css`、`src/security.js`、`src/outbound-fetch.js` 等）的唯一真相源：
- 修改任何共享文件时，请**只在 `desk-core` 修改**；
- 若本地同级目录存在 `../desk-hub`，运行 `npm run sync-ui` 一键同步并更新双仓 `shared-ui.manifest.json`；
- 若仅单独克隆了 `desk-core`，运行 `node scripts/sync-shared-ui.js --manifest` 刷新本仓清单；
- 提交 PR 前请确保 `npm run check && npm test` 全绿。

---

## 4. 安全与隐私红线（PR 必检）

1. **新增 `/api/*` 接口**：必须落在 `server.js` 集中式默认拒绝守卫之后（`test/v22-architecture-and-guards.test.js` 会静态拦截任何未声明的绕过路由）。
2. **新增出站 HTTP 请求**：一律经由 `src/outbound-fetch.js` 的 `pinnedFetch` 发起，并按需显式声明 `allowLocalhost` / `allowPrivateLan`。
3. **前端零明文 Query Token / 零动态内联 `onclick`**：所有接口与 SSE 统一经 HTTP Header 鉴权（`public/js/sse-client.js`），严禁将口令拼入 URL 查询串。
4. **外设最小权限**：ESP32 / IoT 示例与文档仅引导使用 `DESK_SENSOR_TOKEN`（`data/sensor-token` + `X-DeskSensor-Token`），绝不引导写入全局管理员口令。
5. **零隐私入库**：禁止提交真实局域网 IP、MAC、API Key、Keystore 或 `data/` 运行态文件（`scripts/check-all.js` 与隐私扫描测试会自动拦截）。
