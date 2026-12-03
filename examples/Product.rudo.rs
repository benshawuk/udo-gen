// RUDO mirror of Product.udo.json and Product.pudo.php: the same resource
// authored in Rust. All three produce an identical UDO v1 document.
//
// In a Laravel Rust app this file lives at udo/Product.rudo.rs, outside src/,
// so it is never compiled into the app. `udo` evaluates it on its own.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .table("products")
        .soft_deletes()
        .fields(|t| {
            t.string("title").required().max(255);

            t.string("slug").required().format("slug").max(255).unique();

            t.text("description").format("richText").nullable();

            t.decimal("price").precision(10).scale(2)
                .format("currency").required().min(0);

            t.enumeration("status", ["draft", "published", "archived"])
                .required().default("draft");

            t.foreign_id("category_id").required()
                .references("categories.id").cascade_on_delete()
                .display_field("name");

            t.unsigned_integer("stock_count").default(0);

            t.date_time("published_at").nullable().index();

            t.index(["status", "published_at"]);
        })
        .relationships(|r| {
            r.belongs_to_many("tags", "Tag").pivot("product_tag");
            r.has_many("reviews", "Review");
        })
        .controller(
            Controller::auto()
                .eager_load(["category"])
                .default_sort("-created_at")
                .page_size(50),
        )
}
