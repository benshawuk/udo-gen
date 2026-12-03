package gudo

// ControllerConfig is the "auto" controller with its knobs. Build one with
// AutoController and pass it to Resource.Controller:
//
//	r.Controller(gudo.AutoController().
//		EagerLoad("author", "tags").
//		Search("title", "body").
//		DefaultSort("-published_at").
//		PageSize(25))
type ControllerConfig struct {
	eagerLoad   []string
	scopes      []string
	search      []string
	defaultSort string
	pageSize    int
	ownedBy     string
}

// AutoController starts a stock RESTful controller configuration.
func AutoController() *ControllerConfig { return &ControllerConfig{} }

// EagerLoad adds relations passed to with() on index and show.
func (c *ControllerConfig) EagerLoad(relations ...string) *ControllerConfig {
	c.eagerLoad = append(c.eagerLoad, relations...)
	return c
}

// Scopes adds named scopes applied to the index query.
func (c *ControllerConfig) Scopes(scopes ...string) *ControllerConfig {
	c.scopes = append(c.scopes, scopes...)
	return c
}

// Search adds columns searched by ?q= on index.
func (c *ControllerConfig) Search(columns ...string) *ControllerConfig {
	c.search = append(c.search, columns...)
	return c
}

// DefaultSort is the default sort column; a leading "-" means descending.
func (c *ControllerConfig) DefaultSort(sort string) *ControllerConfig {
	c.defaultSort = sort
	return c
}

// PageSize is the index page size (1 to 200).
func (c *ControllerConfig) PageSize(size int) *ControllerConfig { c.pageSize = size; return c }

// OwnedBy scopes rows to the authenticated user through column (usually
// "user_id"): index is filtered, store forces the column, and show, update and
// destroy return 404 for rows the caller does not own.
func (c *ControllerConfig) OwnedBy(column string) *ControllerConfig { c.ownedBy = column; return c }

func (c *ControllerConfig) toObject() *object {
	o := newObject()
	o.set("mode", "auto")
	if len(c.eagerLoad) > 0 {
		o.set("eagerLoad", c.eagerLoad)
	}
	if len(c.scopes) > 0 {
		o.set("scopes", c.scopes)
	}
	if len(c.search) > 0 {
		o.set("search", c.search)
	}
	if c.defaultSort != "" {
		o.set("defaultSort", c.defaultSort)
	}
	if c.pageSize != 0 {
		o.set("pageSize", c.pageSize)
	}
	if c.ownedBy != "" {
		o.set("ownedBy", c.ownedBy)
	}
	return o
}
