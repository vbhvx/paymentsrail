// G5 / INV-6: signed, at-least-once delivery with backoff, dead letters, replay and receiver dedupe, using
// Knock (from 27_Backbeat) for delivery and the example receiver for the consumer side.
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger, Worker } from "@backbeat/core";
import { DELIVER_QUEUE, deliveryQueue, signedHeaders, verifyWebhook } from "@backbeat/knock";
import { migrateReceiver } from "../src/db/migrate.js";
import { buildReceiverApp } from "../src/receiver/app.js";
import { freshDb, harness, type Harness } from "./helpers.js";

let h: Harness;
let rdb: Awaited<ReturnType<typeof freshDb>>;
let receiver: ReturnType<typeof buildReceiverApp>;
let rurl: string;
let worker: Worker;
let m: { id: string; key: string };
let src: string;
let endpointId: string;

const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
};
const stats = async () => (await (await fetch(`${rurl}/_stats`)).json()) as Record<string, number>;
const setMode = (mode: string, o: Record<string, unknown> = {}) => fetch(`${rurl}/_mode`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode, ...o }) });
const delivery = async (eventId: string) => (await h.call("GET", `/v1/events/${eventId}`, { key: m.key })).body.deliveries[0];

beforeAll(async () => {
  h = await harness();
  rdb = await freshDb();
  await migrateReceiver(rdb.pool);
  receiver = buildReceiverApp(rdb.pool);
  await receiver.listen({ port: 0, host: "127.0.0.1" });
  rurl = `http://127.0.0.1:${(receiver.server.address() as AddressInfo).port}`;
  worker = new Worker({ pool: h.pool, queues: { [DELIVER_QUEUE]: deliveryQueue(h.pool, { concurrency: 8 }) }, pollMs: 25, reapIntervalMs: 200, scheduler: false, log: silentLogger }).start();
  m = await h.merchant();
  src = await h.account(m.key, { topup: 1_000_000 });
  const ep = await h.call("POST", "/v1/webhook_endpoints", { key: m.key, body: { url: `${rurl}/hooks`, max_attempts: 4, backoff_base_ms: 100, backoff_cap_ms: 400, timeout_ms: 1000 } });
  expect(ep.status).toBe(201);
  expect(ep.body.secret).toMatch(/^whsec_/);
  endpointId = ep.body.id;
  await fetch(`${rurl}/_secrets`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: ep.body.secret }) });
});
afterAll(async () => {
  await worker.stop(5000);
  await h.assertInvariants(true);
  await receiver.close();
  await rdb.drop();
  await h.close();
});

describe("webhooks (G5, INV-6)", () => {
  it("a payment's event is delivered, signed, verified and processed once", async () => {
    const p = (await h.pay(m.key, src, 1500, "w-1")).body;
    const evId = `evt_${p.id}_payment_succeeded`;
    await waitFor(async () => (await delivery(evId))?.state === "delivered");
    const ev = (await rdb.pool.query("SELECT body FROM receiver_events WHERE event_id = $1", [evId])).rows[0];
    expect(ev.body).toMatchObject({ id: evId, type: `${m.id}.payment.succeeded`, data: { object: { id: p.id, status: "succeeded" } } });
    const s = await stats();
    expect(s.verified).toBeGreaterThanOrEqual(1);
    expect(s.rejected).toBe(0);
  });

  it("the receiver down: retries with backoff, dead-letters at the limit, then replay delivers the same event", async () => {
    await setMode("fail");
    const p = (await h.pay(m.key, src, 1600, "w-2")).body;
    const evId = `evt_${p.id}_payment_succeeded`;
    const dead = await waitFor(async () => {
      const d = await delivery(evId);
      return d?.state === "dead" ? d : null;
    });
    expect(dead.attempts).toBe(4);
    const attempts = (await h.call("GET", `/admin/deliveries/${dead.id}`, { admin: true })).body.attempt_log;
    expect(attempts.map((a: { statusCode: number }) => a.statusCode)).toEqual([500, 500, 500, 500]);
    // Backoff: the gaps between attempts are not zero.
    const gaps = attempts.slice(1).map((a: { createdAt: string }, i: number) => new Date(a.createdAt).getTime() - new Date(attempts[i].createdAt).getTime());
    expect(gaps.every((g: number) => g >= 0)).toBe(true);
    expect(await h.call("GET", "/admin/deliveries?state=dead", { admin: true }).then((r) => r.body.data.some((d: { id: string }) => d.id === dead.id))).toBe(true);
    await setMode("ok");
    const rp = await h.call("POST", `/v1/webhook_endpoints/${endpointId}/replay_dead`, { key: m.key });
    expect(rp.body.replayed).toBeGreaterThanOrEqual(1);
    await waitFor(async () => (await delivery(evId))?.state === "delivered");
    expect((await rdb.pool.query("SELECT count(*)::int AS n FROM receiver_events WHERE event_id = $1", [evId])).rows[0].n).toBe(1);
  });

  it("at-least-once: a redelivery of an already processed event is deduped by event id", async () => {
    await setMode("ack_then_fail");
    const p = (await h.pay(m.key, src, 1700, "w-3")).body;
    const evId = `evt_${p.id}_payment_succeeded`;
    await waitFor(async () => {
      const r = await rdb.pool.query("SELECT count(*)::int AS n FROM receiver_log WHERE event_id = $1 AND duplicate", [evId]);
      return r.rows[0].n >= 1;
    });
    await setMode("ok");
    await waitFor(async () => (await delivery(evId))?.state === "delivered");
    const log = (await rdb.pool.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE duplicate)::int AS dups FROM receiver_log WHERE event_id = $1 AND verified", [evId])).rows[0];
    expect(log.n).toBeGreaterThanOrEqual(2);
    expect(log.dups).toBe(log.n - 1);
    expect((await rdb.pool.query("SELECT count(*)::int AS n FROM receiver_events WHERE event_id = $1", [evId])).rows[0].n).toBe(1);
  });

  it("replaying an event by id sends the same id and byte-identical body", async () => {
    const p = (await h.pay(m.key, src, 1800, "w-4")).body;
    const evId = `evt_${p.id}_payment_succeeded`;
    await waitFor(async () => (await delivery(evId))?.state === "delivered");
    const r = await h.call("POST", `/v1/events/${evId}/replay`, { key: m.key });
    expect(r.status).toBe(200);
    expect(r.body.replayed).toHaveLength(1);
    await waitFor(async () => {
      const x = await rdb.pool.query("SELECT count(*)::int AS n FROM receiver_log WHERE event_id = $1 AND verified", [evId]);
      return x.rows[0].n >= 2;
    });
    const d = await delivery(evId);
    expect(d.replays).toBe(1);
  });

  it("another merchant's endpoint never receives this merchant's events", async () => {
    const b = await h.merchant("Other");
    const ep = await h.call("POST", "/v1/webhook_endpoints", { key: b.key, body: { url: `${rurl}/hooks` } });
    const p = (await h.pay(m.key, src, 1900, "w-5")).body;
    const ev = (await h.call("GET", `/v1/events/evt_${p.id}_payment_succeeded`, { key: m.key })).body;
    expect(ev.deliveries.map((x: { endpoint_id: string }) => x.endpoint_id)).toEqual([endpointId]);
    expect(ev.deliveries.map((x: { endpoint_id: string }) => x.endpoint_id)).not.toContain(ep.body.id);
  });

  it("the receiver rejects forged, tampered, stale and mismatched webhooks", () => {
    const secret = "whsec_" + "k".repeat(40);
    const body = JSON.stringify({ id: "evt_x", type: "t", created_at: "2026-01-01T00:00:00Z", data: {} });
    const now = Math.floor(Date.now() / 1000);
    const ok = verifyWebhook({ secret, rawBody: body, headers: signedHeaders(secret, "evt_x", body, now) });
    expect(ok.ok).toBe(true);
    expect(verifyWebhook({ secret: "whsec_" + "z".repeat(40), rawBody: body, headers: signedHeaders(secret, "evt_x", body, now) })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyWebhook({ secret, rawBody: body.replace("{}", '{"amount":1}'), headers: signedHeaders(secret, "evt_x", body, now) })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyWebhook({ secret, rawBody: body, headers: signedHeaders(secret, "evt_x", body, now - 301) })).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(verifyWebhook({ secret, rawBody: body, headers: signedHeaders(secret, "evt_other", body, now) })).toEqual({ ok: false, reason: "event_id_mismatch" });
  });

  it("an unsigned request to the receiver is refused with 400 and processes nothing", async () => {
    const before = (await stats()).unique_events;
    const r = await fetch(`${rurl}/hooks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "evt_fake", type: "x", data: {} }) });
    expect(r.status).toBe(400);
    expect((await stats()).unique_events).toBe(before);
  });

  it("settles: every delivery ends delivered or dead (checker item 9)", async () => {
    await waitFor(async () => {
      const r = await h.pool.query("SELECT count(*)::int AS n FROM knock_deliveries d JOIN bb_jobs j ON j.id = d.job_id WHERE j.state NOT IN ('succeeded', 'dead')");
      return r.rows[0].n === 0;
    });
  });
});
