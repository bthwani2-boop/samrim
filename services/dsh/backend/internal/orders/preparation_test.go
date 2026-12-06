package orders

import (
	"errors"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

func TestPreparationProgress(t *testing.T) {
	for _, tc := range []struct {
		mode  FulfillmentMode
		ready Stage
	}{
		{BthwaniCaptain, ReadyForDispatch},
		{PartnerCaptain, ReadyForStoreCaptain},
		{CustomerPickup, ReadyForCustomerPickup},
	} {
		t.Run(string(tc.mode), func(t *testing.T) {
			p := Progress{Mode: tc.mode, Stage: Created, Version: 1}
			for _, step := range []struct {
				action PreparationAction
				stage  Stage
			}{
				{Accept, MerchantAccepted},
				{StartPreparation, Preparing},
				{MarkReady, tc.ready},
			} {
				old := p
				next, err := p.AdvancePreparation(p.Version, step.action, AdjustmentsResolved)
				if err != nil || next.Stage != step.stage || next.Mode != old.Mode || next.Version != old.Version+1 {
					t.Fatalf("progress from %+v via %s: %+v %v", old, step.action, next, err)
				}
				if p != old {
					t.Fatal("original immutable progress mutated")
				}
				p = next
			}
			for _, action := range []PreparationAction{Accept, StartPreparation, MarkReady} {
				if next, err := p.AdvancePreparation(p.Version, action, AdjustmentsResolved); !errors.Is(err, ErrTransition) || next != p {
					t.Fatalf("ready order repeated transition %s: %+v %v", action, next, err)
				}
			}
		})
	}
}

func TestPreparationDeniesUnprovenOrIllegalProgress(t *testing.T) {
	for _, tc := range []struct {
		name       string
		p          Progress
		expected   int64
		action     PreparationAction
		adjustment AdjustmentReadiness
		want       error
	}{
		{"unknown mode", Progress{Mode: "OTHER", Stage: Created, Version: 1}, 1, Accept, AdjustmentsResolved, ErrInvalidProgress},
		{"invalid version", Progress{Mode: CustomerPickup, Stage: Created}, 0, Accept, AdjustmentsResolved, ErrInvalidProgress},
		{"impossible exhausted milestone", Progress{Mode: CustomerPickup, Stage: Created, Version: jsonwire.MaxExactInteger}, jsonwire.MaxExactInteger, Accept, AdjustmentsResolved, ErrInvalidProgress},
		{"stale version", Progress{Mode: CustomerPickup, Stage: MerchantAccepted, Version: 2}, 1, StartPreparation, AdjustmentsResolved, ErrVersion},
		{"future version", Progress{Mode: CustomerPickup, Stage: MerchantAccepted, Version: 2}, 3, StartPreparation, AdjustmentsResolved, ErrVersion},
		{"skip accept", Progress{Mode: CustomerPickup, Stage: Created, Version: 1}, 1, StartPreparation, AdjustmentsResolved, ErrTransition},
		{"skip preparation", Progress{Mode: CustomerPickup, Stage: MerchantAccepted, Version: 2}, 2, MarkReady, AdjustmentsResolved, ErrTransition},
		{"unresolved consent", Progress{Mode: PartnerCaptain, Stage: Preparing, Version: 3}, 3, MarkReady, AdjustmentsPending, ErrReadiness},
		{"unknown adjustment", Progress{Mode: BthwaniCaptain, Stage: Preparing, Version: 3}, 3, MarkReady, "", ErrReadiness},
		{"invalid mode-stage combination", Progress{Mode: CustomerPickup, Stage: ReadyForDispatch, Version: 4}, 4, Accept, AdjustmentsResolved, ErrInvalidProgress},
		{"unknown stage", Progress{Mode: CustomerPickup, Stage: "UNKNOWN", Version: 4}, 4, Accept, AdjustmentsResolved, ErrInvalidProgress},
		{"unknown action", Progress{Mode: CustomerPickup, Stage: Created, Version: 1}, 1, "FORCE_READY", AdjustmentsResolved, ErrTransition},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next, err := tc.p.AdvancePreparation(tc.expected, tc.action, tc.adjustment)
			if !errors.Is(err, tc.want) || next != tc.p {
				t.Fatalf("rejected transition changed progress: %+v %v; want %v", next, err, tc.want)
			}
		})
	}
}

func TestPreparationRequiresCanonicalMilestoneVersion(t *testing.T) {
	for _, tc := range []struct {
		mode  FulfillmentMode
		ready Stage
	}{
		{BthwaniCaptain, ReadyForDispatch},
		{PartnerCaptain, ReadyForStoreCaptain},
		{CustomerPickup, ReadyForCustomerPickup},
	} {
		for _, step := range []struct {
			stage   Stage
			version int64
			action  PreparationAction
		}{
			{Created, 1, Accept},
			{MerchantAccepted, 2, StartPreparation},
			{Preparing, 3, MarkReady},
			{tc.ready, 4, MarkReady},
		} {
			for _, version := range []int64{0, 1, 2, 3, 4, 5, jsonwire.MaxExactInteger, jsonwire.MaxExactInteger + 1} {
				if version == step.version {
					continue
				}
				p := Progress{Mode: tc.mode, Stage: step.stage, Version: version}
				got, err := p.AdvancePreparation(version, step.action, AdjustmentsResolved)
				if !errors.Is(err, ErrInvalidProgress) || got != p {
					t.Errorf("impossible preparation milestone %+v: got %+v, %v", p, got, err)
				}
			}
		}
	}
}

func TestPreparationCannotReopenTerminalOrder(t *testing.T) {
	for _, tc := range []struct {
		mode  FulfillmentMode
		stage Stage
	}{
		{BthwaniCaptain, Delivered},
		{PartnerCaptain, Delivered},
		{CustomerPickup, PickedUp},
		{CustomerPickup, Rejected},
		{BthwaniCaptain, Cancelled},
	} {
		p := Progress{Mode: tc.mode, Stage: tc.stage, Version: 8}
		for _, action := range []PreparationAction{Accept, StartPreparation, MarkReady} {
			next, err := p.AdvancePreparation(8, action, AdjustmentsResolved)
			if !errors.Is(err, ErrTransition) || next != p {
				t.Fatalf("terminal reopened: %+v %v", next, err)
			}
		}
	}
}
