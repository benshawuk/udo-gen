package feature

import (
	"context"
	"os"
	"testing"
	"time"

	"go.laravel.com/db"
	"go.laravel.com/laraveltest"
	"go.laravel.com/schema"

	"app/bootstrap"
)

// TestModelTypesSeed seeds the model-types contract scenario
// (docs/specs/model-types.md section 11) when UDO_MT_SEED=1: two users, a
// company, two tags and two projects, one with a null reviewer and due_at
// and two tags, one reviewed, with a due instant and one tag.
func TestModelTypesSeed(t *testing.T) {
	if os.Getenv("UDO_MT_SEED") != "1" {
		t.Skip("UDO_MT_SEED is not set")
	}
	client := laraveltest.New(t, bootstrap.Options(), laraveltest.Env(map[string]string{
		"APP_ENV":           "testing",
		"APP_DEBUG":         "false",
		"CACHE_STORE":       "memory",
		"SESSION_DRIVER":    "memory",
		"QUEUE_CONNECTION":  "sync",
		"OTEL_SDK_DISABLED": "true",
	}))
	ctx := client.Context()
	pg := db.From(ctx).Dialect() == db.Postgres
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	due := time.Date(2026, 6, 30, 16, 0, 0, 0, time.UTC)
	tables := []string{"project_tag", "projects", "tags", "companies", "users"}
	err := schema.WithoutForeignKeyConstraints(ctx, func(ctx context.Context) error {
		for _, table := range tables {
			sql := "truncate table " + table
			if pg {
				sql += " restart identity cascade"
			}
			if _, err := db.Exec(ctx, sql); err != nil {
				return err
			}
		}
		rows := []struct {
			table  string
			values db.Values
		}{
			{"users", db.Values{"id": 1, "name": "Ada Example", "email": "ada@example.test", "email_verified_at": at, "password": "x", "created_at": at, "updated_at": at}},
			{"users", db.Values{"id": 2, "name": "Grace Example", "email": "grace@example.test", "password": "x", "last_seen_at": at, "created_at": at, "updated_at": at}},
			{"companies", db.Values{"id": 1, "code": "acme", "name": "Acme Ltd", "founded_on": "1999-04-01", "created_at": at, "updated_at": at}},
			{"tags", db.Values{"id": 1, "name": "survey", "colour": "green", "created_at": at, "updated_at": at}},
			{"tags", db.Values{"id": 2, "name": "urgent", "created_at": at, "updated_at": at}},
			{"projects", db.Values{
				"id": 1, "reference": "prj-2026-0001", "company_id": 1, "owner_id": 1, "name": "Bridge survey",
				"status": "live", "starts_on": "2026-03-01", "budget": "1200.50",
				"settings": `{"layers":{"empty":{}},"tags":[]}`, "access_token": "secret-token",
				"internal_note": "Keep the survey notes short.", "created_at": at, "updated_at": at,
			}},
			{"projects", db.Values{
				"id": 2, "reference": "prj-2026-0002", "company_id": 1, "owner_id": 2, "reviewed_by": 1,
				"name": "Tunnel review", "status": "closed", "starts_on": "2026-02-01", "due_at": due,
				"access_token": "secret-token", "created_at": at, "updated_at": at,
			}},
			// The pivot columns the Project UDO declares, and its timestamps.
			{"project_tag", db.Values{"project_id": 1, "tag_id": 1, "role": "lead", "added_on": "2026-03-01", "pinned": true, "created_at": at, "updated_at": at}},
			{"project_tag", db.Values{"project_id": 1, "tag_id": 2, "role": "member", "added_on": "2026-03-02", "pinned": false, "created_at": at, "updated_at": at}},
			{"project_tag", db.Values{"project_id": 2, "tag_id": 2, "role": "member", "added_on": "2026-02-01", "pinned": false, "created_at": at, "updated_at": at}},
		}
		for _, row := range rows {
			if err := db.Table(row.table).Insert(ctx, row.values); err != nil {
				return err
			}
		}
		if pg {
			for _, table := range tables[1:] {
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
