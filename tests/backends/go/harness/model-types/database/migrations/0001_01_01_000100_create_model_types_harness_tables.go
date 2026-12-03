package migrations

import (
	"context"

	"go.laravel.com/schema"
)

// createModelTypesHarnessTables gives the skeleton's users table the column
// the type-only User describes and udo-gen does not own. The project_tag
// pivot is udo-gen's own migration.
func createModelTypesHarnessTables(ctx context.Context) error {
	return schema.Alter(ctx, "users", func(table *schema.Blueprint) {
		table.Timestamp("last_seen_at").Nullable()
	})
}
