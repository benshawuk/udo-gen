//! Relationships not implied by a foreign id field. `belongsTo` is inferred
//! from `t.foreign_id(..).references(..)`, so there is no method for it.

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
        for (key, v) in [
            ("foreignKey", &self.foreign_key),
            ("localKey", &self.local_key),
            ("pivot", &self.pivot),
            ("morphName", &self.morph_name),
        ] {
            if let Some(v) = v {
                out.set(key, Json::Str(v.clone()));
            }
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
