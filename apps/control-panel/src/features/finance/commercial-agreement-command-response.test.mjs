import assert from "node:assert/strict";
import { test } from "node:test";
import { admitFinanceAgreementResponse } from "./commercial-agreement-command-response.ts";

const privateCache = "private, no-store, max-age=0";
const signal = () => new AbortController().signal;
function reply(status, text, cache = privateCache, extra = {}) {
  return new Response(text, { status, headers: { "Cache-Control": cache,
    ...(text === null ? {} : { "Content-Type": "application/json" }), ...extra } });
}

test("finance command admits only exact private BFF outcomes", async () => {
  assert.equal(await admitFinanceAgreementResponse(reply(204, null), signal()), "readback");
  for (const [status, code] of [[400, "INVALID_REQUEST"], [401, "UNAUTHENTICATED"], [403, "FORBIDDEN"],
    ...[400, 401, 403, 404, 409].map(status => [status, "AGREEMENT_COMMAND_REJECTED"])]) {
    assert.equal(await admitFinanceAgreementResponse(reply(status, JSON.stringify({ code })), signal()), "rejected");
  }
  for (const [status, body, cache, extra] of [
    [409, '{"code":"OPERATION_RESULT_UNKNOWN"}'],
    [403, '{"code":"UNAUTHENTICATED"}'],
    [409, '{"code":"AGREEMENT_COMMAND_REJECTED","extra":true}'],
    [409, '{"code":"OPERATION_RESULT_UNKNOWN","code":"AGREEMENT_COMMAND_REJECTED"}'],
    [409, 'not json'],
    [409, null],
    [409, '{"code":"AGREEMENT_COMMAND_REJECTED"}', "public, no-store"],
    [409, '{"code":"AGREEMENT_COMMAND_REJECTED"}', privateCache, {"Content-Type":"text/plain"}],
    [204, null, privateCache, {"Content-Length":"4"}],
    [204, null, "public, no-store"],
    [503, '{"code":"OPERATION_RESULT_UNKNOWN"}'],
    [409, " ".repeat(4097) + '{"code":"AGREEMENT_COMMAND_REJECTED"}'],
  ]) {
    assert.equal(await admitFinanceAgreementResponse(reply(status, body, cache, extra), signal()), "uncertain", `status ${status}, ${String(body).slice(0,100)}`);
  }
});

test("finance command cancellation releases a stalled denial and does not confirm it", async () => {
  const controller = new AbortController();
  let cancelled = 0;
  const stream = new ReadableStream({ cancel() { cancelled++; } });
  const response = new Response(stream, { status: 409, headers: { "Cache-Control": privateCache, "Content-Type": "application/json" } });
  const outcome = admitFinanceAgreementResponse(response, controller.signal);
  controller.abort();
  assert.equal(await outcome, "uncertain");
  assert.equal(cancelled, 1);
  assert.equal(await admitFinanceAgreementResponse(reply(204, null), controller.signal), "uncertain");
});
