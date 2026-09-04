# API reference (simulation)

Base URL `http://127.0.0.1:8601`. Money is integer minor units (cents). Nothing here moves real money.
Authentication: `Authorization: Bearer prk_<prefix>_<secret>` (merchant keys) on `/v1`; the operator token
(`ADMIN_TOKEN`) on `/admin`. Every response carries `x-request-id`; send your own (`^[A-Za-z0-9._-]{8,128}$`)
to trace a request through the API, the bank call, the ledger row and the event.

## Errors

`{"error": {"code", "message", "request_id"}}`. Codes by status:
400 `validation_error`, `currency_mismatch`, `idempotency_key_required`, `idempotency_key_invalid`;
401 `unauthenticated`; 403 `insufficient_scope`; 404 `not_found`;
409 `request_in_progress` (a twin of this request is still in flight), `payment_not_refundable`,
`delivery_in_flight`; 422 `idempotency_key_reused` (same key, different body or endpoint),
`refund_exceeds_payment`; 429 `rate_limited`, `quota_exceeded`; 500 `internal`.
A payment that is declined or fails at the bank answers 402 or 503 with the payment object and an `error`
field (`insufficient_funds`, `insufficient_merchant_balance`, `bank_unavailable`, `bank_no_record`, ...).

## Merchant API (`/v1`)

| Method and path | Scope | Notes |
|---|---|---|
| `POST /accounts`, `GET /accounts`, `GET /accounts/:id` | write, read | customer accounts; optional `min_balance` floor (negative = overdraft limit) |
| `POST /accounts/:id/topups` | write | needs `Idempotency-Key`; simulated funds in |
| `POST /payments` | write | needs `Idempotency-Key`. Body `{amount_minor, currency, source_account, description?}`. 201 succeeded, 202 pending (outcome unknown, poll or wait for the event), 402 declined, 503 bank unavailable |
| `GET /payments`, `GET /payments/:id` | read | |
| `POST /payments/:id/refunds` | refund | needs `Idempotency-Key`; partial or full, bounded by the captured amount |
| `GET /balance` | read | merchant balance |
| `POST /webhook_endpoints`, `GET /webhook_endpoints` | write, read | the signing secret is returned once |
| `POST /webhook_endpoints/:id/replay_dead` | write | re-enqueue every dead delivery of the endpoint |
| `GET /keys`, `POST /keys`, `POST /keys/:id/revoke` | read, write, write | the merchant's own keys; a key can only mint keys with scopes (and a rate) no stronger than its own; the secret is shown once |
| `GET /events`, `GET /events/:id`, `POST /events/:id/replay` | read, write | replay sends the same id and byte-identical body |

## Webhook contract

JSON body `{id, type, created_at, data}`, event ids are stable across retries and replays. Headers carry the
event id, a timestamp `t` and an HMAC-SHA256 signature over `"<t>.<raw body>"`. Verify with a constant-time
compare, reject timestamps more than 300 s off, and dedupe by event id (`@backbeat/knock`'s `verifyWebhook`
and `createDedupe`, used by `src/receiver/app.ts`). Delivery is at least once: expect duplicates.
Retries use exponential backoff with full jitter, then dead-letter after `max_attempts`.
Event types: `payment.succeeded`, `payment.failed`, `refund.succeeded`, `refund.failed`.

## Operator API (`/admin`)

`POST/GET /merchants`, `POST /merchants/:id/keys` (secret shown once), `GET /keys`, `POST /keys/:id/revoke`,
`GET /overview`, `GET /payments`, `GET /payments/:id` (with ledger entries, refunds, events and deliveries),
`GET /deliveries`, `GET /deliveries/:id`, `POST /deliveries/:id/replay`, `POST/GET /reconciliations`,
`GET /reconciliations/:id`, `GET /invariants`, `GET /metrics`. `GET /healthz` is open.
