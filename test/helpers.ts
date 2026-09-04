import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { withDatabase } from "../src/db/url.js";
import { createPool, type Pool } from "@backbeat/core";
import { Agent, setGlobalDispatcher } from "undici";
import { expect } from "vitest";
import { buildApp } from "../src/api/app.js";
import { buildBankApp } from "../src/bank/app.js";
import { HttpBank, type Bank } from "../src/bank/client.js";
import { checkInvariants } from "../src/invariants.js";
import type { Deps } from "../src/payments.js";

export const ADMIN = "test-admin-token";

// macOS caps the listen backlog (kern.ipc.somaxconn = 128); 200 simultaneous connects get ECONNRESET.
// Keep at most 64 sockets per origin: requests still overlap at the server, they just share connections.
setGlobalDispatcher(new Agent({ connections: 64 }));

const urlFor = withDatabase;

/** A fresh database cloned from the migrated template. */
export async function freshDb(): Promise<{ pool: Pool; url: string; drop: () => Promise<void> }> {
  const base = process.env.TEST_DATABASE_URL!;
  const name = `rail_t_${randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  // CREATE DATABASE ... TEMPLATE fails if another session is using the template at that moment: retry.
  for (let i = 0; ; i++) {
    try {
      await admin.query(`CREATE DATABASE ${name} TEMPLATE rail_tpl`);
      break;
    } catch (e) {
      if (i > 20) throw e;
      await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
    }
  }
  await admin.end();
  const url = urlFor(base, name);
  const pool = createPool(url, 60, "rail-test");
  return {
    pool,
    url,
    drop: async () => {
      await pool.end();
      const a = new pg.Client({ connectionString: base });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * The real stack in-process: a fresh database, the simulated bank on a real port, and the API on a real
 * port talking to the bank over HTTP. Requests go over real HTTP so concurrency is real.
 */
export async function harness(opts: { idemLockTtlMs?: number; bankTimeoutMs?: number; beforeFinalizeCommit?: Deps["beforeFinalizeCommit"]; bank?: Bank } = {}) {
  const db = await freshDb();
  const bankApp = buildBankApp(db.pool);
  await bankApp.listen({ port: 0, host: "127.0.0.1" });
  const bankUrl = `http://127.0.0.1:${(bankApp.server.address() as AddressInfo).port}`;
  const bank = opts.bank ?? new HttpBank(bankUrl, opts.bankTimeoutMs ?? 2000);
  const app = buildApp({
    pool: db.pool,
    bank,
    config: { adminToken: ADMIN, idemLockTtlMs: opts.idemLockTtlMs ?? 30_000, webhookAllowPrivate: true },
    beforeFinalizeCommit: opts.beforeFinalizeCommit,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, o: { key?: string; body?: unknown; idem?: string; admin?: boolean; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.admin) headers.authorization = `Bearer ${ADMIN}`;
    else if (o.key) headers.authorization = `Bearer ${o.key}`;
    if (o.idem) headers["idempotency-key"] = o.idem;
    const res = await fetch(`${url}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  async function merchant(name = "Test merchant", o: { daily_quota?: number; scopes?: string[]; rate_per_sec?: number; burst?: number } = {}) {
    const m = await call("POST", "/admin/merchants", { admin: true, body: { name, ...(o.daily_quota !== undefined ? { daily_quota: o.daily_quota } : {}) } });
    expect(m.status).toBe(201);
    const k = await call("POST", `/admin/merchants/${m.body.id}/keys`, {
      admin: true,
      body: { scopes: o.scopes ?? ["read", "write", "refund"], rate_per_sec: o.rate_per_sec ?? 100_000, burst: o.burst ?? 100_000 },
    });
    expect(k.status).toBe(201);
    return { id: m.body.id as string, key: k.body.key as string, keyId: k.body.id as string };
  }

  async function account(key: string, o: { currency?: string; min_balance?: number; topup?: number } = {}) {
    const a = await call("POST", "/v1/accounts", { key, body: { name: "Customer", currency: o.currency ?? "USD", ...(o.min_balance !== undefined ? { min_balance: o.min_balance } : {}) } });
    expect(a.status).toBe(201);
    if (o.topup) {
      const t = await call("POST", `/v1/accounts/${a.body.id}/topups`, { key, idem: `top-${randomBytes(6).toString("hex")}`, body: { amount_minor: o.topup } });
      expect(t.status).toBe(201);
    }
    return a.body.id as string;
  }

  const pay = (key: string, source: string, amount: number, idem: string, extra: Record<string, unknown> = {}) =>
    call("POST", "/v1/payments", { key, idem, body: { amount_minor: amount, currency: "USD", source_account: source, ...extra } });

  const setBankFault = (mode: string, o: { rate?: number; delay_ms?: number } = {}) =>
    fetch(`${bankUrl}/_faults`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode, ...o }) });

  async function assertInvariants(settled = false) {
    const r = await checkInvariants(db.pool, { settled });
    expect(r.violations).toEqual([]);
    return r;
  }

  async function close() {
    await app.close();
    await bankApp.close();
    await db.drop();
  }

  return { pool: db.pool, dbUrl: db.url, url, bankUrl, bank, app, call, merchant, account, pay, setBankFault, assertInvariants, close };
}

export const count = async (pool: Pool, sql: string, args: unknown[] = []): Promise<number> => Number((await pool.query(sql, args)).rows[0].n);
