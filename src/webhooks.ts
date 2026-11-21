/**
 * Webhooks are Knock (`@backbeat/knock`, from 27_Backbeat), used as a library:
 *  - `emit` writes the event and one delivery job per matching endpoint inside the caller's transaction,
 *    so it is the transactional outbox (INV-5);
 *  - Knock's delivery handler signs `"<t>.<raw body>"` with HMAC-SHA256, retries with backoff and jitter on
 *    Backbeat's job queue, and dead-letters at the endpoint's limit (INV-6);
 *  - replay re-enqueues the same event id and byte-identical body.
 *
 * Knock has no notion of a tenant. The rail adds one without changing Knock: every endpoint a merchant
 * registers gets the event-type filter "<merchant_id>.*", and every event is emitted as
 * "<merchant_id>.<type>", so Knock's own filter routes each merchant's events to that merchant's endpoints only.
 */
import { withTx, type Pool, type PoolClient, type Queryable } from "@backbeat/core";
import * as knock from "@backbeat/knock";
import { ApiError, notFound } from "./errors.js";

export type RailEventType = "payment.succeeded" | "payment.failed" | "refund.succeeded" | "refund.failed";

export const eventTypeFor = (merchantId: string, type: RailEventType): string => `${merchantId}.${type}`;
/** Stable, deterministic id: emitting twice for the same object and type returns the same event. */
export const eventIdFor = (objectId: string, type: RailEventType): string => `evt_${objectId}_${type.replace(".", "_")}`;

export async function emitRailEvent(tx: PoolClient, merchantId: string, type: RailEventType, objectId: string, data: unknown): Promise<string> {
  const ev = await knock.emit(tx, { id: eventIdFor(objectId, type), type: eventTypeFor(merchantId, type), data });
  return ev.id;
}

export type EndpointInput = { url: string; maxAttempts?: number; backoffBaseMs?: number; backoffCapMs?: number; timeoutMs?: number; description?: string };

export async function createEndpoint(pool: Pool, merchantId: string, input: EndpointInput, allowPrivate: boolean) {
  return withTx(pool, async (tx) => {
    let ep;
    try {
      ep = await knock.createEndpoint(tx, {
        url: input.url,
        eventTypes: [`${merchantId}.*`],
        maxAttempts: input.maxAttempts,
        timeoutMs: input.timeoutMs,
        backoff: input.backoffBaseMs || input.backoffCapMs ? { baseMs: input.backoffBaseMs ?? 5000, capMs: input.backoffCapMs ?? 3_600_000 } : undefined,
        description: input.description,
        allowPrivate,
      });
    } catch (e) {
      if ((e as { code?: string }).code === "VALIDATION") throw new ApiError(400, "validation_error", (e as Error).message);
      throw e;
    }
    await tx.query("INSERT INTO webhook_endpoints (id, merchant_id) VALUES ($1, $2)", [ep.id, merchantId]);
    return endpointJson(ep, ep.secret);
  });
}

function endpointJson(ep: knock.Endpoint, secret?: string) {
  return {
    id: ep.id,
    object: "webhook_endpoint",
    url: ep.url,
    enabled: ep.enabled,
    max_attempts: ep.maxAttempts,
    timeout_ms: ep.timeoutMs,
    backoff: ep.backoff,
    created_at: ep.createdAt,
    ...(secret ? { secret, secret_note: "shown once; store it to verify signatures" } : {}),
  };
}

export async function listEndpoints(db: Queryable, merchantId: string) {
  const owned = new Set((await db.query("SELECT id FROM webhook_endpoints WHERE merchant_id = $1", [merchantId])).rows.map((r) => r.id as string));
  return (await knock.listEndpoints(db)).filter((e) => owned.has(e.id)).map((e) => endpointJson(e));
}

async function assertEndpointOwner(db: Queryable, merchantId: string, endpointId: string): Promise<void> {
  const r = await db.query("SELECT 1 FROM webhook_endpoints WHERE id = $1 AND merchant_id = $2", [endpointId, merchantId]);
  if (!r.rows[0]) throw notFound("webhook endpoint");
}

export async function replayDeadForEndpoint(pool: Pool, merchantId: string, endpointId: string): Promise<number> {
  await assertEndpointOwner(pool, merchantId, endpointId);
  return knock.replayDead(pool, endpointId);
}

const ownsEvent = (merchantId: string, type: string) => type.startsWith(`${merchantId}.`);

export function eventJson(e: knock.KnockEvent, merchantId?: string) {
  const body = JSON.parse(e.body) as { type: string; data: unknown };
  return {
    id: e.id,
    object: "event",
    type: merchantId ? body.type.slice(merchantId.length + 1) : body.type,
    created_at: e.createdAt,
    data: body.data,
  };
}

export async function listEvents(db: Queryable, merchantId: string, limit = 50) {
  const r = await db.query(
    "SELECT * FROM knock_events WHERE left(type, length($1)) = $1 ORDER BY created_at DESC, id LIMIT $2",
    [`${merchantId}.`, Math.min(Math.max(limit, 1), 200)],
  );
  return r.rows.map((x) => eventJson({ id: x.id, type: x.type, body: x.body, createdAt: x.created_at }, merchantId));
}

export async function getEvent(db: Queryable, merchantId: string, eventId: string) {
  const ev = await knock.getEvent(db, eventId);
  if (!ev || !ownsEvent(merchantId, ev.type)) throw notFound("event");
  return { ...eventJson(ev, merchantId), deliveries: ev.deliveries.map(deliveryJson) };
}

export async function replayEvent(pool: Pool, merchantId: string, eventId: string) {
  const ev = await knock.getEvent(pool, eventId);
  if (!ev || !ownsEvent(merchantId, ev.type)) throw notFound("event");
  return knock.replayEvent(pool, eventId);
}

export function deliveryJson(d: knock.Delivery) {
  return {
    id: d.id,
    event_id: d.eventId,
    event_type: d.eventType,
    endpoint_id: d.endpointId,
    endpoint_url: d.endpointUrl,
    state: d.state,
    attempts: d.attempts,
    max_attempts: d.maxAttempts,
    next_attempt_at: d.nextAttemptAt,
    last_error: d.lastError,
    replays: d.replays,
    created_at: d.createdAt,
  };
}
