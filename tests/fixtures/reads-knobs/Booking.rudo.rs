// RUDO twin of Booking.udo.json.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .timestamps(false)
        .controller(Controller::auto().scopes(["upcoming"]).search(["title"]).default_sort("title").owned_by("owner_id").unpaginated())
        .fields(|t| {
            t.string("title").required().max(120);
            t.foreign_id("owner_id").nullable().references("users.id");
            t.date_time("starts_at").nullable();
            t.date("starts_on").nullable();
            t.time("reminder_at").nullable();
            t.foreign_id("berth_id").nullable().references("berths.id");
            t.foreign_id("supplier_id").nullable().references("suppliers.id");

            t.exclusive(["starts_at", "starts_on"]).required();
            t.exclusive(["berth_id", "supplier_id"]);
        })
}
