//go:build udo

// GUDO twin of Booking.udo.json.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Booking(r *gudo.Resource) {
	r.Timestamps(false)
	r.Controller(gudo.AutoController().Search("title").DefaultSort("title").Unpaginated())

	t := r.Fields()
	t.String("title").Required().Max(120)
	t.DateTime("starts_at").Nullable()
	t.Date("starts_on").Nullable()
	t.Time("reminder_at").Nullable()

	t.Exclusive("starts_at", "starts_on").Required()
}
