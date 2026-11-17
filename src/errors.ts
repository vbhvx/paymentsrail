/** An error with a stable code that the API returns as { error: { code, message, request_id } }. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const notFound = (what: string): ApiError => new ApiError(404, "not_found", `${what} not found`);

/** Postgres errors worth retrying the whole transaction for. */
export function isRetryableTxError(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === "40P01" || code === "40001";
}
