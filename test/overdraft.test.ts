// G3 / INV-4: no account goes below its floor, even under concurrency.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, harness, type Harness } from "./helpers.js";

let h: Harness;
let m: { id: string; key: string };
beforeAll(async () => {
  h = await harness();
  m = await h.merchant();
});
afterAll(async () => {
  await h.setBankFault("ok");
  await h.assertInvariants();
  await h.close();
});

describe("overdraft (G3, INV-4)", () => {
  it("20 parallel payments of 100 against a balance of 1000: exactly 10 succeed", async () => {
    const src = await h.account(m.key, { topup: 1000 });
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => h.pay(m.key, src, 100, `od-a-${i}`)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(10);
    expect(res.filter((r) => r.status === 402 && r.body.error.code === "insufficient_funds")).toHaveLength(10);
    const a = (await h.pool.query("SELECT balance_minor::int AS b, held_minor::int AS held FROM accounts WHERE id = $1", [src])).rows[0];
    expect(a).toEqual({ b: 0, held: 0 });
  });

  it("holds count: with a slow bank, payments in flight still reserve the balance", async () => {
    const src = await h.account(m.key, { topup: 1000 });
    await h.setBankFault("slow", { delay_ms: 300 });
    const res = await Promise.all(Array.from({ length: 25 }, (_, i) => h.pay(m.key, src, 150, `od-b-${i}`)));
    await h.setBankFault("ok");
    expect(res.filter((r) => r.status === 201)).toHaveLength(6); // floor(1000 / 150)
    expect(await count(h.pool, "SELECT count(*) AS n FROM bank.transfers t JOIN payments p ON p.bank_ref = t.ref WHERE p.source_account_id = $1", [src])).toBe(6);
  });

  it("an overdraft limit (floor -500) is honoured exactly", async () => {
    const src = await h.account(m.key, { topup: 1000, min_balance: -500 });
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => h.pay(m.key, src, 100, `od-c-${i}`)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(15);
    expect((await h.pool.query("SELECT balance_minor::int AS b FROM accounts WHERE id = $1", [src])).rows[0].b).toBe(-500);
  });

  it("mixed amounts in parallel never break the floor", async () => {
    const src = await h.account(m.key, { topup: 5000 });
    const amounts = Array.from({ length: 40 }, (_, i) => 37 + ((i * 97) % 600));
    const res = await Promise.all(amounts.map((a, i) => h.pay(m.key, src, a, `od-d-${i}`)));
    const spent = res.filter((r) => r.status === 201).reduce((s, r) => s + r.body.amount_minor, 0);
    expect(spent).toBeLessThanOrEqual(5000);
    const b = (await h.pool.query("SELECT balance_minor::int AS b FROM accounts WHERE id = $1", [src])).rows[0].b;
    expect(b).toBe(5000 - spent);
    expect(b).toBeGreaterThanOrEqual(0);
  });
});
