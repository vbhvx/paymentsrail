/**
 * Idempotency keys (G1, INV-1).
 *
 *   begin ──insert wins──► owner ──► (work) ──► complete(tx)  : stored response, replayed forever after
 *     │                              └────────► release(tx)    : retryable failure, key freed
 *     ├─ row exists, different request ───────► 422 idempotency_key_reused
 *     ├─ row completed ───────────────────────► replay the stored status and body
 *     ├─ row in flight, lock fresh ───────────► 409 request_in_progress
 *     └─ row in flight, lock stale (owner died)
 *            ├─ no resource yet ──► take over as owner
 *            └─ resource exists ──► resume: resolve that payment/refund with the bank, then complete
 *
 * The key row is inserted in its own committed statement, so a twin request sees it at once. Completion
 * happens inside the same transaction that finalises the payment, so "money moved" and "response stored"
 * can never disagree.
 */
import { createHash } from "node:crypto";
import type { Pool, Queryable } from "@backbeat/core";
import { ApiError } from "./errors.js";

export type ResourceType = "payment" | "refund" | "topup";

export type IdemRequest = { merchantId: string; key: string; method: string; path: string; body: unknown };

export type BeginResult =
  | { kind: "owner" }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "resume"; resourceType: ResourceType; resourceId: string };

/** JSON with sorted keys, so {"a":1,"b":2} and {"b":2,"a":1} hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export const requestHash = (body: unknown): string => createHash("sha256").update(canonicalJson(body)).digest("hex");

export function validateKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0) throw new ApiError(400, "idempotency_key_required", "this endpoint requires an Idempotency-Key header");
  if (key.length > 255 || !/^[\x21-\x7e]+$/.test(key)) throw new ApiError(400, "idempotency_key_invalid", "Idempotency-Key must be 1-255 printable ASCII characters");
  return key;
}

export async function begin(pool: Pool, req: IdemRequest, lockTtlMs: number): Promise<BeginResult> {
  const hash = requestHash(req.body);
  for (let i = 0; i < 3; i++) {
    const ins = await pool.query(
      `INSERT INTO idempotency_keys (merchant_id, key, request_method, request_path, request_hash, state)
       VALUES ($1, $2, $3, $4, $5, 'in_flight') ON CONFLICT (merchant_id, key) DO NOTHING RETURNING key`,
      [req.merchantId, req.key, req.method, req.path, hash],
    );
    if (ins.rows[0]) return { kind: "owner" };
    const r = await pool.query(
      `SELECT *, locked_at::text AS locked_at_text, locked_at < now() - make_interval(secs => $3::float8 / 1000) AS stale
         FROM idempotency_keys WHERE merchant_id = $1 AND key = $2`,
      [req.merchantId, req.key, lockTtlMs],
    );
    const row = r.rows[0];
    if (!row) continue; // released between our insert and select: try again
    if (row.request_hash !== hash || row.request_method !== req.method || row.request_path !== req.path) {
      throw new ApiError(422, "idempotency_key_reused", "this Idempotency-Key was used with a different request; use a new key for a new request");
    }
    if (row.state === "completed") return { kind: "replay", status: row.response_status, body: row.response_body };
    if (!row.stale) throw new ApiError(409, "request_in_progress", "a request with this Idempotency-Key is still in progress; retry later");
    // The owner is presumed dead. Take the lock over only if nobody else has (compare-and-set on locked_at).
    const upd = await pool.query(
      `UPDATE idempotency_keys SET locked_at = now()
        WHERE merchant_id = $1 AND key = $2 AND state = 'in_flight' AND locked_at = $3::timestamptz RETURNING resource_type, resource_id`,
      // compare at full microsecond precision (a JS Date would truncate to milliseconds and never match)
      [req.merchantId, req.key, row.locked_at_text],
    );
    if (!upd.rows[0]) throw new ApiError(409, "request_in_progress", "a request with this Idempotency-Key is still in progress; retry later");
    if (upd.rows[0].resource_id) return { kind: "resume", resourceType: upd.rows[0].resource_type, resourceId: upd.rows[0].resource_id };
    return { kind: "owner" };
  }
  throw new ApiError(409, "request_in_progress", "could not acquire the Idempotency-Key; retry");
}

/** Record which payment/refund this key created (in the transaction that creates it). */
export async function attach(tx: Queryable, merchantId: string, key: string, type: ResourceType, id: string): Promise<void> {
  await tx.query("UPDATE idempotency_keys SET resource_type = $3, resource_id = $4 WHERE merchant_id = $1 AND key = $2", [merchantId, key, type, id]);
}

/** Store the final response for a key, by key. */
export async function complete(tx: Queryable, merchantId: string, key: string, status: number, body: unknown): Promise<void> {
  await tx.query(
    `UPDATE idempotency_keys SET state = 'completed', response_status = $3, response_body = $4::jsonb, completed_at = now()
      WHERE merchant_id = $1 AND key = $2 AND state = 'in_flight'`,
    [merchantId, key, status, JSON.stringify(body)],
  );
}

/** Store the final response for whichever key created this resource (used by finalize and recovery). */
export async function completeForResource(tx: Queryable, type: ResourceType, id: string, status: number, body: unknown): Promise<void> {
  await tx.query(
    `UPDATE idempotency_keys SET state = 'completed', response_status = $3, response_body = $4::jsonb, completed_at = now()
      WHERE resource_type = $1 AND resource_id = $2 AND state = 'in_flight'`,
    [type, id, status, JSON.stringify(body)],
  );
}

/** Free the key so the client can retry it (retryable failures only: nothing was charged). */
export async function releaseForResource(tx: Queryable, type: ResourceType, id: string): Promise<void> {
  await tx.query("DELETE FROM idempotency_keys WHERE resource_type = $1 AND resource_id = $2 AND state = 'in_flight'", [type, id]);
}

export async function release(db: Queryable, merchantId: string, key: string): Promise<void> {
  await db.query("DELETE FROM idempotency_keys WHERE merchant_id = $1 AND key = $2 AND state = 'in_flight'", [merchantId, key]);
}

/** Free keys whose owner died before creating anything (no resource, lock long expired). */
export async function sweepAbandoned(db: Queryable, lockTtlMs: number): Promise<number> {
  const r = await db.query(
    `DELETE FROM idempotency_keys WHERE state = 'in_flight' AND resource_id IS NULL
        AND locked_at < now() - make_interval(secs => $1::float8 / 1000)`,
    [lockTtlMs],
  );
  return r.rowCount ?? 0;
}
