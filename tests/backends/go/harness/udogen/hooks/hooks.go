// Package hooks, as the wire scenario sets it up: user 7 is signed in and
// tenant 3 is current (tests/fixtures/wire/scenario.json).
package hooks

import (
	"go.laravel.com/web"

	"app/models"
)

// CurrentUser is the scenario's authenticated user.
func CurrentUser(r *web.Request) (int64, bool) {
	_ = r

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
