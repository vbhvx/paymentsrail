// Merchant self-service API keys (/v1/keys) and the public pages the API serves.
import { resolve } from "node:path";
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

describe("merchant API keys", () => {
  it("creates a key, shows the secret once, lists it, and the new key works", async () => {
    const m = await h.merchant();
    const c = await h.call("POST", "/v1/keys", { key: m.key, body: { scopes: ["read"], label: "ci" } });
    expect(c.status).toBe(201);
    expect(c.body.key).toMatch(/^prk_[a-z0-9]{12}_/);
    const list = await h.call("GET", "/v1/keys", { key: m.key });
    expect(list.status).toBe(200);
    const row = list.body.data.find((k: any) => k.id === c.body.id);
    expect(row).toMatchObject({ label: "ci", scopes: ["read"], revoked_at: null });
    expect(JSON.stringify(list.body)).not.toContain(c.body.key.split("_")[2]);
    expect((await h.call("GET", "/v1/balance", { key: c.body.key })).status).toBe(200);
  });

  it("refuses to mint a key with scopes the caller lacks, and a read key cannot create keys", async () => {
    const m = await h.merchant("Narrow", { scopes: ["read", "write"] });
    const up = await h.call("POST", "/v1/keys", { key: m.key, body: { scopes: ["refund"] } });
    expect(up.status).toBe(403);
    const ro = await h.call("POST", "/v1/keys", { key: m.key, body: { scopes: ["read"] } });
    const r = await h.call("POST", "/v1/keys", { key: ro.body.key, body: { scopes: ["read"] } });
    expect(r.status).toBe(403);
    expect((await h.call("POST", "/v1/keys", { body: { scopes: ["read"] } })).status).toBe(401);
  });

  it("revokes a key and it stops working on the next request", async () => {
    const m = await h.merchant();
    const c = await h.call("POST", "/v1/keys", { key: m.key, body: { scopes: ["read"] } });
    expect((await h.call("GET", "/v1/balance", { key: c.body.key })).status).toBe(200);
    const rv = await h.call("POST", `/v1/keys/${c.body.id}/revoke`, { key: m.key, body: {} });
    expect(rv.status).toBe(200);
    expect((await h.call("GET", "/v1/balance", { key: c.body.key })).status).toBe(401);
  });

  it("never lists or revokes another merchant's keys", async () => {
    const a = await h.merchant("A");
    const b = await h.merchant("B");
    const list = await h.call("GET", "/v1/keys", { key: a.key });
    expect(list.body.data.every((k: any) => k.merchant_id === a.id)).toBe(true);
    expect((await h.call("POST", `/v1/keys/${b.keyId}/revoke`, { key: a.key, body: {} })).status).toBe(404);
    expect((await h.call("GET", "/v1/balance", { key: b.key })).status).toBe(200);
  });

  it("caps the new key's rate at the caller's", async () => {
    const m = await h.merchant("Slow", { rate_per_sec: 5, burst: 10 });
    const c = await h.call("POST", "/v1/keys", { key: m.key, body: { scopes: ["read"], rate_per_sec: 9999, burst: 9999 } });
    expect(c.status).toBe(201);
    const row = (await h.call("GET", "/v1/keys", { key: m.key })).body.data.find((k: any) => k.id === c.body.id);
    expect(Number(row.rate_per_sec)).toBe(5);
    expect(row.burst).toBe(10);
  });
});

describe("public pages", () => {
  it("serves landing, explore, pricing, about, contact, docs and the console, each with a console CTA", async () => {
    const app = buildApp({ pool: h.pool, bank: h.bank, config: { adminToken: ADMIN, idemLockTtlMs: 30_000, webhookAllowPrivate: true, webDir: resolve(import.meta.dirname, "../web") } });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    try {
      for (const p of ["explore", "pricing", "about", "contact", "docs"]) {
        const bare = await fetch(`${base}/${p}`, { redirect: "manual" });
        expect(bare.status, p).toBeGreaterThanOrEqual(300);
        expect(bare.status, p).toBeLessThan(400);
        const r = await fetch(`${base}/${p}/`);
        expect(r.status, p).toBe(200);
        const html = await r.text();
        expect(html, p).toContain('href="/console/"');
        expect(html, p).toContain("<h1>");
        for (const other of ["explore", "pricing", "about", "contact", "docs"]) expect(html, `${p} links ${other}`).toContain(`href="/${other}/"`);
      }
      const home = await (await fetch(`${base}/`)).text();
      for (const other of ["explore", "pricing", "about", "contact", "docs"]) expect(home).toContain(`href="/${other}/"`);
      expect((await fetch(`${base}/console/`)).status).toBe(200);
      expect((await fetch(`${base}/no-such-page/`)).status).toBe(404);
    } finally {
      await app.close();
    }
  });
});
