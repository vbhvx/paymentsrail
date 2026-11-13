// Drill: the same payment 50 times in parallel, over real HTTP to a real API process. Five rounds.
import { runDrill } from "./common.js";

await runDrill("duplicates", "send the same payment 50 times in parallel (5 rounds)", {}, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  const m = await s.setup({ topup: 10_000_000 });
  const rounds = [];
  for (let round = 0; round < 5; round++) {
    const body = { amount_minor: 1999 + round, currency: "USD", source_account: m.account, description: `dup round ${round}` };
    const res = await Promise.all(Array.from({ length: 50 }, () => s.call("POST", "/v1/payments", { key: m.key, idem: `dup-${round}`, body })));
    const statuses: Record<string, number> = {};
    for (const r of res) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    const payments = Number((await db.query("SELECT count(*) FROM payments WHERE description = $1", [body.description])).rows[0].count);
    const ledger = Number((await db.query("SELECT count(*) FROM ledger_transactions t JOIN payments p ON p.id = t.payment_id WHERE p.description = $1", [body.description])).rows[0].count);
    const bankLines = Number((await db.query("SELECT count(*) FROM bank.statement_lines l JOIN payments p ON p.bank_ref = l.ref WHERE p.description = $1", [body.description])).rows[0].count);
    const ids = new Set(res.filter((r) => r.status === 201).map((r) => r.body.id));
    rounds.push({ round, statuses, payments, ledger_transactions: ledger, bank_lines: bankLines, distinct_ids_returned: ids.size });
    d.check(`round ${round}: 50 requests -> 1 payment, 1 ledger transaction, 1 bank line`, payments === 1 && ledger === 1 && bankLines === 1 && ids.size === 1, { statuses, payments, ledger, bankLines });
  }
  d.facts.rounds = rounds;
});
