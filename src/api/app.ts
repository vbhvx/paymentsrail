/**
 * The HTTP API: `/v1` for merchants (API keys), `/admin` for the operator console (operator token),
 * `/metrics`, `/healthz`, and the static landing page and console.
 *
 * Gateway order on every /v1 request: authenticate (401) → scope (403) → per-key token bucket (429
 * rate_limited) → per-merchant daily quota (429 quota_exceeded) → handler. Every response carries
 * `x-request-id`; the same id is stored on the payment, sent to the bank, written into the event, and
 * logged by all three processes (NFR-2).
 */
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "@backbeat/core";
import * as knock from "@backbeat/knock";
import { z } from "zod";
import type { Bank } from "../bank/client.js";
import { ApiError, notFound } from "../errors.js";
import { validateKey } from "../idempotency.js";
import { merchantId as newMerchantId, newId } from "../ids.js";
import { checkInvariants } from "../invariants.js";
import { accountJson, entriesFor, MAX_AMOUNT, SUPPORTED_CURRENCIES, type AccountRow } from "../ledger.js";
import { createPayment, createRefund, createTopup, paymentJson, refundJson, type Deps, type PaymentRow, type RefundRow, type Response } from "../payments.js";
import { getRun, listRuns, reconcile } from "../recon.js";
import { acceptOrCreateRequestId } from "../request-id.js";
import { authenticate, constantTimeEqual, createKey, listKeys, revokeKey, SCOPES, type KeyIdentity, type Scope } from "../gateway/keys.js";
import { admitQuota, secondsUntilUtcMidnight, takeToken } from "../gateway/limiter.js";
import * as hooks from "../webhooks.js";
import { Metrics } from "./metrics.js";

export type AppConfig = {
  adminToken: string;
  idemLockTtlMs: number;
  webhookAllowPrivate: boolean;
  webDir?: string;
  logger?: boolean;
  logLevel?: string;
};

declare module "fastify" {
  interface FastifyRequest {
    identity?: KeyIdentity;
  }
  interface FastifyContextConfig {
    scope?: Scope;
  }
}

const Currency = z.enum(SUPPORTED_CURRENCIES);
const Amount = z.number().int().positive().max(MAX_AMOUNT);
const PaymentBody = z.object({ amount_minor: Amount, currency: Currency, source_account: z.string().min(1).max(64), description: z.string().max(500).optional() }).strict();
const RefundBody = z.object({ amount_minor: Amount.optional(), reason: z.string().max(200).optional() }).strict();
const TopupBody = z.object({ amount_minor: Amount }).strict();
const AccountBody = z.object({ name: z.string().min(1).max(100), currency: Currency, min_balance: z.number().int().max(0).min(-MAX_AMOUNT).optional() }).strict();
const EndpointBody = z
  .object({
    url: z.string().url().max(2048),
    max_attempts: z.number().int().min(1).max(20).optional(),
    backoff_base_ms: z.number().int().min(100).max(3_600_000).optional(),
    backoff_cap_ms: z.number().int().min(100).max(86_400_000).optional(),
    timeout_ms: z.number().int().min(100).max(30_000).optional(),
    description: z.string().max(200).optional(),
  })
  .strict();
const MerchantBody = z.object({ name: z.string().min(1).max(100), daily_quota: z.number().int().min(0).max(100_000_000).optional() }).strict();
const KeyBody = z
  .object({
    scopes: z.array(z.enum(SCOPES)).min(1),
    rate_per_sec: z.number().min(0.1).max(100_000).optional(),
    burst: z.number().int().min(1).max(1_000_000).optional(),
    label: z.string().max(100).optional(),
  })
  .strict();
const Limit = z.coerce.number().int().min(1).max(200).default(50);
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

export function buildApp(deps: { pool: Pool; bank: Bank; config: AppConfig; beforeFinalizeCommit?: Deps["beforeFinalizeCommit"] }): FastifyInstance {
  const { pool, bank, config } = deps;
  const d: Deps = { pool, bank, idemLockTtlMs: config.idemLockTtlMs, beforeFinalizeCommit: deps.beforeFinalizeCommit };
  const metrics = new Metrics();
  const app = Fastify({
    logger: config.logger ? { level: config.logLevel ?? "info" } : false,
    genReqId: (req) => acceptOrCreateRequestId(req.headers["x-request-id"]),
    logController: new LogController({ requestIdLogLabel: "request_id", disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });
  app.addHook("onResponse", async (req, reply) => {
    metrics.record(`${req.method} ${req.routeOptions.url ?? "unmatched"}`, reply.statusCode, reply.elapsedTime);
    if (req.url.startsWith("/v1") || req.url.startsWith("/admin")) {
      req.log.info({ method: req.method, url: req.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime), merchant: req.identity?.merchantId }, "request");
    }
  });

  // ------------------------------------------------------------------------------------------
  // Gateway for /v1

  app.register(async (v1) => {
    v1.addHook("preHandler", async (req, reply) => {
      const id = await authenticate(pool, req.headers.authorization);
      const scope = req.routeOptions.config.scope;
      if (scope && !id.scopes.includes(scope)) throw new ApiError(403, "insufficient_scope", `this key lacks the "${scope}" scope`);
      const bucket = await takeToken(pool, `key:${id.keyId}`, id.burst, id.ratePerSec);
      reply.header("x-ratelimit-remaining", String(bucket.remaining));
      if (!bucket.allowed) {
        reply.header("retry-after", String(Math.max(1, Math.ceil(1 / id.ratePerSec))));
        throw new ApiError(429, "rate_limited", "too many requests for this key; slow down");
      }
      const q = await admitQuota(pool, id.merchantId, id.dailyQuota);
      if (!q.allowed) {
        reply.header("retry-after", String(secondsUntilUtcMidnight()));
        throw new ApiError(429, "quota_exceeded", "this merchant's daily request quota is used up");
      }
      req.identity = id;
    });

    const ctx = (req: FastifyRequest) => ({
      merchantId: req.identity!.merchantId,
      requestId: req.id,
      idemKey: validateKey(req.headers["idempotency-key"]),
      method: req.method,
      path: req.url.split("?")[0]!,
    });
    const send = (reply: FastifyReply, res: Response) => {
      if (res.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(res.status).send(res.body);
    };
    const mid = (req: FastifyRequest) => req.identity!.merchantId;

    // Accounts (simulated customer wallets) and top-ups
    v1.post("/accounts", { config: { scope: "write" } }, async (req, reply) => {
      const b = AccountBody.parse(req.body);
      const r = await pool.query<AccountRow>(
        "INSERT INTO accounts (id, merchant_id, kind, name, currency, min_balance) VALUES ($1, $2, 'customer', $3, $4, $5) RETURNING *",
        [newId("acct", 16), mid(req), b.name, b.currency, b.min_balance ?? 0],
      );
      return reply.code(201).send(accountJson(r.rows[0]!));
    });
    v1.get("/accounts", { config: { scope: "read" } }, async (req) => {
      const r = await pool.query<AccountRow>("SELECT * FROM accounts WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 200", [mid(req)]);
      return { data: r.rows.map(accountJson) };
    });
    v1.get<{ Params: { id: string } }>("/accounts/:id", { config: { scope: "read" } }, async (req) => {
      const r = await pool.query<AccountRow>("SELECT * FROM accounts WHERE id = $1 AND merchant_id = $2", [req.params.id, mid(req)]);
      if (!r.rows[0]) throw notFound("account");
      return accountJson(r.rows[0]);
    });
    v1.post<{ Params: { id: string } }>("/accounts/:id/topups", { config: { scope: "write" } }, async (req, reply) => {
      const c = ctx(req);
      return send(reply, await createTopup(d, c, Id.parse(req.params.id), TopupBody.parse(req.body)));
    });

    // Own API keys (merchant console). A key can only mint keys that are no stronger than itself and can only
    // list or revoke keys of its own merchant; the secret is shown once, as with the operator route.
    v1.get("/keys", { config: { scope: "read" } }, async (req) => ({ data: await listKeys(pool, mid(req)) }));
    v1.post("/keys", { config: { scope: "write" } }, async (req, reply) => {
      const b = KeyBody.parse(req.body);
      const id = req.identity!;
      if (b.scopes.some((s) => !id.scopes.includes(s))) throw new ApiError(403, "insufficient_scope", "a key cannot create a key with scopes it does not have");
      const k = await createKey(pool, id.merchantId, {
        scopes: b.scopes,
        ratePerSec: Math.min(b.rate_per_sec ?? id.ratePerSec, id.ratePerSec),
        burst: Math.min(b.burst ?? id.burst, id.burst),
        label: b.label,
      });
      return reply.code(201).send({ ...k, note: "the key is shown once; only its prefix and SHA-256 digest are stored" });
    });
    v1.post<{ Params: { id: string } }>("/keys/:id/revoke", { config: { scope: "write" } }, async (req) => {
      const own = await pool.query("SELECT 1 FROM api_keys WHERE id = $1 AND merchant_id = $2", [Id.parse(req.params.id), mid(req)]);
      if (!own.rows[0]) throw notFound("api key");
      await revokeKey(pool, req.params.id);
      return { revoked: true };
    });

    // Payments and refunds
    v1.post("/payments", { config: { scope: "write" } }, async (req, reply) => {
      const c = ctx(req);
      return send(reply, await createPayment(d, c, PaymentBody.parse(req.body)));
    });
    v1.get<{ Querystring: { limit?: string; status?: string } }>("/payments", { config: { scope: "read" } }, async (req) => {
      const limit = Limit.parse(req.query.limit);
      const status = req.query.status ? z.enum(["pending", "succeeded", "failed"]).parse(req.query.status) : null;
      const r = await pool.query<PaymentRow>(
        "SELECT * FROM payments WHERE merchant_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC, id LIMIT $3",
        [mid(req), status, limit],
      );
      return { data: r.rows.map(paymentJson) };
    });
    v1.get<{ Params: { id: string } }>("/payments/:id", { config: { scope: "read" } }, async (req) => {
      const p = (await pool.query<PaymentRow>("SELECT * FROM payments WHERE id = $1 AND merchant_id = $2", [req.params.id, mid(req)])).rows[0];
      if (!p) throw notFound("payment");
      const refunds = (await pool.query<RefundRow>("SELECT * FROM refunds WHERE payment_id = $1 ORDER BY created_at", [p.id])).rows;
      return { ...paymentJson(p), refunds: refunds.map(refundJson), ledger_entries: await entriesFor(pool, { paymentId: p.id }) };
    });
    v1.post<{ Params: { id: string } }>("/payments/:id/refunds", { config: { scope: "refund" } }, async (req, reply) => {
      const c = ctx(req);
      return send(reply, await createRefund(d, c, Id.parse(req.params.id), RefundBody.parse(req.body ?? {})));
    });
    v1.get("/balance", { config: { scope: "read" } }, async (req) => {
      const accts = (await pool.query<AccountRow>("SELECT * FROM accounts WHERE merchant_id = $1 AND kind = 'merchant' ORDER BY currency", [mid(req)])).rows;
      const pend = await pool.query("SELECT currency, sum(amount_minor)::text AS s FROM payments WHERE merchant_id = $1 AND status = 'pending' GROUP BY currency", [mid(req)]);
      const pending = Object.fromEntries(pend.rows.map((r) => [r.currency, Number(r.s)]));
      return {
        object: "balance",
        balances: accts.map((a) => ({ ...accountJson(a), incoming_pending_minor: pending[a.currency] ?? 0 })),
      };
    });

    // Webhooks and events (Knock)
    v1.post("/webhook_endpoints", { config: { scope: "write" } }, async (req, reply) => {
      const b = EndpointBody.parse(req.body);
      const ep = await hooks.createEndpoint(
        pool,
        mid(req),
        { url: b.url, maxAttempts: b.max_attempts, backoffBaseMs: b.backoff_base_ms, backoffCapMs: b.backoff_cap_ms, timeoutMs: b.timeout_ms, description: b.description },
        config.webhookAllowPrivate,
      );
      return reply.code(201).send(ep);
    });
    v1.get("/webhook_endpoints", { config: { scope: "read" } }, async (req) => ({ data: await hooks.listEndpoints(pool, mid(req)) }));
    v1.post<{ Params: { id: string } }>("/webhook_endpoints/:id/replay_dead", { config: { scope: "write" } }, async (req) => ({
      replayed: await hooks.replayDeadForEndpoint(pool, mid(req), req.params.id),
    }));
    v1.get<{ Querystring: { limit?: string } }>("/events", { config: { scope: "read" } }, async (req) => ({ data: await hooks.listEvents(pool, mid(req), Limit.parse(req.query.limit)) }));
    v1.get<{ Params: { id: string } }>("/events/:id", { config: { scope: "read" } }, async (req) => hooks.getEvent(pool, mid(req), req.params.id));
    v1.post<{ Params: { id: string } }>("/events/:id/replay", { config: { scope: "write" } }, async (req) => hooks.replayEvent(pool, mid(req), req.params.id));
  }, { prefix: "/v1" });

  // ------------------------------------------------------------------------------------------
  // Operator API for the console

  app.register(async (admin) => {
    admin.addHook("preHandler", async (req) => {
      const h = req.headers.authorization;
      const token = h?.startsWith("Bearer ") ? h.slice(7) : "";
      if (!config.adminToken || !constantTimeEqual(token, config.adminToken)) throw new ApiError(401, "unauthenticated", "operator token required");
    });

    admin.post("/merchants", async (req, reply) => {
      const b = MerchantBody.parse(req.body);
      const r = await pool.query("INSERT INTO merchants (id, name, daily_quota) VALUES ($1, $2, $3) RETURNING *", [newMerchantId(), b.name, b.daily_quota ?? 100_000]);
      return reply.code(201).send(r.rows[0]);
    });
    admin.get("/merchants", async () => {
      const r = await pool.query(
        `SELECT m.*, (SELECT count(*) FROM payments p WHERE p.merchant_id = m.id)::int AS payments,
                (SELECT count(*) FROM api_keys k WHERE k.merchant_id = m.id AND k.revoked_at IS NULL)::int AS active_keys,
                coalesce((SELECT used FROM quota_counters q WHERE q.merchant_id = m.id AND q.period = (now() AT TIME ZONE 'utc')::date), 0) AS quota_used_today
           FROM merchants m ORDER BY m.created_at`,
      );
      return { data: r.rows };
    });
    admin.post<{ Params: { id: string } }>("/merchants/:id/keys", async (req, reply) => {
      const b = KeyBody.parse(req.body);
      const k = await createKey(pool, req.params.id, { scopes: b.scopes, ratePerSec: b.rate_per_sec, burst: b.burst, label: b.label });
      return reply.code(201).send({ ...k, note: "the key is shown once; only its prefix and SHA-256 digest are stored" });
    });
    admin.get<{ Querystring: { merchant_id?: string } }>("/keys", async (req) => ({ data: await listKeys(pool, req.query.merchant_id) }));
    admin.post<{ Params: { id: string } }>("/keys/:id/revoke", async (req) => {
      await revokeKey(pool, req.params.id);
      return { revoked: true };
    });

    admin.get("/overview", async () => {
      const [pay, ref, inv, runs, deliveries] = await Promise.all([
        pool.query("SELECT status, count(*)::int AS n, coalesce(sum(amount_minor), 0)::text AS amount FROM payments GROUP BY status"),
        pool.query("SELECT status, count(*)::int AS n FROM refunds GROUP BY status"),
        checkInvariants(pool),
        listRuns(pool, 1),
        knock.deliveryStats(pool),
      ]);
      return {
        payments: Object.fromEntries(pay.rows.map((r) => [r.status, { count: r.n, amount_minor: Number(r.amount) }])),
        refunds: Object.fromEntries(ref.rows.map((r) => [r.status, r.n])),
        invariants: inv,
        deliveries,
        last_reconciliation: runs[0] ?? null,
      };
    });
    admin.get<{ Querystring: { merchant_id?: string; status?: string; limit?: string } }>("/payments", async (req) => {
      const r = await pool.query(
        `SELECT p.*, m.name AS merchant_name,
                (SELECT coalesce(sum(amount_minor), 0) FROM refunds r WHERE r.payment_id = p.id AND r.status = 'succeeded')::text AS refunded_minor
           FROM payments p JOIN merchants m ON m.id = p.merchant_id
          WHERE ($1::text IS NULL OR p.merchant_id = $1) AND ($2::text IS NULL OR p.status = $2)
          ORDER BY p.created_at DESC, p.id LIMIT $3`,
        [req.query.merchant_id || null, req.query.status || null, Limit.parse(req.query.limit)],
      );
      return { data: r.rows.map((p) => ({ ...paymentJson(p), merchant_id: p.merchant_id, merchant_name: p.merchant_name, refunded_minor: Number(p.refunded_minor) })) };
    });
    admin.get<{ Params: { id: string } }>("/payments/:id", async (req) => {
      const p = (await pool.query("SELECT p.*, m.name AS merchant_name FROM payments p JOIN merchants m ON m.id = p.merchant_id WHERE p.id = $1", [req.params.id])).rows[0];
      if (!p) throw notFound("payment");
      const refunds = (await pool.query<RefundRow>("SELECT * FROM refunds WHERE payment_id = $1 ORDER BY created_at", [p.id])).rows;
      const objectIds = [p.id, ...refunds.map((r) => r.id)];
      const evs = await pool.query("SELECT * FROM knock_events WHERE id = ANY(SELECT 'evt_' || x || '_' || s FROM unnest($1::text[]) x, unnest(ARRAY['payment_succeeded','payment_failed','refund_succeeded','refund_failed']) s) ORDER BY created_at", [objectIds]);
      const events = [];
      for (const e of evs.rows) {
        events.push({ ...hooks.eventJson({ id: e.id, type: e.type, body: e.body, createdAt: e.created_at }), deliveries: (await knock.listDeliveries(pool, { eventId: e.id, limit: 50 })).map(hooks.deliveryJson) });
      }
      return { ...paymentJson(p), merchant_id: p.merchant_id, merchant_name: p.merchant_name, refunds: refunds.map(refundJson), ledger_entries: await entriesFor(pool, { paymentId: p.id }), events };
    });
    admin.get<{ Querystring: { state?: string; limit?: string } }>("/deliveries", async (req) => {
      const state = req.query.state ? z.enum(["pending", "delivering", "retrying", "delivered", "dead", "cancelled"]).parse(req.query.state) : undefined;
      return { data: (await knock.listDeliveries(pool, { state, limit: Limit.parse(req.query.limit) })).map(hooks.deliveryJson), stats: await knock.deliveryStats(pool) };
    });
    admin.get<{ Params: { id: string } }>("/deliveries/:id", async (req) => {
      const dl = await knock.getDelivery(pool, req.params.id);
      if (!dl) throw notFound("delivery");
      return { ...hooks.deliveryJson(dl), attempt_log: dl.attemptLog };
    });
    admin.post<{ Params: { id: string } }>("/deliveries/:id/replay", async (req) => {
      try {
        return await knock.replayDelivery(pool, req.params.id);
      } catch (e) {
        if ((e as { code?: string }).code === "INVALID_STATE") throw new ApiError(409, "delivery_in_flight", (e as Error).message);
        if ((e as { code?: string }).code === "NOT_FOUND") throw notFound("delivery");
        throw e;
      }
    });
    admin.post("/reconciliations", async (req, reply) => {
      const b = z.object({ grace_ms: z.number().int().min(0).max(3_600_000).optional() }).strict().parse(req.body ?? {});
      return reply.code(201).send(await reconcile(pool, bank, { graceMs: b.grace_ms }));
    });
    admin.get("/reconciliations", async () => ({ data: await listRuns(pool, 50) }));
    admin.get<{ Params: { id: string } }>("/reconciliations/:id", async (req) => {
      const r = await getRun(pool, z.string().regex(/^\d+$/).parse(req.params.id));
      if (!r) throw notFound("reconciliation run");
      return r;
    });
    admin.get<{ Querystring: { settled?: string } }>("/invariants", async (req) => checkInvariants(pool, { settled: req.query.settled === "1" }));
    admin.get("/metrics", async () => ({ routes: metrics.snapshot(), deliveries: await knock.deliveryStats(pool), pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } }));
  }, { prefix: "/admin" });

  app.get("/healthz", async () => {
    await pool.query("SELECT 1");
    return { ok: true };
  });

  // ------------------------------------------------------------------------------------------
  // Landing page and console (static, built by Vite)

  if (config.webDir && existsSync(config.webDir)) {
    app.register(fastifyStatic, { root: config.webDir, index: ["index.html"], redirect: true });
  }

  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: "not_found", message: `no route for ${req.method} ${req.url.split("?")[0]}`, request_id: req.id } }));
  app.setErrorHandler((err, req, reply) => {
    const send = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
      reply.code(status).send({ error: { code, message, ...extra, request_id: req.id } });
    if (err instanceof ApiError) return send(err.status, err.code, err.message, err.extra);
    if (err instanceof z.ZodError) return send(400, "validation_error", err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return send(e.statusCode, "bad_request", e.message);
    req.log.error({ err }, "unhandled error");
    return send(500, "internal", "internal error; the request id is in the logs");
  });
  return app;
}
