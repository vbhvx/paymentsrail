// End to end at the API level: key → account → top-up → endpoint → payment → bank → ledger → event →
// webhook → refund → console view → reconciliation. The console's rendering of this state is checked by
// the Playwright screenshot script.
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, Worker } from "@backbeat/core";
import { DELIVER_QUEUE, deliveryQueue } from "@backbeat/knock";
import { migrateReceiver } from "../src/db/migrate.js";
import { buildReceiverApp } from "../src/receiver/app.js";
import { freshDb, harness, type Harness } from "./helpers.js";

let h: Harness;
let rdb: Awaited<ReturnType<typeof freshDb>>;
let receiver: ReturnType<typeof buildReceiverApp>;
let worker: Worker;

beforeAll(async () => {
  h = await harness();
  rdb = await freshDb();
  await migrateReceiver(rdb.pool);
  receiver = buildReceiverApp(rdb.pool);
  await receiver.listen({ port: 0, host: "127.0.0.1" });
  worker = new Worker({ pool: h.pool, queues: { [DELIVER_QUEUE]: deliveryQueue(h.pool) }, pollMs: 25, scheduler: false, log: silentLogger }).start();
});
afterAll(async () => {
  await worker.stop(5000);
  await h.assertInvariants(true);
  await receiver.close();
  await rdb.drop();
  await h.close();
});

describe("end to end", () => {
  it("create → bank → ledger → event → webhook → refund → console → reconciliation", async () => {
    const m = await h.merchant("E2E shop");
    const rurl = `http://127.0.0.1:${(receiver.server.address() as AddressInfo).port}`;
    const ep = (await h.call("POST", "/v1/webhook_endpoints", { key: m.key, body: { url: `${rurl}/hooks` } })).body;
    await fetch(`${rurl}/_secrets`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: ep.secret }) });
    const src = await h.account(m.key, { topup: 50_000 });
    const p = await h.pay(m.key, src, 12_345, "e2e-1", { description: "Order #1" });
    expect(p.status).toBe(201);
    const r = await h.call("POST", `/v1/payments/${p.body.id}/refunds`, { key: m.key, idem: "e2e-r1", body: { amount_minor: 2_345 } });
    expect(r.status).toBe(201);
    const bal = (await h.call("GET", "/v1/balance", { key: m.key })).body.balances[0];
    expect(bal.balance_minor).toBe(10_000);
    // Both events reach the receiver, verified.
    for (let i = 0; i < 200; i++) {
      const n = (await rdb.pool.query("SELECT count(*)::int AS n FROM receiver_events")).rows[0].n;
      if (n === 2) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    const types = (await rdb.pool.query("SELECT body->>'type' AS t FROM receiver_events ORDER BY first_seen")).rows.map((x) => x.t);
    expect(types).toEqual([`${m.id}.payment.succeeded`, `${m.id}.refund.succeeded`]);
    // The console's payment view: ledger entries for the payment and its refund, events with deliveries.
    const view = (await h.call("GET", `/admin/payments/${p.body.id}`, { admin: true })).body;
    expect(view.ledger_entries).toHaveLength(4);
    expect(view.events).toHaveLength(2);
    expect(view.events.every((e: { deliveries: Array<{ state: string }> }) => e.deliveries.some((d) => d.state === "delivered"))).toBe(true);
    const ov = (await h.call("GET", "/admin/overview", { admin: true })).body;
    expect(ov.invariants.ok).toBe(true);
    const rec = await h.call("POST", "/admin/reconciliations", { admin: true, body: { grace_ms: 0 } });
    expect(rec.status).toBe(201);
    expect(rec.body.mismatches).toEqual([]);
    expect(rec.body.counts.matched).toBe(2);
  });
});
