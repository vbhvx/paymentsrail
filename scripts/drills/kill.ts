// Drill: kill the API mid-request (G4).
//  Part A: the API SIGKILLs itself at each named crash point; restart; the client retries the same key.
//  Part B: 16 clients send payments continuously; the API is SIGKILLed at a random moment three times;
//          every client retries its unfinished key until it gets a final answer.
// Expected: every key ends with at most one succeeded payment, with its ledger transaction and its event;
// nothing is half-committed.
import type pg from "pg";
import type { Stack } from "../stack.js";
import { sleep } from "../stack.js";
import { runDrill, waitUntil, type Drill } from "./common.js";

const ENV = { IDEM_LOCK_TTL_MS: "2000", RECOVER_OLDER_THAN_MS: "1500", RECOVER_EVERY_MS: "500", BANK_TIMEOUT_MS: "1500" };
const POINTS = ["after_idem_claim", "after_pending", "after_bank", "before_finalize_commit"] as const;

async function finalAnswer(s: Stack, key: string, idem: string, body: unknown, ms = 30_000) {
  return waitUntil(async () => {
    const r = await s.call("POST", "/v1/payments", { key, idem, body, timeoutMs: 5000 });
    return r.status === 409 || r.status >= 500 ? null : r; // 409 = owner presumed alive; 5xx = mid-restart
  }, ms, 300);
}

async function perKey(db: pg.Pool, amount: number) {
  const r = await db.query(
    `SELECT p.id, p.status, p.failure_code,
            (SELECT count(*) FROM ledger_transactions t WHERE t.payment_id = p.id AND t.kind = 'payment')::int AS ledger,
            (SELECT count(*) FROM knock_events e WHERE e.id LIKE 'evt_' || p.id || '%')::int AS events
       FROM payments p WHERE p.amount_minor = $1 ORDER BY p.created_at`,
    [amount],
  );
  return r.rows;
}

async function partA(s: Stack, d: Drill, db: pg.Pool, m: { key: string; account: string }) {
  const out = [];
  for (const [i, point] of POINTS.entries()) {
    const amount = 31_000 + i;
    const body = { amount_minor: amount, currency: "USD", source_account: m.account };
    await s.kill("api");
    await s.start("api", { RAIL_CRASH_AT: point });
    let firstError = "";
    try {
      await s.call("POST", "/v1/payments", { key: m.key, idem: `kill-${point}`, body, timeoutMs: 5000 });
    } catch (e) {
      firstError = (e as Error).cause ? String(((e as Error).cause as Error).message) : (e as Error).message;
    }
    const sig = await s.waitExit("api", 5000);
    const before = await perKey(db, amount);
    await s.start("api");
    const t0 = Date.now();
    const r = await finalAnswer(s, m.key, `kill-${point}`, body);
    const after = await perKey(db, amount);
    const succeeded = after.filter((p) => p.status === "succeeded");
    const consistent = after.every((p) => (p.status === "succeeded" ? p.ledger === 1 && p.events === 1 : p.ledger === 0 && (p.status === "pending" || p.events === 1)));
    out.push({ point, process_exit: sig, client_saw: firstError || "a response", state_after_crash: before.map((p) => p.status), retry_status: r?.status, recovered_in_ms: Date.now() - t0, payments: after.map((p) => `${p.status}${p.failure_code ? `:${p.failure_code}` : ""}`) });
    d.check(`crash ${point}: process died, retry got a final answer, exactly one succeeded payment, ledger and event consistent`, sig === "SIGKILL" && r?.status === 201 && succeeded.length === 1 && consistent, out.at(-1));
  }
  d.facts.crash_points = out;
}

async function partB(s: Stack, d: Drill, db: pg.Pool, m: { key: string; account: string }) {
  const CLIENTS = 16;
  let stop = false;
  let seq = 0;
  const unresolved = new Map<string, unknown>(); // keys sent whose answer we never saw
  const answers = new Map<string, string>(); // key -> payment id from a 201
  const conflicts: string[] = [];
  let sent = 0;
  let errors = 0;
  const client = async (c: number) => {
    while (!stop) {
      const idem = `load-${c}-${seq++}`;
      const body = { amount_minor: 100 + (seq % 50), currency: "USD", source_account: m.account, description: idem };
      unresolved.set(idem, body);
      sent++;
      try {
        const r = await s.call("POST", "/v1/payments", { key: m.key, idem, body, timeoutMs: 4000 });
        if (r.status === 201 || r.status === 402) {
          unresolved.delete(idem);
          if (r.status === 201) answers.set(idem, r.body.id);
        }
      } catch {
        errors++;
        await sleep(100);
      }
    }
  };
  const runners = Array.from({ length: CLIENTS }, (_, c) => client(c));
  const kills = [];
  for (let k = 0; k < 3; k++) {
    await sleep(1000 + Math.floor(Math.random() * 2000));
    const inFlight = Number((await db.query("SELECT count(*) FROM payments WHERE status = 'pending'")).rows[0].count);
    await s.kill("api");
    kills.push({ at_sent: sent, pending_rows_at_kill: inFlight });
    d.log("SIGKILL api", kills.at(-1)!);
    await sleep(300);
    await s.start("api");
  }
  await sleep(1000);
  stop = true;
  await Promise.all(runners);
  d.log("load stopped; retrying unresolved keys", { sent, errors, unresolved: unresolved.size });
  let retried = 0;
  for (const [idem, body] of unresolved) {
    const r = await finalAnswer(s, m.key, idem, body);
    retried++;
    if (r?.status === 201) answers.set(idem, r.body.id);
  }
  // Per key: at most one succeeded payment, and it is the one the API answered with.
  const rows = (await db.query("SELECT description AS idem, id, status FROM payments WHERE description LIKE 'load-%'")).rows;
  const succ = new Map<string, string[]>();
  for (const r of rows) if (r.status === "succeeded") succ.set(r.idem, [...(succ.get(r.idem) ?? []), r.id]);
  for (const [idem, ids] of succ) if (ids.length > 1 || (answers.has(idem) && answers.get(idem) !== ids[0])) conflicts.push(idem);
  const pending = Number((await db.query("SELECT count(*) FROM payments WHERE status = 'pending'")).rows[0].count);
  d.facts.random_kills = { clients: CLIENTS, requests_sent: sent, client_errors_during_kills: errors, kills, keys_retried_after: retried, keys_with_success: succ.size, payments_rows: rows.length, conflicts };
  d.check("random kills under load: no key has two succeeded payments or disagrees with its answer", conflicts.length === 0, { keys_with_success: succ.size, conflicts: conflicts.length });
  d.check("no payment left pending after recovery", pending === 0, { pending });
}

await runDrill("kill", "SIGKILL the API at each crash point and at random under load; restart; retry", ENV, async (s, d, db) => {
  await s.start("bank");
  await s.start("api");
  await s.start("worker");
  const m = await s.setup({ topup: 100_000_000 });
  await partA(s, d, db, m);
  await partB(s, d, db, m);
});
