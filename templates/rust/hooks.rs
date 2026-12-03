//! How the generated API learns who is asking. udo-gen wrote this file once; it is yours to edit.
//!
//! The generated handlers call these two functions (or the ones `rust.tenant` and `rust.user` in
//! `udo/config.json` name instead).

use laravel::prelude::*;

use crate::models::User;
use crate::udo::runtime::TenantScope;

/// The id of the tenant the request acts for. A tenant-scoped resource reads and writes only that
/// tenant's rows, and sets the tenant key on every row it creates.
pub async fn current_tenant(request: &Request) -> laravel::Result<u64> {
    let _ = request;
    let message = "Say how to find the current tenant in src/udo/hooks.rs.";
    Err(laravel::abort_with(500, message))
}

/// The authenticated user's id, or `None` for a guest. An `ownedBy` resource shows a user only
/// their own rows and stamps their id on the rows they create.
///
/// A route that no guard authenticated (no `auth` middleware, or no `rust.guard`) has a guest,
/// as Laravel's `$request->user()` is `null` there.
pub async fn current_user_id(request: &Request) -> laravel::Result<Option<u64>> {
    if !request.authenticated().await? {
        return Ok(None);
    }
    let user: Option<User> = request.user().await?;
    Ok(user.map(|user| user.id))
}

/// The skeleton's `User` has no tenant key and no soft deletes. Generated resources that reference
/// or eager-load users need this; add `in_tenant` or `without_trashed` if that changes.
impl TenantScope for User {}
