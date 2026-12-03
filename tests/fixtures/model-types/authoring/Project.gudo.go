//go:build udo

// The Project of the model-types corpus (../Project.udo.json), in GUDO.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Project(r *gudo.Resource) {
	r.SoftDeletes().NoTenant().RouteKey("reference").ReferencePrefix("prj")

	t := r.Fields()
	t.String("reference").Format("reference").Unique()
	t.ForeignID("company_id").Required().References("companies.id").CascadeOnDelete()
	t.ForeignID("owner_id").Required().References("users.id")
	t.ForeignID("reviewed_by").Nullable().References("users.id").NullOnDelete().BelongsTo("reviewer")
	t.String("name").Required().Max(200)
	t.Enum("status", "draft", "live", "closed").Required().Default("draft")
	t.Date("starts_on").Required()
	t.DateTime("due_at").Nullable()
	t.Decimal("budget", 12, 2).Nullable()
	t.JSON("settings").Nullable()
	t.String("access_token").Length(64).Hidden()
	t.Text("internal_note").Nullable().NotInResource()

	r.Append("display_name", gudo.TypeString)
	r.Append("renews_on", gudo.TypeDate)
	r.Append("estimate", gudo.TypeDecimal).Nullable()

	r.ResourceField("can_edit", gudo.TypeBoolean)
	r.ResourceField("next_review_on", gudo.TypeDate).Nullable()
	r.ResourceField("watchers", gudo.ListOf(gudo.ObjectOf(func(o *gudo.ValueFields) {
		o.Field("id", gudo.TypeInteger)
		o.Field("name", gudo.TypeString)
		o.Field("since_on", gudo.TypeDate)
	})))

	rel := r.Relations()
	rel.BelongsToMany("tags", "Tag").Pivot("project_tag").PivotColumns(func(t *gudo.Blueprint) {
		t.Enum("role", "lead", "member").Default("member")
		t.Date("added_on")
		t.Boolean("pinned").Default(false)
	}).PivotTimestamps()
	rel.MorphMany("notes", "Note").MorphName("notable")

	r.Controller(gudo.AutoController().EagerLoad("company", "owner", "reviewer", "tags"))
}
