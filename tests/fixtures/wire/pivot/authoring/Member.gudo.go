//go:build udo

// The Member of the pivot-write wire fixture (../Member.udo.json), in GUDO.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Member(r *gudo.Resource) {
	r.NoTenant().RouteKey("reference").ReferencePrefix("mem")

	t := r.Fields()
	t.String("reference").Format("reference").Unique().Max(40)
	t.String("name").Required().Max(100)

	rel := r.Relations()
	rel.BelongsToMany("follows", "Member").Pivot("member_follows").PivotKeys("follower_id", "followed_id").
		PivotColumns(func(t *gudo.Blueprint) {
			t.Boolean("muted").Default(false)
		}).SyncVia("endpoint")

	r.Controller(gudo.AutoController().EagerLoad("follows"))
}
