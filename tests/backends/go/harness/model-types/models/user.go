package models

import (
	"context"
	"strconv"
	"time"

	"go.laravel.com/auth"

	"app/udogen"
)

// User is the app's own model, which udo-gen does not generate: the
// model-types corpus describes it type-only (tests/fixtures/model-types/
// User.udo.json), as an app describes a model a framework package owns.
type User struct {
	ID              int64      `json:"id" db:"id"`
	Name            string     `json:"name" db:"name"`
	Email           string     `json:"email" db:"email"`
	EmailVerifiedAt *time.Time `json:"email_verified_at" db:"email_verified_at"`
	Password        string     `json:"-" db:"password"`
	RememberToken   *string    `json:"-" db:"remember_token"`
	LastSeenAt      *time.Time `json:"last_seen_at" db:"last_seen_at"`
	CreatedAt       *time.Time `json:"created_at" db:"created_at"`
	UpdatedAt       *time.Time `json:"updated_at" db:"updated_at"`
}

// TableName is the table users live in.
func (User) TableName() string {
	return "users"
}

// CurrentUser is the signed-in user, or nil for a guest.
func CurrentUser(ctx context.Context) *User {
	return auth.User[User](ctx)
}

// AvatarURL is the appended avatar_url: a verified user has one, others null.
func (m User) AvatarURL() *string {
	if m.EmailVerifiedAt == nil {
		return nil
	}
	url := "https://example.test/avatars/" + strconv.FormatInt(m.ID, 10) + ".png"

	return &url
}

// MarshalJSON writes a User as Eloquent's toArray() would, which is how it
// appears when another resource loads it (docs/WIRE.md section 5.3): every
// column but the hidden ones, then the appended values.
func (m User) MarshalJSON() ([]byte, error) {
	o := udogen.NewObject()
	o.Raw("id", udogen.Int(m.ID))
	o.Raw("name", udogen.String(m.Name))
	o.Raw("email", udogen.String(m.Email))
	o.Raw("email_verified_at", udogen.InstantPtr(m.EmailVerifiedAt))
	o.Raw("last_seen_at", udogen.InstantPtr(m.LastSeenAt))
	o.Raw("created_at", udogen.InstantPtr(m.CreatedAt))
	o.Raw("updated_at", udogen.InstantPtr(m.UpdatedAt))
	o.Value("avatar_url", m.AvatarURL())

	return o.Bytes(), nil
}
