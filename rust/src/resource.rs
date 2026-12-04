//! The resource itself: document-level facts plus the field, relationship,
//! view and controller sections.

use crate::blueprint::Blueprint;
use crate::field::{strings, Type};
use crate::json::{Json, Number};
use crate::relations::Relations;
use crate::value::{Append, Value};
use crate::views::Views;

/// Generated controller knobs. `Controller::auto()` with knobs emits the
/// object form (`{"mode": "auto", ...}`); `Controller::custom()` emits
/// `"custom"`. Leaving the controller unset means the stock `"auto"`.
#[derive(Clone, Debug, Default)]
pub struct Controller {
    custom: bool,
    eager_load: Vec<String>,
    scopes: Vec<String>,
    search: Vec<String>,
    default_sort: Option<String>,
    page_size: Option<i64>,
    owned_by: Option<String>,
    unpaginated: bool,
}

impl Controller {
    /// The stock controller, with knobs.
    pub fn auto() -> Self {
        Self::default()
    }

    /// A hand-written controller: emits `"controller": "custom"`.
    pub fn custom() -> Self {
        Controller { custom: true, ..Self::default() }
    }

    /// Relations eager loaded on index and show.
    pub fn eager_load<I, S>(mut self, relations: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.eager_load.extend(strings(relations));
        self
    }

    /// Named scopes the index always applies, each a function you write on the model
    /// (docs/WIRE.md section 10.2).
    pub fn scopes<I, S>(mut self, scopes: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.scopes.extend(strings(scopes));
        self
    }

    /// Text columns index searches with `?q=`, ignoring case.
    pub fn search<I, S>(mut self, columns: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.search.extend(strings(columns));
        self
    }

    /// Default sort column; a leading `-` sorts descending.
    pub fn default_sort(mut self, sort: &str) -> Self {
        self.default_sort = Some(sort.into());
        self
    }

    /// The index page size (1 to 200).
    pub fn page_size(mut self, size: i64) -> Self {
        self.page_size = Some(size);
        self
    }

    /// Index returns the whole collection as `{"data": [...]}`, with no links
    /// or meta. For collections bounded by the product (a team's boards),
    /// never ones that grow with time (messages). Takes no `page_size`.
    pub fn unpaginated(mut self) -> Self {
        self.unpaginated = true;
        self
    }

    /// The column tying each row to the authenticated user, e.g. `"user_id"`.
    pub fn owned_by(mut self, column: &str) -> Self {
        self.owned_by = Some(column.into());
        self
    }

    fn to_json(&self) -> Result<Json, String> {
        let has_knobs = !self.eager_load.is_empty()
            || !self.scopes.is_empty()
            || !self.search.is_empty()
            || self.default_sort.is_some()
            || self.page_size.is_some()
            || self.owned_by.is_some()
            || self.unpaginated;
        if self.custom {
            if has_knobs {
                return Err("Controller::custom() takes no knobs; use Controller::auto() for them.".into());
            }
            return Ok(Json::Str("custom".into()));
        }
        if self.unpaginated && self.page_size.is_some() {
            return Err("Controller::unpaginated() returns the whole collection, so it takes no page_size().".into());
        }
        let mut out = Json::object();
        out.set("mode", Json::Str("auto".into()));
        for (key, list) in [("eagerLoad", &self.eager_load), ("scopes", &self.scopes), ("search", &self.search)] {
            if !list.is_empty() {
                out.set(key, Json::strings(list));
            }
        }
        if let Some(s) = &self.default_sort {
            out.set("defaultSort", Json::Str(s.clone()));
        }
        if let Some(n) = self.page_size {
            out.set("pageSize", Json::Num(Number::Int(n)));
        }
        if let Some(c) = &self.owned_by {
            out.set("ownedBy", Json::Str(c.clone()));
        }
        if self.unpaginated {
            out.set("paginate", Json::Bool(false));
        }
        Ok(out)
    }
}

/// The tenant key. Converts from `&str` (scoped by that column), `false`
/// (opted out) and [`TenantOptions`]; `true` means inherit the project's
/// tenant config, which is the same as not calling `.tenant()` at all.
#[derive(Clone, Debug, PartialEq)]
pub enum Tenant {
    Inherit,
    Key(String),
    OptOut,
    Options(TenantOptions),
}

impl Tenant {
    /// The object form: `Tenant::options().key("team_id").parent_validation(false)`.
    pub fn options() -> TenantOptions {
        TenantOptions::default()
    }
}

/// The object form of `tenant`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TenantOptions {
    key: Option<String>,
    parent_validation: Option<bool>,
}

impl TenantOptions {
    pub fn key(mut self, column: &str) -> Self {
        self.key = Some(column.into());
        self
    }

    /// Override the project's `tenant.parentValidation` for this resource.
    pub fn parent_validation(mut self, on: bool) -> Self {
        self.parent_validation = Some(on);
        self
    }
}

impl From<&str> for Tenant {
    fn from(key: &str) -> Self {
        Tenant::Key(key.into())
    }
}
impl From<String> for Tenant {
    fn from(key: String) -> Self {
        Tenant::Key(key)
    }
}
impl From<bool> for Tenant {
    fn from(scoped: bool) -> Self {
        if scoped {
            Tenant::Inherit
        } else {
            Tenant::OptOut
        }
    }
}
impl From<TenantOptions> for Tenant {
    fn from(options: TenantOptions) -> Self {
        Tenant::Options(options)
    }
}

/// Which write endpoints the resource offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Writes {
    /// Full CRUD (the default).
    Open,
    /// index and show only.
    Readonly,
    /// index and show, every write hand-written.
    Custom,
}

impl Writes {
    pub fn as_str(self) -> &'static str {
        match self {
            Writes::Open => "open",
            Writes::Readonly => "readonly",
            Writes::Custom => "custom",
        }
    }
}

/// Sidebar entry: `Nav::new().section("Content").icon("newspaper").order(20)`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Nav {
    section: Option<String>,
    icon: Option<String>,
    order: Option<i64>,
}

impl Nav {
    pub fn new() -> Self {
        Self::default()
    }

    /// Section name (translation key).
    pub fn section(mut self, section: &str) -> Self {
        self.section = Some(section.into());
        self
    }

    /// Lucide icon name.
    pub fn icon(mut self, icon: &str) -> Self {
        self.icon = Some(icon.into());
        self
    }

    pub fn order(mut self, order: i64) -> Self {
        self.order = Some(order);
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        if let Some(s) = &self.section {
            out.set("section", Json::Str(s.clone()));
        }
        if let Some(i) = &self.icon {
            out.set("icon", Json::Str(i.clone()));
        }
        if let Some(o) = self.order {
            out.set("order", Json::Num(Number::Int(o)));
        }
        out
    }
}

/// One resource definition. Built by value, section by section:
///
/// ```
/// use rudo::prelude::*;
///
/// let product = Resource::new()
///     .soft_deletes()
///     .fields(|t| {
///         t.string("title").required().max(255);
///     });
/// assert!(product.to_json_named("Product").unwrap().contains("\"title\""));
/// ```
#[derive(Clone, Debug)]
pub struct Resource {
    name: Option<String>,
    type_only: bool,
    table: Option<String>,
    timestamps: bool,
    soft_deletes: bool,
    controller: Option<Controller>,
    custom_transformer: bool,
    custom_request: bool,
    factory: bool,
    tenant: Tenant,
    writes: Writes,
    route_key: Option<String>,
    reference_prefix: Option<String>,
    nav: Option<Nav>,
    blueprint: Blueprint,
    relations: Relations,
    appends: Vec<(String, Append)>,
    resource_fields: Vec<(String, Value)>,
    views: Views,
}

impl Default for Resource {
    fn default() -> Self {
        Self::new()
    }
}

impl Resource {
    pub fn new() -> Self {
        Resource {
            name: None,
            type_only: false,
            table: None,
            timestamps: true,
            soft_deletes: false,
            controller: None,
            custom_transformer: false,
            custom_request: false,
            factory: true,
            tenant: Tenant::Inherit,
            writes: Writes::Open,
            route_key: None,
            reference_prefix: None,
            nav: None,
            blueprint: Blueprint::new(),
            relations: Relations::default(),
            appends: Vec::new(),
            resource_fields: Vec::new(),
            views: Views::default(),
        }
    }

    /// PascalCase resource name. Defaults to the file name
    /// (`Product.rudo.rs` is `Product`).
    pub fn resource(mut self, name: &str) -> Self {
        self.name = Some(name.into());
        self
    }

    /// A type-only description: a model udo-gen does not generate (a framework package or the
    /// app owns its table, model and endpoints). It yields the frontend types and nothing else.
    pub fn type_only(mut self) -> Self {
        self.type_only = true;
        self
    }

    /// Table name. Defaults to the snake_case plural of the resource.
    pub fn table(mut self, table: &str) -> Self {
        self.table = Some(table.into());
        self
    }

    /// `created_at` / `updated_at`; on by default.
    pub fn timestamps(mut self, on: bool) -> Self {
        self.timestamps = on;
        self
    }

    /// `deleted_at` plus the SoftDeletes trait.
    pub fn soft_deletes(mut self) -> Self {
        self.soft_deletes = true;
        self
    }

    /// Controller knobs, or `Controller::custom()`.
    pub fn controller(mut self, controller: Controller) -> Self {
        self.controller = Some(controller);
        self
    }

    /// `"transformer": "custom"`: you write the API Resource.
    pub fn custom_transformer(mut self) -> Self {
        self.custom_transformer = true;
        self
    }

    /// `"request": "custom"`: you write the FormRequest.
    pub fn custom_request(mut self) -> Self {
        self.custom_request = true;
        self
    }

    /// `"factory": false`: no factory is emitted.
    pub fn no_factory(mut self) -> Self {
        self.factory = false;
        self
    }

    /// `.tenant("team_id")`, `.tenant(false)` or
    /// `.tenant(Tenant::options().parent_validation(false))`.
    pub fn tenant(mut self, tenant: impl Into<Tenant>) -> Self {
        self.tenant = tenant.into();
        self
    }

    pub fn writes(mut self, writes: Writes) -> Self {
        self.writes = writes;
        self
    }

    /// The field member URLs address a row by instead of its numeric id, e.g. `"reference"`. It
    /// must be a unique, non-nullable string field, and is immutable after create. With
    /// `.format("reference")` on that field the server issues it on store:
    /// `{tenant code or prefix}-{year}-{NNNN}`.
    pub fn route_key(mut self, field: &str) -> Self {
        self.route_key = Some(field.to_string());
        self
    }

    /// The fixed prefix of the issued references of a resource that is not tenant-scoped:
    /// `"inv"` gives `inv-2026-0001`.
    pub fn reference_prefix(mut self, prefix: &str) -> Self {
        self.reference_prefix = Some(prefix.to_string());
        self
    }

    pub fn nav(mut self, nav: Nav) -> Self {
        self.nav = Some(nav);
        self
    }

    /// A computed accessor appended to serialisation, with its type.
    #[track_caller]
    pub fn append(self, name: &str, ty: Type) -> Self {
        self.append_with(name, Append::new(ty))
    }

    /// As [`Resource::append`], typed nullable.
    #[track_caller]
    pub fn append_nullable(self, name: &str, ty: Type) -> Self {
        self.append_with(name, Append::new(ty).nullable())
    }

    /// As [`Resource::append`], an enum: the accessor always returns one of `values`.
    #[track_caller]
    pub fn append_values<I, V>(self, name: &str, ty: Type, values: I) -> Self
    where
        I: IntoIterator<Item = V>,
        V: Into<crate::field::EnumValue>,
    {
        self.append_with(name, Append::new(ty).values(values))
    }

    /// As [`Resource::append`], left out of the API resource (still in a loaded relation).
    #[track_caller]
    pub fn append_not_in_resource(self, name: &str, ty: Type) -> Self {
        self.append_with(name, Append::new(ty).not_in_resource())
    }

    /// A computed accessor with any mix of facets:
    /// `.append_with("tier", Append::new(Type::String).values(["a", "b"]).nullable())`.
    #[track_caller]
    pub fn append_with(mut self, name: &str, append: Append) -> Self {
        if self.appends.iter().any(|(n, _)| n == name) {
            panic!("Append '{}' is declared twice.", name);
        }
        self.appends.push((name.into(), append));
        self
    }

    /// A value the API resource adds that is neither a column nor an accessor (`can_edit` for
    /// the signed-in user, a count), in the order it is sent, after the appends. The generated
    /// resource gets it from a hook you write; it never appears in a loaded relation.
    #[track_caller]
    pub fn resource_field(mut self, name: &str, value: impl Into<Value>) -> Self {
        if self.resource_fields.iter().any(|(n, _)| n == name) {
            panic!("Resource field '{}' is declared twice.", name);
        }
        let value = value.into();
        if let Err(message) = value.check() {
            panic!("Resource field '{}': {}", name, message);
        }
        self.resource_fields.push((name.into(), value));
        self
    }

    /// Declare the columns and composite indexes.
    pub fn fields(mut self, declare: impl FnOnce(&mut Blueprint)) -> Self {
        declare(&mut self.blueprint);
        self
    }

    /// Relationships not implied by a foreign id field.
    pub fn relationships(mut self, declare: impl FnOnce(&mut Relations)) -> Self {
        declare(&mut self.relations);
        self
    }

    /// Form, table and card overrides.
    pub fn views(mut self, declare: impl FnOnce(&mut Views)) -> Self {
        declare(&mut self.views);
        self
    }

    /// The UDO v1 document. `fallback_name` is used when `.resource()` was
    /// not called.
    pub fn to_document(&self, fallback_name: &str) -> Result<Json, String> {
        let name = self.name.as_deref().unwrap_or(fallback_name);
        let mut doc = Json::object();
        doc.set("udoVersion", Json::Num(Number::Int(1)));
        doc.set("resource", Json::Str(name.into()));
        if self.type_only {
            doc.set("typeOnly", Json::Bool(true));
        }
        if let Some(t) = &self.table {
            doc.set("table", Json::Str(t.clone()));
        }
        if !self.timestamps {
            doc.set("timestamps", Json::Bool(false));
        }
        if self.soft_deletes {
            doc.set("softDeletes", Json::Bool(true));
        }
        if let Some(c) = &self.controller {
            doc.set("controller", c.to_json()?);
        }
        if self.custom_transformer {
            doc.set("transformer", Json::Str("custom".into()));
        }
        if self.custom_request {
            doc.set("request", Json::Str("custom".into()));
        }
        if !self.factory {
            doc.set("factory", Json::Bool(false));
        }
        match &self.tenant {
            Tenant::Inherit => {}
            Tenant::Key(k) => doc.set("tenant", Json::Str(k.clone())),
            Tenant::OptOut => doc.set("tenant", Json::Bool(false)),
            Tenant::Options(o) => {
                let mut t = Json::object();
                if let Some(k) = &o.key {
                    t.set("key", Json::Str(k.clone()));
                }
                if let Some(p) = o.parent_validation {
                    t.set("parentValidation", Json::Bool(p));
                }
                doc.set("tenant", t);
            }
        }
        if self.writes != Writes::Open {
            doc.set("writes", Json::Str(self.writes.as_str().into()));
        }
        if let Some(k) = &self.route_key {
            doc.set("routeKey", Json::Str(k.clone()));
        }
        if let Some(p) = &self.reference_prefix {
            let mut r = Json::object();
            r.set("prefix", Json::Str(p.clone()));
            doc.set("reference", r);
        }
        if let Some(n) = &self.nav {
            doc.set("nav", n.to_json());
        }
        if self.blueprint.is_empty() {
            return Err(format!("{} declares no fields.", name));
        }
        doc.set("fields", self.blueprint.fields_json());
        if let Some(r) = self.relations.to_json() {
            doc.set("relationships", r);
        }
        if !self.appends.is_empty() {
            let mut appends = Json::object();
            for (n, a) in &self.appends {
                appends.set(n, a.to_json());
            }
            doc.set("appends", appends);
        }
        if !self.resource_fields.is_empty() {
            let mut fields = Json::object();
            for (n, v) in &self.resource_fields {
                fields.set(n, v.to_json());
            }
            doc.set("resourceFields", fields);
        }
        if let Some(i) = self.blueprint.indexes_json() {
            doc.set("indexes", i);
        }
        if let Some(e) = self.blueprint.exclusive_json() {
            doc.set("exclusive", e);
        }
        if let Some(v) = self.views.to_json() {
            doc.set("views", v);
        }
        Ok(doc)
    }

    /// The document as compact JSON text.
    pub fn to_json_named(&self, fallback_name: &str) -> Result<String, String> {
        self.to_document(fallback_name)?.to_string_checked()
    }
}
