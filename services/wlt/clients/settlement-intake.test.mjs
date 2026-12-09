import assert from "node:assert/strict";
import test from "node:test";
import { WltReadError } from "./errors.ts";
import {
  parseCaptainSettlementIntakeReadback,
  parseCaptainSettlementIntakeReceipt,
  prepareCaptainSettlementIntakeInput,
} from "./settlement-intake.ts";

test("settlement intake parsers enforce destination/state consistency and positive whole YER", () => {
  const ready = parseCaptainSettlementIntakeReadback(
    {
      actorId: "cap-1",
      intake: {
        intakeId: "intk-000001",
        operationId: "intk-000001",
        requestedAmountYer: "5000",
        currency: "YER",
        destinationId: "dest-000001",
        intakeState: "READY_FOR_PAYOUT",
      },
    },
    "cap-1",
  );
  assert.equal(ready.intake?.intakeState, "READY_FOR_PAYOUT");

  assert.throws(
    () => parseCaptainSettlementIntakeReadback(
      {
        actorId: "cap-1",
        intake: {
          intakeId: "intk-000001",
          operationId: "intk-000001",
          requestedAmountYer: "5000",
          currency: "YER",
          destinationId: null,
          intakeState: "READY_FOR_PAYOUT",
        },
      },
      "cap-1",
    ),
    WltReadError,
  );

  const prepared = prepareCaptainSettlementIntakeInput({ operationId: "intk-000002", requestedAmountYer: "5000" });
  assert.equal(prepared.requestedAmountYer, "5000");
  assert.throws(() => prepareCaptainSettlementIntakeInput({ operationId: "intk-000002", requestedAmountYer: "0" }), WltReadError);

  const receipt = parseCaptainSettlementIntakeReceipt(
    { actorId: "cap-1", intakeId: "intk-000002", operationId: "intk-000002", requestedAmountYer: "5000", currency: "YER", state: "RECORDED" },
    { actorId: "cap-1", operationId: "intk-000002", requestedAmountYer: "5000" },
  );
  assert.equal(receipt.state, "RECORDED");
});
