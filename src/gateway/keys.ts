/**
 * API keys (G6, INV-8). Design from 22_Credence: `prk_<12-char prefix>_<43-char secret>`; the database keeps
 * only the prefix and SHA-256(secret); lookup is by prefix, then a constant-time digest compare that runs
 * even for an unknown prefix; revocation and scopes are read on every request (no cache), so a revoke
 * takes effect on the very next request.
 */
import crypto from "node:crypto";
import type { Queryable } from "@backbeat/core";
import { ApiError, notFound } from "../errors.js";
import { newId, randomAlnum } from "../ids.js";

export const SCOPES = ["read", "write", "refund"] as const;
export type Scope = (typeof SCOPES)[number];
export const API_KEY_RE = /^prk_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

export const sha256 = (s: string): Buffer => crypto.createHash("sha256").update(s).digest();

const compareKey = crypto.randomBytes(32);
/** Constant-time equality over fixed-length HMACs, so length never short-circuits (22_Credence INV-6). */
export function constantTimeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const ha = crypto.createHmac("sha256", compareKey).update(a).digest();
  const hb = crypto.createHmac("sha256", compareKey).update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export type KeyIdentity = { keyId: string; merchantId: string; scopes: Scope[]; ratePerSec: number; burst: number; dailyQuota: number };

export async function createKey(
  db: Queryable,
  merchantId: string,
  opts: { scopes: Scope[]; ratePerSec?: number; burst?: number; label?: string },
): Promise<{ id: string; key: string; prefix: string; scopes: Scope[] }> {
  const m = await db.query("SELECT 1 FROM merchants WHERE id = $1", [merchantId]);
  if (!m.rows[0]) throw notFound("merchant");
  const prefix = randomAlnum(12);
  const secret = crypto.randomBytes(32).toString("base64url"); // 256 bits, 43 chars
  const id = newId("key", 16);
  await db.query(
    "INSERT INTO api_keys (id, merchant_id, key_prefix, key_hash, scopes, rate_per_sec, burst, label) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [id, merchantId, prefix, sha256(secret), opts.scopes, opts.ratePerSec ?? 50, opts.burst ?? 100, opts.label ?? null],
  );
  return { id, key: `prk_${prefix}_${secret}`, prefix, scopes: opts.scopes };
}

export async function revokeKey(db: Queryable, keyId: string): Promise<void> {
  const r = await db.query("UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1", [keyId]);
  if (r.rowCount === 0) throw notFound("api key");
}

const DUMMY = sha256("rail-dummy-key-digest");
const lastTouched = new Map<string, number>();

/** Returns the key's identity, or throws 401. Never says which part was wrong. */
export async function authenticate(db: Queryable, header: string | undefined): Promise<KeyIdentity> {
  const raw = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  const m = raw ? API_KEY_RE.exec(raw) : null;
  if (!m) throw new ApiError(401, "unauthenticated", "a valid API key is required (Authorization: Bearer prk_...)");
  const r = await db.query(
    `SELECT k.id, k.merchant_id, k.key_hash, k.scopes, k.revoked_at, k.rate_per_sec, k.burst, mm.daily_quota
       FROM api_keys k JOIN merchants mm ON mm.id = k.merchant_id WHERE k.key_prefix = $1`,
    [m[1]],
  );
  const k = r.rows[0];
  const match = constantTimeEqual(sha256(m[2]!), k?.key_hash ?? DUMMY); // always compare, even for an unknown prefix
  if (!k || !match || k.revoked_at) throw new ApiError(401, "unauthenticated", "a valid API key is required (Authorization: Bearer prk_...)");
  // last_used_at is advisory: write it at most every 10 s per key, off the request path.
  const now = Date.now();
  if ((lastTouched.get(k.id) ?? 0) < now - 10_000) {
    lastTouched.set(k.id, now);
    void db.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [k.id]).catch(() => undefined);
  }
  return { keyId: k.id, merchantId: k.merchant_id, scopes: k.scopes, ratePerSec: k.rate_per_sec, burst: k.burst, dailyQuota: k.daily_quota };
}

export async function listKeys(db: Queryable, merchantId?: string) {
  const r = await db.query(
    `SELECT id, merchant_id, key_prefix, scopes, rate_per_sec, burst, label, revoked_at, last_used_at, created_at
       FROM api_keys WHERE ($1::text IS NULL OR merchant_id = $1) ORDER BY created_at DESC LIMIT 200`,
    [merchantId ?? null],
  );
  return r.rows;
}
