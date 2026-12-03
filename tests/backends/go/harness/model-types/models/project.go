package models

import (
	"strings"

	"go.laravel.com/date"
	"go.laravel.com/numeric"
)

// DisplayName is the appended display_name: the name and the reference.
func (m Project) DisplayName() string {
	return m.Name + " (" + strings.ToUpper(m.Reference) + ")"
}

// RenewsOn is the appended renews_on: a year after the project starts.
func (m Project) RenewsOn() date.Date {
	return m.StartsOn.AddYears(1)
}

// Estimate is the appended estimate: the budget with a quarter on top,
// left unrounded; the generated code sends it as text at two places.
func (m Project) Estimate() *numeric.Decimal {
	if m.Budget == nil {
		return nil
	}
	estimate := m.Budget.Mul(numeric.MustParse("1.25"))

	return &estimate
}
