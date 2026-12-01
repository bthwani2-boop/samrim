package discovery

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
)

// Reviewed bytes, not a filename or schema marker, authorize SQL execution.
// Update only with the corresponding owner-domain SQL review and integration proof.
var reviewedFreshBaseline = map[string]string{
	"00_marketplace.sql":        "abcf5c8ce416150840630dff291e8751e44803a12f0a1fa5649c1c1ff5fb53af",
	"10_catalog.sql":            "fbeb7786a500451e238f7e77184847715c54017f1b70e1686432e900ff40956e",
	"20_store_operations.sql":   "99b3d910f6fc7490af2458d82aefc08010a02c160f3d9cae05f2cb27c54b4095",
	"30_store_registration.sql": "bc08cf2f7c045386d5efc2fda0f73652bb3e6d1c135ae4035f3bf2b34cc8615f",
	"40_customer_cart.sql":      "9ec9cba20fdd5b78a0c53eb3f1f7180e2b4ce2dceda635ffc72ab2473e7ea32c",
	"45_customer_addresses.sql": "0fb677ac66f107915c756ab64ce0b8e6b8c4e43cbaa9cc6821a87e8018949803",
	"50_captains.sql":           "d0ac2ed5b35c4fb1cd1013429b46e6e37b6b3050cfc38454f51288af276bb169",
	"60_employees.sql":          "99a6c71c41edd1fc7cd8135f940fabe5ad1ad10c6b8cb6c84d0bd29617de6a0f",
	"70_notifications.sql":      "89aaee0c5ebe98153c8e966fd1a0dafb059758bd8156749d60b621072a30be40",
}

type freshBaselineSource struct{ name, sql string }

// BootstrapFresh installs the current DSH domain definitions in one transaction,
// but only into a verified, entirely absent, isolated dsh_test_* schema.
// Existing schemas are never changed by this command.
// baselineDirectory is the current owner's source-controlled database/schema dir.
func (o *Owner) BootstrapFresh(ctx context.Context, baselineDirectory string) error {
	if !o.isIsolatedTestOwner() {
		return errors.New("fresh DSH baseline requires an isolated owner")
	}
	dir, err := filepath.Abs(baselineDirectory)
	if err != nil {
		return fmt.Errorf("resolve DSH baseline directory: %w", err)
	}
	dir = filepath.Clean(dir)
	ownerDir := filepath.ToSlash(dir)
	if !strings.HasSuffix(ownerDir, "/services/dsh/database/schema") &&
		ownerDir != "/app/database/schema" {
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
		files = append(files, freshBaselineSource{name: name, sql: strings.ReplaceAll(source, "__SCHEMA__", o.Schema)})
	}
	return o.applyFreshBaseline(ctx, files)
}

// Internal transaction primitive; only the reviewed loader calls this in production.
func (o *Owner) applyFreshBaseline(ctx context.Context, files []freshBaselineSource) error {
	tx, err := o.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := requireRefoundationDatabase(ctx, tx); err != nil {
		return fmt.Errorf("fresh DSH baseline denied: %w", err)
	}
	var alreadyExists bool
	if err := tx.QueryRowContext(ctx,
		"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1)",
		o.Schema).Scan(&alreadyExists); err != nil {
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
		if err := storeavailability.SeedFreshSyntheticRegistration(ctx, tx, o.Schema); err != nil {
			return fmt.Errorf("fresh synthetic Store registration: %w", err)
		}
	}
	return tx.Commit()
}
