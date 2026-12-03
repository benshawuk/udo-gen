package models

import "time"

// The wire scenario's parent tables (tests/fixtures/wire/scenario.json), so
// the generated Project can declare its organisation and client relations.

// Organisation is a tenant.
type Organisation struct {
	ID   int64   `json:"id" db:"id"`
	Name *string `json:"name" db:"name"`
	Code *string `json:"code" db:"code"`
}

// Client belongs to a tenant and soft-deletes. It is hand-written, with no
// MarshalJSON, so it is encoded as a related object by udogen.Related.
type Client struct {
	ID             int64      `json:"id" db:"id"`
	OrganisationID int64      `json:"organisation_id" db:"organisation_id"`
	CreatedAt      *time.Time `json:"created_at" db:"created_at"`
	UpdatedAt      *time.Time `json:"updated_at" db:"updated_at"`
	DeletedAt      *time.Time `json:"deleted_at" db:"deleted_at"`
}

// Post is the parent of the corpus Comment.
type Post struct {
	ID int64 `json:"id" db:"id"`
}
