//! Lossless raw ingestion archive (`raw_ingestion_events`) repository.
//!
//! SECURITY: Never persist PDF passwords or bank credentials in `raw_payload` or `parse_error`.

use chrono::{DateTime, Utc};
use mk_domain::{DomainError, IngestionSource, IngestionStatus, RawIngestionEvent};
use sqlx::{PgPool, Postgres, QueryBuilder, Row, Transaction as SqlxTx};
use uuid::Uuid;

use crate::crypto::sha256_hex;
use crate::db::{map_sqlx_error, parse_enum};

/// Input for idempotently archiving a raw payload before parsing.
#[derive(Debug, Clone)]
pub struct CreateRawIngestionEventInput {
    pub account_id: Option<Uuid>,
    pub provider_key: String,
    pub source: IngestionSource,
    /// Optional precomputed SHA-256 hex hash; computed from `raw_payload` when `None`.
    pub payload_hash: Option<String>,
    pub raw_payload: String,
    pub parse_status: IngestionStatus,
    pub parse_error: Option<String>,
}

/// Filter criteria for `GET /api/ingestion-events`.
#[derive(Debug, Clone)]
pub struct IngestionEventFilter {
    pub status: Option<IngestionStatus>,
    pub source: Option<IngestionSource>,
    pub page: u32,
    pub per_page: u32,
}

impl Default for IngestionEventFilter {
    fn default() -> Self {
        Self {
            status: None,
            source: None,
            page: 1,
            per_page: 50,
        }
    }
}

/// Repository for `raw_ingestion_events`.
#[derive(Debug, Clone)]
pub struct RawIngestionRepo {
    pool: PgPool,
}

impl RawIngestionRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Idempotently archives a raw payload by `(user_id, provider_key, payload_hash)`.
    ///
    /// Returns `(event, true)` if newly inserted, or `(existing_event, false)` if already archived.
    pub async fn insert_idempotent(
        &self,
        user_id: Uuid,
        input: CreateRawIngestionEventInput,
    ) -> Result<(RawIngestionEvent, bool), DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;
        let res = Self::insert_idempotent_in_tx(&mut tx, user_id, input).await?;
        tx.commit().await.map_err(map_sqlx_error)?;
        Ok(res)
    }

    /// Transactional variant of [`Self::insert_idempotent`] for composable ACID ingestion commits.
    pub async fn insert_idempotent_in_tx(
        tx: &mut SqlxTx<'_, Postgres>,
        user_id: Uuid,
        input: CreateRawIngestionEventInput,
    ) -> Result<(RawIngestionEvent, bool), DomainError> {
        let provider_key = input.provider_key.trim();
        if provider_key.is_empty() {
            return Err(DomainError::Validation(
                "provider_key must not be empty".to_string(),
            ));
        }

        let payload_hash = match input.payload_hash {
            Some(h) if !h.trim().is_empty() => h.trim().to_string(),
            _ => sha256_hex(input.raw_payload.as_bytes()),
        };

        if let Some(account_id) = input.account_id {
            let exists: Option<i32> =
                sqlx::query_scalar("SELECT 1 FROM accounts WHERE id = $1 AND user_id = $2")
                    .bind(account_id)
                    .bind(user_id)
                    .fetch_optional(&mut **tx)
                    .await
                    .map_err(map_sqlx_error)?;
            if exists.is_none() {
                return Err(DomainError::NotFound("account not found".to_string()));
            }
        }

        let inserted = sqlx::query(
            r#"
            INSERT INTO raw_ingestion_events (
                user_id, account_id, provider_key, source, payload_hash, raw_payload, parse_status, parse_error
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            ON CONFLICT (user_id, provider_key, payload_hash) DO NOTHING
            RETURNING id, user_id, account_id, provider_key, source, payload_hash, raw_payload,
                      parse_status, parse_error, reparse_count, created_at, updated_at
            "#,
        )
        .bind(user_id)
        .bind(input.account_id)
        .bind(provider_key)
        .bind(input.source.as_str())
        .bind(&payload_hash)
        .bind(&input.raw_payload)
        .bind(input.parse_status.as_str())
        .bind(&input.parse_error)
        .fetch_optional(&mut **tx)
        .await
        .map_err(map_sqlx_error)?;

        if let Some(row) = inserted {
            return Ok((row_to_raw_ingestion_event(&row)?, true));
        }

        let existing = sqlx::query(
            r#"
            SELECT id, user_id, account_id, provider_key, source, payload_hash, raw_payload,
                   parse_status, parse_error, reparse_count, created_at, updated_at
            FROM raw_ingestion_events
            WHERE user_id = $1 AND provider_key = $2 AND payload_hash = $3
            "#,
        )
        .bind(user_id)
        .bind(provider_key)
        .bind(&payload_hash)
        .fetch_one(&mut **tx)
        .await
        .map_err(map_sqlx_error)?;

        Ok((row_to_raw_ingestion_event(&existing)?, false))
    }

    pub async fn list(
        &self,
        user_id: Uuid,
        filter: IngestionEventFilter,
    ) -> Result<Vec<RawIngestionEvent>, DomainError> {
        if filter.page < 1 || !(1..=500).contains(&filter.per_page) {
            return Err(DomainError::Validation(
                "page must be >= 1 and per_page must be between 1 and 500".to_string(),
            ));
        }

        let offset = i64::from(filter.page - 1) * i64::from(filter.per_page);
        let limit = i64::from(filter.per_page);

        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT id, user_id, account_id, provider_key, source, payload_hash, raw_payload, parse_status, parse_error, reparse_count, created_at, updated_at FROM raw_ingestion_events WHERE user_id = ",
        );
        qb.push_bind(user_id);

        if let Some(status) = filter.status {
            qb.push(" AND parse_status = ");
            qb.push_bind(status.as_str());
        }
        if let Some(source) = filter.source {
            qb.push(" AND source = ");
            qb.push_bind(source.as_str());
        }

        qb.push(" ORDER BY created_at DESC, id DESC LIMIT ");
        qb.push_bind(limit);
        qb.push(" OFFSET ");
        qb.push_bind(offset);

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_raw_ingestion_event).collect()
    }

    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        event_id: Uuid,
    ) -> Result<RawIngestionEvent, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, account_id, provider_key, source, payload_hash, raw_payload,
                   parse_status, parse_error, reparse_count, created_at, updated_at
            FROM raw_ingestion_events
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(event_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_raw_ingestion_event(&r),
            None => Err(DomainError::NotFound(
                "ingestion event not found".to_string(),
            )),
        }
    }

    pub async fn update_parse_outcome(
        &self,
        user_id: Uuid,
        event_id: Uuid,
        parse_status: IngestionStatus,
        parse_error: Option<String>,
        increment_reparse: bool,
    ) -> Result<RawIngestionEvent, DomainError> {
        let inc = i32::from(increment_reparse);
        let row = sqlx::query(
            r#"
            UPDATE raw_ingestion_events
            SET parse_status  = $3,
                parse_error   = $4,
                reparse_count = reparse_count + $5
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, account_id, provider_key, source, payload_hash, raw_payload,
                      parse_status, parse_error, reparse_count, created_at, updated_at
            "#,
        )
        .bind(event_id)
        .bind(user_id)
        .bind(parse_status.as_str())
        .bind(parse_error)
        .bind(inc)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_raw_ingestion_event(&r),
            None => Err(DomainError::NotFound(
                "ingestion event not found".to_string(),
            )),
        }
    }

    /// Lists oldest pending events for `mk-worker` background processing.
    pub async fn list_pending(&self, limit: i64) -> Result<Vec<RawIngestionEvent>, DomainError> {
        let clamped = limit.clamp(1, 500);
        let rows = sqlx::query(
            r#"
            SELECT id, user_id, account_id, provider_key, source, payload_hash, raw_payload,
                   parse_status, parse_error, reparse_count, created_at, updated_at
            FROM raw_ingestion_events
            WHERE parse_status = 'pending'
            ORDER BY created_at ASC, id ASC
            LIMIT $1
            "#,
        )
        .bind(clamped)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_raw_ingestion_event).collect()
    }
}

fn row_to_raw_ingestion_event(
    row: &sqlx::postgres::PgRow,
) -> Result<RawIngestionEvent, DomainError> {
    let raw_source: String = row.try_get("source").map_err(map_sqlx_error)?;
    let raw_status: String = row.try_get("parse_status").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(map_sqlx_error)?;

    Ok(RawIngestionEvent {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        account_id: row.try_get("account_id").map_err(map_sqlx_error)?,
        provider_key: row.try_get("provider_key").map_err(map_sqlx_error)?,
        source: parse_enum(&raw_source)?,
        payload_hash: row.try_get("payload_hash").map_err(map_sqlx_error)?,
        raw_payload: row.try_get("raw_payload").map_err(map_sqlx_error)?,
        parse_status: parse_enum(&raw_status)?,
        parse_error: row.try_get("parse_error").map_err(map_sqlx_error)?,
        reparse_count: row.try_get("reparse_count").map_err(map_sqlx_error)?,
        created_at,
        updated_at,
    })
}
