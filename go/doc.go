// Package gudo is the runtime for GUDO, the Go authoring format of udo-gen.
//
// A GUDO file, {Resource}.gudo.go, declares one UDO resource with a fluent
// builder. udo-gen evaluates it and gets the same UDO v1 JSON document that
// the equivalent .udo.json or .pudo.php file produces, so every generator is
// shared between the formats.
//
//	//go:build udo
//
//	package udo
//
//	import "github.com/benshawuk/udo-gen/go/gudo"
//
//	func Product(r *gudo.Resource) {
//		r.Table("products").SoftDeletes()
//
//		t := r.Fields()
//		t.String("title").Required().Max(255)
//		t.Decimal("price", 10, 2).Format("currency").Required().Min(0)
//		t.Enum("status", "draft", "published").Required().Default("draft")
//
//		r.Relations().HasMany("reviews", "Review")
//		r.Controller(gudo.AutoController().EagerLoad("category").PageSize(50))
//	}
//
// The file must declare an exported function named after the file, taking a
// *Resource. The udo build tag keeps the file out of the host app's normal
// builds. Facts only: a definition should read as a declaration, with no
// logic. The package uses the standard library only.
//
// See docs/authoring/gudo.md in the udo-gen package for the full reference.
package gudo
