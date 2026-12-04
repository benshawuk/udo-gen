// The Member of the pivot-write wire fixture (../Member.udo.json), in RUDO.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .tenant(false)
        .route_key("reference")
        .reference_prefix("mem")
        .fields(|t| {
            t.string("reference").format("reference").unique().max(40);
            t.string("name").required().max(100);
        })
        .relationships(|r| {
            r.belongs_to_many("follows", "Member")
                .pivot("member_follows")
                .pivot_keys("follower_id", "followed_id")
                .pivot_columns(|t| {
                    t.boolean("muted").default(false);
                })
                .sync_via(["endpoint"]);
        })
        .controller(Controller::auto().eager_load(["follows"]))
}
