// The console talks only to the operator API (/admin), with the operator token from sessionStorage.
const KEY = "rail.operatorToken";

export const token = {
  get: (): string | null => {
    try {
      return sessionStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  set: (t: string) => {
    try {
      sessionStorage.setItem(KEY, t);
    } catch {
      /* private mode: the token lives for this page only */
    }
  },
  clear: () => {
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  },
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

/** A merchant signs in with an API key (prk_...); anything else is the operator token. */
export const isMerchantKey = (t: string | null) => !!t && t.startsWith("prk_");

export async function api<T = any>(method: string, path: string, body?: unknown, base = "/admin"): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token.get() ?? ""}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "error", data?.error?.message ?? `HTTP ${res.status}`, data?.error?.request_id);
  return data as T;
}

export const money = (minor: number, currency = "USD") => {
  const v = (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency} ${v}`;
};
export const signed = (minor: number) => `${minor > 0 ? "+" : minor < 0 ? "−" : ""}${Math.abs(minor).toLocaleString("en-US")}`;
export const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "medium" }) : "—");
export const ago = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return `in ${Math.abs(s)} s`;
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};

/** Merchant calls to /v1 with the key the merchant signed in with. */
export const merchantApi = <T = any>(method: string, path: string, body?: unknown) => api<T>(method, path, body, "/v1");
