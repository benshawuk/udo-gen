package models

import (
	"go.laravel.com/model"
	"go.laravel.com/web"
)

// ChartedScope is the wire scenario's charted scope: a berth with its length
// on record (docs/WIRE.md section 10.2).
func (Berth) ChartedScope(r *web.Request, query *model.Builder[Berth]) (*model.Builder[Berth], error) {
	return query.WhereNotNull("length_m"), nil
}
