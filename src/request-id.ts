import { randomBytes } from "node:crypto";

/** Inbound request ids are accepted only if they match this; anything else is replaced. (22_Credence INV-13) */
export const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

export function acceptOrCreateRequestId(inbound: unknown): string {
  if (typeof inbound === "string" && REQUEST_ID_RE.test(inbound)) return inbound;
  return `req_${randomBytes(12).toString("hex")}`;
}
