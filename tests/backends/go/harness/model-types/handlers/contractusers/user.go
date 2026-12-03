// Package contractusers is the app's own user endpoint, hand-written as an
// app serves a model udo-gen describes type-only.
package contractusers

import (
	"net/http"

	"go.laravel.com/model"
	"go.laravel.com/web"

	"app/models"
	"app/udogen"
)

// Viewer is the harness's signed-in user. The routes have no authentication,
// so the first seeded user stands in.
func Viewer(r *web.Request) (models.User, error) {
	return model.Query[models.User]().WhereEq("email", "ada@example.test").First(r)
}

// Show answers GET /api/user: the signed-in user as the app's own resource
// sends it, which the type-only User's Shape describes.
func Show(r *web.Request) *web.Response {
	user, err := Viewer(r)
	if err != nil {
		return udogen.Fail(err)
	}
	o := udogen.NewObject()
	o.Raw("id", udogen.Int(user.ID))
	o.Raw("name", udogen.String(user.Name))
	o.Raw("email", udogen.String(user.Email))
	o.Raw("email_verified_at", udogen.InstantPtr(user.EmailVerifiedAt))
	o.Value("avatar_url", user.AvatarURL())
	o.Raw("is_admin", udogen.Bool(true))
	o.Raw("roles", udogen.Each([]string{"editor", "reviewer"}, udogen.String))
	o.Raw("plan", udogen.String("team"))
	o.Raw("created_at", udogen.InstantPtr(user.CreatedAt))
	o.Raw("updated_at", udogen.InstantPtr(user.UpdatedAt))

	return udogen.Item(http.StatusOK, o.Bytes())
}
