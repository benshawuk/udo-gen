//go:build udo

// The type-only User of the model-types corpus (../User.udo.json), in GUDO.

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func User(r *gudo.Resource) {
	r.TypeOnly()

	t := r.Fields()
	t.String("name")
	t.String("email").Nullable()
	t.Timestamp("email_verified_at").Nullable()
	t.String("password").Hidden()
	t.Timestamp("last_seen_at").Nullable().NotInResource()

	r.Append("avatar_url", gudo.TypeString).Nullable()

	r.ResourceField("is_admin", gudo.TypeBoolean)
	r.ResourceField("roles", gudo.ListOf(gudo.TypeString))
	r.ResourceField("plan", gudo.TypeString).Values("free", "team").Nullable()
}
