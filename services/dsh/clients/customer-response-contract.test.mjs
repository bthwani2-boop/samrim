import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { dshOperations } from "./generated/dsh-operations.ts";

const entry = new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url);
function resolve(value, file) {
  while (value?.$ref) {
    const [relative, pointer] = value.$ref.split("#");
    file = new URL(relative || file.href, file);
    value = pointer.slice(1).split("/").reduce(
      (node, key) => node[key.replaceAll("~1", "/").replaceAll("~0", "~")],
      YAML.parse(readFileSync(file, "utf8")),
    );
  }
  return { value, file };
}

const read = {
  400: ["INVALID_REQUEST"],
  401: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
  403: ["UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
  503: ["OWNER_UNAVAILABLE", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"],
};
const writeUnavailable = [...read[503], "OPERATION_RESULT_UNKNOWN"];
const write = {
  ...read,
  401: [...read[401], "UNAUTHORIZED"],
  403: [...read[403], "UNAUTHORIZED"],
  503: writeUnavailable,
};
const merchandiseConflict = [
  "CART_VERSION_CONFLICT", "CART_EMPTY_OR_TOO_LARGE",
  "CART_LINE_UNAVAILABLE", "MERCHANDISE_AMOUNT_OUT_OF_RANGE",
];
const paths = YAML.parse(readFileSync(entry, "utf8")).paths;
const cart = "/v1/carts/{storeID}";
const address = "/v1/addresses/{addressID}";
const favorites = "/v1/customers/me/favorite-stores";

for (const [route, method, id, errors, alternateSecurity] of [
  ["/v1/carts", "get", "listCurrentCustomerCarts", read, { BrowserOwnerGrant: [] }],
  [cart, "get", "getCurrentCustomerCart", read, { BrowserOwnerGrant: [] }],
  [cart, "put", "replaceCurrentCustomerCart", {
    ...write, 404: ["STORE_OR_OFFER_NOT_AVAILABLE"], 409: ["CART_VERSION_OR_OPERATION_CONFLICT"],
  }, { BrowserOwnerGrant: [] }],
  [cart + "/merchandise-estimate", "get", "estimateCurrentCustomerCartMerchandise", {
    ...read, 409: merchandiseConflict,
  }, { BrowserOwnerGrant: [] }],
  [cart + "/checkout-review", "post", "reviewCurrentCustomerCheckout", {
    ...read, 409: [...merchandiseConflict, "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE",
      "ADDRESS_VERSION_CONFLICT", "SALES_CHANNEL_NOT_ELIGIBLE"],
  }],
  [cart + "/checkout-intents/{operationID}", "post", "recordCurrentCustomerCheckoutIntent", {
    ...read, 503: writeUnavailable, 409: [...merchandiseConflict, "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE",
      "ADDRESS_VERSION_CONFLICT", "ADDRESS_UNSERVICEABLE", "SALES_CHANNEL_NOT_ELIGIBLE", "CHECKOUT_INTENT_CONFLICT"],
  }, { BrowserOwnerGrant: [] }],
  ["/v1/customers/me/multi-store-checkouts/{operationID}", "post", "recordCurrentCustomerCheckoutComposition", { ...read, 503: writeUnavailable, 409: ["CHECKOUT_COMPOSITION_CONFLICT"] }],
  ["/v1/customers/me/multi-store-checkouts/{operationID}", "get", "readCurrentCustomerCheckoutComposition", { ...read, 404: ["CHECKOUT_COMPOSITION_NOT_FOUND"] }],
  [cart + "/checkout-intents", "get", "listCurrentCustomerCheckoutIntents", read, { BrowserOwnerGrant: [] }],
  [cart + "/checkout-intents/{operationID}", "get", "readCurrentCustomerCheckoutIntent", {
    ...read, 404: ["CHECKOUT_INTENT_NOT_FOUND"],
  }, { BrowserOwnerGrant: [] }],
  [cart + "/serviceability", "get", "evaluateCurrentCustomerDeliveryAddress", read],
  ["/v1/addresses", "get", "listCurrentCustomerAddresses", read],
  [address, "get", "getCurrentCustomerAddress", { ...read, 404: ["ADDRESS_NOT_FOUND"] }],
  [address, "put", "saveCurrentCustomerAddress", {
    ...write, 404: ["CITY_UNAVAILABLE"], 409: ["ADDRESS_VERSION_CONFLICT"],
  }],
  [favorites, "get", "listCurrentCustomerFavoriteStores", read],
  [favorites + "/{storeID}", "get", "getCurrentCustomerFavoriteStore", read],
  [favorites + "/{storeID}", "put", "setCurrentCustomerFavoriteStore", {
    ...read, 404: ["STORE_UNAVAILABLE"], 503: writeUnavailable,
  }],
]) {
  test("private Customer response contract: " + id, () => {
    const group = resolve(paths[route], entry);
    const operation = group.value[method];
    assert.equal(operation.operationId, id);
    assert.deepEqual(dshOperations[id], { method: method.toUpperCase(), path: route });
    assert.deepEqual(operation.security, [{ OpaqueSession: [] }, ...(alternateSecurity ? [alternateSecurity] : [])]);
    assert.deepEqual(Object.keys(operation.responses).sort(), ["200", ...Object.keys(errors)].sort());
    for (const [status, item] of Object.entries(operation.responses)) {
      const response = resolve(item, group.file);
      const headers = response.value.headers;
      const expectHeader = (name, value) => {
        const header = resolve(headers[name], response.file).value;
        assert.equal(header.required, true);
        assert.equal(header.schema.const, value);
      };
      expectHeader("Cache-Control", "no-store");
      expectHeader("X-Content-Type-Options", "nosniff");
      if (status === "401") expectHeader("WWW-Authenticate", 'Bearer realm="dsh"');
      else assert.equal(headers["WWW-Authenticate"], undefined);
      if (status === "200") continue;
      const schema = resolve(response.value.content["application/json"].schema, response.file).value;
      assert.equal(schema.type, "object");
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, ["error"]);
      const error = schema.properties.error;
      assert.deepEqual([...(error.enum ?? [error.const])].sort(), [...errors[status]].sort());
    }
  });
}
