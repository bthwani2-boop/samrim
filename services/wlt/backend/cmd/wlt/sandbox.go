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

func runSandboxFunding(ctx context.Context, command string, args []string, input io.Reader, output io.Writer, getenv func(string) string) error {
	dsn := getenv("WLT_SANDBOX_DATABASE_URL")
	if getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || !isolatedDatabaseURL(dsn, "bthwani_wlt_sandbox") {
		return errors.New("sandbox funding requires the dedicated isolated loopback database role")
	}
	var amount, revision int64
	role := "customer"
	if command == "post-sandbox-captain-funding" || command == "reverse-sandbox-captain-funding" {
		role = "captain"
	}
	switch command {
	case "record-sandbox-captain-financial-relationship":
		if len(args) != 5 {
			return errors.New("usage: wlt " + command + " <actor> <expected-revision> <terms-digest> <operation> <decision>; provide the session token on stdin")
		}
		value, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil || value < 0 || value > 9007199254740990 || strconv.FormatInt(value, 10) != args[1] {
			return errors.New("invalid relationship revision")
		}
		revision = value
	case "post-sandbox-funding", "post-sandbox-captain-funding", "verify-sandbox-provider-funding", "verify-sandbox-captain-provider-funding":
		if len(args) != 2 {
			return errors.New("usage: wlt " + command + " <reference> <whole-yemeni-riyals>; provide the session token on stdin")
		}
		value, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil || value < 1 || strconv.FormatInt(value, 10) != args[1] {
			return errors.New("sandbox funding amount must be positive whole YER")
		}
		amount = value
	case "reverse-sandbox-funding", "reverse-sandbox-captain-funding":
		if len(args) != 1 {
			return errors.New("usage: wlt " + command + " <original-reference>; provide the session token on stdin")
		}
	default:
		return errors.New("unknown WLT command")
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
	if command == "reverse-sandbox-funding" || command == "reverse-sandbox-captain-funding" {
		state, err = wallet.ReverseSandboxFunding(ctx, db, origin, token, role, args[0])
	} else if command == "record-sandbox-captain-financial-relationship" {
		state, err = wallet.RecordSandboxCaptainRelationship(ctx, db, origin, getenv("WLT_DSH_ORIGIN"), token, args[0], revision, args[2], args[3], args[4])
	} else if command == "verify-sandbox-captain-provider-funding" {
		state, err = wallet.VerifySandboxCaptainProviderFunding(ctx, db, origin, getenv("WLT_DSH_ORIGIN"), getenv("WLT_SANDBOX_PROVIDER_ORIGIN"), token, args[0], amount)
	} else if command == "verify-sandbox-provider-funding" {
		state, err = wallet.VerifySandboxProviderFunding(ctx, db, origin, getenv("WLT_SANDBOX_PROVIDER_ORIGIN"), token, args[0], amount)
	} else {
		state, err = wallet.PostSandboxFunding(ctx, db, origin, token, role, args[0], amount)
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
