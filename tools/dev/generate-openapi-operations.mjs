#!/usr/bin/env node
// Owner-local contract admission and deterministic operation projection.
// OpenAPI grammar and semantic lint belong to the pinned native Redocly CLI.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";
import { readVerifiedFile, samePath } from "../security/verify-secrets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const owners = ["identity", "dsh", "wlt"];
const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const decoder = new TextDecoder("utf-8", { fatal: true });

// Security compatibility floor: no existing protected operation may become
// public via regeneration. New public admission requires explicit owner review.
const publicOperations = new Map(Object.entries({
  identity: [
    ["GET", "/health", "getIdentityDevelopmentHealth"],
    ["POST", "/v1/customer-auth/phone-challenges", "issueCustomerPhoneChallenge"],
    ["POST", "/v1/customer-auth/phone-verification", "verifyCustomerPhoneChallenge"],
    ["POST", "/v1/browser/sessions/phone-verification", "verifyBrowserPhoneSession"],
    ["POST", "/v1/browser/operators/passkey/bootstrap/options", "beginBrowserOperatorBootstrap"],
    ["POST", "/v1/browser/operators/passkey/bootstrap", "finishBrowserOperatorBootstrap"],
    ["POST", "/v1/browser/operators/passkey/recovery/options", "beginBrowserOperatorRecovery"],
    ["POST", "/v1/browser/operators/passkey/recovery", "finishBrowserOperatorRecovery"],
    ["POST", "/v1/browser/sessions/passkey/options", "beginBrowserOperatorPasskey"],
    ["POST", "/v1/browser/sessions/passkey", "finishBrowserOperatorPasskey"],
    ["POST", "/v1/operators/passkey/authentication/options", "beginOperatorPasskeyAuthentication"],
    ["POST", "/v1/operators/passkey/authentication", "finishOperatorPasskeyAuthentication"],
    ["POST", "/v1/operators/passkey/bootstrap/options", "beginInitialOperatorPasskeyRegistration"],
    ["POST", "/v1/operators/passkey/bootstrap", "finishInitialOperatorPasskeyRegistration"],
    ["POST", "/v1/operators/passkey/recovery/options", "beginExistingOperatorPasskeyRecovery"],
    ["POST", "/v1/operators/passkey/recovery", "finishExistingOperatorPasskeyRecovery"],
  ],
  dsh: [
    ["GET", "/health", "dshHealth"],
    ["GET", "/v1/public/cities", "listPublicCities"],
    ["GET", "/v1/public/verticals", "listPublicVerticals"],
    ["GET", "/v1/public/stores", "listPublicStores"],
    ["GET", "/v1/public/stores/{id}", "getPublicStore"],
    ["GET", "/v1/public/offers", "listMarketplaceOffers"],
    ["GET", "/v1/public/stores/{id}/offers", "listPublicOffers"],
    ["GET", "/v1/public/stores/{id}/offers/{offerId}", "getPublicOffer"],
    ["GET", "/v1/public/stores/{id}/offers/{offerId}/estimate", "estimatePublicOffer"],
    ["POST", "/v1/captain-interest", "submitPublicCaptainInterest"],
  ],
  wlt: [["GET", "/health", "getWltDevelopmentHealth"]],
}).map(([owner, rows]) => [owner, new Set(rows.map(row => JSON.stringify(row)))]));

// Only these exact Identity operations admit browser-cookie authority. Native
// operations retain the bearer compatibility floor.
const browserAccess = ["Customer", "Merchant", "Captain", "Operator"].map(role => ({ ["Browser" + role + "Access"]: [] }));
const browserRefresh = ["Customer", "Merchant", "Captain", "Operator"].map(role => ({ ["Browser" + role + "Refresh"]: [] }));
const dshBrowserOwnerOperations = new Set([
  ["GET", "/v1/operators/stores/{storeID}/financial-standing", "getOperatorStoreFinancialStanding"],
  ["GET", "/v1/addresses", "listCurrentCustomerAddresses"],
  ["GET", "/v1/addresses/{addressID}", "getCurrentCustomerAddress"],
  ["PUT", "/v1/addresses/{addressID}", "saveCurrentCustomerAddress"],
  ["GET", "/v1/carts/{storeID}/serviceability", "evaluateCurrentCustomerDeliveryAddress"],
  ["POST", "/v1/carts/{storeID}/checkout-review", "reviewCurrentCustomerCheckout"],
  ["GET", "/v1/customers/me/multi-store-checkouts/{operationID}", "readCurrentCustomerCheckoutComposition"],
  ["POST", "/v1/customers/me/multi-store-checkouts/{operationID}", "recordCurrentCustomerCheckoutComposition"],
  ["GET", "/v1/customers/me/favorite-stores", "listCurrentCustomerFavoriteStores"],
  ["GET", "/v1/customers/me/favorite-stores/{storeID}", "getCurrentCustomerFavoriteStore"],
  ["PUT", "/v1/customers/me/favorite-stores/{storeID}", "setCurrentCustomerFavoriteStore"],
  ["GET", "/v1/stores/mine", "listCurrentMerchantStores"],
  ["GET", "/v1/stores/{storeID}/profile", "getMerchantStoreProfile"],
  ["PATCH", "/v1/stores/{storeID}/profile", "changeMerchantStoreProfile"],
  ["GET", "/v1/stores/{storeID}/availability", "getStoreOperationalAvailability"],
  ["PATCH", "/v1/stores/{storeID}/availability", "updateStoreOperationalAvailability"],
  ["GET", "/v1/stores/registration-options", "getMerchantStoreRegistrationOptions"],
  ["POST", "/v1/stores", "registerMerchantStore"],
  ["GET", "/v1/store-registration-receipts/{operationID}", "getMerchantStoreRegistrationReceipt"],
  ["GET","/v1/stores/{storeID}/catalog","listCurrentMerchantStoreCatalog"],
  ["POST","/v1/stores/{storeID}/catalog","createCurrentMerchantCatalogDraft"],
  ["GET","/v1/stores/{storeID}/catalog/shared-variants","listCurrentMerchantSharedVariants"],
  ["POST","/v1/stores/{storeID}/catalog/shared-offers","attachCurrentMerchantSharedVariant"],
  ["PATCH","/v1/stores/{storeID}/catalog/{offerID}","updateCurrentMerchantCatalogDraft"],
  ["GET","/v1/stores/{storeID}/catalog/{offerID}/draft-history","readCurrentMerchantCatalogDraftHistory"],
  ["GET","/v1/stores/{storeID}/inventory-summary","readCurrentMerchantInventorySummary"],
  ["GET","/v1/stores/{storeID}/catalog-imports/{runID}","readMerchantCatalogImport"],
  ["PUT","/v1/stores/{storeID}/catalog-imports/{runID}","startMerchantCatalogImport"],
  ["PATCH","/v1/stores/{storeID}/catalog-imports/{runID}","advanceMerchantCatalogImport"],
  ["GET","/v1/stores/{storeID}/employees","listMerchantEmployees"],
  ["POST","/v1/stores/{storeID}/employees","registerMerchantEmployee"],
  ["GET","/v1/stores/{storeID}/employees/{id}","getMerchantEmployee"],
  ["PATCH","/v1/stores/{storeID}/employees/{id}","changeMerchantEmployeeProfile"],
  ["GET","/v1/stores/{storeID}/employees/{id}/profile-changes","listMerchantEmployeeProfileChanges"],
  ["GET","/v1/stores/{storeID}/employees/{id}/registration-audit","getMerchantEmployeeRegistrationAudit"],
  ["GET","/v1/operators/employees","listCompanyEmployees"],
  ["POST","/v1/operators/employees","registerCompanyEmployee"],
  ["GET","/v1/operators/employees/{id}","getCompanyEmployee"],
  ["PATCH","/v1/operators/employees/{id}","changeCompanyEmployeeProfile"],
  ["GET","/v1/operators/employees/{id}/profile-changes","listCompanyEmployeeProfileChanges"],
  ["GET","/v1/operators/employees/{id}/registration-audit","getCompanyEmployeeRegistrationAudit"],
  ["GET", "/v1/operators/cities/{cityID}/store-availability-policy", "getCityStoreOperationalPolicy"],
  ["PATCH", "/v1/operators/cities/{cityID}/store-availability-policy", "replaceCityStoreOperationalPolicy"],
  ["GET", "/v1/operators/cities/{cityID}/store-availability-policy/history", "listCityStoreOperationalPolicyHistory"],
  ["GET", "/v1/operators/cities/{cityID}/delivery-policy", "getCityDeliveryPolicy"],
  ["PATCH", "/v1/operators/cities/{cityID}/delivery-policy", "replaceCityDeliveryPolicy"],
  ["POST", "/v1/operators/cities/{cityID}/delivery-policy/preview", "previewCityDeliveryPolicy"],
  ["GET", "/v1/operators/cities/{cityID}/fulfillment-policy/{relation}", "getCityFulfillmentPolicy"],
  ["PATCH", "/v1/operators/cities/{cityID}/fulfillment-policy/{relation}", "replaceCityFulfillmentPolicy"],
  ["GET", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}", "getOperatorStoreRegistrationPolicy"],
  ["PATCH", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}", "changeOperatorStoreRegistrationPolicy"],
  ["GET", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}/history", "listOperatorStoreRegistrationPolicyHistory"],
  ["GET", "/v1/carts", "listCurrentCustomerCarts"],
  ["GET", "/v1/customers/me/orders", "listCurrentCustomerOrders"],
  ["GET", "/v1/stores/{storeID}/orders/{orderID}/preparation", "readOrderPreparation"],
  ["GET", "/v1/operators/order-stage-targets/{mode}/{stage}", "readOrderStageTarget"],
  ["PATCH", "/v1/operators/order-stage-targets/{mode}/{stage}", "approveOrderStageTarget"],
  ["GET", "/v1/captains/me/standing", "getCurrentCaptainStanding"],
  ["GET", "/v1/captains/me/active-assignment", "getCurrentCaptainActiveAssignment"],
  ["GET", "/v1/captains/me/dispatch-offers", "listCurrentCaptainDispatchOffers"],
  ["POST", "/v1/captains/me/dispatch-offers/{offerID}/accept", "acceptCurrentCaptainDispatchOffer"],
  ["POST", "/v1/captains/me/dispatch-offers/{offerID}/decline", "declineCurrentCaptainDispatchOffer"],
  ["POST", "/v1/stores/{storeID}/orders/{orderID}/handoff-confirmations", "confirmMerchantStoreOrderHandoff"],
  ["POST", "/v1/captains/me/assignments/{assignmentID}/pickup", "completeCurrentCaptainOrderPickup"],
  ["POST", "/v1/captains/me/assignments/{assignmentID}/delivery-outcome", "recordCurrentCaptainDeliveryOutcome"],
  ["POST", "/v1/stores/{storeID}/orders/{orderID}/customer-pickup", "completeMerchantStoreCustomerPickup"],
  ["POST", "/v1/stores/{storeID}/captain-invitations", "inviteMerchantStoreCaptain"],
  ["GET", "/v1/captains/me/store-invitations", "listCurrentCaptainStoreInvitations"],
  ["POST", "/v1/captains/me/store-invitations/{invitationID}/accept", "acceptCurrentCaptainStoreInvitation"],
  ["POST", "/v1/captains/me/store-invitations/{invitationID}/decline", "declineCurrentCaptainStoreInvitation"],
  ["GET", "/v1/captains/me/store-memberships", "listCurrentCaptainStoreMemberships"],
  ["POST", "/v1/captains/me/store-memberships/{storeID}/leave", "leaveCurrentCaptainStoreMembership"],
  ["PATCH", "/v1/stores/{storeID}/captain-memberships/{captainActorId}", "changeMerchantStoreCaptainMembership"],
  ["GET", "/v1/operators/verticals", "listOperatorCatalogVerticals"],
  ["PUT", "/v1/operators/verticals/{verticalID}", "changeOperatorCatalogVertical"],
  ["GET", "/v1/operators/verticals/{verticalID}/categories", "listOperatorCatalogCategories"],
  ["PUT", "/v1/operators/verticals/{verticalID}/categories/{categoryID}", "changeOperatorCatalogCategory"],
  ["GET", "/v1/operators/verticals/{verticalID}/shared-products", "listOperatorSharedCatalogProducts"],
  ["POST", "/v1/operators/verticals/{verticalID}/shared-products", "createOperatorSharedCatalogDraft"],
  ["GET", "/v1/operators/captains", "listOperatorCaptainStandings"],
  ["GET", "/v1/operators/cities/{cityID}/store-publication-review/{relation}", "listOperatorStorePublicationReview"],
  ["GET", "/v1/operators/captain-interest", "listOperatorCaptainInterest"],
  ["PATCH", "/v1/operators/captain-interest/{id}/contact", "markOperatorCaptainInterestContacted"],
  ["GET", "/v1/operators/captains/{actorId}/standing", "getOperatorCaptainStanding"],
  ["PATCH", "/v1/operators/captains/{actorId}/standing", "changeCaptainStandingByAuthorizedOperator"],
  ["GET", "/v1/actors/me/notifications", "listCurrentActorNotifications"],
  ["POST", "/v1/actors/me/notifications/{eventId}/read", "markCurrentActorNotificationRead"],
  ["GET", "/v1/carts/{storeID}", "getCurrentCustomerCart"],
  ["PUT", "/v1/carts/{storeID}", "replaceCurrentCustomerCart"],
  ["GET", "/v1/carts/{storeID}/merchandise-estimate", "estimateCurrentCustomerCartMerchandise"],
  ["GET", "/v1/carts/{storeID}/checkout-intents", "listCurrentCustomerCheckoutIntents"],
  ["GET", "/v1/carts/{storeID}/checkout-intents/{operationID}", "readCurrentCustomerCheckoutIntent"],
  ["POST", "/v1/carts/{storeID}/checkout-intents/{operationID}", "recordCurrentCustomerCheckoutIntent"],
].map(row => JSON.stringify(row)));
const wltBrowserOwnerOperations = new Set([
  ["GET", "/v1/operators/stores/{storeID}/commercial-agreement", "getOperatorCommercialAgreementReview"],
  ["GET", "/v1/operators/stores/{storeID}/commission-receivables", "getOperatorStoreCommissionReceivables"],
  ["POST", "/v1/operators/stores/{storeID}/commission-receivables/remittances", "recordOperatorStoreCommissionRemittance"],
  ["POST", "/v1/operators/stores/{storeID}/commercial-agreement/proposals", "recordIsolatedFinanceAgreementProposal"],
  ["POST", "/v1/operators/stores/{storeID}/commercial-agreement/decisions", "recordIsolatedFinanceAgreementDecision"],
  ["GET", "/v1/merchants/stores/{storeID}/commercial-agreement", "getOwnedMerchantCommercialAgreementReview"],
  ["GET", "/v1/merchants/stores/{storeID}/commission-receivables", "getOwnedMerchantStoreCommissionReceivables"],
  ["POST", "/v1/merchants/stores/{storeID}/commercial-agreement/decisions", "recordIsolatedMerchantAgreementDecision"],
  ["GET", "/v1/wallets/me", "getCurrentCustomerWalletBalance"],
  ["GET", "/v1/wallets/me/transactions", "listCurrentCustomerWalletTransactions"],
  ["GET", "/v1/wallets/me/order-payment-allocations/{checkoutID}", "getCurrentCustomerOrderPaymentAllocation"],
  ["GET", "/v1/captains/me/personal-funding", "getCurrentCaptainPersonalFundingBalance"],
  ["GET", "/v1/captains/me/personal-funding/transactions", "listCurrentCaptainPersonalFundingTransactions"],
  ["GET", "/v1/captains/me/cod-coverage", "getCurrentCaptainCodCoverage"],
  ["GET", "/v1/captains/me/cod-holds/{assignmentID}", "getCurrentCaptainCodHold"],
  ["GET", "/v1/captains/me/settlement-destination", "getCurrentCaptainSettlementDestination"],
  ["GET", "/v1/captains/me/settlement-intake", "getCurrentCaptainSettlementIntake"],
  ["POST", "/v1/captains/me/settlement-intake", "recordCurrentCaptainSettlementIntake"],
  ["GET", "/v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination", "getOperatorBeneficiaryDestination"],
  ["POST", "/v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination", "recordOperatorBeneficiaryDestination"],
  ["GET", "/v1/operators/withdrawals/{withdrawalId}", "getOperatorCustomerManualWithdrawal"],
  ["POST", "/v1/operators/withdrawals/{withdrawalId}/events", "recordOperatorCustomerManualWithdrawalEvent"],
  ["GET", "/v1/operators/orders/{orderId}/refund-compensations", "listOperatorOrderRefundCompensations"],
  ["POST", "/v1/operators/orders/{orderId}/refund-compensations", "recordOperatorOrderRefundCompensation"],
].map(row => JSON.stringify(row)));
const browserSecurity = new Map([
  [JSON.stringify(["GET", "/v1/browser/operators/{actorId}/permissions", "reviewBrowserOriginalOperatorPermissions"]), [{ BrowserOperatorAccess: [] }]],
  [JSON.stringify(["PATCH", "/v1/browser/operators/{actorId}/permissions/{permission}", "manageBrowserOriginalOperatorPermission"]), [{ BrowserOperatorAccess: [] }]],
  [JSON.stringify(["GET", "/v1/browser/operators/me/access", "getBrowserOperatorAccess"]), [{ BrowserOperatorAccess: [] }]],
  [JSON.stringify(["POST", "/v1/browser/sessions/owner-grant", "issueBrowserOwnerGrant"]), [{ BrowserCustomerAccess: [] }, { BrowserCaptainAccess: [] }, { BrowserMerchantAccess: [] }, { BrowserOperatorAccess: [] }]],
  [JSON.stringify(["GET", "/v1/browser/sessions/current", "getBrowserSession"]), [{}, ...browserAccess]],
  [JSON.stringify(["DELETE", "/v1/browser/sessions/current", "revokeBrowserSession"]), [...browserAccess, ...browserRefresh]],
  [JSON.stringify(["POST", "/v1/browser/sessions/refresh", "renewBrowserSession"]), browserRefresh],
]);

function realDirectory(directory) {
  const stat = lstatSync(directory, { bigint: true });
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink() &&
    samePath(realpathSync(directory), path.resolve(directory)), "Unsafe contract directory: " + directory);
  return stat;
}

function readOwnerContract(owner, base) {
  assert.ok(owners.includes(owner), "Unsupported executable owner: " + owner);
  const folder = path.resolve(base, "services", owner, "contracts", "openapi");
  const mainName = owner + ".openapi.yaml";
  const documents = new Map();
  realDirectory(folder);
  realDirectory(path.join(folder, "paths"));
  const inventory = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), "Linked owner contract entry: " + entry.name);
    if (entry.name === "paths") {
      assert.ok(entry.isDirectory());
      for (const child of readdirSync(path.join(folder, "paths"), { withFileTypes: true })) {
        assert.ok(child.isFile() && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.yaml$/.test(child.name),
          "Unexpected path fragment: " + child.name);
        inventory.push("paths/" + child.name);
      }
    } else if (entry.name === mainName) {
      assert.ok(entry.isFile());
      inventory.push(entry.name);
    } else {
      assert.ok(entry.isFile() && entry.name.toLowerCase() === "readme.md", "Unexpected owner contract entry: " + entry.name);
    }
  }
  assert.ok(inventory.includes(mainName), "Missing owner entrypoint");
  for (const name of inventory.sort(compare)) {
    const bytes = readVerifiedFile(path.join(folder, name), 4 * 1024 * 1024).bytes;
    const document = YAML.parseDocument(decoder.decode(bytes), { uniqueKeys: true, strict: true });
    assert.equal(document.errors.length + document.warnings.length, 0,
      "Invalid YAML " + name + ": " + [...document.errors, ...document.warnings].map(e => e.message).join("; "));
    const value = document.toJS({ maxAliasCount: 100 });
    assert.ok(isObject(value), "Invalid contract document: " + name);
    documents.set(name, value);
  }

  // No network, foreign-owner, or redirected reference is allowed before
  // native OpenAPI resolution. The pointer resolver serves the deterministic
  // owner projection and its local reference containment only.
  function reference(name, ref) {
    assert.ok(typeof ref === "string" && !/[%\\:]/.test(ref) && !ref.startsWith("/") && !ref.includes("?"),
      "Reference outside canonical owner: " + name);
    const parts = ref.split("#");
    assert.ok(parts.length === 2 && parts[1].startsWith("/") && !/~(?![01])/.test(parts[1]), "Invalid JSON pointer: " + ref);
    const target = parts[0] ? path.posix.normalize(path.posix.join(path.posix.dirname(name), parts[0])) : name;
    assert.ok(documents.has(target), "Reference outside canonical owner or missing document: " + ref);
    let value = documents.get(target);
    for (const part of parts[1].slice(1).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      assert.ok(value !== null && typeof value === "object" && Object.hasOwn(value, key), "Unresolved owner reference: " + ref);
      value = value[key];
    }
    return { target, value };
  }
  for (const [name, document] of documents) {
    const active = new WeakSet(), done = new WeakSet();
    function visit(value) {
      if (!value || typeof value !== "object" || done.has(value)) return;
      assert.ok(!active.has(value), "Cyclic YAML alias: " + name);
      active.add(value);
      if (Object.hasOwn(value, "$ref")) reference(name, value.$ref);
      for (const key of ["$id", "$dynamicRef", "$schema", "operationRef", "externalValue"]) {
        assert.ok(!Object.hasOwn(value, key), "Unadmitted reference mechanism: " + key + " in " + name);
      }
      for (const child of Object.values(value)) visit(child);
      active.delete(value);
      done.add(value);
    }
    visit(document);
  }
  const main = documents.get(mainName);
  assert.ok(/^3\.1\.\d+$/.test(main.openapi) && isObject(main.paths), "OpenAPI 3.1 owner entrypoint required");
  const bearer = main.components?.securitySchemes?.OpaqueSession;
  assert.ok(bearer?.type === "http" && bearer.scheme === "bearer", "OpaqueSession must be HTTP bearer");
  const rows = [];
  const ids = new Set(), used = new Set(), templates = new Set();
  for (const [route, item] of Object.entries(main.paths)) {
    assert.ok(route.startsWith("/") && isObject(item), "Invalid path: " + route);
    const template = route.replace(/\{[^{}]+\}/g, "{}");
    assert.ok(!templates.has(template), "Equivalent path template: " + route);
    templates.add(template);
    assert.ok(Object.keys(item).every(key => ["$ref", "summary", "description"].includes(key)), "Unexpected PathItem sibling: " + route);
    const pointer = "/paths/" + route.replaceAll("~", "~0").replaceAll("/", "~1");
    assert.ok(typeof item.$ref === "string" && /^\.\/paths\/[a-z][a-z0-9-]*\.yaml#/.test(item.$ref),
      "Path fragment outside canonical owner: " + route);
    assert.equal(item.$ref.split("#")[1], pointer, "PathItem reference does not match declared path: " + route);
    const { target, value } = reference(mainName, item.$ref);
    assert.ok(isObject(value), "Missing PathItem: " + route);
    used.add(target);
    const operations = Object.entries(value).filter(([method]) => methods.has(method));
    assert.ok(operations.length > 0, "Empty path: " + route);
    for (const [method, operation] of operations) {
      const id = operation?.operationId;
      assert.ok(typeof id === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(id) && !ids.has(id), "Missing, duplicate or unsafe operationId: " + id);
      ids.add(id);
      const verb = method.toUpperCase();
      const publicRoute = publicOperations.get(owner).has(JSON.stringify([verb, route, id]));
      const scopedBrowser = owner === "identity" ? browserSecurity.get(JSON.stringify([verb, route, id])) : undefined;
      const ownerGrant = owner === "identity" && verb === "GET" && route === "/v1/internal/browser/owner-session" && id === "resolveBrowserOwnerGrant"
        ? [{ BrowserOwnerGrant: [] }]
        : ((owner === "dsh" && dshBrowserOwnerOperations.has(JSON.stringify([verb, route, id]))) || (owner === "wlt" && wltBrowserOwnerOperations.has(JSON.stringify([verb, route, id]))))
          ? [{ OpaqueSession: [] }, { BrowserOwnerGrant: [] }]
          : undefined;
      if (ownerGrant) {
        const grant = main.components.securitySchemes.BrowserOwnerGrant;
        assert.ok(grant?.type === "http" && grant.scheme === "bearer", "BrowserOwnerGrant must be HTTP bearer");
      }
      assert.deepEqual(operation.security, scopedBrowser ?? ownerGrant ?? (publicRoute ? [] : [{ OpaqueSession: [] }]), "Explicit owner security: " + id);
      if (scopedBrowser) for (const requirement of scopedBrowser) for (const name of Object.keys(requirement)) {
        const scheme = main.components.securitySchemes[name];
        const parts = /^Browser(Customer|Merchant|Captain|Operator)(Access|Refresh)$/.exec(name);
        assert.ok(parts && scheme?.type === "apiKey" && scheme.in === "cookie" && scheme.name === "__Host-bthwani-" + parts[1].toLowerCase() + "-" + parts[2].toLowerCase(), "Invalid browser cookie scheme: " + name);
      }
      const responses = operation.responses;
      assert.ok(isObject(responses) && Object.keys(responses).some(code => /^2(?:[0-9]{2}|XX)$/.test(code)), "Missing successful response: " + id);
      if (!publicRoute) assert.ok(Object.hasOwn(responses, "401"), "Protected operation missing 401: " + id);
      for (const [code, raw] of Object.entries(responses)) {
        assert.ok(/^(?:default|[1-5][0-9]{2}|[1-5]XX)$/.test(code), "Invalid response status: " + id);
        let response = raw, source = target;
        const visited = new Set();
        while (isObject(response) && Object.hasOwn(response, "$ref")) {
          assert.ok(!visited.has(response), "Cyclic response reference: " + id);
          visited.add(response);
          const resolved = reference(source, response.$ref);
          response = resolved.value;
          source = resolved.target;
        }
        const bodyless = response?.content === undefined && (owner === "wlt" && id === "getWltDevelopmentHealth" && ["200", "503"].includes(code) ||
          owner === "identity" && id === "getIdentityDevelopmentHealth" && code === "400");
        if ((/^2(?:[0-9]{2}|XX)$/.test(code) && code !== "204" || /^[45](?:[0-9]{2}|XX)$/.test(code)) && !bodyless) {
          const schema = response?.content?.["application/json"]?.schema;
          assert.ok(isObject(schema) || /^2/.test(code) && typeof schema === "boolean", "Missing JSON response schema: " + id + " " + code);
        }
      }
      if (operation.deprecated && method !== "get") assert.ok(Object.keys(responses).some(code => /^4\d\d$/.test(code)), "Retired mutation lacks refusal: " + id);
      // The browser transport projects request shape from the same operation,
      // rather than maintaining an independent endpoint/query allowlist.
      let browserRequest;
      if (owner === "dsh" && ownerGrant) {
        const parameters = new Map();
        for (const level of [value.parameters ?? [], operation.parameters ?? []]) {
          assert.ok(Array.isArray(level), "Invalid operation parameters: " + id);
          const local = new Set();
          for (const raw of level) {
            let parameter = raw, source = target;
            const visited = new Set();
            while (isObject(parameter) && Object.hasOwn(parameter, "$ref")) {
              assert.ok(!visited.has(parameter), "Cyclic parameter reference: " + id);
              visited.add(parameter);
              const resolved = reference(source, parameter.$ref);
              parameter = resolved.value;
              source = resolved.target;
            }
            assert.ok(isObject(parameter) && ["path", "query"].includes(parameter.in) &&
              typeof parameter.name === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(parameter.name),
              "Unsupported browser request parameter: " + id);
            const key = parameter.in + ":" + parameter.name;
            assert.ok(!local.has(key), "Duplicate browser request parameter: " + id);
            local.add(key);
            parameters.set(key, parameter);
          }
        }
        const query = [...parameters.values()].filter(p => p.in === "query");
        assert.ok(query.every(p => (p.style === undefined || p.style === "form") &&
          (p.required === undefined || typeof p.required === "boolean")),
          "Unsupported browser query serialization: " + id);
        const body = operation.requestBody;
        assert.ok(body === undefined || (isObject(body) && body.required === true &&
          isObject(body.content?.["application/json"]?.schema)), "Unsupported browser request body: " + id);
        browserRequest = { body: body !== undefined, query: query.map(p => p.name).sort(compare),
          requiredQuery: query.filter(p => p.required).map(p => p.name).sort(compare) };
      }
      rows.push({ id, method: verb, path: route, ...(browserRequest === undefined ? {} : { browserRequest }) });
    }
  }
  for (const [name, document] of documents) {
    if (name === mainName) continue;
    assert.ok(used.has(name) && isObject(document.paths) && Object.keys(document.paths).length > 0, "Unreferenced path module: " + name);
    for (const route of Object.keys(document.paths)) {
      const ref = main.paths[route]?.$ref;
      assert.ok(typeof ref === "string" && reference(mainName, ref).target === name, "Unlinked owner path: " + name + " " + route);
    }
  }

  const normalized = JSON.stringify(Object.fromEntries(documents), (_key, value) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort(compare).map(key => [key, value[key]])) : value);
  return { grants: owner === "identity" ? readGrantPolicy(main, reference) : [], rows: rows.sort((a, b) => compare(a.id, b.id)), digest: createHash("sha256").update(normalized).digest("hex") };
}

// Identity owns purpose metadata. Independent method/path security floors
// remain regression protections, not a second source of role or permission.
function readGrantPolicy(main, resolveReference) {
  const declaration = main.components?.parameters?.BrowserOwnerOperation;
  const mainName = "identity.openapi.yaml";
  const pointer = "#/components/parameters/BrowserOwnerOperation";
  assert.ok(isObject(declaration) && typeof declaration.$ref === "string", "Missing canonical grant domain reference");
  const { target: grantDomain, value: parameter } = resolveReference(mainName, declaration.$ref);
  assert.deepEqual(declaration, { $ref: "./" + grantDomain + pointer }, "Missing canonical grant domain reference");
  assert.ok(parameter?.name === "X-Bthwani-Owner-Operation" && parameter.in === "header" && parameter.required === true, "Missing canonical owner grant parameter");
  const reference = "../" + mainName + pointer;
  for (const [route, method] of [["/v1/browser/sessions/owner-grant", "post"], ["/v1/internal/browser/owner-session", "get"]]) {
    const { target, value: item } = resolveReference(mainName, main.paths[route].$ref);
    assert.equal(target, grantDomain, "Grant operation and policy must share their canonical domain");
    const operation = item[method];
    assert.equal(operation.parameters.filter(p => p.$ref === reference).length, 1, "Grant header must use canonical parameter");
    assert.ok(!operation.parameters.some(p => p.name === parameter.name), "Parallel grant header");
  }
  assert.ok(Array.isArray(parameter.schema?.oneOf) && parameter.schema.oneOf.length > 0, "Missing grant groups");
  const rows = [], seen = new Set();
  const allowedRoles = ["customer", "merchant", "captain", "operator"];
  for (const group of parameter.schema.oneOf) {
    const destination = group["x-bthwani-destination"], roles = group["x-bthwani-roles"], permissions = group["x-bthwani-operator-permissions"];
    assert.ok(group.type === "string" && ["dsh", "wlt"].includes(destination) &&
      Array.isArray(roles) && roles.length && new Set(roles).size === roles.length && roles.every(role => allowedRoles.includes(role)) &&
      !Object.hasOwn(group, "x-bthwani-operator-permission") &&
      Array.isArray(permissions) && new Set(permissions).size === permissions.length &&
      permissions.every(permission => ["operations","merchant","catalog","finance","hr","platform_policies"].includes(permission)) &&
      (roles.includes("operator") ? permissions.length > 0 : permissions.length === 0) &&
      Array.isArray(group.enum) && group.enum.length, "Invalid grant group");
    for (const id of group.enum) {
      assert.ok(typeof id === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(id) && !seen.has(id), "Duplicate or invalid grant operation: " + id);
      seen.add(id);
      rows.push({id, destination, roles, permissions});
    }
  }
  for (const [destination, floor] of [["dsh", dshBrowserOwnerOperations], ["wlt", wltBrowserOwnerOperations]]) {
    assert.deepEqual(rows.filter(row => row.destination === destination).map(row => row.id).sort(compare),
      [...floor].map(row => JSON.parse(row)[2]).sort(compare), "Grant destinations differ from protected owner operation floor: " + destination);
  }
  return rows.sort((a,b) => compare(a.id,b.id));
}

function projectedContract(owner, base) {
  const contract = readOwnerContract(owner, base);
  if (owner !== "identity") contract.grants = readOwnerContract("identity", base).grants.filter(row => row.destination === owner);
  return contract;
}

export function operationRows(owner, base = root) {
  return readOwnerContract(owner, base).rows;
}

function render(owner, { rows, digest, grants }) {
  return [
    "// GENERATED - do not edit. Run: node tools/dev/generate-openapi-operations.mjs",
    "// Owner contract is services/" + owner + "/contracts/openapi/" + owner + ".openapi.yaml.",
    "// Normalized OpenAPI SHA-256: " + digest,
    "// DTO and runtime validation remain the owner's responsibility.",
    "export const " + owner + "Operations = {",
    ...rows.map(row => "  " + row.id + ": { method: " + JSON.stringify(row.method) +
      ", path: " + JSON.stringify(row.path) + " },"),
    "} as const;",
    "",
    "export const " + (owner === "identity" ? "browserOwnerOperations" : owner + "BrowserGrantRoles") + " = {",
    ...grants.map(row => "  " + row.id + ": " + (owner === "identity"
      ? JSON.stringify({ destination: row.destination, roles: row.roles, permissions: row.permissions })
      : JSON.stringify(row.roles)) + ","),
    "} as const;",
    "",
    ...(owner === "dsh" ? [
      "export const dshBrowserRequestShapes = {",
      ...rows.filter(row => row.browserRequest !== undefined).map(row =>
        "  " + row.id + ": " + JSON.stringify(row.browserRequest) + ","),
      "} as const;",
      "",
    ] : []),
  ].join("\n");
}

export function generatedOperationSource(owner, base = root) {
  return render(owner, projectedContract(owner, base));
}

export function generatedOperationsPath(owner, base = root) {
  assert.ok(owners.includes(owner), "Unsupported owner");
  return path.join(base, "services", owner, "clients", "generated", owner + "-operations.ts");
}

// The generated directory is owner-scoped. Do not create arbitrary ancestors
// or follow redirected paths to establish a publication destination.
function admitOutput(filename) {
  const directory = path.dirname(filename);
  realDirectory(path.dirname(directory));
  try { mkdirSync(directory); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  return {
    directory, identity: realDirectory(directory),
    prior: readVerifiedFile(filename, 4 * 1024 * 1024, { allowMissing: true }),
  };
}

function assertOutputDirectory({ directory, identity }) {
  const current = realDirectory(directory);
  assert.ok(current.dev === identity.dev && current.ino === identity.ino,
    "Generated output directory changed");
}

function assertOutputUnchanged(filename, prior) {
  const current = readVerifiedFile(filename, 4 * 1024 * 1024, { allowMissing: true });
  if (prior === null) {
    assert.equal(current, null, "Generated output appeared during publication");
    return;
  }
  assert.ok(current && ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(key => current.stat[key] === prior.stat[key]) &&
    current.bytes.equals(prior.bytes), "Generated output changed during publication");
}

// Never reopen the destination for writing. Publish complete bytes from an
// exclusive new inode; rename replaces the name rather than following a
// substituted link. Creation uses an exclusive link, so it cannot overwrite a
// concurrently appearing destination. The checkout still requires one writer.
function publishOutput(filename, bytes, output) {
  assertOutputDirectory(output);
  assertOutputUnchanged(filename, output.prior);
  if (output.prior?.bytes.equals(bytes)) return;

  const pending = path.join(output.directory, "." + path.basename(filename) + "." + randomUUID() + ".pending");
  const fd = openSync(pending, "wx", 0o644);
  let owned;
  try {
    try {
      owned = fstatSync(fd, { bigint: true });
      assert.ok(owned.isFile() && owned.nlink === 1n, "Unsafe temporary output");
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const prepared = readVerifiedFile(pending, 4 * 1024 * 1024);
    assert.ok(prepared.stat.dev === owned.dev && prepared.stat.ino === owned.ino &&
      prepared.bytes.equals(bytes), "Prepared output changed");
    assertOutputDirectory(output);
    assertOutputUnchanged(filename, output.prior);
    if (output.prior) {
      renameSync(pending, filename);
    } else {
      linkSync(pending, filename);
    }
  } finally {
    // Only remove our temporary name. A replacement is not ours to remove.
    const remaining = lstatSync(pending, { bigint: true, throwIfNoEntry: false });
    if (remaining) {
      assertOutputDirectory(output);
      assert.ok(owned && remaining.isFile() && !remaining.isSymbolicLink() &&
        remaining.dev === owned.dev && remaining.ino === owned.ino, "Temporary output ownership changed");
      unlinkSync(pending);
    }
  }
  assertOutputDirectory(output);
  assert.ok(readVerifiedFile(filename, 4 * 1024 * 1024).bytes.equals(bytes),
    "Published generated output differs");
}

function renderGrantGo(owner, grants) {
  const identity = owner === "identity";
  const lines = [
    "// Code generated by tools/dev/generate-openapi-operations.mjs; DO NOT EDIT.",
    "// Source: Identity OpenAPI components/parameters/BrowserOwnerOperation.",
    "", "package " + (identity ? "session" : "identityaccess"), "",
    identity ? "func ownerGrantPolicy(operation string) (ownerGrantOperation, bool) {" :
      "func browserGrantRoles(operation string) (customer, captain, merchant, operator bool) {",
    "\tswitch operation {",
  ];
  for (const row of grants) {
    lines.push("\tcase " + JSON.stringify(row.id) + ":");
    lines.push(identity
      ? "\t\treturn ownerGrantOperation{destination: " + JSON.stringify(row.destination) + ", id: operation, roles: []string{" +
        row.roles.map(role => JSON.stringify(role)).join(", ") + "}, permissions: []string{" + row.permissions.map(permission => JSON.stringify(permission)).join(", ") + "}}, true"
      : "\t\treturn " + ["customer","captain","merchant","operator"].map(role => String(row.roles.includes(role))).join(", "));
  }
  lines.push("\tdefault:", identity ? "\t\treturn ownerGrantOperation{}, false" : "\t\treturn false, false, false, false", "\t}", "}", "");
  if (!identity) {
    lines.push("// OperatorPermissionsForOperation projects Identity's exact required scopes for native admission.",
      "func OperatorPermissionsForOperation(operation string) []string {", "\tswitch operation {");
    for (const row of grants.filter(row => row.roles.includes("operator"))) {
      lines.push("\tcase " + JSON.stringify(row.id) + ":",
        "\t\treturn []string{" + row.permissions.map(permission => JSON.stringify(permission)).join(", ") + "}");
    }
    lines.push("\tdefault:", "\t\treturn nil", "\t}", "}", "");
  }
  return lines.join("\n");
}

function runGeneratedOperations(args, base) {
  const check = args[0] === "--check";
  const selected = check ? args.slice(1) : args;
  assert.ok(selected.every(owner => owners.includes(owner)) && new Set(selected).size === selected.length,
    "Usage: node tools/dev/generate-openapi-operations.mjs [--check] [identity|dsh|wlt ...]");
  // Admit every selected contract and destination before publishing anything.
  const candidates = (selected.length ? selected : owners).flatMap(owner => {
    const contract = projectedContract(owner, base);
    const expected = Buffer.from(render(owner, contract), "utf8");
    assert.ok(expected.length <= 4 * 1024 * 1024, "Generated output exceeds admitted bound");
    const outputs = [{ owner, expected, count: contract.rows.length, filename: generatedOperationsPath(owner, base) }];
    if (owner !== "wlt") outputs.push({ owner, count: contract.grants.length,
      expected: Buffer.from(renderGrantGo(owner, contract.grants), "utf8"),
      filename: path.join(base, "services", owner, "backend", "internal",
        owner === "identity" ? "session/owner_grant_policy_generated.go" : "identityaccess/browser_grant_roles_generated.go") });
    return outputs;
  });
  const outputs = check ? [] : candidates.map(({ filename }) => admitOutput(filename));
  for (const [index, { owner, expected, count, filename }] of candidates.entries()) {
    if (check) {
      assert.ok(readVerifiedFile(filename, 4 * 1024 * 1024).bytes.equals(expected), "GENERATED_OWNER_OPERATIONS_DRIFT: " + owner);
    } else {
      publishOutput(filename, expected, outputs[index]);
    }
    console.log("GENERATED_OWNER_OPERATIONS_" + (check ? "PASS" : "WRITE") + " owner=" + owner + " operations=" + count);
  }
}
export function main(args, base) {
  try { runGeneratedOperations(args, base); return 0; }
  catch (error) { console.error(error.message); return 2; }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2), root);
}
