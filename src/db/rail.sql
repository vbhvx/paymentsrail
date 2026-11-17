-- Mini Payments Rail schema. Applied after the Backbeat core schema and the Knock schema, which provide the
-- job queue (bb_jobs), the outbox (knock_events) and webhook deliveries (knock_deliveries, knock_attempts).
-- Amounts are integer minor units (bigint). Never floats.

CREATE TABLE IF NOT EXISTS merchants (
  id           text PRIMARY KEY CHECK (id ~ '^mer_[a-z0-9]{10}$'),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  daily_quota  integer NOT NULL DEFAULT 100000 CHECK (daily_quota >= 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- G6 / INV-8: only a prefix and a SHA-256 digest of the secret are stored. Design from 10_Credence.
CREATE TABLE IF NOT EXISTS api_keys (
  id           text PRIMARY KEY,
  merchant_id  text NOT NULL REFERENCES merchants(id),
  key_prefix   text NOT NULL UNIQUE CHECK (key_prefix ~ '^[a-z0-9]{12}$'),
  key_hash     bytea NOT NULL CHECK (length(key_hash) = 32),
  scopes       text[] NOT NULL CHECK (scopes <@ ARRAY['read', 'write', 'refund']::text[] AND cardinality(scopes) >= 1),
  rate_per_sec real NOT NULL DEFAULT 50 CHECK (rate_per_sec > 0),
  burst        integer NOT NULL DEFAULT 100 CHECK (burst >= 1),
  label        text,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_keys_merchant ON api_keys (merchant_id, created_at DESC);

-- Token buckets (Portico's single-statement design) and daily quota counters.
CREATE TABLE IF NOT EXISTS rate_buckets (
  bucket     text PRIMARY KEY,
  tokens     double precision NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS quota_counters (
  merchant_id text NOT NULL REFERENCES merchants(id),
  period      date NOT NULL,
  used        integer NOT NULL CHECK (used >= 0),
  PRIMARY KEY (merchant_id, period)
);

-- Accounts. balance_minor is a projection of ledger_entries maintained by a trigger; held_minor is the sum of
-- pending payments and refunds drawing on the account. min_balance NULL = unbounded (system accounts only).
CREATE TABLE IF NOT EXISTS accounts (
  id            text PRIMARY KEY,
  merchant_id   text REFERENCES merchants(id),
  kind          text NOT NULL CHECK (kind IN ('customer', 'merchant', 'system')),
  name          text NOT NULL,
  currency      text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  min_balance   bigint,
  balance_minor bigint NOT NULL DEFAULT 0,
  held_minor    bigint NOT NULL DEFAULT 0 CHECK (held_minor >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_floor CHECK (min_balance IS NULL OR balance_minor - held_minor >= min_balance), -- INV-4
  CONSTRAINT accounts_system_unbounded CHECK ((kind = 'system') = (min_balance IS NULL)),
  CONSTRAINT accounts_owner CHECK ((kind = 'system') = (merchant_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_one_merchant_balance ON accounts (merchant_id, currency) WHERE kind = 'merchant';

CREATE TABLE IF NOT EXISTS payments (
  id                     text PRIMARY KEY,
  merchant_id            text NOT NULL REFERENCES merchants(id),
  amount_minor           bigint NOT NULL CHECK (amount_minor > 0),
  currency               text NOT NULL,
  status                 text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  failure_code           text,
  source_account_id      text NOT NULL REFERENCES accounts(id),
  destination_account_id text NOT NULL REFERENCES accounts(id),
  bank_ref               text NOT NULL UNIQUE,
  description            text,
  request_id             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (source_account_id <> destination_account_id),
  CHECK ((status = 'failed') = (failure_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS payments_merchant ON payments (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_pending ON payments (created_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS refunds (
  id           text PRIMARY KEY,
  payment_id   text NOT NULL REFERENCES payments(id),
  merchant_id  text NOT NULL REFERENCES merchants(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  failure_code text,
  bank_ref     text NOT NULL UNIQUE,
  reason       text,
  request_id   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'failed') = (failure_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS refunds_payment ON refunds (payment_id);
CREATE INDEX IF NOT EXISTS refunds_pending ON refunds (created_at) WHERE status = 'pending';

-- Valid transitions only: pending -> succeeded | failed. Terminal states never change.
CREATE OR REPLACE FUNCTION rail_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION '% %: % is terminal', TG_TABLE_NAME, OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.amount_minor <> OLD.amount_minor OR NEW.bank_ref <> OLD.bank_ref THEN
    RAISE EXCEPTION '% %: amount and bank_ref are immutable', TG_TABLE_NAME, OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payments_transition ON payments;
CREATE TRIGGER payments_transition BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION rail_status_transition();
DROP TRIGGER IF EXISTS refunds_transition ON refunds;
CREATE TRIGGER refunds_transition BEFORE UPDATE ON refunds FOR EACH ROW EXECUTE FUNCTION rail_status_transition();

-- Simulated deposits into customer accounts (the counter-entry is the system issuance account).
CREATE TABLE IF NOT EXISTS topups (
  id           text PRIMARY KEY,
  merchant_id  text NOT NULL REFERENCES merchants(id),
  account_id   text NOT NULL REFERENCES accounts(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The double-entry ledger (design from 49_Counterpoint: signed amounts, append-only, issuance as the only
-- account allowed below zero). Positive amount = credit (balance goes up), negative = debit.
CREATE TABLE IF NOT EXISTS ledger_transactions (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('payment', 'refund', 'topup')),
  payment_id  text REFERENCES payments(id),
  refund_id   text REFERENCES refunds(id),
  topup_id    text REFERENCES topups(id),
  currency    text NOT NULL,
  request_id  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- every transaction has exactly the owner its kind requires (checker item 4)
  CONSTRAINT ledger_tx_owner CHECK (
       (kind = 'payment' AND payment_id IS NOT NULL AND refund_id IS NULL AND topup_id IS NULL)
    OR (kind = 'refund'  AND refund_id IS NOT NULL AND payment_id IS NOT NULL AND topup_id IS NULL)
    OR (kind = 'topup'   AND topup_id IS NOT NULL AND payment_id IS NULL AND refund_id IS NULL))
);
-- At most one money movement per payment, refund or top-up: a second finalize cannot post twice.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_one_per_payment ON ledger_transactions (payment_id) WHERE kind = 'payment';
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_one_per_refund ON ledger_transactions (refund_id) WHERE kind = 'refund';
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_one_per_topup ON ledger_transactions (topup_id) WHERE kind = 'topup';

CREATE TABLE IF NOT EXISTS ledger_entries (
  id             bigserial PRIMARY KEY,
  transaction_id bigint NOT NULL REFERENCES ledger_transactions(id),
  -- No FOREIGN KEY here on purpose: an FK check takes KEY SHARE on the account row, and the merchant balance
  -- row is credited by every payment. Hundreds of concurrent KEY SHARE + UPDATE on one row turned it into a
  -- MultiXact hotspot under load (docs/LOAD.md, finding 3). Existence is enforced instead by rail_apply_entry
  -- (it updates the account and raises if no row matched) and accounts can never be deleted.
  account_id     text NOT NULL,
  amount_minor   bigint NOT NULL CHECK (amount_minor <> 0),
  direction      text NOT NULL CHECK (direction IN ('debit', 'credit')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((direction = 'credit') = (amount_minor > 0))
);
CREATE INDEX IF NOT EXISTS ledger_entries_tx ON ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS ledger_entries_account ON ledger_entries (account_id, id DESC);

-- INV-3: append-only.
CREATE OR REPLACE FUNCTION rail_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (INV-3): post a correcting transaction instead', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
CREATE TRIGGER ledger_transactions_append_only BEFORE UPDATE OR DELETE ON ledger_transactions FOR EACH ROW EXECUTE FUNCTION rail_forbid_mutation();
DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION rail_forbid_mutation();
DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION rail_forbid_mutation();
DROP TRIGGER IF EXISTS ledger_transactions_no_truncate ON ledger_transactions;
CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON ledger_transactions FOR EACH STATEMENT EXECUTE FUNCTION rail_forbid_mutation();

-- Each entry moves its account's balance projection in the same statement, and must match the currency.
-- The accounts_floor CHECK then refuses any entry that would take a bounded account below its floor (INV-4).
CREATE OR REPLACE FUNCTION rail_apply_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tx_currency text; acct_currency text;
BEGIN
  SELECT currency INTO tx_currency FROM ledger_transactions WHERE id = NEW.transaction_id;
  UPDATE accounts SET balance_minor = balance_minor + NEW.amount_minor WHERE id = NEW.account_id
    RETURNING currency INTO acct_currency;
  IF acct_currency IS NULL THEN
    RAISE EXCEPTION 'ledger entry for unknown account %', NEW.account_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF acct_currency IS DISTINCT FROM tx_currency THEN
    RAISE EXCEPTION 'entry currency % does not match account % currency %', tx_currency, NEW.account_id, acct_currency
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ledger_entries_apply ON ledger_entries;
CREATE TRIGGER ledger_entries_apply AFTER INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION rail_apply_entry();

-- Accounts are never deleted (ledger entries refer to them without an FK; see ledger_entries).
DROP TRIGGER IF EXISTS accounts_no_delete ON accounts;
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts FOR EACH ROW EXECUTE FUNCTION rail_forbid_mutation();
DROP TRIGGER IF EXISTS accounts_no_truncate ON accounts;
CREATE TRIGGER accounts_no_truncate BEFORE TRUNCATE ON accounts FOR EACH STATEMENT EXECUTE FUNCTION rail_forbid_mutation();

-- INV-2: checked at COMMIT (deferred), so the entries of one transaction can be inserted one by one.
CREATE OR REPLACE FUNCTION rail_check_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s numeric; n integer;
BEGIN
  SELECT coalesce(sum(amount_minor), 0), count(*) INTO s, n FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF s <> 0 OR n < 2 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (sum %, % entries) (INV-2)', NEW.transaction_id, s, n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS ledger_tx_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER ledger_tx_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rail_check_balanced();

-- G1 / INV-1: one row per (merchant, key). The first request inserts it in_flight; twins see it.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  merchant_id     text NOT NULL REFERENCES merchants(id),
  key             text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_method  text NOT NULL,
  request_path    text NOT NULL,
  request_hash    text NOT NULL,
  state           text NOT NULL CHECK (state IN ('in_flight', 'completed')),
  resource_type   text CHECK (resource_type IN ('payment', 'refund', 'topup')),
  resource_id     text,
  response_status integer,
  response_body   jsonb,
  locked_at       timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  PRIMARY KEY (merchant_id, key),
  CHECK ((state = 'completed') = (response_status IS NOT NULL AND response_body IS NOT NULL AND completed_at IS NOT NULL))
);

-- Which merchant owns which Knock endpoint. Knock itself has no tenant column, so endpoints are created with
-- the event-type filter "<merchant_id>.*" and events are emitted as "<merchant_id>.<type>".
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id          text PRIMARY KEY REFERENCES knock_endpoints(id),
  merchant_id text NOT NULL REFERENCES merchants(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_merchant ON webhook_endpoints (merchant_id);

-- Reconciliation: a snapshot of the bank statement per run, and the run's report.
CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  as_of       timestamptz NOT NULL,
  matched     integer,
  mismatched  integer,
  report      jsonb
);
CREATE TABLE IF NOT EXISTS bank_statements (
  run_id       bigint NOT NULL REFERENCES reconciliation_runs(id),
  line_id      text NOT NULL,
  bank_ref     text NOT NULL,
  amount_minor bigint NOT NULL,
  direction    text NOT NULL CHECK (direction IN ('in', 'out')),
  currency     text NOT NULL,
  occurred_at  timestamptz NOT NULL,
  PRIMARY KEY (run_id, line_id)
);
CREATE INDEX IF NOT EXISTS bank_statements_ref ON bank_statements (run_id, bank_ref);
