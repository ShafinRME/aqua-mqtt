// Sensor maths and message building. No Arduino code here, so it can be
// compiled and tested on a normal computer.
#pragma once
#include <cstddef>
#include <cstdint>

namespace aqua {

// NAN means "the sensor failed" and is sent as null.
struct Reading {
  float ph;
  float tdsPpm;
  float tempC;
};

// What the device can switch. Everything is off after a restart.
struct Outputs {
  bool pump;
  bool led;
};

// Stops the pump when nobody can control it any more.
class PumpGuard {
 public:
  explicit PumpGuard(uint32_t limitMs) : limitMs_(limitMs) {}
  // Call often. Returns true when the pump must stop.
  bool mustStop(bool pumpOn, bool connected, uint32_t nowMs) {
    if (connected) lastContactMs_ = nowMs;
    return pumpOn && nowMs - lastContactMs_ >= limitMs_;
  }

 private:
  const uint32_t limitMs_;
  uint32_t lastContactMs_ = 0;
};

// Command IDs are 16 lowercase hex characters. They are copied into our answer, so check them.
bool validCommandId(const char* id);

// Middle value of the samples. Unlike an average, one electrical spike cannot move it.
// Sorts the array in place.
uint32_t median(uint32_t* samples, size_t count);

// Straight line through the calibration: 1650 mV is pH 7, and each pH step is 180 mV.
// These values fit the simulated probe; a real probe needs its own calibration.
float phFromMillivolts(float mv);

// Common analog TDS probe formula, corrected for water temperature.
// Uses 25 C when the temperature sensor has failed.
float tdsFromMillivolts(float mv, float tempC);

// DS18B20 error values (-127 disconnected, 85 power-on) become NAN.
float checkTemperature(float tempC);

// UTC time such as 2026-12-28T04:00:00.123Z. `out` needs 25 bytes.
bool formatIsoTime(char* out, size_t size, int64_t epochMs);

// Each writes JSON to `out` and returns false if it did not fit.
bool buildTelemetry(char* out, size_t size, const char* deviceId, const char* bootId, uint32_t seq,
                    const char* isoTime, const Reading& reading);
bool buildOnline(char* out, size_t size, const char* deviceId, const char* isoTime, const char* firmware,
                 const char* bootReason, const Outputs& outputs);
bool buildAck(char* out, size_t size, const char* deviceId, const char* commandId, bool done);
bool buildConnectionLost(char* out, size_t size, const char* deviceId);

}  // namespace aqua
