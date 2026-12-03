// The Project of the model-types corpus (../Project.udo.json), in RUDO.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .soft_deletes()
        .tenant(false)
        .route_key("reference")
        .reference_prefix("prj")
        .fields(|t| {
            t.string("reference").format("reference").unique();
            t.foreign_id("company_id").required().references("companies.id").cascade_on_delete();
            t.foreign_id("owner_id").required().references("users.id");
            t.foreign_id("reviewed_by").nullable().references("users.id").null_on_delete().belongs_to("reviewer");
            t.string("name").required().max(200);
            t.enumeration("status", ["draft", "live", "closed"]).required().default("draft");
            t.date("starts_on").required();
            t.date_time("due_at").nullable();
            t.decimal("budget").precision(12).scale(2).nullable();
            t.json("settings").nullable();
            t.string("access_token").length(64).hidden();
            t.text("internal_note").nullable().not_in_resource();
        })
        .append("display_name", Type::String)
        .append("renews_on", Type::Date)
        .append_nullable("estimate", Type::Decimal)
        .resource_field("can_edit", Type::Boolean)
        .resource_field("next_review_on", Value::from(Type::Date).nullable())
        .resource_field(
            "watchers",
            Value::list(Value::object(|o| {
                o.field("id", Type::Integer);
                o.field("name", Type::String);
                o.field("since_on", Type::Date);
            })),
        )
        .relationships(|r| {
            r.belongs_to_many("tags", "Tag").pivot("project_tag").pivot_columns(|t| {
                t.enumeration("role", ["lead", "member"]).default("member");
                t.date("added_on");
                t.boolean("pinned").default(false);
            }).pivot_timestamps();
            r.morph_many("notes", "Note").morph_name("notable");
        })
        .controller(Controller::auto().eager_load(["company", "owner", "reviewer", "tags"]))
}
