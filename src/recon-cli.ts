import { createPool } from "@backbeat/core";
import { HttpBank } from "./bank/client.js";
import { loadConfig } from "./config.js";
import { reconcile } from "./recon.js";

const cfg = loadConfig();
const pool = createPool(cfg.databaseUrl, 2, "rail-recon");
const r = await reconcile(pool, new HttpBank(cfg.bankUrl, 10_000));
await pool.end();
console.log(JSON.stringify(r, null, 2));
process.exit(r.mismatches.length ? 2 : 0);
