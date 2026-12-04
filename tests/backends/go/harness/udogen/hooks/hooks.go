// Package hooks, as the wire scenario sets it up: user 7 is signed in and
// tenant 3 is current (tests/fixtures/wire/scenario.json).
package hooks

import (
	"strconv"

	"go.laravel.com/web"

	"app/models"
)

// CurrentUser is the scenario's authenticated user: the one a request names
// in X-Udo-User (an id, or `guest` for nobody), else user 7.
func CurrentUser(r *web.Request) (int64, bool) {
	if r != nil && r.Request != nil {
		if header, ok := r.Request.Header["X-Udo-User"]; ok && len(header) > 0 {
			id, err := strconv.ParseInt(header[0], 10, 64)

			return id, err == nil
		}
	}

	return 7, true
}

// CurrentTenant is the scenario's current tenant.
func CurrentTenant(r *web.Request) (int64, bool) {
	_ = r

	return 3, true
}

// User signs in nobody: the scenario's routes declare no auth middleware.
func User(r *web.Request) (*models.User, error) {
	_ = r

	return nil, nil
}
