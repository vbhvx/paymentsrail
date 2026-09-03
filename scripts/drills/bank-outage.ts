// Drill: the bank fails (503), is killed outright, hangs without processing, and hangs after capturing.
// Expected: payments fail cleanly or stay pending without touching the ledger; recovery resolves the
// pending ones from the bank's own record; retries with the same keys are safe (one charge at most).
import type pg from "pg";
import { sleep } from "../stack.js";
import { runDrill, waitUntil } from "./common.js";
import { setBankFault } from "./hooks-util.js";

const ENV = { BANK_TIMEOUT_MS: "800", RECOVER_OLDER_THAN_MS: "1500", RECOVER_EVERY_MS: "500", IDEM_LOCK_TTL_MS: "2000" };
const n = async (db: pg.Pool, sql: string) => Number((await db.query(sql)).rows[0].count);

await runDrill("bank-outage", "bank returns 503, is killed, hangs; recovery and retries", ENV, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  await s.start("worker");
  const m = await s.setup({ topup: 100_000_000 });
  const pay = (idem: string, amount: number) => s.call("POST", "/v1/payments", { key: m.key, idem, body: { amount_minor: amount, currency: "USD", source_account: m.account }, timeoutMs: 10_000 });
  const facts: Record<string, unknown> = {};

  // 1. Bank answers 503 for everything.
  const tx0 = await n(db, "SELECT count(*) FROM ledger_transactions");
  await setBankFault(s, "fail");
  const a = await Promise.all(Array.from({ length: 20 }, (_, i) => pay(`bo-a-${i}`, 1000 + 2 * i)));
  const tx1 = await n(db, "SELECT count(*) FROM ledger_transactions");
  d.check("bank 503: all 20 payments answer 503 bank_unavailable; ledger unchanged; no holds left", a.every((r) => r.status === 503 && r.body.error.code === "bank_unavailable") && tx1 === tx0 && (await n(db, "SELECT count(*) FROM accounts WHERE held_minor <> 0")) === 0, { statuses: a.map((r) => r.status) });
  await setBankFault(s, "ok");
  const a2 = await Promise.all(Array.from({ length: 20 }, (_, i) => pay(`bo-a-${i}`, 1000 + 2 * i)));
  const a3 = await Promise.all(Array.from({ length: 20 }, (_, i) => pay(`bo-a-${i}`, 1000 + 2 * i)));
  d.check("after recovery, retrying the same 20 keys charges each exactly once (and replays thereafter)", a2.every((r) => r.status === 201) && a3.every((r, i) => r.body.id === a2[i]!.body.id) && (await n(db, "SELECT count(*) FROM ledger_transactions")) === tx0 + 20);
  facts.outage_503 = { payments: 20, ledger_tx_added_during_outage: tx1 - tx0, retried_ok: a2.filter((r) => r.status === 201).length };

  // 2. Bank process killed: connection refused is a definite failure.
  await s.kill("bank");
  const b = await Promise.all(Array.from({ length: 10 }, (_, i) => pay(`bo-b-${i}`, 2000 + i)));
  d.check("bank process down: 10 payments answer 503, nothing pending", b.every((r) => r.status === 503) && (await n(db, "SELECT count(*) FROM payments WHERE status = 'pending'")) === 0, { statuses: b.map((r) => r.status) });
  await s.start("bank");
  const b2 = await Promise.all(Array.from({ length: 10 }, (_, i) => pay(`bo-b-${i}`, 2000 + i)));
  d.check("bank back: the same keys succeed once", b2.every((r) => r.status === 201));

  // 3. Bank hangs without processing: the API times out (unknown outcome), recovery voids at the bank.
  await setBankFault(s, "hang", { delay_ms: 5000 });
  const c = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(`bo-c-${i}`, 3000 + i)));
  await setBankFault(s, "ok");
  d.check("bank hang: payments answer 202 pending (outcome unknown), funds held", c.every((r) => r.status === 202) && (await n(db, "SELECT count(*) FROM accounts WHERE held_minor > 0")) === 1);
  const cRes = await waitUntil(async () => ((await n(db, "SELECT count(*) FROM payments WHERE amount_minor BETWEEN 3000 AND 3004 AND status = 'pending'")) === 0 ? true : null), 20_000);
  const voided = await n(db, "SELECT count(*) FROM bank.transfers WHERE status = 'voided'");
  d.check("recovery resolves them as failed bank_no_record and voids the references at the bank", !!cRes && voided === 5 && (await n(db, "SELECT count(*) FROM payments WHERE amount_minor BETWEEN 3000 AND 3004 AND failure_code = 'bank_no_record'")) === 5);
  await sleep(4500); // let the bank's hung handlers finish: they must not capture anything
  d.check("the hung requests never captured a voided reference", (await n(db, "SELECT count(*) FROM bank.statement_lines l JOIN payments p ON p.bank_ref = l.ref WHERE p.amount_minor BETWEEN 3000 AND 3004")) === 0);
  const c2 = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(`bo-c-${i}`, 3000 + i)));
  d.check("retrying the same keys succeeds once each", c2.every((r) => r.status === 201));

  // 4. Bank captures, then the response is lost.
  await setBankFault(s, "hang_after_capture", { delay_ms: 3000 });
  const e = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(`bo-e-${i}`, 4000 + i)));
  await setBankFault(s, "ok");
  const eRes = await waitUntil(async () => ((await n(db, "SELECT count(*) FROM payments WHERE amount_minor BETWEEN 4000 AND 4004 AND status = 'succeeded'")) === 5 ? true : null), 20_000);
  const e2 = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(`bo-e-${i}`, 4000 + i)));
  d.check("lost bank responses: 202, then recovery commits them as succeeded from the bank's record; retries replay the same payment", e.every((r) => r.status === 202) && !!eRes && e2.every((r, i) => r.status === 201 && r.body.id === e[i]!.body.id));
  facts.recovery_pending_after_hang_ms = "resolved within the 20 s wait (RECOVER_OLDER_THAN_MS=1500, RECOVER_EVERY_MS=500)";
  d.facts = facts;
});
