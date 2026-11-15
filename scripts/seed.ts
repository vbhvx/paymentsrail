/**
 * `npm run seed`: demo data through the real API of a running `npm run dev` stack. Three merchants, customer
 * accounts with top-ups, payments (some declined, some failed by a bank outage), partial refunds, one
 * merchant whose webhook endpoint is dead (so deliveries retry and dead-letter), and a reconciliation run
 * after altering two bank lines so the report has mismatches. All data is invented; nothing is real money.
 */
import pg from "pg";

const API = process.env.RAIL_API ?? "http://127.0.0.1:8601";
const BANK = process.env.RAIL_BANK ?? "http://127.0.0.1:8602";
const RECEIVER = process.env.RAIL_RECEIVER ?? "http://127.0.0.1:8603";
const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin";
const db = process.env.DATABASE_URL;
if (!db) throw new Error("DATABASE_URL is required (same database the dev stack uses)");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, o: { key?: string; admin?: boolean; idem?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (o.body !== undefined) headers["content-type"] = "application/json";
  if (o.admin) headers.authorization = `Bearer ${ADMIN}`;
  else if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.idem) headers["idempotency-key"] = o.idem;
  const r = await fetch(`${API}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
}
const must = <T extends { status: number }>(r: T, ...ok: number[]) => {
  if (!ok.includes(r.status)) throw new Error(`unexpected ${r.status}: ${JSON.stringify((r as { body?: unknown }).body)}`);
  return r;
};
const run = Date.now().toString(36);

async function merchant(name: string) {
  const m = must(await call("POST", "/admin/merchants", { admin: true, body: { name, daily_quota: 100_000 } }), 201).body;
  const k = must(await call("POST", `/admin/merchants/${m.id}/keys`, { admin: true, body: { scopes: ["read", "write", "refund"], rate_per_sec: 100, burst: 200, label: "demo" } }), 201).body;
  return { id: m.id as string, key: k.key as string };
}
async function account(key: string, name: string, topup: number) {
  const a = must(await call("POST", "/v1/accounts", { key, body: { name, currency: "USD" } }), 201).body;
  must(await call("POST", `/v1/accounts/${a.id}/topups`, { key, idem: `seed-${run}-top-${a.id}`, body: { amount_minor: topup } }), 201, 200);
  return a.id as string;
}
const pay = (key: string, account: string, amount: number, tag: string) =>
  call("POST", "/v1/payments", { key, idem: `seed-${run}-${tag}`, body: { amount_minor: amount, currency: "USD", source_account: account, description: `Order ${tag}` } });

const north = await merchant("Northwind Goods");
const kestrel = await merchant("Kestrel Studio");
const lumen = await merchant("Lumen Books");

// Northwind delivers to the example receiver; Kestrel's endpoint is dead on purpose.
const ep = must(await call("POST", "/v1/webhook_endpoints", { key: north.key, body: { url: `${RECEIVER}/hooks` } }), 201).body;
await fetch(`${RECEIVER}/_secrets`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: ep.secret }) }).catch(() => undefined);
must(await call("POST", "/v1/webhook_endpoints", { key: kestrel.key, body: { url: "http://127.0.0.1:9/hooks", max_attempts: 3, backoff_base_ms: 300, backoff_cap_ms: 1000, timeout_ms: 500 } }), 201);

const plan: Array<[typeof north, string, number, number]> = [[north, "Ada Park", 500_000, 14], [kestrel, "Bo Hartley", 90_000, 9], [lumen, "Cyd Moreau", 300_000, 11]];
const made: Array<{ m: typeof north; id: string; amount: number }> = [];
for (const [m, who, topup, n] of plan) {
  const acct = await account(m.key, who, topup);
  for (let i = 0; i < n; i++) {
    const amount = 1500 + ((i * 7919) % 18_000);
    const r = await pay(m.key, acct, amount, `${m.id.slice(-4)}-${i}`);
    if (r.status === 201) made.push({ m, id: r.body.id, amount });
  }
  // One payment larger than what is left: a clean decline, no ledger effect.
  await pay(m.key, acct, 50_000_000, `${m.id.slice(-4)}-big`);
}
// A bank outage: these fail cleanly with no ledger movement.
await fetch(`${BANK}/_faults`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "fail" }) });
const outageAcct = await account(lumen.key, "Dee Okafor", 100_000);
for (let i = 0; i < 3; i++) await pay(lumen.key, outageAcct, 2500, `outage-${i}`);
await fetch(`${BANK}/_faults`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "ok" }) });

// Refunds: partial on a third of the payments, a full one on one.
let k = 0;
for (const p of made) {
  if (k % 3 === 0) must(await call("POST", `/v1/payments/${p.id}/refunds`, { key: p.m.key, idem: `seed-${run}-ref-${p.id}`, body: { amount_minor: k === 0 ? p.amount : Math.floor(p.amount / 3) } }), 201, 200, 202);
  k++;
}

await sleep(6000); // let retries run and Kestrel's deliveries dead-letter

// Alter two bank lines so the reconciliation report has something to show.
const pool = new pg.Pool({ connectionString: db, max: 2 });
const refs = (await pool.query("SELECT bank_ref FROM payments WHERE status = 'succeeded' AND bank_ref IS NOT NULL ORDER BY created_at LIMIT 2")).rows;
if (refs[0]) await pool.query("UPDATE bank.statement_lines SET amount_minor = amount_minor - 25 WHERE ref = $1", [refs[0].bank_ref]);
if (refs[1]) await pool.query("DELETE FROM bank.statement_lines WHERE ref = $1", [refs[1].bank_ref]);
await pool.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency, occurred_at) VALUES ($1, 'in', 4200, 'USD', now() - interval '5 minutes')", [`bref_demo_extra_${run}`]);
await pool.end();
const rec = must(await call("POST", "/admin/reconciliations", { admin: true, body: { grace_ms: 0 } }), 201).body;
const ov = (await call("GET", "/admin/overview", { admin: true })).body;
console.log(JSON.stringify({ merchants: 3, payments: ov.payments, deliveries: ov.deliveries, reconciliation: rec.counts, invariants_ok: ov.invariants.ok }, null, 2));
