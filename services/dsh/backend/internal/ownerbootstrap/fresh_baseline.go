package ownerbootstrap

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
)

// Reviewed bytes, not a filename or schema marker, authorize SQL execution.
// Update only with the corresponding owner-domain SQL review and integration proof.
var reviewedFreshBaseline = map[string]string{
	"00_marketplace.sql":                    "715b2c30468e2ff18d2c9ea49ff9dd8793b8f2c74dd597b9667c372059d3af5b",
	"10_catalog.sql":                        "59e4fc446ac917baab7910c66332cadbb5eb76e2ae299c6ecb5b6d65ecefdfae",
	"20_store_operations.sql":               "a2c80fce94bfa5408761205ddc2f367d6d7bdac66cc44fb86fd747657f9d7056",
	"30_store_registration.sql":             "1e5e7ce53a43febff6c0756095108262a6007233dc9dd86baeeca9089a943442",
	"40_customer_cart.sql":                  "0637cb9e41c755c437e75e19d7e9c0fe4df6fd6eb5c09c218dae711cd99737ef",
	"45_customer_addresses.sql":             "362d3664b50a1e4d9487d0095b5bc151d14a8bc3117309885c0a4bf1cee05f40",
	"46_customer_favorites.sql":             "20efda08fda9158cf9907216ef2011d7fc7af28e146831ed6f2f795a12aea860",
	"50_captains.sql":                       "6736ff556e1dd58a92fc90215b6c5f8348c2fcccbf997f72590f581887540f4c",
	"55_store_captain_membership.sql":       "e5f355aed7c33d8c8feb14c767242422eabd228d5767328a160044779ebde9f9",
	"60_employees.sql":                      "a55d127484a7618aca43e2de0569a07ab11788e850b46e439f38dd67770a4717",
	"70_notifications.sql":                  "99e0030a5dbbc58231a79d17c88af7011015ba36987af35872864d087d9ce8d1",
	"80_checkout.sql":                       "9dd53eab70373f28ad76b407303f90af33bfdd09fb5a55426b75d0d9f043116d",
	"90_orders.sql":                         "842a1e173b05b69fdf37d1a4a7ab77ca3824dbc0d70a12a0e16fa663521c7a71",
	"95_fulfillment_dispatch.sql":           "8faec7c1cdeeb36e81a9dd6b98fba2b47eee84530385783f2709009ce3525988",
	"96_fulfillment_custody_completion.sql": "366a3066bd9459d007e27e63ec5768c65b11814d267b7fe759bc18cca2d6f1bb",
}

type freshBaselineSource struct{ name, sql string }

// BootstrapFresh installs the current DSH domain definitions in one transaction,
// but only into a verified, entirely absent, isolated dsh_test_* schema.
// Existing schemas are never changed by this command.
// baselineDirectory is the current owner's source-controlled database/schema dir.
func BootstrapFresh(ctx context.Context, db *sql.DB, schema, baselineDirectory string) error {
	if !isIsolatedTestOwner(db, schema) {
		return errors.New("fresh DSH baseline requires an isolated owner")
	}
	dir, err := filepath.Abs(baselineDirectory)
	if err != nil {
		return fmt.Errorf("resolve DSH baseline directory: %w", err)
	}
	dir = filepath.Clean(dir)
	ownerDir := filepath.ToSlash(dir)
	if !strings.HasSuffix(ownerDir, "/services/dsh/database/schema") {
		return errors.New("fresh DSH baseline must come from owner database/schema")
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil || (resolved != dir && (runtime.GOOS != "windows" || !strings.EqualFold(resolved, dir))) {
		return errors.New("fresh DSH baseline directory must not be redirected")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("unsafe DSH baseline directory")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("open DSH baseline directory: %w", err)
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return errors.New("fresh DSH baseline directory changed")
	}
	handle, err := root.Open(".")
	if err != nil {
		return fmt.Errorf("open DSH baseline entries: %w", err)
	}
	entries, readErr := handle.ReadDir(-1)
	closeErr := handle.Close()
	if readErr != nil || closeErr != nil || len(entries) != len(reviewedFreshBaseline) {
		return errors.New("incomplete or unexpected DSH owner-domain baseline")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	files := make([]freshBaselineSource, 0, len(entries))
	const maxSQL = 512 * 1024
	for _, entry := range entries {
		name := entry.Name()
		digest, reviewed := reviewedFreshBaseline[name]
		if !reviewed || !entry.Type().IsRegular() {
			return fmt.Errorf("unapproved DSH baseline entry: %q", name)
		}
		before, err := root.Lstat(name)
		if err != nil || !before.Mode().IsRegular() || before.Size() < 1 || before.Size() > maxSQL {
			return fmt.Errorf("unsafe DSH baseline file: %q", name)
		}
		file, err := root.Open(name)
		if err != nil {
			return fmt.Errorf("read DSH baseline file %s: %w", name, err)
		}
		current, statErr := file.Stat()
		if statErr != nil || !current.Mode().IsRegular() || !os.SameFile(before, current) {
			file.Close()
			return fmt.Errorf("unsafe DSH baseline file: %q", name)
		}
		data, readErr := io.ReadAll(io.LimitReader(file, maxSQL+1))
		closeErr := file.Close()
		if readErr != nil || closeErr != nil || len(data) > maxSQL || int64(len(data)) != current.Size() ||
			!utf8.Valid(data) || strings.ContainsRune(string(data), 0) {
			return fmt.Errorf("unsafe DSH baseline file: %q", name)
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != digest {
			return fmt.Errorf("unreviewed DSH baseline bytes: %q", name)
		}
		source := string(data)
		if !strings.Contains(source, "__SCHEMA__") {
			return fmt.Errorf("missing scoped DSH baseline marker: %q", name)
		}
		count := strings.Count(source, "CREATE SCHEMA __SCHEMA__;")
		if strings.Contains(source, "CREATE SCHEMA IF NOT EXISTS") ||
			(len(files) == 0 && (count != 1 || !strings.HasPrefix(name, "00_"))) ||
			(len(files) > 0 && count != 0) {
			return errors.New("DSH baseline must create exactly one fresh namespace")
		}
		files = append(files, freshBaselineSource{name: name, sql: strings.ReplaceAll(source, "__SCHEMA__", schema)})
	}
	return applyFreshBaseline(ctx, db, schema, files)
}

// Internal transaction primitive; only the reviewed loader calls this in production.
func applyFreshBaseline(ctx context.Context, db *sql.DB, schema string, files []freshBaselineSource) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := requireFreshOwnerDatabase(ctx, tx, false); err != nil {
		return fmt.Errorf("fresh DSH baseline denied: %w", err)
	}
	var alreadyExists bool
	if err := tx.QueryRowContext(ctx,
		"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1)",
		schema).Scan(&alreadyExists); err != nil {
		return fmt.Errorf("cannot verify empty DSH baseline target: %w", err)
	}
	if alreadyExists {
		return errors.New("fresh DSH baseline refuses an existing schema")
	}
	for _, file := range files {
		if _, err := tx.ExecContext(ctx, file.sql); err != nil {
			return fmt.Errorf("fresh DSH baseline %s failed: %w", file.name, err)
		}
	}
	if os.Getenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION") == "true" {
		if err := policies.SeedFreshSyntheticRegistration(ctx, tx, schema); err != nil {
			return fmt.Errorf("fresh synthetic Store registration: %w", err)
		}
	}
	return tx.Commit()
}
