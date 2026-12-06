package orders

import (
	"context"
	"errors"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

func TestStageTargetAdmission(t *testing.T) {
	actor := identityaccess.VerifiedActor{Subject: "operator-proof", Role: identityaccess.OperatorRole}
	valid := StageTargetChange{Mode: CustomerPickup, Stage: ReadyForCustomerPickup, OperationID: "target-proof", TargetMinutes: 30, WarningMinutes: 10, Reason: "Reviewed target"}
	if !validStageTargetChange(valid, actor) {
		t.Fatal("valid target denied")
	}
	for _, tc := range []struct {
		mode  FulfillmentMode
		ready Stage
	}{{BthwaniCaptain, ReadyForDispatch}, {PartnerCaptain, ReadyForStoreCaptain}, {CustomerPickup, ReadyForCustomerPickup}} {
		for _, stage := range []Stage{Created, MerchantAccepted, Preparing, ReadyForDispatch, ReadyForStoreCaptain, ReadyForCustomerPickup, Delivered, PickedUp, Cancelled, Rejected, "CAPTAIN_ASSIGNED"} {
			change := valid
			change.Mode = tc.mode
			change.Stage = stage
			want := stage == Created || stage == MerchantAccepted || stage == Preparing || stage == tc.ready
			if validStageTargetChange(change, actor) != want {
				t.Errorf("%s/%s expected %t", tc.mode, stage, want)
			}
		}
	}
	for _, modify := range []func(*StageTargetChange){
		func(v *StageTargetChange) { v.ExpectedVersion = -1 },
		func(v *StageTargetChange) { v.ExpectedVersion = jsonwire.MaxExactInteger },
		func(v *StageTargetChange) { v.TargetMinutes = 0 },
		func(v *StageTargetChange) { v.TargetMinutes = 1441 },
		func(v *StageTargetChange) { v.WarningMinutes = -1 },
		func(v *StageTargetChange) { v.WarningMinutes = v.TargetMinutes },
		func(v *StageTargetChange) { v.Reason = "" },
		func(v *StageTargetChange) { v.Reason = " reason " },
		func(v *StageTargetChange) { v.Reason = "reason\n" },
		func(v *StageTargetChange) { v.OperationID = "x" },
	} {
		change := valid
		modify(&change)
		if _, err := RecordStageTarget(context.Background(), nil, "dsh_test_proof", actor, change); !errors.Is(err, ErrInvalidCommand) {
			t.Fatalf("invalid target admitted: %+v %v", change, err)
		}
	}
	actor.Role = identityaccess.MerchantRole
	if validStageTargetChange(valid, actor) {
		t.Fatal("Merchant gained approval authority")
	}
	actor.Role = identityaccess.OperatorRole
	if _, err := RecordStageTarget(context.Background(), nil, "dsh_test_proof", actor, valid); !errors.Is(err, ErrInvalidCommand) {
		t.Fatalf("missing transaction admitted: %v", err)
	}
}
