import assert from "node:assert/strict";
import { test } from "node:test";
import { presentCatalogOffer } from "./price-format.ts";

const offer = Object.freeze({ id: "offer-a", storeId: "store-a", name: "Product", variantId: "variant-a", priceYer: 500, available: true });
const line = Object.freeze({ offerId: "offer-a", variantId: "variant-a", name: "Product", quantity: 2, previewUnitYer: "550", previewAvailable: true });
const yer = amount => BigInt(amount).toLocaleString("ar-YE") + " ريال يمني";

test("public catalog renders only valid owner-confirmed prices exactly", () => {
  const maxPrice = 9223372036854775807n;
  for (const priceYer of [500, Number.MAX_SAFE_INTEGER, "9007199254740992", maxPrice.toString()]) {
    assert.deepEqual(presentCatalogOffer({ ...offer, priceYer }), {
      priceText: yer(priceYer), quantity: 0, canAdjustOffer: true,
    });
  }
  for (const priceYer of [0, -1, NaN, 1.5, Infinity, Number(maxPrice), "500", (maxPrice + 1n).toString()]) {
    assert.throws(() => presentCatalogOffer({ ...offer, priceYer }), /INVALID_DSH_PRICE/);
    assert.throws(() => presentCatalogOffer({ ...offer, priceYer }, line), /INVALID_DSH_PRICE/);
  }
});

test("matching cart preview retains its decimal representation and is explicitly identified", () => {
  for (const previewUnitYer of ["0", "550", "9007199254740991", "9007199254740992", "9223372036854775807"]) {
    const cartLine = Object.freeze({ ...line, previewUnitYer });
    assert.deepEqual(presentCatalogOffer(offer, cartLine), {
      priceText: yer(previewUnitYer) + " — معاينة السلة", quantity: 2, canAdjustOffer: true,
    });
    assert.equal(cartLine.previewUnitYer, previewUnitYer);
    assert.equal(offer.priceYer, 500);
  }
  assert.throws(() => presentCatalogOffer(offer, { ...line, previewUnitYer: "05" }), /INVALID_YER_AMOUNT/);
});

test("unavailable or foreign cart previews cannot replace public prices", () => {
  assert.deepEqual(presentCatalogOffer(offer, { ...line, previewAvailable: false }), {
    priceText: yer(500), quantity: 2, canAdjustOffer: true,
  });
  for (const foreign of [{ ...line, offerId: "offer-b" }, { ...line, variantId: "variant-b" }]) {
    assert.deepEqual(presentCatalogOffer(offer, foreign), {
      priceText: yer(500), quantity: 0, canAdjustOffer: false,
    });
  }
});
