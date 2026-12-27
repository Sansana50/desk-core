# ESP32-S3 桌面毫米波雷达与环境传感器节点 (`hardware/esp32-desk-sensor`)

为 **Desk Core v1.4.0+** 配套的开源低成本桌面边缘硬件节点（总物料成本约 ¥18～¥35），实现：
- **🏃 落座秒级自动亮屏**：`HLK-LD2410B/C` 24GHz 毫米波人体存在雷达检测到人坐到书桌前（哪怕静坐敲代码呼吸微动也不会误判离开），`<100ms` 上报 `Desk Core` 自动唤醒平板退出屏保；
- **🌙 离座自动护屏省电**：离开书桌超过设定秒数（可在中枢管理弹窗配置），平板自动切入 OLED 漂移屏保；
- **🌡️ 24h 室内温湿度与环境光照**：主力电脑关机休眠时，平板独立自治座舱右侧仪表实时显示真实的书房温度、湿度与人体在位状态，语音问小七「室内多少度」直接播报。

---

## 硬件清单与接线表

| 模块 | 引脚 | ESP32-S3 引脚 | 说明 |
| :--- | :--- | :--- | :--- |
| **HLK-LD2410B / LD2410C** | `VCC` / `GND` / `OUT` | `5V` / `GND` / **`GPIO 4`** | **必选**（静态人体存在检测，`OUT` 3.3V 高电平=有人） |
| **SHT30 / SHT31 温湿度** | `VCC` / `GND` / `SDA` / `SCL` | `3V3` / `GND` / **`GPIO 8`** / **`GPIO 9`** | 可选（I2C 地址 `0x44`，上电自动探测，未接自动跳过） |
| **BH1750 光照度** | `VCC` / `GND` / `SDA` / `SCL` | `3V3` / `GND` / **`GPIO 8`** / **`GPIO 9`** | 可选（I2C 地址 `0x23`，与 SHT30 共用 I2C 总线） |

---

## 刷入方式（二选一）

### 方案 A：Arduino IDE 零第三方库直刷（推荐新手）
1. 打开 [`esp32_desk_sensor.ino`](./esp32_desk_sensor.ino)，修改顶部的 `WIFI_SSID`、`WIFI_PASS` 与 `DESK_CORE_URL`（如 `http://192.168.1.88:8890/api/sensor/report`）。
2. 若你的 Desk Core 开启了环境变量 `DESK_CORE_TOKEN`，填入 `DESK_CORE_TOKEN` 常量。
3. 在 Arduino IDE 选择开发板 `ESP32S3 Dev Module`（无需安装任何外部第三方库），一键编译上传即可。

### 方案 B：ESPHome / Home Assistant 玩家一键部署
直接使用 [`esphome-desk-sensor.yaml`](./esphome-desk-sensor.yaml)，修改顶部 `substitutions` 中的 `desk_core_url` 后执行 `esphome run esphome-desk-sensor.yaml`。

---

## HTTP 协议规范（兼容任意自定义 MCU / Python / 树莓派上报）

```bash
curl -X POST http://<平板IP>:8890/api/sensor/report \
  -H "Content-Type: application/json" \
  -H "X-DeskHub-Token: <可选口令>" \
  -d '{"device":"esp32-desk","label":"书桌雷达","tempC":24.6,"humidity":48,"presence":true,"lightLux":320}'
```
