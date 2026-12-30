// Checks the database roles against the running container.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";

const { DB_HOST, DB_PORT, DB_NAME, DB_MIGRATOR_PASSWORD, DB_APP_PASSWORD } = process.env;
const options = (user, password) => ({
  host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user, password, connectionTimeoutMillis: 5000,
});
const table = `infra_check_${randomBytes(4).toString("hex")}`;
const migrator = new pg.Client(options("aqua_migrator", DB_MIGRATOR_PASSWORD));
const app = new pg.Client(options("aqua_app", DB_APP_PASSWORD));
const INSUFFICIENT_PRIVILEGE = "42501";

before(async () => {
  await Promise.all([migrator.connect(), app.connect()]);
  await migrator.query(`CREATE TABLE ${table} (id serial PRIMARY KEY, ph numeric)`);
});
after(async () => {
  await migrator.query(`DROP TABLE IF EXISTS ${table}`);
  await Promise.all([migrator.end(), app.end()]);
});

test("a wrong password is refused", async () => {
  const client = new pg.Client(options("aqua_app", "wrong-password"));
  await assert.rejects(client.connect(), { code: "28P01" });
});

test("the app role can write and read rows", async () => {
  await app.query(`INSERT INTO ${table} (ph) VALUES ($1)`, [7.1]);
  const { rows } = await app.query(`SELECT ph FROM ${table}`);
  assert.deepEqual(rows, [{ ph: "7.1" }]);
});

test("the app role cannot create or drop tables", async () => {
  await assert.rejects(app.query("CREATE TABLE not_allowed (id int)"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query(`DROP TABLE ${table}`), { code: INSUFFICIENT_PRIVILEGE });
});

test("the app role is not a superuser", async () => {
  const { rows } = await app.query("SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user");
  assert.deepEqual(rows, [{ rolsuper: false, rolcreaterole: false, rolcreatedb: false }]);
});

test("the app role cannot change or delete saved readings", async () => {
  await assert.rejects(app.query("UPDATE readings SET ph = 7"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("DELETE FROM readings"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("DELETE FROM alarms"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("DELETE FROM commands"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("UPDATE alarm_limits SET high = 14"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("DELETE FROM schema_migrations"), { code: INSUFFICIENT_PRIVILEGE });
});

test("the app role cannot create users or change their role", async () => {
  await assert.rejects(app.query("INSERT INTO users (username, password_hash, role) VALUES ('intruder', 'x', 'operator')"), { code: INSUFFICIENT_PRIVILEGE });
  await assert.rejects(app.query("UPDATE users SET role = 'operator'"), { code: INSUFFICIENT_PRIVILEGE });
});
