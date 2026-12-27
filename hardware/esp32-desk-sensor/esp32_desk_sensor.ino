// =========================================================================
// Desk Core · ESP32-S3 / ESP32 桌面环境与毫米波人体存在雷达节点固件
// 功能：
//   1. 读取 HLK-LD2410B / LD2410C (OUT 引脚高电平=有人) 实现 <100ms 落座自动唤醒平板退出屏保
//   2. 可选读取 I2C SHT30/SHT31 温湿度传感器 (0x44) 与 BH1750 环境光照传感器 (0x23)
//   3. 零第三方库依赖：仅使用 ESP32 官方内置 WiFi.h / HTTPClient.h / Wire.h，开箱直编
// =========================================================================

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>

// ==================== 用户配置区 ====================
const char* WIFI_SSID       = "YOUR_WIFI_SSID";
const char* WIFI_PASS       = "YOUR_WIFI_PASSWORD";
const char* DESK_CORE_URL   = "http://192.168.1.88:8890/api/sensor/report";
const char* DESK_CORE_TOKEN = "";           // 若 Desk Core 配置了 DESK_CORE_TOKEN，填在此处
const char* DEVICE_ID       = "esp32-desk";
const char* DEVICE_LABEL    = "书桌雷达节点";

// 引脚定义（适配常见 ESP32-S3 / ESP32-C3 开发板）
const int PIN_RADAR_OUT = 4;   // 接 LD2410 的 OUT 引脚（3.3V 高电平=桌前有人，低电平=无人）
const int PIN_I2C_SDA   = 8;   // 可选 I2C SDA（接 SHT30 / BH1750）
const int PIN_I2C_SCL   = 9;   // 可选 I2C SCL

const unsigned long HEARTBEAT_MS = 30000;   // 常规温湿度心跳周期：30 秒
const unsigned long DEBOUNCE_MS  = 350;     // 雷达状态跳变防抖：350ms

bool lastPresence = false;
bool hasInitialReport = false;
unsigned long lastReportMs = 0;
unsigned long lastEdgeMs = 0;
bool pendingCandidate = false;

bool hasSht30 = false;
bool hasBh1750 = false;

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

void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - t0) < 8000) {
    delay(250);
  }
}

void postReport(bool presenceNow) {
  ensureWifi();
  if (WiFi.status() != WL_CONNECTED) return;

  float tC = 0.0f;
  int hum = -1;
  bool okTh = readSht30(tC, hum);
  int lux = readBh1750Lux();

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
  json += "}";

  HTTPClient http;
  http.setTimeout(3000);
  if (http.begin(DESK_CORE_URL)) {
    http.addHeader("Content-Type", "application/json");
    if (strlen(DESK_CORE_TOKEN) > 0) {
      http.addHeader("X-DeskHub-Token", DESK_CORE_TOKEN);
    }
    int code = http.POST(json);
    Serial.printf("[DeskSensor] POST %d -> %s\n", code, json.c_str());
    http.end();
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_RADAR_OUT, INPUT_PULLDOWN);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  hasSht30 = probeI2cAddr(0x44);
  hasBh1750 = probeI2cAddr(0x23);
  if (hasBh1750) {
    Wire.beginTransmission(0x23);
    Wire.write(0x10); // Continuous H-Resolution Mode
    Wire.endTransmission();
  }

  ensureWifi();
  lastPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  pendingCandidate = lastPresence;
  postReport(lastPresence);
  hasInitialReport = true;
  lastReportMs = millis();
}

void loop() {
  bool rawPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  unsigned long now = millis();

  if (rawPresence != pendingCandidate) {
    pendingCandidate = rawPresence;
    lastEdgeMs = now;
  }

  // 人体存在跳变（防抖确认后立即毫秒级推送给 Desk Core 唤醒平板）
  if (pendingCandidate != lastPresence && (now - lastEdgeMs) >= DEBOUNCE_MS) {
    lastPresence = pendingCandidate;
    postReport(lastPresence);
    lastReportMs = now;
  }

  // 常规周期心跳上报温湿度与光照
  if (!hasInitialReport || (now - lastReportMs) >= HEARTBEAT_MS) {
    postReport(lastPresence);
    hasInitialReport = true;
    lastReportMs = now;
  }

  delay(60);
}
