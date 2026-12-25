//! Layer 2 PostgreSQL (`sqlx`) persistence and `AES-256-GCM` credential encryption boundary.
//!
//! Allowed internal dependency: `mk-domain` only.

pub mod crypto;
pub mod db;
pub mod repos;

use mk_domain::IngestionSource;

pub use crypto::{
    decrypt_aes256_gcm, encrypt_aes256_gcm, hash_password, sha256_hex, verify_password,
    EncryptionKey,
};
pub use db::{connect_pool, health_check, map_sqlx_error, run_migrations};
pub use repos::*;

/// RFC 7396-style tri-state field wrapper for `PATCH` updates:
/// omitting a key leaves the SQL column unchanged, explicit `null` clears it to SQL `NULL`,
/// and `Value(T)` sets the new value.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum PatchField<T> {
    #[default]
    Missing,
    Null,
    Value(T),
}

/// Metadata persisted before parsing in `raw_ingestion_events` (FR-10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawIngestionRecord {
    pub provider_key: String,
    pub source: IngestionSource,
    pub payload: String,
}
