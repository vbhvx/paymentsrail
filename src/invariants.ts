/**
 * The invariant checker. Runs after every integration test and every drill (`npm run check`). Each check is
 * one SQL query that returns offending rows; an empty result means the invariant holds.
 */
import type { Queryable } from "@backbeat/core";

export type Violation = { check: string; count: number; sample: unknown[] };
export type CheckResult = { ok: boolean; violations: Violation[]; stats: Record<string, number> };

const CHECKS: Array<{ name: string; sql: string; settledOnly?: boolean }> = [
  {
    name: "1 global ledger sum is zero (INV-2)",
    sql: "SELECT sum(amount_minor)::text AS sum FROM ledger_entries HAVING coalesce(sum(amount_minor), 0) <> 0",
  },
  {
    name: "2 every transaction sums to zero with >= 2 entries (INV-2)",
    sql: `SELECT t.id, coalesce(sum(e.amount_minor), 0)::text AS sum, count(e.id) AS n
            FROM ledger_transactions t LEFT JOIN ledger_entries e ON e.transaction_id = t.id
           GROUP BY t.id HAVING coalesce(sum(e.amount_minor), 0) <> 0 OR count(e.id) < 2`,
  },
  {
    name: "3a succeeded payment has exactly one ledger transaction",
    sql: `SELECT p.id, p.status, count(t.id) AS txs FROM payments p
            LEFT JOIN ledger_transactions t ON t.payment_id = p.id AND t.kind = 'payment'
           GROUP BY p.id HAVING (p.status = 'succeeded') <> (count(t.id) = 1) OR count(t.id) > 1`,
  },
  {
    name: "3b succeeded refund has exactly one ledger transaction",
    sql: `SELECT r.id, r.status, count(t.id) AS txs FROM refunds r
            LEFT JOIN ledger_transactions t ON t.refund_id = r.id AND t.kind = 'refund'
           GROUP BY r.id HAVING (r.status = 'succeeded') <> (count(t.id) = 1) OR count(t.id) > 1`,
  },
  {
    name: "4 every ledger transaction has its owner",
    sql: `SELECT t.id, t.kind FROM ledger_transactions t
           WHERE (t.kind = 'payment' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = t.payment_id AND p.status = 'succeeded'))
              OR (t.kind = 'refund' AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.id = t.refund_id AND r.status = 'succeeded'))
              OR (t.kind = 'topup' AND NOT EXISTS (SELECT 1 FROM topups u WHERE u.id = t.topup_id))`,
  },
  {
    name: "5a balance projection equals the sum of entries",
    sql: `SELECT a.id, a.balance_minor::text, coalesce(s.total, 0)::text AS entries FROM accounts a
            LEFT JOIN (SELECT account_id, sum(amount_minor) AS total FROM ledger_entries GROUP BY account_id) s ON s.account_id = a.id
           WHERE a.balance_minor <> coalesce(s.total, 0)`,
  },
  {
    name: "5b hold equals pending payments and refunds",
    sql: `SELECT a.id, a.held_minor::text, coalesce(sum(h.total), 0)::text AS pending FROM accounts a
            LEFT JOIN (
              SELECT source_account_id AS account_id, sum(amount_minor) AS total FROM payments WHERE status = 'pending' GROUP BY 1
              UNION ALL
              SELECT p.destination_account_id, sum(r.amount_minor) FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.status = 'pending' GROUP BY 1
            ) h ON h.account_id = a.id
           GROUP BY a.id, a.held_minor HAVING a.held_minor <> coalesce(sum(h.total), 0)`,
  },
  {
    name: "6 no account below its floor (INV-4)",
    sql: "SELECT id, balance_minor::text, held_minor::text, min_balance::text FROM accounts WHERE min_balance IS NOT NULL AND balance_minor - held_minor < min_balance",
  },
  {
    name: "7 refunds never exceed the payment (INV-7)",
    sql: `SELECT p.id, p.amount_minor::text, sum(r.amount_minor)::text AS refunded FROM payments p JOIN refunds r ON r.payment_id = p.id
           WHERE r.status IN ('pending', 'succeeded') GROUP BY p.id HAVING sum(r.amount_minor) > p.amount_minor`,
  },
  {
    name: "8 every terminal payment and refund has its event (INV-5)",
    sql: `SELECT p.id, p.status FROM payments p WHERE p.status <> 'pending'
             AND NOT EXISTS (SELECT 1 FROM knock_events e WHERE e.id = 'evt_' || p.id || '_payment_' || p.status)
          UNION ALL
          SELECT r.id, r.status FROM refunds r WHERE r.status <> 'pending'
             AND NOT EXISTS (SELECT 1 FROM knock_events e WHERE e.id = 'evt_' || r.id || '_refund_' || r.status)`,
  },
  {
    name: "8b no event without its terminal payment or refund (INV-5)",
    sql: `SELECT e.id FROM knock_events e WHERE e.id LIKE 'evt\\_pay\\_%' ESCAPE '\\'
             AND NOT EXISTS (SELECT 1 FROM payments p WHERE e.id = 'evt_' || p.id || '_payment_' || p.status)
          UNION ALL
          SELECT e.id FROM knock_events e WHERE e.id LIKE 'evt\\_re\\_%' ESCAPE '\\'
             AND NOT EXISTS (SELECT 1 FROM refunds r WHERE e.id = 'evt_' || r.id || '_refund_' || r.status)`,
  },
  {
    name: "9 every delivery is delivered or dead-lettered (settled runs only, INV-6)",
    settledOnly: true,
    sql: `SELECT d.id, j.state, j.attempts FROM knock_deliveries d JOIN bb_jobs j ON j.id = d.job_id WHERE j.state NOT IN ('succeeded', 'dead')`,
  },
];

export async function checkInvariants(db: Queryable, opts: { settled?: boolean } = {}): Promise<CheckResult> {
  const violations: Violation[] = [];
  for (const c of CHECKS) {
    if (c.settledOnly && !opts.settled) continue;
    const r = await db.query(c.sql);
    if (r.rows.length) violations.push({ check: c.name, count: r.rows.length, sample: r.rows.slice(0, 5) });
  }
  const s = (
    await db.query(`SELECT
      (SELECT count(*) FROM payments)::int AS payments,
      (SELECT count(*) FROM payments WHERE status = 'succeeded')::int AS payments_succeeded,
      (SELECT count(*) FROM payments WHERE status = 'pending')::int AS payments_pending,
      (SELECT count(*) FROM refunds)::int AS refunds,
      (SELECT count(*) FROM ledger_transactions)::int AS ledger_transactions,
      (SELECT count(*) FROM ledger_entries)::int AS ledger_entries,
      (SELECT count(*) FROM knock_events)::int AS events,
      (SELECT coalesce(sum(amount_minor), 0) FROM ledger_entries)::text AS ledger_sum`)
  ).rows[0];
  const stats = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Number(v)]));
  return { ok: violations.length === 0, violations, stats };
}
