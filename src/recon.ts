/**
 * Reconciliation (G7, INV-9): compare the ledger with the simulated bank's statement, matched by bank
 * reference, and report every disagreement.
 *
 *   matched            ledger and bank agree on reference, direction and amount
 *   missing_at_bank    the ledger moved money for this reference; the bank has no line
 *   extra_at_bank      the bank has a line the ledger has no money movement for
 *   amount_mismatch    both have it; amount or direction differ
 *   duplicate_at_bank  the bank has more than one line for one reference
 *   unknown_outcome    the bank captured it but the rail still says pending (a crash or timeout that
 *                      recovery has not resolved yet)
 *
 * Window: rail records created up to `as_of` (default now minus a grace period, so in-flight payments are
 * not reported), and every bank line up to the moment the statement is fetched. A bank line with no rail
 * record is only reported if it is older than `as_of`.
 */
import type { Pool } from "@backbeat/core";
import type { Bank } from "./bank/client.js";

export type Category = "matched" | "missing_at_bank" | "extra_at_bank" | "amount_mismatch" | "duplicate_at_bank" | "unknown_outcome";
export type ReconItem = {
  category: Category;
  bank_ref: string;
  object: "payment" | "refund" | null;
  id: string | null;
  rail_status: string | null;
  rail_amount_minor: number | null;
  rail_direction: "in" | "out" | null;
  bank_amount_minor: number | null;
  bank_direction: string | null;
  bank_lines: number;
};
export type ReconReport = { run_id: string; as_of: string; counts: Record<Category, number>; mismatches: ReconItem[] };

export async function reconcile(pool: Pool, bank: Bank, opts: { graceMs?: number } = {}): Promise<ReconReport> {
  const asOf = new Date(Date.now() - (opts.graceMs ?? 2000));
  const runId = (await pool.query<{ id: string }>("INSERT INTO reconciliation_runs (as_of) VALUES ($1) RETURNING id::text", [asOf])).rows[0]!.id;
  const lines = await bank.statement(new Date());
  if (lines.length) {
    await pool.query(
      `INSERT INTO bank_statements (run_id, line_id, bank_ref, amount_minor, direction, currency, occurred_at)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::timestamptz[])`,
      [runId, lines.map((l) => l.line_id), lines.map((l) => l.ref), lines.map((l) => l.amount_minor), lines.map((l) => l.direction), lines.map((l) => l.currency), lines.map((l) => l.occurred_at)],
    );
  }

  // Rail side: every payment and refund in the window, with what the LEDGER says moved for it.
  const rail = await pool.query(
    `SELECT 'payment' AS object, p.id, p.bank_ref, p.status, 'in' AS direction,
            (SELECT sum(e.amount_minor) FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
              WHERE t.kind = 'payment' AND t.payment_id = p.id AND e.amount_minor > 0)::text AS ledger_amount
       FROM payments p WHERE p.created_at <= $1
     UNION ALL
     SELECT 'refund', r.id, r.bank_ref, r.status, 'out',
            (SELECT sum(e.amount_minor) FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
              WHERE t.kind = 'refund' AND t.refund_id = r.id AND e.amount_minor > 0)::text
       FROM refunds r WHERE r.created_at <= $1`,
    [asOf],
  );
  const byRef = new Map<string, typeof lines>();
  for (const l of lines) byRef.set(l.ref, [...(byRef.get(l.ref) ?? []), l]);

  const counts: Record<Category, number> = { matched: 0, missing_at_bank: 0, extra_at_bank: 0, amount_mismatch: 0, duplicate_at_bank: 0, unknown_outcome: 0 };
  const mismatches: ReconItem[] = [];
  const seen = new Set<string>();
  const push = (item: ReconItem) => {
    counts[item.category]++;
    if (item.category !== "matched") mismatches.push(item);
  };

  for (const r of rail.rows) {
    seen.add(r.bank_ref);
    const bl = byRef.get(r.bank_ref) ?? [];
    const ledgerAmount = r.ledger_amount === null ? null : Number(r.ledger_amount);
    const bankAmount = bl.length ? bl.reduce((s, l) => s + Number(l.amount_minor), 0) : null;
    const base = {
      bank_ref: r.bank_ref,
      object: r.object,
      id: r.id,
      rail_status: r.status,
      rail_amount_minor: ledgerAmount,
      rail_direction: r.direction,
      bank_amount_minor: bankAmount,
      bank_direction: bl.length ? [...new Set(bl.map((l) => l.direction))].join(",") : null,
      bank_lines: bl.length,
    };
    if (ledgerAmount === null) {
      // No money moved in the ledger. The bank should have nothing either.
      if (bl.length === 0) continue; // pending or failed, and the bank agrees: not a reconciliation item
      push({ ...base, category: r.status === "pending" ? "unknown_outcome" : "extra_at_bank" });
      continue;
    }
    if (bl.length === 0) push({ ...base, category: "missing_at_bank" });
    else if (bl.length > 1) push({ ...base, category: "duplicate_at_bank" });
    else if (bl[0]!.direction !== r.direction || Number(bl[0]!.amount_minor) !== ledgerAmount) push({ ...base, category: "amount_mismatch" });
    else push({ ...base, category: "matched" });
  }
  for (const [ref, bl] of byRef) {
    if (seen.has(ref)) continue;
    if (bl.every((l) => new Date(l.occurred_at) > asOf)) continue; // may belong to a record newer than the window
    push({
      category: "extra_at_bank",
      bank_ref: ref,
      object: null,
      id: null,
      rail_status: null,
      rail_amount_minor: null,
      rail_direction: null,
      bank_amount_minor: bl.reduce((s, l) => s + Number(l.amount_minor), 0),
      bank_direction: [...new Set(bl.map((l) => l.direction))].join(","),
      bank_lines: bl.length,
    });
  }

  const report: ReconReport = { run_id: runId, as_of: asOf.toISOString(), counts, mismatches };
  await pool.query("UPDATE reconciliation_runs SET finished_at = now(), matched = $2, mismatched = $3, report = $4::jsonb WHERE id = $1", [
    runId,
    counts.matched,
    mismatches.length,
    JSON.stringify(report),
  ]);
  return report;
}

export async function listRuns(pool: Pool, limit = 20) {
  const r = await pool.query("SELECT id::text, started_at, finished_at, as_of, matched, mismatched FROM reconciliation_runs ORDER BY id DESC LIMIT $1", [limit]);
  return r.rows;
}

export async function getRun(pool: Pool, id: string) {
  const r = await pool.query("SELECT id::text, started_at, finished_at, as_of, matched, mismatched, report FROM reconciliation_runs WHERE id = $1", [id]);
  return r.rows[0] ?? null;
}
