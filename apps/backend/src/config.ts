import type { ClientConfig } from "pg";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing; run \`pnpm run setup\` first`);
  return value;
}

export const databaseConfig = (user: string, passwordName: string): ClientConfig => ({
  host: required("DB_HOST"),
  port: Number(required("DB_PORT")),
  database: required("DB_NAME"),
  user,
  password: required(passwordName),
  connectionTimeoutMillis: 5000,
});
