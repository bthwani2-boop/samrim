import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { readLinkedOffer, resolvePublicStoreDetail } from "./store-detail-loader.ts";

const store = Object.freeze({ id: "store-1", name: "متجر", cityId: "sanaa", verticalId: "grocery", orderabilityStatus: "OPERATIONALLY_UNAVAILABLE", orderingAvailable: false });
const offer = Object.freeze({ id: "offer-1", storeId: store.id, name: "منتج", variantId: "variant-1", priceYer: "1500", available: true });
const page = Object.freeze({ items: Object.freeze([offer]), nextCursor: "opaque-cursor", revision: 3 });
test("verified Store and Offer reads preserve the current revision and cursor", async () => {
  assert.deepEqual(await resolvePublicStoreDetail(Promise.resolve(store), Promise.resolve(page)), {
    store, offers: page.items, nextCursor: page.nextCursor, offersRevision: page.revision,
  });
});

test("Offer failures retain only the separately verified Store, never a successful empty snapshot", async () => {
  for (const reason of [new DshPublicError(0, "OWNER_NETWORK_UNAVAILABLE"), new DshPublicError(502, "OWNER_RESPONSE_INVALID"), null]) {
    assert.deepEqual(await resolvePublicStoreDetail(Promise.resolve(store), Promise.reject(reason)), {
      store, offers: [], offersError: reason instanceof DshPublicError ? reason.code : "UNKNOWN",
    });
  }
});

test("publication denial from either owner read invalidates the other verified result", async () => {
  const denied = new DshPublicError(404, "NOT_FOUND");
  await assert.rejects(resolvePublicStoreDetail(Promise.reject(denied), Promise.resolve(page)), (error) => error === denied);
  await assert.rejects(resolvePublicStoreDetail(Promise.resolve(store), Promise.reject(denied)), (error) => error === denied);
});

test("publication denial from either read does not await an unresolved sibling", async () => {
  const denied = new DshPublicError(404, "NOT_FOUND");
  for (const denyStore of [true, false]) {
    const pending = Promise.withResolvers();
    const result = denyStore
      ? resolvePublicStoreDetail(Promise.reject(denied), pending.promise)
      : resolvePublicStoreDetail(pending.promise, Promise.reject(denied));
    let timer;
    try {
      await assert.rejects(Promise.race([result, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("waited for unresolved owner read")), 1000);
      })]), (error) => error === denied);
    } finally {
      clearTimeout(timer);
      pending.resolve(denyStore ? page : store);
    }
  }
});

test("an exact Offer link never treats an invalid route as the full directory", async () => {
  assert.equal(readLinkedOffer(undefined), undefined);
  assert.equal(readLinkedOffer("offer-a"), "offer-a");
  for (const invalid of ["", ["offer-a"], "../private", "UPPER", null]) {
    assert.equal(readLinkedOffer(invalid), null);
  }
  assert.deepEqual(await resolvePublicStoreDetail(Promise.resolve(store), Promise.resolve({items: [offer]})), {
    store, offers: [offer], nextCursor: undefined, offersRevision: undefined,
  });
});
