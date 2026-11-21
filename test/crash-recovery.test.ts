// G4: whatever point a request dies at, recovery leaves either a payment fully committed with its ledger
// transaction and event, or a failed payment with no ledger effect. The process-kill version of this is
// `npm run drill:kill`; here the "crash" is a bank wrapper that aborts the request at a chosen point.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpBank, type Bank, type BankRequest } from "../src/bank/client.js";
import { recoverPending, type Deps } from "../src/payments.js";
import { count, harness, type Harness } from "./helpers.js";

let crashMode: "none" | "before_bank" | "after_bank" = "none";
let real: HttpBank;
const crashingBank: Bank = {
  async transfer(req: BankRequest) {
    if (crashMode === "before_bank") throw new Error("simulated crash before the bank call");
    const out = await real.transfer(req);
    if (crashMode === "after_bank") throw new Error("simulated crash after the bank answered");
    return out;
  },
  status: (ref, rid) => real.status(ref, rid),
  void: (req) => real.void(req),
  statement: (u) => real.statement(u),
};

let h: Harness;
let m: { id: string; key: string };
let src: string;
const TTL = 800;

beforeAll(async () => {
  h = await harness({ idemLockTtlMs: TTL, bank: crashingBank });
  real = new HttpBank(h.bankUrl, 1000);
  m = await h.merchant();
  src = await h.account(m.key, { topup: 100_000 });
});
afterAll(async () => {
  await h.assertInvariants();
  await h.close();
});

const deps = (): Deps => ({ pool: h.pool, bank: real, idemLockTtlMs: TTL });
const state = async (amount: number) => {
  const p = (await h.pool.query("SELECT * FROM payments WHERE amount_minor = $1 ORDER BY created_at", [amount])).rows;
  const tx = await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions t JOIN payments p ON p.id = t.payment_id WHERE p.amount_minor = $1", [amount]);
  const ev = await count(h.pool, "SELECT count(*) AS n FROM knock_events e JOIN payments p ON e.id LIKE 'evt_' || p.id || '%' WHERE p.amount_minor = $1", [amount]);
  return { payments: p, ledgerTx: tx, events: ev };
};

describe("crash safety (G4)", () => {
  it("crash after the pending row, before the bank: recovery voids at the bank and fails it; nothing moved", async () => {
    crashMode = "before_bank";
    const r = await h.pay(m.key, src, 5101, "c-1");
    crashMode = "none";
    expect(r.status).toBe(500);
    let s = await state(5101);
    expect(s.payments[0].status).toBe("pending");
    expect(s.ledgerTx).toBe(0);
    await recoverPending(deps(), 0);
    s = await state(5101);
    expect(s.payments[0]).toMatchObject({ status: "failed", failure_code: "bank_no_record" });
    expect(s.ledgerTx).toBe(0);
    expect(s.events).toBe(1); // payment.failed
    // Nothing was charged, so the key was freed: the client's retry is a fresh attempt that succeeds once.
    const retry = await h.pay(m.key, src, 5101, "c-1");
    expect(retry.status).toBe(201);
    expect((await state(5101)).ledgerTx).toBe(1);
  });

  it("crash after the bank captured, before finalize: recovery commits payment, ledger and event together", async () => {
    crashMode = "after_bank";
    const r = await h.pay(m.key, src, 5202, "c-2");
    crashMode = "none";
    expect(r.status).toBe(500);
    expect((await state(5202)).ledgerTx).toBe(0);
    const rec = await recoverPending(deps(), 0);
    expect(rec.resolved).toBeGreaterThanOrEqual(1);
    const s = await state(5202);
    expect(s.payments).toHaveLength(1);
    expect(s.payments[0].status).toBe("succeeded");
    expect(s.ledgerTx).toBe(1);
    expect(s.events).toBe(1);
    const replay = await h.pay(m.key, src, 5202, "c-2");
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(s.payments[0].id);
  });

  it("a client retry after the lock TTL resumes the stranded payment itself (no worker needed)", async () => {
    crashMode = "after_bank";
    await h.pay(m.key, src, 5303, "c-3");
    crashMode = "none";
    expect((await h.pay(m.key, src, 5303, "c-3")).status).toBe(409); // owner presumed alive
    await new Promise((r) => setTimeout(r, TTL + 200));
    const retry = await h.pay(m.key, src, 5303, "c-3");
    expect(retry.status).toBe(201);
    const s = await state(5303);
    expect(s.payments).toHaveLength(1);
    expect(s.ledgerTx).toBe(1);
  });

  it("recovery and a resuming retry racing each other still post once", async () => {
    crashMode = "after_bank";
    await h.pay(m.key, src, 5404, "c-4");
    crashMode = "none";
    await new Promise((r) => setTimeout(r, TTL + 200));
    const [a, b, c] = await Promise.all([h.pay(m.key, src, 5404, "c-4"), recoverPending(deps(), 0), recoverPending(deps(), 0)]);
    expect([201, 409]).toContain(a.status);
    expect(b.errors + c.errors).toBe(0);
    const s = await state(5404);
    expect(s.payments).toHaveLength(1);
    expect(s.ledgerTx).toBe(1);
  });

  it("abandoned keys (owner died before creating anything) are swept so the client can retry", async () => {
    await h.pool.query("INSERT INTO idempotency_keys (merchant_id, key, request_method, request_path, request_hash, state, locked_at) VALUES ($1, 'c-5', 'POST', '/v1/payments', 'x', 'in_flight', now() - interval '1 hour')", [m.id]);
    const r = await recoverPending(deps(), 0);
    expect(r.sweptKeys).toBeGreaterThanOrEqual(1);
    expect((await h.pay(m.key, src, 5505, "c-5")).status).toBe(201);
  });

  it("a crashed refund is recovered the same way", async () => {
    const p = (await h.pay(m.key, src, 7000, "c-6")).body;
    crashMode = "after_bank";
    const r = await h.call("POST", `/v1/payments/${p.id}/refunds`, { key: m.key, idem: "c-6r", body: { amount_minor: 2500 } });
    crashMode = "none";
    expect(r.status).toBe(500);
    await recoverPending(deps(), 0);
    const rf = (await h.pool.query("SELECT status FROM refunds WHERE payment_id = $1", [p.id])).rows;
    expect(rf).toEqual([{ status: "succeeded" }]);
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions WHERE kind = 'refund' AND payment_id = $1", [p.id])).toBe(1);
  });
});
