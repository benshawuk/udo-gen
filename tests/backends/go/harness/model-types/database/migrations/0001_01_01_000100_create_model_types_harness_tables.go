package migrations

import (
	"context"

	"go.laravel.com/schema"
)

// createModelTypesHarnessTables gives the skeleton's users table the column
// the type-only User describes and udo-gen does not own, and makes the
// project_tag pivot the generated Project and Tag relate through.
func createModelTypesHarnessTables(ctx context.Context) error {
	if err := schema.Alter(ctx, "users", func(table *schema.Blueprint) {
		table.Timestamp("last_seen_at").Nullable()
	}); err != nil {
		return err
	}

	return schema.Create(ctx, "project_tag", func(table *schema.Blueprint) {
		table.ForeignID("project_id")
		table.ForeignID("tag_id")
	})
}
