package ownerschema

import (
	"database/sql"
	"errors"
	"net/url"
	"os"

	_ "github.com/lib/pq"
)

// OpenFromEnvironment opens the DSH database without granting any domain or write authority.
func OpenFromEnvironment() (*sql.DB, error) {
	user, pass, dbname := os.Getenv("REF_POSTGRES_USER"), os.Getenv("REF_POSTGRES_PASSWORD"), os.Getenv("REF_POSTGRES_DB")
	if user == "" || pass == "" || dbname == "" {
		return nil, errors.New("isolated database credentials not configured")
	}
	host := os.Getenv("DSH_DB_HOST")
	if host == "" {
		host = "postgres"
	}
	u := &url.URL{Scheme: "postgres", Host: host + ":5432", Path: "/" + dbname, User: url.UserPassword(user, pass)}
	q := url.Values{}
	q.Set("sslmode", "disable")
	q.Set("connect_timeout", "5")
	q.Set("search_path", "pg_catalog,pg_temp")
	u.RawQuery = q.Encode()
	return sql.Open("postgres", u.String())
}
