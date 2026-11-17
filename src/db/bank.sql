-- The SIMULATED bank's own storage. It lives in a separate schema (and could be a separate database:
-- BANK_DATABASE_URL) so the rail can only learn about it through the bank's HTTP API, like a real bank.

CREATE SCHEMA IF NOT EXISTS bank;

-- One row per operation the bank has processed. `ref` is the rail's bank reference; the bank dedupes on it,
-- so a retried request returns the original result instead of moving money twice.
CREATE TABLE IF NOT EXISTS bank.transfers (
  ref          text PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('charge', 'refund')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     text NOT NULL,
  status       text NOT NULL CHECK (status IN ('captured', 'declined', 'voided')),
  decline_code text,
  request_id   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The statement the bank publishes: one line per captured transfer. Faults and tests can add, alter or
-- remove lines here to simulate a bank whose records disagree with the rail.
CREATE TABLE IF NOT EXISTS bank.statement_lines (
  line_id      bigserial PRIMARY KEY,
  ref          text NOT NULL,
  direction    text NOT NULL CHECK (direction IN ('in', 'out')),
  amount_minor bigint NOT NULL,
  currency     text NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS statement_lines_time ON bank.statement_lines (occurred_at, line_id);

-- Fault configuration, shared by every bank process (so a test or drill can flip it over HTTP or SQL).
CREATE TABLE IF NOT EXISTS bank.faults (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  mode       text NOT NULL DEFAULT 'ok' CHECK (mode IN ('ok', 'fail', 'hang', 'hang_after_capture', 'slow', 'flaky', 'duplicate')),
  rate       real NOT NULL DEFAULT 1 CHECK (rate BETWEEN 0 AND 1),
  delay_ms   integer NOT NULL DEFAULT 0 CHECK (delay_ms BETWEEN 0 AND 600000),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO bank.faults (id) VALUES (true) ON CONFLICT DO NOTHING;
