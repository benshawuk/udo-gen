// Parity fixture: the RUDO twin of the maximal PUDO in tests/pudo.test.ts.
// Together with the schema-derived sweep in tests/authoring/rudo.test.ts it
// proves every UDO v1 property is reachable from RUDO.
// Everything.expected.json is that PUDO's output, verbatim.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .table("everythings")
        .timestamps(false)
        .soft_deletes()
        .custom_transformer()
        .custom_request()
        .no_factory()
        .tenant("owner_id")
        .writes(Writes::Readonly)
        .route_key("code")
        .reference_prefix("evr")
        .nav(Nav::new().section("Admin").icon("boxes").order(5))
        .append("is_ready", Type::Boolean)
        .append_nullable("display_name", Type::String)
        .fields(|t| {
            t.string("title").required().min(2).max(120).label("x.fields.title")
                .widget("textarea").help("x.help").placeholder("x.ph").display_format("currency:USD")
                .backend_rules(["unique:everythings,title"]).frontend_rules(["startsWith:a"])
                .skip_frontend(["max"]);
            t.string("code").length(8).format("reference").unique().index().default("none").renamed_from("old_code");
            t.string("slug_thing").format("slug").nullable();
            t.string("secret").hidden().cast("encrypted");
            t.enumeration("status", ["draft", "live"]);
            t.decimal("price").precision(10).scale(2);
            t.foreign_id("owner_id").references("users.id").cascade_on_delete().display_field("name");

            t.unique(["title", "code"]).name("everything_title_code");
        })
        .relationships(|r| {
            r.has_many("items", "Item").foreign_key("everything_id").local_key("id");
            r.belongs_to_many("tags", "Tag").pivot("everything_tag");
            r.morph_many("comments", "Comment").morph_name("commentable");
            r.morph_to("subject", "Everything").morph_name("subjectable");
        })
        .views(|v| {
            v.form().fields(["title", "code"]).layout(Layout::TwoColumn);
            v.table()
                .column("title")
                .column(
                    col("status").label("x.status").sortable().align(Align::Right).badge().format("badge"),
                )
                .search(["title"])
                .default_sort("-title")
                .page_size(10);
            v.card().title("title").subtitle("owner.name").body(["code"]);
        })
        .controller(
            Controller::auto()
                .eager_load(["owner"])
                .scopes(["live"])
                .search(["title"])
                .default_sort("-title")
                .page_size(10)
                .owned_by("owner_id"),
        )
}
