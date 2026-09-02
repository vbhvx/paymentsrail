/**
 * Named crash points for the kill drill (G4). With RAIL_CRASH_AT=<name>, the process SIGKILLs itself the
 * first time (or the RAIL_CRASH_SKIP+1-th time) it reaches that point. Nothing else changes behaviour.
 */
export type CrashPoint = "after_idem_claim" | "after_pending" | "after_bank" | "before_finalize_commit";

let seen = 0;
export function crashpoint(name: CrashPoint): void {
  if (process.env.RAIL_CRASH_AT !== name) return;
  const skip = Number(process.env.RAIL_CRASH_SKIP ?? 0);
  if (seen++ < skip) return;
  process.stderr.write(JSON.stringify({ level: "warn", msg: "crashpoint: SIGKILL", point: name }) + "\n");
  process.kill(process.pid, "SIGKILL");
}
