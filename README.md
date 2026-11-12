# Payments Rail (Capstone J): a simulated payments backend

> **Simulation only.** No real cards, money or bank. The "bank" is a process in this repo that injects
> delays, failures and duplicates on purpose. This is not PCI-compliant, not production-hardened, and makes no
> claim to compare with any real payment processor. Load numbers are from one laptop (see
> [`docs/LOAD.md`](docs/LOAD.md)).

## The problem

Network retries cause double charges. A crash between "the bank said yes" and "we wrote it down" leaves money
moved with no record. Webhooks get lost or arrive twice. A ledger drifts from the bank's statement. This repo
builds the smallest backend that deals with each of those on purpose, and proves it with tests and failure
drills that you can re-run.

## What it is

- `POST /v1/payments` with idempotency keys, refunds (partial and full), top-ups.
- A double-entry ledger in Postgres: signed integer entries, append-only, every transaction sums to zero.
- Two-phase payments: a pending row and a hold, the call to the simulated bank, then one transaction that
  writes status, ledger entries, the outbox event and the stored response together.
- Signed webhooks with retries, dead-lettering and replay (the sender is `@backbeat/knock`).
- A gateway: hashed, scoped, revocable API keys, per-key rate limits, per-merchant daily quotas.
- Reconciliation of the ledger against the bank's statement.
- A simulated bank process with fault modes (fail, hang, slow, flaky, duplicate, lose the response).
- An operator console (payments, ledger entries per payment, webhook deliveries with retry state,
  reconciliation report, keys) and a landing page, both served by the API.

Reference: [`docs/api.md`](docs/api.md). Guarantees and invariants: [`docs/GUARANTEES.md`](docs/GUARANTEES.md).
Threats: [`docs/THREATS.md`](docs/THREATS.md). Drills: [`docs/DRILLS.md`](docs/DRILLS.md). Load:
[`docs/LOAD.md`](docs/LOAD.md). Standard-structure record: [`docs/STRUCTURE.md`](docs/STRUCTURE.md).

## Sibling repos it depends on

This repo uses code and design from three sibling projects and reaches the first by a relative `file:` path, so
clone them **side by side**, in folders with these exact names:

| Local path | Repo | Used for |
|---|---|---|
| `../27_Backbeat` | `github.com/vbhvx/backbeat` | **Code dependency.** `@backbeat/core` (Postgres pool, `withTx`, migrations helper, job worker) and `@backbeat/knock` (transactional outbox, signed delivery with backoff, dead letters, replay, receiver kit `verifyWebhook` and `createDedupe`) via `file:../27_Backbeat/packages/core` and `.../knock`. Must be built (`dist/` present). |
| `../22_Credence` | `github.com/vbhvx/credence` | **Design only, no import.** API key format and storage (`prk_<prefix>_<secret>`, SHA-256 digest, constant-time compare that also runs for unknown prefixes), the one-statement Postgres token bucket, request-id acceptance rule, random id alphabet. Re-implemented in `src/gateway/`, `src/request-id.ts`, `src/ids.ts`. |
| `../56_Counterpoint` | `github.com/vbhvx/counterpoint` | **Design only, no import.** Ledger shape: signed amounts that sum to zero per transaction, append-only, balance as a projection checked against the entries. Re-implemented in `src/ledger.ts` and `src/db/rail.sql`. |

Nothing in those folders is modified or written to by this repo. Only `../27_Backbeat` is needed to install,
build and test; `22_Credence` and `56_Counterpoint` are listed because the design comes from them and the code
comments refer to their invariants by number.

## Run it

```bash
git clone https://github.com/vbhvx/backbeat.git 27_Backbeat       # side by side with this repo
git clone https://github.com/vbhvx/credence.git 22_Credence       # design reference
git clone https://github.com/vbhvx/counterpoint.git 56_Counterpoint
git clone https://github.com/vbhvx/payments-rail.git 53_PaymentsRail
(cd 27_Backbeat && npm install && npm run build:libs)
cd 53_PaymentsRail && npm install

eval "$(bash scripts/pg-local.sh start)"   # throwaway Postgres 16, unix socket on port 55601; needs Homebrew paths
npm test                                   # 74 tests; each file gets its own database cloned from a template
npm run typecheck && npm run build

npm run dev                                # bank, API, worker, receiver; console token: dev-admin
npm run seed                               # in another shell, with the same DATABASE_URL: demo data
# open http://127.0.0.1:8601/ (landing) and http://127.0.0.1:8601/console/
```

`DATABASE_URL`, `TEST_DATABASE_URL`, `DRILL_DATABASE_URL`, `LOAD_DATABASE_URL` and the receiver databases are
exported by `pg-local.sh start`. `bash scripts/pg-local.sh destroy` stops Postgres and deletes its directories.
The tests and drills drop and recreate databases named `rail_*`: point them only at a throwaway server.

First API call (with a key from `POST /admin/merchants` and `.../keys`): create an account, top it up, then
`POST /v1/payments` with an `Idempotency-Key` header. See `docs/api.md`.

## Design

```
Merchant ─► Gateway (key, scope, bucket, quota) ─► Idempotency (claim, hash, in-flight lock)
                                                       │
                          1. tx: payment pending + hold on the source account
                          2. HTTP call to the bank with a stable reference (timeout, may hang or lie)
                          3. tx: status + 2 ledger entries + outbox event + stored response   ← one commit
                                                       │
   Worker (Backbeat/Knock: SKIP LOCKED) ─► signed POST to the merchant endpoint, retries, dead letters
   Recovery loop: pending rows older than a threshold are resolved from the bank's record by reference
   Reconciliation: ledger vs bank statement by reference ─► report
```

Decisions, and what was rejected:

- **Integer minor units, one currency per account.** No floats anywhere in money paths.
- **Append-only ledger with a balance projection.** Entries cannot be updated or deleted (triggers, including
  TRUNCATE); a deferred constraint trigger refuses an unbalanced transaction at COMMIT; `accounts` carries a
  `CHECK (balance - held >= min_balance)` as a second line of defence. Rejected: updating balances in place
  without entries.
- **Two-phase payment with holds.** The bank call happens outside any database transaction, so holds make the
  floor cover money that is out at the bank. The alternative, holding a transaction open across an HTTP call,
  was rejected.
- **Transactional outbox.** The event is written in the same transaction as the ledger entries (Knock `emit`).
  Rejected: publishing events from the request handler.
- **Idempotency in Postgres.** Primary key `(merchant_id, key)`, canonical request hash, `in_flight` state with a
  lock TTL, takeover of stale locks, and resume of a stranded payment by a retry.
- **Unknown outcomes are first-class.** A lost bank response gives `202 pending` with the hold kept; recovery
  decides from the bank's record by reference, and voids the reference at the bank if it has no record.
- **Raw parameterised SQL**, no ORM, as in the sibling projects.
- **Postgres for everything**: queue (Backbeat), rate limiter, quotas, idempotency. One store, one transaction
  boundary, at the cost of the hot-row limit measured in `docs/LOAD.md`.
- **The hardest bug.** Row locks taken with plain `FOR UPDATE` conflicted with foreign-key checks taken by
  concurrent inserts and deadlocked against the finalize transaction under load. Locking `FOR NO KEY UPDATE`
  fixed it (commit `5208d11`); transactions that still hit a deadlock or serialization failure are retried.

## Testing

74 tests on a real Postgres (no mocks of the database), through real HTTP to the API and the bank.

| Layer | Where |
|---|---|
| Unit and database constraints | `test/ledger.test.ts`, state transitions in `test/payments.test.ts` |
| Integration and concurrency | `test/idempotency.test.ts`, `overdraft.test.ts`, `refunds.test.ts`, `payments.test.ts`, `gateway.test.ts` |
| Property-based (fast-check) | `test/property.test.ts`: random operation sequences, checker afterwards |
| Fault injection | `test/crash-recovery.test.ts`, `test/webhooks.test.ts` (fault-injecting receiver), bank fault modes |
| Security | `test/security.test.ts`, `test/gateway.test.ts` |
| End to end | `test/e2e.test.ts` (create, bank, ledger, event, webhook, refund, console API, reconciliation); `npm run screenshots` drives the console and landing page in a browser (smoke check, not a test suite) |
| Drills | `npm run drill:all`, below |
| Load | `npm run load`, [`docs/LOAD.md`](docs/LOAD.md) |

The **invariant checker** (`src/invariants.ts`, `npm run check`) runs after every integration test file and
every drill: global ledger sum zero, every transaction balanced, succeeded payments and refunds have exactly one
ledger transaction and an outbox event, no orphan ledger transactions, balances equal the sum of entries,
holds equal pending amounts, floors hold, refund totals within the payment, and (settled) every delivery ended
delivered or dead.

### Guarantee and invariant to test map

| ID | Proven by |
|---|---|
| G1 / INV-1 idempotency | `test/idempotency.test.ts` (50 parallel identical requests: 1 payment, 1 ledger transaction; different body 422; in-flight twin 409; stale lock takeover); drill `duplicates` |
| G2 / INV-2, INV-3 balanced, immutable ledger | `test/ledger.test.ts` (unbalanced refused at COMMIT; UPDATE, DELETE, TRUNCATE refused); `test/property.test.ts`; the checker |
| G3 / INV-4 no overdraft | `test/overdraft.test.ts` (20 parallel against 1,000: exactly 10 succeed; holds with a slow bank; negative floor); `test/ledger.test.ts` (CHECK); drill `overdraft` |
| G4 / INV-5 crash safety | `test/crash-recovery.test.ts`; `test/payments.test.ts` ("INV-5": failure after the ledger write rolls everything back); drill `kill` |
| G5 / INV-6 webhook delivery | `test/webhooks.test.ts` (signature, backoff, dead letter, replay, dedupe by event id, forged and stale rejected); drills `worker-kill`, `webhook-down` |
| G6 / INV-8 gateway | `test/gateway.test.ts` (hash-only storage, scopes, revoke in flight, 200 parallel against bucket and quota, tenant isolation); `npm run load` |
| G7 / INV-9 reconciliation | `test/reconciliation.test.ts` (missing, extra, amount mismatch, duplicate, unknown outcome, duplicate fault mode); drill `recon` |
| INV-7 refund bound | `test/refunds.test.ts` (20 parallel refunds of 100 on 1,000: exactly 10 succeed) |
| NFR-1 | the property test, crash tests and drills above |
| NFR-2 request id across API, ledger, bank, event | `test/payments.test.ts` ("carries one request id ..."); `test/security.test.ts` (hostile ids replaced) |
| NFR-3 measured load with setup | `docs/LOAD.md`, `docs/load/results.json` |
| FR-7 console | `test/e2e.test.ts` (the `/admin` API the console reads), `npm run screenshots` |

## Failure drills (last run 2026-12-16: 7 of 7 passed)

| Drill | Result |
|---|---|
| duplicates | 50 parallel identical requests, 5 rounds: each 1 payment, 1 ledger transaction, 1 bank line (1 x 201, 49 x 409) |
| kill | SIGKILL at 4 crash points and 3 random kills under load: one charge per key, no key with two successes, nothing left pending |
| worker-kill | worker killed with 8 deliveries running: all 120 delivered after restart, 8 duplicates deduped by event id |
| bank-outage | 503, bank down, bank hang, lost responses: ledger unchanged on failure, retries charge once, recovery resolves from the bank's record |
| webhook-down | receiver 500: 20 deliveries dead after 6 attempts (exponential backoff, full jitter), replay delivered all, processed once |
| overdraft | 20 parallel payments against a balance of 1,000: exactly 10 succeed, with a fast and a 400 ms bank |
| recon | altered, deleted, duplicated and invented bank lines all reported with the right category and nothing else |

Details and the differences from the plan (the webhook outage is about 15 s, not 10 minutes) are in
[`docs/DRILLS.md`](docs/DRILLS.md).

## Load (one laptop, Apple M5, details and caveats in `docs/LOAD.md`)

Payments, full path, closed loop, 10 s per point: 16 merchants peaked at 1,837 payments/s (16 clients, p99
13.9 ms) and held 1,515/s at 256 clients; **one merchant peaked at 1,428/s at 16 clients and fell to 557/s at 64
clients (p99 449 ms)** because every payment credits the same balance row. Reads peaked at 5,656/s. No errors.

## Limits, stated plainly

- Simulation: the bank is a local process; there are no cards, networks, chargebacks, FX, fraud scoring, KYC or
  PCI scope.
- One merchant's balance row is a throughput ceiling (measured above); sharding it is not built.
- Throughput numbers are single runs on one laptop with the load generator sharing the CPU.
- The webhook-down and bank-hang drills use compressed timings; the default retry policy (8 attempts, 1 h cap)
  was not run end to end.
- The SSRF check is on the host name only; secrets are stored in clear; no TLS; one operator token and no audit
  log of operator actions (see `docs/THREATS.md`).
- `npm audit` was not run. No deployment, CI configuration or demo video exists.
- The console has no assertion-based browser tests, only the screenshot smoke script. It creates keys with fixed
  scopes (read, write, refund) and default limits; per-key rate and quota settings are admin-API only.

## Runbook

- **Restart after a crash:** start the API and worker again. The recovery loop resolves pending payments older
  than `RECOVER_OLDER_THAN_MS` from the bank; stale idempotency locks are taken over after `IDEM_LOCK_TTL_MS`.
- **Replay events:** console, Webhook deliveries, Replay on a dead delivery; or
  `POST /v1/webhook_endpoints/:id/replay_dead`, `POST /v1/events/:id/replay`.
- **Rerun reconciliation:** console, Reconciliation, "Run reconciliation"; or `npm run recon`.
- **Check invariants:** `npm run check` (add `--settled` once deliveries have finished).

## Layout

```
src/            ledger, payments, idempotency, webhooks, recon, invariants; api/ gateway/ bank/ receiver/ db/
test/           11 test files on a real Postgres
scripts/        pg-local.sh, stack.ts (process orchestration), drills/, load.ts, seed.ts, dev.ts, screenshots.ts
web/            landing page (static) and React console, built by Vite into dist/web
docs/           GUARANTEES, THREATS, STRUCTURE, DRILLS, LOAD, api, drills/*.json, load/results.json, screenshots/
```

`package.json` declares MIT; there is no LICENSE file yet. Portfolio project, built as Capstone J of the programme.
