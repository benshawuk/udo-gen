package feature_test

// Live regressions for the laravel-go review fixes, run with the wire
// scenario seeded (user 7 signed in, tenant 3 current) plus rows of the
// harness's Squad, Member and Badge UDOs (tests/backends/go/harness/udo).

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"

	"go.laravel.com/db"

	"app/database/factories"
	"app/udogen"
)

const badges = "badges_awarded_for_truly_exceptional_contributions_to_squad"

func insert(t *testing.T, ctx context.Context, table string, rows ...db.Values) {
	t.Helper()
	for _, row := range rows {
		if err := db.Table(table).Insert(ctx, row); err != nil {
			t.Fatalf("insert into %s: %v", table, err)
		}
	}
	// Rows inserted with their ids leave PostgreSQL's sequence behind.
	if _, keyed := rows[0]["id"]; keyed && db.From(ctx).Dialect() == db.Postgres {
		if _, err := db.Exec(ctx, "select setval(pg_get_serial_sequence('"+table+"', 'id'), (select max(id) from "+table+"))"); err != nil {
			t.Fatal(err)
		}
	}
}

func empty(t *testing.T, ctx context.Context, tables ...string) {
	t.Helper()
	for _, table := range tables {
		if _, err := db.Exec(ctx, "delete from "+table); err != nil {
			t.Fatalf("emptying %s: %v", table, err)
		}
	}
}

func answer(t *testing.T, status int, res string, want int) map[string]any {
	t.Helper()
	if status != want {
		t.Fatalf("status: want %d, got %d: %s", want, status, res)
	}

	return decode(t, res)
}

func TestUdoReviewFixes(t *testing.T) {
	s, _ := fixtures(t)
	client := newClient(t, s)
	ctx := client.Context()
	const stamp = "2026-01-02 03:04:05"

	reset := func(t *testing.T) {
		t.Helper()
		seed(t, ctx, s)
		empty(t, ctx, "badge_squad", "members", "orders", "squads", badges)
	}

	t.Run("finding 1: a NULL created_at and updated_at read as null on index and show", func(t *testing.T) {
		seed(t, ctx, s, map[string]any{
			"id": int64(90), "organisation_id": int64(3), "owner_id": int64(7), "name": "Raw row",
			"code": "00000000-0000-4000-8000-000000000090", "budget": "1", "starts_on": "2099-01-01",
		})
		status, res := send(t, client, s, "GET", "/api/projects/90", nil)
		data := answer(t, status, res, 200)["data"].(map[string]any)
		if data["created_at"] != nil || data["updated_at"] != nil {
			t.Fatalf("want null timestamps: %s", res)
		}
		if status, res := send(t, client, s, "GET", "/api/projects", nil); status != 200 || !strings.Contains(res, `"created_at":null`) {
			t.Fatalf("index: %d %s", status, res)
		}
	})

	t.Run("finding 7 and WIRE-10: a non-null related hand-written model encodes as WIRE 5.3 says, and its hidden rows stay hidden", func(t *testing.T) {
		reset(t)
		insert(t, ctx, "clients",
			db.Values{"id": int64(20), "organisation_id": int64(3), "created_at": stamp + ".12345", "updated_at": nil},
			db.Values{"id": int64(21), "organisation_id": int64(3), "created_at": stamp, "deleted_at": stamp},
			db.Values{"id": int64(22), "organisation_id": int64(4), "created_at": stamp},
		)
		for id, want := range map[int64]string{
			20: `{"id":20,"organisation_id":3,"created_at":"2026-01-02T03:04:05.123450Z","updated_at":null,"deleted_at":null}`,
			21: `null`,
			22: `null`,
		} {
			if _, err := db.Table("projects").Where("id", "=", 1).Update(ctx, db.Values{"client_id": id}); err != nil {
				t.Fatal(err)
			}
			_, res := send(t, client, s, "GET", "/api/projects/1", nil)
			got := res[strings.Index(res, `"client":`)+len(`"client":`) : len(res)-2]
			if err := sameJSON([]byte(want), []byte(got)); err != nil {
				t.Fatalf("client %d: %v\n%s", id, err, res)
			}
		}
	})

	t.Run("finding 7: the skeleton User, a time.Time created_at, encodes with six digits", func(t *testing.T) {
		reset(t)
		if _, err := db.Table("users").Where("id", "=", 7).Update(ctx, db.Values{"created_at": stamp + ".46763", "updated_at": stamp}); err != nil {
			t.Fatal(err)
		}
		insert(t, ctx, "orders", db.Values{
			"id": int64(1), "reference": "R-1", "customer_id": int64(7), "status": "paid",
			"subtotal": "1", "tax": "0", "total": "1", "created_at": stamp, "updated_at": stamp,
		})
		status, res := send(t, client, s, "GET", "/api/orders/1", nil)
		customer := answer(t, status, res, 200)["data"].(map[string]any)["customer"].(map[string]any)
		if customer["created_at"] != "2026-01-02T03:04:05.467630Z" || customer["password"] != nil {
			t.Fatalf("customer: %s", res)
		}
	})

	t.Run("finding 2: eager loads leave out soft-deleted and other tenants' rows, with the pivot on belongsToMany", func(t *testing.T) {
		reset(t)
		insert(t, ctx, "squads",
			db.Values{"id": int64(1), "organisation_id": int64(3), "name": "Alpha", "created_at": stamp, "updated_at": stamp},
			db.Values{"id": int64(2), "organisation_id": int64(3), "name": "Gone", "created_at": stamp, "updated_at": stamp, "deleted_at": stamp},
		)
		insert(t, ctx, "members",
			db.Values{"id": int64(1), "organisation_id": int64(3), "squad_id": int64(1), "name": "Kept", "created_at": stamp},
			db.Values{"id": int64(2), "organisation_id": int64(3), "squad_id": int64(1), "name": "Binned", "created_at": stamp, "deleted_at": stamp},
			db.Values{"id": int64(3), "organisation_id": int64(4), "squad_id": int64(1), "name": "Elsewhere", "created_at": stamp},
			db.Values{"id": int64(4), "organisation_id": int64(3), "squad_id": int64(2), "name": "Orphan", "created_at": stamp},
		)
		insert(t, ctx, badges,
			db.Values{"id": int64(1), "name": "Shown", "created_at": stamp},
			db.Values{"id": int64(2), "name": "Revoked", "created_at": stamp, "deleted_at": stamp},
		)
		insert(t, ctx, "badge_squad", db.Values{"squad_id": int64(1), "badge_id": int64(1)}, db.Values{"squad_id": int64(1), "badge_id": int64(2)})

		status, res := send(t, client, s, "GET", "/api/squads/1", nil)
		data := answer(t, status, res, 200)["data"].(map[string]any)
		members := data["members"].([]any)
		if len(members) != 1 || members[0].(map[string]any)["name"] != "Kept" {
			t.Fatalf("members: %s", res)
		}
		list := data["badges"].([]any)
		if len(list) != 1 {
			t.Fatalf("badges: %s", res)
		}
		pivot, _ := list[0].(map[string]any)["pivot"].(map[string]any)
		if list[0].(map[string]any)["name"] != "Shown" || pivot["squad_id"] != float64(1) || pivot["badge_id"] != float64(1) {
			t.Fatalf("badge and pivot: %s", res)
		}
		if status, res := send(t, client, s, "GET", "/api/squads", nil); status != 200 || strings.Contains(res, "Binned") || strings.Contains(res, "Revoked") {
			t.Fatalf("index: %d %s", status, res)
		}

		status, res = send(t, client, s, "GET", "/api/members/4", nil)
		if squad := answer(t, status, res, 200)["data"].(map[string]any)["squad"]; squad != nil {
			t.Fatalf("a soft-deleted parent loads as null: %s", res)
		}
		status, res = send(t, client, s, "POST", "/api/members", []byte(`{"name":"New","squad_id":2}`))
		if status != 422 || !strings.Contains(res, "The selected squad id is invalid.") {
			t.Fatalf("a soft-deleted parent fails exists: %d %s", status, res)
		}
		if status, res := send(t, client, s, "POST", "/api/members", []byte(`{"name":"New","squad_id":1}`)); status != 201 {
			t.Fatalf("a live parent passes: %d %s", status, res)
		}
	})

	t.Run("findings 4 and 8: an omitted TEXT default is stored, and a bad uuid on a unique column is a 422", func(t *testing.T) {
		reset(t)
		status, res := send(t, client, s, "POST", "/api/squads", []byte(`{"name":"Defaults"}`))
		if data := answer(t, status, res, 201)["data"].(map[string]any); data["motto"] != "none" {
			t.Fatalf("motto: %s", res)
		}
		status, res = send(t, client, s, "POST", "/api/squads", []byte(`{"name":"Bad","code":"not-a-uuid"}`))
		if status != 422 || !strings.Contains(res, "The code field must be a valid UUID.") {
			t.Fatalf("%d %s", status, res)
		}
	})

	t.Run("finding 18: a hashed column stores a bcrypt hash and an encrypted one ciphertext", func(t *testing.T) {
		reset(t)
		status, res := send(t, client, s, "POST", "/api/squads", []byte(`{"name":"Secret","passcode":"hunter2","secret":"the plans"}`))
		data := answer(t, status, res, 201)["data"].(map[string]any)
		if _, ok := data["passcode"]; ok || data["secret"] != "the plans" {
			t.Fatalf("store: %s", res)
		}
		id := int64(data["id"].(float64))
		raw := func() (string, string) {
			row, err := db.Table("squads").Select("passcode", "secret").Where("id", "=", id).First[struct {
				Passcode string `db:"passcode"`
				Secret   string `db:"secret"`
			}](ctx)
			if err != nil {
				t.Fatalf("raw read: %v", err)
			}

			return row.Passcode, row.Secret
		}
		passcode, secret := raw()
		if !strings.HasPrefix(passcode, "$2y$") || strings.Contains(passcode, "hunter2") || secret == "" || strings.Contains(secret, "the plans") {
			t.Fatalf("raw columns hold plain text: passcode %q, secret %q", passcode, secret)
		}
		status, res = send(t, client, s, "PATCH", fmt.Sprintf("/api/squads/%d", id), []byte(`{"passcode":"letmein","secret":"new plans"}`))
		if data := answer(t, status, res, 200)["data"].(map[string]any); data["secret"] != "new plans" {
			t.Fatalf("update: %s", res)
		}
		changed, again := raw()
		if changed == passcode || !strings.HasPrefix(changed, "$2y$") || again == secret || strings.Contains(again, "new plans") {
			t.Fatalf("raw columns after update: passcode %q, secret %q", changed, again)
		}
		status, res = send(t, client, s, "GET", fmt.Sprintf("/api/squads/%d", id), nil)
		if data := answer(t, status, res, 200)["data"].(map[string]any); data["secret"] != "new plans" {
			t.Fatalf("show decrypts: %s", res)
		}
	})
}

// TestUdoExclusiveFactory creates Bookings through the generated factory
// (review I3 and M4): the first column of each exclusive group is filled, a
// nullable foreign key through its parent's factory, and the others are left
// empty, so every row keeps its groups' rules.
func TestUdoExclusiveFactory(t *testing.T) {
	s, _ := fixtures(t)
	client := newClient(t, s)
	ctx := client.Context()
	seed(t, ctx, s)
	empty(t, ctx, "bookings")
	if _, err := factories.Booking.CreateMany(ctx, 3); err != nil {
		t.Fatalf("factory: %v", err)
	}
	total, err := db.Table("bookings").Count(ctx)
	if err != nil || total != 3 {
		t.Fatalf("want 3 bookings, got %d (%v)", total, err)
	}
	broken, err := db.Table("bookings").
		WhereRaw("starts_at is null or starts_on is not null or berth_id is null or supplier_id is not null").
		Count(ctx)
	if err != nil || broken != 0 {
		t.Fatalf("%d bookings break an exclusive group (%v)", broken, err)
	}
}

// processLogs holds every slog line of the test process. The unwritten-scope
// warning is once per process, so a test that captured only its own lines
// would see none if an earlier test had already listed the same resource.
var processLogs lockedBuffer

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	return b.buf.Write(p)
}

func (b *lockedBuffer) count(lineHas ...string) int {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := 0
	for _, line := range strings.Split(b.buf.String(), "\n") {
		all := true
		for _, part := range lineHas {
			all = all && strings.Contains(line, part)
		}
		if all {
			n++
		}
	}

	return n
}

func init() {
	slog.SetDefault(slog.New(slog.NewTextHandler(io.MultiWriter(os.Stderr, &processLogs), nil)))
}

// TestUdoUnwrittenScope lists Bookings, whose model extension predates the
// UDO's upcoming scope (review I1): the index keeps every row, and logs once
// per process, however many requests and whichever test listed them first,
// that the scope is not written.
func TestUdoUnwrittenScope(t *testing.T) {
	s, _ := fixtures(t)
	client := newClient(t, s)
	ctx := client.Context()
	seed(t, ctx, s)
	empty(t, ctx, "bookings")
	insert(t, ctx, "bookings",
		db.Values{"title": "Early", "owner_id": 7, "starts_on": "2026-03-01"},
		db.Values{"title": "Late", "owner_id": 7, "starts_on": "2026-03-02"},
	)
	for range 2 {
		status, res := send(t, client, s, "GET", "/api/bookings", nil)
		if data, _ := answer(t, status, res, 200)["data"].([]any); len(data) != 2 {
			t.Fatalf("want both bookings: %s", res)
		}
	}
	if n := processLogs.count("a named scope is not written", "scope=upcoming"); n != 1 {
		t.Fatalf("want one warning for the upcoming scope in the process, got %d", n)
	}
}

// TestUdoFilledTrimsAsPHP reads a string as PHP's trim() does (review 3 M3):
// only ASCII whitespace and NUL are blank, so a stored no-break space holds a
// value, as on laravel, whether a plain column or inside a json one.
func TestUdoFilledTrimsAsPHP(t *testing.T) {
	for _, blank := range []string{"", " \t\n\r\x00\x0B"} {
		if udogen.Filled(blank) || udogen.Filled(&blank) {
			t.Fatalf("%q should be blank", blank)
		}
	}
	nbsp := "\u00a0"
	if !udogen.Filled(nbsp) || !udogen.Kept(nil, &nbsp) || !udogen.Kept(nil, udogen.JSON(`"\u00a0"`)) {
		t.Fatal("a no-break space should be filled, as PHP's trim() leaves it")
	}
}
