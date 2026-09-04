// FR-2 / INV-7: refunds are bounded by the original payment, even under concurrency.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, harness, type Harness } from "./helpers.js";

let h: Harness;
let m: { id: string; key: string };
let src: string;
beforeAll(async () => {
  h = await harness();
  m = await h.merchant();
  src = await h.account(m.key, { topup: 1_000_000 });
});
afterAll(async () => {
  await h.assertInvariants();
  await h.close();
});

const refund = (pid: string, idem: string, body: Record<string, unknown> = {}, key = m.key) => h.call("POST", `/v1/payments/${pid}/refunds`, { key, idem, body });

describe("refunds (FR-2, INV-7)", () => {
  it("partial then full refund; the ledger reverses exactly; over-refund is 422", async () => {
    const p = (await h.pay(m.key, src, 1000, "r-p1")).body;
    const before = (await h.pool.query("SELECT balance_minor::int AS b FROM accounts WHERE id = $1", [src])).rows[0].b;
    const r1 = await refund(p.id, "r-1", { amount_minor: 300, reason: "partial" });
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ object: "refund", status: "succeeded", amount_minor: 300 });
    const r2 = await refund(p.id, "r-2", { amount_minor: 701 });
    expect(r2.status).toBe(422);
    expect(r2.body.error).toMatchObject({ code: "refund_exceeds_payment", refundable_minor: 700 });
    const r3 = await refund(p.id, "r-3"); // no amount: the remainder
    expect(r3.status).toBe(201);
    expect(r3.body.amount_minor).toBe(700);
    const after = (await h.pool.query("SELECT balance_minor::int AS b FROM accounts WHERE id = $1", [src])).rows[0].b;
    expect(after - before).toBe(1000);
    expect((await refund(p.id, "r-4", { amount_minor: 1 })).status).toBe(422);
    const detail = (await h.call("GET", `/v1/payments/${p.id}`, { key: m.key })).body;
    expect(detail.refunds).toHaveLength(2);
    expect(detail.ledger_entries).toHaveLength(6);
  });

  it("20 parallel refunds of 100 against a payment of 1000: exactly 10 succeed", async () => {
    const p = (await h.pay(m.key, src, 1000, "r-p2")).body;
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => refund(p.id, `r-par-${i}`, { amount_minor: 100 })));
    expect(res.filter((r) => r.status === 201)).toHaveLength(10);
    expect(res.filter((r) => r.status === 422)).toHaveLength(10);
    expect(await count(h.pool, "SELECT count(*) AS n FROM refunds WHERE payment_id = $1 AND status = 'succeeded'", [p.id])).toBe(10);
  });

  it("parallel full refunds with different keys: only one wins", async () => {
    const p = (await h.pay(m.key, src, 500, "r-p3")).body;
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => refund(p.id, `r-full-${i}`)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
  });

  it("a refund is idempotent by key", async () => {
    const p = (await h.pay(m.key, src, 800, "r-p4")).body;
    const res = await Promise.all(Array.from({ length: 10 }, () => refund(p.id, "r-same", { amount_minor: 200 })));
    expect(res.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(await count(h.pool, "SELECT count(*) AS n FROM refunds WHERE payment_id = $1", [p.id])).toBe(1);
  });

  it("a declined refund releases its claim on the remainder", async () => {
    const p = (await h.pay(m.key, src, 1000, "r-p5")).body;
    const bad = await refund(p.id, "r-dec", { amount_minor: 113 }); // ends in 13: the simulated bank declines
    expect(bad.status).toBe(402);
    const ok = await refund(p.id, "r-after-dec"); // the full 1000 is still refundable
    expect(ok.status).toBe(201);
    expect(ok.body.amount_minor).toBe(1000);
  });

  it("only succeeded payments can be refunded; the refund scope is required", async () => {
    const failed = (await h.pay(m.key, src, 2013, "r-p6")).body;
    const r = await refund(failed.id, "r-on-failed");
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("payment_not_refundable");
    const k = await h.call("POST", `/admin/merchants/${m.id}/keys`, { admin: true, body: { scopes: ["read", "write"] } });
    const p = (await h.pay(m.key, src, 100, "r-p7")).body;
    const noScope = await refund(p.id, "r-noscope", {}, k.body.key);
    expect(noScope.status).toBe(403);
    expect(noScope.body.error.code).toBe("insufficient_scope");
  });
});
