/**
 * `npm run dev`: bank, API, worker and example receiver as real processes against DATABASE_URL, on ports
 * 8601 (API, also serves the built landing page and console), 8602 (bank), 8603 (receiver). Ctrl-C stops them.
 * Operator token for the console: dev-admin. Run `npm run build:web` once so the API has pages to serve.
 */
import { join } from "node:path";
import { ROOT, Stack } from "./stack.js";

const db = process.env.DATABASE_URL;
const rdb = process.env.RECEIVER_DATABASE_URL;
if (!db || !rdb) throw new Error('DATABASE_URL and RECEIVER_DATABASE_URL are required: eval "$(bash scripts/pg-local.sh start)"');
const s = new Stack({ databaseUrl: db, receiverDatabaseUrl: rdb, ports: { api: 8601, bank: 8602, receiver: 8603 }, env: { ADMIN_TOKEN: "dev-admin" }, logDir: join(ROOT, ".stack", "dev") });
try {
  for (const p of ["bank", "api", "receiver", "worker"] as const) await s.start(p);
} catch (e) {
  await s.stopAll(); // do not leave the processes that did start running
  throw e;
}
console.log(`API and console: ${s.api}/  (console: ${s.api}/console/, operator token: dev-admin). Logs in .stack/dev/. Ctrl-C to stop.`);
const stop = () => void s.stopAll().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await new Promise(() => undefined);
