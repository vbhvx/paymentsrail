// Threat-list items from docs/THREATS.md that no other file covers: hostile request ids, oversized bodies,
// webhook URLs aimed at private addresses (SSRF), and untrusted text in query strings and descriptions.
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { ADMIN, harness, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h.assertInvariants();
  await h.close();
});

describe("hostile input", () => {
  it("replaces an inbound request id that could forge or inject log lines (NFR-2)", async () => {
    const m = await h.merchant();
    for (const bad of ["x", "a b c d e f g h", "has;semicolon-0001", "forged/../path-0001", "A".repeat(129)]) {
      const r = await h.call("GET", "/v1/balance", { key: m.key, headers: { "x-request-id": bad } });
      expect(r.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{24}$/);
    }
  });

  it("refuses a body over 64 KiB without touching the database", async () => {
    const m = await h.merchant();
    const before = Number((await h.pool.query("SELECT count(*)::int AS n FROM idempotency_keys")).rows[0].n);
    const r = await h.call("POST", "/v1/accounts", { key: m.key, body: { name: "x".repeat(70_000), currency: "USD" } });
    expect(r.status).toBe(413);
    expect(Number((await h.pool.query("SELECT count(*)::int AS n FROM idempotency_keys")).rows[0].n)).toBe(before);
  });

  it("treats a SQL-looking filter value as data, never as SQL", async () => {
    const r = await h.call("GET", "/admin/payments?status=succeeded'%3B%20DROP%20TABLE%20payments%3B--", { admin: true });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([]);
    expect(Number((await h.pool.query("SELECT count(*)::int AS n FROM payments")).rows[0].n)).toBeGreaterThanOrEqual(0);
  });

  it("stores a description with markup verbatim and returns it as JSON (the console renders text, not HTML)", async () => {
    const m = await h.merchant();
    const src = await h.account(m.key, { topup: 10_000 });
    const r = await h.pay(m.key, src, 100, "sec-desc-1", { description: "<img src=x onerror=alert(1)>" });
    expect(r.status).toBe(201);
    expect(r.body.description).toBe("<img src=x onerror=alert(1)>");
    expect(r.headers.get("content-type")).toMatch(/application\/json/);
  });
});

describe("webhook endpoint URLs (SSRF)", () => {
  it("with private targets disallowed (the default outside tests), loopback, link-local, private and non-http URLs are refused", async () => {
    const strict = buildApp({ pool: h.pool, bank: h.bank, config: { adminToken: ADMIN, idemLockTtlMs: 30_000, webhookAllowPrivate: false } });
    await strict.listen({ port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${(strict.server.address() as AddressInfo).port}`;
    try {
      const m = await h.merchant();
      for (const target of ["http://127.0.0.1:9/h", "http://localhost/h", "http://169.254.169.254/latest/meta-data", "http://10.0.0.5/h", "http://192.168.1.1/h", "http://[::1]/h", "file:///etc/passwd", "ftp://example.com/h"]) {
        const res = await fetch(`${url}/v1/webhook_endpoints`, { method: "POST", headers: { authorization: `Bearer ${m.key}`, "content-type": "application/json" }, body: JSON.stringify({ url: target }) });
        expect(res.status, target).toBe(400);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("validation_error");
      }
      const ok = await fetch(`${url}/v1/webhook_endpoints`, { method: "POST", headers: { authorization: `Bearer ${m.key}`, "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com/hooks" }) });
      expect(ok.status).toBe(201);
    } finally {
      await strict.close();
    }
  });
});
