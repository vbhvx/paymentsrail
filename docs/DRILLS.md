# Failure drills

Each drill starts real OS processes (bank, API, worker, receiver) against fresh drill databases, breaks
something on purpose, and checks the outcome. Every drill ends by running the invariant checker
(`src/invariants.ts`); a drill fails if any check or the checker fails. Raw results: `docs/drills/*.json`.

Run one with `npm run drill:<name>`, all with `npm run drill:all` (needs `DRILL_DATABASE_URL` and
`DRILL_RECEIVER_DATABASE_URL`, set by `eval "$(bash scripts/pg-local.sh start)"`).

Last full run: 2026-12-16, 7 of 7 passed, 37 checks.

| Drill (`npm run ...`) | What it does | Result |
|---|---|---|
| `drill:duplicates` | the same payment 50 times in parallel, 5 rounds | PASS (0.8 s). Each round: 1 payment, 1 ledger transaction, 1 bank line, one distinct id returned; statuses 1 x 201 and 49 x 409 (the twins were in flight) |
| `drill:kill` | SIGKILL the API at `after_idem_claim`, `after_pending`, `after_bank`, `before_finalize_commit`, then at random under load; restart; retry | PASS (22.7 s). Each crash point: retry got a final answer (201), exactly one succeeded payment, ledger and event consistent, recovery in about 1.5 to 1.9 s (lock TTL set to 2 s for the drill). At `after_pending` the first attempt was failed by recovery as `bank_no_record` and the retry succeeded. No payment left pending |
| `drill:worker-kill` | SIGKILL the worker mid-delivery of 120 events; restart | PASS (20.6 s). Killed with 8 jobs running; all 120 delivered after restart (16.6 s); the receiver saw 128 verified requests, 8 duplicates deduped by event id, 120 unique events |
| `drill:bank-outage` | bank answers 503; bank process killed; bank hangs; bank captures then loses the response | PASS (11.2 s). 20 payments answered 503, ledger unchanged, no holds; retries with the same keys charged each once. Hang: 202 pending with funds held, recovery failed them as `bank_no_record` and voided the references; lost responses: recovery committed them as succeeded from the bank's record |
| `drill:webhook-down` | receiver answers 500 until dead-letter, then `replay_dead` | PASS (17.4 s). 20 deliveries dead after 6 attempts each (sample gaps 337, 561, 115, 2802, 2307 ms: exponential with full jitter, base 500 ms, cap 8 s); replay delivered all 20; the receiver processed each event once |
| `drill:overdraft` | 20 parallel payments of 100 against a balance of 1,000, fast bank and 400 ms bank | PASS (1.1 s). Exactly 10 succeeded and 10 were refused in both runs; balance 0, nothing held |
| `drill:recon` | alter, delete, duplicate and invent bank records, then reconcile | PASS (0.7 s). Clean run: 35 matched, 0 mismatches. After injection: 1 amount mismatch, 1 missing at bank, 1 duplicate at bank, 1 extra at bank, and nothing else reported |

## Differences from the build plan's drill table (section 8.1)

- **Webhook receiver down is compressed.** The plan says "for 10 minutes". The drill uses a fast backoff policy
  (base 500 ms, cap 8 s, 6 attempts) so it takes about 15 s. It shows the mechanism (growing gaps, dead letter,
  replay), not a 10-minute outage. The production default policy (8 attempts, 5 s base, 1 h cap) was not run
  end to end.
- **Bank outage "hangs" uses short timeouts** (1.5 s bank timeout, recovery every 0.5 s) for the same reason.
- **Mid-request kill** kills at four named points that are compiled into the code (`src/crash.ts`, enabled only
  by `RAIL_CRASH_AT`), plus random SIGKILLs under load. It does not cut the network or kill Postgres.
