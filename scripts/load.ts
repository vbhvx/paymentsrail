/**
 * Load test: closed-loop clients against the real process stack (API, simulated bank, Postgres) on one
 * machine. Sweeps concurrency and records throughput, latency percentiles and error rates per step, then
 * writes docs/load/results.json. Every payment uses a fresh Idempotency-Key and goes through the full path:
 * gateway (key lookup, token bucket, quota) → idempotency → hold → bank HTTP call → finalize (ledger, outbox).
 *
 * Scenarios:
 *   one-merchant    every client pays into the SAME merchant (one merchant balance row, one quota row)
 *   many-merchants  16 merchants, clients spread across them
 *   read            GET /v1/payments/:id
 *
 *   npm run load -- [--seconds 8] [--steps 1,4,16,32,64,128]
 */
import { execSync } from "node:child_process";
import { cpus, totalmem, release, platform } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { Agent, setGlobalDispatcher } from "undici";
import { resetDatabase, ROOT, Stack } from "./stack.js";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1]! : def;
};
const SECONDS = Number(arg("seconds", "8"));
const STEPS = arg("steps", "1,4,16,32,64,128").split(",").map(Number);
const SCENARIOS = arg("scenarios", "one-merchant,many-merchants,read").split(",");
// --fresh: every step gets a new database and a new process stack, so no step inherits the table growth,
// WAL and checkpoints of the steps before it (in a single long sweep those moved later steps by up to 2x).
const FRESH = process.argv.includes("--fresh");

/** CPU of the API, the bank and all Postgres backends of the load database, in % of one core. */
function sampleCpu(s: Stack): { api: number; bank: number; postgres: number } {
  const out = execSync("ps -Ao pcpu=,pid=,command=", { encoding: "utf8" });
  const api = s.procs.get("api")?.pid;
  const bank = s.procs.get("bank")?.pid;
  let r = { api: 0, bank: 0, postgres: 0 };
  for (const line of out.split("\n")) {
    const m = /^\s*([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cpu = Number(m[1]);
    const pid = Number(m[2]);
    if (pid === api) r.api += cpu;
    else if (pid === bank) r.bank += cpu;
    else if (/postgres: .*rail_load/.test(m[3]!)) r.postgres += cpu;
  }
  return { api: Math.round(r.api), bank: Math.round(r.bank), postgres: Math.round(r.postgres) };
}

const db = process.env.LOAD_DATABASE_URL;
const rdb = process.env.DRILL_RECEIVER_DATABASE_URL;
if (!db || !rdb) throw new Error('LOAD_DATABASE_URL is required: eval "$(bash scripts/pg-local.sh start)"');

setGlobalDispatcher(new Agent({ connections: 128, keepAliveTimeout: 30_000 }));

const pct = (s: number[], p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0);

type Target = { key: string; account: string };

async function step(s: Stack, scenario: string, conc: number, targets: Target[], paymentIds: string[]) {
  const lat: number[] = [];
  const statuses: Record<string, number> = {};
  let errors = 0;
  let stop = false;
  let n = 0;
  const client = async (c: number) => {
    await new Promise((r) => setTimeout(r, (c * 1000) / Math.max(conc, 1) / 4)); // stagger connects
    const t = targets[c % targets.length]!;
    while (!stop) {
      const t0 = performance.now();
      try {
        let r;
        if (scenario === "read") {
          r = await s.call("GET", `/v1/payments/${paymentIds[n++ % paymentIds.length]}`, { key: t.key, timeoutMs: 30_000 });
        } else {
          r = await s.call("POST", "/v1/payments", { key: t.key, idem: `ld-${scenario}-${conc}-${c}-${n++}`, body: { amount_minor: 100, currency: "USD", source_account: t.account }, timeoutMs: 30_000 });
        }
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      } catch {
        errors++;
      }
      lat.push(performance.now() - t0);
    }
  };
  const t0 = Date.now();
  const runners = Array.from({ length: conc }, (_, c) => client(c));
  await new Promise((r) => setTimeout(r, (SECONDS * 1000) / 2));
  const cpu = sampleCpu(s);
  await new Promise((r) => setTimeout(r, (SECONDS * 1000) / 2));
  stop = true;
  await Promise.all(runners);
  const secs = (Date.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const ok = (statuses["201"] ?? 0) + (statuses["200"] ?? 0);
  return {
    scenario,
    concurrency: conc,
    seconds: +secs.toFixed(1),
    requests: lat.length,
    ok,
    throughput_rps: +(ok / secs).toFixed(0),
    p50_ms: +pct(lat, 0.5).toFixed(1),
    p95_ms: +pct(lat, 0.95).toFixed(1),
    p99_ms: +pct(lat, 0.99).toFixed(1),
    max_ms: +(lat.at(-1) ?? 0).toFixed(1),
    non_2xx: Object.fromEntries(Object.entries(statuses).filter(([k]) => !k.startsWith("2"))),
    client_errors: errors,
    cpu_pct_mid_step: cpu,
  };
}

async function setupStack() {
  await resetDatabase(db!);
  const s = new Stack({ databaseUrl: db!, receiverDatabaseUrl: rdb!, ports: { api: 8621, bank: 8622, receiver: 8623 }, env: { LOG_LEVEL: "warn", PG_POOL: "40" }, logDir: join(ROOT, ".stack", "load") });
  await s.start("bank");
  await s.start("api");
  const one = await s.setup({ topup: 1_000_000_000_000 });
  const oneTargets: Target[] = [];
  for (let i = 0; i < 128; i++) {
    const a = await s.call("POST", "/v1/accounts", { key: one.key, body: { name: `c${i}`, currency: "USD" } });
    await s.call("POST", `/v1/accounts/${a.body.id}/topups`, { key: one.key, idem: `t-${a.body.id}`, body: { amount_minor: 1_000_000_000 } });
    oneTargets.push({ key: one.key, account: a.body.id });
  }
  const perMerchant: Target[][] = [];
  for (let mIdx = 0; mIdx < 16; mIdx++) {
    const m = await s.setup({});
    const list: Target[] = [];
    for (let i = 0; i < 8; i++) {
      const a = await s.call("POST", "/v1/accounts", { key: m.key, body: { name: `c${i}`, currency: "USD" } });
      await s.call("POST", `/v1/accounts/${a.body.id}/topups`, { key: m.key, idem: `t-${a.body.id}`, body: { amount_minor: 1_000_000_000 } });
      list.push({ key: m.key, account: a.body.id });
    }
    perMerchant.push(list);
  }
  // Interleave so client c pays into merchant c % 16.
  const manyTargets: Target[] = [];
  for (let i = 0; i < 8; i++) for (const list of perMerchant) manyTargets.push(list[i]!);
  return { s, one, oneTargets, manyTargets };
}

async function main() {
  const pool = new pg.Pool({ connectionString: db, max: 2 });
  let st = await setupStack();
  const results = [];
  try {
    for (const scenario of SCENARIOS) {
      for (const conc of STEPS) {
        if (FRESH && results.length > 0) {
          await st.s.stopAll();
          st = await setupStack();
        }
        let ids: string[] = [];
        if (scenario === "read") {
          // Reads need payments to read: write 2,000 first (not measured).
          await Promise.all(Array.from({ length: 16 }, async (_, c) => {
            for (let i = 0; i < 125; i++) await st.s.call("POST", "/v1/payments", { key: st.one.key, idem: `rd-${c}-${i}`, body: { amount_minor: 100, currency: "USD", source_account: st.oneTargets[c]!.account } });
          }));
          ids = (await pool.query("SELECT id FROM payments WHERE merchant_id = $1 ORDER BY random() LIMIT 2000", [st.one.merchantId])).rows.map((r) => r.id);
        }
        const targets = scenario === "many-merchants" ? st.manyTargets : st.oneTargets;
        const r = await step(st.s, scenario, conc, scenario === "read" ? [{ key: st.one.key, account: "" }] : targets, ids);
        console.log(JSON.stringify(r));
        results.push(r);
      }
    }
    const pgv = (await pool.query("SHOW server_version")).rows[0].server_version;
    const out = {
      ran_at: new Date().toISOString(),
      setup: {
        machine: { cpu: cpus()[0]?.model, cores: cpus().length, memory_gb: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}`, node: process.version, postgres: pgv },
        topology: "API (1 Node process, pg pool 40), simulated bank (1 Node process, pg pool 20), Postgres 16 on a unix socket, load generator: all on the same laptop",
        postgres_config: "initdb defaults except max_connections=300; fsync on; no tuning",
        logging: "API and bank at warn level",
        method: `closed loop, ${SECONDS} s per step, fresh Idempotency-Key per payment, rate limit and quota set high enough never to trigger; ${FRESH ? "every step on a fresh database and a fresh process stack" : "one database for the whole sweep"}; CPU sampled once mid-step with ps (% of one core)`,
      },
      results,
    };
    mkdirSync(join(ROOT, "docs", "load"), { recursive: true });
    writeFileSync(join(ROOT, "docs", "load", "results.json"), JSON.stringify(out, null, 2) + "\n");
    console.table(results.map(({ non_2xx: _n, cpu_pct_mid_step: c, ...r }) => ({ ...r, api_cpu: c.api, bank_cpu: c.bank, pg_cpu: c.postgres })));
  } finally {
    await st.s.stopAll();
    await pool.end();
  }
}

await main();
