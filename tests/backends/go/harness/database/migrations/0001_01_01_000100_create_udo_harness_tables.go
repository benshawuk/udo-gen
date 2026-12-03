package migrations

import (
	"context"

	"go.laravel.com/schema"
)

// createUdoHarnessTables makes the parent tables the wire scenario and the
// corpus UDOs refer to but do not declare, and the review-fix squads' pivot.
// An organisation's code starts the references its matters are issued.
func createUdoHarnessTables(ctx context.Context) error {
	if err := schema.Create(ctx, "organisations", func(table *schema.Blueprint) {
		table.ID()
		table.String("name").Nullable()
		table.String("code").Nullable()
	}); err != nil {
		return err
	}
	if err := schema.Create(ctx, "clients", func(table *schema.Blueprint) {
		table.ID()
		table.ForeignID("organisation_id").References("organisations")
		table.Timestamps()
		table.SoftDeletes()
	}); err != nil {
		return err
	}
	if err := schema.Create(ctx, "badge_squad", func(table *schema.Blueprint) {
		table.ForeignID("squad_id")
		table.ForeignID("badge_id")
	}); err != nil {
		return err
	}

	return schema.Create(ctx, "posts", func(table *schema.Blueprint) {
		table.ID()
	})
}
