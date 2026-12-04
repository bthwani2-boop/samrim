import { readBoundedBody } from "@bthwani/http-json";
import { IdentityClientError } from "@bthwani/identity";
import { readCurrentCustomerOrderPaymentAllocation, readCurrentCustomerWallet, readCurrentCustomerWalletTransactions, WltReadError } from "@bthwani/wlt";
import { readCustomerCookies } from "../access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, readCustomerContext, trustedCustomerRequest } from "../access/customer-web-boundary.ts";
import { orderPaymentQuery } from "./order-payment-selector.ts";

const routes = {
  balance: "/api/customer-auth/wallet",
  transactions: "/api/customer-auth/wallet-transactions",
  "order-payment": "/api/customer-auth/wallet-order-payment",
} as const;

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
function reject(status: number): Response {
  return Response.json({ error: status === 400 ? "INVALID_REQUEST"
    : status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE" }, { status, headers });
}

// The HttpOnly credential supplies authority. The verified browser actor
// expectation narrows both balance and history requests, never selects a ledger.
export async function handleWalletOwnerRead(request: Request, kind: keyof typeof routes): Promise<Response> {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_WLT_ORIGIN;
  if (!config || typeof origin !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  try {
    const owner = new URL(origin);
    if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
        owner.port === new URL(config.browser).port) return reject(503);
  } catch { return reject(503); }

  const path = routes[kind];
  if (!trustedCustomerRequest(request, config, "GET", path, kind !== "balance")) return reject(403);
  const target = config.browser + path;
  const suffix = request.url.startsWith(target) ? request.url.slice(target.length) : "";
  let cursor: string | undefined;
  let payment: { storeId: string; checkoutId: string } | undefined;
  if (kind === "order-payment") {
    const query = new URL(request.url).searchParams;
    const storeId = query.get("storeId"), checkoutId = query.get("checkoutId");
    if (!storeId || !checkoutId || orderPaymentQuery(storeId, checkoutId) !== suffix) return reject(400);
    payment = { storeId, checkoutId };
  } else if (request.url !== target) {
    const query = kind === "transactions" ? /^\?cursor=([A-Za-z0-9_-]{20,240})$/.exec(suffix) : null;
    if (!query || query[0] !== suffix) return reject(400);
    cursor = query[1];
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  try {
    await readBoundedBody(request, {
      mode: "empty", maxBytes: 0, timeoutMs: 5000, signal, requireNullBody: true, canonicalEmptyLength: true,
      admitHeaders(fields) {
        if (["Content-Type", "Content-Encoding", "Trailer"].some(name => fields.has(name))) {
          throw new Error("Unexpected wallet read representation");
        }
      },
    }, () => undefined);
  } catch {
    return reject(signal.aborted ? 503 : 400);
  }

  const cookies = readCustomerCookies(request, config.owner);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const expected = readCustomerContext(request);
  if (expected === null) return reject(400);
  const bearer = cookies.access;

  try {
    const before = await readCurrentCustomer(config, bearer, signal);
    if (before.actorId !== expected || (cookies.actorId !== null && cookies.actorId !== before.actorId)) return reject(403);
    if (!(Date.parse(before.sessionExpiresAt) > Date.now())) return reject(401);
    signal.throwIfAborted();

    // Never infer session loss from financial owner refusal; verify Identity
    // even when WLT cannot confirm a result.
    let value: Awaited<ReturnType<typeof readCurrentCustomerWallet | typeof readCurrentCustomerWalletTransactions | typeof readCurrentCustomerOrderPaymentAllocation>> | null = null;
    let invalidRequest = false;
    try {
      if (payment) {
        const readback = await readCurrentCustomerOrderPaymentAllocation(origin, bearer, expected, payment.checkoutId, signal);
        if (!readback.allocation || readback.allocation.storeId === payment.storeId) value = readback;
      } else {
        value = kind === "transactions" ? await readCurrentCustomerWalletTransactions(origin, bearer, expected, signal, cursor)
          : await readCurrentCustomerWallet(origin, bearer, expected, signal);
      }
    } catch (cause) {
      invalidRequest = cause instanceof WltReadError && cause.status === 400;
    }

    signal.throwIfAborted();
    const after = await readCurrentCustomer(config, bearer, signal);
    if (after.actorId !== expected ||
      !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) return reject(401);
    signal.throwIfAborted();
    if (invalidRequest) return reject(400);
    if (!value || value.actorId !== expected) return reject(503);
    return Response.json(value, { headers });
  } catch (cause) {
    if (cause instanceof IdentityClientError && [400, 401, 403].includes(cause.status)) return reject(cause.status);
    return reject(503);
  }
}
