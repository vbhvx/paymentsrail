/**
 * Drill harness: fresh drill databases, a real process stack, named checks, the invariant checker at the
 * end, and a JSON result in docs/drills/<name>.json. Exits non-zero if any check or invariant fails.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { checkInvariants, type CheckResult } from "../../src/invariants.js";
import { drillEnv, resetDatabase, ROOT, Stack } from "../stack.js";

export type Check = { name: string; ok: boolean; detail?: unknown };

export class Drill {
  checks: Check[] = [];
  facts: Record<string, unknown> = {};
  log = (msg: string, f: Record<string, unknown> = {}) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${msg}${Object.keys(f).length ? " " + JSON.stringify(f) : ""}`);
  check(name: string, ok: boolean, detail?: unknown) {
    this.checks.push({ name, ok, detail });
    this.log(`${ok ? "PASS" : "FAIL"} ${name}`, detail === undefined ? {} : { detail });
  }
}

export async function waitUntil<T>(fn: () => Promise<T | null | undefined | false>, ms: number, every = 250): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* transient */
    }
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, every));
  }
}

export async function runDrill(name: string, what: string, env: Record<string, string>, fn: (s: Stack, d: Drill, db: pg.Pool) => Promise<void>, opts: { settled?: boolean } = {}): Promise<void> {
  const { db, rdb } = drillEnv();
  await resetDatabase(db);
  await resetDatabase(rdb);
  const stack = new Stack({ databaseUrl: db, receiverDatabaseUrl: rdb, env, logDir: join(ROOT, ".stack", name) });
  const pool = new pg.Pool({ connectionString: db, max: 5 });
  const d = new Drill();
  const started = Date.now();
  let error: string | null = null;
  let inv: CheckResult | null = null;
  try {
    d.log(`drill ${name}: ${what}`);
    await fn(stack, d, pool);
    inv = await checkInvariants(pool, { settled: opts.settled });
    d.check(`invariant checker${opts.settled ? " (settled)" : ""}`, inv.ok, inv.ok ? inv.stats : inv.violations);
  } catch (e) {
    error = (e as Error).stack ?? String(e);
    d.check("drill ran to completion", false, error);
  } finally {
    await stack.stopAll();
    await pool.end();
  }
  const ok = d.checks.every((c) => c.ok);
  const result = { drill: name, what, ok, duration_s: +((Date.now() - started) / 1000).toFixed(1), ran_at: new Date().toISOString(), env, facts: d.facts, checks: d.checks, invariants: inv?.stats ?? null };
  mkdirSync(join(ROOT, "docs", "drills"), { recursive: true });
  writeFileSync(join(ROOT, "docs", "drills", `${name}.json`), JSON.stringify(result, null, 2) + "\n");
  d.log(`drill ${name}: ${ok ? "PASSED" : "FAILED"} in ${result.duration_s}s`);
  process.exitCode = ok ? 0 : 1;
}
