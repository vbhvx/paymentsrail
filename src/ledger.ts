/**
 * The double-entry ledger. Design taken from 56_Counterpoint's ledger (signed amounts that sum to zero per
 * transaction, append-only entries, a system "issuance" account as the only account allowed below zero),
 * re-expressed in SQL because here Postgres row locks, not a single in-memory writer, serialise writers.
 *
 * Defence in depth for INV-2 and INV-4:
 *  1. `postTransaction` validates the entries before touching the database;
 *  2. a deferred constraint trigger refuses an unbalanced transaction at COMMIT;
 *  3. an entry trigger moves the account's balance projection, and the `accounts_floor` CHECK refuses any
 *     entry that would take a bounded account below its floor.
 */
import type { Queryable } from "@backbeat/core";
import { ApiError } from "./errors.js";
import { newId } from "./ids.js";

export type Entry = { accountId: string; amount: number };
export type TxInput = {
  kind: "payment" | "refund" | "topup";
  paymentId?: string;
  refundId?: string;
  topupId?: string;
  currency: string;
  requestId?: string | null;
  entries: Entry[];
};

export const MAX_AMOUNT = 1_000_000_000_000; // 10^12 minor units; keeps every sum a safe integer

export class LedgerError extends Error {
  readonly code = "LEDGER";
}

export function validateEntries(entries: Entry[]): void {
  if (entries.length < 2) throw new LedgerError("a transaction needs at least two entries");
  let sum = 0;
  for (const e of entries) {
    if (!Number.isSafeInteger(e.amount) || e.amount === 0) throw new LedgerError(`entry amount must be a non-zero integer, got ${e.amount}`);
    if (Math.abs(e.amount) > MAX_AMOUNT) throw new LedgerError("entry amount too large");
    sum += e.amount;
  }
  if (sum !== 0) throw new LedgerError(`entries sum to ${sum}, not zero (INV-2)`);
}

/** Insert one balanced transaction and its entries using the caller's transaction client. */
export async function postTransaction(tx: Queryable, t: TxInput): Promise<string> {
  validateEntries(t.entries);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO ledger_transactions (kind, payment_id, refund_id, topup_id, currency, request_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
    [t.kind, t.paymentId ?? null, t.refundId ?? null, t.topupId ?? null, t.currency, t.requestId ?? null],
  );
  const txId = r.rows[0]!.id;
  // Debits first: if a floor would be broken, fail before crediting anyone.
  const ordered = [...t.entries].sort((a, b) => a.amount - b.amount);
  await tx.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, amount_minor, direction)
     SELECT $1, a, m, CASE WHEN m > 0 THEN 'credit' ELSE 'debit' END
       FROM unnest($2::text[], $3::bigint[]) WITH ORDINALITY AS u(a, m, o) ORDER BY o`,
    [txId, ordered.map((e) => e.accountId), ordered.map((e) => e.amount)],
  );
  return txId;
}

export const SUPPORTED_CURRENCIES = ["USD", "EUR", "GBP", "INR"] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

export const issuanceAccountId = (currency: string): string => `sys_issuance_${currency.toLowerCase()}`;

/** The system account that is the counter-entry for simulated deposits. Unbounded below. */
export async function ensureIssuanceAccount(db: Queryable, currency: string): Promise<string> {
  const id = issuanceAccountId(currency);
  await db.query(
    `INSERT INTO accounts (id, merchant_id, kind, name, currency, min_balance) VALUES ($1, NULL, 'system', $2, $3, NULL)
     ON CONFLICT (id) DO NOTHING`,
    [id, `Simulated issuance (${currency})`, currency],
  );
  return id;
}

/** The merchant's balance account for a currency (created on first use). Floor 0. */
export async function ensureMerchantAccount(db: Queryable, merchantId: string, currency: string): Promise<string> {
  // Read first. INSERT ... ON CONFLICT on an existing row waits for any in-flight transaction that is
  // updating that row, and the merchant balance row is updated by every finalize: under load that turned
  // every payment's first transaction into a queue behind the hottest row (measured in docs/LOAD.md).
  const found = await db.query<{ id: string }>("SELECT id FROM accounts WHERE merchant_id = $1 AND currency = $2 AND kind = 'merchant'", [merchantId, currency]);
  if (found.rows[0]) return found.rows[0].id;
  const ins = await db.query<{ id: string }>(
    `INSERT INTO accounts (id, merchant_id, kind, name, currency, min_balance) VALUES ($1, $2, 'merchant', $3, $4, 0)
     ON CONFLICT (merchant_id, currency) WHERE kind = 'merchant' DO NOTHING RETURNING id`,
    [newId("acct", 16), merchantId, `Merchant balance (${currency})`, currency],
  );
  if (ins.rows[0]) return ins.rows[0].id;
  const r = await db.query<{ id: string }>("SELECT id FROM accounts WHERE merchant_id = $1 AND currency = $2 AND kind = 'merchant'", [merchantId, currency]);
  if (!r.rows[0]) throw new ApiError(500, "internal", "merchant account vanished");
  return r.rows[0].id;
}

export type AccountRow = {
  id: string;
  merchant_id: string | null;
  kind: "customer" | "merchant" | "system";
  name: string;
  currency: string;
  min_balance: string | null;
  balance_minor: string;
  held_minor: string;
  created_at: Date;
};

export function accountJson(a: AccountRow) {
  const balance = Number(a.balance_minor);
  const held = Number(a.held_minor);
  return {
    id: a.id,
    object: "account",
    kind: a.kind,
    name: a.name,
    currency: a.currency,
    balance_minor: balance,
    held_minor: held,
    available_minor: balance - held,
    min_balance: a.min_balance === null ? null : Number(a.min_balance),
    created_at: a.created_at,
  };
}

/** Lock accounts in id order (the one global lock order, so two transfers can never deadlock). */
export async function lockAccounts(tx: Queryable, ids: string[]): Promise<Map<string, AccountRow>> {
  const sorted = [...new Set(ids)].sort();
  const r = await tx.query<AccountRow>("SELECT * FROM accounts WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE", [sorted]);
  return new Map(r.rows.map((a) => [a.id, a]));
}

export type LedgerEntryView = { id: string; transaction_id: string; kind: string; account_id: string; account_name: string; amount_minor: number; direction: string; created_at: Date };

export async function entriesFor(db: Queryable, where: { paymentId: string }): Promise<LedgerEntryView[]> {
  const r = await db.query(
    `SELECT e.id::text, e.transaction_id::text, t.kind, e.account_id, a.name AS account_name, e.amount_minor, e.direction, e.created_at
       FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id JOIN accounts a ON a.id = e.account_id
      WHERE t.payment_id = $1 ORDER BY e.transaction_id, e.id`,
    [where.paymentId],
  );
  return r.rows.map((x) => ({ ...x, amount_minor: Number(x.amount_minor) }));
}
