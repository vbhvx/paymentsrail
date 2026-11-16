import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool } from "@backbeat/core";
import { HttpBank } from "../bank/client.js";
import { loadConfig } from "../config.js";
import { migrateRail } from "../db/migrate.js";
import { buildApp } from "./app.js";

const cfg = loadConfig();
const here = dirname(fileURLToPath(import.meta.url));
// Built: dist/src/api -> dist/web. Dev (tsx): src/api -> dist/web.
const webDir = process.env.WEB_DIR ?? (here.includes(`${"/dist/"}`) ? join(here, "../../web") : join(here, "../../dist/web"));
const pool = createPool(cfg.databaseUrl, cfg.poolSize, "rail-api");
await migrateRail(pool);
const app = buildApp({
  pool,
  bank: new HttpBank(cfg.bankUrl, cfg.bankTimeoutMs),
  config: { adminToken: cfg.adminToken, idemLockTtlMs: cfg.idemLockTtlMs, webhookAllowPrivate: cfg.webhookAllowPrivate, webDir, logger: process.env.LOG !== "off", logLevel: cfg.logLevel },
});
await app.listen({ port: cfg.port, host: cfg.host });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void app.close().then(() => pool.end()).then(() => process.exit(0)));
