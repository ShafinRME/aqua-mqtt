// Commands to devices, and the devices' answers.
//
// A command is sent once and never stored for later (QoS 0): a pump that starts
// hours after the button was pressed would be dangerous. If the device does not
// answer, the operator decides whether to try again.
import { randomBytes } from "node:crypto";
import { type Ack, type Command, type Output, topicFor } from "@aqua/contracts";
import type { Pool } from "pg";
import type { LiveEvent } from "./store.ts";

/** After this long without an answer, the device probably did not get the command. */
const ANSWER_SECONDS = 20;

export interface CommandRecord {
  id: string;
  deviceId: string;
  target: Output;
  on: boolean;
  sentBy: string;
  sentAt: Date;
  result: "waiting" | "done" | "rejected" | "not_sent" | "no_answer";
}

const COLUMNS = `id, device_id AS "deviceId", target, turn_on AS "on", sent_by AS "sentBy", sent_at AS "sentAt",
  coalesce(result, CASE WHEN sent_at < now() - interval '${ANSWER_SECONDS} seconds' THEN 'no_answer' ELSE 'waiting' END) AS result`;

export class CommandError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export async function sendCommand(
  db: Pool,
  publish: (topic: string, payload: string) => Promise<void>,
  request: { site: string; deviceId: string; target: Output; on: boolean; sentBy: string },
): Promise<CommandRecord> {
  const { site, deviceId, target, on, sentBy } = request;
  const { rows } = await db.query<{ state: string | null; kind: string | null }>("SELECT state, kind FROM devices WHERE site = $1 AND device_id = $2", [site, deviceId]);
  if (!rows[0]) throw new CommandError(404, "device not found");
  if (rows[0].kind === "energy") throw new CommandError(409, "An energy meter can only be read, so the command was not sent.");
  if (rows[0].state !== "online") throw new CommandError(409, "The device is offline, so the command was not sent.");

  // Saved before it is sent, so no command can happen without a record.
  const id = randomBytes(8).toString("hex");
  const saved = await db.query<CommandRecord>(
    `INSERT INTO commands (id, site, device_id, target, turn_on, sent_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
    [id, site, deviceId, target, on, sentBy],
  );
  const command: Command = { v: 1, id, target, on };
  try {
    await publish(topicFor(site, deviceId, "command"), JSON.stringify(command));
  } catch {
    await db.query("UPDATE commands SET result = 'not_sent' WHERE id = $1", [id]);
    throw new CommandError(503, "The message broker is not connected, so the command was not sent.");
  }
  return saved.rows[0]!;
}

/** Saves a device's answer. Only the device that got the command can answer it, and only once. */
export async function saveAck(db: Pool, site: string, ack: Ack): Promise<LiveEvent[]> {
  const { rows } = await db.query<CommandRecord>(
    `UPDATE commands SET result = $4, answered_at = now()
     WHERE id = $1 AND site = $2 AND device_id = $3 AND result IS NULL RETURNING ${COLUMNS}`,
    [ack.id, site, ack.deviceId, ack.result],
  );
  return rows.map((data) => ({ type: "command" as const, data }));
}

export async function recentCommands(db: Pool, site: string, deviceId: string): Promise<CommandRecord[]> {
  const { rows } = await db.query<CommandRecord>(
    `SELECT ${COLUMNS} FROM commands WHERE site = $1 AND device_id = $2 ORDER BY sent_at DESC LIMIT 5`,
    [site, deviceId],
  );
  return rows;
}
