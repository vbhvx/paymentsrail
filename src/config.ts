/** Environment configuration, read once. Secrets come only from the environment. */
export function loadConfig(env = process.env) {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  return {
    databaseUrl,
    port: Number(env.PORT ?? 8601),
    host: env.HOST ?? "127.0.0.1",
    bankUrl: env.BANK_URL ?? "http://127.0.0.1:8602",
    bankTimeoutMs: Number(env.BANK_TIMEOUT_MS ?? 2000),
    adminToken: env.ADMIN_TOKEN ?? "",
    idemLockTtlMs: Number(env.IDEM_LOCK_TTL_MS ?? 30_000),
    recoverEveryMs: Number(env.RECOVER_EVERY_MS ?? 2000),
    recoverOlderThanMs: Number(env.RECOVER_OLDER_THAN_MS ?? 10_000),
    webhookAllowPrivate: (env.WEBHOOK_ALLOW_PRIVATE ?? "true") !== "false",
    poolSize: Number(env.PG_POOL ?? 20),
    workerConcurrency: Number(env.WORKER_CONCURRENCY ?? 16),
    logLevel: env.LOG_LEVEL ?? "info",
  };
}
export type Config = ReturnType<typeof loadConfig>;
