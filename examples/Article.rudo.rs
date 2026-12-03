// RUDO mirror of Article.udo.json and Article.pudo.php: a tour of every part
// of the v1 syntax. Most real RUDO files are a fraction of this size.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .table("articles")
        .soft_deletes()
        .tenant(false)
        // Sidebar/navigation hint consumed by the React scaffold.
        .nav(Nav::new().section("Content").icon("newspaper").order(20))
        .fields(|t| {
            t.string("title").required().max(255);

            // unique(): unique index + a backend Rule::unique ignoring the row being updated
            t.string("slug").required().format("slug").max(255).unique();

            t.long_text("body").format("markdown").nullable()
                // ui strings are TRANSLATION KEYS, never English
                .widget("markdown-editor")
                .help("articles.fields.body.help")
                .placeholder("articles.fields.body.placeholder")
                .skip_frontend(["max"]); // drop a shared facet on one side only

            t.text("excerpt").nullable().max(500)
                .label("articles.fields.summary"); // override the convention-derived key

            t.enumeration("status", ["draft", "review", "published", "archived"])
                .required().default("draft");

            t.unsigned_tiny_integer("reading_minutes").default(1).min(1).max(240);

            t.decimal("rating").precision(5).scale(2).format("percent").nullable();

            t.boolean("is_featured").default(false).index();

            t.json("metadata").nullable();

            t.uuid("external_id").format("uuid").nullable().unique();

            t.foreign_id("author_id").required()
                .references("users.id") // implies belongsTo(User) + exists: rule
                .cascade_on_delete()
                .display_field("name"); // related field shown in pickers

            t.date_time("published_at").nullable().index();

            // Composite indexes (single-column indexes use the field-level flags).
            t.index(["status", "published_at"]);
            t.unique(["author_id", "created_at"]).name("articles_author_recent");
        })
        // Only the relationships NOT implied by a foreign id.
        // belongsTo(User) is already inferred from author_id, so it is not repeated.
        .relationships(|r| {
            r.has_one("featuredImage", "Image").foreign_key("article_id");
            r.has_many("revisions", "Revision");
            r.belongs_to_many("tags", "Tag").pivot("article_tag");
            r.morph_many("comments", "Comment").morph_name("commentable");
            // morphTo is the child side of a morphMany and lives on Comment, not here.
        })
        .controller(
            Controller::auto()
                .eager_load(["author", "tags"])
                .scopes(["published"])
                .search(["title", "body"])
                .default_sort("-published_at")
                .page_size(25),
        )
        // Views: only when overriding the default "all fields, declared order".
        .views(|v| {
            v.form()
                .fields(["title", "slug", "status", "body", "excerpt", "published_at"])
                .layout(Layout::TwoColumn);

            v.table()
                .column(col("title").sortable())
                .column("author.name") // dotted path = relation
                .column(col("status").badge())
                .column(col("rating").align(Align::Right).format("percent"))
                .search(["title", "body"])
                .default_sort("-published_at")
                .page_size(25);

            v.card()
                .title("title")
                .subtitle("author.name")
                .body(["excerpt", "status"]);
        })
}
