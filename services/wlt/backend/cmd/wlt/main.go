package main

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
	_ "github.com/lib/pq"
)

type servingConfiguration struct {
	address, databaseURL, identityOrigin, dshOrigin string
	containerMode                                   bool
}

// Resolve one mode before accepting any database or peer configuration.
// A local preview cannot satisfy the container admission, or vice versa.
func admitServingConfiguration(getenv func(string) string) (servingConfiguration, error) {
	c := servingConfiguration{
		address:        getenv("WLT_DEV_LISTEN_ADDR"),
		databaseURL:    getenv("WLT_DATABASE_URL"),
		identityOrigin: getenv("WLT_IDENTITY_ORIGIN"),
		dshOrigin:      getenv("WLT_DSH_ORIGIN"),
	}
	denied := errors.New("WLT requires an explicit isolated local or container configuration")
	if getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		return servingConfiguration{}, denied
	}
	switch getenv("BTHWANI_ISOLATED_CONTAINER_MODE") {
	case "", "false":
		host, port, err := net.SplitHostPort(c.address)
		if err != nil || host != "127.0.0.1" || !validPort(port) ||
			!isolatedDatabaseURL(c.databaseURL, "bthwani_wlt_runtime") {
			return servingConfiguration{}, denied
		}
	case "true":
		c.containerMode = true
		u := parseIsolatedDatabaseURL(c.databaseURL, "bthwani_wlt_runtime")
		if c.address != "0.0.0.0:8080" || u == nil || u.Host != "postgres:5432" {
			return servingConfiguration{}, denied
		}
	default:
		return servingConfiguration{}, denied
	}
	return c, nil
}

func parseIsolatedDatabaseURL(databaseURL, role string) *url.URL {
	u, err := url.Parse(databaseURL)
	if err != nil || u.Scheme != "postgres" || u.User == nil || u.User.Username() != role ||
		u.Path != "/bthwani_wlt_dev" || u.RawQuery != "sslmode=disable" ||
		u.Fragment != "" || u.Opaque != "" || u.String() != databaseURL {
		return nil
	}
	return u
}

// The separate sandbox command also uses this exact loopback boundary.
func isolatedDatabaseURL(databaseURL, role string) bool {
	u := parseIsolatedDatabaseURL(databaseURL, role)
	return u != nil && u.Hostname() == "127.0.0.1" && validPort(u.Port())
}

func validPort(port string) bool {
	value, err := strconv.ParseUint(port, 10, 16)
	return err == nil && value > 0
}

// The canonical constructor validates peer origins without I/O.
// Construct the handler before querying the database admission contract.
func (c servingConfiguration) handler(db *sql.DB) (http.Handler, error) {
	return wallet.NewHandler(db, c.identityOrigin, c.dshOrigin, c.containerMode, developmentHealth(db, c.identityOrigin, c.dshOrigin))
}

func checkDatabase(ctx context.Context, db *sql.DB) error {
	denied := errors.New("WLT requires the isolated runtime principal with restricted read/write privileges and the complete owner baseline")
	if db == nil || ctx.Err() != nil {
		return denied
	}
	var safe bool
	if err := db.QueryRowContext(ctx, wallet.RuntimeAdmissionSQL).Scan(&safe); err != nil || !safe || ctx.Err() != nil {
		return denied
	}
	return nil
}

func developmentHealth(db *sql.DB, identityOrigin, dshOrigin string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		// One shared deadline bounds database and peer observations.
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		if checkDatabase(ctx, db) != nil ||
			wallet.CheckDevelopmentIdentityHealth(ctx, identityOrigin) != nil || wallet.CheckDevelopmentDSHHealth(ctx, dshOrigin) != nil || ctx.Err() != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}
}

// The Compose default stop grace is ten seconds. Leave two seconds for
// process cleanup after the bounded HTTP drain.
const servingDrainTimeout = 8 * time.Second

// Own the entire listener lifetime. A stop closes admission first, lets
// in-flight HTTP requests finish, and closes unfinished connections only
// after the drain deadline. A listener failure also drains other requests
// before returning its error to the process owner.
func serveDevelopment(ctx context.Context, server *http.Server, listener net.Listener, grace time.Duration) error {
	if ctx.Err() != nil {
		return listener.Close()
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()

	var serveErr error
	stopping := false
	select {
	case <-ctx.Done():
		stopping = true
	case serveErr = <-served:
	}

	// The signal context is already cancelled; it must not be the drain
	// context. Existing request contexts remain live during graceful shutdown.
	drain, cancel := context.WithTimeout(context.Background(), grace)
	defer cancel()
	drainErr := server.Shutdown(drain)
	if drainErr != nil {
		drainErr = errors.Join(drainErr, server.Close())
	}
	if stopping {
		serveErr = <-served
		if errors.Is(serveErr, http.ErrServerClosed) {
			serveErr = nil
		}
	}
	return errors.Join(serveErr, drainErr)
}

func runDevelopment(ctx context.Context, getenv func(string) string) error {
	config, err := admitServingConfiguration(getenv)
	if err != nil {
		return err
	}
	// sql.Open creates a lazy pool; the first database operation is below.
	db, err := sql.Open("postgres", config.databaseURL)
	if err != nil {
		return errors.New("WLT database connection rejected")
	}
	defer db.Close()
	handler, err := config.handler(db)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(6)
	db.SetConnMaxLifetime(5 * time.Minute)
	admission, cancel := context.WithTimeout(ctx, 4*time.Second)
	err = checkDatabase(admission, db)
	cancel()
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return nil
	}
	server := &http.Server{
		Addr: config.address, Handler: handler, ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second,
		IdleTimeout: 20 * time.Second, MaxHeaderBytes: 8192,
	}
	listener, err := net.Listen("tcp", config.address)
	if err != nil {
		return errors.New("WLT development listener unavailable")
	}
	return serveDevelopment(ctx, server, listener, servingDrainTimeout)
}

func main() {
	// Sandbox commands keep their separately bounded, one-shot lifecycle.
	if len(os.Args) > 1 {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		err := runSandboxFunding(ctx, os.Args[1], os.Args[2:], os.Stdin, os.Stdout, os.Getenv)
		cancel()
		if err != nil {
			log.Fatal(err)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := runDevelopment(ctx, os.Getenv)
	stop()
	if err != nil {
		log.Fatal(err)
	}
}
