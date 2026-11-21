// G2, G3, INV-2, INV-4, INV-7 as properties: for random sequences of top-ups, payments, refunds, bank
// outcomes (including lost responses) and recovery runs, every invariant holds after every sequence.
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Bank, BankOutcome, BankRequest, BankTransfer } from "../src/bank/client.js";
import { ApiError } from "../src/errors.js";
import { checkInvariants } from "../src/invariants.js";
import { createPayment, createRefund, createTopup, recoverPending, type Deps } from "../src/payments.js";
import { freshDb } from "./helpers.js";

type Script = "captured" | "declined" | "unavailable" | "lost_captured" | "lost_unprocessed";

/** An in-memory bank whose next answer is chosen by the test. "lost_*" = the response never arrives. */
class ScriptedBank implements Bank {
  next: Script = "captured";
  transfers = new Map<string, BankTransfer>();
  async transfer(req: BankRequest): Promise<BankOutcome> {
    const prev = this.transfers.get(req.ref);
    if (prev) return prev.status === "captured" ? { outcome: "captured" } : { outcome: "declined", code: prev.status === "voided" ? "voided" : "do_not_honor" };
    const rec = (status: BankTransfer["status"]): BankTransfer => ({ ref: req.ref, kind: req.kind, amount_minor: req.amountMinor, currency: req.currency, status, decline_code: status === "declined" ? "do_not_honor" : null });
    switch (this.next) {
      case "captured":
        this.transfers.set(req.ref, rec("captured"));
        return { outcome: "captured" };
      case "declined":
        this.transfers.set(req.ref, rec("declined"));
        return { outcome: "declined", code: "do_not_honor" };
      case "unavailable":
        return { outcome: "unavailable", detail: "scripted outage" };
      case "lost_captured":
        this.transfers.set(req.ref, rec("captured"));
        return { outcome: "unknown", detail: "scripted lost response" };
      case "lost_unprocessed":
        return { outcome: "unknown", detail: "scripted lost request" };
    }
  }
  async status(ref: string) {
    return this.transfers.get(ref) ?? null;
  }
  async void(req: BankRequest) {
    const prev = this.transfers.get(req.ref);
    if (prev) return prev;
    const t: BankTransfer = { ref: req.ref, kind: req.kind, amount_minor: req.amountMinor, currency: req.currency, status: "voided", decline_code: null };
    this.transfers.set(req.ref, t);
    return t;
  }
  async statement() {
    return [];
  }
}

let db: Awaited<ReturnType<typeof freshDb>>;
const bank = new ScriptedBank();
let d: Deps;
const ACCOUNTS = ["acct_p0", "acct_p1", "acct_p2"];
let n = 0;

beforeAll(async () => {
  db = await freshDb();
  d = { pool: db.pool, bank, idemLockTtlMs: 0 };
  await db.pool.query("INSERT INTO merchants (id, name) VALUES ('mer_propertyab', 'P')");
  await db.pool.query(
    "INSERT INTO accounts (id, merchant_id, kind, name, currency, min_balance) VALUES ('acct_p0', 'mer_propertyab', 'customer', 'p0', 'USD', 0), ('acct_p1', 'mer_propertyab', 'customer', 'p1', 'USD', 0), ('acct_p2', 'mer_propertyab', 'customer', 'p2', 'USD', -1000)",
  );
});
afterAll(async () => {
  await db.drop();
});

const script = fc.constantFrom<Script>("captured", "captured", "captured", "declined", "unavailable", "lost_captured", "lost_unprocessed");
const op = fc.oneof(
  fc.record({ t: fc.constant("topup" as const), acct: fc.nat(2), amt: fc.integer({ min: 1, max: 5000 }) }),
  fc.record({ t: fc.constant("pay" as const), acct: fc.nat(2), amt: fc.integer({ min: 1, max: 3000 }), outcome: script, reuse: fc.boolean() }),
  fc.record({ t: fc.constant("refund" as const), pick: fc.nat(), amt: fc.option(fc.integer({ min: 1, max: 3000 })), outcome: script }),
  fc.record({ t: fc.constant("recover" as const) }),
);

const ctx = (key: string, path: string) => ({ merchantId: "mer_propertyab", requestId: null, idemKey: key, method: "POST", path });

type Op = typeof op extends fc.Arbitrary<infer T> ? T : never;
async function run(ops: Op[]) {
  let lastKey = "";
  for (const o of ops) {
    try {
      if (o.t === "topup") {
        await createTopup(d, ctx(`k${n++}`, `/v1/accounts/${ACCOUNTS[o.acct]}/topups`), ACCOUNTS[o.acct]!, { amount_minor: o.amt });
      } else if (o.t === "pay") {
        bank.next = o.outcome;
        const key = o.reuse && lastKey ? lastKey : `k${n++}`;
        lastKey = key;
        await createPayment(d, ctx(key, "/v1/payments"), { amount_minor: o.amt, currency: "USD", source_account: ACCOUNTS[o.acct]! });
      } else if (o.t === "refund") {
        const ps = (await db.pool.query("SELECT id FROM payments WHERE status = 'succeeded' ORDER BY created_at")).rows;
        if (!ps.length) continue;
        bank.next = o.outcome;
        const pid = ps[o.pick % ps.length].id;
        await createRefund(d, ctx(`k${n++}`, `/v1/payments/${pid}/refunds`), pid, o.amt === null ? {} : { amount_minor: o.amt });
      } else {
        await recoverPending(d, 0);
      }
    } catch (e) {
      // Expected business rejections (422 over-refund, 409 in flight / not refundable, 404) are fine.
      if (!(e instanceof ApiError) || e.status >= 500) throw e;
    }
  }
}

describe("property: invariants hold over random operation sequences (G2, G3, INV-2, INV-4, INV-7)", () => {
  it("global sum zero, balanced transactions, floors, holds, refund bounds, events", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 30 }), async (ops) => {
        await run(ops);
        const mid = await checkInvariants(db.pool);
        expect(mid.violations).toEqual([]);
        // Recovery resolves every unknown outcome, and the invariants still hold.
        await recoverPending(d, 0);
        const after = await checkInvariants(db.pool);
        expect(after.violations).toEqual([]);
        expect(after.stats.payments_pending).toBe(0);
      }),
      { numRuns: 60, seed: 20261216 },
    );
    const s = (await checkInvariants(db.pool)).stats;
    expect(s.ledger_sum).toBe(0);
    expect(s.payments).toBeGreaterThan(50);
  });
});
