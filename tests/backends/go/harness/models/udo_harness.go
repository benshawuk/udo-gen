package models

// The wire scenario's parent tables (tests/fixtures/wire/scenario.json), so
// the generated Project can declare its organisation and client relations.

// Organisation is a tenant.
type Organisation struct {
	ID   int64   `json:"id" db:"id"`
	Name *string `json:"name" db:"name"`
}

// Client belongs to a tenant.
type Client struct {
	ID             int64 `json:"id" db:"id"`
	OrganisationID int64 `json:"organisation_id" db:"organisation_id"`
}

// Post is the parent of the corpus Comment.
type Post struct {
	ID int64 `json:"id" db:"id"`
}
