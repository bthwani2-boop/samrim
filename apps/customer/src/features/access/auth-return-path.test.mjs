import assert from "node:assert/strict";
import { test } from "node:test";
import { customerAuthDestination } from "./auth-return-path.ts";

test("Customer login continues only to exact admitted screens", () => {
  for (const path of ["/", "/account", "/wallet", "/addresses", "/orders", "/multi-store-checkout"]) {
    assert.equal(customerAuthDestination(path), path);
  }
});

test("Customer login resumes admitted Store-scoped screens with canonical selectors", () => {
  for (const storeId of ["store-a", "a".repeat(64)]) {
    for (const pathname of ["/cart/[storeId]", "/checkout", "/storefront/[storeId]"]) {
      assert.deepEqual(customerAuthDestination(pathname, storeId), { pathname, params: { storeId } });
    }
    assert.deepEqual(customerAuthDestination("/store/[id]", storeId), {
      pathname: "/store/[id]", params: { id: storeId },
    });
  }
});

test("Customer login rejects missing, ambiguous or malformed Store selectors", () => {
  for (const path of ["/cart/[storeId]", "/checkout", "/store/[id]", "/storefront/[storeId]"]) {
    for (const id of [undefined, null, "", "a".repeat(65), "UPPER", "store/a", "../wallet", "%2F", "store?a=1",
      "store#x", "store ", "store\n", ["store-a"], ["store-a", "store-b"], 1, true]) {
      assert.equal(customerAuthDestination(path, id), "/");
    }
  }
  for (const path of ["/account", "/wallet", "/addresses", "/orders", "/multi-store-checkout"]) {
    assert.equal(customerAuthDestination(path, "store-a"), "/");
  }
});

test("Customer login refuses external, encoded, ambiguous and unadmitted destinations", () => {
  for (const path of [
    "/api/customer-auth", "/wallet-cash-in", "/lab", "/verification", "/login",
    "//evil.test", "https://evil.test", "/%2f%2fevil", "/../wallet", "/../account",
    "/\\evil", "/orders?next=/wallet", "/orders#details", "/orders/", "/Orders",
    "/cart/store-a", "/checkout?storeId=store-a", "/storefront/store-a", "/store/store-a",
    " /orders", "/orders ", "/".repeat(301), "", null, undefined, 1, true,
    ["/wallet"], ["/checkout", "/cart/[storeId]"], { toString: () => "/wallet" },
  ]) {
    assert.equal(customerAuthDestination(path), "/");
    assert.equal(customerAuthDestination(path, "store-a"), "/");
  }
});

test("Customer login retains the exact public Offer only on admitted Store presentation routes", () => {
  for (const [pathname, key] of [["/store/[id]", "id"], ["/storefront/[storeId]", "storeId"]]) {
    assert.deepEqual(customerAuthDestination(pathname, "store-a", "offer-b"), {
      pathname, params: { [key]: "store-a", offer: "offer-b" },
    });
    for (const offer of [null, "", "a".repeat(65), "UPPER", "../private", "a/b", "%2F", "offer-a?next=/wallet", "offer-a\n", ["offer-a"], ["offer-a", "offer-b"], true, 1]) {
      assert.equal(customerAuthDestination(pathname, "store-a", offer), "/");
    }
    assert.equal(customerAuthDestination(pathname, ["store-a"], "offer-b"), "/");
  }
  for (const path of ["/", "/account", "/wallet", "/addresses", "/orders", "/multi-store-checkout", "/checkout", "/cart/[storeId]", "https://evil.test"]) {
    assert.equal(customerAuthDestination(path, undefined, "offer-b"), "/");
    assert.equal(customerAuthDestination(path, "store-a", "offer-b"), "/");
  }
});

test("Customer login resumes the Store and its admitted discovery filters together", () => {
  const browse = { city: "sanaa", vertical: "grocery", mode: "offers", q: "  حليب  " };
  for (const [pathname, key] of [["/store/[id]", "id"], ["/storefront/[storeId]", "storeId"]]) {
    assert.deepEqual(customerAuthDestination(pathname, "store-a", "offer-b", browse), {
      pathname, params: { [key]: "store-a", offer: "offer-b", ...browse, q: "حليب" },
    });
  }
  assert.deepEqual(customerAuthDestination("/store/[id]", "store-a", undefined, {
    ...browse, city: ["sanaa", "aden"],
  }), { pathname: "/store/[id]", params: { id: "store-a" } });
  assert.deepEqual(customerAuthDestination("/cart/[storeId]", "store-a", undefined, browse), {
    pathname: "/cart/[storeId]", params: { storeId: "store-a" },
  });
});
