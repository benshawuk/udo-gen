// The type-only User of the model-types corpus (../User.udo.json), in RUDO.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .type_only()
        .fields(|t| {
            t.string("name");
            t.string("email").nullable();
            t.timestamp("email_verified_at").nullable();
            t.string("password").hidden();
            t.timestamp("last_seen_at").nullable().not_in_resource();
        })
        .append_nullable("avatar_url", Type::String)
        .resource_field("is_admin", Type::Boolean)
        .resource_field("roles", Value::list(Type::String))
        .resource_field("plan", Value::enumeration(["free", "team"]).nullable())
}
