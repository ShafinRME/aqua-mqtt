import { readFileSync } from "node:fs";
import { idSchema } from "@aqua/contracts";
import { type Api, createApi } from "./api.ts";
import { required } from "./config.ts";
import { createPool } from "./db.ts";
import { Ingestor } from "./ingestor.ts";

const log = (message: string) => console.log(`${new Date().toLocaleTimeString("en-GB")}  ${message}`);
const site = idSchema.parse(required("SITE"));
const port = Number(required("API_PORT"));
const db = createPool();

const ingestor = new Ingestor({
  url: required("MQTT_URL"),
  username: "svc-backend",
  password: required("MQTT_BACKEND_PASSWORD"),
  ca: readFileSync(required("MQTT_CA_FILE")),
  clientId: `aqua-backend-${site}`,
  site,
  db,
  log,
  onEvent: (event) => api.sendLive(event),
  onReplaced: () => process.exit(1),
});
const api: Api = createApi({ db, site, log, broker: ingestor });

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // Do not hang if the broker or database does not answer.
    setTimeout(() => process.exit(1), 10_000).unref();
    void Promise.all([ingestor.stop(), api.close()]).then(() => db.end()).then(() => process.exit(0));
  });
}

log("Backend starting. Press Ctrl+C to stop.");
try {
  await api.listen({ host: "127.0.0.1", port });
} catch (error) {
  const { code } = error as { code?: string };
  if (code === "EADDRINUSE") console.error(`Port ${port} is already in use; is another backend running?`);
  // Windows reserves some port ranges, and they can change after a restart.
  else if (code === "EACCES") console.error(`The system does not allow port ${port}; change API_PORT in .env`);
  else console.error(error);
  process.exit(1);
}
log(`Dashboard ready at http://localhost:${port}`);
await ingestor.start();
