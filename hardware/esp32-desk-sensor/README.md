# ESP32-S3 桌面毫米波雷达、环境传感与 EC11 物理审批旋钮节点 (`hardware/esp32-desk-sensor`)

为 **Desk Core** 配套的低成本开源桌面物理终端外设（总物料成本约 ¥25～¥40），零第三方 Arduino 库依赖：
- **🏃 落座秒级自动亮屏**：`HLK-LD2410B/C` 24GHz 毫米波雷达检测到人坐到书桌前（静坐敲代码也不会误判离开），`<100ms` 上报 `Desk Core` 自动唤醒平板退出屏保；
- **🌙 离座自动护屏省电**：离开书桌超过设定秒数，平板自动切入 OLED 漂移屏保；
- **🎛️ EC11 物理审批与语音旋钮**：
  - **顺/逆时针旋转 (`cw` / `ccw`)**：PC 在线时直接微调主机系统音量（硬件中断 + 120ms 脉冲合并防抖）；
  - **短按 (`click`)**：当 AI Agent（Antigravity / Claude Code）通过 MCP `ask_user_by_voice` 发起**确认型提问 (`kind: "confirm"`)**时，一按直接物理批准确认；开放式提问 (`kind: "open"`, 默认) 或空闲态短按仅唤醒平板屏幕，绝不误答；
  - **长按 ≥650ms (`long_press`)**：活跃提问期间仅拒绝当前提问并通知平板立即停播停录（绝不误杀排队中的下一题）；空闲播报态则一键打断小七播报；
- **🌡️ 24h 室内温湿度与光照度**：`SHT30` + `GY-302 BH1750` 自动探测，PC 关机时平板右侧仪表照常显示真实书房气候，语音问小七「室内多少度」即可播报。

---

## 44 脚 ESP32-S3 + 双面包板 1 对 1 接线表

> **供电与布线安全要点**：
> 1. **双面包板跨中缝插法**：44 脚 ESP32-S3 开发板较宽，把两块 830 孔面包板**拆掉中间一侧电源轨后并排卡扣拼在一起**，让 ESP32-S3 左右两排排针各占一块面包板，两侧均留足多列插孔；
> 2. **单一 Type-C 5V 供电**：直接插一根普通手机 5V Type-C 充电头/电脑 USB 给 ESP32-S3 供电即可，**严禁同时外接独立 5V DC 电源双供电**；
> 3. **防温漂**：`SHT30` 建议用 **21–30 cm 杜邦线**拉离 ESP32-S3 主板与 LD2410C，防止主板发热把温度烤偏 +2～3°C。

| 传感器 / 模块 | 模块引脚 | ESP32-S3 引脚 | 供电与注意事项 |
| :--- | :--- | :--- | :--- |
| **HLK-LD2410C**（毫米波存在雷达） | `VCC` | **`5V`（`VBUS` / `VIN`）** | **必须接 5V**（3.3V 无法稳定工作） |
| | `GND` | **`GND`** | 公共地线 |
| | `OUT` | **`GPIO 4`** | 3.3V 逻辑电平（高电平=桌前有人，无需分压） |
| **EC11 旋转编码器模块**（5 脚带按键） | `+` / `VCC` | **`3V3`** | 3.3V 上拉供电 |
| | `GND` | **`GND`** | 公共地线 |
| | `CLK`（A 相） | **`GPIO 5`** | 硬件下降沿中断，绝不漏脉冲 |
| | `DT`（B 相） | **`GPIO 6`** | 判别顺/逆时针（方向反了在代码对调 `+1/-1`） |
| | `SW`（按键） | **`GPIO 7`** | 低电平有效（短按确认/唤醒，长按 ≥650ms 打断/拒绝） |
| **SHT30 温湿度模块**（I2C `0x44`） | `VCC` / `GND` | **`3V3`** / **`GND`** | 用长杜邦线远离主板防发热 |
| | `SDA` / `SCL` | **`GPIO 8`** / **`GPIO 9`** | 与 BH1750 共用同一组 I2C 总线 |
| **GY-302 BH1750 光照模块**（I2C `0x23`） | `VCC` / `GND` | **`3V3`** / **`GND`** | `ADD` / `ADDR` 引脚悬空或接 `GND`（默认 `0x23`） |
| | `SDA` / `SCL` | **`GPIO 8`** / **`GPIO 9`** | 与 SHT30 并联到面包板同一列 `GPIO 8` / `GPIO 9` |

---

## 刷入方式（二选一）

> **无线安全与最小权限边界**：ESP32 采用局域网 HTTP 上报，请将其接入**受信任或隔离的 IoT 内网 Wi-Fi**，并务必在平板上配置低权限专用外设口令（`DESK_SENSOR_TOKEN` 或 `~/desk-core/data/sensor-token`，权限 `0600`），该口令**仅放行 `POST /api/sensor/report`**，无法读取状态、配置或控制主机。**切勿将全局管理员口令 (`data/auth-token`) 写入 ESP32 固件。**

### 方案 A：Arduino IDE 零第三方库直刷（推荐）
1. 在平板 Termux 中生成专用外设口令（若尚未生成）：
   ```sh
   node -e "require('fs').writeFileSync(process.env.HOME+'/desk-core/data/sensor-token', require('crypto').randomBytes(18).toString('base64url')+'\n', {mode:0o600})"
   ```
2. 打开 [`esp32_desk_sensor.ino`](./esp32_desk_sensor.ino)，修改顶部的 `WIFI_SSID`、`WIFI_PASS`、`DESK_CORE_URL`（如 `http://192.168.1.88:8890/api/sensor/report`）与 `DESK_SENSOR_TOKEN`（填入上一步生成的 `data/sensor-token`）。
3. 在 Arduino IDE 选择开发板 **`ESP32S3 Dev Module`**（无需安装任何外部第三方库），一键编译上传。
4. 在平板前端点击 **「⚙️ 设置 → 🧩 拓展」** 开启 **「ESP32 桌面传感器」**，串口监视器看到 `POST 200` 即刻生效。

### 方案 B：ESPHome / Home Assistant 玩家一键部署（仅传感器，不含 EC11 旋钮）
直接使用 [`esphome-desk-sensor.yaml`](./esphome-desk-sensor.yaml)（覆盖 LD2410 毫米波雷达 + SHT30 + BH1750；如需 EC11 物理审批旋钮请使用上方方案 A 的 `.ino` 固件）。修改顶部 `substitutions` 中的 `desk_core_url`，并在 ESPHome 的 `secrets.yaml` 填入 `desk_sensor_token`（平板 `~/desk-core/data/sensor-token`）后执行 `esphome run esphome-desk-sensor.yaml`。

---

## HTTP 协议规范（兼容任意自定义 MCU / Python / 树莓派上报）

```bash
# 1. 上报毫米波在场与温湿度光照（使用最小权限 X-DeskSensor-Token）
curl -X POST http://<平板IP>:8890/api/sensor/report \
  -H "Content-Type: application/json" \
  -H "X-DeskSensor-Token: <data/sensor-token 低权限外设口令>" \
  -d '{"device":"esp32-desk","label":"书桌雷达","tempC":24.6,"humidity":48,"presence":true,"lightLux":320}'

# 2. 上报 EC11 旋钮事件（cw / ccw / click / long_press）
curl -X POST http://<平板IP>:8890/api/sensor/report \
  -H "Content-Type: application/json" \
  -H "X-DeskSensor-Token: <data/sensor-token 低权限外设口令>" \
  -d '{"device":"esp32-desk","knobEvent":"click","knobSteps":1}'
```
