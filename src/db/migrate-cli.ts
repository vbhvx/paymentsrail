import { createPool } from "@backbeat/core";
import { migrateBank, migrateRail } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = createPool(url, 2, "rail-migrate");
await migrateRail(pool);
await migrateBank(pool);
await pool.end();
console.log("migrated");
