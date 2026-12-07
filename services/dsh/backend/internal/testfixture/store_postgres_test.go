package testfixture

import (
	"strings"
	"testing"
)

func TestStorePostgresFixtureDSNAdmission(t *testing.T) {
	for _, stage := range []storeFixtureStage{orderabilityStage, merchantStage} {
		t.Run(stage.database, func(t *testing.T) {
			password := strings.Repeat("a", 64)
			base := "postgres://" + stage.role + ":" + password + "@127.0.0.1:5432/" + stage.database + "?sslmode=disable"
			if !admitStoreFixtureDSN(stage, base, stage.container, "true", "", "") {
				t.Fatal("exact disposable stage denied")
			}
			for _, input := range []struct{ name, dsn, container, mode, hostAddr, service string }{
				{"missing password", strings.Replace(base, ":"+password, "", 1), stage.container, "true", "", ""},
				{"empty password", strings.Replace(base, password, "", 1), stage.container, "true", "", ""},
				{"fixed password", strings.Replace(base, password, "synthetic-only", 1), stage.container, "true", "", ""},
				{"uppercase password", strings.Replace(base, password, strings.ToUpper(password), 1), stage.container, "true", "", ""},
				{"wrong role", strings.Replace(base, stage.role, "other", 1), stage.container, "true", "", ""},
				{"wrong database", strings.Replace(base, stage.database, "other", 1), stage.container, "true", "", ""},
				{"remote host", strings.Replace(base, "127.0.0.1", "198.51.100.25", 1), stage.container, "true", "", ""},
				{"retired forward", strings.Replace(base, ":5432", ":35328", 1), stage.container, "true", "", ""},
				{"wrong container", base, "other", "true", "", ""},
				{"missing container", base, "", "true", "", ""},
				{"missing opt-in", base, stage.container, "", "", ""},
				{"ambient hostaddr", base, stage.container, "true", "127.0.0.1", ""},
				{"ambient service", base, stage.container, "true", "", "other"},
				{"hostaddr override", base + "&hostaddr=198.51.100.25", stage.container, "true", "", ""},
				{"host override", base + "&host=198.51.100.25", stage.container, "true", "", ""},
				{"database override", base + "&dbname=other", stage.container, "true", "", ""},
				{"duplicate SSL", base + "&sslmode=disable", stage.container, "true", "", ""},
				{"conflicting SSL", base + "&sslmode=require", stage.container, "true", "", ""},
				{"query override", base + "&connect_timeout=5", stage.container, "true", "", ""},
				{"malformed encoding", base + "&bad%ZZ=value", stage.container, "true", "", ""},
				{"fragment", base + "#host=other", stage.container, "true", "", ""},
				{"empty fragment", base + "#", stage.container, "true", "", ""},
				{"opaque", "postgres:" + stage.database + "?sslmode=disable", stage.container, "true", "", ""},
			} {
				t.Run(input.name, func(t *testing.T) {
					if admitStoreFixtureDSN(stage, input.dsn, input.container, input.mode, input.hostAddr, input.service) {
						t.Fatal("unsafe fixture admitted")
					}
				})
			}
		})
	}
}
