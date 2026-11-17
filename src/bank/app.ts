/**
 * The SIMULATED bank. A separate process with its own schema. It authorises and captures "transfers"
 * (charges and refunds) keyed by the rail's bank reference, dedupes on that reference, publishes a
 * statement, and injects faults on demand. There is no real money, card or bank anywhere.
 *
 * Decline rule (deterministic, for demos and tests): an amount whose last two digits are 13 is declined
 * with "do_not_honor".
 *
 * Fault modes (PUT /_faults, or the bank.faults row), applied to POST /v1/transfers with probability `rate`:
 *   fail                 503 bank_unavailable, nothing processed
 *   hang                 sleep delay_ms (default 60 s), nothing processed, then 503
 *   hang_after_capture   process and capture, then sleep delay_ms before answering (the response is lost)
 *   slow                 sleep delay_ms, then process normally
 *   flaky                like fail, at the given rate
 *   duplicate            process normally, but write the statement line twice (a bank-side duplicate)
 */
import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "@backbeat/core";
import { withTx } from "@backbeat/core";
import { z } from "zod";
import { acceptOrCreateRequestId } from "../request-id.js";

const TransferBody = z.object({
  ref: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  kind: z.enum(["charge", "refund"]),
  amount_minor: z.number().int().positive().max(1_000_000_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const VoidBody = TransferBody.omit({ ref: true });
const FaultBody = z.object({
  mode: z.enum(["ok", "fail", "hang", "hang_after_capture", "slow", "flaky", "duplicate"]),
  rate: z.number().min(0).max(1).optional(),
  delay_ms: z.number().int().min(0).max(600_000).optional(),
});

type Fault = { mode: string; rate: number; delay_ms: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toJson = (r: Record<string, any>) => ({ ...r, amount_minor: Number(r.amount_minor) });

export function buildBankApp(pool: Pool, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ? { level: "info" } : false,
    genReqId: (req) => acceptOrCreateRequestId(req.headers["x-request-id"]),
    logController: new LogController({ requestIdLogLabel: "request_id", disableRequestLogging: true }),
  });

  const fault = async (): Promise<Fault> => {
    const r = await pool.query("SELECT mode, rate, delay_ms FROM bank.faults");
    return r.rows[0] ?? { mode: "ok", rate: 1, delay_ms: 0 };
  };

  async function process(c: PoolClient, b: z.infer<typeof TransferBody>, requestId: string, duplicateLine: boolean) {
    const declined = b.amount_minor % 100 === 13;
    const ins = await c.query(
      `INSERT INTO bank.transfers (ref, kind, amount_minor, currency, status, decline_code, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (ref) DO NOTHING RETURNING *`,
      [b.ref, b.kind, b.amount_minor, b.currency, declined ? "declined" : "captured", declined ? "do_not_honor" : null, requestId],
    );
    if (!ins.rows[0]) {
      // Dedupe by reference: a retry gets the original result, and no second statement line.
      const prev = await c.query("SELECT * FROM bank.transfers WHERE ref = $1", [b.ref]);
      return { ...toJson(prev.rows[0]), duplicate_request: true };
    }
    const t = ins.rows[0];
    if (t.status === "captured") {
      const n = duplicateLine ? 2 : 1;
      for (let i = 0; i < n; i++) {
        await c.query("INSERT INTO bank.statement_lines (ref, direction, amount_minor, currency) VALUES ($1, $2, $3, $4)", [
          t.ref,
          t.kind === "charge" ? "in" : "out",
          t.amount_minor,
          t.currency,
        ]);
      }
    }
    return toJson(t);
  }

  app.post("/v1/transfers", async (req, reply) => {
    const b = TransferBody.parse(req.body);
    const f = await fault();
    const hit = f.mode !== "ok" && Math.random() < f.rate;
    if (hit) req.log.warn({ fault: f.mode, ref: b.ref }, "bank fault injected");
    if (hit && (f.mode === "fail" || f.mode === "flaky")) return reply.code(503).send({ error: { code: "bank_unavailable", message: "simulated outage" } });
    if (hit && f.mode === "hang") {
      await sleep(f.delay_ms || 60_000);
      return reply.code(503).send({ error: { code: "bank_timeout", message: "simulated hang" } });
    }
    if (hit && f.mode === "slow") await sleep(f.delay_ms);
    const out: Record<string, any> = await withTx(pool, (c) => process(c, b, req.id, hit && f.mode === "duplicate"));
    if (hit && f.mode === "hang_after_capture") await sleep(f.delay_ms || 60_000);
    req.log.info({ ref: b.ref, status: out.status }, "transfer");
    return out;
  });

  app.get<{ Params: { ref: string } }>("/v1/transfers/:ref", async (req, reply) => {
    const r = await pool.query("SELECT * FROM bank.transfers WHERE ref = $1", [req.params.ref]);
    if (!r.rows[0]) return reply.code(404).send({ error: { code: "not_found", message: "no such transfer" } });
    return toJson(r.rows[0]);
  });

  // Void: make sure a ref can never be captured later. If it was already processed, return that record.
  app.post<{ Params: { ref: string } }>("/v1/transfers/:ref/void", async (req) => {
    const b = VoidBody.parse(req.body);
    const ins = await pool.query(
      `INSERT INTO bank.transfers (ref, kind, amount_minor, currency, status, request_id)
       VALUES ($1, $2, $3, $4, 'voided', $5) ON CONFLICT (ref) DO NOTHING RETURNING *`,
      [req.params.ref, b.kind, b.amount_minor, b.currency, req.id],
    );
    if (ins.rows[0]) return toJson(ins.rows[0]);
    return toJson((await pool.query("SELECT * FROM bank.transfers WHERE ref = $1", [req.params.ref])).rows[0]);
  });

  app.get<{ Querystring: { until?: string } }>("/v1/statement", async (req) => {
    const until = req.query.until ? new Date(req.query.until) : new Date();
    const r = await pool.query(
      "SELECT line_id::text, ref, direction, amount_minor, currency, occurred_at FROM bank.statement_lines WHERE occurred_at <= $1 ORDER BY line_id",
      [until],
    );
    return { lines: r.rows.map(toJson) };
  });

  app.get("/_faults", async () => fault());
  app.put("/_faults", async (req) => {
    const b = FaultBody.parse(req.body);
    await pool.query("UPDATE bank.faults SET mode = $1, rate = $2, delay_ms = $3, updated_at = now()", [b.mode, b.rate ?? 1, b.delay_ms ?? 0]);
    return fault();
  });
  app.get("/healthz", async () => ({ ok: true }));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: { code: "validation_error", message: err.issues.map((i) => i.message).join("; ") } });
    req.log.error({ err }, "bank error");
    return reply.code(500).send({ error: { code: "internal", message: "bank error" } });
  });
  return app;
}
