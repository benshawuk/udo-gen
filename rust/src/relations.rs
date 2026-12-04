//! Relationships not implied by a foreign id field. `belongsTo` is inferred
//! from `t.foreign_id(..).references(..)`, so there is no method for it.

use crate::blueprint::Blueprint;
use crate::json::Json;

/// One declared relationship, returned by the [`Relations`] methods.
#[derive(Clone, Debug)]
pub struct Relation {
    kind: &'static str,
    model: String,
    foreign_key: Option<String>,
    local_key: Option<String>,
    pivot: Option<String>,
    morph_name: Option<String>,
    models: Option<Vec<String>>,
    pivot_columns: Option<Blueprint>,
    pivot_timestamps: Option<bool>,
    pivot_migration: Option<bool>,
    pivot_keys: Option<(String, String)>,
    sync: Option<Vec<String>>,
}

impl Relation {
    /// Foreign key column override.
    pub fn foreign_key(&mut self, column: &str) -> &mut Self {
        self.foreign_key = Some(column.into());
        self
    }

    /// Local key override (default `id`).
    pub fn local_key(&mut self, column: &str) -> &mut Self {
        self.local_key = Some(column.into());
        self
    }

    /// belongsToMany: the pivot table.
    pub fn pivot(&mut self, table: &str) -> &mut Self {
        self.pivot = Some(table.into());
        self
    }

    /// belongsToMany: the pivot's own columns beyond its two keys, declared on a
    /// [`Blueprint`] as fields are: `t.enumeration("role", ["lead", "member"])`.
    #[track_caller]
    pub fn pivot_columns(&mut self, declare: impl FnOnce(&mut Blueprint)) -> &mut Self {
        let mut t = Blueprint::new();
        declare(&mut t);
        if t.indexes_json().is_some() {
            panic!("Pivot columns cannot declare composite indexes.");
        }
        self.pivot_columns = if t.is_empty() { None } else { Some(t) };
        self
    }

    /// belongsToMany: the pivot rows have `created_at` and `updated_at`, set on attach.
    pub fn pivot_timestamps(&mut self) -> &mut Self {
        self.pivot_timestamps = Some(true);
        self
    }

    /// belongsToMany: the pivot table is created elsewhere, so udo gen writes no migration for it.
    pub fn pivot_owned_elsewhere(&mut self) -> &mut Self {
        self.pivot_migration = Some(false);
        self
    }

    /// belongsToMany: udo gen writes the pivot's create migration even in an app whose
    /// migrations have moved on past both of its tables (an existing app, where the table
    /// might already exist; see docs/SPEC.md 3.3).
    pub fn pivot_migration(&mut self) -> &mut Self {
        self.pivot_migration = Some(true);
        self
    }

    /// belongsToMany: the pivot's two key columns, the declaring model's then the related
    /// model's (`"follower_id"`, `"followed_id"`). A model related to itself needs them.
    pub fn pivot_keys(&mut self, foreign_pivot_key: &str, related_pivot_key: &str) -> &mut Self {
        self.pivot_keys = Some((foreign_pivot_key.into(), related_pivot_key.into()));
        self
    }

    /// belongsToMany: how the API writes the relation: `"payload"` (store and update carry the
    /// related ids) and `"endpoint"` (PUT, POST and DELETE on `/api/{table}/{key}/{relation}`
    /// sync, attach and detach). Default: none.
    #[track_caller]
    pub fn sync_via<I, S>(&mut self, ways: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut out: Vec<String> = Vec::new();
        for way in ways.into_iter().map(Into::into) {
            if way != "payload" && way != "endpoint" {
                panic!("sync_via takes \"payload\" or \"endpoint\", not {way:?}.");
            }
            if !out.contains(&way) {
                out.push(way);
            }
        }
        self.sync = Some(out);
        self
    }

    /// morphMany / morphTo: the morph name, e.g. `"commentable"`.
    pub fn morph_name(&mut self, name: &str) -> &mut Self {
        self.morph_name = Some(name.into());
        self
    }

    /// morphTo only: every model that can be the parent, for the frontend type.
    #[track_caller]
    pub fn models<I, S>(&mut self, models: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let models: Vec<String> = models.into_iter().map(Into::into).collect();
        if models.is_empty() {
            panic!("models: name at least one model.");
        }
        self.models = Some(models);
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        out.set("type", Json::Str(self.kind.into()));
        out.set("model", Json::Str(self.model.clone()));
        for (key, v) in [("foreignKey", &self.foreign_key), ("localKey", &self.local_key)] {
            if let Some(v) = v {
                out.set(key, Json::Str(v.clone()));
            }
        }
        if self.pivot_columns.is_some()
            || self.pivot_timestamps.is_some()
            || self.pivot_migration.is_some()
            || self.pivot_keys.is_some()
            || self.sync.is_some()
        {
            // The object form, as soon as the pivot declares more than its table.
            let mut pivot = Json::object();
            if let Some(table) = &self.pivot {
                pivot.set("table", Json::Str(table.clone()));
            }
            if let Some(columns) = &self.pivot_columns {
                pivot.set("columns", columns.fields_json());
            }
            if let Some(timestamps) = self.pivot_timestamps {
                pivot.set("timestamps", Json::Bool(timestamps));
            }
            if let Some(migration) = self.pivot_migration {
                pivot.set("migration", Json::Bool(migration));
            }
            if let Some((foreign, related)) = &self.pivot_keys {
                pivot.set("foreignPivotKey", Json::Str(foreign.clone()));
                pivot.set("relatedPivotKey", Json::Str(related.clone()));
            }
            if let Some(sync) = &self.sync {
                pivot.set("sync", Json::strings(sync));
            }
            out.set("pivot", pivot);
        } else if let Some(table) = &self.pivot {
            out.set("pivot", Json::Str(table.clone()));
        }
        if let Some(v) = &self.morph_name {
            out.set("morphName", Json::Str(v.clone()));
        }
        if let Some(models) = &self.models {
            out.set("models", Json::strings(models));
        }
        out
    }
}

/// Collects relationships in declaration order. The name is the relation
/// method name (`featuredImage` is fine); the model is PascalCase.
#[derive(Clone, Debug, Default)]
pub struct Relations {
    relations: Vec<(String, Relation)>,
}

impl Relations {
    #[track_caller]
    fn add(&mut self, name: &str, kind: &'static str, model: &str) -> &mut Relation {
        if self.relations.iter().any(|(n, _)| n == name) {
            panic!("Relationship '{}' is declared twice.", name);
        }
        self.relations.push((
            name.to_string(),
            Relation {
                kind,
                model: model.to_string(),
                foreign_key: None,
                local_key: None,
                pivot: None,
                morph_name: None,
                models: None,
                pivot_columns: None,
                pivot_timestamps: None,
                pivot_migration: None,
                pivot_keys: None,
                sync: None,
            },
        ));
        &mut self.relations.last_mut().expect("just pushed").1
    }

    #[track_caller]
    pub fn has_one(&mut self, name: &str, model: &str) -> &mut Relation {
        self.add(name, "hasOne", model)
    }

    #[track_caller]
    pub fn has_many(&mut self, name: &str, model: &str) -> &mut Relation {
        self.add(name, "hasMany", model)
    }

    #[track_caller]
    pub fn belongs_to_many(&mut self, name: &str, model: &str) -> &mut Relation {
        self.add(name, "belongsToMany", model)
    }

    /// Chain `.morph_name("commentable")` to name the morph.
    #[track_caller]
    pub fn morph_many(&mut self, name: &str, model: &str) -> &mut Relation {
        self.add(name, "morphMany", model)
    }

    /// Chain `.morph_name("subjectable")` to name the morph.
    #[track_caller]
    pub fn morph_to(&mut self, name: &str, model: &str) -> &mut Relation {
        self.add(name, "morphTo", model)
    }

    pub(crate) fn to_json(&self) -> Option<Json> {
        if self.relations.is_empty() {
            None
        } else {
            Some(Json::Obj(self.relations.iter().map(|(n, r)| (n.clone(), r.to_json())).collect()))
        }
    }
}
