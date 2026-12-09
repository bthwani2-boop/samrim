import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";
import { isCityDeliveryPolicyPreview } from "./city-policies.ts";
import { parseDeliveryServiceability } from "./customer-addresses.ts";
import { parseCustomerCart, parseCustomerCartMerchandiseEstimate } from "./customer-cart.ts";
import { isAdvisoryDistanceFee } from "./delivery-fee.ts";
import { parseMerchantCatalogDraftHistory, parseMerchantCatalogPage, validMerchantCatalogDraft } from "./merchant-catalog.ts";
import { isPublicOfferPriceYer } from "./public-discovery.ts";
import { isDshInt64Yer } from "./wire-values.ts";

const root = YAML.parse(readFileSync(new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url), "utf8"));
const catalog = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/catalog.yaml", import.meta.url), "utf8"));
const schemas = root.components.schemas;
const catalogSchemas = catalog.components.schemas;
const importSchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/catalog-imports.yaml", import.meta.url), "utf8")).components.schemas;
const cartSchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/cart.yaml", import.meta.url), "utf8")).components.schemas;
const offerSchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/offers.yaml", import.meta.url), "utf8")).components.schemas;
const policySchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/operational-policies.yaml", import.meta.url), "utf8")).components.schemas;
const max = 9223372036854775807n;
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const maxQuantity = 2147483647n;
const maxFee = maxQuantity * 100000n;
const reference = (name, document = "../dsh.openapi.yaml") => ({ $ref: document + "#/components/schemas/" + name });
const positive = () => new RegExp(schemas.PositiveInt64Yer.pattern, "u");

test("all DSH int64 price and merchandise fields use their canonical exact monetary schemas", () => {
  for (const [schema, field] of [
    [catalogSchemas.MerchantCatalogDraftEditChange, "priceYer"], [catalogSchemas.MerchantCatalogDraftChange, "priceYer"],
    [cartSchemas.CustomerCartMerchandiseEstimateLine, "unitYer"], [cartSchemas.CustomerCartMerchandiseEstimateLine, "lineTotalYer"],
    [cartSchemas.CustomerCartMerchandiseEstimate, "merchandiseSubtotalYer"], [offerSchemas.PublicOfferEstimate, "unitYer"],
  ]) assert.deepEqual(schema.properties[field], reference("PositiveInt64Yer"));
  for (const [schema, field] of [[catalogSchemas.MerchantCatalogOffer, "priceYer"], [cartSchemas.CustomerCartLine, "previewUnitYer"]])
    assert.deepEqual(schema.properties[field], reference("NonnegativeInt64Yer"));
  const history = catalog.paths["/v1/stores/{storeID}/catalog/{offerID}/draft-history"].get.responses["200"].content["application/json"].schema.properties.entries.items.properties;
  assert.equal(catalogSchemas.MerchantCatalogOffer.properties.draftVersion.maximum, Number.MAX_SAFE_INTEGER);
  assert.equal(catalogSchemas.MerchantCatalogOffer.properties.stockUnits.maximum, 2147483647);
  assert.equal(catalogSchemas.MerchantCatalogDraftEditChange.properties.expectedVersion.maximum, Number.MAX_SAFE_INTEGER - 1);
  assert.equal(importSchemas.MerchantCatalogImportResult.properties.outcomes.items.properties.resultVersion.maximum, Number.MAX_SAFE_INTEGER);
  for (const field of ["totalOffers", "publishedOffers", "availableOffers", "unavailableOffers", "stockoutOffers"])
    assert.equal(catalogSchemas.MerchantInventorySummary.properties[field].maximum, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(history.previousPriceYer, { $ref: "../dsh.openapi.yaml#/components/schemas/NonnegativeInt64Yer" });
  assert.deepEqual(history.priceYer, { $ref: "../dsh.openapi.yaml#/components/schemas/PositiveInt64Yer" });
  assert.deepEqual(schemas.NonnegativeInt64Yer.anyOf, [{ const: "0" }, reference("PositiveInt64Yer", "")]);
  // Import rows carry raw source text for owner per-row validation; they are not accepted price commands.
  assert.deepEqual(importSchemas.MerchantCatalogImportChange.properties.rows.items.properties.priceYer, { type: "string", maxLength: 128 });
});

test("positive price schema agrees with native SDK and exact int64 at every decimal boundary", () => {
  const rule = positive();
  const values = ["0", "1", String(max - 1n), String(max), String(max + 1n), "9999999999999999999",
    "", "01", "+1", "-1", "1.0", "1e2", " 1", "1\n", "١"];
  for (let digit = 1n; digit <= 19n; digit++) {
    const power = 10n ** digit;
    values.push(String(power - 1n), String(power), String(power + 1n));
  }
  for (let i = 0; i < String(max).length; i++) {
    const prefix = String(max).slice(0, i);
    const suffix = String(max).length - i - 1;
    for (let d = 0; d <= 9; d++) {
      values.push(prefix + d + "0".repeat(suffix), prefix + d + "9".repeat(suffix));
    }
  }
  for (const priceYer of values) {
    const expected = /^[1-9][0-9]*$/.test(priceYer) && BigInt(priceYer) <= max;
    assert.equal(rule.test(priceYer), expected, priceYer);
    assert.equal(validMerchantCatalogDraft({ operationId: "operation-1", name: "item", priceYer, stockUnits: 1 }), expected, priceYer);
  }
  const estimate = (price) => ({ actorId: "actor", storeId: "store", cartVersion: 1, checkoutReady: false,
    lines: [{ offerId: "offer", variantId: "variant", quantity: 1, unitYer: price, lineTotalYer: price }],
    merchandiseSubtotalYer: price });
  assert.equal(parseCustomerCartMerchandiseEstimate(estimate(String(max)), "store", "actor", 1).merchandiseSubtotalYer, String(max));
  assert.throws(() => parseCustomerCartMerchandiseEstimate(estimate(String(max + 1n)), "store", "actor", 1));
  const cart = (price) => ({ actorId: "actor", storeId: "store", version: 1,
    lines: [{ offerId: "offer", variantId: "variant", name: "item", quantity: 1, previewUnitYer: price, previewAvailable: false }] });
  assert.equal(parseCustomerCart(cart("0"), "store", "actor").lines[0].previewUnitYer, "0");
  assert.throws(() => parseCustomerCart(cart(String(max + 1n)), "store", "actor"));
  const merchantOffer = { id: "offer", storeId: "store", productId: "product", name: "item",
    variantId: "variant", stockUnits: 0, draftVersion: 1, draftEditable: true, productActive: false,
    variantSellable: false, requiredAttributesValid: false, published: false, available: false };
  const page = priceYer => ({actorId:"actor",storeId:"store",items:[{...merchantOffer,priceYer}]});
  const history = (previousPriceYer, priceYer) => ({actorId:"actor",storeId:"store",offerId:"offer",
    entries:[{version:2,previousPriceYer,priceYer,previousStockUnits:0,stockUnits:1,committedAt:"2026-01-01T00:00:00Z"}]});
  function verify(operation, valid, label) {
    if (valid) assert.doesNotThrow(operation, label);
    else assert.throws(operation, {code:"OWNER_RESPONSE_INVALID"}, label);
  }
  for (const value of [...new Set(values), null, undefined, 1, {}, "1\r", "1\u2028", "1\u2029", "0\n", "\u00001"]) {
    const pos = typeof value === "string" && rule.test(value);
    const nonneg = value === "0" || pos;
    assert.equal(isDshInt64Yer(value),pos);
    assert.equal(isDshInt64Yer(value,true),nonneg);
    verify(()=>parseCustomerCart(cart(value),"store","actor"),nonneg,"cart");
    verify(()=>parseCustomerCartMerchandiseEstimate(estimate(value),"store","actor",1),pos,"estimate");
    verify(()=>parseMerchantCatalogPage(page(value),"actor","store"),nonneg,"catalog");
    verify(()=>parseMerchantCatalogDraftHistory(history(value,"1"),"actor","store","offer"),nonneg,"previous price");
    verify(()=>parseMerchantCatalogDraftHistory(history("0",value),"actor","store","offer"),pos,"new price");
    assert.equal(isPublicOfferPriceYer(value), typeof value === "number" ? Number.isSafeInteger(value) && value > 0 : pos && BigInt(value) > safe);
  }
});

test("public price keeps canonical numeric versus string split and wider estimate and fee bounds", () => {
  const [numeric, textual] = offerSchemas.PublicOffer.properties.priceYer.oneOf;
  assert.deepEqual(numeric, { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(textual.allOf[0], reference("PositiveInt64Yer"));
  const safeRule = new RegExp(textual.allOf[1].not.pattern, "u");
  for (const value of ["0", "1", String(safe), String(safe + 1n), String(max), String(max + 1n), "01", "1\n"]) {
    assert.equal(positive().test(value) && !safeRule.test(value), isPublicOfferPriceYer(value), value);
  }
  assert.deepEqual(offerSchemas.PublicOfferEstimate.properties.subtotalYer, reference("PublicOfferSubtotalYer"));
  const subtotal = new RegExp(offerSchemas.PublicOfferSubtotalYer.pattern, "u");
  assert.equal(subtotal.test("0"), false);
  assert.equal(subtotal.test(String(max * maxQuantity)), true);
  assert.equal(subtotal.test(String(max * maxQuantity + 1n)), false);
  assert.deepEqual(policySchemas.CityDeliveryPolicyPreview.properties.feeYer, reference("AdvisoryDistanceFeeYer"));
  assert.deepEqual(schemas.CustomerDistanceFeeEstimate.properties.feeYer, reference("AdvisoryDistanceFeeYer", ""));
  assert.equal(cartSchemas.CustomerCheckoutReview.properties.distanceFeeEstimate.$ref, reference("CustomerDistanceFeeEstimate").$ref);
  assert.deepEqual(schemas.CustomerDeliveryServiceability.properties.distanceFeeEstimate, reference("CustomerDistanceFeeEstimate", ""));
  const fee = new RegExp(schemas.AdvisoryDistanceFeeYer.pattern, "u");
  assert.equal(fee.test("0"), true);
  assert.equal(fee.test(String(maxFee)), true);
  assert.equal(fee.test(String(maxFee + 1n)), false);
  const input = { expectedVersion: 1, radiusMetres: Number(maxQuantity), distanceMetres: Number(maxQuantity),
    distanceBands: [{ upToMeters: null, ratePerKmMinor: 100000000 }] };
  const preview = (feeYer) => ({ cityId: "sanaa", version: 1, radiusMetres: input.radiusMetres,
    distanceMetres: input.distanceMetres, feeYer, payable: false });
  assert.equal(isCityDeliveryPolicyPreview(preview(String(maxFee)), "sanaa", input), true);
  assert.equal(isCityDeliveryPolicyPreview(preview(String(maxFee + 1n)), "sanaa", input), false);
});

test("all advisory fee consumers enforce the same owner distance-dependent bounds", () => {
  const addressId = "addr-00000000000000000000000000000001";
  const actor = "customer-a";
  const store = "store-a";
  for (const [distanceMetres, feeYer, valid] of [
    [0, "0", true], [0, "1", false], [1, "0", false], [1, "1", true],
    [1, "100000", true], [1, "100001", false],
    [1000, "1", true], [1001, "1", false], [1001, "2", true],
    [2147483647, "2147483", false], [2147483647, "2147484", true],
    [2147483647, "214748364700000", true], [2147483647, "214748364700001", false],
    [1, "01", false], [1, "1\n", false], [1, 1, false],
  ]) {
    const radiusMetres = 2147483647;
    const input = { expectedVersion: 1, radiusMetres, distanceMetres,
      distanceBands: [{ upToMeters: null, ratePerKmMinor: 1 }] };
    const preview = { cityId: "sanaa", version: 1, radiusMetres, distanceMetres, feeYer, payable: false };
    const receipt = { actorId: actor, storeId: store, addressId, status: "SERVICEABLE",
      evidence: { storeCityId: "sanaa", addressCityId: "sanaa", addressVersion: 1, policyVersion: 1, radiusMetres, distanceMetres },
      distanceFeeEstimate: { policyVersion: 1, distanceMetres, feeYer } };
    assert.equal(isAdvisoryDistanceFee(feeYer, distanceMetres), valid);
    assert.equal(isCityDeliveryPolicyPreview(preview, "sanaa", input), valid);
    if (valid) assert.deepEqual(parseDeliveryServiceability(receipt, actor, store, addressId), receipt);
    else assert.throws(() => parseDeliveryServiceability(receipt, actor, store, addressId), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
  for (const distance of [-1, 1.5, 2147483648, NaN, Infinity, "1"]) {
    assert.equal(isAdvisoryDistanceFee("1", distance), false);
  }
});
