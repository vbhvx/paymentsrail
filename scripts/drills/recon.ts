// Drill: alter the bank's records and check reconciliation reports every change (G7).
import { runDrill } from "./common.js";

await runDrill("recon", "alter, delete, duplicate and invent bank records; reconcile", {}, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  const m = await s.setup({ topup: 10_000_000 });
  const pays = [];
  for (let i = 0; i < 30; i++) pays.push((await s.call("POST", "/v1/payments", { key: m.key, idem: `rc-${i}`, body: { amount_minor: 2000 + i * 10, currency: "USD", source_account: m.account } })).body);
  for (let i = 0; i < 5; i++) await s.call("POST", `/v1/payments/${pays[i].id}/refunds`, { key: m.key, idem: `rcr-${i}`, body: { amount_minor: 500 } });
  const clean = (await s.call("POST", "/admin/reconciliations", { admin: true, body: { grace_ms: 0 } })).body;
  d.check("clean run: 35 matched, 0 mismatches", clean.counts.matched === 35 && clean.mismatches.length === 0, clean.counts);
  await db.query("UPDATE bank.statement_lines SET amount_minor = amount_minor - 10 WHERE ref = $1", [pays[10].bank_ref]);
  await db.query("DELETE FROM bank.statement_lines WHERE ref = $1", [pays[11].bank_ref]);
  await db.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency, occurred_at) SELECT ref, direction, amount_minor, currency, occurred_at FROM bank.statement_lines WHERE ref = $1", [pays[12].bank_ref]);
  await db.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency, occurred_at) VALUES ('bref_injected_extra', 'in', 9999, 'USD', now() - interval '5 minutes')");
  const r = (await s.call("POST", "/admin/reconciliations", { admin: true, body: { grace_ms: 0 } })).body;
  const cat = (ref: string) => r.mismatches.find((x: { bank_ref: string }) => x.bank_ref === ref)?.category;
  const expected = { [pays[10].bank_ref]: "amount_mismatch", [pays[11].bank_ref]: "missing_at_bank", [pays[12].bank_ref]: "duplicate_at_bank", bref_injected_extra: "extra_at_bank" };
  const got = Object.fromEntries(Object.keys(expected).map((k) => [k, cat(k)]));
  d.check("each injected change is reported with the right category, and nothing else", JSON.stringify(got) === JSON.stringify(expected) && r.mismatches.length === 4, { got, counts: r.counts });
  d.facts = { clean: clean.counts, after_injection: r.counts, mismatches: r.mismatches };
});
