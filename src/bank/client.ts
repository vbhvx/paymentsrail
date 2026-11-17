/**
 * The rail's view of the simulated bank. Every outcome is classified into one of four, and only "unknown"
 * leaves a payment pending:
 *
 *   captured     the bank moved the money (possibly on an earlier attempt with the same ref: it dedupes)
 *   declined     the bank refused; nothing moved
 *   unavailable  the bank definitely did NOT process it (connection refused, or 503 bank_unavailable)
 *   unknown      the request may or may not have been processed (timeout, reset, 5xx, garbage)
 */
export type BankKind = "charge" | "refund";
export type BankRequest = { ref: string; kind: BankKind; amountMinor: number; currency: string; requestId?: string | null };
export type BankOutcome =
  | { outcome: "captured" }
  | { outcome: "declined"; code: string }
  | { outcome: "unavailable"; detail: string }
  | { outcome: "unknown"; detail: string };

export type BankTransfer = { ref: string; kind: BankKind; amount_minor: number; currency: string; status: "captured" | "declined" | "voided"; decline_code: string | null };
export type StatementLine = { line_id: string; ref: string; direction: "in" | "out"; amount_minor: number; currency: string; occurred_at: string };

export interface Bank {
  transfer(req: BankRequest): Promise<BankOutcome>;
  /** The bank's record for a ref, or null if it has none. Throws if the bank cannot be asked. */
  status(ref: string, requestId?: string | null): Promise<BankTransfer | null>;
  /** Block a ref from ever being captured, unless it already was. Returns the bank's final record. */
  void(req: BankRequest): Promise<BankTransfer>;
  statement(until: Date): Promise<StatementLine[]>;
}

function outcomeOf(t: BankTransfer): BankOutcome {
  if (t.status === "captured") return { outcome: "captured" };
  return { outcome: "declined", code: t.status === "voided" ? "voided" : (t.decline_code ?? "declined") };
}
export { outcomeOf as bankOutcomeOf };

function errorCode(e: unknown): string | undefined {
  const err = e as { code?: string; cause?: { code?: string; errors?: Array<{ code?: string }> } };
  return err?.cause?.code ?? err?.cause?.errors?.[0]?.code ?? err?.code;
}

export class HttpBank implements Bank {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 2000,
  ) {}

  private headers(requestId?: string | null): Record<string, string> {
    return { "content-type": "application/json", ...(requestId ? { "x-request-id": requestId } : {}) };
  }

  async transfer(req: BankRequest): Promise<BankOutcome> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/transfers`, {
        method: "POST",
        headers: this.headers(req.requestId),
        body: JSON.stringify({ ref: req.ref, kind: req.kind, amount_minor: req.amountMinor, currency: req.currency }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Refused means the request never reached the bank: safe to call it failed.
      if (errorCode(e) === "ECONNREFUSED") return { outcome: "unavailable", detail: "connection refused" };
      const name = (e as Error).name;
      return { outcome: "unknown", detail: name === "TimeoutError" ? `timeout after ${this.timeoutMs} ms` : `${name}: ${(e as Error).message}` };
    }
    let body: any = null;
    try {
      body = (await res.json()) as typeof body;
    } catch {
      return { outcome: "unknown", detail: `unparseable response (HTTP ${res.status})` };
    }
    if (res.status === 503 && body?.error?.code === "bank_unavailable") return { outcome: "unavailable", detail: "bank answered 503 bank_unavailable" };
    if (res.status === 200 && body && typeof body.status === "string") return outcomeOf(body as BankTransfer);
    return { outcome: "unknown", detail: `HTTP ${res.status}` };
  }

  async status(ref: string, requestId?: string | null): Promise<BankTransfer | null> {
    const res = await fetch(`${this.baseUrl}/v1/transfers/${encodeURIComponent(ref)}`, { headers: this.headers(requestId), signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`bank status HTTP ${res.status}`);
    return (await res.json()) as BankTransfer;
  }

  async void(req: BankRequest): Promise<BankTransfer> {
    const res = await fetch(`${this.baseUrl}/v1/transfers/${encodeURIComponent(req.ref)}/void`, {
      method: "POST",
      headers: this.headers(req.requestId),
      body: JSON.stringify({ kind: req.kind, amount_minor: req.amountMinor, currency: req.currency }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status !== 200) throw new Error(`bank void HTTP ${res.status}`);
    return (await res.json()) as BankTransfer;
  }

  async statement(until: Date): Promise<StatementLine[]> {
    const res = await fetch(`${this.baseUrl}/v1/statement?until=${encodeURIComponent(until.toISOString())}`, { signal: AbortSignal.timeout(30_000) });
    if (res.status !== 200) throw new Error(`bank statement HTTP ${res.status}`);
    return ((await res.json()) as { lines: StatementLine[] }).lines;
  }
}
