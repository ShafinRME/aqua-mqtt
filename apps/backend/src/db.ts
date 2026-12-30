import pg from "pg";
import { databaseConfig } from "./config.ts";

export function createPool(overrides: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({ ...databaseConfig("aqua_app", "DB_APP_PASSWORD"), max: 8, query_timeout: 15_000, ...overrides });
  // Without these, losing a connection would crash the program. The query that
  // was using it still fails, and that is where the problem is handled.
  pool.on("error", () => {});
  pool.on("connect", (client) => client.on("error", () => {}));
  return pool;
}

/** Runs several queries so that either all of them are saved or none. */
export async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (error) {
    client.release(true); // closing the connection also cancels the transaction
    throw error;
  }
}
