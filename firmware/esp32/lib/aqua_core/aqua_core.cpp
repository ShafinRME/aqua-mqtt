#include "aqua_core.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace aqua {
namespace {

constexpr float kPhNeutralMv = 1650.0f;
constexpr float kPhMvPerStep = 180.0f;
constexpr float kTdsMaxMv = 2500.0f;  // the probe gives at most 2300 mV

bool fits(int written, size_t size) { return written >= 0 && static_cast<size_t>(written) < size; }

void number(char* out, size_t size, float value, int decimals) {
  if (std::isfinite(value)) {
    snprintf(out, size, "%.*f", decimals, static_cast<double>(value));
  } else {
    snprintf(out, size, "null");
  }
}

}  // namespace

bool validCommandId(const char* id) {
  return id != nullptr && strlen(id) == 16 && strspn(id, "0123456789abcdef") == 16;
}

uint32_t median(uint32_t* samples, size_t count) {
  if (count == 0) return 0;
  std::sort(samples, samples + count);
  return samples[count / 2];
}

float phFromMillivolts(float mv) {
  const float ph = 7.0f + (kPhNeutralMv - mv) / kPhMvPerStep;
  // Outside 0-14 is impossible, so the probe is unplugged or shorted.
  return ph >= 0.0f && ph <= 14.0f ? ph : NAN;
}

float tdsFromMillivolts(float mv, float tempC) {
  if (!(mv >= 0.0f && mv <= kTdsMaxMv)) return NAN;
  const float temp = std::isfinite(tempC) ? tempC : 25.0f;
  const float factor = 1.0f + 0.02f * (temp - 25.0f);
  if (factor <= 0.0f) return NAN;
  const float v = mv / 1000.0f / factor;
  const float tds = (133.42f * v * v * v - 255.86f * v * v + 857.39f * v) * 0.5f;
  return tds >= 0.0f && tds <= 10000.0f ? tds : NAN;
}

float checkTemperature(float tempC) {
  // Water is never 85 C here, so that exact value means the sensor was not ready.
  return tempC >= -20.0f && tempC <= 100.0f && tempC != 85.0f ? tempC : NAN;
}

bool formatIsoTime(char* out, size_t size, int64_t epochMs) {
  if (epochMs < 0) return false;
  const int64_t days = epochMs / 86400000;
  const unsigned ms = static_cast<unsigned>(epochMs % 86400000);
  // Days since 1970 to a calendar date, counting years from March so that a leap day comes last.
  const int64_t z = days + 719468;
  const int64_t era = z / 146097;
  const unsigned dayOfEra = static_cast<unsigned>(z - era * 146097);
  const unsigned yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146096) / 365;
  const unsigned dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100);
  const unsigned m = (5 * dayOfYear + 2) / 153;
  const unsigned day = dayOfYear - (153 * m + 2) / 5 + 1;
  const unsigned month = m < 10 ? m + 3 : m - 9;
  const unsigned year = static_cast<unsigned>(era * 400) + yearOfEra + (month <= 2 ? 1 : 0);
  return fits(snprintf(out, size, "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ", year, month, day, ms / 3600000,
                       ms / 60000 % 60, ms / 1000 % 60, ms % 1000),
              size);
}

bool buildTelemetry(char* out, size_t size, const char* deviceId, const char* bootId, uint32_t seq,
                    const char* isoTime, const Reading& reading) {
  char ph[16], tds[16], temp[16];
  number(ph, sizeof ph, reading.ph, 2);
  number(tds, sizeof tds, reading.tdsPpm, 0);
  number(temp, sizeof temp, reading.tempC, 1);
  return fits(snprintf(out, size,
                       "{\"v\":1,\"deviceId\":\"%s\",\"bootId\":\"%s\",\"seq\":%lu,\"ts\":\"%s\","
                       "\"metrics\":{\"ph\":%s,\"tdsPpm\":%s,\"tempC\":%s}}",
                       deviceId, bootId, static_cast<unsigned long>(seq), isoTime, ph, tds, temp),
              size);
}

bool buildOnline(char* out, size_t size, const char* deviceId, const char* isoTime, const char* firmware,
                 const char* bootReason, const Outputs& outputs) {
  return fits(snprintf(out, size,
                       "{\"v\":1,\"deviceId\":\"%s\",\"state\":\"online\",\"ts\":\"%s\",\"firmware\":\"%s\","
                       "\"bootReason\":\"%s\",\"outputs\":{\"pump\":%s,\"led\":%s}}",
                       deviceId, isoTime, firmware, bootReason, outputs.pump ? "true" : "false",
                       outputs.led ? "true" : "false"),
              size);
}

bool buildAck(char* out, size_t size, const char* deviceId, const char* commandId, bool done) {
  return fits(snprintf(out, size, "{\"v\":1,\"deviceId\":\"%s\",\"id\":\"%s\",\"result\":\"%s\"}", deviceId, commandId,
                       done ? "done" : "rejected"),
              size);
}

bool buildConnectionLost(char* out, size_t size, const char* deviceId) {
  return fits(snprintf(out, size, "{\"v\":1,\"deviceId\":\"%s\",\"state\":\"offline\",\"reason\":\"connection_lost\"}",
                       deviceId),
              size);
}

}  // namespace aqua
