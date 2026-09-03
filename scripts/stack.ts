/**
 * Process orchestration for drills, the load test and `npm run dev`: start the bank, API, worker and receiver
 * as real OS processes, wait for health, SIGKILL or restart any one of them, and stop only the PIDs started
 * here. Logs go to .stack/<name>.log.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { withDatabase } from "../src/db/url.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ProcName = "bank" | "api" | "worker" | "receiver";
const FILES: Record<ProcName, string> = {
  bank: "src/bank/server.ts",
  api: "src/api/server.ts",
  worker: "src/worker.ts",
  receiver: "src/receiver/server.ts",
};

export type StackOptions = {
  databaseUrl: string;
  receiverDatabaseUrl: string;
  ports?: { api: number; bank: number; receiver: number };
  env?: Record<string, string>;
  logDir?: string;
};

export class Stack {
  readonly procs = new Map<ProcName, ChildProcess>();
  readonly ports: { api: number; bank: number; receiver: number };
  readonly adminToken = "drill-admin-token";

  constructor(private readonly o: StackOptions) {
    this.ports = o.ports ?? { api: 8611, bank: 8612, receiver: 8613 };
  }

  get api() {
    return `http://127.0.0.1:${this.ports.api}`;
  }
  get bank() {
    return `http://127.0.0.1:${this.ports.bank}`;
  }
  get receiver() {
    return `http://127.0.0.1:${this.ports.receiver}`;
  }

  baseEnv(): Record<string, string> {
    return {
      ...(process.env as Record<string, string>),
      DATABASE_URL: this.o.databaseUrl,
      RECEIVER_DATABASE_URL: this.o.receiverDatabaseUrl,
      PORT: String(this.ports.api),
      BANK_PORT: String(this.ports.bank),
      RECEIVER_PORT: String(this.ports.receiver),
      BANK_URL: this.bank,
      ADMIN_TOKEN: this.adminToken,
      LOG_LEVEL: "info",
      ...(this.o.env ?? {}),
    };
  }

  async start(name: ProcName, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
    const dir = this.o.logDir ?? join(ROOT, ".stack");
    mkdirSync(dir, { recursive: true });
    const out = createWriteStream(join(dir, `${name}.log`), { flags: "a" });
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, FILES[name])], { cwd: ROOT, env: { ...this.baseEnv(), ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    this.procs.set(name, child);
    if (name !== "worker") await this.waitHealthy(name, child);
    else await sleep(1500); // the worker has no port; give it time to migrate and start polling
    return child;
  }

  private async waitHealthy(name: ProcName, child: ChildProcess): Promise<void> {
    const url = name === "api" ? this.api : name === "bank" ? this.bank : this.receiver;
    for (let i = 0; i < 300; i++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} exited during start (see .stack/${name}.log)`);
      try {
        const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await sleep(100);
    }
    throw new Error(`${name} did not become healthy`);
  }

  /** SIGKILL: no shutdown hooks, no graceful anything. Resolves when the process is gone. */
  async kill(name: ProcName): Promise<void> {
    const c = this.procs.get(name);
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGKILL");
    await gone;
  }

  /** Wait for a process that is expected to die by itself (a crash point). */
  async waitExit(name: ProcName, ms = 10_000): Promise<string | null> {
    const c = this.procs.get(name);
    if (!c) return null;
    if (c.exitCode !== null || c.signalCode !== null) return c.signalCode ?? String(c.exitCode);
    return Promise.race([new Promise<string>((r) => c.once("exit", (code, sig) => r(sig ?? String(code)))), sleep(ms).then(() => null)]);
  }

  async stopAll(): Promise<void> {
    for (const name of [...this.procs.keys()]) {
      const c = this.procs.get(name)!;
      if (c.exitCode === null && c.signalCode === null) {
        const gone = new Promise((r) => c.once("exit", r));
        c.kill("SIGTERM");
        await Promise.race([gone, sleep(5000)]);
        if (c.exitCode === null && c.signalCode === null) await this.kill(name);
      }
    }
    this.procs.clear();
  }

  // ---- HTTP helpers --------------------------------------------------------------------------

  async call(method: string, path: string, o: { key?: string; body?: unknown; idem?: string; admin?: boolean; headers?: Record<string, string>; timeoutMs?: number } = {}) {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.admin) headers.authorization = `Bearer ${this.adminToken}`;
    else if (o.key) headers.authorization = `Bearer ${o.key}`;
    if (o.idem) headers["idempotency-key"] = o.idem;
    const res = await fetch(`${this.api}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  async setup(opts: { topup?: number; rate?: number; burst?: number; quota?: number } = {}) {
    const m = await this.call("POST", "/admin/merchants", { admin: true, body: { name: "Drill merchant", daily_quota: opts.quota ?? 100_000_000 } });
    const k = await this.call("POST", `/admin/merchants/${m.body.id}/keys`, { admin: true, body: { scopes: ["read", "write", "refund"], rate_per_sec: opts.rate ?? 100_000, burst: opts.burst ?? 100_000 } });
    const a = await this.call("POST", "/v1/accounts", { key: k.body.key, body: { name: "Drill customer", currency: "USD" } });
    if (opts.topup) await this.call("POST", `/v1/accounts/${a.body.id}/topups`, { key: k.body.key, idem: `topup-${a.body.id}`, body: { amount_minor: opts.topup } });
    return { merchantId: m.body.id as string, key: k.body.key as string, keyId: k.body.id as string, account: a.body.id as string };
  }

  async put(url: string, body: unknown) {
    return fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }
}

/** Drop and recreate a database (drill and load databases only). */
export async function resetDatabase(url: string): Promise<void> {
  const name = new URL(url.replace(/^postgres:\/\/[^/]*\//, "postgres://x/")).pathname.slice(1);
  if (!/^rail_(drill|drill_receiver|load|load_receiver|demo)$/.test(name)) throw new Error(`refusing to reset database "${name}"`);
  const admin = new pg.Client({ connectionString: withDatabase(url, "postgres") });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
}

export function drillEnv() {
  const db = process.env.DRILL_DATABASE_URL;
  const rdb = process.env.DRILL_RECEIVER_DATABASE_URL;
  if (!db || !rdb) throw new Error('DRILL_DATABASE_URL and DRILL_RECEIVER_DATABASE_URL are required: eval "$(bash scripts/pg-local.sh start)"');
  return { db, rdb };
}

export { sleep };
