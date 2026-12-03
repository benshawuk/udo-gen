//go:build udo

// The alternative forms Everything.gudo.go cannot hold at the same time: the
// "custom" controller, the object tenant, the other writes mode, layout,
// alignments and ON DELETE behaviours.

package fixtures

import "github.com/benshawuk/udo-gen/go/gudo"

func Variants(r *gudo.Resource) {
	r.CustomController().Writes(gudo.WritesCustom)
	r.TenantConfig().Key("team_id").ParentValidation(false)

	t := r.Fields()
	t.ForeignID("team_id").References("teams.id").RestrictOnDelete()
	t.ForeignID("parent_id").References("variants.id").NullOnDelete()
	t.ForeignID("owner_id").References("users.id").NoActionOnDelete()
	t.ForeignID("group_id").References("groups.id").OnDelete(gudo.Cascade)

	v := r.Views()
	v.Form().Layout(gudo.SingleColumn)
	v.Table().Columns(
		gudo.Col("team_id").Align(gudo.AlignLeft),
		gudo.Col("parent_id").Align(gudo.AlignCenter),
	)
}
