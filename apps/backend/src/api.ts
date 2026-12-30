// REST API, live updates and the dashboard's files. Everything under /api needs a
// login, except logging in and the health check.
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { type DeviceKind, idSchema, OUTPUTS } from "@aqua/contracts";
import cookie from "@fastify/cookie";
import serveStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { endSession, findSession, login, SESSION_HOURS, type User } from "./auth.ts";
import { CommandError, recentCommands, sendCommand } from "./commands.ts";
import { WindowLimiter } from "./rate-limit.ts";
import { acknowledgeAlarm, ALARM_COLUMNS, type LiveEvent, METRIC_COLUMNS, selectMetrics } from "./store.ts";

const DASHBOARD = fileURLToPath(new URL("../../dashboard/dist/", import.meta.url));
const COOKIE = "aqua_session";
const MAX_REQUESTS_PER_MINUTE = 1200; // for each address; an open dashboard needs about 50
const MAX_COMMANDS_PER_MINUTE = 30; // for each user
const MAX_LIVE_CLIENTS = 50;
const MAX_UNSENT_BYTES = 1_000_000;
const SILENT_AFTER = "60 seconds";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const SECURITY_HEADERS = {
  // Only our own files may run, and no other site may show the dashboard in a frame.
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; " +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
// A longer delay means a slow device clock, or readings that were stored during an outage.
const LATE_AFTER_SECONDS = 60;
// Chart range in minutes -> seconds per point. More points than pixels would not be visible.
const HISTORY_STEPS = { 15: 10, 60: 20, 360: 90, 1440: 360 } as const;

const loginBody = z.strictObject({ username: z.string().trim().toLowerCase().min(1).max(40), password: z.string().min(1).max(200) });
const deviceParams = z.object({ deviceId: idSchema });
const alarmParams = z.object({ id: z.coerce.number().int().min(1).max(2_147_483_647) });
const commandBody = z.strictObject({ target: z.enum(OUTPUTS), on: z.boolean() });
const historyQuery = z.strictObject({ minutes: z.enum(["15", "60", "360", "1440"]).default("60") });
const readingsQuery = z.strictObject({
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});
const alarmsQuery = z.strictObject({
  state: z.enum(["active", "all"]).default("active"),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const allMetrics = [...METRIC_COLUMNS.water, ...METRIC_COLUMNS.energy];

export interface ApiOptions {
  db: Pool;
  site: string;
  broker: { readonly connected: boolean; publish: (topic: string, payload: string) => Promise<void> };
  log?: (message: string) => void;
  /** How often live connections are checked. */
  heartbeatMs?: number;
}

export type Api = FastifyInstance & { sendLive: (event: LiveEvent) => void };

export function createApi({ db, site, broker, log, heartbeatMs = 15_000 }: ApiOptions): Api {
  const app = Fastify({ forceCloseConnections: true, bodyLimit: 16_384 });
  const logins = new WindowLimiter(15 * 60_000);
  const requests = new WindowLimiter(60_000);
  app.removeContentTypeParser("text/plain"); // JSON only: a form on another site cannot send JSON

  app.addHook("onRequest", async (request, reply) => {
    reply.headers(SECURITY_HEADERS);
    // Stops another website from reaching this API through its own domain name (DNS rebinding).
    if (!LOCAL_HOSTS.has(request.hostname)) return reply.code(403).send({ error: "host not allowed" });
    if (!requests.allow(request.ip, MAX_REQUESTS_PER_MINUTE)) {
      return reply.code(429).header("retry-after", "60").send({ error: "Too many requests. Wait a minute and try again." });
    }
    // A request that changes something must come from our own page (CSRF).
    const readOnly = request.method === "GET" || request.method === "HEAD";
    if (!readOnly && request.headers.origin !== `${request.protocol}://${request.host}`) {
      return reply.code(403).send({ error: "origin not allowed" });
    }
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not found" }));
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: z.prettifyError(error) });
    if (error instanceof CommandError) return reply.code(error.statusCode).send({ error: error.message });
    if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: error.message });
    // Details go to the log only: they could tell an attacker about our database.
    log?.(`API error: ${JSON.stringify(error.message)}`);
    return reply.code(503).send({ error: "temporarily unavailable" });
  });

  app.register(cookie);
  if (existsSync(DASHBOARD)) app.register(serveStatic, { root: DASHBOARD });

  app.get("/api/health", async (_request, reply) => {
    const database = await db.query("SELECT 1").then(() => true, () => false);
    const { connected } = broker;
    return reply.code(database && connected ? 200 : 503).send({ database, broker: connected });
  });

  app.post("/api/login", async (request, reply) => {
    const { username, password } = loginBody.parse(request.body);
    const userKey = `${request.ip} ${username}`;
    if (!logins.allow(request.ip, 30) || !logins.allow(userKey, 5)) {
      log?.(`too many login attempts for ${JSON.stringify(username)}`);
      return reply.code(429).send({ error: "Too many attempts. Wait 15 minutes and try again." });
    }
    const session = await login(db, username, password);
    if (!session) return reply.code(401).send({ error: "The username or password is wrong." });
    logins.forget(userKey);
    logins.forget(request.ip);
    reply.setCookie(COOKIE, session.token, {
      httpOnly: true, // scripts cannot read it
      sameSite: "strict", // other sites cannot use it
      secure: request.protocol === "https",
      path: "/api",
      maxAge: SESSION_HOURS * 3600,
    });
    return session.user;
  });

  // Live updates use Server-Sent Events: one long response that browsers reopen by themselves.
  const clients = new Map<ServerResponse, string>(); // connection -> session token
  const write = (text: string) => {
    for (const client of clients.keys()) {
      // A client that reads too slowly is dropped, so it cannot fill our memory.
      if (client.writableLength > MAX_UNSENT_BYTES) client.destroy();
      else client.write(text);
    }
  };
  const sendLive = ({ type, data }: LiveEvent) => write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const heartbeat = setInterval(() => {
    write(": still here\n\n");
    // The login was checked when the connection opened; it may have ended since.
    for (const [client, token] of clients) {
      findSession(db, token).then((user) => { if (!user) client.end(); }, () => {});
    }
  }, heartbeatMs);
  app.addHook("preClose", async () => {
    clearInterval(heartbeat);
    for (const client of clients.keys()) client.end();
  });

  app.register(async (secured) => {
    const users = new WeakMap<FastifyRequest, User>();
    secured.addHook("onRequest", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const user = await findSession(db, request.cookies[COOKIE]);
      if (!user) return reply.code(401).send({ error: "please log in" });
      users.set(request, user);
    });

    const requireOperator = async (request: FastifyRequest, reply: FastifyReply) => {
      if (users.get(request)?.role !== "operator") return reply.code(403).send({ error: "Only operators can do this." });
    };

    secured.get("/api/session", async (request) => ({ ...users.get(request), site }));

    secured.post("/api/logout", async (request, reply) => {
      const token = request.cookies[COOKIE]!;
      await endSession(db, token);
      for (const [client, owner] of clients) if (owner === token) client.end();
      return reply.clearCookie(COOKIE, { path: "/api" }).code(204).send();
    });

    secured.get("/api/devices", async () => {
      const { rows } = await db.query(
        `SELECT d.device_id AS "deviceId", d.kind, d.state, d.state_reason AS "stateReason", d.state_since AS "stateSince",
           d.firmware, d.boot_reason AS "bootReason", d.last_seen_at AS "lastSeenAt",
           d.pump_on AS "pumpOn", d.led_on AS "ledOn",
           -- Connected, but sending nothing: for example a program that is stuck
           (d.state = 'online' AND coalesce(d.last_seen_at, d.state_since) < now() - $2::interval) IS TRUE AS silent,
           latest.reading AS "latestReading",
           (SELECT count(*)::int FROM alarms a WHERE a.site = d.site AND a.device_id = d.device_id AND a.closed_at IS NULL) AS "activeAlarms"
         FROM devices d
         LEFT JOIN LATERAL (
           SELECT json_build_object('measuredAt', r.measured_at, 'receivedAt', r.received_at,
             ${allMetrics.map(([name, column]) => `'${name}', r.${column}`).join(", ")}) AS reading
           FROM readings r WHERE r.site = d.site AND r.device_id = d.device_id ORDER BY r.measured_at DESC LIMIT 1
         ) latest ON true
         WHERE d.site = $1 ORDER BY d.device_id`,
        [site, SILENT_AFTER],
      );
      return { devices: rows };
    });

    /** Undefined if there is no such device. Without any reading, the kind does not matter yet. */
    const findKind = async (deviceId: string): Promise<DeviceKind | undefined> => {
      const { rows } = await db.query<{ kind: DeviceKind | null }>("SELECT kind FROM devices WHERE site = $1 AND device_id = $2", [site, deviceId]);
      return rows[0] && (rows[0].kind ?? "water");
    };

    secured.get("/api/devices/:deviceId/readings", async (request, reply) => {
      const { deviceId } = deviceParams.parse(request.params);
      const { from, to, limit } = readingsQuery.parse(request.query);
      const kind = await findKind(deviceId);
      if (!kind) return reply.code(404).send({ error: "device not found" });
      const { rows } = await db.query(
        `SELECT measured_at AS "measuredAt", received_at AS "receivedAt", ${selectMetrics(kind)}
         FROM readings
         WHERE site = $1 AND device_id = $2
           AND ($3::timestamptz IS NULL OR measured_at >= $3) AND ($4::timestamptz IS NULL OR measured_at <= $4)
         ORDER BY measured_at DESC LIMIT $5`,
        [site, deviceId, from ?? null, to ?? null, limit],
      );
      return { deviceId, readings: rows.reverse() }; // the newest ones, oldest first
    });

    // For charts: groups readings, keeping the lowest and highest so a short peak stays visible.
    secured.get("/api/devices/:deviceId/history", async (request, reply) => {
      const { deviceId } = deviceParams.parse(request.params);
      const minutes = Number(historyQuery.parse(request.query).minutes) as keyof typeof HISTORY_STEPS;
      const stepSeconds = HISTORY_STEPS[minutes];
      const kind = await findKind(deviceId);
      if (!kind) return reply.code(404).send({ error: "device not found" });
      const newest = await db.query<{ late: number }>(
        `SELECT extract(epoch FROM received_at - measured_at)::float AS late FROM readings
         WHERE site = $1 AND device_id = $2 ORDER BY measured_at DESC LIMIT 1`,
        [site, deviceId],
      );
      const late = Math.round(newest.rows[0]?.late ?? 0);
      const lateSeconds = late > LATE_AFTER_SECONDS ? late : 0;
      const summary = (column: string) =>
        `CASE WHEN count(${column}) > 0 THEN json_build_array(min(${column}), avg(${column}), max(${column})) END`;
      const { rows } = await db.query(
        `SELECT date_bin(make_interval(secs => $4), measured_at, 'epoch') AS at,
           ${METRIC_COLUMNS[kind].map(([name, column]) => `${summary(column)} AS "${name}"`).join(", ")}
         FROM readings
         WHERE site = $1 AND device_id = $2 AND measured_at > now() - make_interval(mins => $3, secs => $5)
         GROUP BY 1 ORDER BY 1`,
        [site, deviceId, minutes, stepSeconds, lateSeconds],
      );
      return { deviceId, stepSeconds, lateSeconds, points: rows };
    });

    // The last 24 hours of one device, as measured by its own clock.
    secured.get("/api/devices/:deviceId/health", async (request, reply) => {
      const { deviceId } = deviceParams.parse(request.params);
      const kind = await findKind(deviceId);
      if (!kind) return reply.code(404).send({ error: "device not found" });
      const boots = await db.query<{ received: number; missing: number; starts: number }>(
        `SELECT coalesce(sum(received), 0)::int AS received, coalesce(sum(expected - received), 0)::int AS missing, count(*)::int AS starts
         FROM (SELECT count(*) AS received, max(seq) - min(seq) + 1 AS expected FROM readings
               WHERE site = $1 AND device_id = $2 AND measured_at > now() - interval '24 hours' GROUP BY boot_id) boots`,
        [site, deviceId],
      );
      const losses = await db.query<{ count: number }>(
        `SELECT count(*)::int FROM alarms
         WHERE site = $1 AND device_id = $2 AND type = 'offline' AND opened_at > now() - interval '24 hours'`,
        [site, deviceId],
      );
      if (kind !== "energy") return { ...boots.rows[0], connectionLosses: losses.rows[0]!.count };
      // Adds up every increase, so a meter that was replaced or set back to 0 gives no wrong total.
      const energy = await db.query<{ used: number }>(
        `SELECT coalesce(sum(greatest(energy_kwh - before, 0)), 0)::float AS used
         FROM (SELECT energy_kwh, lag(energy_kwh) OVER (ORDER BY measured_at) AS before FROM readings
               WHERE site = $1 AND device_id = $2 AND measured_at > now() - interval '24 hours' AND energy_kwh IS NOT NULL) steps`,
        [site, deviceId],
      );
      return { ...boots.rows[0], connectionLosses: losses.rows[0]!.count, energyUsedKwh: energy.rows[0]!.used };
    });

    secured.get("/api/devices/:deviceId/commands", async (request, reply) => {
      const { deviceId } = deviceParams.parse(request.params);
      if (!(await findKind(deviceId))) return reply.code(404).send({ error: "device not found" });
      return { commands: await recentCommands(db, site, deviceId) };
    });

    secured.post("/api/devices/:deviceId/commands", { onRequest: requireOperator }, async (request, reply) => {
      const { deviceId } = deviceParams.parse(request.params);
      const { target, on } = commandBody.parse(request.body);
      const sentBy = users.get(request)!.username;
      if (!requests.allow(`command ${sentBy}`, MAX_COMMANDS_PER_MINUTE)) {
        return reply.code(429).send({ error: "Too many commands. Wait a minute and try again." });
      }
      const command = await sendCommand(db, (topic, payload) => broker.publish(topic, payload), { site, deviceId, target, on, sentBy });
      return reply.code(202).send(command); // sent, but not yet answered
    });

    secured.post("/api/alarms/:id/acknowledge", { onRequest: requireOperator }, async (request, reply) => {
      const { id } = alarmParams.parse(request.params);
      const alarm = await acknowledgeAlarm(db, site, id, users.get(request)!.username);
      if (!alarm) return reply.code(404).send({ error: "alarm not found" });
      sendLive({ type: "alarm", data: alarm });
      return alarm;
    });

    secured.get("/api/alarms", async (request) => {
      const { state, limit } = alarmsQuery.parse(request.query);
      const { rows } = await db.query(
        `SELECT ${ALARM_COLUMNS} FROM alarms
         WHERE site = $1 AND ($2 = 'all' OR closed_at IS NULL) ORDER BY opened_at DESC, id DESC LIMIT $3`,
        [site, state, limit],
      );
      return { alarms: rows };
    });

    secured.get("/api/limits", async () => {
      const { rows } = await db.query("SELECT metric, low, high, deadband FROM alarm_limits ORDER BY metric");
      return { limits: rows };
    });

    secured.get("/api/live", (request, reply) => {
      if (clients.size >= MAX_LIVE_CLIENTS) return reply.code(503).send({ error: "too many live connections" });
      reply.hijack();
      const response = reply.raw;
      response.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write("retry: 3000\n\n: connected\n\n");
      clients.set(response, request.cookies[COOKIE]!);
      response.on("error", () => {});
      response.on("close", () => clients.delete(response));
    });
  });

  return Object.assign(app, { sendLive });
}
