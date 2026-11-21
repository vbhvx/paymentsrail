/**
 * Payments, refunds and top-ups: the money-moving core.
 *
 * A payment (and, mirrored, a refund) is three steps:
 *
 *   tx A   lock the source account, check its available balance (balance - held - floor), insert the
 *          payment as `pending` with its bank reference, and place a hold. Commit.
 *   bank   ask the simulated bank to capture, keyed by the bank reference (the bank dedupes on it).
 *   tx B   finalize: lock the payment row, then both accounts in id order; release the hold; on capture,
 *          post the ledger transaction, mark `succeeded` and emit the event; otherwise mark `failed` and
 *          emit that. The idempotency key is completed in this same transaction (INV-5).
 *
 * If the process dies anywhere, what is left is a `pending` payment whose bank reference is stored. The
 * recovery task (and any retry of the same idempotency key after its lock expires) asks the bank what
 * happened to that reference, voids it at the bank if the bank never saw it, and finalizes accordingly (G4).
 */
import { withTx, type Pool, type PoolClient } from "@backbeat/core";
import type { Bank, BankOutcome, BankRequest } from "./bank/client.js";
import { crashpoint } from "./crash.js";
import { ApiError, isRetryableTxError, notFound } from "./errors.js";
import * as idem from "./idempotency.js";
import { newId } from "./ids.js";
import { ensureIssuanceAccount, ensureMerchantAccount, lockAccounts, postTransaction, type AccountRow } from "./ledger.js";
import { emitRailEvent, type RailEventType } from "./webhooks.js";

export type Deps = {
  pool: Pool;
  bank: Bank;
  idemLockTtlMs: number;
  /** Test hook: runs inside finalize after every write and before COMMIT. Throwing rolls it all back. */
  beforeFinalizeCommit?: (type: MoveType, id: string) => Promise<void> | void;
};

export type MoveType = "payment" | "refund";
export type Response = { status: number; body: Record<string, unknown>; replayed?: boolean };
type Ctx = { merchantId: string; requestId: string | null; idemKey: string; method: string; path: string };

// ---------------------------------------------------------------------------------------------
// JSON shapes

export type PaymentRow = {
  id: string;
  merchant_id: string;
  amount_minor: string;
  currency: string;
  status: "pending" | "succeeded" | "failed";
  failure_code: string | null;
  source_account_id: string;
  destination_account_id: string;
  bank_ref: string;
  description: string | null;
  request_id: string | null;
  created_at: Date;
  updated_at: Date;
};
export type RefundRow = {
  id: string;
  payment_id: string;
  merchant_id: string;
  amount_minor: string;
  status: "pending" | "succeeded" | "failed";
  failure_code: string | null;
  bank_ref: string;
  reason: string | null;
  request_id: string | null;
  created_at: Date;
  updated_at: Date;
};

export const paymentJson = (p: PaymentRow) => ({
  id: p.id,
  object: "payment",
  amount_minor: Number(p.amount_minor),
  currency: p.currency,
  status: p.status,
  failure_code: p.failure_code,
  source_account: p.source_account_id,
  destination_account: p.destination_account_id,
  bank_ref: p.bank_ref,
  description: p.description,
  request_id: p.request_id,
  created_at: p.created_at,
  updated_at: p.updated_at,
});

export const refundJson = (r: RefundRow) => ({
  id: r.id,
  object: "refund",
  payment: r.payment_id,
  amount_minor: Number(r.amount_minor),
  status: r.status,
  failure_code: r.failure_code,
  bank_ref: r.bank_ref,
  reason: r.reason,
  request_id: r.request_id,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

const FAILURE_MESSAGES: Record<string, string> = {
  insufficient_funds: "the source account does not have enough available balance",
  insufficient_merchant_balance: "the merchant balance cannot cover this refund",
  do_not_honor: "the bank declined the transfer",
  bank_unavailable: "the bank is unavailable; nothing was charged, and retrying with the same Idempotency-Key is safe",
  bank_no_record: "the bank never received the transfer; it was voided, and retrying with the same Idempotency-Key is safe",
  voided: "the transfer was voided at the bank",
};

function responseFor(type: MoveType, row: PaymentRow | RefundRow): Response {
  const body: Record<string, unknown> = type === "payment" ? paymentJson(row as PaymentRow) : refundJson(row as RefundRow);
  if (row.status === "succeeded") return { status: 201, body };
  if (row.status === "pending") return { status: 202, body: { ...body, note: "outcome at the bank is not yet known; poll GET or wait for the webhook" } };
  const code = row.failure_code ?? "failed";
  const status = code === "bank_unavailable" || code === "bank_no_record" ? 503 : 402;
  return { status, body: { ...body, error: { code, message: FAILURE_MESSAGES[code] ?? "the transfer failed" } } };
}

/** Retry a whole transaction on deadlock or serialization failure. */
async function retryTx<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i < 5 && isRetryableTxError(e)) continue;
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The idempotent wrapper every money-moving endpoint goes through

export async function idempotent(d: Deps, ctx: Ctx, body: unknown, _type: idem.ResourceType, run: () => Promise<Response>): Promise<Response> {
  const b = await idem.begin(d.pool, { merchantId: ctx.merchantId, key: ctx.idemKey, method: ctx.method, path: ctx.path, body }, d.idemLockTtlMs);
  if (b.kind === "replay") return { status: b.status, body: b.body as Record<string, unknown>, replayed: true };
  if (b.kind === "resume") {
    if (b.resourceType === "topup") throw new ApiError(500, "internal", "top-ups complete in one transaction and cannot be resumed");
    return resolvePending(d, b.resourceType, b.resourceId);
  }
  crashpoint("after_idem_claim");
  try {
    return await run();
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) {
      // A deterministic rejection (404 account, 422 over-refund...): store it, so the key replays it.
      const errBody = { error: { code: e.code, message: e.message, ...e.extra } };
      await idem.complete(d.pool, ctx.merchantId, ctx.idemKey, e.status, errBody).catch(() => undefined);
      throw e;
    }
    // Unexpected: free the key only if nothing was created under it; otherwise recovery owns it.
    await d.pool
      .query("DELETE FROM idempotency_keys WHERE merchant_id = $1 AND key = $2 AND state = 'in_flight' AND resource_id IS NULL", [ctx.merchantId, ctx.idemKey])
      .catch(() => undefined);
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// Payments

export type PaymentInput = { amount_minor: number; currency: string; source_account: string; description?: string };

export async function createPayment(d: Deps, ctx: Ctx, input: PaymentInput): Promise<Response> {
  return idempotent(d, ctx, input, "payment", async () => {
    const id = newId("pay");
    const bankRef = `bref_${id.slice(4)}`;
    const a = await retryTx(() =>
      withTx(d.pool, async (tx) => {
        const src = (await tx.query<AccountRow>("SELECT * FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [input.source_account])).rows[0];
        if (!src || src.merchant_id !== ctx.merchantId || src.kind !== "customer") throw notFound("source account");
        if (src.currency !== input.currency) throw new ApiError(400, "currency_mismatch", `source account is ${src.currency}, payment is ${input.currency}`);
        const dest = await ensureMerchantAccount(tx, ctx.merchantId, input.currency);
        const available = Number(src.balance_minor) - Number(src.held_minor) - Number(src.min_balance ?? 0);
        const ok = input.amount_minor <= available;
        const row = (
          await tx.query<PaymentRow>(
            `INSERT INTO payments (id, merchant_id, amount_minor, currency, status, failure_code, source_account_id, destination_account_id, bank_ref, description, request_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
            [id, ctx.merchantId, input.amount_minor, input.currency, ok ? "pending" : "failed", ok ? null : "insufficient_funds", src.id, dest, bankRef, input.description ?? null, ctx.requestId],
          )
        ).rows[0]!;
        await idem.attach(tx, ctx.merchantId, ctx.idemKey, "payment", id);
        if (!ok) {
          // Refused before the bank: no hold, no ledger, but still an event and a stored response.
          await emitRailEvent(tx, ctx.merchantId, "payment.failed", id, { object: paymentJson(row), request_id: ctx.requestId });
          const res = responseFor("payment", row);
          await idem.completeForResource(tx, "payment", id, res.status, res.body);
          return { done: res as Response | undefined, row: undefined };
        }
        await tx.query("UPDATE accounts SET held_minor = held_minor + $2 WHERE id = $1", [src.id, input.amount_minor]);
        return { done: undefined, row };
      }),
    );
    if (a.done) return a.done;
    crashpoint("after_pending");
    const outcome = await d.bank.transfer(bankRequest("payment", a.row!, ctx.requestId));
    crashpoint("after_bank");
    return finalize(d, "payment", id, outcome);
  });
}

function bankRequest(type: MoveType, row: PaymentRow | RefundRow, requestId: string | null, currency?: string): BankRequest {
  return {
    ref: row.bank_ref,
    kind: type === "payment" ? "charge" : "refund",
    amountMinor: Number(row.amount_minor),
    currency: currency ?? (row as PaymentRow).currency,
    requestId,
  };
}

// ---------------------------------------------------------------------------------------------
// Finalize: the one place a pending payment or refund becomes terminal

type Movement = { row: PaymentRow | RefundRow; from: string; to: string; currency: string; merchantId: string; paymentId: string };

async function loadForUpdate(tx: PoolClient, type: MoveType, id: string): Promise<Movement | null> {
  if (type === "payment") {
    const p = (await tx.query<PaymentRow>("SELECT * FROM payments WHERE id = $1 FOR NO KEY UPDATE", [id])).rows[0];
    if (!p) return null;
    return { row: p, from: p.source_account_id, to: p.destination_account_id, currency: p.currency, merchantId: p.merchant_id, paymentId: p.id };
  }
  const r = (await tx.query<RefundRow>("SELECT * FROM refunds WHERE id = $1 FOR NO KEY UPDATE", [id])).rows[0];
  if (!r) return null;
  const p = (await tx.query<PaymentRow>("SELECT * FROM payments WHERE id = $1", [r.payment_id])).rows[0]!;
  // A refund moves money back: from the merchant's balance to the customer's account.
  return { row: r, from: p.destination_account_id, to: p.source_account_id, currency: p.currency, merchantId: r.merchant_id, paymentId: p.id };
}

export async function finalize(d: Deps, type: MoveType, id: string, outcome: BankOutcome): Promise<Response> {
  return retryTx(() =>
    withTx(d.pool, async (tx) => {
      const m = await loadForUpdate(tx, type, id);
      if (!m) throw notFound(type);
      // Already terminal: a second finalize (recovery racing the request, a duplicate bank answer) is a no-op.
      if (m.row.status !== "pending") return responseFor(type, m.row);
      if (outcome.outcome === "unknown") return responseFor(type, m.row); // stays pending; recovery resolves it
      const amount = Number(m.row.amount_minor);
      // Lock only the account the money leaves (it carries the hold). The receiving account, for payments the
      // merchant's balance that EVERY payment credits, is touched last, by the ledger insert just before
      // COMMIT, so the hottest row in the system is held for one statement and the commit, not for the whole
      // transaction (docs/LOAD.md, finding 2). A payment and a refund between the same two accounts can now
      // lock in opposite orders; Postgres detects that deadlock and retryTx re-runs the loser.
      await lockAccounts(tx, [m.from]);
      await tx.query("UPDATE accounts SET held_minor = held_minor - $2 WHERE id = $1", [m.from, amount]);
      const table = type === "payment" ? "payments" : "refunds";
      let row: PaymentRow | RefundRow;
      let eventType: RailEventType;
      const captured = outcome.outcome === "captured";
      if (captured) {
        row = (await tx.query(`UPDATE ${table} SET status = 'succeeded' WHERE id = $1 RETURNING *`, [id])).rows[0];
        eventType = type === "payment" ? "payment.succeeded" : "refund.succeeded";
      } else {
        const code = outcome.outcome === "declined" ? outcome.code : outcome.detail.startsWith("bank has no record") ? "bank_no_record" : "bank_unavailable";
        row = (await tx.query(`UPDATE ${table} SET status = 'failed', failure_code = $2 WHERE id = $1 RETURNING *`, [id, code])).rows[0];
        eventType = type === "payment" ? "payment.failed" : "refund.failed";
      }
      const json = type === "payment" ? paymentJson(row as PaymentRow) : refundJson(row as RefundRow);
      await emitRailEvent(tx, m.merchantId, eventType, id, { object: json, request_id: m.row.request_id });
      const res = responseFor(type, row);
      // Nothing was charged on these, so the key is freed and a retry with it is a fresh, safe attempt.
      if (outcome.outcome === "unavailable") await idem.releaseForResource(tx, type, id);
      else await idem.completeForResource(tx, type, id, res.status, res.body);
      if (captured) {
        await postTransaction(tx, {
          kind: type,
          paymentId: m.paymentId,
          refundId: type === "refund" ? id : undefined,
          currency: m.currency,
          requestId: m.row.request_id,
          entries: [
            { accountId: m.from, amount: -amount },
            { accountId: m.to, amount },
          ],
        });
      }
      await d.beforeFinalizeCommit?.(type, id);
      crashpoint("before_finalize_commit");
      return res;
    }),
  );
}

/**
 * Resolve a pending payment or refund whose outcome is unknown (crash, timeout): ask the bank, and if the
 * bank has no record, void the reference there first, so a request still in transit can never capture later.
 */
export async function resolvePending(d: Deps, type: MoveType, id: string): Promise<Response> {
  const table = type === "payment" ? "payments" : "refunds";
  const row = (await d.pool.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0] as PaymentRow | RefundRow | undefined;
  if (!row) throw notFound(type);
  if (row.status !== "pending") {
    const res = responseFor(type, row);
    await idem.completeForResource(d.pool, type, id, res.status, res.body);
    return res;
  }
  let currency = (row as PaymentRow).currency;
  if (type === "refund") currency = (await d.pool.query("SELECT currency FROM payments WHERE id = $1", [(row as RefundRow).payment_id])).rows[0].currency;
  const req = bankRequest(type, row, row.request_id, currency);
  let rec = await d.bank.status(req.ref, row.request_id);
  if (!rec) rec = await d.bank.void(req);
  const outcome: BankOutcome =
    rec.status === "captured"
      ? { outcome: "captured" }
      : rec.status === "voided"
        ? { outcome: "unavailable", detail: "bank has no record; voided" }
        : { outcome: "declined", code: rec.decline_code ?? "declined" };
  return finalize(d, type, id, outcome);
}

// ---------------------------------------------------------------------------------------------
// Refunds

export type RefundInput = { amount_minor?: number; reason?: string };

export async function createRefund(d: Deps, ctx: Ctx, paymentId: string, input: RefundInput): Promise<Response> {
  return idempotent(d, ctx, input, "refund", async () => {
    const id = newId("re");
    const bankRef = `bref_${id.slice(3)}`;
    const a = await retryTx(() =>
      withTx(d.pool, async (tx) => {
        // The payment row lock serialises every refund of this payment (INV-7).
        const p = (await tx.query<PaymentRow>("SELECT * FROM payments WHERE id = $1 AND merchant_id = $2 FOR NO KEY UPDATE", [paymentId, ctx.merchantId])).rows[0];
        if (!p) throw notFound("payment");
        if (p.status !== "succeeded") throw new ApiError(409, "payment_not_refundable", `only succeeded payments can be refunded (this one is ${p.status})`);
        const refunded = Number(
          (await tx.query("SELECT coalesce(sum(amount_minor), 0)::text AS s FROM refunds WHERE payment_id = $1 AND status IN ('pending', 'succeeded')", [p.id])).rows[0].s,
        );
        const remaining = Number(p.amount_minor) - refunded;
        const amount = input.amount_minor ?? remaining;
        if (amount <= 0 || amount > remaining) {
          throw new ApiError(422, "refund_exceeds_payment", `refund of ${amount} exceeds the refundable remainder of ${remaining}`, { refundable_minor: remaining });
        }
        const acct = (await tx.query<AccountRow>("SELECT * FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [p.destination_account_id])).rows[0]!;
        const available = Number(acct.balance_minor) - Number(acct.held_minor) - Number(acct.min_balance ?? 0);
        const ok = amount <= available;
        const row = (
          await tx.query<RefundRow>(
            `INSERT INTO refunds (id, payment_id, merchant_id, amount_minor, status, failure_code, bank_ref, reason, request_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
            [id, p.id, ctx.merchantId, amount, ok ? "pending" : "failed", ok ? null : "insufficient_merchant_balance", bankRef, input.reason ?? null, ctx.requestId],
          )
        ).rows[0]!;
        await idem.attach(tx, ctx.merchantId, ctx.idemKey, "refund", id);
        if (!ok) {
          await emitRailEvent(tx, ctx.merchantId, "refund.failed", id, { object: refundJson(row), request_id: ctx.requestId });
          const res = responseFor("refund", row);
          await idem.completeForResource(tx, "refund", id, res.status, res.body);
          return { done: res as Response | undefined, row: undefined, currency: p.currency };
        }
        await tx.query("UPDATE accounts SET held_minor = held_minor + $2 WHERE id = $1", [acct.id, amount]);
        return { done: undefined, row, currency: p.currency };
      }),
    );
    if (a.done) return a.done;
    crashpoint("after_pending");
    const outcome = await d.bank.transfer(bankRequest("refund", a.row!, ctx.requestId, a.currency));
    crashpoint("after_bank");
    return finalize(d, "refund", id, outcome);
  });
}

// ---------------------------------------------------------------------------------------------
// Top-ups: simulated deposits into a customer account, counter-entry on the issuance account

export async function createTopup(d: Deps, ctx: Ctx, accountId: string, input: { amount_minor: number }): Promise<Response> {
  return idempotent(d, ctx, input, "topup", () =>
    retryTx(() =>
      withTx(d.pool, async (tx) => {
        const acct = (await tx.query<AccountRow>("SELECT * FROM accounts WHERE id = $1", [accountId])).rows[0];
        if (!acct || acct.merchant_id !== ctx.merchantId || acct.kind !== "customer") throw notFound("account");
        const issuance = await ensureIssuanceAccount(tx, acct.currency);
        const id = newId("top");
        await tx.query("INSERT INTO topups (id, merchant_id, account_id, amount_minor) VALUES ($1, $2, $3, $4)", [id, ctx.merchantId, acct.id, input.amount_minor]);
        await postTransaction(tx, {
          kind: "topup",
          topupId: id,
          currency: acct.currency,
          requestId: ctx.requestId,
          entries: [
            { accountId: issuance, amount: -input.amount_minor },
            { accountId: acct.id, amount: input.amount_minor },
          ],
        });
        await idem.attach(tx, ctx.merchantId, ctx.idemKey, "topup", id);
        const res: Response = { status: 201, body: { id, object: "topup", account: acct.id, amount_minor: input.amount_minor, currency: acct.currency } };
        await idem.completeForResource(tx, "topup", id, res.status, res.body);
        return res;
      }),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Recovery: resolve everything left pending by crashes and timeouts

export async function recoverPending(d: Deps, olderThanMs: number, limit = 200): Promise<{ resolved: number; errors: number; sweptKeys: number }> {
  const r = await d.pool.query(
    `SELECT 'payment' AS type, id FROM payments WHERE status = 'pending' AND created_at < now() - make_interval(secs => $1::float8 / 1000)
     UNION ALL
     SELECT 'refund', id FROM refunds WHERE status = 'pending' AND created_at < now() - make_interval(secs => $1::float8 / 1000)
     LIMIT $2`,
    [olderThanMs, limit],
  );
  let resolved = 0;
  let errors = 0;
  for (const x of r.rows) {
    try {
      const res = await resolvePending(d, x.type, x.id);
      if (res.status !== 202) resolved++;
    } catch (e) {
      if (process.env.RAIL_DEBUG) console.error('recover error', x.id, e);
      errors++; // bank unreachable: try again next round
    }
  }
  const sweptKeys = await idem.sweepAbandoned(d.pool, d.idemLockTtlMs);
  return { resolved, errors, sweptKeys };
}
