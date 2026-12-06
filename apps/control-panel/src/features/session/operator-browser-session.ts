import { type BrowserIdentitySession, type BrowserOperatorWorkspaceAccess, createBrowserIdentitySession, IdentityClientError } from "@bthwani/identity";

import { operatorOwnerOrigins } from "./operator-topology.ts";

export { operatorOwnerOrigins } from "./operator-topology.ts";

export const operatorIdentity = createBrowserIdentitySession(operatorOwnerOrigins.identity, "operator");

export async function readOperatorBrowserAccess(signal: AbortSignal, expected?: BrowserIdentitySession): Promise<BrowserOperatorWorkspaceAccess | null> {
  const state = await operatorIdentity.renew(signal, expected);
  if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  if (!state.session) return null;
  if (state.renewalRequired) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
  return operatorIdentity.readOperatorAccess(signal, state.session);
}

export async function endOperatorBrowserSession(expected: BrowserIdentitySession): Promise<"settled" | "unconfirmed"> {
  try {
    const signal = AbortSignal.timeout(15000);
    const before = await operatorIdentity.observe(signal, expected);
    if (!before.enabled) return "unconfirmed";
    if (!before.session && !before.renewalRequired) return "settled";
    await operatorIdentity.leave(signal, expected);
    const after = await operatorIdentity.observe(signal);
    return after.enabled && !after.session && !after.renewalRequired ? "settled" : "unconfirmed";
  } catch { return "unconfirmed"; }
}

const channelName = "bthwani-operator-session";
export function notifyOperatorSessionChanged(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(channelName);
    try { channel.postMessage("changed"); } finally { channel.close(); }
  } catch { /* Visibility and periodic owner verification remain authoritative. */ }
}
export function subscribeOperatorSessionChanged(onChange: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  try {
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = event => { if (event.data === "changed") onChange(); };
    return () => channel.close();
  } catch { return () => {}; }
}
