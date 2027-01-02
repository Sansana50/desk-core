# Desk Core MCP Server

零第三方 npm 依赖的标准 **Model Context Protocol (MCP)** stdio 服务（纯 Node.js 20+），将你的 24 小时常驻桌面中枢（浏览器、旧平板、安卓语音伴侣或 ESP32-S3 物理旋钮/雷达）接入任意桌面 AI Coding Agent（**Claude Code**、**Antigravity**、**Cursor**、**Codex** 或自定义 MCP 客户端），实现**播报提醒、口头/触摸/旋钮审批、桌面在席感知与智能开机**。

## 暴露工具一览 (Exposed Tools)

| Tool | 参数要点 | 用途与物理交互闭环 |
| :--- | :--- | :--- |
| `speak` | `text`（必填）, `source`（可选） | 通过 24 kHz Edge Neural TTS（断网回退本地 VITS / 浏览器 TTS）在桌面扬声器播报；若语音端离线自动降级为桌面高亮通知卡。 |
| `ask_user_by_voice` | `prompt`（必填）, `kind` (`"open"` \| `"confirm"`), `riskLevel` (`"low"` \| `"high"`), `timeoutSec` (5–120), `source` | 朗读问题并等待用户回复：支持浏览器触摸批准/输入、安卓端离线 Paraformer ASR + CAM++ 声纹回复，以及低风险 `kind:"confirm"` 下的 **ESP32 EC11 旋钮短按批准 / 长按拒绝**（`riskLevel:"high"` 自动禁用裸旋钮一键批准并落盘 `audit-log.jsonl`）。 |
| `get_desk_presence` | 无 | 读取实时桌面上下文：ESP32 毫米波雷达在席状态、温湿度/光照、主力 PC 在线/休眠态（CPU/GPU/当前播放媒体）、在线语音节点数、边缘内存及可选小米手环健康快照。 |
| `notify_card` | `title`, `body`, `source` | 在桌面主屏弹出高亮通知卡片（内置智能 OTP 验证码提取与一键复制）。 |
| `wake_pc` | `forceWol` (boolean, 可选) | 两段式智能开机：探测 `Desk Hub (:8899)` → 主机在线时优先唤醒 `Wake Guard (:8898)` 拉起服务 → 仅确认主机离线或 `forceWol: true` 时广播 UDP WOL 魔术包。 |
| `create_reminder` | `text`（必填）, `inMinutes` 或 `at`（必填） | 创建 24/7 持久化边缘定时提醒，即使主力电脑关机也会准时播报与弹窗。 |

---

## 快速配置 / IDE 接入示例

设置 `DESK_CORE_URL` 为你的 Desk Core 地址（本机默认 `http://127.0.0.1:8890`，跨设备推荐 Tailscale `100.64.x.x:8890` 或 HTTPS 反代地址）。口令查找优先级：
1. `DESK_CORE_TOKEN_FILE`（**推荐用于长驻 MCP 会话**：每次调用动态重读，平板轮换口令后无需重启 IDE）；
2. `DESK_CORE_TOKEN`（或兼容 `DESK_HUB_TOKEN`）；
3. 当 `DESK_CORE_URL` 指向本机回环且未显式提供上述环境变量时，自动读取 `desk-core/data/auth-token`。

### 1. Claude Code（`~/.claude.json` 或项目 `.mcp.json`）

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["/abs/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://100.64.0.10:8890",
        "DESK_CORE_TOKEN_FILE": "/abs/path/to/desk-core/data/auth-token"
      }
    }
  }
}
```

### 2. Cursor（`.cursor/mcp.json`）与 Antigravity

```json
{
  "mcpServers": {
    "desk-core": {
      "command": "node",
      "args": ["C:/path/to/desk-core/mcp/server.js"],
      "env": {
        "DESK_CORE_URL": "http://127.0.0.1:8890"
      }
    }
  }
}
```

### 3. 典型工具调用载荷示例 (JSON-RPC `tools/call`)

**高风险发布审批（禁止裸旋钮一键批准，需触摸或主人声纹确认）：**
```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "tools/call",
  "params": {
    "name": "ask_user_by_voice",
    "arguments": {
      "prompt": "单测全部通过，确认推送 v2.2.0 正式 Tag 并触发生产发布吗？",
      "kind": "confirm",
      "riskLevel": "high",
      "timeoutSec": 45,
      "source": "Claude Code"
    }
  }
}
```

**返回示例（已批准）：**
```json
{
  "ok": true,
  "answered": true,
  "approved": true,
  "inputMethod": "browser",
  "reason": "browser_confirm",
  "text": "已在桌面浏览器确认批准"
}
```

---

## 本地冒烟测试 & 常见排查

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | node mcp/server.js
```

- **返回 401 Unauthorized**：检查 `DESK_CORE_TOKEN_FILE` 或 `DESK_CORE_TOKEN` 是否与平板 `data/auth-token` 一致；若在 Docker 桥接模式下运行，可通过 `docker exec desk-core cat /app/data/auth-token` 读取。
- **返回 503 voice_disabled**：在 Web UI「扩展能力」中确认已启用 `语音与 MCP 审批 (voice)` 开关。
- **桌面审批卡已弹出但浏览器无声音**：点击页面顶部「🔇 解锁浏览器语音播报」横幅（受浏览器自动播放策略约束，仅需首次点击一次）。
