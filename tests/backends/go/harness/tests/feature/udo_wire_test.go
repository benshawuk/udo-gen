package feature_test

// Replays tests/fixtures/wire/exchanges.json against the generated Laravel Go
// API (docs/WIRE.md section 12): every exchange on a freshly seeded database,
// the clock frozen at the scenario's, the status and the body compared as
// JSON values with their keys in order. The live udo-gen test copies this file
// into a generated app and runs it with UDO_WIRE_DIR and DATABASE_URL set.

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.laravel.com/db"
	"go.laravel.com/laraveltest"
	"go.laravel.com/schema"

	"app/bootstrap"
)

type scenario struct {
	BaseURL        string                      `json:"baseUrl"`
	Clock          string                      `json:"clock"`
	RequestHeaders map[string]string           `json:"requestHeaders"`
	Rows           []map[string]jsontext.Value `json:"rows"`
	Clients        []map[string]any            `json:"clients"`
	Organisations  []map[string]any            `json:"organisations"`
	Matters        []map[string]any            `json:"matters"`
	Invoices       []map[string]any            `json:"invoices"`
	Suppliers      []map[string]any            `json:"suppliers"`
	Berths         []map[string]any            `json:"berths"`
}

type exchange struct {
	Name    string `json:"name"`
	Request struct {
		Method string         `json:"method"`
		Path   string         `json:"path"`
		Body   jsontext.Value `json:"body"`
	} `json:"request"`
	Response struct {
		Status    int            `json:"status"`
		Body      jsontext.Value `json:"body"`
		BodyShape string         `json:"bodyShape"`
	} `json:"response"`
}

func fixtures(t *testing.T) (scenario, []exchange) {
	t.Helper()
	dir := os.Getenv("UDO_WIRE_DIR")
	if dir == "" {
		t.Skip("UDO_WIRE_DIR is not set")
	}
	var s scenario
	var xs []exchange
	read := func(name string, into any) {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, into); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	read("scenario.json", &s)
	read("exchanges.json", &xs)

	return s, xs
}

func newClient(t *testing.T, s scenario) *laraveltest.Client {
	t.Helper()
	client := laraveltest.New(t, bootstrap.Options(), laraveltest.Env(map[string]string{
		"APP_ENV":           "testing",
		"APP_DEBUG":         "false",
		"CACHE_STORE":       "memory",
		"SESSION_DRIVER":    "memory",
		"QUEUE_CONNECTION":  "sync",
		"OTEL_SDK_DISABLED": "true",
	}))
	clock, err := time.Parse(time.RFC3339, s.Clock)
	if err != nil {
		t.Fatal(err)
	}
	client.TravelTo(clock)

	return client
}

// seed empties the scenario's tables, restarting their keys, and inserts its
// rows with their ids, so a store gets the next id the fixture expects.
func seed(t *testing.T, ctx context.Context, s scenario, extra ...map[string]any) {
	t.Helper()
	conn := db.From(ctx)
	pg := conn.Dialect() == db.Postgres
	err := schema.WithoutForeignKeyConstraints(ctx, func(ctx context.Context) error {
		for _, table := range []string{"projects", "matters", "invoices", "suppliers", "berths", "clients", "organisations", "users"} {
			sql := "truncate table " + table
			if pg {
				sql = "truncate table " + table + " restart identity cascade"
			}
			if _, err := db.Exec(ctx, sql); err != nil {
				return err
			}
		}
		for _, id := range []int64{7, 8} {
			if err := db.Table("users").Insert(ctx, db.Values{"id": id, "name": fmt.Sprintf("User %d", id), "email": fmt.Sprintf("user%d@example.test", id), "password": "x"}); err != nil {
				return err
			}
		}
		for _, o := range s.Organisations {
			if err := db.Table("organisations").Insert(ctx, db.Values{"id": whole(o["id"]), "code": o["code"]}); err != nil {
				return err
			}
		}
		for table, rows := range map[string][]map[string]any{"matters": s.Matters, "invoices": s.Invoices, "suppliers": s.Suppliers, "berths": s.Berths} {
			for _, row := range rows {
				values := db.Values{}
				for column, v := range row {
					values[column] = whole(v)
				}
				if err := db.Table(table).Insert(ctx, values); err != nil {
					return err
				}
			}
		}
		for _, c := range s.Clients {
			if err := db.Table("clients").Insert(ctx, db.Values{"id": whole(c["id"]), "organisation_id": whole(c["organisation_id"])}); err != nil {
				return err
			}
		}
		rows := make([]db.Values, 0, len(s.Rows)+len(extra))
		for _, row := range s.Rows {
			rows = append(rows, rowValues(t, row))
		}
		for _, row := range extra {
			rows = append(rows, db.Values(row))
		}
		for _, values := range rows {
			if err := db.Table("projects").Insert(ctx, values); err != nil {
				return err
			}
		}
		if pg {
			for _, table := range []string{"projects", "matters", "invoices", "suppliers", "berths", "users", "organisations", "clients"} {
				if _, err := db.Exec(ctx, "select setval(pg_get_serial_sequence('"+table+"', 'id'), coalesce((select max(id) from "+table+"), 0) + 1, false)"); err != nil {
					return err
				}
			}
		}

		return nil
	})
	if err != nil {
		t.Fatalf("seeding: %v", err)
	}
}

// renamed maps a scenario column to its name after `udo migrate` renamed it.
var renamed = map[string]string{}

func whole(v any) any {
	if f, ok := v.(float64); ok && f == float64(int64(f)) {
		return int64(f)
	}

	return v
}

// rowValues turns a stored row of scenario.json into column values. A json
// column keeps its text, so its key order survives.
func rowValues(t *testing.T, row map[string]jsontext.Value) db.Values {
	t.Helper()
	values := db.Values{}
	for column, raw := range row {
		if to, ok := renamed[column]; ok {
			column = to
		}
		if column == "settings" {
			if string(raw) == "null" {
				values[column] = nil
			} else {
				values[column] = string(raw)
			}
			continue
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			t.Fatal(err)
		}
		values[column] = whole(v)
	}

	return values
}

func send(t *testing.T, client *laraveltest.Client, s scenario, method, path string, body []byte) (int, string) {
	t.Helper()
	var reader io.Reader
	if len(body) > 0 {
		reader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, s.BaseURL+path, reader)
	for k, v := range s.RequestHeaders {
		req.Header.Set(k, v)
	}
	res := client.Do(req)

	return res.Status, res.Body
}

// sameJSON compares two JSON texts as values, keys in the same order and
// numbers by value (so 8 and 8.0 agree, as docs/WIRE.md section 11 allows).
func sameJSON(want, got []byte) error {
	a := jsontext.NewDecoder(bytes.NewReader(want))
	b := jsontext.NewDecoder(bytes.NewReader(got))
	for {
		ta, errA := a.ReadToken()
		tb, errB := b.ReadToken()
		if errA == io.EOF && errB == io.EOF {
			return nil
		}
		if errA != nil || errB != nil {
			return fmt.Errorf("reading tokens: %v / %v", errA, errB)
		}
		if ta.Kind() != tb.Kind() {
			return fmt.Errorf("at %s: want %s, got %s", a.StackPointer(), ta, tb)
		}
		switch ta.Kind() {
		case '"':
			if ta.String() != tb.String() {
				return fmt.Errorf("at %s: want %q, got %q", a.StackPointer(), ta.String(), tb.String())
			}
		case '0':
			fa, _ := ta.Float()
			fb, _ := tb.Float()
			if fa != fb {
				return fmt.Errorf("at %s: want %s, got %s", a.StackPointer(), ta, tb)
			}
		case 't', 'f':
			if ta.Bool() != tb.Bool() {
				return fmt.Errorf("at %s: want %s, got %s", a.StackPointer(), ta, tb)
			}
		}
	}
}

func TestWireExchanges(t *testing.T) {
	s, xs := fixtures(t)
	client := newClient(t, s)
	for _, x := range xs {
		t.Run(x.Name, func(t *testing.T) {
			seed(t, client.Context(), s)
			status, body := send(t, client, s, x.Request.Method, x.Request.Path, x.Request.Body)
			if status != x.Response.Status {
				t.Fatalf("status: want %d, got %d\n%s", x.Response.Status, status, body)
			}
			if x.Response.BodyShape == "message" {
				var shape map[string]any
				if err := json.Unmarshal([]byte(body), &shape); err != nil {
					t.Fatalf("body is not a JSON object: %s", body)
				}
				if _, ok := shape["message"].(string); !ok {
					t.Fatalf("body has no string message: %s", body)
				}
				return
			}
			if err := sameJSON(x.Response.Body, []byte(body)); err != nil {
				t.Fatalf("body: %v\nwant %s\ngot  %s", err, compact(x.Response.Body), body)
			}
		})
	}
}

func compact(raw []byte) string {
	var out bytes.Buffer
	_ = json.Compact(&out, raw)

	return out.String()
}

func decode(t *testing.T, body string) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("not JSON: %s", body)
	}

	return out
}

// TestWireChecklist covers the docs/WIRE.md items no fixture exchange holds.
func TestWireChecklist(t *testing.T) {
	s, xs := fixtures(t)
	client := newClient(t, s)

	t.Run("WIRE-02 PUT behaves as PATCH", func(t *testing.T) {
		for _, x := range xs {
			if x.Request.Method != "PATCH" || x.Response.Body == nil {
				continue
			}
			seed(t, client.Context(), s)
			status, body := send(t, client, s, "PUT", x.Request.Path, x.Request.Body)
			if status != x.Response.Status {
				t.Fatalf("%s: status %d: %s", x.Name, status, body)
			}
			if err := sameJSON(x.Response.Body, []byte(body)); err != nil {
				t.Fatalf("%s: %v\n%s", x.Name, err, body)
			}
		}
	})

	t.Run("WIRE-03 closed writes answer 405 with a JSON message", func(t *testing.T) {
		for _, method := range []string{"POST", "PATCH", "PUT", "DELETE"} {
			path := "/api/ledgers"
			if method != "POST" {
				path += "/1"
			}
			status, body := send(t, client, s, method, path, []byte(`{}`))
			if status != 405 {
				t.Fatalf("%s %s: want 405, got %d: %s", method, path, status, body)
			}
			if _, ok := decode(t, body)["message"].(string); !ok {
				t.Fatalf("%s %s: no message: %s", method, path, body)
			}
		}
	})

	t.Run("WIRE-01 a trailing slash reads as none", func(t *testing.T) {
		seed(t, client.Context(), s)
		_, plain := send(t, client, s, "GET", "/api/projects", nil)
		status, slashed := send(t, client, s, "GET", "/api/projects/", nil)
		if status != 200 || plain != slashed {
			t.Fatalf("status %d\n%s\n%s", status, plain, slashed)
		}
	})

	t.Run("WIRE-13 an empty table has one page", func(t *testing.T) {
		seed(t, client.Context(), s)
		if _, err := db.Exec(client.Context(), "delete from projects"); err != nil {
			t.Fatal(err)
		}
		status, body := send(t, client, s, "GET", "/api/projects", nil)
		meta := decode(t, body)["meta"].(map[string]any)
		if status != 200 || meta["last_page"] != float64(1) || meta["total"] != float64(0) || meta["from"] != nil {
			t.Fatalf("status %d: %s", status, body)
		}
	})

	t.Run("WIRE-12 the link window on 20 pages", func(t *testing.T) {
		var extra []map[string]any
		for i := 0; i < 37; i++ {
			extra = append(extra, map[string]any{
				"id": int64(100 + i), "organisation_id": int64(3), "owner_id": int64(7), "name": fmt.Sprintf("Bulk %d", i),
				"code": fmt.Sprintf("00000000-0000-4000-8000-%012d", i), "budget": "1", "starts_on": "2025-01-01",
				"created_at": "2026-01-01 00:00:00", "updated_at": "2026-01-01 00:00:00",
			})
		}
		seed(t, client.Context(), s, extra...)
		labels := func(page string) string {
			_, body := send(t, client, s, "GET", "/api/projects?page="+page, nil)
			var out []string
			for _, link := range decode(t, body)["meta"].(map[string]any)["links"].([]any) {
				out = append(out, link.(map[string]any)["label"].(string))
			}
			return strings.Join(out, " ")
		}
		if got := labels("1"); got != "&laquo; Previous 1 2 3 4 5 6 7 8 9 10 ... 19 20 Next &raquo;" {
			t.Fatalf("page 1: %s", got)
		}
		if got := labels("10"); got != "&laquo; Previous 1 2 ... 7 8 9 10 11 12 13 ... 19 20 Next &raquo;" {
			t.Fatalf("page 10: %s", got)
		}
	})

	t.Run("WIRE-23 unique sees soft-deleted and other tenants' rows", func(t *testing.T) {
		for _, name := range []string{"Binned", "Another tenant's"} {
			seed(t, client.Context(), s)
			body := fmt.Sprintf(`{"name":%q,"code":"a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d","budget":"1","starts_on":"2026-05-01"}`, name)
			status, res := send(t, client, s, "POST", "/api/projects", []byte(body))
			if status != 422 || !strings.Contains(res, "The name has already been taken.") {
				t.Fatalf("%s: %d %s", name, status, res)
			}
		}
	})

	t.Run("WIRE-21 the date rule takes a day or an instant, and a number fails its type rule", func(t *testing.T) {
		seed(t, client.Context(), s)
		status, body := send(t, client, s, "POST", "/api/projects", []byte(`{"name":"Dates","code":"a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d","budget":1,"starts_on":"2026-05-01T22:30:00Z","kickoff_at":"2026-05-02"}`))
		data, _ := decode(t, body)["data"].(map[string]any)
		if status != 201 || data["starts_on"] != "2026-05-01" || data["kickoff_at"] != "2026-05-02T00:00:00.000000Z" {
			t.Fatalf("%d %s", status, body)
		}
		status, body = send(t, client, s, "POST", "/api/projects", []byte(`{"name":"Numbers","code":5,"budget":"x","starts_on":20260501,"daily_standup":915,"active":"true"}`))
		want := `{"message":"The code field must be a valid UUID. (and 4 more errors)","errors":{"code":["The code field must be a valid UUID."],"budget":["The budget field must be a number."],"active":["The active field must be true or false."],"starts_on":["The starts on field must be a valid date."],"daily_standup":["The daily standup field must match the format H:i:s."]}}`
		if status != 422 || sameJSON([]byte(want), []byte(body)) != nil {
			t.Fatalf("%d %s", status, body)
		}
	})

	t.Run("WIRE-19 a destroyed row then reads as missing", func(t *testing.T) {
		seed(t, client.Context(), s)
		if status, _ := send(t, client, s, "DELETE", "/api/projects/2", nil); status != 200 {
			t.Fatalf("destroy: %d", status)
		}
		if status, _ := send(t, client, s, "GET", "/api/projects/2", nil); status != 404 {
			t.Fatalf("show after destroy: %d", status)
		}
		if status, _ := send(t, client, s, "GET", "/api/projects/abc", nil); status != 404 {
			t.Fatalf("non-numeric id: %d", status)
		}
	})
}

// TestWireSeed only seeds the scenario, for the URPC smoke run against a
// served app (UDO_WIRE_SEED=1).
func TestWireSeed(t *testing.T) {
	if os.Getenv("UDO_WIRE_SEED") != "1" {
		t.Skip("UDO_WIRE_SEED is not set")
	}
	s, _ := fixtures(t)
	seed(t, newClient(t, s).Context(), s)
}

// TestWireSeedRenamed seeds the scenario after the live test's `udo migrate`
// renamed hours to effort_hours (UDO_WIRE_SEED=1).
func TestWireSeedRenamed(t *testing.T) {
	if os.Getenv("UDO_WIRE_SEED") != "1" {
		t.Skip("UDO_WIRE_SEED is not set")
	}
	renamed["hours"] = "effort_hours"
	s, _ := fixtures(t)
	seed(t, newClient(t, s).Context(), s)
}
