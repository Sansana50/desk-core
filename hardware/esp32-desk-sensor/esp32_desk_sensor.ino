// =========================================================================
// Desk Core · ESP32-S3 桌面毫米波雷达 + 环境传感器 + EC11 物理审批旋钮节点固件
// 功能：
//   1. HLK-LD2410B / LD2410C (OUT 引脚高电平=有人) <100ms 落座自动唤醒平板退出屏保
//   2. I2C SHT30/SHT31 温湿度 (0x44) 与 GY-302 BH1750 光照度 (0x23) 自动探测上报
//   3. EC11 旋转编码器硬件中断 (CLK/DT/SW)：
//        - 旋转 (cw / ccw)：调节 PC 音量（120ms 合并防抖，不打爆 Wi-Fi）
//        - 短按 (click)：当 MCP 语音提问激活时直接物理批准确认；平时唤醒平板屏幕
//        - 长按 (long_press >= 650ms)：拒绝当前 MCP 提问或一键打断小七播报
//   4. 全非阻塞 Wi-Fi 退避重连 + FreeRTOS 队列异步 HTTP 上报 + 零第三方库依赖
//      （仅 ESP32 内置 WiFi/HTTPClient/Wire/FreeRTOS）
// =========================================================================

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <string.h>

// ==================== 用户配置区 ====================
// 安全建议：请将 ESP32 接入受信任/隔离的家庭内网 Wi-Fi，并优先使用低权限专用外设口令
// （平板 ~/desk-core/data/sensor-token，服务端仅放行 POST /api/sensor/report），
// 切勿将管理员全局口令 (data/auth-token) 写入明文 HTTP 物联网固件！
const char* WIFI_SSID         = "YOUR_WIFI_SSID";
const char* WIFI_PASS         = "YOUR_WIFI_PASSWORD";
const char* DESK_CORE_URL     = "http://192.168.1.88:8890/api/sensor/report";
const char* DESK_SENSOR_TOKEN = "";           // 填写平板 ~/desk-core/data/sensor-token 的低权限外设口令
const char* DEVICE_ID         = "esp32-desk";
const char* DEVICE_LABEL      = "书桌感知与旋钮节点";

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
const unsigned long KNOB_PENDING_TTL_MS  = 10000;  // 断网暂存旋钮事件有效期：10s（防重连误触发旧操作）
const unsigned long SW_DEBOUNCE_MS       = 35;     // 按键消抖：35ms
const unsigned long SW_LONG_PRESS_MS     = 650;    // 长按阈值：650ms

struct SensorReportMsg {
  bool presence;
  bool isKnob;
  char knobEvent[16];
  int knobSteps;
  char askId[64];
  unsigned long createdMs;
};

QueueHandle_t gReportQueue = nullptr;
TaskHandle_t gHttpTaskHandle = nullptr;
portMUX_TYPE gKnobMux = portMUX_INITIALIZER_UNLOCKED;

bool lastPresence = false;
bool hasInitialReport = false;
unsigned long lastReportMs = 0;
unsigned long lastEdgeMs = 0;
unsigned long lastWifiAttemptMs = 0;
uint8_t gWifiReconnectStreak = 0;
bool pendingCandidate = false;

bool hasSht30 = false;
bool hasBh1750 = false;
volatile bool gWifiConnecting = false;
volatile bool gWifiConnectedEvent = false;
volatile uint8_t gWifiLastReason = 0;

// 服务端最近下发的待批 askId（由 HTTP 响应体回填，带 5s TTL 防陈旧误批）
char gLastPendingAskId[64] = "";
unsigned long gLastPendingAskMs = 0;

// 断网/队列满时的单槽旋钮事件暂存（仅在 loop() 单线程读写，且按钮优先于旋转）
bool hasPendingKnob = false;
SensorReportMsg pendingKnobMsg = {};

// EC11 硬件中断状态（IRAM_ATTR + 双核安全 portMUX_TYPE 临界区）
volatile int32_t isrKnobDelta = 0;
volatile uint32_t isrLastStepUs = 0;
unsigned long lastKnobFlushMs = 0;

bool swLastRaw = true;          // INPUT_PULLUP 默认高电平未按下
bool swStablePressed = false;
bool swLongFired = false;
unsigned long swChangedMs = 0;
unsigned long swPressedAtMs = 0;

void setBoardLed(uint8_t r, uint8_t g, uint8_t b) {
#ifdef RGB_BUILTIN
  rgbLedWrite(RGB_BUILTIN, r, g, b);
#else
  (void)r; (void)g; (void)b;
#endif
}

bool isPriorityButtonEvent(const char* ev) {
  return ev != nullptr && (strcmp(ev, "click") == 0 || strcmp(ev, "long_press") == 0);
}

void IRAM_ATTR onKnobClkFall() {
  uint32_t nowUs = micros();
  if ((uint32_t)(nowUs - isrLastStepUs) < 2500) return; // 2.5ms 硬件级消抖
  isrLastStepUs = nowUs;
  // CLK 下降沿时采样 DT 电平判方向（如方向相反对调 +1/-1 即可）
  portENTER_CRITICAL_ISR(&gKnobMux);
  if (digitalRead(PIN_KNOB_DT) == HIGH) {
    isrKnobDelta = isrKnobDelta + 1;
  } else {
    isrKnobDelta = isrKnobDelta - 1;
  }
  portEXIT_CRITICAL_ISR(&gKnobMux);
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

void onWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  if (event == ARDUINO_EVENT_WIFI_STA_GOT_IP) {
    gWifiConnecting = false;
    gWifiConnectedEvent = true;
  } else if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
    gWifiConnecting = false;
    gWifiLastReason = info.wifi_sta_disconnected.reason;
  }
}

// 非阻塞 Wi-Fi 维护：避免在连接过程中重复调用 WiFi.begin 打断握手
void tickWifiNonBlocking(unsigned long now) {
  if (gWifiConnectedEvent) {
    gWifiConnectedEvent = false;
    Serial.printf("[DeskSensor] Wi-Fi connected, IP=%s, RSSI=%d\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
  }
  if (WiFi.status() == WL_CONNECTED) {
    gWifiConnecting = false;
    gWifiReconnectStreak = 0;
    return;
  }
  if (gWifiLastReason != 0) {
    Serial.printf("[DeskSensor] Wi-Fi disconnected (reason=%u)\n", gWifiLastReason);
    gWifiLastReason = 0;
  }
  if (gWifiConnecting && (now - lastWifiAttemptMs) < (WIFI_RETRY_MS * 2)) {
    return;
  }
  if (lastWifiAttemptMs == 0 || (now - lastWifiAttemptMs) >= WIFI_RETRY_MS) {
    lastWifiAttemptMs = now;
    gWifiConnecting = true;
    gWifiReconnectStreak++;
    if (gWifiReconnectStreak >= 3) {
      gWifiReconnectStreak = 0;
      WiFi.disconnect(false, false);
      WiFi.begin(WIFI_SSID, WIFI_PASS);
      Serial.println("[DeskSensor] Wi-Fi fallback re-begin (non-blocking)...");
    } else {
      WiFi.reconnect();
      Serial.println("[DeskSensor] Wi-Fi reconnecting (non-blocking)...");
    }
  }
}

void sendReportBlocking(const SensorReportMsg &msg) {
  if (WiFi.status() != WL_CONNECTED) return;

  // I2C 采集（含 SHT30 的 18ms 等待）仅在后台 HTTP 任务内执行，主循环零阻塞
  float tC = 0.0f;
  int hum = -1;
  bool okTh = (!msg.isKnob) ? readSht30(tC, hum) : false;
  int lux = (!msg.isKnob) ? readBh1750Lux() : -1;

  char json[280];
  int offset = snprintf(
    json,
    sizeof(json),
    "{\"device\":\"%s\",\"label\":\"%s\",\"presence\":%s",
    DEVICE_ID,
    DEVICE_LABEL,
    msg.presence ? "true" : "false"
  );
  if (offset < 0 || offset >= (int)sizeof(json)) return;

  if (okTh) {
    int n = snprintf(json + offset, sizeof(json) - offset, ",\"tempC\":%.1f,\"humidity\":%d", tC, hum);
    if (n > 0 && offset + n < (int)sizeof(json)) offset += n;
  }
  if (lux >= 0) {
    int n = snprintf(json + offset, sizeof(json) - offset, ",\"lightLux\":%d", lux);
    if (n > 0 && offset + n < (int)sizeof(json)) offset += n;
  }
  if (msg.isKnob && msg.knobEvent[0] != '\0') {
    int n = snprintf(json + offset, sizeof(json) - offset, ",\"knobEvent\":\"%s\",\"knobSteps\":%d", msg.knobEvent, msg.knobSteps);
    if (n > 0 && offset + n < (int)sizeof(json)) offset += n;
    if (msg.askId[0] != '\0') {
      int m = snprintf(json + offset, sizeof(json) - offset, ",\"askId\":\"%s\"", msg.askId);
      if (m > 0 && offset + m < (int)sizeof(json)) offset += m;
    }
  }
  if (offset + 2 <= (int)sizeof(json)) {
    json[offset++] = '}';
    json[offset] = '\0';
  } else {
    return;
  }

  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1800);
  if (http.begin(DESK_CORE_URL)) {
    http.addHeader("Content-Type", "application/json");
    if (strlen(DESK_SENSOR_TOKEN) > 0) {
      http.addHeader("X-DeskSensor-Token", DESK_SENSOR_TOKEN);
    }
    int code = http.POST((uint8_t*)json, strlen(json));
    if (code >= 200 && code < 300) {
      // 有界读取响应体（最多 512 字节），读满 Content-Length 立即退出避免 keep-alive 400ms 空等
      char resp[513];
      size_t rLen = 0;
      int expectedLen = http.getSize();
      WiFiClient* stream = http.getStreamPtr();
      if (stream != nullptr) {
        unsigned long readStart = millis();
        while ((stream->connected() || stream->available() > 0) && rLen < sizeof(resp) - 1 && (millis() - readStart) < 400) {
          if (expectedLen >= 0 && rLen >= (size_t)expectedLen) break;
          int avail = stream->available();
          if (avail > 0) {
            size_t toRead = (size_t)avail;
            if (toRead > sizeof(resp) - 1 - rLen) toRead = sizeof(resp) - 1 - rLen;
            int got = stream->readBytes(resp + rLen, toRead);
            if (got > 0) rLen += (size_t)got;
          } else {
            delay(2);
          }
        }
      }
      resp[rLen] = '\0';
      // 轻量解析响应中的 pendingAsk.askId（零外部 JSON 库依赖）
      const char* pAsk = strstr(resp, "\"pendingAsk\":{\"askId\":\"");
      if (pAsk != nullptr) {
        const char* idStart = pAsk + strlen("\"pendingAsk\":{\"askId\":\"");
        const char* idEnd = strchr(idStart, '"');
        if (idEnd != nullptr && idEnd > idStart) {
          size_t len = (size_t)(idEnd - idStart);
          if (len >= sizeof(gLastPendingAskId)) len = sizeof(gLastPendingAskId) - 1;
          portENTER_CRITICAL(&gKnobMux);
          memcpy(gLastPendingAskId, idStart, len);
          gLastPendingAskId[len] = '\0';
          gLastPendingAskMs = millis();
          portEXIT_CRITICAL(&gKnobMux);
        }
        setBoardLed(36, 22, 0); // 呼吸琥珀：存在待审批提问
      } else {
        portENTER_CRITICAL(&gKnobMux);
        gLastPendingAskId[0] = '\0';
        portEXIT_CRITICAL(&gKnobMux);
        if (strstr(resp, "\"action\":\"ask_confirmed\"") != nullptr) setBoardLed(0, 40, 8);
        else if (strstr(resp, "\"action\":\"ask_rejected\"") != nullptr || strstr(resp, "\"action\":\"high_risk_blocked\"") != nullptr) setBoardLed(40, 4, 4);
        else setBoardLed(0, 0, 0);
      }
      Serial.printf("[DeskSensor] POST %d OK -> %s\n", code, json);
    } else if (code == 401 || code == 403) {
      setBoardLed(40, 0, 0);
      Serial.printf("[DeskSensor][AUTH] HTTP %d rejected: check DESK_SENSOR_TOKEN\n", code);
    } else if (code == 503) {
      Serial.println("[DeskSensor][EXT] HTTP 503: ESP32 extension disabled on Desk Core");
    } else {
      setBoardLed(30, 0, 12);
      Serial.printf("[DeskSensor][ERR] POST failed code=%d\n", code);
    }
    http.end();
  }
}

void httpWorkerTask(void *param) {
  (void)param;
  SensorReportMsg msg = {};
  for (;;) {
    if (gReportQueue != nullptr && xQueueReceive(gReportQueue, &msg, pdMS_TO_TICKS(100)) == pdTRUE) {
      if (msg.isKnob && (millis() - msg.createdMs) > KNOB_PENDING_TTL_MS) {
        Serial.printf("[DeskSensor] Dropped stale knob event (%s)\n", msg.knobEvent);
        continue;
      }
      sendReportBlocking(msg);
    }
  }
}

bool enqueueReport(bool presenceNow, const char* knobEvent = nullptr, int knobSteps = 0) {
  SensorReportMsg msg = {};
  msg.presence = presenceNow;
  msg.createdMs = millis();
  if (knobEvent != nullptr && knobEvent[0] != '\0') {
    msg.isKnob = true;
    strncpy(msg.knobEvent, knobEvent, sizeof(msg.knobEvent) - 1);
    msg.knobEvent[sizeof(msg.knobEvent) - 1] = '\0';
    msg.knobSteps = knobSteps > 0 ? knobSteps : 1;
    // 按钮审批事件仅在 5s 内新鲜已知 pendingAskId 时显式绑定，避免陈旧被动心跳误绑已过期提问
    if (isPriorityButtonEvent(msg.knobEvent)) {
      portENTER_CRITICAL(&gKnobMux);
      if (gLastPendingAskId[0] != '\0' && (msg.createdMs - gLastPendingAskMs) <= 5000) {
        strncpy(msg.askId, gLastPendingAskId, sizeof(msg.askId) - 1);
        msg.askId[sizeof(msg.askId) - 1] = '\0';
      }
      portEXIT_CRITICAL(&gKnobMux);
    }
  }

  // 断网/队列满时暂存旋钮事件（带 10s TTL，且低优先级旋转绝不覆盖已暂存的按钮审批）
  auto cacheKnobIfAllowed = [&]() {
    if (!msg.isKnob) return;
    if (hasPendingKnob && isPriorityButtonEvent(pendingKnobMsg.knobEvent) && !isPriorityButtonEvent(msg.knobEvent)) {
      return;
    }
    pendingKnobMsg = msg;
    hasPendingKnob = true;
  };

  if (WiFi.status() != WL_CONNECTED) {
    if (msg.isKnob) {
      cacheKnobIfAllowed();
      Serial.printf("[DeskSensor] Wi-Fi offline, cached knob event (%s)\n", msg.knobEvent);
    }
    return false;
  }

  if (gReportQueue == nullptr) return false;
  if (xQueueSend(gReportQueue, &msg, 0) == pdTRUE) {
    return true;
  }
  if (msg.isKnob) {
    cacheKnobIfAllowed();
    Serial.printf("[DeskSensor] Report queue busy, cached knob event (%s)\n", msg.knobEvent);
  }
  return false;
}

void flushPendingKnob(unsigned long now) {
  if (!hasPendingKnob) return;
  if ((now - pendingKnobMsg.createdMs) > KNOB_PENDING_TTL_MS) {
    hasPendingKnob = false;
    Serial.println("[DeskSensor] Pending knob event expired (>10s)");
    return;
  }
  if (WiFi.status() != WL_CONNECTED || gReportQueue == nullptr) return;
  if (xQueueSend(gReportQueue, &pendingKnobMsg, 0) == pdTRUE) {
    hasPendingKnob = false;
  }
}

void tickKnobEvents(unsigned long now) {
  // 1. 旋转脉冲 120ms 合并上报
  if ((now - lastKnobFlushMs) >= KNOB_COALESCE_MS) {
    portENTER_CRITICAL(&gKnobMux);
    int32_t delta = isrKnobDelta;
    isrKnobDelta = 0;
    portEXIT_CRITICAL(&gKnobMux);
    if (delta != 0) {
      lastKnobFlushMs = now;
      int steps = abs((int)delta);
      if (steps > 3) steps = 3;
      enqueueReport(lastPresence, delta > 0 ? "cw" : "ccw", steps);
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
      enqueueReport(lastPresence, "long_press", 1);
    } else if (!pressedNow && swStablePressed) {
      swStablePressed = false;
      if (!swLongFired) {
        enqueueReport(lastPresence, "click", 1);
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

  gReportQueue = xQueueCreate(8, sizeof(SensorReportMsg));
  if (gReportQueue != nullptr) {
    // 后台任务钉在 Core 0，避免阻塞 Core 1 的 loop() 旋钮与雷达实时采样
    xTaskCreatePinnedToCore(httpWorkerTask, "desk_http", 6144, nullptr, 1, &gHttpTaskHandle, 0);
  }

  WiFi.onEvent(onWifiEvent);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  Serial.printf("[DeskSensor] Booting, SSID=%s, sht30=%d, bh1750=%d\n", WIFI_SSID, hasSht30 ? 1 : 0, hasBh1750 ? 1 : 0);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  gWifiConnecting = true;
  lastWifiAttemptMs = millis();

  lastPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  pendingCandidate = lastPresence;
}

void loop() {
  unsigned long now = millis();
  tickWifiNonBlocking(now);
  flushPendingKnob(now);
  tickKnobEvents(now);

  bool rawPresence = (digitalRead(PIN_RADAR_OUT) == HIGH);
  if (rawPresence != pendingCandidate) {
    pendingCandidate = rawPresence;
    lastEdgeMs = now;
  }

  if (WiFi.status() == WL_CONNECTED && !hasInitialReport) {
    lastPresence = pendingCandidate;
    if (enqueueReport(lastPresence)) {
      hasInitialReport = true;
      lastReportMs = now;
    }
  } else if (pendingCandidate != lastPresence && (now - lastEdgeMs) >= DEBOUNCE_MS) {
    lastPresence = pendingCandidate;
    enqueueReport(lastPresence);
    lastReportMs = now;
  } else if ((now - lastReportMs) >= HEARTBEAT_MS) {
    enqueueReport(lastPresence);
    lastReportMs = now;
  }

  delay(8);
}
