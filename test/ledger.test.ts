// G2 / INV-2, INV-3, INV-4 at the database level: the ledger refuses bad writes even from code that bypasses
// postTransaction.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTx } from "@backbeat/core";
import { ensureIssuanceAccount, LedgerError, postTransaction, validateEntries } from "../src/ledger.js";
import { checkInvariants } from "../src/invariants.js";
import { freshDb } from "./helpers.js";

let db: Awaited<ReturnType<typeof freshDb>>;
let issuance: string;

beforeAll(async () => {
  db = await freshDb();
  await db.pool.query("INSERT INTO merchants (id, name) VALUES ('mer_ledgertest', 'L')");
  await db.pool.query("INSERT INTO accounts (id, merchant_id, kind, name, currency, min_balance) VALUES ('acct_a', 'mer_ledgertest', 'customer', 'A', 'USD', 0), ('acct_b', 'mer_ledgertest', 'customer', 'B', 'USD', -500), ('acct_eur', 'mer_ledgertest', 'customer', 'E', 'EUR', 0)");
  issuance = await ensureIssuanceAccount(db.pool, "USD");
  await db.pool.query("INSERT INTO topups (id, merchant_id, account_id, amount_minor) VALUES ('top_1', 'mer_ledgertest', 'acct_a', 1000), ('top_2', 'mer_ledgertest', 'acct_a', 5)");
});
afterAll(async () => {
  const r = await checkInvariants(db.pool);
  expect(r.violations).toEqual([]);
  await db.drop();
});

describe("ledger (G2, INV-2, INV-3, INV-4)", () => {
  it("validates entries before touching the database", () => {
    expect(() => validateEntries([{ accountId: "a", amount: 5 }])).toThrow(LedgerError);
    expect(() => validateEntries([{ accountId: "a", amount: 5 }, { accountId: "b", amount: -4 }])).toThrow(/sum to 1/);
    expect(() => validateEntries([{ accountId: "a", amount: 0 }, { accountId: "b", amount: 0 }])).toThrow(/non-zero/);
    expect(() => validateEntries([{ accountId: "a", amount: 1.5 }, { accountId: "b", amount: -1.5 }])).toThrow(/integer/);
  });

  it("accepts a balanced transaction and moves the balance projection", async () => {
    await withTx(db.pool, (tx) =>
      postTransaction(tx, { kind: "topup", topupId: "top_1", currency: "USD", entries: [{ accountId: issuance, amount: -1000 }, { accountId: "acct_a", amount: 1000 }] }),
    );
    const r = await db.pool.query("SELECT id, balance_minor::int AS b FROM accounts WHERE id IN ('acct_a', $1) ORDER BY id", [issuance]);
    expect(r.rows).toEqual([{ id: "acct_a", b: 1000 }, { id: issuance, b: -1000 }]);
  });

  it("refuses an unbalanced transaction at COMMIT, even with raw SQL (deferred constraint trigger)", async () => {
    await expect(
      withTx(db.pool, async (tx) => {
        const t = await tx.query("INSERT INTO ledger_transactions (kind, topup_id, currency) VALUES ('topup', 'top_2', 'USD') RETURNING id");
        await tx.query("INSERT INTO ledger_entries (transaction_id, account_id, amount_minor, direction) VALUES ($1, 'acct_a', 5, 'credit')", [t.rows[0].id]);
      }),
    ).rejects.toThrow(/unbalanced/);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM ledger_transactions WHERE topup_id = 'top_2'")).rows[0].n).toBe(0);
  });

  it("refuses UPDATE, DELETE and TRUNCATE of entries and transactions (INV-3)", async () => {
    await expect(db.pool.query("UPDATE ledger_entries SET amount_minor = amount_minor * 2")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("DELETE FROM ledger_entries")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("TRUNCATE ledger_entries CASCADE")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("UPDATE ledger_transactions SET kind = 'topup'")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("DELETE FROM ledger_transactions")).rejects.toThrow(/append-only/);
  });

  it("refuses an entry that takes a bounded account below its floor (INV-4 CHECK)", async () => {
    await db.pool.query("INSERT INTO topups (id, merchant_id, account_id, amount_minor) VALUES ('top_3', 'mer_ledgertest', 'acct_b', 1)");
    // acct_b has floor -500 (an overdraft limit). -501 must fail; the ledger must be unchanged.
    await expect(
      withTx(db.pool, (tx) =>
        postTransaction(tx, { kind: "topup", topupId: "top_3", currency: "USD", entries: [{ accountId: "acct_b", amount: -501 }, { accountId: issuance, amount: 501 }] }),
      ),
    ).rejects.toThrow(/accounts_floor/);
    await withTx(db.pool, (tx) =>
      postTransaction(tx, { kind: "topup", topupId: "top_3", currency: "USD", entries: [{ accountId: "acct_b", amount: -500 }, { accountId: issuance, amount: 500 }] }),
    );
    expect((await db.pool.query("SELECT balance_minor::int AS b FROM accounts WHERE id = 'acct_b'")).rows[0].b).toBe(-500);
  });

  it("refuses an entry in the wrong currency for its account", async () => {
    await db.pool.query("INSERT INTO topups (id, merchant_id, account_id, amount_minor) VALUES ('top_4', 'mer_ledgertest', 'acct_eur', 1)");
    await expect(
      withTx(db.pool, (tx) =>
        postTransaction(tx, { kind: "topup", topupId: "top_4", currency: "USD", entries: [{ accountId: issuance, amount: -10 }, { accountId: "acct_eur", amount: 10 }] }),
      ),
    ).rejects.toThrow(/currency/);
  });

  it("refuses a second ledger transaction for the same owner (no double posting)", async () => {
    await expect(
      withTx(db.pool, (tx) =>
        postTransaction(tx, { kind: "topup", topupId: "top_1", currency: "USD", entries: [{ accountId: issuance, amount: -1 }, { accountId: "acct_a", amount: 1 }] }),
      ),
    ).rejects.toThrow(/ledger_tx_one_per_topup/);
  });

  it("refuses a transaction without its owner", async () => {
    await expect(db.pool.query("INSERT INTO ledger_transactions (kind, currency) VALUES ('payment', 'USD')")).rejects.toThrow(/ledger_tx_owner/);
  });
});
