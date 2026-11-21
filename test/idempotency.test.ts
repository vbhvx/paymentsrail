// G1 / INV-1: idempotency keys.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalJson, requestHash } from "../src/idempotency.js";
import { count, harness, type Harness } from "./helpers.js";

let h: Harness;
let m: { id: string; key: string };
let src: string;

beforeAll(async () => {
  h = await harness({ idemLockTtlMs: 1500 });
  m = await h.merchant();
  src = await h.account(m.key, { topup: 1_000_000 });
});
afterAll(async () => {
  await h.assertInvariants();
  await h.close();
});

describe("idempotency (G1, INV-1)", () => {
  it("hashes bodies canonically (key order does not matter)", () => {
    expect(canonicalJson({ b: 2, a: { d: 1, c: [3, { y: 1, x: 2 }] } })).toBe('{"a":{"c":[3,{"x":2,"y":1}],"d":1},"b":2}');
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
  });

  it("50 identical requests in parallel make 1 payment and 1 ledger transaction", async () => {
    const body = { amount_minor: 1250, currency: "USD", source_account: src, description: "50 duplicates" };
    const res = await Promise.all(Array.from({ length: 50 }, () => h.call("POST", "/v1/payments", { key: m.key, idem: "dup-50", body })));
    const statuses = res.map((r) => r.status);
    // Every response is either the result (201, original or replayed) or 409 "still in flight". Never a 2nd charge.
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    const ids = new Set(res.filter((r) => r.status === 201).map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const pid = [...ids][0];
    expect(await count(h.pool, "SELECT count(*) AS n FROM payments WHERE description = '50 duplicates'")).toBe(1);
    expect(await count(h.pool, "SELECT count(*) AS n FROM ledger_transactions WHERE payment_id = $1", [pid])).toBe(1);
    expect(await count(h.pool, "SELECT count(*) AS n FROM bank.transfers WHERE ref = (SELECT bank_ref FROM payments WHERE id = $1)", [pid])).toBe(1);
    // After the dust settles, the key replays the same response.
    const again = await h.call("POST", "/v1/payments", { key: m.key, idem: "dup-50", body });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(pid);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
  });

  it("replays the same response for the same key and body, with key order ignored", async () => {
    const a = await h.call("POST", "/v1/payments", { key: m.key, idem: "same-1", body: { amount_minor: 300, currency: "USD", source_account: src } });
    const b = await h.call("POST", "/v1/payments", { key: m.key, idem: "same-1", body: { source_account: src, currency: "USD", amount_minor: 300 } });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body).toEqual(a.body);
  });

  it("rejects the same key with a different body (422), and changes nothing", async () => {
    await h.call("POST", "/v1/payments", { key: m.key, idem: "diff-1", body: { amount_minor: 100, currency: "USD", source_account: src } });
    const before = await count(h.pool, "SELECT count(*) AS n FROM payments");
    const r = await h.call("POST", "/v1/payments", { key: m.key, idem: "diff-1", body: { amount_minor: 999, currency: "USD", source_account: src } });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("idempotency_key_reused");
    expect(await count(h.pool, "SELECT count(*) AS n FROM payments")).toBe(before);
  });

  it("rejects the same key on a different endpoint", async () => {
    await h.call("POST", "/v1/payments", { key: m.key, idem: "ep-1", body: { amount_minor: 100, currency: "USD", source_account: src } });
    const r = await h.call("POST", `/v1/accounts/${src}/topups`, { key: m.key, idem: "ep-1", body: { amount_minor: 100, currency: "USD", source_account: src } });
    expect([400, 422]).toContain(r.status);
  });

  it("keys are per merchant: another merchant may use the same key", async () => {
    const m2 = await h.merchant("Other");
    const src2 = await h.account(m2.key, { topup: 10_000 });
    const a = await h.pay(m.key, src, 111, "shared-key");
    const b = await h.pay(m2.key, src2, 111, "shared-key");
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it("returns 409 while the twin is in flight (bank slow), then the result", async () => {
    await h.setBankFault("slow", { delay_ms: 800 });
    try {
      const first = h.pay(m.key, src, 222, "inflight-1");
      await new Promise((r) => setTimeout(r, 200));
      const twin = await h.pay(m.key, src, 222, "inflight-1");
      expect(twin.status).toBe(409);
      expect(twin.body.error.code).toBe("request_in_progress");
      const done = await first;
      expect(done.status).toBe(201);
      const after = await h.pay(m.key, src, 222, "inflight-1");
      expect(after.body.id).toBe(done.body.id);
    } finally {
      await h.setBankFault("ok");
    }
  });

  it("requires an Idempotency-Key on money-moving endpoints", async () => {
    const r = await h.call("POST", "/v1/payments", { key: m.key, body: { amount_minor: 100, currency: "USD", source_account: src } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("idempotency_key_required");
  });

  it("stores deterministic rejections: a 404 replays as the same 404", async () => {
    const a = await h.pay(m.key, "acct_doesnotexist", 100, "nf-1");
    const b = await h.pay(m.key, "acct_doesnotexist", 100, "nf-1");
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(b.headers.get("idempotent-replayed")).toBe("true");
  });

  it("a key abandoned before any work (owner died) is taken over after the lock TTL", async () => {
    await h.pool.query(
      "INSERT INTO idempotency_keys (merchant_id, key, request_method, request_path, request_hash, state, locked_at) VALUES ($1, 'orphan-1', 'POST', '/v1/payments', $2, 'in_flight', now() - interval '1 minute')",
      [m.id, requestHash({ amount_minor: 444, currency: "USD", source_account: src })],
    );
    const r = await h.pay(m.key, src, 444, "orphan-1");
    expect(r.status).toBe(201);
    expect(await count(h.pool, "SELECT count(*) AS n FROM payments WHERE amount_minor = 444")).toBe(1);
  });
});
