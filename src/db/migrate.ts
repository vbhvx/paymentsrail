import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applySchemas, coreSchemaSql, type Pool } from "@backbeat/core";
import { inboxSchemaSql, knockSchemaSql } from "@backbeat/knock";

const here = dirname(fileURLToPath(import.meta.url));
export const railSchemaSql = (): string => readFileSync(join(here, "rail.sql"), "utf8");
export const bankSchemaSql = (): string => readFileSync(join(here, "bank.sql"), "utf8");

/**
 * The rail's schema is three layers, applied in order under Backbeat's advisory-locked migrator:
 * Backbeat's job queue, Knock's outbox and deliveries (both reused from 27_Backbeat), then the rail.
 */
export async function migrateRail(pool: Pool): Promise<void> {
  await applySchemas(pool, [coreSchemaSql(), knockSchemaSql(), railSchemaSql()]);
}

export async function migrateBank(pool: Pool): Promise<void> {
  await applySchemas(pool, [bankSchemaSql()]);
}

const receiverSql = `
CREATE TABLE IF NOT EXISTS receiver_log (
  id          bigserial PRIMARY KEY,
  event_id    text,
  attempt     integer,
  verified    boolean NOT NULL,
  reason      text,
  duplicate   boolean,
  answered    integer NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS receiver_events (
  event_id   text PRIMARY KEY,
  type       text NOT NULL,
  body       jsonb NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now()
);`;

/** The example merchant receiver keeps Knock's inbox (dedupe) table and its own log in ITS database. */
export async function migrateReceiver(pool: Pool): Promise<void> {
  await applySchemas(pool, [inboxSchemaSql(), receiverSql]);
}
