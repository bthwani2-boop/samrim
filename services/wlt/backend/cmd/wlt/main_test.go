package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

const localRuntimeDSN = "postgres://bthwani_wlt_runtime:synthetic-only@127.0.0.1:5432/bthwani_wlt_dev?sslmode=disable"
const containerRuntimeDSN = "postgres://bthwani_wlt_runtime:synthetic-only@postgres:5432/bthwani_wlt_dev?sslmode=disable"

func TestServingConfigurationAndPeerAdmission(t *testing.T) {
	type settings struct{ isolated, container, address, dsn, identity, dsh string }
	local := settings{"true", "", "127.0.0.1:23203", localRuntimeDSN, "http://127.0.0.1:3302", "http://127.0.0.1:8080"}
	container := settings{"true", "true", "0.0.0.0:8080", containerRuntimeDSN, "http://identity:3302", "http://dsh:8080"}
	cases := []struct {
		name   string
		base   settings
		change func(*settings)
		admit  bool
	}{
		{"local", local, nil, true},
		{"explicit local", local, func(c *settings) { c.container = "false" }, true},
		{"local without DSH", local, func(c *settings) { c.dsh = "" }, false},
		{"container", container, nil, true},
		{"container without DSH", container, func(c *settings) { c.dsh = "" }, false},
		{"local not isolated", local, func(c *settings) { c.isolated = "" }, false},
		{"container not isolated", container, func(c *settings) { c.isolated = "" }, false},
		{"unknown mode", local, func(c *settings) { c.container = "unknown" }, false},
		{"mixed mode", local, func(c *settings) { c.container = "true" }, false},
		{"missing container flag", container, func(c *settings) { c.container = "" }, false},
		{"wildcard local bind", local, func(c *settings) { c.address = "0.0.0.0:23203" }, false},
		{"zero port", local, func(c *settings) { c.address = "127.0.0.1:0" }, false},
		{"overflow port", local, func(c *settings) { c.address = "127.0.0.1:65536" }, false},
		{"wrong container bind", container, func(c *settings) { c.address = "0.0.0.0:8081" }, false},
		{"local owner role", local, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_runtime", "bthwani_wlt_owner", 1) }, false},
		{"retired reader role alias", local, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_runtime", "bthwani_wlt_reader", 1) }, false},
		{"container admin role", container, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_runtime", "postgres", 1) }, false},
		{"container retired reader role alias", container, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_runtime", "bthwani_wlt_reader", 1) }, false},
		{"local wrong database", local, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_dev", "samrim", 1) }, false},
		{"retired database name", local, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_dev", "bthwani_wlt_test", 1) }, false},
		{"retired container database name", container, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_dev", "bthwani_wlt_test", 1) }, false},
		{"container wrong database", container, func(c *settings) { c.dsn = strings.Replace(c.dsn, "bthwani_wlt_dev", "bthwani_refoundation", 1) }, false},
		{"foreign database", container, func(c *settings) { c.dsn = strings.Replace(c.dsn, "postgres:5432", "example.invalid:5432", 1) }, false},
		{"container loopback database", container, func(c *settings) { c.dsn = localRuntimeDSN }, false},
		{"local container database", local, func(c *settings) { c.dsn = containerRuntimeDSN }, false},
		{"local query override", local, func(c *settings) { c.dsn += "&host=other" }, false},
		{"container query override", container, func(c *settings) { c.dsn += "&host=other" }, false},
		{"foreign container Identity", container, func(c *settings) { c.identity = "http://example.invalid:3302" }, false},
		{"loopback container Identity", container, func(c *settings) { c.identity = local.identity }, false},
		{"foreign local Identity", local, func(c *settings) { c.identity = "http://example.invalid:3302" }, false},
		{"foreign local DSH", local, func(c *settings) { c.dsh = "http://example.invalid:8080" }, false},
		{"loopback container DSH", container, func(c *settings) { c.dsh = local.dsh }, false},
		{"missing Identity", local, func(c *settings) { c.identity = "" }, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := tc.base
			if tc.change != nil {
				tc.change(&c)
			}
			config, err := admitServingConfiguration(func(key string) string {
				return map[string]string{
					"BTHWANI_ISOLATED_TEST_MODE": c.isolated, "BTHWANI_ISOLATED_CONTAINER_MODE": c.container,
					"WLT_DEV_LISTEN_ADDR": c.address, "WLT_DATABASE_URL": c.dsn,
					"WLT_IDENTITY_ORIGIN": c.identity, "WLT_DSH_ORIGIN": c.dsh,
				}[key]
			})
			if err == nil {
				if config.containerMode != (c.container == "true") {
					t.Fatal("wrong admitted runtime mode")
				}
				db := sql.OpenDB(healthConnector{failure: errors.New("unexpected database connection")})
				defer db.Close()
				_, err = wallet.NewHandler(db, config.identityOrigin, config.dshOrigin, config.containerMode, config.browserOrigins, config.grantCA)
			}
			if (err == nil) != tc.admit {
				t.Fatalf("admitted=%t want=%t err=%v", err == nil, tc.admit, err)
			}
		})
	}
}

func TestInvalidStartupDoesNotConnect(t *testing.T) {
	for _, tc := range []struct{ name, mode, identity, dsh string }{
		{"mixed container and loopback", "true", "http://identity:3302", "http://dsh:8080"},
		{"unknown mode", "unknown", "http://127.0.0.1:3302", ""},
		{"foreign Identity", "", "http://example.invalid:3302", ""},
		{"foreign DSH", "", "http://127.0.0.1:3302", "http://example.invalid:8080"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			err = runDevelopment(ctx, func(key string) string {
				return map[string]string{
					"BTHWANI_ISOLATED_TEST_MODE": "true", "BTHWANI_ISOLATED_CONTAINER_MODE": tc.mode,
					"WLT_DEV_LISTEN_ADDR": "127.0.0.1:23203",
					"WLT_DATABASE_URL":    "postgres://bthwani_wlt_runtime:synthetic-only@" + listener.Addr().String() + "/bthwani_wlt_dev?sslmode=disable",
					"WLT_IDENTITY_ORIGIN": tc.identity, "WLT_DSH_ORIGIN": tc.dsh,
				}[key]
			}, false)
			if err == nil || ctx.Err() != nil || strings.Contains(err.Error(), "complete owner baseline") {
				t.Fatalf("startup not denied before database admission: %v", err)
			}
			if err = listener.SetDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
				t.Fatal(err)
			}
			conn, err := listener.AcceptTCP()
			if conn != nil {
				conn.Close()
				t.Fatal("invalid startup reached the database socket")
			}
			var timeout net.Error
			if !errors.As(err, &timeout) || !timeout.Timeout() {
				t.Fatalf("expected empty connection queue, got %v", err)
			}
		})
	}
}

type unreadableSession struct{ t *testing.T }

func (r unreadableSession) Read([]byte) (int, error) {
	r.t.Error("rejected command read session input")
	return 0, io.EOF
}

func TestSandboxRejectsBeforeSessionOrDatabase(t *testing.T) {
	const dsn = "postgres://bthwani_wlt_sandbox:synthetic-only@127.0.0.1:5432/bthwani_wlt_dev?sslmode=disable"
	for _, tc := range []struct {
		name, mode, database, command string
		args                          []string
		message                       string
	}{
		{"not isolated", "", dsn, "post-sandbox-funding", []string{"fixture-reference", "9"}, "dedicated isolated loopback database role"},
		{"foreign database", "true", strings.Replace(dsn, "127.0.0.1", "192.0.2.1", 1), "post-sandbox-funding", []string{"fixture-reference", "9"}, "dedicated isolated loopback database role"},
		{"wrong database", "true", strings.Replace(dsn, "bthwani_wlt_dev", "bthwani_wlt_restore", 1), "post-sandbox-funding", []string{"fixture-reference", "9"}, "dedicated isolated loopback database role"},
		{"runtime role", "true", strings.Replace(dsn, "bthwani_wlt_sandbox", "bthwani_wlt_runtime", 1), "post-sandbox-funding", []string{"fixture-reference", "9"}, "dedicated isolated loopback database role"},
		{"zero funding", "true", dsn, "post-sandbox-funding", []string{"fixture-reference", "0"}, "positive whole YER"},
		{"captain zero funding", "true", dsn, "post-sandbox-captain-funding", []string{"fixture-reference", "0"}, "positive whole YER"},
		{"captain missing reversal reference", "true", dsn, "reverse-sandbox-captain-funding", nil, "usage:"},
		{"noncanonical amount", "true", dsn, "verify-sandbox-provider-funding", []string{"fixture-reference", "09"}, "positive whole YER"},
		{"missing reversal reference", "true", dsn, "reverse-sandbox-funding", nil, "usage:"},
		{"unknown command", "true", dsn, "unknown", nil, "unknown WLT command"},
		{"status missing source", "true", dsn, "read-sandbox-funding-status", []string{"fixture-reference", "9"}, "usage:"},
		{"status invalid source", "true", dsn, "read-sandbox-funding-status", []string{"fixture-reference", "9", "unknown"}, "invalid funding evidence kind"},
		{"captain status invalid amount", "true", dsn, "read-sandbox-captain-funding-status", []string{"fixture-reference", "0", "PROVIDER"}, "positive whole YER"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var output strings.Builder
			err := runSandboxFunding(t.Context(), tc.command, tc.args, unreadableSession{t}, &output, func(key string) string {
				return map[string]string{"BTHWANI_ISOLATED_TEST_MODE": tc.mode, "WLT_SANDBOX_DATABASE_URL": tc.database}[key]
			})
			if err == nil || !strings.Contains(err.Error(), tc.message) || output.Len() != 0 {
				t.Fatalf("unexpected command outcome: %v", err)
			}
		})
	}
}

// The database/sql seam proves the ordering and transaction boundary of
// health admission; the real PostgreSQL fixture independently proves resolution.
type healthConnector struct {
	failure  error
	admitted *bool
}

func (c healthConnector) Connect(ctx context.Context) (driver.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &healthConn{failure: c.failure, admitted: c.admitted}, nil
}
func (c healthConnector) Driver() driver.Driver            { return c }
func (c healthConnector) Open(string) (driver.Conn, error) { return c.Connect(context.Background()) }

type healthConn struct {
	failure                 error
	admitted                *bool
	active, bound, verified bool
}

func (*healthConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unexpected SQL") }
func (*healthConn) Begin() (driver.Tx, error) {
	return nil, errors.New("explicit read-only transaction required")
}
func (*healthConn) Close() error { return nil }
func (c *healthConn) Ping(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return c.failure
}
func (c *healthConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.active || !opts.ReadOnly || opts.Isolation != driver.IsolationLevel(sql.LevelReadCommitted) {
		return nil, errors.New("invalid health transaction")
	}
	c.active, c.bound, c.verified = true, false, false
	return c, nil
}
func (c *healthConn) Commit() error {
	if !c.active || !c.bound || !c.verified {
		return errors.New("unverified transaction")
	}
	c.active, c.bound, c.verified = false, false, false
	return nil
}
func (c *healthConn) Rollback() error {
	c.active, c.bound, c.verified = false, false, false
	return nil
}
func (c *healthConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !c.active || len(args) != 0 {
		return nil, errors.New("unexpected admission query outside transaction")
	}
	if c.failure != nil {
		return nil, c.failure
	}
	switch query {
	case "SELECT pg_catalog.set_config('search_path','pg_catalog,pg_temp',true), pg_catalog.pg_my_temp_schema()":
		if c.bound {
			return nil, errors.New("repeated catalog binding")
		}
		c.bound = true
		return &healthAdmissionRows{columns: []string{"path", "temporary_schema"}, values: []driver.Value{"pg_catalog,pg_temp", int64(0)}}, nil
	case wallet.RuntimeAdmissionSQL:
		if !c.bound || c.verified {
			return nil, errors.New("catalog must be bound before admission")
		}
		c.verified = c.admitted == nil || *c.admitted
		return &healthAdmissionRows{columns: []string{"safe"}, values: []driver.Value{c.verified}}, nil
	default:
		return nil, errors.New("unexpected admission query")
	}
}

type healthAdmissionRows struct {
	columns []string
	values  []driver.Value
}

func (r *healthAdmissionRows) Columns() []string { return r.columns }
func (*healthAdmissionRows) Close() error        { return nil }
func (r *healthAdmissionRows) Next(dest []driver.Value) error {
	if r.values == nil {
		return io.EOF
	}
	copy(dest, r.values)
	r.values = nil
	return nil
}

func healthyDependency(t *testing.T, body string) *httptest.Server {
	t.Helper()
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.RequestURI() != "/health" || r.Header.Get("Authorization") != "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(peer.Close)
	return peer
}

func TestBrowserHealthChecksGrantResolverOnlyWhenConfigured(t *testing.T) {
	for _, mode := range []string{"native-only", "direct-ready", "direct-unavailable", "direct-owner-unavailable"} {
		t.Run(mode, func(t *testing.T) {
			var resolverCalls, healthCalls atomic.Int32
			peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/health" {
					healthCalls.Add(1)
					if mode == "direct-owner-unavailable" {
						w.WriteHeader(503)
						return
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					fmt.Fprint(w, "{\"status\":\"ok\"}")
					return
				}
				resolverCalls.Add(1)
				if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("Authorization") != "" {
					t.Error("wrong health resolver request")
				}
				if mode == "direct-unavailable" {
					w.WriteHeader(404)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
				w.WriteHeader(401)
				fmt.Fprint(w, "{\"error\":\"UNAUTHORIZED\"}")
			}))
			defer peer.Close()
			origins := "http://customer.bthwani.localhost:8081"
			if mode == "native-only" {
				origins = ""
			}
			dsh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/health" || r.Header.Get("Authorization") != "" {
					t.Error("wrong DSH readiness request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprint(w, "{\"service\":\"dsh\",\"status\":\"ok\"}")
			}))
			defer dsh.Close()
			db := sql.OpenDB(healthConnector{})
			defer db.Close()
			h, err := wallet.NewHandler(db, peer.URL, dsh.URL, false, origins, "")
			if err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest("GET", "/health", nil))
			want, wantResolver, wantHealth := 200, 1, 1
			switch mode {
			case "native-only":
				wantResolver = 0
			case "direct-unavailable":
				want, wantHealth = 503, 0
			case "direct-owner-unavailable":
				want = 503
			}
			if rec.Code != want || int(resolverCalls.Load()) != wantResolver || int(healthCalls.Load()) != wantHealth || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("health status=%d resolver=%d owner=%d", rec.Code, resolverCalls.Load(), healthCalls.Load())
			}
		})
	}
}

func TestHealthRejectsRevokedDatabaseAdmission(t *testing.T) {
	admitted := true
	db := sql.OpenDB(healthConnector{admitted: &admitted})
	defer db.Close()
	if err := wallet.VerifyRuntimeAdmission(t.Context(), db); err != nil {
		t.Fatalf("initial database admission: %v", err)
	}
	identity := healthyDependency(t, "{\"status\":\"ok\"}")
	dsh := healthyDependency(t, "{\"service\":\"dsh\",\"status\":\"ok\"}")
	handler, err := wallet.NewHandler(db, identity.URL, dsh.URL, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		admit bool
		want  int
	}{
		{true, http.StatusOK}, {false, http.StatusServiceUnavailable}, {true, http.StatusOK},
	} {
		admitted = step.admit
		if err := db.PingContext(t.Context()); err != nil {
			t.Fatalf("database remains reachable: %v", err)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
		if rec.Code != step.want {
			t.Errorf("admitted=%t: got %d want %d", step.admit, rec.Code, step.want)
		}
	}
}

func TestHealthDependencyAdmission(t *testing.T) {
	for _, owner := range []struct{ name, valid, wrong, unavailable, duplicate, extra, wrongCase string }{
		{"identity", "{\"status\":\"ok\"}", "{\"service\":\"dsh\",\"status\":\"ok\"}", "{\"status\":\"unavailable\"}", "{\"status\":\"unavailable\",\"status\":\"ok\"}", "{\"status\":\"ok\",\"other\":true}", "{\"Status\":\"ok\"}"},
		{"dsh", "{\"service\":\"dsh\",\"status\":\"ok\"}", "{\"service\":\"identity\",\"status\":\"ok\"}", "{\"service\":\"dsh\",\"status\":\"unavailable\"}", "{\"service\":\"identity\",\"service\":\"dsh\",\"status\":\"ok\"}", "{\"service\":\"dsh\",\"status\":\"ok\",\"other\":true}", "{\"service\":\"dsh\",\"Status\":\"ok\"}"},
	} {
		t.Run(owner.name, func(t *testing.T) {
			identity := healthyDependency(t, "{\"status\":\"ok\"}")
			dsh := healthyDependency(t, "{\"service\":\"dsh\",\"status\":\"ok\"}")
			for _, tc := range []struct {
				name, body, media, cache, encoding string
				status, want                       int
			}{
				{"ready", owner.valid, "application/json", "no-store", "", 200, 200},
				{"wrong service", owner.wrong, "application/json", "no-store", "", 200, 503},
				{"wrong media", "<html>not owner</html>", "text/html", "no-store", "", 200, 503},
				{"empty", "", "application/json", "no-store", "", 200, 503},
				{"unavailable", owner.unavailable, "application/json", "no-store", "", 200, 503},
				{"wrong case", owner.wrongCase, "application/json", "no-store", "", 200, 503},
				{"extra field", owner.extra, "application/json", "no-store", "", 200, 503},
				{"duplicate", owner.duplicate, "application/json", "no-store", "", 200, 503},
				{"trailing", owner.valid + "{}", "application/json", "no-store", "", 200, 503},
				{"null", "null", "application/json", "no-store", "", 200, 503},
				{"oversized", owner.valid + strings.Repeat(" ", 5000), "application/json", "no-store", "", 200, 503},
				{"cacheable", owner.valid, "application/json", "max-age=3600", "", 200, 503},
				{"missing cache", owner.valid, "application/json", "", "", 200, 503},
				{"unsupported encoding", owner.valid, "application/json", "no-store", "gzip", 200, 503},
				{"redirect", owner.valid, "application/json", "no-store", "", 302, 503},
				{"dependency error", owner.valid, "application/json", "no-store", "", 503, 503},
			} {
				t.Run(tc.name, func(t *testing.T) {
					requests := make(chan string, 2)
					peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						requests <- r.Method + " " + r.URL.RequestURI() + " " + r.Header.Get("Authorization")
						w.Header().Set("Content-Type", tc.media)
						if tc.cache != "" {
							w.Header().Set("Cache-Control", tc.cache)
						}
						if tc.encoding != "" {
							w.Header().Set("Content-Encoding", tc.encoding)
						}
						if tc.status == 302 {
							w.Header().Set("Location", "/redirected")
						}
						w.WriteHeader(tc.status)
						_, _ = io.WriteString(w, tc.body)
					}))
					defer peer.Close()
					db := sql.OpenDB(healthConnector{})
					defer db.Close()
					identityOrigin, dshOrigin := identity.URL, dsh.URL
					if owner.name == "identity" {
						identityOrigin = peer.URL
					} else {
						dshOrigin = peer.URL
					}
					response := httptest.NewRecorder()
					handler, err := wallet.NewHandler(db, identityOrigin, dshOrigin, false, "", "")
					if err != nil {
						t.Fatal(err)
					}
					handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/health", nil))
					if response.Code != tc.want || response.Body.Len() != 0 || response.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("unexpected readiness response: %d", response.Code)
					}
					select {
					case request := <-requests:
						if request != "GET /health " {
							t.Fatalf("unexpected dependency request: %q", request)
						}
					default:
						t.Fatal("dependency not reached")
					}
					select {
					case <-requests:
						t.Fatal("unexpected repeat dependency request")
					default:
					}
				})
			}
		})
	}
}

type cancelledHealthProbeBody struct {
	cancel context.CancelFunc
}

func (b cancelledHealthProbeBody) Read([]byte) (int, error) {
	b.cancel()
	return 0, io.EOF
}
func (cancelledHealthProbeBody) Close() error { return nil }

func TestHealthShortCircuitAndRecovery(t *testing.T) {
	failed := sql.OpenDB(healthConnector{failure: errors.New("fixture failure")})
	defer failed.Close()
	healthy := sql.OpenDB(healthConnector{})
	defer healthy.Close()
	closed := sql.OpenDB(healthConnector{})
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	identityCalls := make(chan struct{}, 2)
	dshCalls := make(chan struct{}, 2)
	peer := func(calls chan struct{}, body string) *httptest.Server {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls <- struct{}{}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = io.WriteString(w, body)
		}))
		t.Cleanup(server.Close)
		return server
	}
	identity := peer(identityCalls, "{\"status\":\"ok\"}")
	dsh := peer(dshCalls, "{\"service\":\"dsh\",\"status\":\"ok\"}")
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	for _, tc := range []struct {
		name   string
		db     *sql.DB
		ctx    context.Context
		origin string
	}{
		{"failed ping", failed, t.Context(), identity.URL},
		{"closed database", closed, t.Context(), identity.URL},
		{"nil database", nil, t.Context(), identity.URL},
		{"wrong origin", healthy, t.Context(), strings.Replace(identity.URL, "127.0.0.1", "localhost", 1)},
		{"cancelled", healthy, cancelled, identity.URL},
		{"cancelled at EOF", healthy, t.Context(), identity.URL},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler, err := wallet.NewHandler(tc.db, tc.origin, dsh.URL, false, "", "")
			if tc.name == "nil database" || tc.name == "wrong origin" {
				if err == nil || handler != nil {
					t.Fatal("invalid serving configuration admitted")
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequestWithContext(tc.ctx, http.MethodGet, "/health", nil)
				if tc.name == "cancelled at EOF" {
					ctx, cancel := context.WithCancel(req.Context())
					defer cancel()
					req = req.WithContext(ctx)
					req.Body = cancelledHealthProbeBody{cancel: cancel}
				}
				handler.ServeHTTP(response, req)
				if response.Code != 503 || response.Body.Len() != 0 || response.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("readiness=%d want=503", response.Code)
				}
			}
			select {
			case <-identityCalls:
				t.Fatal("short circuit reached Identity")
			default:
			}
			select {
			case <-dshCalls:
				t.Fatal("short circuit reached DSH")
			default:
			}
		})
	}
	response := httptest.NewRecorder()
	handler, err := wallet.NewHandler(healthy, identity.URL, dsh.URL, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/health", nil))
	if response.Code != 200 {
		t.Fatalf("recovery status=%d", response.Code)
	}
	select {
	case <-identityCalls:
	default:
		t.Fatal("recovery did not reach Identity")
	}
	select {
	case <-dshCalls:
	default:
		t.Fatal("recovery did not reach DSH")
	}
}

func awaitLifecycle[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("lifecycle event timed out")
		var zero T
		return zero
	}
}

func TestServingDrainCompletesActiveRequest(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	entered, release, stopping := make(chan struct{}), make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		select {
		case <-release:
			_, _ = io.WriteString(w, "complete")
		case <-r.Context().Done():
		}
	})}
	defer server.Close()
	server.RegisterOnShutdown(func() { close(stopping) })
	done := make(chan error, 1)
	go func() { done <- serveDevelopment(ctx, server, listener, 3*time.Second) }()
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	defer client.CloseIdleConnections()
	received := make(chan error, 1)
	go func() {
		response, err := client.Get("http://" + listener.Addr().String())
		if err == nil {
			defer response.Body.Close()
			body, readErr := io.ReadAll(response.Body)
			if readErr != nil || string(body) != "complete" || response.StatusCode != 200 {
				err = fmt.Errorf("response %d %q %v", response.StatusCode, body, readErr)
			}
		}
		received <- err
	}()
	awaitLifecycle(t, entered)
	cancel()
	awaitLifecycle(t, stopping)
	connection, err := net.DialTimeout("tcp4", listener.Addr().String(), time.Second)
	if err == nil {
		connection.Close()
		t.Fatal("new connection admitted during drain")
	}
	select {
	case err := <-done:
		t.Fatalf("server returned while request active: %v", err)
	default:
	}
	close(release)
	if err = awaitLifecycle(t, received); err != nil {
		t.Fatal(err)
	}
	if err = awaitLifecycle(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestServingDrainForcesUnfinishedConnection(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	entered, interrupted := make(chan struct{}), make(chan struct{})
	server := &http.Server{Handler: http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(entered)
		<-r.Context().Done()
		close(interrupted)
	})}
	defer server.Close()
	done := make(chan error, 1)
	go func() { done <- serveDevelopment(ctx, server, listener, 150*time.Millisecond) }()
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	defer client.CloseIdleConnections()
	received := make(chan error, 1)
	go func() {
		response, err := client.Get("http://" + listener.Addr().String())
		if response != nil {
			response.Body.Close()
		}
		received <- err
	}()
	awaitLifecycle(t, entered)
	cancel()
	if err = awaitLifecycle(t, done); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("drain did not report deadline: %v", err)
	}
	awaitLifecycle(t, interrupted)
	if err = awaitLifecycle(t, received); err == nil {
		t.Fatal("unfinished request reported success")
	}
}

func TestServingListenerFailureAndPrecancel(t *testing.T) {
	t.Run("listener failure", func(t *testing.T) {
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		if err = listener.Close(); err != nil {
			t.Fatal(err)
		}
		server := &http.Server{Handler: http.NotFoundHandler()}
		if err = serveDevelopment(t.Context(), server, listener, time.Second); !errors.Is(err, net.ErrClosed) {
			t.Fatalf("listener failure lost: %v", err)
		}
	})
	t.Run("pre-cancelled", func(t *testing.T) {
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err = serveDevelopment(ctx, &http.Server{Handler: http.NotFoundHandler()}, listener, time.Second); err != nil {
			t.Fatal(err)
		}
		connection, err := net.DialTimeout("tcp4", listener.Addr().String(), time.Second)
		if err == nil {
			connection.Close()
			t.Fatal("cancelled server left listener open")
		}
	})
}

// Exercise the actual serving constructor, including the outer path admission,
// rather than only the wallet package's inner mux.
func TestDevelopmentIngressRejectsAlternateTargets(t *testing.T) {
	db := sql.OpenDB(healthConnector{})
	defer db.Close()
	identity := healthyDependency(t, "{\"status\":\"ok\"}")
	dsh := healthyDependency(t, "{\"service\":\"dsh\",\"status\":\"ok\"}")
	config := servingConfiguration{identityOrigin: identity.URL, dshOrigin: dsh.URL}
	handler, err := wallet.NewHandler(db, config.identityOrigin, config.dshOrigin, config.containerMode, config.browserOrigins, config.grantCA)
	if err != nil {
		t.Fatal(err)
	}
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("HTTP2=%t", h2), func(t *testing.T) {
			server := httptest.NewUnstartedServer(handler)
			if h2 {
				server.EnableHTTP2 = true
				server.StartTLS()
			} else {
				server.Start()
			}
			defer server.Close()
			client := server.Client()
			client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			for _, tc := range []struct {
				method, target, body, media string
				code                        int
			}{
				{"GET", "/v1//wallets/me", "", "", 400},
				{"GET", "/v1/wallets/../wallets/me", "", "", 400},
				{"GET", "/v1/./wallets/me", "", "", 400},
				{"GET", "/%76%31/wallets/me", "", "", 400},
				{"GET", "/v1/wallets/%6de", "", "", 400},
				{"GET", "/v1", "", "", 404},
				{"GET", "//health", "", "", 400},
				{"GET", "/./health", "", "", 400},
				{"GET", "/%68ealth", "", "", 400},
				{"GET", "/health?", "", "", 400},
				{"GET", "/health?actorId=foreign", "", "", 400},
				{"GET", "/health", "x", "", 400},
				{"GET", "/health", "", "application/json", 400},
				{"POST", "/health", "", "", 405},
				{"GET", "/health", "", "", 200},
				{"GET", "/v1/wallets/me", "", "", 401},
				{"GET", "/unknown", "", "", 404},
				{"POST", "/v1/merchants/stores/store-a/commercial-agreement/decisions", "", "", 401},
				{"POST", "/v1/operators/stores/store-a/commercial-agreement/decisions", "", "", 401},
				{"POST", "/v1/operators/stores/store-a/commercial-agreement/proposals", "", "", 401},
			} {
				t.Run(tc.method+tc.target+tc.body+tc.media, func(t *testing.T) {
					req, err := http.NewRequest(tc.method, server.URL+tc.target, strings.NewReader(tc.body))
					if err != nil {
						t.Fatal(err)
					}
					if tc.media != "" {
						req.Header.Set("Content-Type", tc.media)
					}
					response, err := client.Do(req)
					if err != nil {
						t.Fatal(err)
					}
					raw, err := io.ReadAll(response.Body)
					_ = response.Body.Close()
					if err != nil {
						t.Fatal(err)
					}
					if tc.code == 405 && (response.Header.Get("Allow") != "GET" || strings.TrimSpace(string(raw)) != "{\"error\":\"METHOD_NOT_ALLOWED\"}") {
						t.Errorf("wrong method response: %s %q", response.Header.Get("Allow"), raw)
					}
					if tc.code == 400 && (response.Header.Get("Cache-Control") != "no-store" || strings.TrimSpace(string(raw)) != "{\"error\":\"INVALID_REQUEST\"}") {
						t.Errorf("invalid request response: %q", raw)
					}
					if (response.ProtoMajor == 2) != h2 || response.StatusCode != tc.code || response.Header.Get("Location") != "" {
						t.Errorf("serving admission status=%d want=%d redirect=%q body=%q", response.StatusCode, tc.code, response.Header.Get("Location"), raw)
					}
				})
			}
		})
	}
}

func TestSandboxInvocationSelectsExactlyOneOperation(t *testing.T) {
	for _, tc := range []struct {
		command string
		args    []string
		want    sandboxInvocation
	}{
		{"post-sandbox-funding", []string{"reference", "17"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxPost, "customer"}, amount: 17}},
		{"post-sandbox-captain-funding", []string{"reference", "17"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxPost, "captain"}, amount: 17}},
		{"reverse-sandbox-funding", []string{"reference"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxReverse, "customer"}}},
		{"reverse-sandbox-captain-funding", []string{"reference"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxReverse, "captain"}}},
		{"verify-sandbox-provider-funding", []string{"reference", "17"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxProvider, "customer"}, amount: 17}},
		{"verify-sandbox-captain-provider-funding", []string{"reference", "17"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxProvider, "captain"}, amount: 17}},
		{"read-sandbox-funding-status", []string{"reference", "17", "PROVIDER"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxStatus, "customer"}, amount: 17, evidenceKind: "PROVIDER"}},
		{"read-sandbox-captain-funding-status", []string{"reference", "17", "SYNTHETIC"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxStatus, "captain"}, amount: 17, evidenceKind: "SYNTHETIC"}},
		{"record-sandbox-captain-financial-relationship", []string{"actor", "0", "terms", "operation", "PROPOSE"}, sandboxInvocation{sandboxOperation: sandboxOperation{sandboxRelationship, "captain"}}},
	} {
		t.Run(tc.command, func(t *testing.T) {
			got, err := admitSandboxInvocation(tc.command, tc.args)
			if err != nil || got != tc.want {
				t.Fatalf("invocation=%+v err=%v", got, err)
			}
			for _, args := range [][]string{tc.args[:len(tc.args)-1], append(append([]string(nil), tc.args...), "extra")} {
				if got, err := admitSandboxInvocation(tc.command, args); err == nil || got != (sandboxInvocation{}) {
					t.Fatalf("admitted malformed args: %+v", got)
				}
			}
		})
	}
	for _, name := range []string{"", "post-sandbox-funding ", "POST-SANDBOX-FUNDING", "prepare-sandbox-provider-funding", "post-sandbox-merchant-funding"} {
		if got, err := admitSandboxInvocation(name, []string{"reference", "17"}); err == nil || got != (sandboxInvocation{}) {
			t.Fatalf("admitted unknown command: %q", name)
		}
	}
}
