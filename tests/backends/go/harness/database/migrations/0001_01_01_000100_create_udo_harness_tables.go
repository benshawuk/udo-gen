package migrations

import (
	"context"

	"go.laravel.com/schema"
)

// createUdoHarnessTables makes the parent tables the wire scenario and the
// corpus UDOs refer to but do not declare.
func createUdoHarnessTables(ctx context.Context) error {
	if err := schema.Create(ctx, "organisations", func(table *schema.Blueprint) {
		table.ID()
		table.String("name").Nullable()
	}); err != nil {
		return err
	}
	if err := schema.Create(ctx, "clients", func(table *schema.Blueprint) {
		table.ID()
		table.ForeignID("organisation_id").References("organisations")
	}); err != nil {
		return err
	}

	return schema.Create(ctx, "posts", func(table *schema.Blueprint) {
		table.ID()
	})
}
