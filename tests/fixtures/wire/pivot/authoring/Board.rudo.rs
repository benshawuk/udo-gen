// The Board of the pivot-write wire fixture (../Board.udo.json), in RUDO.

use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .route_key("reference")
        .fields(|t| {
            t.foreign_id("organisation_id").required().references("organisations.id").no_belongs_to();
            t.string("reference").format("reference").unique().max(40);
            t.string("name").required().max(100);
        })
        .relationships(|r| {
            r.belongs_to_many("labels", "Label")
                .pivot("board_label")
                .pivot_columns(|t| {
                    t.unsigned_integer("position").required().max(99);
                    t.string("note").nullable().max(20);
                    t.date("pinned_on").nullable();
                })
                .pivot_timestamps()
                .sync_via(["payload", "endpoint"]);
            r.belongs_to_many("authors", "Author").pivot("board_author").sync_via(["payload"]);
            r.belongs_to_many("notes", "Note").pivot("board_note").sync_via(["payload", "endpoint"]);
        })
        .controller(Controller::auto().eager_load(["labels", "authors", "notes"]))
}
