import { createHash, randomBytes, scrypt, type ScryptOptions, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Pool } from "pg";

export const SESSION_HOURS = 12;
export interface User { username: string; role: "viewer" | "operator" }

// scrypt is slow and uses 128 MB on purpose, which makes guessing stolen hashes expensive.
const COST: ScryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number, options: ScryptOptions) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password.normalize(), salt, 32, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, N, r, p, salt = "", key = ""] = stored.split("$");
  const expected = Buffer.from(key, "base64");
  const options = { N: Number(N), r: Number(r), p: Number(p), maxmem: COST.maxmem };
  const actual = await derive(password.normalize(), Buffer.from(salt, "base64"), expected.length, options);
  return timingSafeEqual(actual, expected);
}

const hashToken = (token: string) => createHash("sha256").update(token).digest();
let unknownUserHash: Promise<string> | undefined;

/** Returns a new session token, or null if the username or password is wrong. */
export async function login(db: Pool, username: string, password: string): Promise<{ token: string; user: User } | null> {
  const { rows } = await db.query<User & { id: number; password_hash: string }>(
    "SELECT id, username, role, password_hash FROM users WHERE username = $1",
    [username],
  );
  const user = rows[0];
  // Do the same slow work for an unknown name, so the response time does not show which names exist.
  unknownUserHash ??= hashPassword(randomBytes(16).toString("hex"));
  const correct = await verifyPassword(password, user?.password_hash ?? (await unknownUserHash));
  if (!user || !correct) return null;

  const token = randomBytes(32).toString("base64url");
  await db.query("DELETE FROM sessions WHERE expires_at < now()");
  await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))", [
    hashToken(token), user.id, SESSION_HOURS,
  ]);
  return { token, user: { username: user.username, role: user.role } };
}

export async function findSession(db: Pool, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const { rows } = await db.query<User>(
    `SELECT u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function endSession(db: Pool, token: string): Promise<void> {
  await db.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
}
