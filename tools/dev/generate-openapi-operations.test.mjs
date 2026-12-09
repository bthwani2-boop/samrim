import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { generatedOperationSource, generatedOperationsPath, operationRows } from "./generate-openapi-operations.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.join(root, "node_modules", "@redocly", "cli", "bin", "cli.js");

// Use native OpenAPI resolution rather than assuming definitions live in the root YAML.
function readBundledContract(owner) {
  const entry = path.join(root, "services", owner, "contracts", "openapi", owner + ".openapi.yaml");
  return JSON.parse(execFileSync(process.execPath, [cli, "bundle", entry, "--ext", "json"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  }));
}

function fixture(t, owner) {
  const base = mkdtempSync(path.join(tmpdir(), "bthwani-generated-operation-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = path.join("services", owner, "contracts", "openapi");
  cpSync(path.join(root, dir), path.join(base, dir), { recursive: true });
  if (owner !== "identity") {
    const identity = path.join("services", "identity", "contracts", "openapi");
    cpSync(path.join(root, identity), path.join(base, identity), { recursive: true });
  }
  return { base, contract: path.join(base, dir) };
}

test("owner actor schemas share the same Unicode contract and references", () => {
  const schemas = [];
  for (const owner of ["identity", "dsh", "wlt"]) {
    const folder = path.join(root, "services", owner, "contracts", "openapi");
    const entry = YAML.parse(readFileSync(path.join(folder, owner + ".openapi.yaml"), "utf8"));
    const schema = entry.components.schemas.IdentityActorId;
    assert.ok(schema, owner + " actor schema");
    schemas.push(schema);
    assert.equal(schema.type, "string");
    assert.equal(schema.minLength, 1);
    assert.equal(schema.maxLength, 128);
    assert.match(schema.description, /128 UTF-8 bytes/);
    const pattern = new RegExp(schema.pattern, "u");
    for (const value of ["a", "a b", "\u0639", "\u{1F600}", "\ufeff", "e\u0301", "\u00e9", "a/b"]) assert.ok(pattern.test(value), JSON.stringify(value));
    for (const value of ["", " a", "a ", "\u0085a", "a\u0000b", "a\u007fb", "a\u00a0", "a\u2028", "\u3000a"]) assert.ok(!pattern.test(value), JSON.stringify(value));
    const documents = [[owner + ".openapi.yaml", entry], ...readdirSync(path.join(folder, "paths")).filter(name => name.endsWith(".yaml")).map(name =>
      ["paths/" + name, YAML.parse(readFileSync(path.join(folder, "paths", name), "utf8"))])];
    let count = 0;
    for (const [name, doc] of documents) {
      const expected = (name.startsWith("paths/") ? "../" + owner + ".openapi.yaml" : "") + "#/components/schemas/IdentityActorId";
      const visit = value => {
        if (!value || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value)) {
          if (["actorId", "ownerActorId", "changedByActor", "registeredByActorId", "changedByActorId"].includes(key)) {
            assert.equal(child.$ref, expected, owner + " " + name + " " + key);
            count++;
          }
          visit(child);
        }
      };
      visit(doc);
    }
    assert.ok(count > 0);
    if (owner === "dsh") {
      const availability = entry.components.schemas.OperationalAvailability;
      assert.equal(availability.then.properties.actingActorId.const, "");
      assert.equal(availability.else.properties.actingActorId.$ref, "#/components/schemas/IdentityActorId");
      const captain = documents.find(([name]) => name === "paths/captain-standing.yaml")[1].paths["/v1/operators/captains/{actorId}/standing"];
      for (const method of ["get", "patch"]) assert.equal(captain[method].parameters.find(p => p.name === "actorId").schema.$ref, "../dsh.openapi.yaml#/components/schemas/CaptainStandingPathActorId");
      const route = entry.components.schemas.CaptainStandingPathActorId;
      assert.equal(route.allOf[0].$ref, "#/components/schemas/IdentityActorId");
      assert.deepEqual(route.not.enum, [".", ".."]);
      assert.ok(!new RegExp(route.pattern, "u").test("a/b"));
      assert.ok(!new RegExp(route.pattern, "u").test("a\\b"));
    }
  }
  assert.deepEqual(schemas[0], schemas[1]);
  assert.deepEqual(schemas[0], schemas[2]);
});

test("Identity access, refresh and owner-grant expiry share the producer's exact wire profile", () => {
  const folder = path.join(root, "services", "identity", "contracts", "openapi");
  const entry = YAML.parse(readFileSync(path.join(folder, "identity.openapi.yaml"), "utf8"));
  const schema = entry.components.schemas.IdentityCredentialExpiry;
  assert.equal(schema.type, "string");
  assert.equal(schema.format, "date-time");
  const pattern = new RegExp(schema.pattern, "u");
  for (const stamp of ["2099-01-01T00:00:00Z", "2099-01-01T00:00:00.123456789Z", "2099-01-01T03:00:00+03:00", "2099-01-01T00:00:00.1-03:30"]) {
    assert.equal(pattern.exec(stamp)?.[0], stamp);
  }
  for (const stamp of ["2099-01-01T0:00:00Z", "2099-01-01T24:00:00Z", "2099-01-01T00:00:60Z", "2099-01-01T00:00:00,1Z", "2099-01-01T00:00:00.1234567890Z", "2099-01-01T00:00:00+24:00", "2099-01-01T00:00:00+00:60", "2099-01-01T00:00:00z", "2099-01-01T00:00:00Z\n"]) {
    assert.notEqual(pattern.exec(stamp)?.[0], stamp);
  }
  const documents = [["identity.openapi.yaml", entry], ...readdirSync(path.join(folder, "paths")).filter(name => name.endsWith(".yaml")).map(name =>
    ["paths/" + name, YAML.parse(readFileSync(path.join(folder, "paths", name), "utf8"))])];
  let count = 0;
  for (const [name, doc] of documents) {
    const expected = (name.startsWith("paths/") ? "../identity.openapi.yaml" : "") + "#/components/schemas/IdentityCredentialExpiry";
    const visit = value => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (["sessionExpiresAt", "refreshExpiresAt", "expiresAt"].includes(key)) {
          assert.deepEqual(child, { $ref: expected }, name + " " + key);
          count++;
        }
        visit(child);
      }
    };
    visit(doc);
  }
  assert.equal(count, 9);
});

test("DSH employee Store paths use the canonical PublicId schema", () => {
  const folder = path.join(root, "services", "dsh", "contracts", "openapi");
  const entry = YAML.parse(readFileSync(path.join(folder, "dsh.openapi.yaml"), "utf8"));
  const schema = entry.components.schemas.PublicId;
  assert.equal(schema.type, "string");
  assert.equal(schema.minLength, 1);
  assert.equal(schema.maxLength, 64);
  const employees = YAML.parse(readFileSync(path.join(folder, "paths", "employees.yaml"), "utf8"));
  let count = 0;
  for (const [route, item] of Object.entries(employees.paths)) {
    if (!route.includes("{storeID}")) continue;
    for (const operation of Object.values(item)) {
      if (!operation.operationId) continue;
      const parameter = operation.parameters.find(p => p.name === "storeID" && p.in === "path");
      assert.equal(parameter?.required, true, operation.operationId);
      assert.deepEqual(parameter.schema, { $ref: "../dsh.openapi.yaml#/components/schemas/PublicId" }, operation.operationId);
      count++;
    }
  }
  assert.ok(count > 0);
  for (const name of readdirSync(path.join(folder, "paths")).filter(name => name.endsWith(".yaml"))) {
    const doc = YAML.parse(readFileSync(path.join(folder, "paths", name), "utf8"));
    const visit = value => {
      if (!value || typeof value !== "object") return;
      assert.notEqual(value.pattern, schema.pattern, name + ": inline PublicId grammar");
      for (const child of Object.values(value)) visit(child);
    };
    visit(doc);
  }
});

test("WLT Store identifiers use one local schema matching the DSH owner", () => {
  const dsh = YAML.parse(readFileSync(path.join(root, "services/dsh/contracts/openapi/dsh.openapi.yaml"), "utf8"));
  const folder = path.join(root, "services/wlt/contracts/openapi");
  const wlt = YAML.parse(readFileSync(path.join(folder, "wlt.openapi.yaml"), "utf8"));
  const owner = dsh.components.schemas.PublicId;
  assert.deepEqual(wlt.components.schemas.StoreId, owner);
  const documents = [["wlt.openapi.yaml", wlt], ...readdirSync(path.join(folder, "paths")).filter(name => name.endsWith(".yaml")).map(name =>
    ["paths/" + name, YAML.parse(readFileSync(path.join(folder, "paths", name), "utf8"))])];
  let count = 0;
  for (const [name, doc] of documents) {
    const expected = (name.startsWith("paths/") ? "../wlt.openapi.yaml" : "") + "#/components/schemas/StoreId";
    const visit = value => {
      if (!value || typeof value !== "object") return;
      if (value !== wlt.components.schemas.StoreId) assert.notEqual(value.pattern, owner.pattern, name + ": inline Store ID grammar");
      if (value.name === "storeID" && value.in === "path") {
        assert.equal(value.required, true);
        assert.deepEqual(value.schema, { $ref: expected });
        count++;
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === "storeId" && child && typeof child === "object") {
          assert.deepEqual(child, { $ref: expected });
          count++;
        }
        visit(child);
      }
    };
    visit(doc);
  }
  assert.ok(count > 0);
});

// Compatibility floor, not another source of current operations. New owner operations
// need not change a count; deleting or changing a previously admitted endpoint
// requires deliberate consumer migration and an explicit compatibility-test update.
const retainedOperations = {
  identity: [
    ["admitVerifiedCurrentCustomerAsMerchant", "POST", "/v1/actors/me/merchant-role"],
    ["admitVerifiedCustomerAsApprovedCaptain", "POST", "/v1/actors/me/captain-role"],
    ["beginExistingOperatorPasskeyRecovery", "POST", "/v1/operators/passkey/recovery/options"],
    ["beginInitialOperatorPasskeyRegistration", "POST", "/v1/operators/passkey/bootstrap/options"],
    ["beginOperatorPasskeyAuthentication", "POST", "/v1/operators/passkey/authentication/options"],
    ["establishPersistentIdentitySession", "POST", "/v1/sessions/persistent"],
    ["finishExistingOperatorPasskeyRecovery", "POST", "/v1/operators/passkey/recovery"],
    ["finishInitialOperatorPasskeyRegistration", "POST", "/v1/operators/passkey/bootstrap"],
    ["finishOperatorPasskeyAuthentication", "POST", "/v1/operators/passkey/authentication"],
    ["getEffectiveOperatorPermission", "GET", "/v1/operators/me/permissions/{permission}"],
    ["getEffectiveOperatorPermissionSet", "GET", "/v1/operators/me/permission-sets/{permissions}"],
    ["getIdentityDevelopmentHealth", "GET", "/health"],
    ["getVerifiedIdentitySession", "GET", "/v1/sessions/current"],
    ["issueCustomerPhoneChallenge", "POST", "/v1/customer-auth/phone-challenges"],
    ["manageOriginalOperatorPermission", "PATCH", "/v1/operators/{actorId}/permissions/{permission}"],
    ["resumeApprovedCaptainRoleSession", "POST", "/v1/actors/me/captain-session"],
    ["resumeVerifiedCurrentCustomerMerchantSession", "POST", "/v1/actors/me/merchant-session"],
    ["reviewOriginalOperatorPermissions", "GET", "/v1/operators/{actorId}/permissions"],
    ["revokeCurrentIdentitySession", "DELETE", "/v1/sessions/current"],
    ["revokePersistentIdentitySession", "DELETE", "/v1/sessions/refresh"],
    ["rotatePersistentIdentitySession", "POST", "/v1/sessions/refresh"],
    ["verifyCustomerPhoneChallenge", "POST", "/v1/customer-auth/phone-verification"],
  ],
  dsh: [
    ["applyCurrentCustomerForCaptainStanding", "POST", "/v1/actors/me/captain-application"],
    ["changeCaptainStandingByAuthorizedOperator", "PATCH", "/v1/operators/captains/{actorId}/standing"],
    ["changeOperatorStoreRegistrationPolicy", "PATCH", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}"],
    ["createCurrentMerchantCatalogDraft", "POST", "/v1/stores/{storeID}/catalog"],
    ["dshHealth", "GET", "/health"],
    ["estimateCurrentCustomerCartMerchandise", "GET", "/v1/carts/{storeID}/merchandise-estimate"],
    ["estimatePublicOffer", "GET", "/v1/public/stores/{id}/offers/{offerId}/estimate"],
    ["getCityStoreOperationalPolicy", "GET", "/v1/operators/cities/{cityID}/store-availability-policy"],
    ["getCompanyEmployee", "GET", "/v1/operators/employees/{id}"],
    ["getCurrentCaptainStanding", "GET", "/v1/captains/me/standing"],
    ["getCurrentCaptainActiveAssignment", "GET", "/v1/captains/me/active-assignment"],
    ["listCurrentCaptainDispatchOffers", "GET", "/v1/captains/me/dispatch-offers"],
    ["acceptCurrentCaptainDispatchOffer", "POST", "/v1/captains/me/dispatch-offers/{offerID}/accept"],
    ["declineCurrentCaptainDispatchOffer", "POST", "/v1/captains/me/dispatch-offers/{offerID}/decline"],
    ["getCurrentCustomerCaptainApplication", "GET", "/v1/actors/me/captain-application"],
    ["getCurrentCustomerCaptainEligibility", "GET", "/v1/actors/me/captain-eligibility"],
    ["getCurrentCustomerCart", "GET", "/v1/carts/{storeID}"],
    ["getMerchantStoreRegistrationOptions", "GET", "/v1/stores/registration-options"],
    ["getMerchantStoreRegistrationReceipt", "GET", "/v1/store-registration-receipts/{operationID}"],
    ["getOperatorCaptainStanding", "GET", "/v1/operators/captains/{actorId}/standing"],
    ["getOperatorStoreRegistrationPolicy", "GET", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}"],
    ["getPublicStore", "GET", "/v1/public/stores/{id}"],
    ["getStoreOperationalAvailability", "GET", "/v1/stores/{storeID}/availability"],
    ["listCompanyEmployees", "GET", "/v1/operators/employees"],
    ["listCurrentMerchantStoreCatalog", "GET", "/v1/stores/{storeID}/catalog"],
    ["listCurrentMerchantStores", "GET", "/v1/stores/mine"],
    ["getMerchantStoreProfile", "GET", "/v1/stores/{storeID}/profile"],
    ["changeMerchantStoreProfile", "PATCH", "/v1/stores/{storeID}/profile"],
    ["listOperatorCaptainInterest", "GET", "/v1/operators/captain-interest"],
    ["listOperatorCaptainStandings", "GET", "/v1/operators/captains"],
    ["listOperatorCatalogVerticals", "GET", "/v1/operators/verticals"],
    ["listOperatorCatalogCategories", "GET", "/v1/operators/verticals/{verticalID}/categories"],
    ["changeOperatorCatalogCategory", "PUT", "/v1/operators/verticals/{verticalID}/categories/{categoryID}"],
    ["listOperatorStorePublicationReview", "GET", "/v1/operators/cities/{cityID}/store-publication-review/{relation}"],
    ["listOperatorStoreRegistrationPolicyHistory", "GET", "/v1/operators/cities/{cityID}/store-registration-policy/{relation}/history"],
    ["listPublicCities", "GET", "/v1/public/cities"],
    ["listMarketplaceOffers", "GET", "/v1/public/offers"],
    ["listPublicOffers", "GET", "/v1/public/stores/{id}/offers"],
    ["listPublicStores", "GET", "/v1/public/stores"],
    ["listPublicVerticals", "GET", "/v1/public/verticals"],
    ["markOperatorCaptainInterestContacted", "PATCH", "/v1/operators/captain-interest/{id}/contact"],
    ["readCurrentMerchantCatalogDraftHistory", "GET", "/v1/stores/{storeID}/catalog/{offerID}/draft-history"],
    ["readCurrentMerchantInventorySummary", "GET", "/v1/stores/{storeID}/inventory-summary"],
    ["registerCompanyEmployee", "POST", "/v1/operators/employees"],
    ["registerMerchantStore", "POST", "/v1/stores"],
    ["replaceCityStoreOperationalPolicy", "PATCH", "/v1/operators/cities/{cityID}/store-availability-policy"],
    ["replaceCurrentCustomerCart", "PUT", "/v1/carts/{storeID}"],
    ["submitPublicCaptainInterest", "POST", "/v1/captain-interest"],
    ["updateCurrentMerchantCatalogDraft", "PATCH", "/v1/stores/{storeID}/catalog/{offerID}"],
    ["updateStoreOperationalAvailability", "PATCH", "/v1/stores/{storeID}/availability"],
  ],
  wlt: [
    ["getCurrentCaptainCodCoverage", "GET", "/v1/captains/me/cod-coverage"],
    ["getCurrentCaptainCodHold", "GET", "/v1/captains/me/cod-holds/{assignmentID}"],
    ["getCurrentCustomerOrderPaymentAllocation", "GET", "/v1/wallets/me/order-payment-allocations/{checkoutID}"],
    ["getCurrentCustomerWalletBalance", "GET", "/v1/wallets/me"],
    ["getCurrentCaptainPersonalFundingBalance", "GET", "/v1/captains/me/personal-funding"],
    ["getOperatorCommercialAgreementReview", "GET", "/v1/operators/stores/{storeID}/commercial-agreement"],
    ["getOwnedMerchantCommercialAgreementReview", "GET", "/v1/merchants/stores/{storeID}/commercial-agreement"],
    ["getWltDevelopmentHealth", "GET", "/health"],
    ["listCurrentCaptainPersonalFundingTransactions", "GET", "/v1/captains/me/personal-funding/transactions"],
    ["listCurrentCustomerWalletTransactions", "GET", "/v1/wallets/me/transactions"],
    ["recordIsolatedFinanceAgreementDecision", "POST", "/v1/operators/stores/{storeID}/commercial-agreement/decisions"],
    ["recordIsolatedFinanceAgreementProposal", "POST", "/v1/operators/stores/{storeID}/commercial-agreement/proposals"],
    ["recordIsolatedMerchantAgreementDecision", "POST", "/v1/merchants/stores/{storeID}/commercial-agreement/decisions"],
  ],
};
function contractRouteCases(contract, owner) {
  const mainFile = path.join(contract, owner + ".openapi.yaml");
  const files = [mainFile, ...readdirSync(path.join(contract, "paths"))
    .filter(name => name.endsWith(".yaml")).map(name => path.join(contract, "paths", name))];
  const documents = new Map(files.map(file => {
    const text = readFileSync(file, "utf8");
    return [file, { text, value: YAML.parse(text) }];
  }));
  return Object.entries(documents.get(mainFile).value.paths).map(([route, entry]) => {
    const fragmentFile = path.resolve(contract, entry.$ref.split("#")[0]);
    const operations = Object.entries(documents.get(fragmentFile).value.paths[route])
      .filter(([, operation]) => typeof operation?.operationId === "string");
    assert.ok(operations.length, route);
    return { route, mainFile, fragmentFile, documents, operations };
  });
}

const browserScoped = operation => operation.security.some(requirement =>
  Object.keys(requirement).some(name => name.startsWith("Browser")));
const nativeOnly = operation => JSON.stringify(operation.security) === '[{"OpaqueSession":[]}]';
const pathPointer = route => "/paths/" + route.replaceAll("~", "~0").replaceAll("/", "~1");

function withContractDrift(row, mutate, check) {
  const documents = new Map([...row.documents].map(([file, document]) =>
    [file, structuredClone(document.value)]));
  const changed = new Set();
  const edit = file => { changed.add(file); return documents.get(file); };
  // Move references to the exact relocated Path Item or operation, including
  // response references from other operations in the same owner contract.
  function relocateReferences(from, to, targets) {
    for (const [file, document] of documents) {
      const visit = value => {
        if (!value || typeof value !== "object") return;
        if (typeof value.$ref === "string") {
          const [relative, pointer] = value.$ref.split("#");
          const target = relative ? path.resolve(path.dirname(file), relative) : file;
          if (targets.includes(target) && (pointer === from || pointer?.startsWith(from + "/"))) {
            value.$ref = relative + "#" + to + pointer.slice(from.length);
            changed.add(file);
          }
        }
        for (const child of Object.values(value)) visit(child);
      };
      visit(document);
    }
  }
  function publish() {
    for (const file of changed) writeFileSync(file, YAML.stringify(documents.get(file)));
  }
  try {
    const result = mutate({ edit, relocateReferences, publish });
    publish();
    check(result);
  } finally {
    for (const file of changed) writeFileSync(file, row.documents.get(file).text);
  }
}

function withRouteDrift(row, verifyReference, check) {
  withContractDrift(row, ({ edit, relocateReferences, publish }) => {
    const main = edit(row.mainFile);
    const fragment = edit(row.fragmentFile);
    const drift = row.route + "-drift";
    assert.ok(!Object.hasOwn(main.paths, drift));
    main.paths[drift] = main.paths[row.route];
    delete main.paths[row.route];
    if (verifyReference) {
      publish();
      verifyReference();
    }
    fragment.paths[drift] = fragment.paths[row.route];
    delete fragment.paths[row.route];
    relocateReferences(pathPointer(row.route), pathPointer(drift), [row.mainFile, row.fragmentFile]);
    return drift;
  }, check);
}

function withOperationDrift(row, method, change, check) {
  withContractDrift(row, ({ edit, relocateReferences }) => {
    const item = edit(row.fragmentFile).paths[row.route];
    if (change === "method") {
      const alternative = ["get", "post", "put", "patch", "delete", "head", "options", "trace"]
        .find(candidate => !Object.hasOwn(item, candidate));
      assert.ok(alternative);
      item[alternative] = item[method];
      delete item[method];
      relocateReferences(pathPointer(row.route) + "/" + method, pathPointer(row.route) + "/" + alternative,
        [row.mainFile, row.fragmentFile]);
    } else {
      assert.equal(change, "identity");
      item[method].operationId += "Drift";
    }
  }, check);
}

for (const owner of Object.keys(retainedOperations)) {
  test(owner + " operations are exactly reproducible and match owner OpenAPI", () => {
    const first = generatedOperationSource(owner);
    const second = generatedOperationSource(owner);
    assert.equal(first, second);
    assert.equal(first, readFileSync(generatedOperationsPath(owner), "utf8"));
    const rows = operationRows(owner);
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
    assert.ok(rows.every(row => row.path.startsWith("/")));
    for (const [id, method, endpoint] of retainedOperations[owner]) {
      assert.ok(rows.some(row => row.id === id && row.method === method && row.path === endpoint),
        "previously admitted operation missing or changed: " + id);
    }
  });

  test(owner + " distinguishes native route drift from scoped browser authority drift", async t => {
    const { base, contract } = fixture(t, owner);
    const initial = generatedOperationSource(owner, base);
    const original = operationRows(owner, base);
    const cases = contractRouteCases(contract, owner);
    const native = cases.find(row => row.operations.every(([, op]) => nativeOnly(op)));
    const scoped = cases.filter(row => row.operations.some(([, op]) => browserScoped(op)));
    assert.ok(scoped.length, "owner must have browser-scoped operations");
    if (owner !== "wlt") assert.ok(native, "native bearer-only route must be exercised");
    const rejectReference = () => assert.throws(() => generatedOperationSource(owner, base),
      /PathItem reference does not match declared path/);
    if (native) {
      await t.test("native route: inconsistent reference rejects, coherent relocation changes manifest", () => {
        withRouteDrift(native, rejectReference, drift => {
          assert.notEqual(generatedOperationSource(owner, base), initial);
          const expected = original.map(row => row.path === native.route ? { ...row, path: drift } : row);
          assert.deepEqual(operationRows(owner, base), expected);
        });
      });
    }
    for (const [index, row] of scoped.entries()) {
      await t.test("scoped route cannot move: " + row.route, () => {
        withRouteDrift(row, !native && index === 0 ? rejectReference : undefined,
          () => assert.throws(() => generatedOperationSource(owner, base), /Explicit owner security/));
      });
    }
    for (const row of scoped) {
      for (const [method, operation] of row.operations.filter(([, op]) => browserScoped(op))) {
        await t.test("scoped method and identity cannot drift: " + operation.operationId, () => {
          const reject = () => assert.throws(() => operationRows(owner, base), /Explicit owner security/);
          withOperationDrift(row, method, "method", reject);
          withOperationDrift(row, method, "identity", reject);
        });
      }
    }
    assert.equal(generatedOperationSource(owner, base), initial, "fixture must restore the original contract");
  });
}

test("generator does not follow a path fragment outside the owner directory", t => {
  const { base, contract } = fixture(t, "dsh");
  const mainFile = path.join(contract, "dsh.openapi.yaml");
  const source = readFileSync(mainFile, "utf8");
  assert.ok(source.includes("./paths/stores.yaml"));
  writeFileSync(mainFile, source.replace("./paths/stores.yaml", "./paths/../shadow.yaml"));
  assert.throws(() => operationRows("dsh", base), /outside canonical owner/);
});

test("generator rejects operation IDs that collide across path fragments", t => {
  const { base, contract } = fixture(t, "dsh");
  const file = path.join(contract, "paths", "stores.yaml");
  const source = readFileSync(file, "utf8");
  assert.ok(source.includes("operationId: listPublicStores"));
  writeFileSync(file, source.replace("operationId: listPublicStores", "operationId: listPublicVerticals"));
  assert.throws(() => operationRows("dsh", base), /duplicate or unsafe operationId/);
});

test("owner fingerprints detect changes beyond operation names and routes", t => {
  const { base, contract } = fixture(t, "wlt");
  const baseline = generatedOperationSource("wlt", base);
  const rows = operationRows("wlt", base);
  const mutations = [
    ["paths/wallets.yaml", "'403':", "'404':"],
    ["paths/wallets.yaml", "const: no-store", "const: private"],
    ["paths/wallets.yaml", "#/components/schemas/Error", "#/components/schemas/CustomerWalletBalance"],
    ["wlt.openapi.yaml", "additionalProperties: false", "additionalProperties: true"],
  ];
  for (const [file, before, after] of mutations) {
    const filename = path.join(contract, file);
    const source = readFileSync(filename, "utf8");
    assert.ok(source.includes(before));
    writeFileSync(filename, source.replace(before, after));
    assert.deepEqual(operationRows("wlt", base), rows);
    assert.notEqual(generatedOperationSource("wlt", base), baseline, before);
    writeFileSync(filename, source);
  }
});

test("fingerprints ignore YAML comments and mapping order", t => {
  const { base, contract } = fixture(t, "wlt");
  const baseline = generatedOperationSource("wlt", base);
  const filename = path.join(contract, "paths", "wallets.yaml");
  const source = readFileSync(filename, "utf8");
  const changed = source.replace("type: string, const: no-store", "const: no-store, type: string");
  assert.notEqual(changed, source);
  writeFileSync(filename, "# comment outside the parsed contract\n" + changed);
  assert.equal(generatedOperationSource("wlt", base), baseline);
});

test("WLT exact YER domains distinguish individual bigint amounts from aggregates", () => {
  const { schemas } = readBundledContract("wlt").components;
  const positiveRef = "#/components/schemas/PositiveInt64Yer";
  const nonnegativeRef = "#/components/schemas/NonnegativeInt64Yer";
  const aggregateRef = "#/components/schemas/NonnegativeAggregateYer";
  const subscriptionRef = "#/components/schemas/AgreementSubscriptionAmountYer";
  assert.equal(schemas.FundingTransaction.properties.amountYer.$ref, positiveRef);
  assert.equal(schemas.OrderPaymentAllocation.properties.totalYer.$ref, positiveRef);
  for (const name of ["walletYer", "cashYer"]) {
    assert.equal(schemas.OrderPaymentAllocation.properties[name].$ref, nonnegativeRef);
  }
  for (const name of ["balanceYer", "availableYer"]) {
    assert.equal(schemas.CustomerWalletBalance.properties[name].$ref, aggregateRef);
  }
  for (const name of ["AgreementProposalInput", "CommercialAgreementProposalReview"]) {
    assert.equal(schemas[name].properties.subscriptionAmountYer.$ref, subscriptionRef);
  }
  assert.deepEqual(schemas.NonnegativeInt64Yer.oneOf, [{ type: "string", const: "0" }, { $ref: positiveRef }]);
  assert.deepEqual(schemas.AgreementSubscriptionAmountYer.oneOf, [{ type: "null" }, { $ref: positiveRef }]);
  assert.equal(schemas.PositiveInt64Yer.type, "string");
  assert.equal(schemas.NonnegativeAggregateYer.type, "string");
  const pattern = new RegExp(schemas.PositiveInt64Yer.pattern);
  const aggregate = new RegExp(schemas.NonnegativeAggregateYer.pattern);
  const limit = 9223372036854775807n;
  const candidates = [1n, 9007199254740993n, 10n ** 18n, limit - 1n, limit, limit + 1n, 10n ** 19n - 1n];
  for (let place = 10n; place <= 10n ** 18n; place *= 10n) {
    const prefix = limit / place * place;
    candidates.push(prefix - 1n, prefix, prefix + place - 1n, prefix + place);
  }
  for (const amount of candidates) {
    assert.equal(pattern.test(String(amount)), amount > 0n && amount <= limit, String(amount));
    assert.equal(aggregate.test(String(amount)), true, String(amount));
  }
  assert.equal(aggregate.test("0"), true);
  assert.equal(pattern.test("0"), false);
  assert.equal(aggregate.test("9".repeat(38)), true);
  assert.equal(aggregate.test("9".repeat(39)), false);
  assert.equal(pattern.test("9".repeat(38)), false);
  for (const malformed of ["", "01", "-1", "+1", "1.0", "1e3", "1\n"]) {
    assert.equal(pattern.test(malformed), false, JSON.stringify(malformed));
    assert.equal(aggregate.test(malformed), false, JSON.stringify(malformed));
  }
});

test("WLT proposal contract admits only time text exact at microsecond precision", () => {
  const { proposedEffectiveAt } = readBundledContract("wlt").components.schemas.AgreementProposalInput.properties;
  assert.equal(proposedEffectiveAt.format, "date-time");
  const pattern = new RegExp(proposedEffectiveAt.pattern);
  const instant = "2027-01-01T10:00:00";
  for (const suffix of ["Z", ".1Z", ".000001+03:00", ".0000010000+03:00"]) {
    assert.match(instant + suffix, pattern);
  }
  for (const suffix of [".0000001Z", ".0000010001+03:00", ",000001Z", "+02:60", "+24:00"]) {
    assert.doesNotMatch(instant + suffix, pattern);
  }
});

test("WLT funding continuation and financial readback instants match owner admission", () => {
  const folder = path.join(root, "services", "wlt", "contracts", "openapi");
  const { schemas } = readBundledContract("wlt").components;
  const walletPaths = YAML.parse(readFileSync(path.join(folder, "paths", "wallets.yaml"), "utf8")).paths;
  const cursorRef = "#/components/schemas/FundingHistoryCursor";
  const instantRef = "#/components/schemas/FinancialUtcInstant";
  assert.deepEqual(schemas.FundingTransaction.properties.postedAt, { $ref: instantRef });
  assert.deepEqual(schemas.CommercialAgreementProposalReview.properties.proposedEffectiveAt, { $ref: instantRef });
  const instant = schemas.FinancialUtcInstant;
  assert.equal(instant.format, "date-time");
  const timePattern = new RegExp(instant.pattern);
  for (const value of ["0001-01-01T00:00:00.000001Z", "2026-12-05T00:00:00Z", "9999-12-31T23:59:59.999999Z"]) assert.match(value, timePattern);
  for (const value of ["0000-01-01T00:00:00Z", "0001-01-01T00:00:00.000000Z", "2026-12-05T00:00:00.0000001Z", "2026-12-05T00:00:00+03:00"]) assert.doesNotMatch(value, timePattern);
  const cursor = schemas.FundingHistoryCursor;
  const cursorPattern = new RegExp(cursor.pattern);
  assert.equal(cursor.minLength, 39);
  assert.equal(cursor.maxLength, 208);
  for (let length = 8; length <= 128; length++) {
    for (const stamp of ["2026-12-05T00:00:00Z", "2026-12-05T00:00:00.123456Z"]) {
      const encoded = Buffer.from(`${stamp}|${"a".repeat(length)}`).toString("base64url");
      assert.ok(encoded.length >= cursor.minLength && encoded.length <= cursor.maxLength);
      assert.match(encoded, cursorPattern);
    }
  }
  for (const malformed of ["!".repeat(40), `${"A".repeat(39)}=`, `${"A".repeat(39)}/`, "A".repeat(41), `${"A".repeat(38)}B`, `${"A".repeat(37)}B`]) assert.doesNotMatch(malformed, cursorPattern);
  for (const route of ["/v1/wallets/me/transactions", "/v1/captains/me/personal-funding/transactions"]) {
    const parameter = walletPaths[route].get.parameters.find(p => p.name === "cursor");
    assert.deepEqual(parameter.schema, { $ref: `../wlt.openapi.yaml${cursorRef}` });
  }
  const history = schemas.FundingHistory;
  assert.equal(history.properties.items.maxItems, 10);
  assert.deepEqual(history.properties.nextCursor.oneOf, [{ $ref: cursorRef }, { type: "null" }]);
  assert.equal(history.if.properties.hasMore.const, true);
  assert.equal(history.then.properties.items.minItems, 10);
  assert.equal(history.then.properties.nextCursor.type, "string");
  assert.equal(history.else.properties.nextCursor.type, "null");
});

// Negative cases preserve the previous admission obligations and verify the
// complete local owner boundary before native validation can follow references.
for (const [label, mutate, reason] of [
  ["protected endpoint made public", doc => doc.paths["/v1/wallets/me"].get.security = [], /Explicit owner security/],
  ["bearer scopes changed", doc => doc.paths["/v1/wallets/me"].get.security = [{ OpaqueSession: ["other"] }], /Explicit owner security/],
  ["missing explicit security", doc => delete doc.paths["/v1/wallets/me"].get.security, /Explicit owner security/],
  ["browser grant removed from admitted wallet", doc => doc.paths["/v1/wallets/me"].get.security = [{ OpaqueSession: [] }], /Explicit owner security/],
  ["missing 401", doc => delete doc.paths["/v1/wallets/me"].get.responses["401"], /missing 401/],
  ["missing JSON error schema", doc => delete doc.paths["/v1/wallets/me"].get.responses["403"].content, /Missing JSON response schema/],
  ["unresolved schema pointer", doc => doc.paths["/v1/wallets/me"].get.responses["403"].content["application/json"].schema.$ref = "../wlt.openapi.yaml#/components/schemas/Unknown", /Unresolved owner reference/],
  ["network reference", doc => doc.paths["/v1/wallets/me"].get.responses["403"].content["application/json"].schema.$ref = "https://example.invalid/schema.yaml#/error", /Reference outside canonical owner/],
  ["foreign owner reference", doc => doc.paths["/v1/wallets/me"].get.responses["403"].content["application/json"].schema.$ref = "../../../identity/contracts/openapi/identity.openapi.yaml#/components/schemas/Error", /outside canonical owner/],
  ["unlinked route", doc => doc.paths["/v1/unlinked"] = doc.paths["/v1/wallets/me"], /Unlinked owner path/],
]) {
  test("owner admission rejects " + label, t => {
    const { base, contract } = fixture(t, "wlt");
    const file = path.join(contract, "paths", "wallets.yaml");
    const doc = YAML.parse(readFileSync(file, "utf8"));
    mutate(doc);
    writeFileSync(file, YAML.stringify(doc, { aliasDuplicateObjects: false }));
    assert.throws(() => generatedOperationSource("wlt", base), reason);
  });
}

test("owner admission rejects an orphan module and duplicate YAML keys", t => {
  const { base, contract } = fixture(t, "wlt");
  const orphan = path.join(contract, "paths", "orphan.yaml");
  writeFileSync(orphan, "paths:\n  /orphan:\n    get:\n      operationId: orphan\n");
  assert.throws(() => generatedOperationSource("wlt", base), /Unreferenced path module/);
  rmSync(orphan);
  const file = path.join(contract, "paths", "wallets.yaml");
  writeFileSync(file, readFileSync(file, "utf8") + "\npaths: {}\n");
  assert.throws(() => generatedOperationSource("wlt", base), /Invalid YAML/);
});

test("owner admission rejects linked fragment directories", t => {
  const { base, contract } = fixture(t, "wlt");
  const external = path.join(base, "external");
  cpSync(path.join(contract, "paths"), external, { recursive: true });
  rmSync(path.join(contract, "paths"), { recursive: true });
  const linked = path.join(contract, "paths");
  symlinkSync(external, linked, process.platform === "win32" ? "junction" : "dir");
  try { assert.throws(() => generatedOperationSource("wlt", base), /Unsafe contract directory/); }
  finally { rmSync(linked); }
});

test("native Redocly specification rules reject structurally invalid operation parameters", t => {
  const { contract } = fixture(t, "wlt");
  const file = path.join(contract, "paths", "wallets.yaml");
  const doc = YAML.parse(readFileSync(file, "utf8"));
  doc.paths["/v1/wallets/me/transactions"].get.parameters[0].in = "invalid-location";
  writeFileSync(file, YAML.stringify(doc));
  const cli = path.join(root, "node_modules", "@redocly", "cli", "bin", "cli.js");
  assert.throws(() => execFileSync(process.execPath, [cli, "lint", "--extends", "spec", path.join(contract, "wlt.openapi.yaml")],
    { cwd: root, stdio: "pipe", encoding: "utf8", timeout: 30000 }), error => {
    assert.equal(error.status, 1);
    assert.match(error.stderr + error.stdout, /invalid-location|parameters.*in|struct/i);
    return true;
  });
});
function publicationFixture(t, owner = "wlt") {
  const { base } = fixture(t, owner);
  const target = generatedOperationsPath(owner, base);
  mkdirSync(path.dirname(target), { recursive: true });
  const invoke = (options, args) => {
    // Run the canonical implementation in an independent native process.
    // Only contracts and output live in the disposable fixture.
    const entry = 'import { main } from ' + JSON.stringify(new URL("./generate-openapi-operations.mjs", import.meta.url).href) +
      '; process.exitCode = main(process.argv.slice(1), process.cwd());';
    const result = spawnSync(process.execPath, [...options, "--input-type=module", "--eval", entry, "--", ...args], {
      cwd: base, encoding: "utf8", windowsHide: true, timeout: 15000,
    });
    if (result.error) throw result.error;
    return result;
  };
  return { base, target, run: (...options) => invoke(options, [owner]), check: () => invoke([], ["--check", owner]), expected: generatedOperationSource(owner, base) };
}

test("native CLI verifies the canonical checkout and rejects duplicate or unknown owners", () => {
  const script = path.join(root, "tools/dev/generate-openapi-operations.mjs");
  const invoke = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  const checked = invoke("--check");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  for (const owner of ["identity", "dsh", "wlt"]) assert.match(checked.stdout, new RegExp("GENERATED_OWNER_OPERATIONS_PASS owner=" + owner + " "));
  for (const args of [["--check", "wlt", "wlt"], ["--check", "unknown"]]) {
    const rejected = invoke(...args);
    assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /Usage:/);
  }
});

test("actual generator publishes missing and stale output without rewriting an identical projection", t => {
  const { target, run, expected } = publicationFixture(t);
  assert.equal(run().status, 0);
  assert.equal(readFileSync(target, "utf8"), expected);
  writeFileSync(target, "STALE");
  assert.equal(run().status, 0);
  assert.equal(readFileSync(target, "utf8"), expected);
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(target, old, old);
  const before = statSync(target, { bigint: true });
  assert.equal(run().status, 0);
  const after = statSync(target, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(readdirSync(path.dirname(target)), [path.basename(target)]);
});

test("actual generator check admits only exact published UTF-8 bytes", t => {
  const { target, run, check, expected } = publicationFixture(t);
  const canonical = Buffer.from(expected, "utf8");
  assert.equal(run().status, 0);
  assert.equal(check().status, 0);
  const variants = [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]),
    Buffer.concat([canonical, Buffer.from([0xff])]),
    Buffer.from(expected.replaceAll("\n", "\r\n")),
    Buffer.from(expected.trimEnd()),
  ];
  for (const bytes of variants) {
    writeFileSync(target, bytes);
    const rejected = check();
    assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /GENERATED_OWNER_OPERATIONS_DRIFT/);
    assert.deepEqual(readFileSync(target), bytes, "read-only check must not repair output");
    assert.equal(run().status, 0);
    assert.deepEqual(readFileSync(target), canonical);
    assert.equal(check().status, 0);
  }
});

test("actual generator rejects an existing hard-linked output without changing external bytes", t => {
  const { base, target, run } = publicationFixture(t);
  const external = path.join(base, "unrelated.txt");
  writeFileSync(external, "PRESERVE_EXTERNAL");
  linkSync(external, target);
  const result = run();
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(external, "utf8"), "PRESERVE_EXTERNAL");
  assert.equal(readFileSync(target, "utf8"), "PRESERVE_EXTERNAL");
});

test("publication cannot overwrite unrelated bytes when the output name changes at the final write boundary", t => {
  const { base, target, run, expected } = publicationFixture(t);
  const external = path.join(base, "unrelated.txt");
  const preload = path.join(base, "race.cjs");
  writeFileSync(external, "PRESERVE_EXTERNAL");
  writeFileSync(target, "STALE");
  // A deterministic race at the actual native file operation, confined to the
  // disposable fixture. The old path-write follows the replacement hard link.
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const target = ' + JSON.stringify(target) + ';',
    'const external = ' + JSON.stringify(external) + ';',
    'const write = fs.writeFileSync, rename = fs.renameSync;',
    'let swapped = false;',
    'function swap() {',
    '  if (swapped) return;',
    '  swapped = true;',
    '  fs.unlinkSync(target);',
    '  fs.linkSync(external, target);',
    '  process.stdout.write("FIXTURE_NAME_CHANGED\\n");',
    '}',
    'fs.writeFileSync = function(file, ...args) { if (file === target) swap(); return write.call(this, file, ...args); };',
    'fs.renameSync = function(source, destination) { if (destination === target) swap(); return rename.call(this, source, destination); };',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = run("--require", preload);
  assert.match(result.stdout, /FIXTURE_NAME_CHANGED/);
  assert.equal(readFileSync(external, "utf8"), "PRESERVE_EXTERNAL");
  if (result.status === 0) assert.equal(readFileSync(target, "utf8"), expected);
});

test("a concurrent initial publication cannot be overwritten", t => {
  const { base, target, run } = publicationFixture(t);
  const preload = path.join(base, "appearing.cjs");
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const target = ' + JSON.stringify(target) + ';',
    'const link = fs.linkSync;',
    'fs.linkSync = function(source, destination) {',
    '  if (destination === target) fs.writeFileSync(target, "PEER_OUTPUT", { flag: "wx" });',
    '  return link.call(this, source, destination);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = run("--require", preload);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(target, "utf8"), "PEER_OUTPUT");
  assert.deepEqual(readdirSync(path.dirname(target)), [path.basename(target)]);
});

test("a native synchronization failure preserves the previous projection and removes only the prepared file", t => {
  const { base, target, run } = publicationFixture(t);
  writeFileSync(target, "PREVIOUS");
  const preload = path.join(base, "failed-sync.cjs");
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'fs.fsyncSync = function() { throw Object.assign(new Error("FIXTURE_SYNC_FAILED"), { code: "EIO" }); };',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = run("--require", preload);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /FIXTURE_SYNC_FAILED/);
  assert.equal(readFileSync(target, "utf8"), "PREVIOUS");
  assert.deepEqual(readdirSync(path.dirname(target)), [path.basename(target)]);
});

test("a redirected generated output directory is rejected without creating or changing files there", t => {
  const { base, target, run } = publicationFixture(t);
  const external = path.join(base, "unrelated-output");
  mkdirSync(external);
  const sentinel = path.join(external, path.basename(target));
  writeFileSync(sentinel, "PRESERVE");
  rmdirSync(path.dirname(target));
  symlinkSync(external, path.dirname(target), process.platform === "win32" ? "junction" : "dir");
  const result = run();
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(sentinel, "utf8"), "PRESERVE");
  assert.deepEqual(readdirSync(external), [path.basename(target)]);
});

test("Identity owner contract preserves no-store and verified bearer challenge on every admitted response", t => {
  const contract = path.join(root, "services", "identity", "contracts", "openapi");
  const directory = mkdtempSync(path.join(tmpdir(), "bthwani-identity-contract-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, "identity.json");
  const cli = path.join(root, "node_modules", "@redocly", "cli", "bin", "cli.js");
  // Inspect native OpenAPI resolution, including shared response references.
  // A reference must not exempt any operation from its mandatory headers.
  execFileSync(process.execPath, [cli, "bundle", path.join(contract, "identity.openapi.yaml"),
    "--dereferenced", "--output", output], { cwd: root, stdio: "pipe", timeout: 30000 });
  const main = JSON.parse(readFileSync(output, "utf8"));
  const protectedMethods = {
    "/v1/sessions/current": "GET, DELETE",
    "/v1/browser/sessions/current": "GET, DELETE",
    "/v1/browser/operators/me/access": "GET",
    "/v1/browser/operators/{actorId}/permissions": "GET",
    "/v1/browser/operators/{actorId}/permissions/{permission}": "PATCH",
    "/v1/internal/browser/owner-session": "GET",
    "/v1/sessions/persistent": "POST",
    "/v1/sessions/refresh": "POST, DELETE",
    "/v1/operators/me/permissions/{permission}": "GET",
    "/v1/operators/me/permission-sets/{permissions}": "GET",
  };
  const gaps = [];
  for (const [route, item] of Object.entries(main.paths)) {
    for (const operation of Object.values(item)) {
      if (!operation.operationId) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        const cache = response.headers?.["Cache-Control"];
        if (cache?.required !== true || cache.schema?.const !== "no-store") gaps.push(operation.operationId + " " + status + " no-store");
      }
      if (operation.security.some(requirement => Object.hasOwn(requirement, "OpaqueSession") || Object.hasOwn(requirement, "BrowserOwnerGrant")) && operation.responses["401"]) {
        const challenge = operation.responses["401"].headers?.["WWW-Authenticate"];
        if (challenge?.required !== true || challenge.schema?.const !== 'Bearer realm="identity"') gaps.push(operation.operationId + " bearer challenge");
      }
      // Method-specific outer Operator routes use mux routing.
      if (route === "/health" || route.startsWith("/v1/operators/{actorId}")) continue;
      const refusal = operation.responses["405"];
      const allowed = protectedMethods[route] ?? "POST";
      const error = refusal?.content?.["application/json"]?.schema;
      if (refusal?.headers?.Allow?.schema?.const !== allowed || refusal.headers.Allow.required !== true ||
        error?.additionalProperties !== false || !error.required?.includes("error") ||
        error.properties?.error?.const !== "METHOD_NOT_ALLOWED") gaps.push(operation.operationId + " method refusal");
    }
  }
  assert.deepEqual(gaps, []);
});

test("Identity opaque 256-bit wire fields share the canonical base64url schema", () => {
  const folder = path.join(root, "services", "identity", "contracts", "openapi");
  const entry = YAML.parse(readFileSync(path.join(folder, "identity.openapi.yaml"), "utf8"));
  const schema = entry.components.schemas.Opaque256;
  assert.equal(schema.type, "string");
  assert.equal(schema.minLength, 43);
  assert.equal(schema.maxLength, 43);
  const pattern = new RegExp(schema.pattern, "u");
  const admits = value => value.length === 43 && pattern.test(value);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const byte of [0, 17, 255]) {
    const prefix = Buffer.alloc(32, byte).toString("base64url").slice(0, 42);
    for (const char of alphabet) {
      const value = prefix + char;
      assert.equal(admits(value), Buffer.from(value, "base64url").toString("base64url") === value);
    }
  }
  for (const value of ["", "A".repeat(42), "A".repeat(44), "A".repeat(42) + "=", "A".repeat(42) + "/", "A".repeat(42) + "\n", "A".repeat(43) + "\n"]) {
    assert.equal(admits(value), false);
  }
  const documents = [["identity.openapi.yaml", entry], ...readdirSync(path.join(folder, "paths")).filter(name => name.endsWith(".yaml")).map(name =>
    ["paths/" + name, YAML.parse(readFileSync(path.join(folder, "paths", name), "utf8"))])];
  let count = 0;
  for (const [name, document] of documents) {
    const expected = (name.startsWith("paths/") ? "../identity.openapi.yaml" : "") + "#/components/schemas/Opaque256";
    const visit = value => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (["accessToken", "refreshToken", "ceremonyId", "proof"].includes(key)) {
          assert.deepEqual(child, { $ref: expected }, name + " " + key);
          count++;
        }
        visit(child);
      }
    };
    visit(document);
  }
  assert.equal(count, 14);
});

test("Identity persistent session contract distinguishes isolated original Operator policy from ordinary sessions", () => {
  const folder = path.join(root, "services", "identity", "contracts", "openapi");
  const session = YAML.parse(readFileSync(path.join(folder, "paths", "session.yaml"), "utf8")).paths;
  const start = session["/v1/sessions/persistent"].post.description;
  const rotate = session["/v1/sessions/refresh"].post.description;
  const revoke = session["/v1/sessions/refresh"].delete.description;
  assert.match(start, /original bootstrapped Operator.*admitted isolated development.*24-hour idle and absolute/);
  assert.match(start, /ordinary Operators.*8-hour idle and 12-hour absolute/);
  assert.match(start, /Customer, Merchant and Captain.*30-day idle and 90-day absolute/);
  assert.match(start, /existing families.*absolute deadline/);
  assert.match(rotate, /original absolute deadline/);
  assert.match(rotate, /5 minutes for Operators and 15 minutes for other roles/);
  assert.match(rotate, /earlier of the renewed idle and original absolute deadlines/);
  assert.match(rotate, /one-minute race window/);
  assert.match(revoke, /just-consumed refresh credential.*one-minute race window/);
  assert.match(revoke, /without renewing or reviving/);
});


test("Identity scoped grant contracts enumerate exact owner refusal codes", () => {
  const folder = path.join(root, "services", "identity", "contracts", "openapi");
  const { paths } = YAML.parse(readFileSync(path.join(folder, "paths", "browser-owner-grants.yaml"), "utf8"));
  const cases = [
    [paths["/v1/browser/sessions/owner-grant"].post, {400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 409: "SESSION_CONTEXT_CHANGED", 503: "OWNER_UNAVAILABLE"}],
    [paths["/v1/internal/browser/owner-session"].get, {400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 503: "OWNER_UNAVAILABLE"}],
  ];
  for (const [operation, errors] of cases) {
    assert.deepEqual(Object.keys(operation.responses).sort(), ["200", "405", ...Object.keys(errors)].sort());
    for (const [status, code] of Object.entries(errors)) {
      const schema = operation.responses[status].content["application/json"].schema;
      assert.deepEqual(schema.allOf, [
        { $ref: "../identity.openapi.yaml#/components/schemas/Error" },
        { properties: { error: { const: code } } },
      ], operation.operationId + " " + status);
    }
  }
});

test("Identity browser transport cannot replace native authority or broaden cookie scope", t => {
  const { base, contract } = fixture(t, "identity");
  const entry = path.join(contract, "identity.openapi.yaml");
  const main = YAML.parse(readFileSync(entry, "utf8"));
  main.components.securitySchemes.BrowserCustomerRefresh.name = "__Host-bthwani-merchant-refresh";
  writeFileSync(entry, YAML.stringify(main));
  assert.throws(() => operationRows("identity", base), /Invalid browser cookie scheme/);
});

test("one grant contract rejects ambiguous groups and destination drift", async t => {
  const { base } = fixture(t, "dsh");
  const identityFolder = path.join(base, "services", "identity", "contracts", "openapi");
  cpSync(path.join(root, "services", "wlt", "contracts", "openapi"),
    path.join(base, "services", "wlt", "contracts", "openapi"), { recursive: true });
  const file = path.join(identityFolder, "paths", "browser-owner-grants.yaml");
  const original = readFileSync(file, "utf8");
  const permissionKey = "x-bthwani-operator-permissions";
  const roleKey = "x-bthwani-roles";
  const compound = groups => groups.find(group => group[permissionKey].length > 1);
  const participant = groups => groups.find(group => !group[roleKey].includes("operator"));
  const consumers = ["identity", "dsh", "wlt"];

  // Each malformed authority declaration must fail closed in every owner's
  // generated projection, not merely in Identity's own TypeScript output.
  const invalid = [
    ["duplicate operation", groups => groups[1].enum.push(groups[0].enum[0]), /Duplicate or invalid grant operation/],
    ["destination drift", groups => groups[0]["x-bthwani-destination"] = "wlt", /Grant destinations differ/],
    ["operator without scope", groups => participant(groups)[roleKey].push("operator"), /Invalid grant group/],
    ["missing scope set", groups => delete compound(groups)[permissionKey], /Invalid grant group/],
    ["empty scope set", groups => compound(groups)[permissionKey] = [], /Invalid grant group/],
    ["null scope set", groups => compound(groups)[permissionKey] = null, /Invalid grant group/],
    ["scalar scope set", groups => compound(groups)[permissionKey] = "platform_policies", /Invalid grant group/],
    ["legacy scalar alongside set", groups => compound(groups)["x-bthwani-operator-permission"] = "platform_policies", /Invalid grant group/],
    ["legacy scalar replacing set", groups => {
      const group = compound(groups);
      delete group[permissionKey];
      group["x-bthwani-operator-permission"] = "platform_policies";
    }, /Invalid grant group/],
    ["duplicate scope", groups => compound(groups)[permissionKey].push(compound(groups)[permissionKey][0]), /Invalid grant group/],
    ["unknown scope", groups => compound(groups)[permissionKey].push("not_a_platform_scope"), /Invalid grant group/],
    ["non-string scope", groups => compound(groups)[permissionKey].push(1), /Invalid grant group/],
    ["participant with operator scope", groups => participant(groups)[permissionKey] = ["operations"], /Invalid grant group/],
    ["duplicate role", groups => compound(groups)[roleKey].push("operator"), /Invalid grant group/],
    ["unknown role", groups => compound(groups)[roleKey].push("unknown_role"), /Invalid grant group/],
  ];
  for (const [name, mutate, expected] of invalid) {
    await t.test(name, () => {
      const doc = YAML.parse(original);
      mutate(doc.components.parameters.BrowserOwnerOperation.schema.oneOf);
      writeFileSync(file, YAML.stringify(doc));
      for (const owner of consumers) {
        assert.throws(() => generatedOperationSource(owner, base), expected, owner);
      }
    });
  }
  // The real unchanged declaration must still generate all three projections.
  writeFileSync(file, original);
  for (const owner of consumers) {
    assert.equal(generatedOperationSource(owner, base), generatedOperationSource(owner, root), owner);
  }
});

test("DSH browser request shape follows resolved owner parameters and body declarations", t => {
  const { base, contract } = fixture(t, "dsh");
  const file = path.join(contract, "paths", "notifications.yaml");
  const original = readFileSync(file, "utf8");
  const rows = () => operationRows("dsh", base);
  const shape = id => rows().find(row => row.id === id).browserRequest;
  assert.deepEqual(shape("listCurrentActorNotifications"), {body:false,query:["after","includeOrderReadiness"],requiredQuery:[]});
  assert.deepEqual(shape("markCurrentActorNotificationRead"), {body:false,query:[],requiredQuery:[]});
  assert.deepEqual(shape("evaluateCurrentCustomerDeliveryAddress"), {body:false,query:["addressId"],requiredQuery:["addressId"]});
  assert.deepEqual(shape("registerMerchantStore"), {body:true,query:[],requiredQuery:[]});
  const doc = YAML.parse(original);
  const operation = doc.paths["/v1/actors/me/notifications"].get;
  operation.parameters[0].required = true;
  writeFileSync(file,YAML.stringify(doc));
  assert.deepEqual(shape("listCurrentActorNotifications").requiredQuery,["after"]);
  assert.match(generatedOperationSource("dsh",base), /listCurrentActorNotifications: \{"body":false,"query":\["after","includeOrderReadiness"\],"requiredQuery":\["after"\]\}/);
  operation.parameters.push({...operation.parameters[0]});
  writeFileSync(file,YAML.stringify(doc));
  assert.throws(() => rows(), /Duplicate browser request parameter/);
});
