// Applies new files from migrations/ in order: `pnpm run migrate`. Safe to run again.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseConfig } from "./config.ts";

const folder = fileURLToPath(new URL("../migrations/", import.meta.url));
const client = new pg.Client(databaseConfig("aqua_migrator", "DB_MIGRATOR_PASSWORD"));
await client.connect();
try {
  // Only one migration can run at a time; the lock is released on disconnect.
  await client.query("SELECT pg_advisory_lock(hashtext('aqua_migrations'))");
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  await client.query("REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM aqua_app");
  const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
  const applied = new Map(rows.map((r) => [r.name, r.checksum]));

  let count = 0;
  for (const name of readdirSync(folder).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(folder + name, "utf8").replaceAll("\r\n", "\n");
    const checksum = createHash("sha256").update(sql).digest("hex");
    if (applied.has(name)) {
      if (applied.get(name) !== checksum) throw new Error(`${name} was changed after it was applied; add a new file instead`);
      continue;
    }
    // Either the whole file is applied or none of it.
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    console.log(`Applied ${name}`);
    count++;
  }
  console.log(count > 0 ? "Database is up to date" : "Database is already up to date");
} finally {
  await client.end();
}
