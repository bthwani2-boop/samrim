import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { PUT } from "../../apps/customer/app/api/customer-auth/favorite-stores+api.ts";
import { POST } from "../../apps/customer/app/api/customer-auth/notifications+api.ts";

const appRequire = createRequire(new URL("../../apps/customer/package.json", import.meta.url));
const expoRequire = createRequire(appRequire.resolve("expo/package.json"));
const cliRequire = createRequire(expoRequire.resolve("@expo/cli/package.json"));
const { convertRequest, respond } = cliRequire("expo-server/adapter/http");

const operations = [
  { method: "PUT", path: "/api/customer-auth/favorite-stores?storeId=store-a&favorite=true", handle: PUT },
  { method: "POST", path: "/api/customer-auth/notifications?eventId=captain-standing-2", handle: POST },
];

function send(origin, operation, headers, body) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(origin + operation.path, {
      method: operation.method,
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Customer-Context": "synthetic-customer", ...headers },
      signal: AbortSignal.timeout(5000),
    }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve([response.statusCode, JSON.parse(text).error]));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("Expo admits empty Customer mutations to authentication and refuses nonempty requests", async t => {
  const server = createServer(async (incoming, outgoing) => {
    try {
      const operation = operations.find(item => item.method === incoming.method && item.path === incoming.url);
      assert.ok(operation);
      const request = convertRequest(incoming, outgoing);
      await respond(outgoing, await operation.handle(request), { signal: request.signal });
    } catch (error) {
      outgoing.destroy(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const ownerPorts = [1, 2, 3].filter(port => port !== server.address().port);
  const configuration = {
    BTHWANI_ISOLATED_TEST_MODE: "true",
    BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: origin,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: `http://127.0.0.1:${ownerPorts[0]}`,
    BTHWANI_ISOLATED_DSH_ORIGIN: `http://127.0.0.1:${ownerPorts[1]}`,
  };
  const previous = Object.entries(configuration).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, configuration);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const operation of operations) {
    await t.test(operation.method, async () => {
      assert.deepEqual(await send(origin, operation, { "Content-Length": "0" }), [401, "UNAUTHORIZED"]);
      assert.deepEqual(await send(origin, operation, { "Content-Length": "1" }, "x"), [400, "INVALID_REQUEST"]);
      assert.deepEqual(await send(origin, operation, { "Content-Length": "0", "Content-Encoding": "gzip" }), [400, "INVALID_REQUEST"]);
    });
  }
});
