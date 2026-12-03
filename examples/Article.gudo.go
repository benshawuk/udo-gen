//go:build udo

// Stress example for the GUDO format: the Article tour of Article.udo.json and
// Article.pudo.php, authored in Go. Most real GUDOs are a fraction of this
// size - this one is a tour.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Article(r *gudo.Resource) {
	r.Table("articles").SoftDeletes().NoTenant()

	// Sidebar/navigation hint consumed by the React scaffold.
	r.Nav().Section("Content").Icon("newspaper").Order(20)

	t := r.Fields()

	t.String("title").Required().Max(255)

	// Unique(): unique index + a backend Rule::unique ignoring the row being updated
	t.String("slug").Required().Format("slug").Max(255).Unique()

	t.LongText("body").Format("markdown").Nullable().
		// ui strings are TRANSLATION KEYS, never English
		Widget("markdown-editor").
		Help("articles.fields.body.help").
		Placeholder("articles.fields.body.placeholder").
		SkipFrontendRules("max") // drop a shared facet on one side only

	t.Text("excerpt").Nullable().Max(500).
		Label("articles.fields.summary") // override the convention-derived key

	t.Enum("status", "draft", "review", "published", "archived").Required().Default("draft")

	t.UnsignedTinyInteger("reading_minutes").Default(1).Min(1).Max(240)

	t.Decimal("rating", 5, 2).Format("percent").Nullable()

	t.Boolean("is_featured").Default(false).Index()

	t.JSON("metadata").Nullable()

	t.UUID("external_id").Format("uuid").Nullable().Unique()

	t.ForeignID("author_id").Required().
		References("users.id"). // implies belongsTo(User) + exists: rule
		CascadeOnDelete().
		DisplayField("name") // related field shown in pickers

	t.DateTime("published_at").Nullable().Index()

	// Composite indexes (single-column indexes use the field-level flags).
	t.Index("status", "published_at")
	t.Unique("author_id", "created_at").Name("articles_author_recent")

	// Only the relationships NOT implied by a foreignId.
	// belongsTo(User) is already inferred from author_id, so it is not repeated.
	rel := r.Relations()
	rel.HasOne("featuredImage", "Image").ForeignKey("article_id")
	rel.HasMany("revisions", "Revision")
	rel.BelongsToMany("tags", "Tag").Pivot("article_tag")
	rel.MorphMany("comments", "Comment").MorphName("commentable")
	// morphTo is the child side of a morphMany and lives on Comment, not here.

	r.Controller(gudo.AutoController().
		EagerLoad("author", "tags").
		Scopes("published").
		Search("title", "body").
		DefaultSort("-published_at").
		PageSize(25))

	// Views: only when overriding the default "all fields, declared order".
	v := r.Views()
	v.Form().
		Fields("title", "slug", "status", "body", "excerpt", "published_at").
		Layout(gudo.TwoColumn)
	v.Table().
		Columns(
			gudo.Col("title").Sortable(),
			gudo.Col("author.name"), // dotted path = relation
			gudo.Col("status").Badge(),
			gudo.Col("rating").Align(gudo.AlignRight).Format("percent"),
		).
		Search("title", "body").
		DefaultSort("-published_at").
		PageSize(25)
	v.Card().Title("title").Subtitle("author.name").Body("excerpt", "status")
}
