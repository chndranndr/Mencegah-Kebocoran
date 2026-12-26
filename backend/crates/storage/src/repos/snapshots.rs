//! Daily asset snapshots (`asset_snapshots`) repository for net worth trends.

use chrono::{DateTime, NaiveDate, Utc};
use mk_domain::{AccountType, AssetSnapshot, Currency, DomainError, Money};
use rust_decimal::Decimal;
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db::{map_sqlx_error, parse_enum};
use crate::repos::accounts::row_to_account;
use crate::repos::exchange_rates::ExchangeRateRepo;

/// Snapshot row joined with account display metadata (`GET /api/snapshots`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotWithAccount {
    pub snapshot: AssetSnapshot,
    pub account_name: String,
    pub account_type: AccountType,
}

/// Summary returned after capturing a user's daily snapshot (`POST /api/snapshots/trigger`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotCaptureResult {
    pub snapshot_date: NaiveDate,
    pub count: usize,
    pub net_worth_idr: Decimal,
}

/// Repository for `asset_snapshots`.
#[derive(Debug, Clone)]
pub struct SnapshotRepo {
    pool: PgPool,
}

impl SnapshotRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists snapshots for a user from an optional inclusive start date, optionally scoped to an account group.
    pub async fn list_range(
        &self,
        user_id: Uuid,
        from_date: Option<NaiveDate>,
        group_id: Option<Uuid>,
    ) -> Result<Vec<SnapshotWithAccount>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT s.id, s.user_id, s.account_id, s.snapshot_date, s.balance, s.currency, s.idr_balance, s.created_at,
                   a.name AS account_name, a.account_type AS account_type
            FROM asset_snapshots s
            INNER JOIN accounts a ON a.id = s.account_id
            WHERE s.user_id = 
            "#,
        );
        qb.push_bind(user_id);

        if let Some(from) = from_date {
            qb.push(" AND s.snapshot_date >= ");
            qb.push_bind(from);
        }
        if let Some(gid) = group_id {
            qb.push(" AND a.group_id = ");
            qb.push_bind(gid);
        }
        qb.push(" ORDER BY s.snapshot_date ASC, a.name ASC, s.account_id ASC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_snapshot_with_account).collect()
    }

    /// Idempotently captures (upserts) one snapshot per account owned by `user_id` for `snapshot_date`
    /// inside a single PostgreSQL ACID transaction.
    pub async fn capture_for_user(
        &self,
        user_id: Uuid,
        snapshot_date: NaiveDate,
    ) -> Result<SnapshotCaptureResult, DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let account_rows = sqlx::query(
            r#"
            SELECT id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
            FROM accounts
            WHERE user_id = $1
            ORDER BY id ASC
            FOR SHARE
            "#,
        )
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        let mut net_worth = Money::zero(Currency::Idr);
        let mut count = 0usize;

        for row in &account_rows {
            let account = row_to_account(row)?;
            let rate = ExchangeRateRepo::get_rate_in_tx(&mut tx, user_id, account.currency).await?;
            let idr_money = account.balance_money().convert_to_idr(rate)?;
            net_worth = net_worth.checked_add(idr_money)?;

            sqlx::query(
                r#"
                INSERT INTO asset_snapshots (user_id, account_id, snapshot_date, balance, currency, idr_balance)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (account_id, snapshot_date) DO UPDATE
                    SET balance     = EXCLUDED.balance,
                        currency    = EXCLUDED.currency,
                        idr_balance = EXCLUDED.idr_balance
                "#,
            )
            .bind(user_id)
            .bind(account.id)
            .bind(snapshot_date)
            .bind(account.balance)
            .bind(account.currency.as_str())
            .bind(idr_money.amount())
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx_error)?;

            count += 1;
        }

        tx.commit().await.map_err(map_sqlx_error)?;

        Ok(SnapshotCaptureResult {
            snapshot_date,
            count,
            net_worth_idr: net_worth.amount(),
        })
    }
}

fn row_to_snapshot_with_account(
    row: &sqlx::postgres::PgRow,
) -> Result<SnapshotWithAccount, DomainError> {
    let raw_currency: String = row.try_get("currency").map_err(map_sqlx_error)?;
    let raw_account_type: String = row.try_get("account_type").map_err(map_sqlx_error)?;
    let snapshot_date: NaiveDate = row.try_get("snapshot_date").map_err(map_sqlx_error)?;
    let balance: Decimal = row.try_get("balance").map_err(map_sqlx_error)?;
    let idr_balance: Decimal = row.try_get("idr_balance").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;

    Ok(SnapshotWithAccount {
        snapshot: AssetSnapshot {
            id: row.try_get("id").map_err(map_sqlx_error)?,
            user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
            account_id: row.try_get("account_id").map_err(map_sqlx_error)?,
            snapshot_date,
            balance,
            currency: parse_enum(&raw_currency)?,
            idr_balance,
            created_at,
        },
        account_name: row.try_get("account_name").map_err(map_sqlx_error)?,
        account_type: parse_enum(&raw_account_type)?,
    })
}
