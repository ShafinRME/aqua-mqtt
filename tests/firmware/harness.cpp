// Runs the firmware's own maths and message code on a normal computer.
// Prints one JSON object, which core.test.ts checks.
#include <cmath>
#include <cstdio>

#include "aqua_core.h"
#include "outbox.h"

static void value(const char* name, float v) {
  if (std::isfinite(v)) printf("\"%s\":%.3f,", name, static_cast<double>(v));
  else printf("\"%s\":null,", name);
}

static const uint32_t kTimeout = 10000;

static long nextSeq(const aqua::Outbox<3>& box, uint32_t now) {
  const aqua::Sample* s = box.next(now, kTimeout);
  return s ? static_cast<long>(s->seq) : -1;
}

static aqua::Sample sample(uint32_t seq) { return {seq, 0, {7, 300, 25}}; }

static void outboxChecks() {
  printf("\"outbox\":{");
  aqua::Outbox<3> box;
  printf("\"empty\":%ld,", nextSeq(box, 0));
  box.push(sample(0));
  box.push(sample(1));
  printf("\"first\":%ld,", nextSeq(box, 0));
  box.markSent(50, 0);
  printf("\"waitsForConfirm\":%ld,", nextSeq(box, 9999));
  printf("\"retryAfterTimeout\":%ld,", nextSeq(box, 10000));
  printf("\"wrongIdIgnored\":%s,", box.confirm(51) ? "false" : "true");
  printf("\"confirmed\":%s,", box.confirm(50) ? "true" : "false");
  printf("\"second\":%ld,", nextSeq(box, 1));
  box.markSent(52, 1);
  box.connectionLost();
  printf("\"resendAfterReconnect\":%ld,", nextSeq(box, 2));

  // Overflow while the oldest is in flight: its late confirmation must not remove another reading.
  aqua::Outbox<3> full;
  for (uint32_t i = 0; i < 3; i++) full.push(sample(i));
  full.markSent(60, 0);
  full.push(sample(3));
  printf("\"lateConfirmIgnored\":%s,", full.confirm(60) ? "false" : "true");
  printf("\"dropped\":%lu,\"sizeAfterDrop\":%lu,", static_cast<unsigned long>(full.dropped()), static_cast<unsigned long>(full.size()));
  printf("\"order\":[");
  for (int i = 0; i < 3; i++) {
    printf("%s%ld", i ? "," : "", nextSeq(full, 0));
    full.markSent(70 + i, 0);
    full.confirm(70 + i);
  }
  printf("],\"emptyAgain\":%ld,", nextSeq(full, 0));

  // millis() wraps to 0 after 49.7 days.
  aqua::Outbox<3> wrap;
  wrap.push(sample(9));
  wrap.markSent(80, 4294967000u);
  printf("\"wrapWaits\":%ld,\"wrapRetries\":%ld},", nextSeq(wrap, 100), nextSeq(wrap, 9800));
}

static void isoTime(const char* name, int64_t ms) {
  char out[32];
  printf("\"%s\":\"%s\",", name, aqua::formatIsoTime(out, sizeof out, ms) ? out : "FAILED");
}

int main() {
  using namespace aqua;
  printf("{");
  value("phNeutral", phFromMillivolts(1650));
  value("phAcid", phFromMillivolts(2190));
  value("phShorted", phFromMillivolts(0));
  value("phUnplugged", phFromMillivolts(3300));
  value("tdsZero", tdsFromMillivolts(0, 25));
  value("tdsOneVolt", tdsFromMillivolts(1000, 25));
  value("tdsOneVoltWarm", tdsFromMillivolts(1000, 35));
  value("tdsNoTemp", tdsFromMillivolts(1000, NAN));
  value("tdsTooHigh", tdsFromMillivolts(3300, 25));
  value("tempGood", checkTemperature(25.5f));
  value("tempUnplugged", checkTemperature(-127));
  value("tempNotReady", checkTemperature(85));
  uint32_t spike[] = {1650, 1651, 4095, 1649, 1650};
  printf("\"median\":%lu,", static_cast<unsigned long>(median(spike, 5)));
  printf("\"medianEmpty\":%lu,", static_cast<unsigned long>(median(nullptr, 0)));

  outboxChecks();
  isoTime("isoStart", 0);
  isoTime("isoLeapDay", 1709251199999LL);
  isoTime("isoNewYear", 1798761600000LL);
  isoTime("isoAfter2038", 2147483648000LL);
  char small[24];
  printf("\"isoSmallBufferFits\":%s,", formatIsoTime(small, sizeof small, 0) ? "true" : "false");

  const char* id = "esp32-well-01";
  const char* boot = "0123456789abcdef";
  const char* time = "2026-12-28T04:00:00.123Z";
  char out[320];
  buildTelemetry(out, sizeof out, id, boot, 4294967295u, time, {7.126f, 319.6f, 25.04f});
  printf("\"good\":%s,", out);
  buildTelemetry(out, sizeof out, id, boot, 0, time, {NAN, INFINITY, NAN});
  printf("\"failedSensors\":%s,", out);
  buildOnline(out, sizeof out, id, time, "esp32-0.3.0", "watchdog", {true, false});
  printf("\"online\":%s,", out);
  buildAck(out, sizeof out, id, boot, true);
  printf("\"ackDone\":%s,", out);
  buildAck(out, sizeof out, id, boot, false);
  printf("\"ackRejected\":%s,", out);
  printf("\"commandIds\":[%d,%d,%d,%d,%d],", validCommandId(boot), validCommandId("0123456789abcde"),
         validCommandId("0123456789abcdef0"), validCommandId("0123456789abc\"},"), validCommandId(nullptr));
  PumpGuard guard(60000);
  printf("\"pump\":[%d,", guard.mustStop(true, true, 5000));  // connected
  printf("%d,", guard.mustStop(true, false, 64999));           // offline, but not long enough
  printf("%d,", guard.mustStop(true, false, 65000));           // offline for 60 s
  printf("%d,", guard.mustStop(false, false, 65000));          // already off
  printf("%d,", guard.mustStop(true, true, 4294967000u));      // connected again, just before millis() wraps
  printf("%d,%d],", guard.mustStop(true, false, 50000), guard.mustStop(true, false, 60000));
  buildConnectionLost(out, sizeof out, id);
  printf("\"lost\":%s,", out);
  char tiny[20];
  printf("\"tinyBufferFits\":%s}\n", buildTelemetry(tiny, sizeof tiny, id, boot, 1, time, {7, 1, 1}) ? "true" : "false");
}
