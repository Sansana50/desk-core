// =========================================================================
// Desk Core · ESP32-S3 桌面毫米波雷达 + 环境传感器 + EC11 物理审批旋钮节点固件
// 功能：
//   1. HLK-LD2410B / LD2410C (OUT 引脚高电平=有人) <100ms 落座自动唤醒平板退出屏保
//   2. I2C SHT30/SHT31 温湿度 (0x44) 与 GY-302 BH1750 光照度 (0x23) 自动探测上报
//   3. EC11 旋转编码器硬件中断 (CLK/DT/SW)：
//        - 旋转 (cw / ccw)：调节 PC 音量（120ms 合并防抖，不打爆 Wi-Fi）
//        - 短按 (click)：当 MCP 语音提问激活时直接物理批准确认；平时唤醒平板屏幕
//        - 长按 (long_press >= 650ms)：拒绝当前 MCP 提问或一键打断小七播报
//   4. 全非阻塞 Wi-Fi 退避重连 + 零第三方库依赖（仅 ESP32 内置 WiFi/HTTPClient/Wire）
// =========================================================================

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>

// ==================== 用户配置区 ====================
const char* WIFI_SSID       = "YOUR_WIFI_SSID";
const char* WIFI_PASS       = "YOUR_WIFI_PASSWORD";
const char* DESK_CORE_URL   = "http://192.168.2.112:8890/api/sensor/report";
const char* DESK_CORE_TOKEN = "";           // 填写平板 ~/desk-core/data/auth-token 的 24 位口令
const char* DEVICE_ID       = "esp32-desk";
const char* DEVICE_LABEL    = "书桌感知与旋钮节点";

// ==================== 引脚定义（44 脚 ESP32-S3 推荐布局） ====================
const int PIN_RADAR_OUT = 4;   // LD2410C OUT 引脚（3.3V 高电平=桌前有人，VCC 接 5V/VBUS）
const int PIN_KNOB_CLK  = 5;   // EC11 CLK (A 相，上拉输入，下降沿中断)
const int PIN_KNOB_DT   = 6;   // EC11 DT  (B 相，上拉输入)
const int PIN_KNOB_SW   = 7;   // EC11 SW  (按压接地，低电平有效)
const int PIN_I2C_SDA   = 8;   // SHT30 / BH1750 共用 I2C SDA（3.3V 供电）
const int PIN_I2C_SCL   = 9;   // SHT30 / BH1750 共用 I2C SCL

const unsigned long HEARTBEAT_MS         = 30000;  // 常规温湿度心跳周期：30s
const unsigned long DEBOUNCE_MS          = 350;    // 雷达跳变防抖：350ms
const unsigned long WIFI_RETRY_MS        = 15000;  // 断网非阻塞重连间隔：15s（绝不卡死旋钮）
const unsigned long KNOB_COALESCE_MS     = 120;    // 旋钮脉冲合并窗口：120ms
const unsigned long SW_DEBOUNCE_MS       = 35;     // 按键消抖：35ms
const unsigned long SW_LONG_PRESS_MS     = 650;    // 长按阈值：650ms

bool lastPresence = false;
bool hasInitialReport = false;
unsigned long lastReportMs = 0;
unsigned long lastEdgeMs = 0;
unsigned long lastWifiAttemptMs = 0;
bool pendingCandidate = false;

bool hasSht30 = false;
bool hasBh1750 = false;

// EC11 硬件中断状态（IRAM_ATTR 防 Flash Cache 冲突）
volatile int32_t isrKnobDelta = 0;
volatile uint32_t isrLastStepUs = 0;
unsigned long lastKnobFlushMs = 0;

bool swLastRaw = true;          // INPUT_PULLUP 默认高电平未按下
bool swStablePressed = false;
bool swLongFired = false;
unsigned long swChangedMs = 0;
unsigned long swPressedAtMs = 0;

void IRAM_ATTR onKnobClkFall() {
  uint32_t nowUs = micros();
  if ((uint32_t)(nowUs - isrLastStepUs) < 2500) return; // 2.5ms 硬件级消抖
  isrLastStepUs = nowUs;
  // CLK 下降沿时采样 DT 电平判方向（如方向相反对调 +1/-1 即可）
  if (digitalRead(PIN_KNOB_DT) == HIGH) {
    isrKnobDelta = isrKnobDelta + 1;
  } else {
    isrKnobDelta = isrKnobDelta - 1;
  }
}

bool probeI2cAddr(uint8_t addr) {
  Wire.beginTransmission(addr);
  return (Wire.endTransmission() == 0);
}

bool readSht30(float &tempC, int &humidity) {
  if (!hasSht30) return false;
  Wire.beginTransmission(0x44);
  Wire.write(0x2C);
  Wire.write(0x06);
  if (Wire.endTransmission() != 0) return false;
  delay(18);
  if (Wire.requestFrom(0x44, 6) != 6) return false;
  uint16_t rawT = (Wire.read() << 8) | Wire.read();
  Wire.read(); // CRC
  uint16_t rawH = (Wire.read() << 8) | Wire.read();
  Wire.read(); // CRC
  tempC = -45.0f + 175.0f * ((float)rawT / 65535.0f);
  humidity = (int)(100.0f * ((float)rawH / 65535.0f) + 0.5f);
  return (tempC > -40.0f && tempC < 85.0f);
}

int readBh1750Lux() {
  if (!hasBh1750) return -1;
  if (Wire.requestFrom(0x23, 2) != 2) return -1;
  uint16_t raw = (Wire.read() << 8) | Wire.read();
  return (int)(raw / 1.2f);
}

// 非阻塞 Wi-Fi 维护：绝不用长 while(delay) 卡住主循环与旋钮采样
void tickWifiNonBlocking(unsigned long now) {
  if (WiFi.status() == WL_CONNECTED) return;
  if (lastWifiAttemptMs == 0 || (now - lastWifiAttemptMs) >= WIFI_RETRY_MS) {
    lastWifiAttemptMs = now;
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    Serial.println("[DeskSensor] Wi-Fi reconnecting (non-blocking)...");
  }
}

void postReport(bool presenceNow, const char* knobEvent = nullptr, int knobSteps = 0) {
  if (WiFi.status() != WL_CONNECTED) return;

  float tC = 0.0f;
  int hum = -1;
  bool okTh = (knobEvent == nullptr) ? readSht30(tC, hum) : false;
  int lux = (knobEvent == nullptr) ? readBh1750Lux() : -1;

  String json = "{";
  json += "\"device\":\"" + String(DEVICE_ID) + "\",";
  json += "\"label\":\"" + String(DEVICE_LABEL) + "\",";
  json += "\"presence\":" + String(presenceNow ? "true" : "false");
  if (okTh) {
    json += ",\"tempC\":" + String(tC, 1);
    json += ",\"humidity\":" + String(hum);
  }
  if (lux >= 0) {
    json += ",\"lightLux\":" + String(lux);
  }
  if (knobEvent != nullptr && strlen(knobEvent) > 0) {
    json += ",\"knobEvent\":\"" + String(knobEvent) + "\"";
    if (knobSteps > 0) {
      json += ",\"knobSteps\":" + String(knobSteps);
    }
  }
  json += "}";

  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1800);
  if (http.begin(DESK_CORE_URL)) {
    http.addHeader("Content-Type", "application/json");
    if (strlen(DESK_CORE_TOKEN) > 0) {
      http.addHeader("X-DeskCore-Token", DESK_CORE_TOKEN);
    }
    int code = http.POST(json);
    Serial.printf("[DeskSensor] POST %d -> %s\n", code, json.c_str());
    http.end();
  }
}

void tickKnobEvents(unsigned long now) {
  // 1. 旋转脉冲 120ms 合并上报
  if ((now - lastKnobFlushMs) >= KNOB_COALESCE_MS) {
    noInterrupts();
    int32_t delta = isrKnobDelta;
    isrKnobDelta = 0;
    interrupts();
    if (delta != 0) {
      lastKnobFlushMs = now;
      int steps = abs((int)delta);
      if (steps > 3) steps = 3;
      postReport(lastPresence, delta > 0 ? "cw" : "ccw", steps);
    }
  }

  // 2. 按键短按 / 长按检测（低电平按下）
  bool rawHigh = (digitalRead(PIN_KNOB_SW) == HIGH);
  if (rawHigh != swLastRaw) {
    swLastRaw = rawHigh;
    swChangedMs = now;
  }
  if ((now - swChangedMs) >= SW_DEBOUNCE_MS) {
    bool pressedNow = !rawHigh;
    if (pressedNow && !swStablePressed) {
      swStablePressed = true;
      swPressedAtMs = now;
      swLongFired = false;
    } else if (pressedNow && swStablePressed && !swLongFired && (now - swPressedAtMs) >= SW_LONG_PRESS_MS) {
      swLongFired = true;
      postReport(lastPresence, "long_press", 1);
    } else if (!pressedNow && swStablePressed) {
      swStablePressed = false;
      if (!swLongFired) {
        postReport(lastPresence, "click", 1);
      }
    }
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_RADAR_OUT, INPUT_PULLDOWN);
  pinMode(PIN_KNOB_CLK, INPUT_PULLUP);
  pinMode(PIN_KNOB_DT, INPUT_PULLUP);
  pinMode(PIN_KNOB_SW, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(PIN_KNOB_CLK), onKnobClkFall, FALLING);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  hasSht30 = probeI2cAddr(0x44);
  hasBh1750 = probeI2cAddr(0x23);
  if (hasBh1750) {
    Wire.beginTransmission(0x23);
    Wire.write(0x10); // Continuous H-Resolution Mode
    Wire.endTransmission();
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  lastWifiAttemptMs = millis();

  lastPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  pendingCandidate = lastPresence;
}

void loop() {
  unsigned long now = millis();
  tickWifiNonBlocking(now);
  tickKnobEvents(now);

  bool rawPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  if (rawPresence != pendingCandidate) {
    pendingCandidate = rawPresence;
    lastEdgeMs = now;
  }

  if (WiFi.status() == WL_CONNECTED && !hasInitialReport) {
    hasInitialReport = true;
    lastPresence = pendingCandidate;
    postReport(lastPresence);
    lastReportMs = now;
    return;
  }

  if (pendingCandidate != lastPresence && (now - lastEdgeMs) >= DEBOUNCE_MS) {
    lastPresence = pendingCandidate;
    postReport(lastPresence);
    lastReportMs = now;
  } else if ((now - lastReportMs) >= HEARTBEAT_MS) {
    postReport(lastPresence);
    lastReportMs = now;
  }

  delay(8);
}
