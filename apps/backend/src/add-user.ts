// Creates a dashboard user, or gives an existing one a new password: `pnpm run user:add`
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import pg from "pg";
import { hashPassword } from "./auth.ts";
import { databaseConfig } from "./config.ts";

const MIN_LENGTH = 12;
let hidden = false;
const output = new Writable({
  write(chunk, _encoding, done) {
    if (!hidden) process.stdout.write(chunk);
    done();
  },
});
const terminal = createInterface({ input: process.stdin, output, terminal: true });
terminal.on("SIGINT", () => process.exit(1));

async function askPassword(question: string): Promise<string> {
  process.stdout.write(question);
  hidden = true;
  const answer = await terminal.question("");
  hidden = false;
  process.stdout.write("\n");
  return answer;
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const username = (await terminal.question("Username: ")).trim().toLowerCase();
if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(username)) fail("Use 2 to 40 letters, digits, dots, hyphens or underscores");
const role = (await terminal.question("Role, viewer or operator [operator]: ")).trim() || "operator";
if (role !== "viewer" && role !== "operator") fail("The role must be viewer or operator");
console.log(`The password must have at least ${MIN_LENGTH} characters. Nothing is shown while you type.`);
const password = await askPassword("Password: ");
if (password.length < MIN_LENGTH) fail(`The password is too short; use at least ${MIN_LENGTH} characters`);
if ((await askPassword("Password again: ")) !== password) fail("The two passwords are different");
terminal.close();

const client = new pg.Client(databaseConfig("aqua_migrator", "DB_MIGRATOR_PASSWORD"));
await client.connect();
try {
  const { rows } = await client.query<{ id: number; created: boolean }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)
     ON CONFLICT (username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role
     RETURNING id, xmax = 0 AS created`,
    [username, await hashPassword(password), role],
  );
  // A new password signs the user out everywhere.
  await client.query("DELETE FROM sessions WHERE user_id = $1", [rows[0]!.id]);
  console.log(rows[0]!.created ? `Created ${role} ${username}` : `Changed the password of ${username} (${role})`);
} finally {
  await client.end();
}
