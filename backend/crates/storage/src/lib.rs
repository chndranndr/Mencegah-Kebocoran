//! Layer 2 PostgreSQL (`sqlx`) persistence and `AES-256-GCM` credential encryption boundary.
//!
//! Allowed internal dependency: `mk-domain` only.

use mk_domain::IngestionSource;

/// Metadata persisted before parsing in `raw_ingestion_events` (FR-10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawIngestionRecord {
    pub provider_key: String,
    pub source: IngestionSource,
    pub payload: String,
}
