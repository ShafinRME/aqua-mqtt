// The message format shared by devices, backend and dashboard.
import { z } from "zod";

export const TOPIC_ROOT = "aquamqtt/v1";

// Lowercase letters, digits and single hyphens. This also keeps the MQTT
// characters "/", "+" and "#" out of topics.
export const idSchema = z.string().max(40).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

// null means "the sensor failed", which is different from a reading of 0.
export const waterMetricsSchema = z.object({
  ph: z.number().min(0).max(14).nullable(),
  tdsPpm: z.number().min(0).max(10_000).nullable(),
  tempC: z.number().min(-20).max(100).nullable(),
});
export const energyMetricsSchema = z.object({
  voltageV: z.number().min(0).max(1000).nullable(), // the lowest phase
  currentA: z.number().min(0).max(10_000).nullable(), // the highest phase
  powerKw: z.number().min(-10_000).max(10_000).nullable(),
  powerFactor: z.number().min(-1).max(1).nullable(),
  energyKwh: z.number().min(0).nullable(), // the meter's counter
});

// Unknown fields are removed, not refused, so newer firmware can add a field
// before the backend is updated.
export const telemetrySchema = z.object({
  v: z.literal(1),
  deviceId: idSchema,
  // bootId + seq identify one reading, so a repeated delivery can be ignored.
  bootId: z.string().regex(/^[a-f0-9]{16}$/),
  seq: z.int().nonnegative(),
  ts: z.iso.datetime(),
  metrics: z.union([waterMetricsSchema, energyMetricsSchema]),
});

// Things a device can switch on and off.
export const OUTPUTS = ["pump", "led"] as const;
export type Output = (typeof OUTPUTS)[number];

export const commandSchema = z.object({
  v: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{16}$/),
  target: z.enum(OUTPUTS),
  on: z.boolean(),
});

/** The device's answer to a command. */
export const ackSchema = z.object({
  v: z.literal(1),
  deviceId: idSchema,
  id: z.string().regex(/^[a-f0-9]{16}$/),
  result: z.enum(["done", "rejected"]),
});

export const statusSchema = z.discriminatedUnion("state", [
  z.object({
    v: z.literal(1),
    deviceId: idSchema,
    state: z.literal("online"),
    ts: z.iso.datetime(),
    firmware: z.string().max(40),
    // Why the device last started. "watchdog" means it froze and restarted itself.
    bootReason: z.enum(["power_on", "software", "crash", "watchdog", "brownout", "other"]).optional().catch("other"),
    outputs: z.object({ pump: z.boolean(), led: z.boolean() }).optional(),
  }),
  // No time here: a "connection_lost" message is written before the loss happens.
  z.object({ v: z.literal(1), deviceId: idSchema, state: z.literal("offline"), reason: z.enum(["shutdown", "connection_lost"]) }),
]);

export type WaterMetrics = z.infer<typeof waterMetricsSchema>;
export type EnergyMetrics = z.infer<typeof energyMetricsSchema>;
export type Metric = keyof WaterMetrics | keyof EnergyMetrics;
export type DeviceKind = "water" | "energy";
export type Telemetry = z.infer<typeof telemetrySchema>;
export type Status = z.infer<typeof statusSchema>;
export type Command = z.infer<typeof commandSchema>;
export type Ack = z.infer<typeof ackSchema>;

export const CHANNELS = ["telemetry", "status", "command", "ack"] as const;
export type Channel = (typeof CHANNELS)[number];

export const topicFor = (site: string, deviceId: string, channel: Channel) =>
  `${TOPIC_ROOT}/${idSchema.parse(site)}/${idSchema.parse(deviceId)}/${channel}`;

export type DeviceMessage =
  | { ok: true; site: string; channel: "telemetry"; data: Telemetry }
  | { ok: true; site: string; channel: "status"; data: Status }
  | { ok: true; site: string; channel: "ack"; data: Ack }
  | { ok: false; error: string };

/** Checks a message from a device. Never throws, because devices can send anything. */
export function parseDeviceMessage(topic: string, payload: Uint8Array): DeviceMessage {
  const parts = topic.split("/");
  const [root, version, site = "", deviceId, channel] = parts;
  if (parts.length !== 5 || `${root}/${version}` !== TOPIC_ROOT || !idSchema.safeParse(site).success) {
    return { ok: false, error: "unexpected topic" };
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  // The broker lets a device use only its own topic, so the topic is the trusted ID.
  const finish = <T extends { deviceId: string }>(result: z.ZodSafeParseResult<T>) => {
    if (!result.success) return { ok: false as const, error: z.prettifyError(result.error) };
    if (result.data.deviceId !== deviceId) return { ok: false as const, error: "deviceId does not match topic" };
    return { ok: true as const, site, data: result.data };
  };
  if (channel === "telemetry") {
    const r = finish(telemetrySchema.safeParse(json));
    return r.ok ? { ...r, channel } : r;
  }
  if (channel === "status") {
    const r = finish(statusSchema.safeParse(json));
    return r.ok ? { ...r, channel } : r;
  }
  if (channel === "ack") {
    const r = finish(ackSchema.safeParse(json));
    return r.ok ? { ...r, channel } : r;
  }
  return { ok: false, error: "unexpected channel" };
}
