// Run every drill in sequence; write docs/drills/summary.json; exit non-zero if any failed.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../stack.js";

const DRILLS = ["duplicates", "kill", "worker-kill", "bank-outage", "webhook-down", "overdraft", "recon"];
const summary = [];
for (const name of DRILLS) {
  const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/drills", `${name}.ts`)], { cwd: ROOT, stdio: "inherit", env: process.env });
  const res = JSON.parse(readFileSync(join(ROOT, "docs/drills", `${name}.json`), "utf8"));
  summary.push({ drill: name, ok: r.status === 0 && res.ok, duration_s: res.duration_s, checks: res.checks.length, failed: res.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name) });
}
writeFileSync(join(ROOT, "docs/drills/summary.json"), JSON.stringify({ ran_at: new Date().toISOString(), drills: summary }, null, 2) + "\n");
console.table(summary.map(({ failed: _f, ...x }) => x));
process.exit(summary.every((s) => s.ok) ? 0 : 1);
