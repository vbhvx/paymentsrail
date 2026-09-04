import pg from "pg";
import { withDatabase } from "../src/db/url.js";
import { createPool } from "@backbeat/core";
import { migrateBank, migrateRail } from "../src/db/migrate.js";

export const TEMPLATE = "rail_tpl";

const urlFor = withDatabase;

export default async function setup(): Promise<() => Promise<void>> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) throw new Error("TEST_DATABASE_URL is required: eval \"$(bash scripts/pg-local.sh start)\"");
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  // Drop leftovers from earlier runs.
  const old = await admin.query("SELECT datname FROM pg_database WHERE datname LIKE 'rail_t\\_%' OR datname = $1", [TEMPLATE]);
  for (const r of old.rows) await admin.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEMPLATE}`);
  const pool = createPool(urlFor(base, TEMPLATE), 2, "rail-test-setup");
  await migrateRail(pool);
  await migrateBank(pool);
  await pool.end();
  await admin.end();
  return async () => undefined;
}
