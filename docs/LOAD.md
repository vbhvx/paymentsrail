# Load test

Measured with `npm run load -- --fresh --seconds 10 --steps 1,4,16,32,64,128,256` on 2026-12-16. Raw numbers:
[`docs/load/results.json`](load/results.json). These are numbers from one laptop, one run per point. They say
nothing about any other machine and are not a capacity claim.

## Setup

| | |
|---|---|
| Machine | Apple M5, 10 cores, 16 GB, macOS (Darwin 27.0.0), Node v26.12.1 |
| Database | PostgreSQL 16.15 (Homebrew), unix socket, `initdb` defaults except `max_connections=300`, fsync on, no tuning |
| Processes | API (1 Node process, pg pool 40), simulated bank (1 Node process, pg pool 20), Postgres, and the load generator, all on the same laptop and competing for the same cores |
| Not running | the worker and the webhook receiver: no endpoint is registered, so this measures the payment path, not delivery |
| Method | closed loop (each client sends its next request when the last answers), 10 s per point, **every point on a fresh database and fresh API and bank processes** (in one long sweep, table growth and checkpoints moved later points by up to 2x), CPU sampled once mid-point with `ps` (% of one core) |
| Request | `POST /v1/payments` for 1.00 USD with a fresh `Idempotency-Key`. Full path: key lookup and scope, token bucket, quota, idempotency claim, hold, HTTP call to the bank, finalize (status, two ledger entries, outbox event, stored response). Rate limit and quota are set so they never trigger. |
| Reads | `GET /v1/payments/:id` over 2,000 existing payments of one merchant |
| Result checks | 0 non-2xx and 0 client errors in all 164,357 payments and all reads. The ledger sum is checked by the invariant checker in tests and drills, not inside this run. |

### One merchant (all clients pay into the same merchant)

| Clients | Requests/s | p50 ms | p95 ms | p99 ms | max ms | Errors | API CPU % | Bank CPU % | Postgres CPU % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 453 | 1.7 | 5.5 | 7.4 | 27.2 | 0 | 19 | 6 | 39 |
| 4 | 1,047 | 3.3 | 7.2 | 11 | 35.1 | 0 | 57 | 16 | 180 |
| 16 | 1,428 | 9.2 | 19.1 | 31.5 | 265.2 | 0 | 54 | 18 | 268 |
| 32 | 948 | 27.4 | 77 | 115.5 | 239.5 | 0 | 54 | 14 | 461 |
| 64 | 557 | 88.8 | 277.4 | 449.5 | 659.1 | 0 | 48 | 14 | 707 |
| 128 | 586 | 196.7 | 424.9 | 547.1 | 1039.6 | 0 | 48 | 16 | 580 |
| 256 | 775 | 330.1 | 482.6 | 567.9 | 788 | 0 | 59 | 17 | 578 |

### 16 merchants (clients spread across them)

| Clients | Requests/s | p50 ms | p95 ms | p99 ms | max ms | Errors | API CPU % | Bank CPU % | Postgres CPU % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 628 | 1.5 | 1.9 | 2.6 | 25.7 | 0 | 27 | 7 | 60 |
| 4 | 1,298 | 2.8 | 5.1 | 6.1 | 29.4 | 0 | 64 | 16 | 241 |
| 16 | 1,837 | 8.3 | 11.9 | 13.9 | 40.9 | 0 | 103 | 35 | 511 |
| 32 | 1,810 | 16.8 | 24.2 | 27.8 | 55.9 | 0 | 108 | 35 | 576 |
| 64 | 1,746 | 36.1 | 48.7 | 53.5 | 69.6 | 0 | 98 | 31 | 511 |
| 128 | 1,655 | 70.4 | 112.8 | 177.4 | 206.3 | 0 | 101 | 31 | 571 |
| 256 | 1,515 | 165.4 | 214.7 | 241.5 | 268.4 | 0 | 97 | 28 | 448 |

### Reads (`GET /v1/payments/:id`)

| Clients | Requests/s | p50 ms | p95 ms | p99 ms | max ms | Errors | API CPU % | Bank CPU % | Postgres CPU % |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 2,031 | 0.5 | 0.6 | 0.7 | 25.7 | 0 | 21 | 0 | 63 |
| 4 | 4,989 | 0.8 | 1 | 1.8 | 33.8 | 0 | 66 | 0 | 249 |
| 16 | 5,656 | 2.7 | 3.9 | 4.8 | 41.9 | 0 | 89 | 0 | 576 |
| 32 | 5,640 | 5.4 | 8 | 9.3 | 44.8 | 0 | 90 | 0 | 575 |
| 64 | 5,364 | 11.7 | 15.4 | 18 | 52.8 | 0 | 89 | 0 | 563 |
| 128 | 5,148 | 24.1 | 31.3 | 38.8 | 64.9 | 0 | 94 | 0 | 615 |
| 256 | 5,100 | 48.8 | 59.7 | 66.7 | 95.8 | 0 | 88 | 0 | 506 |

## Where it degrades

- **One merchant is the bottleneck, not the machine.** Every payment credits the same merchant balance row, so
  payments to one merchant serialise on that row lock. Throughput peaks at 16 clients (1,428 payments/s) and
  falls to 948 at 32 and 557 at 64 (p99 449 ms, p95 277 ms). At 128 and 256 clients it stays low (586 and 775)
  with p50 latency of 197 ms and 330 ms. The 64-to-256 rise is within what I would expect from run-to-run noise
  and is not a recovery claim. Postgres CPU grows from 268% to 707% over the same range while the payments
  completed fall: backends spend the time waiting on the lock.
- **Spread over 16 merchants it does not fall off a cliff.** Peak 1,837 payments/s at 16 clients (p99 13.9 ms),
  then 1,810 at 32, 1,746 at 64, 1,655 at 128 and 1,515 at 256. Past the peak the system is saturated, so extra
  clients only add queueing: p50 goes from 8.3 ms at 16 clients to 165 ms at 256, while throughput loses about 18%.
  In this range the API process sits near 100% of one core and Postgres uses about 5 to 6 cores; the single API
  process is the likely ceiling, but I did not test that by running a second API process.
- **Reads** peak at 5,656/s at 16 clients and hold above 5,100/s up to 256 clients (p99 66.7 ms at 256).
- **Not degraded:** no request failed at any point, including 256 clients on one merchant.

## Caveats

- Single 10 s run per point. The one-merchant 1-client point (453/s) is below the 16-merchant 1-client point
  (628/s) although the two paths are the same at one client, so expect noise of that order at the low end. An
  earlier, non-fresh run of the 16-merchant, 64-client point gave 1,539/s against 1,746/s here.
- The load generator shares the CPU with everything else, which lowers the numbers and blurs the attribution.
- The CPU columns are a single `ps` sample, not an average.
- Throughput is of the simulated bank's fast path (no injected faults). A real bank's latency would dominate.
- The hot-row limit was reduced, not removed: finalize locks only the debited account and touches the hot
  merchant credit row last, and the merchant account is read before it is inserted (commits `2d2ad48`, `24c7ec8`, `e9a1681`).
  Sharding the merchant balance into several rows would be the next step and is not built.
