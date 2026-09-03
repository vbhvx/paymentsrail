// Drill: the merchant's receiver answers 500 (the plan says "for 10 minutes"; compressed here to ~20 s with
// a fast backoff policy). Expected: retries with growing gaps, dead-letter at the limit, then a replay of
// the dead deliveries delivers every event once.
import { runDrill, waitUntil } from "./common.js";
import { deliveryStates, receiverStats, registerReceiver, setReceiverMode } from "./hooks-util.js";

const N = 20;
await runDrill("webhook-down", "receiver returns 500 until dead-letter, then replay", {}, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  await s.start("receiver");
  await s.start("worker");
  const m = await s.setup({ topup: 100_000_000 });
  const ep = await registerReceiver(s, m.key, { max_attempts: 6, backoff_base_ms: 500, backoff_cap_ms: 8000, timeout_ms: 1000 });
  await setReceiverMode(s, "fail");
  const t0 = Date.now();
  for (let i = 0; i < N; i++) await s.call("POST", "/v1/payments", { key: m.key, idem: `wd-${i}`, body: { amount_minor: 700 + i, currency: "USD", source_account: m.account } });
  const dead = await waitUntil(async () => {
    const st = await deliveryStates(s);
    return st.dead === N ? st : null;
  }, 120_000, 500);
  const downFor = Date.now() - t0;
  // Attempt spacing for one delivery: exponential backoff with full jitter, capped.
  const one = (await db.query("SELECT kd.id FROM knock_deliveries kd ORDER BY kd.created_at LIMIT 1")).rows[0].id;
  const att = (await db.query("SELECT status_code, created_at FROM knock_attempts WHERE delivery_id = $1 ORDER BY id", [one])).rows;
  const gaps = att.slice(1).map((a, i) => new Date(a.created_at).getTime() - new Date(att[i].created_at).getTime());
  const all = (await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE status_code = 500)::int AS e500 FROM knock_attempts")).rows[0];
  d.check(`all ${N} deliveries dead-lettered after 6 attempts each`, !!dead && all.n === N * 6 && all.e500 === N * 6, { states: dead, attempts: all.n });
  d.facts = { receiver_down_ms: downFor, attempts_per_delivery: att.length, sample_gaps_ms: gaps, backoff: "exponential base 500 ms, cap 8 s, full jitter" };
  await setReceiverMode(s, "ok");
  const r = await s.call("POST", `/v1/webhook_endpoints/${ep.id}/replay_dead`, { key: m.key });
  const delivered = await waitUntil(async () => {
    const st = await deliveryStates(s);
    return st.delivered === N ? st : null;
  }, 60_000, 300);
  const rs = await receiverStats(s);
  d.check("replay_dead re-enqueued all dead deliveries and every event was delivered", r.body.replayed === N && !!delivered, { replayed: r.body.replayed, states: delivered });
  d.check("the receiver verified and processed each event exactly once", rs.unique_events === N && rs.rejected === 0, rs);
  const ids = await db.query("SELECT count(DISTINCT signature_ts)::int AS ts, count(*)::int AS n FROM knock_attempts");
  d.facts.after_replay = { receiver: rs, total_attempts: ids.rows[0].n };
}, { settled: true });
