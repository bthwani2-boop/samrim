package employees

import (
	"context"
	"database/sql"
	json "encoding/json/v2"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/lib/pq"
)

var errProfileConflict = errors.New("employee profile version conflict")

type profileFields struct {
	DisplayName string `json:"displayName"`
	Department  string `json:"department"`
	JobTitle    string `json:"jobTitle"`
}

func (p *profileFields) normalize() bool {
	return normalizeText(&p.DisplayName, 120) && normalizeText(&p.Department, 80) && normalizeText(&p.JobTitle, 80)
}

type profileChange struct {
	ExpectedVersion int64         `json:"expectedVersion"`
	Profile         profileFields `json:"profile"`
	Reason          string        `json:"reason"`
}

func (c *profileChange) valid() bool {
	return c.ExpectedVersion >= 1 && c.ExpectedVersion < maxProfileVersion &&
		c.Profile.normalize() && normalizeText(&c.Reason, 240)
}

type profileEvent struct {
	EmployeeID       string        `json:"employeeId"`
	Version          int64         `json:"version"`
	ChangedByActorID string        `json:"changedByActorId"`
	RecordedAt       string        `json:"recordedAt"`
	Reason           string        `json:"reason"`
	Before           profileFields `json:"before"`
	After            profileFields `json:"after"`
}

func scanProfileEvent(row rowScanner) (profileEvent, error) {
	var event profileEvent
	var stamp time.Time
	err := row.Scan(&event.EmployeeID, &event.Version, &event.ChangedByActorID, &stamp, &event.Reason,
		&event.Before.DisplayName, &event.Before.Department, &event.Before.JobTitle,
		&event.After.DisplayName, &event.After.Department, &event.After.JobTitle)
	if err != nil {
		return profileEvent{}, err
	}
	stamp = stamp.UTC()
	before, after, reason := event.Before, event.After, event.Reason
	if !recordID.MatchString(event.EmployeeID) || event.Version < 2 || event.Version > maxProfileVersion ||
		!identityaccess.ValidActorID(event.ChangedByActorID) || !before.normalize() || before != event.Before ||
		!after.normalize() || after != event.After || before == after ||
		!normalizeText(&reason, 240) || reason != event.Reason || stamp.Year() < 1 || stamp.Year() > 9999 {
		return profileEvent{}, errors.New("invalid employee profile event")
	}
	event.RecordedAt = stamp.UTC().Format(time.RFC3339Nano)
	return event, nil
}

const profileEventColumns = "employee_id,version,acting_actor_id,recorded_at,reason,old_display_name,old_department,old_job_title,new_display_name,new_department,new_job_title"

// A profile change is identified by the employee and the exact previous
// version, not by a client-generated second identity. The locked row
// serializes different authors; the immutable event is the replay receipt.
func (d directory) changeProfile(ctx context.Context, id, actor string, input profileChange, confirm func(context.Context) error) (profileEvent, error) {
	if confirm == nil || !identityaccess.ValidActorID(actor) || !recordID.MatchString(id) || !input.valid() {
		return profileEvent{}, errScope
	}
	tx, err := d.begin(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return profileEvent{}, err
	}
	defer tx.Rollback()
	schema := pq.QuoteIdentifier(d.schema)
	record, err := scanEmployee(tx.QueryRowContext(ctx, `SELECT id,display_name,department,job_title,start_date,end_date,profile_version
		FROM `+schema+`.employees WHERE id=$1 AND employer_kind=$2 AND employer_id=$3 FOR UPDATE`, id, d.scope.kind, d.scope.id))
	if err != nil {
		return profileEvent{}, err
	}
	if input.ExpectedVersion > record.Version {
		return profileEvent{}, errProfileConflict
	}
	if input.ExpectedVersion < record.Version {
		event, readErr := scanProfileEvent(tx.QueryRowContext(ctx, "SELECT "+profileEventColumns+" FROM "+schema+".employee_profile_changes WHERE employer_kind=$1 AND employer_id=$2 AND employee_id=$3 AND version=$4", d.scope.kind, d.scope.id, id, input.ExpectedVersion+1))
		if readErr != nil {
			return profileEvent{}, errors.New("missing prior employee profile event")
		}
		if event.ChangedByActorID != actor || event.After != input.Profile || event.Reason != input.Reason {
			return profileEvent{}, errProfileConflict
		}
		if err = confirm(ctx); err != nil {
			return profileEvent{}, err
		}
		if err = tx.Commit(); err != nil {
			return profileEvent{}, err
		}
		return event, nil
	}
	before := profileFields{DisplayName: record.DisplayName, Department: record.Department, JobTitle: record.JobTitle}
	if before == input.Profile {
		return profileEvent{}, errProfileConflict
	}
	result, err := tx.ExecContext(ctx, `UPDATE `+schema+`.employees SET display_name=$1,department=$2,job_title=$3,profile_version=profile_version+1
		WHERE id=$4 AND employer_kind=$5 AND employer_id=$6 AND profile_version=$7`,
		input.Profile.DisplayName, input.Profile.Department, input.Profile.JobTitle, id, d.scope.kind, d.scope.id, input.ExpectedVersion)
	if err != nil {
		return profileEvent{}, err
	}
	if n, e := result.RowsAffected(); e != nil || n != 1 {
		return profileEvent{}, errors.New("unconfirmed employee profile update")
	}
	event, err := scanProfileEvent(tx.QueryRowContext(ctx, `INSERT INTO `+schema+`.employee_profile_changes
		(employer_kind,employer_id,employee_id,version,acting_actor_id,reason,old_display_name,old_department,old_job_title,new_display_name,new_department,new_job_title)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING `+profileEventColumns,
		d.scope.kind, d.scope.id, id, input.ExpectedVersion+1, actor, input.Reason, before.DisplayName, before.Department, before.JobTitle,
		input.Profile.DisplayName, input.Profile.Department, input.Profile.JobTitle))
	if err != nil {
		return profileEvent{}, err
	}
	if err = confirm(ctx); err != nil {
		return profileEvent{}, err
	}
	if err = tx.Commit(); err != nil {
		return profileEvent{}, err
	}
	return event, nil
}

type profileHistoryPage struct {
	Items             []profileEvent `json:"items"`
	NextBeforeVersion *int64         `json:"nextBeforeVersion"`
}

func (d directory) profileHistory(ctx context.Context, id string, before int64) (profileHistoryPage, error) {
	tx, err := d.begin(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return profileHistoryPage{}, err
	}
	defer tx.Rollback()
	schema := pq.QuoteIdentifier(d.schema)
	var version int64
	if err = tx.QueryRowContext(ctx, "SELECT profile_version FROM "+schema+".employees WHERE id=$1 AND employer_kind=$2 AND employer_id=$3", id, d.scope.kind, d.scope.id).Scan(&version); err != nil {
		return profileHistoryPage{}, err
	}
	if version < 1 || version > maxProfileVersion {
		return profileHistoryPage{}, errors.New("invalid employee profile version")
	}
	if before != 0 {
		version = min(version, before-1)
	}
	rows, err := tx.QueryContext(ctx, "SELECT "+profileEventColumns+" FROM "+schema+".employee_profile_changes WHERE employer_kind=$1 AND employer_id=$2 AND employee_id=$3 AND version<=$4 ORDER BY version DESC LIMIT $5", d.scope.kind, d.scope.id, id, version, pageSize+1)
	if err != nil {
		return profileHistoryPage{}, err
	}
	defer rows.Close()
	result := profileHistoryPage{Items: make([]profileEvent, 0, pageSize+1)}
	for rows.Next() {
		event, e := scanProfileEvent(rows)
		if e != nil {
			return profileHistoryPage{}, e
		}
		if event.EmployeeID != id || event.Version != version-int64(len(result.Items)) {
			return profileHistoryPage{}, errors.New("incomplete employee profile history")
		}
		result.Items = append(result.Items, event)
	}
	if err = rows.Err(); err != nil {
		return profileHistoryPage{}, err
	}
	if err = rows.Close(); err != nil {
		return profileHistoryPage{}, err
	}
	if int64(len(result.Items)) != min(int64(pageSize+1), version-1) {
		return profileHistoryPage{}, errors.New("incomplete employee profile history")
	}
	if len(result.Items) > pageSize {
		result.Items = result.Items[:pageSize]
		result.NextBeforeVersion = &result.Items[pageSize-1].Version
	}
	if err = tx.Commit(); err != nil {
		return profileHistoryPage{}, err
	}
	return result, nil
}

func profileHistorySelectors(r *http.Request) (string, int64, bool) {
	id := r.PathValue("id")
	if !bodylessRead(r) || !recordID.MatchString(id) {
		return "", 0, false
	}
	if r.URL.RawQuery == "" {
		return id, 0, true
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 1 || len(q["beforeVersion"]) != 1 || strings.Contains(r.URL.RawQuery, "&") {
		return "", 0, false
	}
	raw := q.Get("beforeVersion")
	before, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || before < 2 || before > maxProfileVersion || strconv.FormatInt(before, 10) != raw {
		return "", 0, false
	}
	return id, before, true
}

func (a employeeAccess) history(w http.ResponseWriter, r *http.Request) {
	id, before, ok := profileHistorySelectors(r)
	if !ok {
		failure(w, queryInvalid)
		return
	}
	result, err := a.owner.profileHistory(r.Context(), id, before)
	a.completeRead(w, r, result, err)
}

func (a employeeAccess) changeProfile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var input profileChange
	body, ok := jsonwire.ReadCommand(w, r, registrationBodyLimit)
	if !ok || !recordID.MatchString(id) || json.Unmarshal(body, &input, json.RejectUnknownMembers(true)) != nil || !input.valid() {
		failure(w, profileInvalid)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	if err := a.confirm(ctx); err != nil {
		identityFailure(w, err)
		return
	}
	event, err := a.owner.changeProfile(ctx, id, a.actor, input, a.confirm)
	switch {
	case errors.Is(err, identityaccess.ErrUnauthorized), errors.Is(err, identityaccess.ErrForbidden), errors.Is(err, identityaccess.ErrIdentityUnavailable):
		identityFailure(w, err)
	case errors.Is(err, errScope):
		failure(w, scopeForbidden)
	case errors.Is(err, sql.ErrNoRows), errors.Is(err, errProfileConflict):
		if e := a.confirm(ctx); e != nil {
			identityFailure(w, e)
			return
		}
		if e := a.owner.verifyScope(ctx); e != nil {
			directoryFailure(w, e)
			return
		}
		if errors.Is(err, sql.ErrNoRows) {
			failure(w, employeeNotFound)
		} else {
			failure(w, profileConflict)
		}
	case err != nil:
		failure(w, profileUnconfirmed)
	default:
		// After commit, a lost authorization/readback is an uncertain
		// result, not proof of rollback. Do not release private fields.
		if a.confirm(ctx) != nil || a.owner.verifyScope(ctx) != nil {
			failure(w, profileUnconfirmed)
			return
		}
		reply(w, http.StatusOK, event)
	}
}
