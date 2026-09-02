/**
 * An example MERCHANT webhook receiver, with fault injection for tests and drills. It shows the consumer
 * half of the webhook contract using Knock's receiver kit (`@backbeat/knock`):
 *   - `verifyWebhook` checks the HMAC over "<t>.<raw body>" in constant time against the RAW bytes, rejects
 *     stale or future timestamps (300 s), and refuses an id header that disagrees with the signed body;
 *   - `createDedupe` runs the side effect at most once per event id, in one transaction with the inbox row.
 *
 * Modes (PUT /_mode): ok | fail (HTTP 500) | timeout (hold the request for delay_ms) | flaky (500 at `rate`)
 * | ack_then_fail (process the event, then answer 500: forces a redelivery of something already processed).
 */
import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { Pool } from "@backbeat/core";
import { createDedupe, verifyWebhook } from "@backbeat/knock";
import { z } from "zod";

const ModeBody = z.object({
  mode: z.enum(["ok", "fail", "timeout", "flaky", "ack_then_fail"]),
  rate: z.number().min(0).max(1).optional(),
  delay_ms: z.number().int().min(0).max(600_000).optional(),
});

export function buildReceiverApp(pool: Pool, opts: { secrets?: string[]; logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ? { level: "info" } : false, logController: new LogController({ disableRequestLogging: true }) });
  const secrets = new Set(opts.secrets ?? []);
  let mode: z.infer<typeof ModeBody> = { mode: "ok" };
  const dedupe = createDedupe(pool, "demo-receiver");

  // Keep the raw body: the signature is over the exact bytes, so parse only after verifying.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));

  const log = (f: { event_id?: string | null; attempt?: number; verified: boolean; reason?: string; duplicate?: boolean | null; answered: number }) =>
    pool.query("INSERT INTO receiver_log (event_id, attempt, verified, reason, duplicate, answered) VALUES ($1, $2, $3, $4, $5, $6)", [
      f.event_id ?? null,
      f.attempt ?? null,
      f.verified,
      f.reason ?? null,
      f.duplicate ?? null,
      f.answered,
    ]);

  app.post("/hooks", async (req, reply) => {
    const raw = req.body as string;
    const attempt = Number(req.headers["knock-delivery-attempt"] ?? 0);
    const roll = Math.random() < (mode.rate ?? 1);
    if (mode.mode === "fail" || (mode.mode === "flaky" && roll)) {
      await log({ event_id: req.headers["knock-event-id"] as string, attempt, verified: false, reason: `mode ${mode.mode}`, answered: 500 });
      return reply.code(500).send({ error: "simulated receiver failure" });
    }
    if (mode.mode === "timeout") {
      await new Promise((r) => setTimeout(r, mode.delay_ms ?? 30_000));
    }
    const v = verifyWebhook({ secret: [...secrets], rawBody: raw, headers: req.headers });
    if (!v.ok) {
      await log({ event_id: (req.headers["knock-event-id"] as string) ?? null, attempt, verified: false, reason: v.reason, answered: 400 });
      return reply.code(400).send({ error: v.reason });
    }
    const r = await dedupe.process(v.eventId, async (tx) => {
      await tx.query("INSERT INTO receiver_events (event_id, type, body) VALUES ($1, $2, $3::jsonb)", [v.eventId, v.event.type, raw]);
    });
    const status = mode.mode === "ack_then_fail" ? 500 : 200;
    await log({ event_id: v.eventId, attempt, verified: true, duplicate: r.duplicate, answered: status });
    return reply.code(status).send({ received: true, duplicate: r.duplicate });
  });

  app.put("/_mode", async (req) => {
    mode = ModeBody.parse(JSON.parse(req.body as string));
    return mode;
  });
  app.put("/_secrets", async (req) => {
    const b = z.object({ secret: z.string().min(32) }).parse(JSON.parse(req.body as string));
    secrets.add(b.secret);
    return { secrets: secrets.size };
  });
  app.get("/_stats", async () => {
    const r = await pool.query(`SELECT
        count(*)::int AS requests,
        count(*) FILTER (WHERE verified)::int AS verified,
        count(*) FILTER (WHERE NOT verified AND answered = 400)::int AS rejected,
        count(*) FILTER (WHERE answered = 500)::int AS answered_500,
        count(*) FILTER (WHERE duplicate)::int AS duplicates,
        (SELECT count(*) FROM receiver_events)::int AS unique_events
      FROM receiver_log`);
    return { mode, ...r.rows[0] };
  });
  app.get("/_events", async () => (await pool.query("SELECT event_id, type, first_seen FROM receiver_events ORDER BY first_seen DESC LIMIT 500")).rows);
  app.get("/healthz", async () => ({ ok: true }));
  return app;
}
