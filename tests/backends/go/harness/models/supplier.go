package models

import (
	"go.laravel.com/model"
	"go.laravel.com/web"
)

// ListedScope is the wire scenario's listed scope: a supplier with a name or,
// failing that, an email (docs/WIRE.md section 10.2). It keeps every row, and
// is written with an OR on purpose: ungrouped, the OR would let in any row
// with an email, whatever its tenant or deletion.
func (Supplier) ListedScope(r *web.Request, query *model.Builder[Supplier]) (*model.Builder[Supplier], error) {
	return query.WhereNe("name", "").OrWhereRaw("email is not null"), nil
}
