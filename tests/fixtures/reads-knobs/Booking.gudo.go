//go:build udo

// GUDO twin of Booking.udo.json.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Booking(r *gudo.Resource) {
	r.Timestamps(false)
	r.Controller(gudo.AutoController().Scopes("upcoming").Search("title").DefaultSort("title").OwnedBy("owner_id").Unpaginated())

	t := r.Fields()
	t.String("title").Required().Max(120)
	t.ForeignID("owner_id").Nullable().References("users.id")
	t.DateTime("starts_at").Nullable()
	t.Date("starts_on").Nullable()
	t.Time("reminder_at").Nullable()
	t.ForeignID("berth_id").Nullable().References("berths.id")
	t.ForeignID("supplier_id").Nullable().References("suppliers.id")

	t.Exclusive("starts_at", "starts_on").Required()
	t.Exclusive("berth_id", "supplier_id")
}
