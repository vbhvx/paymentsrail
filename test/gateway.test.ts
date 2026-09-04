// G6 / INV-8: hashed, scoped, revocable keys; rate limits and quotas under parallel clients; tenant isolation.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { harness, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.assertInvariants();
  await h.close();
});

describe("API keys (G6, INV-8)", () => {
  it("stores only the prefix and SHA-256 of the secret", async () => {
    const m = await h.merchant();
    const [, prefix, secret] = /^prk_([a-z0-9]{12})_(.+)$/.exec(m.key)!;
    const row = (await h.pool.query("SELECT * FROM api_keys WHERE key_prefix = $1", [prefix])).rows[0];
    expect(Buffer.compare(row.key_hash, createHash("sha256").update(secret!).digest())).toBe(0);
    const dump = JSON.stringify((await h.pool.query("SELECT row_to_json(k)::text AS j FROM api_keys k")).rows);
    expect(dump).not.toContain(secret);
  });

  it("rejects missing, malformed, unknown and wrong-secret keys with the same 401", async () => {
    const m = await h.merchant();
    const [, prefix] = /^prk_([a-z0-9]{12})_/.exec(m.key)!;
    const wrong = `prk_${prefix}_${"A".repeat(43)}`;
    const unknown = `prk_${"z".repeat(12)}_${"A".repeat(43)}`;
    for (const key of [undefined, "nope", unknown, wrong]) {
      const r = await h.call("GET", "/v1/balance", { key });
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe("unauthenticated");
    }
  });

  it("enforces scopes", async () => {
    const m = await h.merchant("Scoped", { scopes: ["read"] });
    expect((await h.call("GET", "/v1/payments", { key: m.key })).status).toBe(200);
    const w = await h.call("POST", "/v1/accounts", { key: m.key, body: { name: "x", currency: "USD" } });
    expect(w.status).toBe(403);
    expect(w.body.error.code).toBe("insufficient_scope");
  });

  it("a revoked key fails on the very next request, including while requests are in flight", async () => {
    const m = await h.merchant();
    const inflight = Array.from({ length: 50 }, () => h.call("GET", "/v1/payments", { key: m.key }));
    const rv = await h.call("POST", `/admin/keys/${m.keyId}/revoke`, { admin: true });
    expect(rv.status).toBe(200);
    const during = await Promise.all(inflight);
    expect(during.every((r) => r.status === 200 || r.status === 401)).toBe(true);
    const after = await Promise.all(Array.from({ length: 20 }, () => h.call("GET", "/v1/payments", { key: m.key })));
    expect(after.every((r) => r.status === 401)).toBe(true);
  });

  it("the admin API needs the operator token", async () => {
    expect((await h.call("GET", "/admin/overview")).status).toBe(401);
    expect((await h.call("GET", "/admin/overview", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await h.call("GET", "/admin/overview", { admin: true })).status).toBe(200);
  });
});

describe("rate limits and quotas under parallel clients (G6)", () => {
  it("token bucket: 200 parallel requests on one key admit at most burst + rate * elapsed", async () => {
    const m = await h.merchant("Limited", { burst: 20, rate_per_sec: 2 });
    const t0 = Date.now();
    const res = await Promise.all(Array.from({ length: 200 }, () => h.call("GET", "/v1/balance", { key: m.key })));
    const elapsed = (Date.now() - t0) / 1000;
    const ok = res.filter((r) => r.status === 200).length;
    const limited = res.filter((r) => r.status === 429 && r.body.error.code === "rate_limited").length;
    expect(ok + limited).toBe(200);
    expect(ok).toBeGreaterThanOrEqual(20);
    expect(ok).toBeLessThanOrEqual(20 + Math.ceil(2 * elapsed));
    expect(res.find((r) => r.status === 429)!.headers.get("retry-after")).toBeTruthy();
  });

  it("daily quota: 200 parallel requests against a quota of 30 admit exactly 30", async () => {
    const m = await h.merchant("Quota", { daily_quota: 30 });
    const res = await Promise.all(Array.from({ length: 200 }, () => h.call("GET", "/v1/balance", { key: m.key })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(30);
    expect(res.filter((r) => r.status === 429 && r.body.error.code === "quota_exceeded")).toHaveLength(170);
  });

  it("the quota is per merchant across all its keys", async () => {
    const m = await h.merchant("Quota2", { daily_quota: 10 });
    const k2 = (await h.call("POST", `/admin/merchants/${m.id}/keys`, { admin: true, body: { scopes: ["read"] } })).body.key;
    const res = await Promise.all(Array.from({ length: 40 }, (_, i) => h.call("GET", "/v1/balance", { key: i % 2 ? m.key : k2 })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(10);
  });
});

describe("tenant isolation", () => {
  it("one merchant cannot read, pay from, refund or replay another's objects", async () => {
    const a = await h.merchant("A");
    const b = await h.merchant("B");
    const srcA = await h.account(a.key, { topup: 10_000 });
    const p = (await h.pay(a.key, srcA, 500, "iso-1")).body;
    expect((await h.call("GET", `/v1/payments/${p.id}`, { key: b.key })).status).toBe(404);
    expect((await h.call("GET", `/v1/accounts/${srcA}`, { key: b.key })).status).toBe(404);
    expect((await h.pay(b.key, srcA, 100, "iso-2")).status).toBe(404);
    expect((await h.call("POST", `/v1/accounts/${srcA}/topups`, { key: b.key, idem: "iso-3", body: { amount_minor: 1 } })).status).toBe(404);
    expect((await h.call("POST", `/v1/payments/${p.id}/refunds`, { key: b.key, idem: "iso-4", body: {} })).status).toBe(404);
    const evId = `evt_${p.id}_payment_succeeded`;
    expect((await h.call("GET", `/v1/events/${evId}`, { key: a.key })).status).toBe(200);
    expect((await h.call("GET", `/v1/events/${evId}`, { key: b.key })).status).toBe(404);
    expect((await h.call("POST", `/v1/events/${evId}/replay`, { key: b.key })).status).toBe(404);
    expect((await h.call("GET", "/v1/events", { key: b.key })).body.data).toEqual([]);
    expect((await h.call("GET", "/v1/payments", { key: b.key })).body.data).toEqual([]);
  });
});
