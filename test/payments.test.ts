// Payments end to end against the simulated bank over HTTP: outcomes, holds, atomicity (INV-5),
// bank dedupe, and request-id propagation (NFR-2).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpBank } from "../src/bank/client.js";
import { finalize, recoverPending, type Deps } from "../src/payments.js";
import { count, harness, type Harness } from "./helpers.js";

let h: Harness;
let m: { id: string; key: string };
let src: string;
let failNext: string | null = null; // payment id whose finalize should blow up before COMMIT

beforeAll(async () => {
  h = await harness({
    bankTimeoutMs: 400,
    beforeFinalizeCommit: (_type, id) => {
      if (failNext && (failNext === "*" || failNext === id)) {
        failNext = null;
        throw new Error("injected failure after the ledger write, before COMMIT");
      }
    },
  });
  m = await h.merchant();
  src = await h.account(m.key, { topup: 1_000_000 });
});
afterAll(async () => {
  await h.setBankFault("ok");
  await h.assertInvariants();
  await h.close();
});

const deps = (): Deps => ({ pool: h.pool, bank: h.bank, idemLockTtlMs: 30_000 });
const acct = async (id: string) => (await h.pool.query("SELECT balance_minor::int AS b, held_minor::int AS held FROM accounts WHERE id = $1", [id])).rows[0];

describe("payments", () => {
  it("a captured payment moves money with two balanced entries and one event", async () => {
    const before = await acct(src);
    const r = await h.pay(m.key, src, 2500, "p-ok-1");
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ object: "payment", status: "succeeded", amount_minor: 2500, currency: "USD" });
    const after = await acct(src);
    expect(after.b).toBe(before.b - 2500);
    expect(after.held).toBe(0);
    const entries = (await h.pool.query("SELECT amount_minor::int AS a, direction FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id WHERE t.payment_id = $1 ORDER BY a", [r.body.id])).rows;
    expect(entries).toEqual([{ a: -2500, direction: "debit" }, { a: 2500, direction: "credit" }]);
    expect(await count(h.pool, "SELECT count(*) AS n FROM knock_events WHERE id = $1", [`evt_${r.body.id}_payment_succeeded`])).toBe(1);
    const detail = await h.call("GET", `/v1/payments/${r.body.id}`, { key: m.key });
    expect(detail.body.ledger_entries).toHaveLength(2);
  });

  it("a declined payment (amount ending in 13) fails cleanly: no ledger, hold released, failed event", async () => {
    const before = await acct(src);
    const r = await h.pay(m.key, src, 1013, "p-decline-1");
    expect(r.status).toBe(402);
    expect(r.body.error.code).toBe("do_not_honor");
    expect(await acct(src)).toEqual(before);
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions WHERE payment_id = $1", [r.body.id])).toBe(0);
    expect(await count(h.pool, "SELECT count(*) AS n FROM knock_events WHERE id = $1", [`evt_${r.body.id}_payment_failed`])).toBe(1);
  });

  it("insufficient funds is refused before the bank is called", async () => {
    const poor = await h.account(m.key, { topup: 100 });
    const r = await h.pay(m.key, poor, 101, "p-poor-1");
    expect(r.status).toBe(402);
    expect(r.body.error.code).toBe("insufficient_funds");
    expect(await count(h.pool, "SELECT count(*) AS n FROM bank.transfers WHERE ref = $1", [r.body.bank_ref])).toBe(0);
  });

  it("bank outage (503): payment fails, ledger unchanged, and a retry with the same key is a fresh, safe attempt", async () => {
    const txBefore = await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions");
    await h.setBankFault("fail");
    const r = await h.pay(m.key, src, 777, "p-outage-1");
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("bank_unavailable");
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions")).toBe(txBefore);
    expect((await acct(src)).held).toBe(0);
    await h.setBankFault("ok");
    const retry = await h.pay(m.key, src, 777, "p-outage-1");
    expect(retry.status).toBe(201);
    expect(retry.body.id).not.toBe(r.body.id);
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions")).toBe(txBefore + 1);
    const again = await h.pay(m.key, src, 777, "p-outage-1");
    expect(again.body.id).toBe(retry.body.id);
  });

  it("bank unreachable (connection refused) is a definite failure", async () => {
    const d: Deps = { pool: h.pool, bank: new HttpBank("http://127.0.0.1:59999", 400), idemLockTtlMs: 30_000 };
    const out = await d.bank.transfer({ ref: "bref_refused", kind: "charge", amountMinor: 1, currency: "USD" });
    expect(out.outcome).toBe("unavailable");
  });

  it("lost bank response (captured, then hang): 202 pending with the hold kept; recovery finalizes it as succeeded", async () => {
    await h.setBankFault("hang_after_capture", { delay_ms: 1500 });
    const r = await h.pay(m.key, src, 4200, "p-lost-1");
    await h.setBankFault("ok");
    expect(r.status).toBe(202);
    expect(r.body.status).toBe("pending");
    expect((await acct(src)).held).toBe(4200);
    // The twin request sees the key still in flight (the outcome is not known yet).
    expect((await h.pay(m.key, src, 4200, "p-lost-1")).status).toBe(409);
    const rec = await recoverPending(deps(), 0);
    expect(rec.resolved).toBeGreaterThanOrEqual(1);
    const p = (await h.call("GET", `/v1/payments/${r.body.id}`, { key: m.key })).body;
    expect(p.status).toBe("succeeded");
    expect(p.ledger_entries).toHaveLength(2);
    expect((await acct(src)).held).toBe(0);
    const replay = await h.pay(m.key, src, 4200, "p-lost-1");
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(r.body.id);
  });

  it("bank hang without processing: recovery voids the reference at the bank and fails the payment; retry is safe", async () => {
    await h.setBankFault("hang", { delay_ms: 1200 });
    const r = await h.pay(m.key, src, 999, "p-hang-1");
    await h.setBankFault("ok");
    expect(r.status).toBe(202);
    await recoverPending(deps(), 0);
    const p = (await h.call("GET", `/v1/payments/${r.body.id}`, { key: m.key })).body;
    expect(p.status).toBe("failed");
    expect(p.failure_code).toBe("bank_no_record");
    // A request still in transit can never capture a voided reference.
    const late = await h.bank.transfer({ ref: r.body.bank_ref, kind: "charge", amountMinor: 999, currency: "USD" });
    expect(late).toEqual({ outcome: "declined", code: "voided" });
    const retry = await h.pay(m.key, src, 999, "p-hang-1");
    expect(retry.status).toBe(201);
    expect(retry.body.id).not.toBe(r.body.id);
  });

  it("INV-5: a failure after the ledger write and before COMMIT leaves no ledger, no event, no status change", async () => {
    const txBefore = await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions");
    const evBefore = await count(h.pool, "SELECT count(*) AS n FROM knock_events");
    failNext = "*";
    const r = await h.pay(m.key, src, 3100, "p-atomic-1");
    expect(r.status).toBe(500);
    const p = (await h.pool.query("SELECT * FROM payments WHERE amount_minor = 3100")).rows[0];
    expect(p.status).toBe("pending");
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions")).toBe(txBefore);
    expect(await count(h.pool, "SELECT count(*) AS n FROM knock_events")).toBe(evBefore);
    // The bank did capture. Recovery reads that and commits payment + ledger + event together.
    await recoverPending(deps(), 0);
    const after = (await h.pool.query("SELECT status FROM payments WHERE id = $1", [p.id])).rows[0];
    expect(after.status).toBe("succeeded");
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions WHERE payment_id = $1", [p.id])).toBe(1);
    expect(await count(h.pool, "SELECT count(*) AS n FROM knock_events WHERE id = $1", [`evt_${p.id}_payment_succeeded`])).toBe(1);
  });

  it("a duplicate success from the bank posts once (dedupe by reference and by payment row lock)", async () => {
    const r = await h.pay(m.key, src, 600, "p-dupbank-1");
    expect(r.status).toBe(201);
    // The bank dedupes a repeated transfer with the same reference.
    const again = await h.bank.transfer({ ref: r.body.bank_ref, kind: "charge", amountMinor: 600, currency: "USD" });
    expect(again.outcome).toBe("captured");
    expect(await count(h.pool, "SELECT count(*) AS n FROM bank.statement_lines WHERE ref = $1", [r.body.bank_ref])).toBe(1);
    // Finalizing the same capture ten more times, concurrently, changes nothing.
    const res = await Promise.all(Array.from({ length: 10 }, () => finalize(deps(), "payment", r.body.id, { outcome: "captured" })));
    expect(res.every((x) => x.status === 201)).toBe(true);
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions WHERE payment_id = $1", [r.body.id])).toBe(1);
  });

  it("carries one request id through the API, the ledger, the bank and the event (NFR-2)", async () => {
    const rid = "trace-payment-0001";
    const r = await h.call("POST", "/v1/payments", { key: m.key, idem: "p-trace-1", headers: { "x-request-id": rid }, body: { amount_minor: 321, currency: "USD", source_account: src } });
    expect(r.headers.get("x-request-id")).toBe(rid);
    expect(r.body.request_id).toBe(rid);
    expect((await h.pool.query("SELECT request_id FROM ledger_transactions WHERE payment_id = $1", [r.body.id])).rows[0].request_id).toBe(rid);
    expect((await h.pool.query("SELECT request_id FROM bank.transfers WHERE ref = $1", [r.body.bank_ref])).rows[0].request_id).toBe(rid);
    const ev = (await h.pool.query("SELECT body FROM knock_events WHERE id = $1", [`evt_${r.body.id}_payment_succeeded`])).rows[0];
    expect(JSON.parse(ev.body).data.request_id).toBe(rid);
  });

  it("rejects bad input with stable error codes", async () => {
    const cases = [
      { amount_minor: 0, currency: "USD", source_account: src },
      { amount_minor: 1.5, currency: "USD", source_account: src },
      { amount_minor: "100", currency: "USD", source_account: src },
      { amount_minor: 100, currency: "XXX", source_account: src },
      { amount_minor: 100, currency: "USD", source_account: src, extra: true },
    ];
    for (const [i, body] of cases.entries()) {
      const r = await h.call("POST", "/v1/payments", { key: m.key, idem: `bad-${i}`, body });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("validation_error");
      expect(r.body.error.request_id).toBeTruthy();
    }
    const eur = await h.call("POST", "/v1/payments", { key: m.key, idem: "bad-cur", body: { amount_minor: 100, currency: "EUR", source_account: src } });
    expect(eur.status).toBe(400);
    expect(eur.body.error.code).toBe("currency_mismatch");
  });

  it("refuses an invalid status transition in the database", async () => {
    const r = await h.pay(m.key, src, 50, "p-trans-1");
    await expect(h.pool.query("UPDATE payments SET status = 'failed', failure_code = 'x' WHERE id = $1", [r.body.id])).rejects.toThrow(/terminal/);
    await expect(h.pool.query("UPDATE payments SET amount_minor = 1 WHERE id = $1", [r.body.id])).rejects.toThrow(/immutable|terminal/);
  });
});
