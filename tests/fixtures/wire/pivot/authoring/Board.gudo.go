//go:build udo

// The Board of the pivot-write wire fixture (../Board.udo.json), in GUDO.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Board(r *gudo.Resource) {
	r.RouteKey("reference")

	t := r.Fields()
	t.ForeignID("organisation_id").Required().References("organisations.id").NoBelongsTo()
	t.String("reference").Format("reference").Unique().Max(40)
	t.String("name").Required().Max(100)

	rel := r.Relations()
	rel.BelongsToMany("labels", "Label").Pivot("board_label").PivotColumns(func(t *gudo.Blueprint) {
		t.UnsignedInteger("position").Required().Max(99)
		t.String("note").Nullable().Max(20)
		t.Date("pinned_on").Nullable()
	}).PivotTimestamps().SyncVia("payload", "endpoint")
	rel.BelongsToMany("authors", "Author").Pivot("board_author").SyncVia("payload")
	rel.BelongsToMany("notes", "Note").Pivot("board_note").SyncVia("payload", "endpoint")

	r.Controller(gudo.AutoController().EagerLoad("labels", "authors", "notes"))
}
