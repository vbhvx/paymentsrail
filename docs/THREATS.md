# Threat list

Scope: the `/v1` merchant API, the `/admin` operator API and console, the webhook sender and the example
receiver. **Simulation only:** no real money, cards or bank, no PCI scope, no claim of production hardening.
Each row says what is mitigated, where, and which test proves it. Rows with no test are listed under
"Not mitigated".

| # | Threat | Mitigation | Proven by |
|---|---|---|---|
| T1 | Retried or duplicated request charges twice | `idempotency_keys` primary key `(merchant_id, key)`, request hash, in-flight lock, stale takeover | `test/idempotency.test.ts` (50 parallel duplicates), drill `duplicates` |
| T2 | Crash between the bank call and the commit leaves money moved with no record | two-phase payment (pending row and hold, bank call with a stable reference, one finalize transaction), recovery reads the bank by reference | `test/crash-recovery.test.ts`, drill `kill` |
| T3 | Concurrent payments overdraw an account | row lock on the debited account, holds, `CHECK (balance_minor - held_minor >= min_balance)` | `test/overdraft.test.ts`, drill `overdraft` |
| T4 | Refunds exceed the captured amount | payment row lock and sum of pending and succeeded refunds | `test/refunds.test.ts` (20 parallel refunds) |
| T5 | Tampering with history | `BEFORE UPDATE OR DELETE` and truncate triggers on the ledger tables; corrections are new transactions | `test/ledger.test.ts` |
| T6 | Leaked API key | only prefix and SHA-256 digest stored; secret shown once; revocation read on every request (no cache); scopes `read`, `write`, `refund` | `test/gateway.test.ts` |
| T7 | Key guessing and timing | constant-time digest compare that also runs for unknown prefixes; one uniform 401 for missing, malformed, unknown and wrong keys | `test/gateway.test.ts` (same 401 for all four) |
| T8 | Request flood from one key or one merchant | Postgres token bucket per key, daily quota per merchant across keys | `test/gateway.test.ts` (200 parallel), `npm run load` |
| T9 | One merchant reads or changes another's data | merchant id comes from the key, never from the request; every query is filtered by it | `test/gateway.test.ts` ("one merchant cannot read, pay from, refund or replay another's objects"), `test/webhooks.test.ts` (endpoints never receive another merchant's events) |
| T10 | Forged, tampered or replayed webhook | HMAC-SHA256 over `"<t>.<raw body>"`, constant-time compare in the receiver kit, 300 s timestamp tolerance, event id header must match the signed body, dedupe by event id | `test/webhooks.test.ts` |
| T11 | SSRF through a webhook endpoint URL | Knock refuses non-http(s) schemes, URLs with credentials, and literal loopback, link-local and private hosts (a pattern match on the host name) unless `WEBHOOK_ALLOW_PRIVATE=true`. The flag defaults to `true` here so the demo and the tests can deliver to `127.0.0.1`; set it to `false` anywhere else. | `test/security.test.ts` |
| T12 | Hostile request id injected into logs and downstream systems | inbound `x-request-id` accepted only if `^[A-Za-z0-9._-]{8,128}$`, otherwise replaced | `test/security.test.ts` |
| T13 | Oversized bodies | Fastify `bodyLimit` of 64 KiB | `test/security.test.ts` |
| T14 | SQL injection | every query is parameterised; filters pass through zod enums or bound parameters | `test/security.test.ts` (injection-looking filter), review of `src/` |
| T15 | Stored markup reaches the console | JSON only from the API; the console is React and renders text, never `dangerouslySetInnerHTML` | `test/security.test.ts` (round trip), `grep -rn dangerouslySetInnerHTML web/src` is empty |
| T16 | Operator API exposed | `/admin` needs `ADMIN_TOKEN` (constant-time compare, empty token disables it); the console keeps the token in `sessionStorage` only | `test/gateway.test.ts` |
| T17 | Bank returns a duplicate success | the bank dedupes by reference; the rail posts once under the payment row lock | `test/payments.test.ts`, `test/reconciliation.test.ts` |
| T18 | Ledger drifts from the bank | reconciliation by bank reference reports missing, extra, amount-mismatched, duplicate and unknown-outcome records | `test/reconciliation.test.ts`, drill `recon` |
| T19 | Poison input to money paths | integer minor units only, positive amounts (`CHECK`), currency pattern and per-account currency match, strict zod bodies | `test/payments.test.ts`, `test/ledger.test.ts` |

## Not mitigated

- **No TLS.** Everything listens on loopback over HTTP. Put a TLS terminator in front of anything real.
- **One operator token, no users, no audit log of operator actions.** Replaying a delivery or revoking a key is
  logged only in the process logs.
- **Webhook secrets are stored in the database in clear** (the sender needs them to sign). Encrypting them at
  rest with a key outside the database is not done.
- **The SSRF check is on the host name only.** A public DNS name that resolves to a private address, and DNS
  rebinding, are not blocked: Knock does not resolve or re-check the address at connect time.
- **No fraud scoring, KYC, chargebacks, card data, or PCI scope** (all out of scope by design).
- **`npm audit` was not run for this write-up.** Running it needs the npm registry, which this build avoided.
  Run it before relying on any dependency version.
- **Denial of service beyond per-key limits** (slow clients, connection floods) is left to a reverse proxy.
