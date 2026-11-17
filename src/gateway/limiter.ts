/**
 * Rate limits and quotas as atomic Postgres statements, so they hold across any number of API processes.
 * The token bucket is Portico's single statement (22_Credence, src/portico/limiter.ts): ON CONFLICT DO UPDATE
 * takes the row lock, and under READ COMMITTED a waiting updater re-evaluates the WHERE against the
 * committed row, so N concurrent callers can never spend more tokens than exist.
 */
import type { Queryable } from "@backbeat/core";

const BUCKET_SQL = `
INSERT INTO rate_buckets AS b (bucket, tokens, updated_at)
VALUES ($1, $2::float8 - 1, clock_timestamp())
ON CONFLICT (bucket) DO UPDATE
  SET tokens = LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM clock_timestamp() - b.updated_at)::float8 * $3::float8) - 1,
      updated_at = clock_timestamp()
  WHERE LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM clock_timestamp() - b.updated_at)::float8 * $3::float8) >= 1
RETURNING tokens`;

export async function takeToken(db: Queryable, bucket: string, burst: number, ratePerSec: number): Promise<{ allowed: boolean; remaining: number }> {
  const r = await db.query<{ tokens: number }>(BUCKET_SQL, [bucket, burst, ratePerSec]);
  if (!r.rows[0]) return { allowed: false, remaining: 0 };
  return { allowed: true, remaining: Math.floor(r.rows[0].tokens) };
}

/** Daily per-merchant quota (UTC day): increments only while used < limit, in one statement. */
export async function admitQuota(db: Queryable, merchantId: string, limit: number): Promise<{ allowed: boolean; used: number }> {
  if (limit <= 0) return { allowed: false, used: 0 };
  const r = await db.query<{ used: number }>(
    `INSERT INTO quota_counters AS q (merchant_id, period, used) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
     ON CONFLICT (merchant_id, period) DO UPDATE SET used = q.used + 1 WHERE q.used < $2
     RETURNING used`,
    [merchantId, limit],
  );
  if (!r.rows[0]) return { allowed: false, used: limit };
  return { allowed: true, used: r.rows[0].used };
}

export function secondsUntilUtcMidnight(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}
