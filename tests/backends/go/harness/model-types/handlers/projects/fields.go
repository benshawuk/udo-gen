// The Project resource fields, written as a developer would write them over
// the scaffold udo gen leaves in handlers/projects/fields.go.

package projects

import (
	"go.laravel.com/date"
	"go.laravel.com/model"
	"go.laravel.com/web"

	"app/handlers/contractusers"
	"app/models"
)

// fieldCanEdit is true for the project's owner.
func fieldCanEdit(r *web.Request, m *models.Project) (bool, error) {
	viewer, err := contractusers.Viewer(r)
	if err != nil {
		return false, err
	}

	return viewer.ID == m.OwnerID, nil
}

// fieldNextReviewOn is a month after the start of a live project, else null.
func fieldNextReviewOn(r *web.Request, m *models.Project) (*date.Date, error) {
	if m.Status == nil || *m.Status != "live" {
		return nil, nil
	}
	day := m.StartsOn.AddMonths(1)

	return &day, nil
}

// fieldWatchers is every user, each watching from a fortnight apart.
func fieldWatchers(r *web.Request, m *models.Project) ([]projectWatchers, error) {
	users, err := model.Query[models.User]().OrderBy("id").Get(r)
	if err != nil {
		return nil, err
	}
	watchers := make([]projectWatchers, 0, len(users))
	for i, u := range users {
		watchers = append(watchers, projectWatchers{ID: u.ID, Name: u.Name, SinceOn: m.StartsOn.AddDays(-28 + 14*i)})
	}

	return watchers, nil
}
