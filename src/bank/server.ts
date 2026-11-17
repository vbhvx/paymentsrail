import { createPool } from "@backbeat/core";
import { migrateBank } from "../db/migrate.js";
import { buildBankApp } from "./app.js";

const url = process.env.BANK_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("BANK_DATABASE_URL or DATABASE_URL is required");
const pool = createPool(url, 20, "rail-bank");
await migrateBank(pool);
const app = buildBankApp(pool, { logger: process.env.LOG !== "off" });
const port = Number(process.env.BANK_PORT ?? 8602);
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void app.close().then(() => pool.end()).then(() => process.exit(0)));
