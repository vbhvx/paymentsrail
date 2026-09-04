// G7 / INV-9: reconciliation reports every kind of mismatch between the ledger and the bank statement.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reconcile } from "../src/recon.js";
import { harness, type Harness } from "./helpers.js";

let h: Harness;
let m: { id: string; key: string };
let src: string;
const pays: Array<{ id: string; bank_ref: string }> = [];

beforeAll(async () => {
  h = await harness({ bankTimeoutMs: 300 });
  m = await h.merchant();
  src = await h.account(m.key, { topup: 1_000_000 });
  for (let i = 0; i < 8; i++) pays.push((await h.pay(m.key, src, 1000 + i * 10, `rc-${i}`)).body);
  await h.call("POST", `/v1/payments/${pays[0]!.id}/refunds`, { key: m.key, idem: "rc-r0", body: { amount_minor: 400 } });
  await h.pay(m.key, src, 513, "rc-declined"); // declined: no money, no bank line, not an item
});
afterAll(async () => {
  await h.setBankFault("ok");
  await h.close();
});

describe("reconciliation (G7, INV-9)", () => {
  it("a clean ledger and statement reconcile with zero mismatches", async () => {
    const r = await reconcile(h.pool, h.bank, { graceMs: 0 });
    expect(r.mismatches).toEqual([]);
    expect(r.counts.matched).toBe(9); // 8 payments + 1 refund
  });

  it("detects missing, extra, amount-mismatched and duplicate bank records, and nothing else", async () => {
    await h.pool.query("DELETE FROM bank.statement_lines WHERE ref = $1", [pays[1]!.bank_ref]); // missing at bank
    await h.pool.query("UPDATE bank.statement_lines SET amount_minor = amount_minor + 1 WHERE ref = $1", [pays[2]!.bank_ref]); // amount
    await h.pool.query("UPDATE bank.statement_lines SET direction = 'out' WHERE ref = $1", [pays[3]!.bank_ref]); // direction
    await h.pool.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency, occurred_at) SELECT ref, direction, amount_minor, currency, occurred_at FROM bank.statement_lines WHERE ref = $1", [pays[4]!.bank_ref]); // duplicate
    await h.pool.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency, occurred_at) VALUES ('bref_unknown_to_rail', 'in', 4242, 'USD', now() - interval '1 minute')"); // extra
    const r = await reconcile(h.pool, h.bank, { graceMs: 0 });
    const by = (cat: string) => r.mismatches.filter((x) => x.category === cat).map((x) => x.bank_ref).sort();
    expect(by("missing_at_bank")).toEqual([pays[1]!.bank_ref]);
    expect(by("amount_mismatch")).toEqual([pays[2]!.bank_ref, pays[3]!.bank_ref].sort());
    expect(by("duplicate_at_bank")).toEqual([pays[4]!.bank_ref]);
    expect(by("extra_at_bank")).toEqual(["bref_unknown_to_rail"]);
    expect(r.mismatches).toHaveLength(5);
    expect(r.counts.matched).toBe(5); // 9 rail items, 4 of them disagree
    const amt = r.mismatches.find((x) => x.bank_ref === pays[2]!.bank_ref)!;
    expect(amt.bank_amount_minor! - amt.rail_amount_minor!).toBe(1);
    // The run and its report are stored for the console.
    const runs = await h.call("GET", "/admin/reconciliations", { admin: true });
    expect(runs.body.data[0]).toMatchObject({ matched: 5, mismatched: 5 });
  });

  it("reports an unknown outcome: the bank captured, the rail is still pending", async () => {
    await h.setBankFault("hang_after_capture", { delay_ms: 800 });
    const p = await h.pay(m.key, src, 2222, "rc-unknown");
    await h.setBankFault("ok");
    expect(p.status).toBe(202);
    await new Promise((r) => setTimeout(r, 900));
    const r = await reconcile(h.pool, h.bank, { graceMs: 0 });
    expect(r.mismatches.find((x) => x.bank_ref === p.body.bank_ref)?.category).toBe("unknown_outcome");
  });

  it("the duplicate-line fault mode at the bank is caught", async () => {
    await h.setBankFault("duplicate");
    const p = await h.pay(m.key, src, 3333, "rc-dupline");
    await h.setBankFault("ok");
    expect(p.status).toBe(201);
    const r = await reconcile(h.pool, h.bank, { graceMs: 0 });
    expect(r.mismatches.find((x) => x.bank_ref === p.body.bank_ref)?.category).toBe("duplicate_at_bank");
  });
});
