import { isIdentityActorId } from "@bthwani/identity";

// Cookies are shared by tabs at this origin. Hold the browser's exclusive
// lock until the request has completed, including its Set-Cookie processing.
// Never fall back to a competing credential rotation on unsupported browsers.
export async function withOperatorBrowserSession<T>(action: () => Promise<T>): Promise<T> {
  if (!navigator.locks) throw new Error("تعذر تنسيق جلسة المشغّل بين تبويبات المتصفح.");
  return navigator.locks.request("bthwani-operator-session", { mode: "exclusive", signal: AbortSignal.timeout(20_000) }, action);
}

// A retry always rechecks the current actor under the same browser lock.
// Only a confirmed denial, different verified actor or successful logout
// can release this view; unavailable or malformed evidence stays unconfirmed.
export async function endOperatorBrowserSession(expectedActorId: string): Promise<"settled" | "unconfirmed"> {
  if (!isIdentityActorId(expectedActorId)) return "unconfirmed";
  try {
    return await withOperatorBrowserSession(async () => {
      const request = (method: "GET" | "POST") => fetch("/api/auth/session", {
        method, credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(45_000),
      });
      const current = await request("GET");
      if (current.status === 401) {
        const denial = await current.json();
        return denial?.code === "UNAUTHORIZED" ? "settled" : "unconfirmed";
      }
      if (current.status !== 200) return "unconfirmed";
      const actor = await current.json();
      if (actor?.authenticated !== true || actor.role !== "operator" || !isIdentityActorId(actor.actorId)) {
        return "unconfirmed";
      }
      if (actor.actorId !== expectedActorId) return "settled";
      return (await request("POST")).status === 204 ? "settled" : "unconfirmed";
    });
  } catch {
    return "unconfirmed";
  }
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
