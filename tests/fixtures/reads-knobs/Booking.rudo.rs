// RUDO twin of Booking.udo.json.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .timestamps(false)
        .controller(Controller::auto().search(["title"]).default_sort("title").unpaginated())
        .fields(|t| {
            t.string("title").required().max(120);
            t.date_time("starts_at").nullable();
            t.date("starts_on").nullable();
            t.time("reminder_at").nullable();

            t.exclusive(["starts_at", "starts_on"]).required();
        })
}
