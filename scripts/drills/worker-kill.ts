// Drill: SIGKILL the worker while it is delivering webhooks (G5). The receiver is deliberately slow so
// deliveries are in flight at the kill. Expected: after a restart every event is delivered at least once,
// and the receiver processes each event id exactly once (duplicates are deduped by event id).
import { sleep } from "../stack.js";
import { runDrill, waitUntil } from "./common.js";
import { deliveryStates, receiverStats, registerReceiver, setReceiverMode } from "./hooks-util.js";

const N = 120;
await runDrill("worker-kill", `SIGKILL the worker mid-delivery of ${N} events; restart`, { WORKER_CONCURRENCY: "8" }, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  await s.start("receiver");
  const m = await s.setup({ topup: 100_000_000 });
  await registerReceiver(s, m.key, { timeout_ms: 2000, backoff_base_ms: 200, backoff_cap_ms: 2000, max_attempts: 10 });
  await setReceiverMode(s, "timeout", { delay_ms: 150 }); // slow consumer: deliveries stay in flight
  for (let i = 0; i < N; i++) await s.call("POST", "/v1/payments", { key: m.key, idem: `wk-${i}`, body: { amount_minor: 500 + i, currency: "USD", source_account: m.account } });
  await s.start("worker");
  await waitUntil(async () => ((await receiverStats(s)).unique_events ?? 0) >= 30, 30_000, 100);
  const before = await receiverStats(s);
  const inFlight = Number((await db.query("SELECT count(*) FROM knock_deliveries kd JOIN bb_jobs j ON j.id = kd.job_id WHERE j.state = 'running'")).rows[0].count);
  await s.kill("worker");
  d.log("SIGKILL worker", { delivered_unique_so_far: before.unique_events, running_jobs_at_kill: inFlight });
  await sleep(1000);
  const t0 = Date.now();
  await s.start("worker");
  // Leases of the killed worker expire (endpoint timeout + 15 s) and the reaper hands those jobs out again.
  const done = await waitUntil(async () => {
    const st = await deliveryStates(s);
    return st.delivered === N ? st : null;
  }, 90_000, 500);
  const after = await receiverStats(s);
  const eventIds = (await db.query("SELECT count(*) FROM knock_events")).rows[0].count;
  d.facts = { events: N, running_jobs_at_kill: inFlight, delivered_unique_before_kill: before.unique_events, all_delivered_after_restart_ms: Date.now() - t0, receiver: after };
  d.check("killed with deliveries in flight", inFlight > 0, { inFlight });
  d.check(`all ${N} deliveries reach 'delivered' after the restart`, !!done, done);
  d.check("the receiver processed every event exactly once (dedupe by event id)", after.unique_events === N && Number(eventIds) === N, { unique_events: after.unique_events });
  d.facts.duplicate_deliveries_deduped = after.duplicates;
}, { settled: true });
