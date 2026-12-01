import { IdentityClientError } from "@bthwani/identity";
import { readCurrentCustomerWallet, readCurrentCustomerWalletTransactions, WltReadError } from "@bthwani/wlt";
import { readCustomerCookies } from "../access/customer-session-cookie.ts";
import { customerWebConfig, readCurrentCustomer, trustedCustomerRequest } from "../access/customer-web-boundary.ts";

const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const reject = (status: number) => Response.json({ error: status === 400 ? "INVALID_REQUEST"
  : status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE" }, { status, headers });

// This is only the browser's cookie-to-owner boundary. No financial logic,
// credential issuance or database access is permitted here.
export async function handleWalletOwnerRead(request: Request, history: boolean): Promise<Response> {
  const config = customerWebConfig();
  const origin = process.env.BTHWANI_ISOLATED_WLT_ORIGIN;
  if (!config || typeof origin !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return reject(503);
  let owner: URL;
  try { owner = new URL(origin); } catch { return reject(503); }
  if (owner.origin !== origin || owner.port === new URL(config.owner).port ||
    owner.port === new URL(config.browser).port) return reject(503);
  const path = history ? "/api/customer-auth/wallet-transactions" : "/api/customer-auth/wallet";
  if (!trustedCustomerRequest(request, config, "GET", path, history)) return reject(403);
  if (request.body !== null || ![null, "0"].includes(request.headers.get("Content-Length")) ||
    request.headers.has("Transfer-Encoding")) return reject(400);
  const query = new URL(request.url).searchParams;
  const cursor = query.get("cursor");
  if (query.size !== (cursor === null ? 0 : 1) || (!history && query.size !== 0) ||
      (cursor !== null && !/^[A-Za-z0-9_-]{20,240}$/.test(cursor))) return reject(400);
  const cookies = readCustomerCookies(request);
  if (!cookies) return reject(400);
  if (!cookies.access) return reject(401);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  try {
    const before = await readCurrentCustomer(config, cookies.access, signal);
    // WLT owns the financial read, never session admission. Keep its outcome
    // separate until the current Identity Customer has been verified again.
    let value: Awaited<ReturnType<typeof readCurrentCustomerWallet | typeof readCurrentCustomerWalletTransactions>> | null = null;
    let invalidRequest = false;
    try {
      value = history ? await readCurrentCustomerWalletTransactions(origin, cookies.access, signal, cursor ?? undefined)
        : await readCurrentCustomerWallet(origin, cookies.access, signal);
    } catch (cause) {
      invalidRequest = cause instanceof WltReadError && cause.status === 400;
    }
    signal.throwIfAborted();
    const after = await readCurrentCustomer(config, cookies.access, signal);
    if (after.actorId !== before.actorId ||
      !(Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt)) > Date.now())) return reject(401);
    signal.throwIfAborted();
    if (invalidRequest) return reject(400);
    if (!value || value.actorId !== before.actorId) return reject(503);
    return Response.json(value, { headers });
  } catch (cause) {
    if (cause instanceof IdentityClientError && [400, 401, 403].includes(cause.status)) return reject(cause.status);
    return reject(503);
  }
}
