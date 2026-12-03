//go:build udo

// GUDO mirror of Product.udo.json and Product.pudo.php: the same resource
// authored in Go. All three produce an identical UDO v1 document; pick
// whichever format your team prefers and feed it to `udo gen`.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Product(r *gudo.Resource) {
	r.Table("products").SoftDeletes()

	t := r.Fields()

	t.String("title").Required().Max(255)

	t.String("slug").Required().Format("slug").Max(255).Unique()

	t.Text("description").Format("richText").Nullable()

	t.Decimal("price", 10, 2).Format("currency").Required().Min(0)

	t.Enum("status", "draft", "published", "archived").Required().Default("draft")

	t.ForeignID("category_id").Required().
		References("categories.id").CascadeOnDelete().
		DisplayField("name")

	t.UnsignedInteger("stock_count").Default(0)

	t.DateTime("published_at").Nullable().Index()

	t.Index("status", "published_at")

	rel := r.Relations()
	rel.BelongsToMany("tags", "Tag").Pivot("product_tag")
	rel.HasMany("reviews", "Review")

	r.Controller(gudo.AutoController().
		EagerLoad("category").
		DefaultSort("-created_at").
		PageSize(50))
}
