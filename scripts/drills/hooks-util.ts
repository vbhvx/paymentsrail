import type { Stack } from "../stack.js";

/** Register the example receiver as the merchant's endpoint and give the receiver its secret. */
export async function registerReceiver(s: Stack, key: string, opts: Record<string, unknown> = {}) {
  const ep = await s.call("POST", "/v1/webhook_endpoints", { key, body: { url: `${s.receiver}/hooks`, ...opts } });
  if (ep.status !== 201) throw new Error(`endpoint: ${JSON.stringify(ep.body)}`);
  await s.put(`${s.receiver}/_secrets`, { secret: ep.body.secret });
  return ep.body as { id: string; secret: string };
}

export const receiverStats = async (s: Stack) => (await (await fetch(`${s.receiver}/_stats`)).json()) as Record<string, number>;
export const setReceiverMode = (s: Stack, mode: string, o: Record<string, unknown> = {}) => s.put(`${s.receiver}/_mode`, { mode, ...o });
export const setBankFault = (s: Stack, mode: string, o: Record<string, unknown> = {}) => s.put(`${s.bank}/_faults`, { mode, ...o });

export async function deliveryStates(s: Stack): Promise<Record<string, number>> {
  return (await s.call("GET", "/admin/deliveries?limit=1", { admin: true })).body.stats;
}
