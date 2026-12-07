package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

type sandboxAction uint8

const (
	sandboxPost sandboxAction = iota + 1
	sandboxReverse
	sandboxProvider
	sandboxStatus
	sandboxRelationship
)

type sandboxOperation struct {
	action sandboxAction
	role   string
}

// One explicit command identity selects both the operation and wallet role.
// No unknown command or absent operation can fall through to a posting.
func sandboxOperationFor(command string) (sandboxOperation, bool) {
	switch command {
	case "post-sandbox-funding":
		return sandboxOperation{sandboxPost, "customer"}, true
	case "post-sandbox-captain-funding":
		return sandboxOperation{sandboxPost, "captain"}, true
	case "reverse-sandbox-funding":
		return sandboxOperation{sandboxReverse, "customer"}, true
	case "reverse-sandbox-captain-funding":
		return sandboxOperation{sandboxReverse, "captain"}, true
	case "verify-sandbox-provider-funding":
		return sandboxOperation{sandboxProvider, "customer"}, true
	case "verify-sandbox-captain-provider-funding":
		return sandboxOperation{sandboxProvider, "captain"}, true
	case "read-sandbox-funding-status":
		return sandboxOperation{sandboxStatus, "customer"}, true
	case "read-sandbox-captain-funding-status":
		return sandboxOperation{sandboxStatus, "captain"}, true
	case "record-sandbox-captain-financial-relationship":
		return sandboxOperation{sandboxRelationship, "captain"}, true
	default:
		return sandboxOperation{}, false
	}
}

type sandboxInvocation struct {
	sandboxOperation
	amount, revision int64
	evidenceKind     string
}

func admitSandboxInvocation(command string, args []string) (sandboxInvocation, error) {
	op, ok := sandboxOperationFor(command)
	if !ok {
		return sandboxInvocation{}, errors.New("unknown WLT command")
	}
	inv := sandboxInvocation{sandboxOperation: op}
	var syntax string
	var expected int
	switch op.action {
	case sandboxRelationship:
		expected, syntax = 5, "<actor> <expected-revision> <terms-digest> <operation> <decision>"
	case sandboxPost, sandboxProvider:
		expected, syntax = 2, "<reference> <whole-yemeni-riyals>"
	case sandboxStatus:
		expected, syntax = 3, "<reference> <whole-yemeni-riyals> <SYNTHETIC|PROVIDER>"
	case sandboxReverse:
		expected, syntax = 1, "<original-reference>"
	default:
		return sandboxInvocation{}, errors.New("unknown WLT command")
	}
	if len(args) != expected {
		return sandboxInvocation{}, errors.New("usage: wlt " + command + " " + syntax + "; provide the session token on stdin")
	}
	switch op.action {
	case sandboxRelationship:
		value, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil || value < 0 || value > 9007199254740990 || strconv.FormatInt(value, 10) != args[1] {
			return sandboxInvocation{}, errors.New("invalid relationship revision")
		}
		inv.revision = value
	case sandboxPost, sandboxProvider, sandboxStatus:
		value, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil || value < 1 || strconv.FormatInt(value, 10) != args[1] {
			return sandboxInvocation{}, errors.New("sandbox funding amount must be positive whole YER")
		}
		inv.amount = value
		if op.action == sandboxStatus {
			inv.evidenceKind = args[2]
			if inv.evidenceKind != "SYNTHETIC" && inv.evidenceKind != "PROVIDER" {
				return sandboxInvocation{}, errors.New("invalid funding evidence kind")
			}
		}
	}
	return inv, nil
}

func runSandboxFunding(ctx context.Context, command string, args []string, input io.Reader, output io.Writer, getenv func(string) string) error {
	dsn := getenv("WLT_SANDBOX_DATABASE_URL")
	if getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || !isolatedDatabaseURL(dsn, "bthwani_wlt_sandbox") {
		return errors.New("sandbox funding requires the dedicated isolated loopback database role")
	}
	inv, err := admitSandboxInvocation(command, args)
	if err != nil {
		return err
	}
	raw, err := io.ReadAll(io.LimitReader(input, 46))
	if err != nil || len(raw) > 45 {
		return errors.New("invalid sandbox session input")
	}
	token := strings.TrimSuffix(strings.TrimSuffix(string(raw), "\n"), "\r")
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return errors.New("sandbox database connection rejected")
	}
	defer db.Close()
	origin := getenv("WLT_IDENTITY_ORIGIN")
	var state string
	switch inv.action {
	case sandboxReverse:
		state, err = wallet.ReverseSandboxFunding(ctx, db, origin, token, inv.role, args[0])
	case sandboxRelationship:
		state, err = wallet.RecordSandboxCaptainRelationship(ctx, db, origin, getenv("WLT_DSH_ORIGIN"), token, args[0], inv.revision, args[2], args[3], args[4])
	case sandboxProvider:
		if inv.role == "captain" {
			state, err = wallet.VerifySandboxCaptainProviderFunding(ctx, db, origin, getenv("WLT_DSH_ORIGIN"), getenv("WLT_SANDBOX_PROVIDER_ORIGIN"), token, args[0], inv.amount)
		} else {
			state, err = wallet.VerifySandboxProviderFunding(ctx, db, origin, getenv("WLT_SANDBOX_PROVIDER_ORIGIN"), token, args[0], inv.amount)
		}
	case sandboxStatus:
		state, err = wallet.ReadSandboxFundingStatus(ctx, db, origin, token, inv.role, args[0], inv.amount, inv.evidenceKind)
	case sandboxPost:
		state, err = wallet.PostSandboxFunding(ctx, db, origin, token, inv.role, args[0], inv.amount)
	default:
		return errors.New("unknown WLT command")
	}
	if err != nil {
		return err
	}
	written, err := fmt.Fprintln(output, state)
	if err == nil && written != len(state)+1 {
		err = io.ErrShortWrite
	}
	if err != nil {
		return fmt.Errorf("sandbox receipt delivery unconfirmed; retry the same reference and payload: %w", err)
	}
	return nil
}
