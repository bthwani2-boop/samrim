import assert from "node:assert/strict";
import test from "node:test";
import {
  parseBeneficiaryDestinationReadback,
  parseBeneficiaryDestinationReceipt,
  prepareBeneficiaryDestinationInput,
} from "./beneficiary-settlement.ts";
import { WltReadError } from "./errors.ts";

test("parseBeneficiaryDestinationReadback validates verified destination and explicit null", () => {
  const absent = parseBeneficiaryDestinationReadback(
    { actorId: "cap-1", beneficiaryRole: "captain", destination: null },
    "cap-1",
    "captain",
  );
  assert.equal(absent.destination, null);

  const present = parseBeneficiaryDestinationReadback(
    {
      actorId: "cap-1",
      beneficiaryRole: "captain",
      destination: {
        destinationId: "dest-000001",
        providerId: "kuraimi",
        identifierType: "ACCOUNT",
        receivingIdentifier: "ACC-123456",
        officialName: "Ahmed Ali",
        status: "VERIFIED",
      },
    },
    "cap-1",
    "captain",
  );
  assert.equal(present.destination?.providerId, "kuraimi");
  assert.throws(
    () => parseBeneficiaryDestinationReadback({ actorId: "cap-2", beneficiaryRole: "captain", destination: null }, "cap-1", "captain"),
    WltReadError,
  );
});

test("prepareBeneficiaryDestinationInput and parseBeneficiaryDestinationReceipt enforce exact schema", () => {
  const prepared = prepareBeneficiaryDestinationInput({
    operationId: "dest-op-0001",
    providerId: "kuraimi",
    identifierType: "ACCOUNT",
    receivingIdentifier: " ACC-123456 ",
    officialName: " Ahmed Ali ",
    status: "VERIFIED",
    reason: " Verified KYC ",
  });
  assert.equal(prepared.receivingIdentifier, "ACC-123456");
  assert.equal(prepared.officialName, "Ahmed Ali");

  assert.throws(() => prepareBeneficiaryDestinationInput({ ...prepared, providerId: "BAD PROVIDER" }), WltReadError);
  assert.throws(() => prepareBeneficiaryDestinationInput({ ...prepared, receivingIdentifier: "123" }), WltReadError);

  const expected = { actorId: "cap-1", beneficiaryRole: "captain", operationId: "dest-op-0001", status: "VERIFIED" };
  const receipt = parseBeneficiaryDestinationReceipt(
    { ...expected, destinationId: "dest-op-0001", state: "RECORDED" },
    expected,
  );
  assert.equal(receipt.state, "RECORDED");
  assert.throws(
    () => parseBeneficiaryDestinationReceipt({ ...expected, destinationId: "other-0001", state: "RECORDED" }, expected),
    WltReadError,
  );
});
