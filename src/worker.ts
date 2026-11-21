/**
 * The worker process: Backbeat's worker runtime (27_Backbeat `@backbeat/core`) running
 *  - Knock's `knock.deliver` queue: signed webhook delivery with retries and dead letters (G5);
 *  - the rail's recovery task: resolves payments and refunds left pending by crashes or bank timeouts (G4).
 * Run as many as you like; claims use FOR UPDATE SKIP LOCKED and leases with fencing tokens.
 */
import { createPool, jsonLogger, Worker } from "@backbeat/core";
import { DELIVER_QUEUE, deliveryQueue } from "@backbeat/knock";
import { HttpBank } from "./bank/client.js";
import { loadConfig } from "./config.js";
import { migrateRail } from "./db/migrate.js";
import { recoverPending, type Deps } from "./payments.js";

const cfg = loadConfig();
const pool = createPool(cfg.databaseUrl, 10, "rail-worker");
await migrateRail(pool);
const log = jsonLogger({ proc: "worker" }, cfg.logLevel as "info");
const d: Deps = { pool, bank: new HttpBank(cfg.bankUrl, cfg.bankTimeoutMs), idemLockTtlMs: cfg.idemLockTtlMs };
const worker = new Worker({
  pool,
  queues: { [DELIVER_QUEUE]: deliveryQueue(pool, { concurrency: cfg.workerConcurrency }) },
  pollMs: Number(process.env.WORKER_POLL_MS ?? 100),
  tasks: [
    {
      name: "rail.recover",
      everyMs: cfg.recoverEveryMs,
      run: async () => {
        const r = await recoverPending(d, cfg.recoverOlderThanMs);
        if (r.resolved || r.errors || r.sweptKeys) log("info", "recovery", r);
      },
    },
  ],
  log,
});
worker.start();
log("info", "worker started", { queues: [DELIVER_QUEUE], recoverEveryMs: cfg.recoverEveryMs });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void worker.stop().then(() => pool.end()).then(() => process.exit(0)));
