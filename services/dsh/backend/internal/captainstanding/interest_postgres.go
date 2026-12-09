package captainstanding

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

// PostgresInterestRepository owns candidate contact data, not standing or Identity.
type PostgresInterestRepository struct {
	db     *sql.DB
	schema string
}

func NewPostgresInterestRepository(db *sql.DB, schema string) (*PostgresInterestRepository, error) {
	if db == nil || !ownerschema.Isolated(schema) {
		return nil, ErrInvalidChange
	}
	return &PostgresInterestRepository{db: db, schema: schema}, nil
}
func (r *PostgresInterestRepository) Insert(ctx context.Context, in InterestSubmission) error {
	if r == nil || r.db == nil {
		return ErrOwnerUnavailable
	}
	tx, err := ownerschema.BeginTransaction(ctx, r.db, r.schema, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return ErrUnknownResult
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `INSERT INTO captain_interest
    (name,phone,city,district,vehicle_type,plate_registered,phone_type,experienced,experience_details)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (phone) DO NOTHING`,
		in.Name, in.Phone, in.City, in.District, in.VehicleType, in.PlateRegistered, in.PhoneType, in.Experienced, in.ExperienceDetails)
	if err != nil || tx.Commit() != nil {
		return ErrUnknownResult
	}
	return nil
}
func scanInterest(scanner interface{ Scan(...any) error }) (Interest, error) {
	var row Interest
	var plate sql.NullBool
	var created time.Time
	err := scanner.Scan(&row.ID, &row.Name, &row.Phone, &row.City, &row.District, &row.VehicleType,
		&plate, &row.PhoneType, &row.Experienced, &row.ExperienceDetails, &row.Contacted, &created)
	if err != nil {
		return Interest{}, err
	}
	if !jsonwire.ValidVersion(row.ID) {
		return Interest{}, ErrOwnerUnavailable
	}
	if plate.Valid {
		row.PlateRegistered = &plate.Bool
	}
	row.CreatedAt = created.UTC().Format(time.RFC3339Nano)
	return row, nil
}

func (r *PostgresInterestRepository) List(ctx context.Context, filter InterestFilter) (InterestPage, error) {
	if r == nil || r.db == nil || !filter.valid() {
		return InterestPage{}, ErrInvalidChange
	}
	var contacted any
	if filter.Contacted != nil {
		contacted = *filter.Contacted
	}
	tx, err := ownerschema.BeginTransaction(ctx, r.db, r.schema, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelReadCommitted})
	if err != nil {
		return InterestPage{}, ErrOwnerUnavailable
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id,name,phone,city,district,vehicle_type,plate_registered,phone_type,
    experienced,experience_details,(contacted_at IS NOT NULL),created_at FROM captain_interest
    WHERE ($1::pg_catalog.int8 OPERATOR(pg_catalog.=) 0 OR id OPERATOR(pg_catalog.<) $1)
      AND ($2::pg_catalog.text OPERATOR(pg_catalog.=) '' OR city OPERATOR(pg_catalog.=) $2)
      AND ($3::pg_catalog.text OPERATOR(pg_catalog.=) '' OR vehicle_type OPERATOR(pg_catalog.=) $3)
      AND ($4::pg_catalog.bool IS NULL OR (contacted_at IS NOT NULL) OPERATOR(pg_catalog.=) $4)
    ORDER BY id USING OPERATOR(pg_catalog.>) LIMIT $5`,
		filter.BeforeID, filter.City, filter.VehicleType, contacted, filter.Limit+1)
	if err != nil {
		return InterestPage{}, ErrOwnerUnavailable
	}
	defer rows.Close()
	page := InterestPage{Items: []Interest{}}
	for rows.Next() {
		entry, err := scanInterest(rows)
		if err != nil {
			return InterestPage{}, ErrOwnerUnavailable
		}
		page.Items = append(page.Items, entry)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		return InterestPage{}, ErrOwnerUnavailable
	}
	if len(page.Items) > filter.Limit {
		page.Items = page.Items[:filter.Limit]
		page.NextCursor = strconv.FormatInt(page.Items[len(page.Items)-1].ID, 10)
	}
	return page, nil
}
func (r *PostgresInterestRepository) MarkContacted(ctx context.Context, id int64, actorID string, confirm func(context.Context) error) (Interest, error) {
	if r == nil || r.db == nil || !jsonwire.ValidVersion(id) || !identityaccess.ValidActorID(actorID) || confirm == nil {
		return Interest{}, ErrInvalidChange
	}
	tx, err := ownerschema.BeginTransaction(ctx, r.db, r.schema, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return Interest{}, ErrOwnerUnavailable
	}
	defer tx.Rollback()
	row, err := scanInterest(tx.QueryRowContext(ctx, `UPDATE captain_interest
    SET contacted_at=COALESCE(contacted_at,pg_catalog.clock_timestamp()),
        contacted_by_actor=COALESCE(contacted_by_actor,$2)
    WHERE id OPERATOR(pg_catalog.=) $1 RETURNING id,name,phone,city,district,vehicle_type,plate_registered,phone_type,
    experienced,experience_details,(contacted_at IS NOT NULL),created_at`, id, actorID))
	if errors.Is(err, sql.ErrNoRows) {
		return Interest{}, ErrNotFound
	}
	if err != nil {
		return Interest{}, ErrOwnerUnavailable
	}
	if err = commitAuthorized(ctx, tx, confirm); err != nil {
		return Interest{}, err
	}
	return row, nil
}
