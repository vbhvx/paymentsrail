import { createPool } from "@backbeat/core";
import { checkInvariants } from "./invariants.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = createPool(url, 2, "rail-check");
const r = await checkInvariants(pool, { settled: process.argv.includes("--settled") });
await pool.end();
console.log(JSON.stringify(r, null, 2));
process.exit(r.ok ? 0 : 1);
