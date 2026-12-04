//go:build udo

// The Author of the pivot-write wire fixture (../Author.udo.json), in GUDO.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Author(r *gudo.Resource) {
	r.NoTenant().RouteKey("reference").ReferencePrefix("aut")

	t := r.Fields()
	t.String("reference").Format("reference").Unique().Max(40)
	t.String("name").Required().Max(100)

	rel := r.Relations()
	rel.BelongsToMany("follows", "Author").Pivot("author_follows").PivotKeys("follower_id", "followed_id").
		PivotColumns(func(t *gudo.Blueprint) {
			t.Boolean("muted").Default(false)
		}).SyncVia("endpoint")
	rel.BelongsToMany("notes", "Note").Pivot("author_note").SyncVia("endpoint")

	r.Controller(gudo.AutoController().EagerLoad("follows"))
}
