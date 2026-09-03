// Drill: 20 parallel payments against a small balance, over real HTTP (G3). Then the same with a slow bank,
// so every payment is in flight at once and only the holds stand between the account and an overdraft.
import { runDrill } from "./common.js";
import { setBankFault } from "./hooks-util.js";

await runDrill("overdraft", "20 parallel payments of 100 against a balance of 1000, fast and slow bank", {}, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  const out: Record<string, unknown> = {};
  for (const [label, fault] of [["fast bank", null], ["slow bank (400 ms)", 400]] as const) {
    const m = await s.setup({ topup: 1000 });
    if (fault) await setBankFault(s, "slow", { delay_ms: fault });
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => s.call("POST", "/v1/payments", { key: m.key, idem: `od-${i}`, body: { amount_minor: 100, currency: "USD", source_account: m.account } })));
    await setBankFault(s, "ok");
    const ok = res.filter((r) => r.status === 201).length;
    const refused = res.filter((r) => r.status === 402 && r.body.error.code === "insufficient_funds").length;
    const acct = (await db.query("SELECT balance_minor::int AS balance, held_minor::int AS held FROM accounts WHERE id = $1", [m.account])).rows[0];
    out[label] = { succeeded: ok, refused_insufficient_funds: refused, final: acct };
    d.check(`${label}: exactly 10 succeed, 10 refused, balance 0, nothing held`, ok === 10 && refused === 10 && acct.balance === 0 && acct.held === 0, out[label]);
  }
  d.facts = out;
});
