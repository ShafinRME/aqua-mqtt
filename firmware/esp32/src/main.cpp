// AquaMQTT water node: publishes pH, TDS and temperature over MQTT, and switches a pump and an LED.
#include <Arduino.h>
#include <DallasTemperature.h>
#include <OneWire.h>
#include <WiFi.h>
#include <aqua_core.h>
#include <cJSON.h>
#include <esp_random.h>
#include <esp_sntp.h>
#include <esp_task_wdt.h>
#include <mqtt_client.h>
#include <outbox.h>
#include <stdarg.h>
#include <sys/time.h>

#include <atomic>

#include "secrets.h"  // created by `pnpm run setup`; never commit it

namespace {

constexpr char kFirmware[] = "esp32-0.4.0";
constexpr uint8_t kPhPin = 34;   // ADC1 pins: ADC2 does not work while Wi-Fi is on
constexpr uint8_t kTdsPin = 35;
constexpr uint8_t kTempPin = 4;
constexpr uint8_t kConnectedPin = 2;  // LED: on = connected to the broker
constexpr uint8_t kPumpPin = 18;      // pump relay
constexpr uint8_t kLedPin = 19;       // LED switched from the dashboard
constexpr uint32_t kIntervalMs = 5000;
constexpr size_t kSamples = 15;
constexpr int64_t kValidTimeMs = 1767225600000LL;  // 2026-01-01; earlier means the clock is not set
constexpr size_t kQueueSize = 720;                 // one hour of readings, kept in memory
constexpr uint32_t kConfirmTimeoutMs = 15000;
constexpr uint32_t kWifiRetryMs = 30000;
constexpr uint32_t kWatchdogSeconds = 20;          // longer than any normal wait in loop()
constexpr uint32_t kPumpOfflineLimitMs = 60000;

OneWire oneWire(kTempPin);
DallasTemperature temperature(&oneWire);

esp_mqtt_client_handle_t client = nullptr;
std::atomic<bool> connected{false};  // written by the MQTT task, read by loop()

aqua::Outbox<kQueueSize> outbox;      // used only by loop()
QueueHandle_t confirmedIds = nullptr;  // message IDs passed from the MQTT task to loop()
bool simulated = false;

struct Command {
  char id[17];
  enum { kPump, kLed, kUnknown } target;
  bool on;
};
QueueHandle_t commands = nullptr;     // passed from the MQTT task to loop()
std::atomic<bool> statusDue{false};
aqua::Outputs outputs = {false, false};  // used only by loop()
aqua::PumpGuard pumpGuard(kPumpOfflineLimitMs);

char bootId[17];
char telemetryTopic[96];
char statusTopic[96];
char commandTopic[96];
char ackTopic[96];
char clientId[82];
char lastWill[160];
uint32_t seq = 0;
uint32_t lastReadingMs = 0;

// One write per line, so lines from the two tasks do not mix.
__attribute__((format(printf, 1, 2))) void logLine(const char* format, ...) {
  char line[400];
  va_list args;
  va_start(args, format);
  int length = vsnprintf(line, sizeof line - 2, format, args);
  va_end(args);
  if (length < 0) return;
  length = min(length, static_cast<int>(sizeof line) - 3);
  memcpy(line + length, "\r\n", 2);
  Serial.write(reinterpret_cast<const uint8_t*>(line), length + 2);
}

int64_t nowEpochMs() {
  timeval now;
  gettimeofday(&now, nullptr);
  return static_cast<int64_t>(now.tv_sec) * 1000 + now.tv_usec / 1000;
}

bool clockReady() { return nowEpochMs() >= kValidTimeMs; }

const char* bootReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "power_on";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "crash";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "watchdog";
    case ESP_RST_BROWNOUT: return "brownout";
    default: return "other";
  }
}

float readMillivolts(uint8_t pin) {
  uint32_t samples[kSamples];
  for (uint32_t& sample : samples) {
    // analogReadMilliVolts corrects a real chip's uneven ADC. Wokwi's ADC is already
    // perfectly even, so there the same correction would add an error.
    sample = simulated ? analogRead(pin) * 3300UL / 4095UL : analogReadMilliVolts(pin);
    delay(2);
  }
  return static_cast<float>(aqua::median(samples, kSamples));
}

aqua::Reading readSensors() {
  temperature.requestTemperatures();
  const float tempC = aqua::checkTemperature(temperature.getTempCByIndex(0));
  return {aqua::phFromMillivolts(readMillivolts(kPhPin)), aqua::tdsFromMillivolts(readMillivolts(kTdsPin), tempC), tempC};
}

// Reads a command and hands it to loop(). A message that is not a valid command is ignored:
// without a correct ID there is nothing to answer.
void receiveCommand(const char* data, int length) {
  cJSON* json = cJSON_ParseWithLength(data, length);
  const cJSON* id = cJSON_GetObjectItemCaseSensitive(json, "id");
  const cJSON* target = cJSON_GetObjectItemCaseSensitive(json, "target");
  const cJSON* on = cJSON_GetObjectItemCaseSensitive(json, "on");
  if (cJSON_IsString(id) && aqua::validCommandId(id->valuestring) && cJSON_IsString(target) && cJSON_IsBool(on)) {
    Command command = {};
    memcpy(command.id, id->valuestring, sizeof command.id);
    command.target = strcmp(target->valuestring, "pump") == 0  ? Command::kPump
                     : strcmp(target->valuestring, "led") == 0 ? Command::kLed
                                                               : Command::kUnknown;
    command.on = cJSON_IsTrue(on);
    if (xQueueSend(commands, &command, 0) != pdTRUE) logLine("[command] too many at once; ignored");
  } else {
    logLine("[command] not valid; ignored");
  }
  cJSON_Delete(json);
}

// Runs in the MQTT task, so it must be short and must not block.
void onMqttEvent(void*, esp_event_base_t, int32_t eventId, void* eventData) {
  const auto* event = static_cast<esp_mqtt_event_handle_t>(eventData);
  switch (static_cast<esp_mqtt_event_id_t>(eventId)) {
    case MQTT_EVENT_CONNECTED: {
      connected = true;
      digitalWrite(kConnectedPin, HIGH);
      logLine("[mqtt] connected");
      esp_mqtt_client_subscribe(event->client, commandTopic, 0);
      statusDue = true;
      break;
    }
    case MQTT_EVENT_DISCONNECTED:
      connected = false;
      digitalWrite(kConnectedPin, LOW);
      logLine("[mqtt] disconnected; readings are being kept, retrying");
      break;
    case MQTT_EVENT_PUBLISHED:
      xQueueSend(confirmedIds, &event->msg_id, 0);  // if full, the reading is just sent again
      break;
    case MQTT_EVENT_DATA:
      // Our commands fit in one piece; anything longer is not a command.
      if (event->data_len == event->total_data_len) receiveCommand(event->data, event->data_len);
      break;
    case MQTT_EVENT_ERROR:
      if (event->error_handle->error_type == MQTT_ERROR_TYPE_CONNECTION_REFUSED) {
        logLine("[mqtt] login refused (code %d)", event->error_handle->connect_return_code);
      } else if (event->error_handle->esp_tls_stack_err != 0 || event->error_handle->esp_tls_cert_verify_flags != 0) {
        logLine("[mqtt] encryption failed (error -0x%x, certificate flags 0x%x)", -event->error_handle->esp_tls_stack_err,
                event->error_handle->esp_tls_cert_verify_flags);
      } else {
        logLine("[mqtt] cannot reach %s:%d", FW_MQTT_HOST, FW_MQTT_PORT);
      }
      break;
    default:
      break;
  }
}

void joinWifi() {
  WiFi.disconnect();
  // Wokwi's network is always on channel 6; naming it skips a slow scan. 0 = search all channels.
  WiFi.begin(FW_WIFI_SSID, FW_WIFI_PASS, simulated ? 6 : 0);
}

void startMqtt() {
  esp_mqtt_client_config_t config = {};
  config.host = FW_MQTT_HOST;
  config.port = FW_MQTT_PORT;
  config.transport = MQTT_TRANSPORT_OVER_SSL;
  config.cert_pem = FW_MQTT_CA;  // refuse any broker that this CA did not sign
  config.client_id = clientId;
  config.username = FW_DEVICE_ID;
  config.password = FW_MQTT_PASSWORD;
  config.keepalive = 15;
  config.network_timeout_ms = simulated ? 20000 : 10000;  // the encrypted handshake is slow in the simulator
  // A random part stops many devices from reconnecting at the same moment after an outage.
  config.reconnect_timeout_ms = 3000 + esp_random() % 3000;
  // The broker publishes this for us if we lose power or network.
  config.lwt_topic = statusTopic;
  config.lwt_msg = lastWill;
  config.lwt_qos = 1;
  config.lwt_retain = 1;
  client = esp_mqtt_client_init(&config);
  if (client == nullptr) {
    logLine("[mqtt] could not start; restarting");
    delay(1000);
    ESP.restart();
  }
  esp_mqtt_client_register_event(client, MQTT_EVENT_ANY, onMqttEvent, nullptr);
  esp_mqtt_client_start(client);
}

void applyOutputs() {
  digitalWrite(kPumpPin, outputs.pump);
  digitalWrite(kLedPin, outputs.led);
  statusDue = true;
}

void handleCommands() {
  Command command;
  while (xQueueReceive(commands, &command, 0) == pdTRUE) {
    const bool known = command.target != Command::kUnknown;
    if (known) {
      (command.target == Command::kPump ? outputs.pump : outputs.led) = command.on;
      applyOutputs();
      logLine("[command] %s %s", command.target == Command::kPump ? "pump" : "led", command.on ? "on" : "off");
    }
    char payload[160];
    if (aqua::buildAck(payload, sizeof payload, FW_DEVICE_ID, command.id, known)) {
      esp_mqtt_client_publish(client, ackTopic, payload, 0, 1, 0);
    }
  }
  if (pumpGuard.mustStop(outputs.pump, connected, millis())) {
    outputs.pump = false;
    applyOutputs();
    logLine("[safety] no connection for %lu s; pump stopped", static_cast<unsigned long>(kPumpOfflineLimitMs / 1000));
  }
}

// Tells everyone we are online and what is switched on. Retained, so late subscribers see it too.
void sendStatus() {
  if (!connected || !statusDue.exchange(false)) return;
  char now[32], payload[320];
  if (aqua::formatIsoTime(now, sizeof now, nowEpochMs()) &&
      aqua::buildOnline(payload, sizeof payload, FW_DEVICE_ID, now, kFirmware, bootReason(), outputs)) {
    esp_mqtt_client_publish(client, statusTopic, payload, 0, 1, 1);
  }
}

void takeReading() {
  outbox.push({seq++, nowEpochMs(), readSensors()});
  if (!connected) logLine("[node] offline: %u readings waiting, %lu dropped", outbox.size(),
                          static_cast<unsigned long>(outbox.dropped()));
}

void sendWaiting() {
  int id;
  while (xQueueReceive(confirmedIds, &id, 0) == pdTRUE) outbox.confirm(id);
  if (!connected) {
    outbox.connectionLost();
    return;
  }
  const aqua::Sample* sample = outbox.next(millis(), kConfirmTimeoutMs);
  if (sample == nullptr) return;
  char time[32], payload[320];
  if (!aqua::formatIsoTime(time, sizeof time, sample->epochMs) ||
      !aqua::buildTelemetry(payload, sizeof payload, FW_DEVICE_ID, bootId, sample->seq, time, sample->reading)) {
    return;  // cannot happen: the buffers fit the longest possible message
  }
  const int messageId = esp_mqtt_client_publish(client, telemetryTopic, payload, 0, 1, 0);
  if (messageId < 0) return;
  logLine("[node] sent #%lu, %u waiting", static_cast<unsigned long>(sample->seq), outbox.size() - 1);
  outbox.markSent(messageId, millis());
}

// The Wi-Fi library reconnects by itself; this starts again if it has been stuck for a while.
void keepWifiAlive() {
  static uint32_t lastOkMs = 0;
  if (WiFi.status() == WL_CONNECTED) {
    lastOkMs = millis();
  } else if (millis() - lastOkMs >= kWifiRetryMs) {
    lastOkMs = millis();
    logLine("[wifi] still offline; joining again");
    joinWifi();
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  simulated = strcmp(FW_WIFI_SSID, "Wokwi-GUEST") == 0;
  for (const uint8_t pin : {kConnectedPin, kPumpPin, kLedPin}) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, LOW);
  }
  temperature.begin();
  confirmedIds = xQueueCreate(16, sizeof(int));
  commands = xQueueCreate(8, sizeof(Command));

  snprintf(bootId, sizeof bootId, "%08lx%08lx", static_cast<unsigned long>(esp_random()),
           static_cast<unsigned long>(esp_random()));
  snprintf(telemetryTopic, sizeof telemetryTopic, "aquamqtt/v1/%s/%s/telemetry", FW_SITE, FW_DEVICE_ID);
  snprintf(statusTopic, sizeof statusTopic, "aquamqtt/v1/%s/%s/status", FW_SITE, FW_DEVICE_ID);
  snprintf(commandTopic, sizeof commandTopic, "aquamqtt/v1/%s/%s/command", FW_SITE, FW_DEVICE_ID);
  snprintf(ackTopic, sizeof ackTopic, "aquamqtt/v1/%s/%s/ack", FW_SITE, FW_DEVICE_ID);
  snprintf(clientId, sizeof clientId, "%s-%s", FW_SITE, FW_DEVICE_ID);
  aqua::buildConnectionLost(lastWill, sizeof lastWill, FW_DEVICE_ID);

  logLine("[node] %s, firmware %s, started after: %s", FW_DEVICE_ID, kFirmware, bootReason());
  logLine("[wifi] joining %s", FW_WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  joinWifi();
  sntp_set_sync_interval(10 * 60 * 1000);  // correct the clock every 10 minutes
  configTime(0, 0, "pool.ntp.org", "time.google.com");  // UTC

  // If loop() stops for this long, the chip restarts itself.
  esp_task_wdt_init(kWatchdogSeconds, true);
  esp_task_wdt_add(nullptr);
}

void loop() {
  esp_task_wdt_reset();
  keepWifiAlive();

  // For testing the watchdog in the simulator only: type h to freeze the program.
  if (simulated && Serial.available() && Serial.read() == 'h') {
    logLine("[test] frozen; the watchdog should restart the chip in %lu s", static_cast<unsigned long>(kWatchdogSeconds));
    while (true) {
    }
  }

  // Each reading carries its time, so wait for Wi-Fi and the clock before the first one.
  if (client == nullptr) {
    static uint32_t lastNoteMs = 0;
    if (WiFi.status() == WL_CONNECTED && clockReady()) {
      logLine("[wifi] joined, address %s", WiFi.localIP().toString().c_str());
      startMqtt();
    } else if (millis() - lastNoteMs >= 3000) {
      lastNoteMs = millis();
      logLine(WiFi.status() == WL_CONNECTED ? "[time] waiting for internet time" : "[wifi] waiting");
    }
    delay(50);
    return;
  }

  // Keep measuring while offline.
  if (seq == 0 || millis() - lastReadingMs >= kIntervalMs) {
    lastReadingMs = millis();
    takeReading();
  }
  handleCommands();
  sendStatus();
  sendWaiting();
  delay(10);
}
