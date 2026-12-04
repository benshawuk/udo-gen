//go:build udo

// Maximal GUDO fixture: every property of the UDO v1 schema at once. Its PUDO
// twin is Everything.pudo.php; both must print Everything.expected.json.

package fixtures

import "github.com/benshawuk/udo-gen/go/gudo"

func Everything(r *gudo.Resource) {
	r.Table("everythings").
		Timestamps(false).
		SoftDeletes().
		CustomTransformer().
		CustomRequest().
		NoFactory().
		Tenant("owner_id").
		Writes(gudo.WritesReadonly).
		RouteKey("code").
		ReferencePrefix("evr")
	r.Nav().Section("Admin").Icon("boxes").Order(5)
	r.Append("is_ready", gudo.TypeBoolean)
	r.Append("display_name", gudo.TypeString).Nullable()
	r.Append("tier", gudo.TypeString).Values("a", "b").NotInResource()
	r.ResourceField("can_edit", gudo.TypeBoolean)
	r.ResourceField("scores", gudo.ListOf(gudo.ObjectOf(func(o *gudo.ValueFields) {
		o.Field("label", gudo.TypeString)
		o.Field("value", gudo.TypeDecimal).Nullable()
	}))).Nullable()
	r.ResourceField("grade", gudo.TypeInteger).Values(1, 2)

	t := r.Fields()
	t.String("title").Required().Min(2).Max(120).Label("x.fields.title").
		Widget("textarea").Help("x.help").Placeholder("x.ph").DisplayFormat("currency:USD").
		BackendRules("unique:everythings,title").FrontendRules("startsWith:a").
		SkipBackendRules("min").SkipFrontendRules("max")
	t.String("code", 8).Format("reference").Unique().Index().Default("none").RenamedFrom("old_code")
	t.String("slug_thing").Format("slug").Nullable().NotInResource()
	t.String("alt_slug").Nullable()
	t.String("secret").Hidden().Cast("encrypted")
	t.Enum("status", "draft", "live")
	t.Integer("level").Values(1, 2, 3).Default(nil)
	t.Double("ratio").Min(0.5).Max(99.75).Default(1.25)
	t.Boolean("active").Default(false)
	t.Decimal("price", 10, 2)
	t.ForeignID("owner_id").References("users.id").CascadeOnDelete().DisplayField("name").BelongsTo("holder")

	t.Unique("title", "code").Name("everything_title_code")
	t.Exclusive("slug_thing", "alt_slug").Required()
	t.Index("status", "level")

	rel := r.Relations()
	rel.HasOne("profile", "Profile")
	rel.HasMany("items", "Item").ForeignKey("everything_id").LocalKey("id")
	rel.BelongsToMany("tags", "Tag").Pivot("everything_tag")
	rel.MorphMany("comments", "Comment").MorphName("commentable")
	rel.MorphTo("subject", "Everything").MorphName("subjectable").Models("Everything", "Item")

	v := r.Views()
	v.Form().Fields("title", "code").Layout(gudo.TwoColumn)
	v.Table().
		Columns(
			gudo.Col("title"),
			gudo.Col("status").Label("x.status").Sortable().Align(gudo.AlignRight).Badge().Format("badge"),
		).
		Search("title").
		DefaultSort("-title").
		PageSize(10)
	v.Card().Title("title").Subtitle("owner.name").Body("code")

	r.Controller(gudo.AutoController().
		EagerLoad("owner").
		Scopes("live").
		Search("title").
		DefaultSort("-title").
		PageSize(10).
		OwnedBy("owner_id"))
}
