import { randomBytes } from "node:crypto";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Lowercase alphanumeric with rejection sampling (no modulo bias). Same approach as 22_Credence. */
export function randomAlnum(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) if (b < 252 && out.length < length) out += ALNUM[b % 36];
  }
  return out;
}

export const newId = (prefix: string, length = 20): string => `${prefix}_${randomAlnum(length)}`;
export const merchantId = (): string => newId("mer", 10);
