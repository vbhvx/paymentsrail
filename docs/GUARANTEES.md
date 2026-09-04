# Guarantees

Written before any code. Every test, drill and demo in this repo maps to one of these rows. If a row has
no passing test, the guarantee is not claimed.

> **Simulation only.** No real money, cards or bank. The "bank" is a process in this repo that injects
> delays, failures and duplicates on purpose. Nothing here is PCI-compliant or production-hardened.

## The seven guarantees (G1 to G7)

| ID | Guarantee | Proven by |
|---|---|---|
| **G1 Idempotency** | The same `Idempotency-Key` with the same request body returns the same response and causes one effect. The same key with a different body (or on a different endpoint) is rejected with `422`. A request whose twin is still in flight gets `409`, never a second charge. | `test/idempotency.test.ts`: 50 identical requests in parallel give 1 payment and 1 ledger transaction; different body gives 422; in-flight twin gives 409; a stale in-flight lock is taken over and resolved. Drill `npm run drill:duplicates`. |
| **G2 Balanced ledger** | Every ledger transaction's entries sum to zero. Entries are immutable (corrections are new transactions). The sum of all entries is always zero. | `test/ledger.test.ts` (unbalanced rejected by a deferred constraint trigger; UPDATE and DELETE refused); `test/property.test.ts` (fast-check over random operation sequences, checker after each run). The invariant checker runs after every integration test and every drill. |
| **G3 No overdraft** | An account with a floor (`min_balance`) never goes below it, even under concurrent payments. Pending payments hold funds, so the floor also covers money that is out at the bank. | `test/overdraft.test.ts`: N parallel payments against a small balance, only affordable ones succeed; plus a `CHECK` on `accounts` as a second line of defence. Drill `npm run drill:overdraft`. |
| **G4 Crash safety** | If the API dies mid-request, after restart and recovery there is either a payment fully committed with its ledger transaction and its event, or a failed payment with no ledger effect. Never money moved without an event, or an event without money moved. | `test/crash-recovery.test.ts` (each crash point, recovery against the bank's record); drill `npm run drill:kill` SIGKILLs the API at named points and at random under load. |
| **G5 Webhook delivery** | Events are delivered at least once, signed (HMAC-SHA256 over `"<t>.<raw body>"`), retried with exponential backoff and jitter, and dead-lettered after a limit. Each event has a stable id so receivers can dedupe. Events can be replayed. | `test/webhooks.test.ts` (fault-injecting receiver, signature check, dead-letter, replay, dedupe by event id). Drills `npm run drill:worker-kill` and `npm run drill:webhook-down`. |
| **G6 Gateway** | API keys are stored only as a prefix plus a SHA-256 digest, scoped (`read`, `write`, `refund`) and revocable with effect on the very next request. Per-key rate limits and per-merchant daily quotas hold under parallel clients. | `test/gateway.test.ts` (hash-only storage, scopes, revoke while requests are in flight, 200 parallel clients against a bucket and a quota). Load test `npm run load`. |
| **G7 Reconciliation** | A job compares the ledger with the simulated bank's statement and reports every mismatch: missing at the bank, extra at the bank, amount or direction mismatch, duplicate bank lines, and unknown outcomes (bank captured, rail still pending). | `test/reconciliation.test.ts` injects each kind of mismatch and checks it is reported. Drill `npm run drill:recon`. |

## Invariants from the blueprint (INV-1 to INV-9)

| ID | Invariant | Enforced by | Proven by |
|---|---|---|---|
| INV-1 | Same key + same body → same response, one effect; different body → rejected | `idempotency_keys` primary key `(merchant_id, key)` + request hash + in-flight state | `test/idempotency.test.ts` |
| INV-2 | Every transaction sums to zero; the global sum is zero | deferred constraint trigger `ledger_tx_balanced`; checker | `test/ledger.test.ts`, `test/property.test.ts` |
| INV-3 | Ledger entries are immutable; corrections are new transactions | `BEFORE UPDATE OR DELETE` triggers on `ledger_transactions` and `ledger_entries` | `test/ledger.test.ts` |
| INV-4 | No account below its allowed balance, even under concurrency | row lock on the source account + holds + `CHECK (balance_minor - held_minor >= min_balance)` | `test/overdraft.test.ts`, `test/property.test.ts` |
| INV-5 | Payment, ledger entries and outbox event commit together or not at all | one transaction: payment update + ledger + Knock `emit` (outbox) | `test/payments.test.ts` (forced failure after the ledger write rolls back everything), `test/crash-recovery.test.ts` |
| INV-6 | Events delivered at least once, signed, with stable ids for dedupe | Knock (`@backbeat/knock`) on the Backbeat job queue | `test/webhooks.test.ts` |
| INV-7 | Refund total never exceeds the captured amount | payment row lock + sum of pending and succeeded refunds | `test/refunds.test.ts` (20 parallel refunds) |
| INV-8 | Keys stored hashed; revoked keys stop working immediately | `api_keys.key_hash` (SHA-256), no auth cache | `test/gateway.test.ts` |
| INV-9 | Reconciliation reports every mismatch between ledger and bank | `src/recon.ts` | `test/reconciliation.test.ts` |

## The invariant checker

`src/invariants.ts` (`npm run check`) runs after every integration test and every drill. It fails if:

1. the sum of all `ledger_entries` is not zero;
2. any transaction's entries do not sum to zero, or it has fewer than two entries;
3. a `succeeded` payment or refund has no ledger transaction, or a `pending`/`failed` one has any;
4. a ledger transaction has no owning payment, refund or top-up;
5. an account's stored balance differs from the sum of its entries, or its hold differs from the sum of its
   pending payments and refunds;
6. an account with a floor is below it;
7. a payment's succeeded and pending refunds exceed its amount;
8. a succeeded payment or refund has no outbox event;
9. (with `--settled`) a delivery is still pending or retrying: every event is eventually delivered or
   dead-lettered.

## Out of scope

Real card networks, chargebacks, multi-currency FX, PCI compliance, fraud scoring, KYC, and throughput claims
beyond the numbers measured in `docs/LOAD.md` on one laptop.
