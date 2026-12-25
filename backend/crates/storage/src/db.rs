//! PostgreSQL connection pool, migration runner, health check, and sanitized SQLSTATE mapping.

use std::str::FromStr;
use std::time::Duration;

use mk_domain::DomainError;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

/// Creates a PostgreSQL connection pool with sensible production defaults.
pub async fn connect_pool(database_url: &str, max_connections: u32) -> Result<PgPool, DomainError> {
    let max_conns = max_connections.max(1);
    PgPoolOptions::new()
        .max_connections(max_conns)
        .acquire_timeout(Duration::from_secs(10))
        .connect(database_url)
        .await
        .map_err(map_sqlx_error)
}

/// Runs embedded append-only SQL migrations from `backend/migrations/`.
pub async fn run_migrations(pool: &PgPool) -> Result<(), DomainError> {
    sqlx::migrate!("../../migrations")
        .run(pool)
        .await
        .map_err(|_| DomainError::Internal("database migration failed".to_string()))
}

/// Verifies live PostgreSQL connectivity (`SELECT 1`).
pub async fn health_check(pool: &PgPool) -> Result<(), DomainError> {
    sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(pool)
        .await
        .map(|_| ())
        .map_err(map_sqlx_error)
}

/// Maps `sqlx::Error` into a sanitized `DomainError` without leaking SQL text, parameters,
/// table/constraint internals, or secrets.
pub fn map_sqlx_error(err: sqlx::Error) -> DomainError {
    match err {
        sqlx::Error::RowNotFound => DomainError::NotFound("resource not found".to_string()),
        sqlx::Error::Database(db_err) => match db_err.code().as_deref() {
            Some("23505") => DomainError::Conflict("resource already exists".to_string()),
            Some("23503") => {
                DomainError::Conflict("resource is referenced by existing records".to_string())
            }
            Some("23514") => DomainError::Validation("constraint validation failed".to_string()),
            Some("22003") => DomainError::Overflow,
            Some("22P02") => DomainError::Validation("invalid input syntax".to_string()),
            _ => DomainError::Internal("database operation failed".to_string()),
        },
        _ => DomainError::Internal("database operation failed".to_string()),
    }
}

/// Maps `sqlx::Error` for `DELETE` operations so foreign-key violations clearly map to `Conflict`.
pub(crate) fn map_delete_error(err: sqlx::Error, resource: &str) -> DomainError {
    match err {
        sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23503") => {
            DomainError::Conflict(format!("{resource} is referenced by existing records"))
        }
        other => map_sqlx_error(other),
    }
}

/// Decodes a canonical string column into a domain enum.
pub(crate) fn parse_enum<T: FromStr<Err = DomainError>>(raw: &str) -> Result<T, DomainError> {
    raw.parse::<T>()
        .map_err(|_| DomainError::Internal("corrupted enum value in database".to_string()))
}

/// Converts a PostgreSQL `SMALLINT` (`i16`) closing day into a validated `u8` (`1..=31`).
pub(crate) fn decode_closing_day(raw: i16) -> Result<u8, DomainError> {
    let day = u8::try_from(raw)
        .map_err(|_| DomainError::Internal("corrupted closing_day in database".to_string()))?;
    mk_domain::validate_closing_day(day)
}
