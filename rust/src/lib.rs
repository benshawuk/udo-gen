//! RUDO: write a udo-gen UDO document in Rust.
//!
//! A `{Resource}.rudo.rs` file declares `pub fn define() -> Resource`, and
//! `udo` evaluates it to the same UDO v1 JSON document a `.udo.json` or
//! `.pudo.php` file yields. Zero dependencies, edition 2021, MSRV 1.75.
//!
//! ```
//! use rudo::prelude::*;
//!
//! pub fn define() -> Resource {
//!     Resource::new()
//!         .soft_deletes()
//!         .fields(|t| {
//!             t.string("title").required().max(255);
//!             t.foreign_id("category_id").references("categories.id").cascade_on_delete();
//!         })
//!         .relationships(|r| {
//!             r.has_many("reviews", "Review");
//!         })
//!         .controller(Controller::auto().eager_load(["category"]).page_size(50))
//! }
//! # assert!(define().to_json_named("Product").is_ok());
//! ```
//!
//! Facts only, never logic: anything needing behaviour belongs in the
//! generated extension files.

mod blueprint;
mod field;
pub mod json;
mod relations;
mod resource;
mod value;
mod views;

pub use blueprint::{Blueprint, Exclusive, Index};
pub use field::{EnumValue, Field, OnDelete, Scalar, Type};
pub use relations::{Relation, Relations};
pub use resource::{Controller, Nav, Resource, Tenant, TenantOptions, Writes};
pub use value::{Append, Value, ValueFields};
pub use views::{col, Align, CardView, Column, FormView, Layout, TableView, Views};

/// Everything a RUDO file needs: `use rudo::prelude::*;`.
pub mod prelude {
    pub use crate::{
        col, Align, Append, Blueprint, Controller, Layout, Nav, OnDelete, Relations, Resource, Tenant, Type,
        Value, Views, Writes,
    };
}

/// Used by the evaluator `udo` generates. Not part of the authoring API.
#[doc(hidden)]
pub mod __private {
    use std::io::Write;

    /// Evaluate `define` and write the document as JSON to the file named by
    /// the first argument (stdout without one), so `println!` debugging in a
    /// RUDO file cannot corrupt it. Failures go to stderr as `file:line:col: message` (pointing into the
    /// RUDO file wherever the runtime can tell) with exit status 1.
    pub fn run(fallback_name: &str, define: fn() -> crate::Resource) -> ! {
        std::panic::set_hook(Box::new(|info| {
            let payload = info.payload();
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "panicked".to_string());
            match info.location() {
                Some(loc) => eprintln!("{}:{}:{}: {}", loc.file(), loc.line(), loc.column(), message),
                None => eprintln!("{}", message),
            }
        }));
        let result = std::panic::catch_unwind(|| define().to_json_named(fallback_name));
        match result {
            Ok(Ok(json)) => {
                let written = match std::env::args_os().nth(1) {
                    Some(path) => std::fs::write(&path, json.as_bytes()),
                    None => {
                        let mut out = std::io::stdout().lock();
                        writeln!(out, "{}", json).and_then(|_| out.flush())
                    }
                };
                match written {
                    Ok(()) => std::process::exit(0),
                    Err(e) => {
                        eprintln!("could not write the document: {}", e);
                        std::process::exit(1)
                    }
                }
            }
            Ok(Err(message)) => {
                eprintln!("{}", message);
                std::process::exit(1)
            }
            Err(_) => std::process::exit(1),
        }
    }
}
