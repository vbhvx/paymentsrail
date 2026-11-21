import { createPool } from "@backbeat/core";
import { migrateReceiver } from "../db/migrate.js";
import { buildReceiverApp } from "./app.js";

const url = process.env.RECEIVER_DATABASE_URL;
if (!url) throw new Error("RECEIVER_DATABASE_URL is required (the receiver has its own database)");
const pool = createPool(url, 10, "rail-receiver");
await migrateReceiver(pool);
const secrets = (process.env.RECEIVER_SECRETS ?? "").split(",").filter(Boolean);
const app = buildReceiverApp(pool, { secrets, logger: process.env.LOG !== "off" });
await app.listen({ port: Number(process.env.RECEIVER_PORT ?? 8603), host: process.env.HOST ?? "127.0.0.1" });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void app.close().then(() => pool.end()).then(() => process.exit(0)));
