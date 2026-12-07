package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

const catalogImportMaxRows = 5000
const catalogImportChunk = 25

const (
	importUpdated            = "UPDATED"
	importCreated            = "CREATED"
	importUnselected         = "UNSELECTED"
	importDuplicate          = "DUPLICATE"
	importInvalidValues      = "INVALID_VALUES"
	importAmbiguousOrChanged = "AMBIGUOUS_OR_CHANGED"
	importIneligible         = "INELIGIBLE"
	importStaleVersionOrName = "STALE_VERSION_OR_NAME"
	importOperationConflict  = "OPERATION_CONFLICT"
)

var importSourceDigest = regexp.MustCompile("^[a-f0-9]{64}$")

// A run stores one confirmed row manifest independent of the local CSV/XLSX
// source format. Existing drafts require an explicit OfferID and version; a
// new Store-scoped draft requires explicit CreateDraft.
type MerchantCatalogImportRow struct {
	Row             int    `json:"row"`
	Name            string `json:"name"`
	PriceYER        string `json:"priceYer"`
	StockUnits      string `json:"stockUnits"`
	OfferID         string `json:"offerId,omitempty"`
	ExpectedVersion int64  `json:"expectedVersion,omitempty"`
	CreateDraft     bool   `json:"createDraft,omitempty"`
	SourceIssue     string `json:"sourceIssue,omitempty"`
}

type MerchantCatalogImportChange struct {
	SourceSHA256 string                     `json:"sourceSha256"`
	Rows         []MerchantCatalogImportRow `json:"rows"`
}

// The same wire admission protects HTTP input and stored manifest readback.
// Keep the domain command and its original serialized fingerprint unchanged.
type catalogImportWire struct {
	SourceSHA256 string `json:"sourceSha256"`
	Rows         []struct {
		Row             int            `json:"row"`
		Name            *string        `json:"name"`
		PriceYER        *string        `json:"priceYer"`
		StockUnits      *string        `json:"stockUnits"`
		OfferID         jsontext.Value `json:"offerId"`
		ExpectedVersion jsontext.Value `json:"expectedVersion"`
		CreateDraft     jsontext.Value `json:"createDraft"`
		SourceIssue     jsontext.Value `json:"sourceIssue"`
	} `json:"rows"`
}

func (wire catalogImportWire) command() (MerchantCatalogImportChange, error) {
	if len(wire.Rows) < 1 || len(wire.Rows) > catalogImportMaxRows {
		return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
	}
	change := MerchantCatalogImportChange{SourceSHA256: wire.SourceSHA256, Rows: make([]MerchantCatalogImportRow, 0, len(wire.Rows))}
	for _, row := range wire.Rows {
		if row.Name == nil || row.PriceYER == nil || row.StockUnits == nil {
			return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
		}
		item := MerchantCatalogImportRow{Row: row.Row, Name: *row.Name, PriceYER: *row.PriceYER, StockUnits: *row.StockUnits}
		if len(row.OfferID) != 0 && (jsonv2.Unmarshal(row.OfferID, &item.OfferID) != nil || !publicid.Valid(item.OfferID)) {
			return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
		}
		if len(row.ExpectedVersion) != 0 && (jsonv2.Unmarshal(row.ExpectedVersion, &item.ExpectedVersion) != nil || !jsonwire.ValidExpectedVersion(item.ExpectedVersion)) {
			return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
		}
		if len(row.CreateDraft) != 0 {
			var create bool
			if jsonv2.Unmarshal(row.CreateDraft, &create) != nil || !create {
				return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
			}
			item.CreateDraft = true
		}
		if len(row.SourceIssue) != 0 && (jsonv2.Unmarshal(row.SourceIssue, &item.SourceIssue) != nil || item.SourceIssue != "INVALID_ROW") {
			return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
		}
		if item.CreateDraft && item.OfferID != "" {
			return MerchantCatalogImportChange{}, ErrInvalidCatalogChange
		}
		change.Rows = append(change.Rows, item)
	}
	return change, nil
}

type MerchantCatalogImportOutcome struct {
	Row                 int    `json:"row"`
	Status              string `json:"status"`
	Reason              string `json:"reason"`
	OfferID             string `json:"offerId,omitempty"`
	ResultVersion       int64  `json:"resultVersion,omitempty"`
	CreationOperationID string `json:"-"`
}

type MerchantCatalogImportResult struct {
	ActorID      string                         `json:"actorId"`
	RunID        string                         `json:"runId"`
	StoreID      string                         `json:"storeId"`
	SourceSHA256 string                         `json:"sourceSha256"`
	Total        int                            `json:"total"`
	Processed    int                            `json:"processed"`
	Accepted     int                            `json:"accepted"`
	Held         int                            `json:"held"`
	Failed       int                            `json:"failed"`
	Offset       int                            `json:"offset"`
	Outcomes     []MerchantCatalogImportOutcome `json:"outcomes"`
}

func validateCatalogImport(runID string, change MerchantCatalogImportChange) error {
	if !publicid.ValidOperation(runID) || !importSourceDigest.MatchString(change.SourceSHA256) ||
		len(change.Rows) < 1 || len(change.Rows) > catalogImportMaxRows {
		return ErrInvalidCatalogChange
	}
	for i, row := range change.Rows {
		if row.Row != i+2 || !utf8.ValidString(row.Name) || !utf8.ValidString(row.PriceYER) ||
			!utf8.ValidString(row.StockUnits) || strings.ContainsRune(row.Name, 0) ||
			strings.ContainsRune(row.PriceYER, 0) || strings.ContainsRune(row.StockUnits, 0) ||
			len(row.Name) > 4096 || len(row.PriceYER) > 128 || len(row.StockUnits) > 128 {
			return ErrInvalidCatalogChange
		}
		if row.SourceIssue != "" && (row.SourceIssue != "INVALID_ROW" || row.OfferID != "" || row.ExpectedVersion != 0 || row.CreateDraft) {
			return ErrInvalidCatalogChange
		}
		if row.CreateDraft && row.OfferID != "" {
			return ErrInvalidCatalogChange
		}
		if row.OfferID == "" {
			if row.ExpectedVersion != 0 {
				return ErrInvalidCatalogChange
			}
		} else if !publicid.Valid(row.OfferID) || !jsonwire.ValidExpectedVersion(row.ExpectedVersion) {
			return ErrInvalidCatalogChange
		}
	}
	return nil
}

func encodeCatalogImportManifest(runID string, change MerchantCatalogImportChange) ([]byte, string, error) {
	if err := validateCatalogImport(runID, change); err != nil {
		return nil, "", err
	}
	manifest, err := json.Marshal(change)
	if err != nil || len(manifest) > 8*1024*1024 {
		return nil, "", ErrInvalidCatalogChange
	}
	h := sha256.Sum256(manifest)
	return manifest, hex.EncodeToString(h[:]), nil
}

func decodeCatalogImportManifest(runID, digest string, stored []byte) (MerchantCatalogImportChange, error) {
	var wire catalogImportWire
	if len(stored) > 16*1024*1024 || jsonv2.Unmarshal(stored, &wire, jsonv2.RejectUnknownMembers(true)) != nil {
		return MerchantCatalogImportChange{}, storeaccess.ErrStoreOwnerUnavailable
	}
	change, err := wire.command()
	if err != nil {
		return MerchantCatalogImportChange{}, storeaccess.ErrStoreOwnerUnavailable
	}
	_, actual, err := encodeCatalogImportManifest(runID, change)
	if err != nil || actual != digest {
		return MerchantCatalogImportChange{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return change, nil
}

func catalogImportRowOperation(actor, store, run string, row int) string {
	// Length-delimited fields, independent of caller supplied row content.
	data, _ := json.Marshal([]string{actor, store, run, strconv.Itoa(row)})
	sum := sha256.Sum256(data)
	return "bulk-edit-v1-" + hex.EncodeToString(sum[:])
}

func catalogImportCreateRowOperation(actor, store, run string, row int) string {
	data, _ := json.Marshal([]string{actor, store, run, strconv.Itoa(row)})
	sum := sha256.Sum256(data)
	return "bulk-create-v1-" + hex.EncodeToString(sum[:])
}

func (s *Catalog) catalogImport(ctx context.Context, resolve storeaccess.MerchantActorResolver, storeID, runID string, start *MerchantCatalogImportChange, process bool, offset int) (MerchantCatalogImportResult, error) {
	actor, err := resolve(ctx)
	if err != nil {
		return MerchantCatalogImportResult{}, err
	}
	if !publicid.Valid(storeID) || !publicid.ValidOperation(runID) || (start != nil && process) || offset < 0 || offset > catalogImportMaxRows {
		return MerchantCatalogImportResult{}, ErrInvalidCatalogChange
	}
	var manifest []byte
	var digest string
	if start != nil {
		manifest, digest, err = encodeCatalogImportManifest(runID, *start)
		if err != nil {
			return MerchantCatalogImportResult{}, err
		}
	}
	tx, err := s.beginCatalogCommand(ctx, actor, storeID)
	if err != nil {
		return MerchantCatalogImportResult{}, err
	}
	defer tx.Rollback()
	var storedStore, storedDigest string
	var storedManifest []byte
	err = tx.QueryRowContext(ctx, `SELECT store_id,request_hash,manifest FROM catalog_import_runs
		WHERE actor_id=$1 AND run_id=$2`, actor, runID).Scan(&storedStore, &storedDigest, &storedManifest)
	if errors.Is(err, sql.ErrNoRows) {
		if start == nil {
			return MerchantCatalogImportResult{}, storeaccess.ErrStoreMissing
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO catalog_import_runs(actor_id,run_id,store_id,request_hash,manifest)
			VALUES($1,$2,$3,$4,$5::jsonb)`, actor, runID, storeID, digest, string(manifest)); err != nil {
			return MerchantCatalogImportResult{}, storeaccess.ErrUnknownResult
		}
		storedManifest = manifest
		storedDigest = digest
	} else if err != nil {
		return MerchantCatalogImportResult{}, storeaccess.ErrStoreOwnerUnavailable
	} else if storedStore != storeID || (start != nil && digest != storedDigest) {
		return MerchantCatalogImportResult{}, storeaccess.ErrOperationConflict
	}
	change, err := decodeCatalogImportManifest(runID, storedDigest, storedManifest)
	if err != nil {
		return MerchantCatalogImportResult{}, err
	}
	result := MerchantCatalogImportResult{ActorID: actor, RunID: runID, StoreID: storeID, SourceSHA256: change.SourceSHA256, Total: len(change.Rows), Outcomes: make([]MerchantCatalogImportOutcome, 0)}
	// Derive the immutable row decisions once using the owner's PostgreSQL
	// equality, then use those same decisions for readback and every write.
	duplicates, err := catalogImportDuplicateRows(ctx, tx, storedManifest)
	if err != nil {
		return MerchantCatalogImportResult{}, err
	}
	decisions := result.prepareRows(change.Rows, duplicates)
	if err = result.readCatalogImportOutcomes(ctx, tx, storedManifest, decisions); err != nil {
		return MerchantCatalogImportResult{}, err
	}
	if process {
		if err = result.admitProgress(decisions); err != nil {
			return MerchantCatalogImportResult{}, err
		}
		offset = result.Processed
	}
	if process && len(result.Outcomes) < result.Total {
		end := min(len(result.Outcomes)+catalogImportChunk, result.Total)
		for _, decision := range decisions[len(result.Outcomes):end] {
			out, e := s.processCatalogImportRow(ctx, tx, actor, storeID, decision)
			if e != nil {
				return MerchantCatalogImportResult{}, e
			}
			if e = insertCatalogImportOutcome(ctx, tx, actor, runID, storeID, out); e != nil {
				return MerchantCatalogImportResult{}, storeaccess.ErrUnknownResult
			}
		}
		// Re-read only the new suffix through the same receipt admission;
		// in-memory writer results cannot certify durable outcome facts.
		if err = result.readCatalogImportOutcomes(ctx, tx, storedManifest, decisions); err != nil || len(result.Outcomes) != end {
			return MerchantCatalogImportResult{}, storeaccess.ErrStoreOwnerUnavailable
		}
	}
	if err = result.projectPage(offset, decisions); err != nil {
		return MerchantCatalogImportResult{}, err
	}
	if err = s.commitCatalogCommand(ctx, tx, resolve, actor); err != nil {
		return MerchantCatalogImportResult{}, err
	}
	return result, nil
}

// A successful import row is a projection of the immutable draft-edit command,
// not an independent claim of a successful mutation. The composite SQL foreign
// key locates the command; its original operation and values establish that it
// belongs to this particular run and row.
type catalogImportEditReceipt struct {
	operation, hash, name, price sql.NullString
	expectedVersion, stock       sql.NullInt64
	unchangedMatchingName        sql.NullBool
}

type catalogImportCreateReceipt struct {
	operation, hash, store, offer sql.NullString
}

func (receipt catalogImportEditReceipt) admits(result *MerchantCatalogImportResult, outcome MerchantCatalogImportOutcome, decision catalogImportRowDecision) bool {
	if outcome.Status != "ACCEPTED" || outcome.Reason != importUpdated {
		return !receipt.operation.Valid && !receipt.hash.Valid && !receipt.name.Valid &&
			!receipt.price.Valid && !receipt.expectedVersion.Valid && !receipt.stock.Valid && !receipt.unchangedMatchingName.Valid
	}
	row, input := decision.row, decision.input
	if decision.heldReason != "" || !receipt.operation.Valid || receipt.operation.String != input.OperationID ||
		!receipt.hash.Valid || !receipt.name.Valid || !receipt.price.Valid || receipt.price.String != input.PriceYER ||
		!receipt.expectedVersion.Valid || receipt.expectedVersion.Int64 != row.ExpectedVersion ||
		!receipt.stock.Valid || receipt.stock.Int64 != input.StockUnits ||
		!receipt.unchangedMatchingName.Valid || !receipt.unchangedMatchingName.Bool {
		return false
	}
	change := MerchantCatalogDraftEditChange{
		OperationID: input.OperationID, ExpectedVersion: row.ExpectedVersion, Name: receipt.name.String,
		PriceYER: input.PriceYER, StockUnits: input.StockUnits,
	}
	canonical, _, err := validateMerchantCatalogEdit(change)
	if err != nil || canonical.Name != receipt.name.String {
		return false
	}
	fingerprint, err := catalogDraftEditFingerprint(result.StoreID, row.OfferID, canonical)
	return err == nil && receipt.hash.String == fingerprint
}

func (receipt catalogImportCreateReceipt) admits(result *MerchantCatalogImportResult, outcome MerchantCatalogImportOutcome, decision catalogImportRowDecision) bool {
	if outcome.Status != "ACCEPTED" || outcome.Reason != importCreated {
		return !receipt.operation.Valid && !receipt.hash.Valid && !receipt.store.Valid && !receipt.offer.Valid
	}
	if !decision.row.CreateDraft || !receipt.operation.Valid || !receipt.hash.Valid ||
		!receipt.store.Valid || !receipt.offer.Valid || receipt.operation.String != decision.input.OperationID ||
		receipt.store.String != result.StoreID || receipt.offer.String != outcome.OfferID || outcome.ResultVersion != 1 {
		return false
	}
	fingerprint, err := catalogDraftFingerprint(result.StoreID, decision.input)
	return err == nil && receipt.hash.String == fingerprint
}

// Read existing and newly written outcomes through the same transaction-bound
// admission. The accepted row must match both its manifest and the actual edit
// receipt. The SQL composite FK remains the canonical relationship; do not
// duplicate the immutable edit payload in a second journal.
func (result *MerchantCatalogImportResult) readCatalogImportOutcomes(ctx context.Context, tx *sql.Tx, manifest []byte, source []catalogImportRowDecision) error {
	if result.Total != len(source) || len(result.Outcomes) > result.Total {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := tx.QueryContext(ctx, `SELECT o.row_number,o.status,o.reason,coalesce(o.offer_id,o.created_offer_id,''),coalesce(o.result_version,o.created_result_version,0),
		e.operation_id,e.request_hash,e.result_name,e.result_price_yer::text,e.expected_version,e.result_stock_units,
		(e.old_name=e.result_name AND lower(normalize(btrim(e.result_name),NFC))=
			lower(normalize(btrim($5::jsonb->'rows'->(o.row_number-2)->>'name'),NFC))),
		c.operation_id,c.request_hash,c.store_id,c.offer_id
		FROM catalog_import_outcomes o
		LEFT JOIN catalog_draft_edit_commands e ON
			o.reason='UPDATED' AND e.actor_id=o.actor_id AND e.store_id=o.store_id AND e.offer_id=o.offer_id AND e.result_version=o.result_version
		LEFT JOIN catalog_draft_commands c ON
			o.reason='CREATED' AND c.actor_id=o.actor_id AND c.operation_id=o.creation_operation_id AND c.store_id=o.store_id AND c.offer_id=o.created_offer_id
		WHERE o.actor_id=$1 AND o.run_id=$2 AND o.store_id=$3 AND o.row_number>$4
		ORDER BY o.row_number`, result.ActorID, result.RunID, result.StoreID, len(result.Outcomes)+1, string(manifest))
	if err != nil {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var outcome MerchantCatalogImportOutcome
		var editReceipt catalogImportEditReceipt
		var createReceipt catalogImportCreateReceipt
		i := len(result.Outcomes)
		if err = rows.Scan(&outcome.Row, &outcome.Status, &outcome.Reason, &outcome.OfferID, &outcome.ResultVersion,
			&editReceipt.operation, &editReceipt.hash, &editReceipt.name, &editReceipt.price, &editReceipt.expectedVersion, &editReceipt.stock,
			&editReceipt.unchangedMatchingName, &createReceipt.operation, &createReceipt.hash, &createReceipt.store, &createReceipt.offer); err != nil || i >= result.Total || outcome.Row != i+2 ||
			source[i].row.Row != outcome.Row || !source[i].admits(outcome) ||
			!editReceipt.admits(result, outcome, source[i]) || !createReceipt.admits(result, outcome, source[i]) {
			return storeaccess.ErrStoreOwnerUnavailable
		}
		result.Outcomes = append(result.Outcomes, outcome)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	return nil
}

func catalogImportDuplicateRows(ctx context.Context, tx *sql.Tx, manifest []byte) (map[int]bool, error) {
	rows, err := tx.QueryContext(ctx, `SELECT (value->>'row')::int FROM
		(SELECT value,count(*) OVER (PARTITION BY lower(normalize(btrim(value->>'name'),NFC))) AS names,
		count(*) OVER (PARTITION BY value->>'offerId') AS offers
		FROM jsonb_array_elements($1::jsonb->'rows')) AS source
		WHERE names>1 OR (coalesce(value->>'offerId','')<>'' AND offers>1)`, string(manifest))
	if err != nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	duplicates := make(map[int]bool)
	for rows.Next() {
		var row int
		if err = rows.Scan(&row); err != nil {
			return nil, storeaccess.ErrStoreOwnerUnavailable
		}
		duplicates[row] = true
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return duplicates, nil
}

// Every advance commits one complete chunk or the final remainder. A torn
// prefix cannot authorize another advance, even when individual rows look valid.
func (result *MerchantCatalogImportResult) admitProgress(rows []catalogImportRowDecision) error {
	processed := len(result.Outcomes)
	if result.Total < 1 || result.Total > catalogImportMaxRows || len(rows) != result.Total ||
		processed > result.Total || (processed != result.Total && processed%catalogImportChunk != 0) {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	accepted, held, failed := 0, 0, 0
	for i, outcome := range result.Outcomes {
		if outcome.Row != i+2 || rows[i].row.Row != i+2 || !rows[i].admits(outcome) {
			return storeaccess.ErrStoreOwnerUnavailable
		}
		switch outcome.Status {
		case "ACCEPTED":
			accepted++
		case "HELD":
			held++
		case "FAILED":
			failed++
		}
	}
	result.Processed, result.Accepted, result.Held, result.Failed = processed, accepted, held, failed
	return nil
}

// Project only the admitted durable prefix; counters are independent of pages.
func (result *MerchantCatalogImportResult) projectPage(offset int, rows []catalogImportRowDecision) error {
	if offset < 0 {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	if err := result.admitProgress(rows); err != nil {
		return err
	}
	result.Offset = min(offset, result.Processed)
	result.Outcomes = result.Outcomes[result.Offset:min(result.Offset+catalogImportChunk, result.Processed)]
	return nil
}

// A manifest row has exactly one immutable pre-write decision. Invalid
// values take precedence over duplicates, and duplicates over selection.
// Only an explicitly selected, valid, unique row can consult mutable state.
// The prepared draft is the same value used by the writer and receipt reader.
type catalogImportRowDecision struct {
	row        MerchantCatalogImportRow
	input      MerchantCatalogDraftChange
	heldReason string
}

func classifyCatalogImportRow(actor, store, run string, row MerchantCatalogImportRow, duplicate bool) catalogImportRowDecision {
	decision := catalogImportRowDecision{row: row}
	input, err := catalogImportDraftInput(actor, store, run, row)
	switch {
	case err != nil:
		decision.heldReason = importInvalidValues
	case duplicate:
		decision.heldReason = importDuplicate
	case row.OfferID == "" && !row.CreateDraft:
		decision.heldReason = importUnselected
	default:
		decision.input = input
	}
	return decision
}

func (result *MerchantCatalogImportResult) prepareRows(rows []MerchantCatalogImportRow, duplicates map[int]bool) []catalogImportRowDecision {
	decisions := make([]catalogImportRowDecision, len(rows))
	for i, row := range rows {
		decisions[i] = classifyCatalogImportRow(result.ActorID, result.StoreID, result.RunID, row, duplicates[row.Row])
	}
	return decisions
}

// Readback cannot recompute a historical mutable Store decision. It can
// prove every immutable disposition exactly, the selected-row outcome
// vocabulary, and the durable edit command for an accepted result.
func (decision catalogImportRowDecision) admits(outcome MerchantCatalogImportOutcome) bool {
	row := decision.row
	if outcome.Row != row.Row {
		return false
	}
	if decision.heldReason != "" {
		return outcome.Status == "HELD" && outcome.Reason == decision.heldReason &&
			outcome.OfferID == "" && outcome.ResultVersion == 0
	}
	if outcome.Status == "ACCEPTED" && row.CreateDraft {
		return outcome.Reason == importCreated && publicid.Valid(outcome.OfferID) && outcome.ResultVersion == 1
	}
	if outcome.Status == "ACCEPTED" {
		return outcome.Reason == importUpdated && outcome.OfferID == row.OfferID &&
			jsonwire.ValidExpectedVersion(row.ExpectedVersion) && outcome.ResultVersion == row.ExpectedVersion+1
	}
	if outcome.OfferID != "" || outcome.ResultVersion != 0 {
		return false
	}
	switch outcome.Status {
	case "FAILED":
		return outcome.Reason == importOperationConflict
	case "HELD":
		switch outcome.Reason {
		case importAmbiguousOrChanged, importIneligible, importStaleVersionOrName:
			return true
		}
	}
	return false
}

func insertCatalogImportOutcome(ctx context.Context, tx *sql.Tx, actor, run, store string, outcome MerchantCatalogImportOutcome) error {
	if outcome.Reason == importCreated {
		if outcome.Status != "ACCEPTED" || outcome.CreationOperationID == "" || !publicid.Valid(outcome.OfferID) || outcome.ResultVersion != 1 {
			return ErrInvalidCatalogChange
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO catalog_import_outcomes
			(actor_id,run_id,store_id,row_number,status,reason,creation_operation_id,created_offer_id,created_result_version)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, actor, run, store, outcome.Row, outcome.Status, outcome.Reason,
			outcome.CreationOperationID, outcome.OfferID, outcome.ResultVersion)
		return err
	}
	if outcome.CreationOperationID != "" {
		return ErrInvalidCatalogChange
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason,offer_id,result_version)
		VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,''),NULLIF($8::bigint,0))`,
		actor, run, store, outcome.Row, outcome.Status, outcome.Reason, outcome.OfferID, outcome.ResultVersion)
	return err
}

// The same row-input admission supplies the edit writer and verifies durable
// receipts, preserving the existing operation identity and numeric vocabulary.
func catalogImportDraftInput(actor, store, run string, row MerchantCatalogImportRow) (MerchantCatalogDraftChange, error) {
	if row.SourceIssue != "" {
		return MerchantCatalogDraftChange{}, ErrInvalidCatalogChange
	}
	units, err := strconv.ParseInt(row.StockUnits, 10, 64)
	if err != nil || len(row.StockUnits) < 1 || len(row.StockUnits) > 10 ||
		strings.ContainsFunc(row.StockUnits, func(r rune) bool { return r < '0' || r > '9' }) {
		return MerchantCatalogDraftChange{}, ErrInvalidCatalogChange
	}
	operationID := catalogImportRowOperation(actor, store, run, row.Row)
	if row.CreateDraft {
		operationID = catalogImportCreateRowOperation(actor, store, run, row.Row)
	}
	input := MerchantCatalogDraftChange{OperationID: operationID, Name: row.Name, PriceYER: row.PriceYER, StockUnits: units}
	canonical, _, err := validateMerchantCatalogDraft(input)
	return canonical, err
}

func (s *Catalog) processCatalogImportDraftCreation(ctx context.Context, tx *sql.Tx, actor, store string, decision catalogImportRowDecision) (MerchantCatalogImportOutcome, error) {
	input := decision.input
	out := MerchantCatalogImportOutcome{Row: decision.row.Row, Status: "HELD", Reason: importAmbiguousOrChanged}
	verticalID, err := lockMerchantCatalogProductName(ctx, tx, store, input.Name)
	if err != nil {
		return out, err
	}
	var storeMatch, sharedMatch bool
	err = tx.QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM products p WHERE p.store_id=$1 AND lower(normalize(btrim(p.name),NFC))=lower(normalize(btrim($3),NFC))),
		EXISTS(SELECT 1 FROM products p WHERE p.scope='SHARED' AND p.shared_vertical_id=$2 AND lower(normalize(btrim(p.name),NFC))=lower(normalize(btrim($3),NFC)))`,
		store, verticalID, input.Name).Scan(&storeMatch, &sharedMatch)
	if err != nil {
		return out, storeaccess.ErrStoreOwnerUnavailable
	}
	if storeMatch || sharedMatch {
		return out, nil
	}
	fingerprint, err := catalogDraftFingerprint(store, input)
	if err != nil {
		return out, storeaccess.ErrStoreOwnerUnavailable
	}
	price, valid := jsonwire.ParseCanonicalNonnegativeInt64(input.PriceYER)
	if !valid || price == 0 {
		return out, storeaccess.ErrStoreOwnerUnavailable
	}
	created, err := s.createCatalogDraftTxLocked(ctx, tx, actor, store, input, price, fingerprint)
	switch {
	case errors.Is(err, identityaccess.ErrForbidden):
		out.Reason = importIneligible
	case errors.Is(err, storeaccess.ErrOperationConflict):
		out.Status = "FAILED"
		out.Reason = importOperationConflict
	case err != nil:
		return out, err
	default:
		out.Status = "ACCEPTED"
		out.Reason = importCreated
		out.OfferID = created.Offer.ID
		out.ResultVersion = created.Offer.DraftVersion
		out.CreationOperationID = input.OperationID
	}
	return out, nil
}

func (s *Catalog) processCatalogImportRow(ctx context.Context, tx *sql.Tx, actor, store string, decision catalogImportRowDecision) (MerchantCatalogImportOutcome, error) {
	row, input := decision.row, decision.input
	out := MerchantCatalogImportOutcome{Row: row.Row, Status: "HELD", Reason: decision.heldReason}
	if decision.heldReason != "" {
		return out, nil
	}
	if row.CreateDraft {
		return s.processCatalogImportDraftCreation(ctx, tx, actor, store, decision)
	}
	change := MerchantCatalogDraftEditChange{OperationID: input.OperationID, ExpectedVersion: row.ExpectedVersion, Name: input.Name, PriceYER: input.PriceYER, StockUnits: input.StockUnits}
	var count int
	var matchingID, matchingName string
	err := tx.QueryRowContext(ctx, `SELECT count(*),coalesce(min(o.id),''),coalesce(min(o.name),'') FROM customer_offer_states o
		WHERE o.store_id=$1 AND lower(normalize(btrim(o.name),NFC))=lower(normalize(btrim($2),NFC))`, store, row.Name).Scan(&count, &matchingID, &matchingName)
	if err != nil {
		return out, storeaccess.ErrStoreOwnerUnavailable
	}
	if count != 1 || matchingID != row.OfferID {
		out.Reason = importAmbiguousOrChanged
		return out, nil
	}
	// This is the same edit writer as individual draft edits. A selected
	// row cannot rename its Product or change published/active records.
	change.Name = matchingName
	edited, err := s.editCatalogDraftTx(ctx, tx, actor, store, row.OfferID, change, true)
	switch {
	case errors.Is(err, identityaccess.ErrForbidden):
		out.Reason = importIneligible
	case errors.Is(err, ErrCatalogDraftVersionConflict):
		out.Reason = importStaleVersionOrName
	case errors.Is(err, ErrInvalidCatalogChange):
		// The immutable source already passed the canonical value admission.
		// An invalid matching owner value is not a source-row rejection.
		return out, storeaccess.ErrStoreOwnerUnavailable
	case errors.Is(err, storeaccess.ErrOperationConflict):
		out.Status = "FAILED"
		out.Reason = importOperationConflict
	case err != nil:
		return out, err
	default:
		out.Status = "ACCEPTED"
		out.Reason = importUpdated
		out.OfferID = edited.Offer.ID
		out.ResultVersion = edited.Offer.DraftVersion
	}
	return out, nil
}

func NewMerchantCatalogImportHandler(service *Catalog) (http.Handler, error) {
	if !service.configured() {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method != http.MethodPut && r.Method != http.MethodPatch && r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET, PUT, PATCH")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		offset := 0
		if r.Method == http.MethodGet && r.URL.RawQuery != "" {
			q, parseErr := url.ParseQuery(r.URL.RawQuery)
			if parseErr != nil {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			parsed, valid := jsonwire.ParseCanonicalNonnegativeInt64(q.Get("offset"))
			if !valid || len(q) != 1 || len(q["offset"]) != 1 || parsed > catalogImportMaxRows {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			offset = int(parsed)
		} else if r.URL.RawQuery != "" {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		if r.URL.ForceQuery || !browseraccess.NativeOrAdmitted(r) {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		operation := "readMerchantCatalogImport"
		if r.Method == http.MethodPut {
			operation = "startMerchantCatalogImport"
		}
		if r.Method == http.MethodPatch {
			operation = "advanceMerchantCatalogImport"
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, operation)
		if err != nil {
			writeFailure(w, err)
			return
		}
		var start *MerchantCatalogImportChange
		if r.Method == http.MethodPut {
			var wire catalogImportWire
			if jsonwire.DecodeObject(w, r, 8*1024*1024, &wire) != nil {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			command, err := wire.command()
			if err != nil {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			start = &command
		} else if !jsonwire.ReadEmpty(r) {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		result, err := service.catalogImport(ctx, resolve, r.PathValue("storeID"), r.PathValue("runID"), start, r.Method == http.MethodPatch, offset)
		if err != nil {
			writeFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, result)
	}), nil
}
