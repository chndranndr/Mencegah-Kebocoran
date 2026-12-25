//! Split-aware dashboard summary, daily cashflow calendar, and budget aggregation queries.
//!
//! All monetary totals use exact PostgreSQL `NUMERIC(18,2)` mapped directly to `rust_decimal::Decimal`.
//! Internal `transfer` transactions are excluded from income/expense cashflow totals.

use chrono::{DateTime, NaiveDate, Utc};
use mk_domain::{CategoryDirection, DomainError};
use rust_decimal::Decimal;
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db::{map_sqlx_error, parse_enum};

/// Aggregated category total row for dashboard summary breakdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CategoryTotalRow {
    pub category_id: Option<Uuid>,
    pub category_name: String,
    pub direction: CategoryDirection,
    pub total_idr: Decimal,
    pub transaction_count: i64,
}

/// Summary totals and category breakdown for a billing period (`GET /api/dashboard/summary`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeriodSummaryData {
    pub total_income_idr: Decimal,
    pub total_expense_idr: Decimal,
    pub category_totals: Vec<CategoryTotalRow>,
}

/// Daily cashflow row for `GET /api/dashboard/calendar`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DailyCashflowRow {
    pub date: NaiveDate,
    pub income_idr: Decimal,
    pub expense_idr: Decimal,
    pub transaction_count: i64,
}

/// Expense total per category (with parent link) for budget utilization (`GET /api/budgets`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CategoryExpenseRow {
    pub category_id: Option<Uuid>,
    pub parent_id: Option<Uuid>,
    pub total_idr: Decimal,
}

/// Repository for read-only analytical aggregations over the ledger.
#[derive(Debug, Clone)]
pub struct AnalyticsRepo {
    pool: PgPool,
}

impl AnalyticsRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Computes total income, total expense, and split-aware category breakdown in IDR
    /// for `[start, end_exclusive)`. Internal transfers are excluded.
    pub async fn period_summary(
        &self,
        user_id: Uuid,
        start: DateTime<Utc>,
        end_exclusive: DateTime<Utc>,
        group_id: Option<Uuid>,
    ) -> Result<PeriodSummaryData, DomainError> {
        let mut totals_qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT
                COALESCE(SUM(CASE WHEN t.kind = 'income' THEN t.idr_amount ELSE 0.00 END), 0.00)::NUMERIC(18,2) AS total_income_idr,
                COALESCE(SUM(CASE WHEN t.kind = 'expense' THEN t.idr_amount ELSE 0.00 END), 0.00)::NUMERIC(18,2) AS total_expense_idr
            FROM transactions t
            INNER JOIN accounts a ON a.id = t.account_id
            WHERE t.user_id = 
            "#,
        );
        totals_qb.push_bind(user_id);
        totals_qb.push(" AND t.kind IN ('income', 'expense') AND t.occurred_at >= ");
        totals_qb.push_bind(start);
        totals_qb.push(" AND t.occurred_at < ");
        totals_qb.push_bind(end_exclusive);
        if let Some(gid) = group_id {
            totals_qb.push(" AND a.group_id = ");
            totals_qb.push_bind(gid);
        }

        let totals_row = totals_qb
            .build()
            .fetch_one(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let total_income_idr: Decimal = totals_row
            .try_get("total_income_idr")
            .map_err(map_sqlx_error)?;
        let total_expense_idr: Decimal = totals_row
            .try_get("total_expense_idr")
            .map_err(map_sqlx_error)?;

        // Split-aware breakdown: for split transactions attribute proportional IDR amount
        // to each split's category_id; for unsplit transactions attribute t.idr_amount to t.category_id.
        let mut cat_qb = QueryBuilder::<Postgres>::new(
            r#"
            WITH effective_lines AS (
                SELECT
                    t.id AS tx_id,
                    t.kind AS direction,
                    t.category_id AS category_id,
                    t.idr_amount AS amount_idr
                FROM transactions t
                INNER JOIN accounts a ON a.id = t.account_id
                WHERE t.user_id = 
            "#,
        );
        cat_qb.push_bind(user_id);
        cat_qb.push(" AND t.kind IN ('income', 'expense') AND t.occurred_at >= ");
        cat_qb.push_bind(start);
        cat_qb.push(" AND t.occurred_at < ");
        cat_qb.push_bind(end_exclusive);
        if let Some(gid) = group_id {
            cat_qb.push(" AND a.group_id = ");
            cat_qb.push_bind(gid);
        }
        cat_qb.push(
            r#"
                AND NOT EXISTS (
                    SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id
                )
                UNION ALL
                SELECT
                    t.id AS tx_id,
                    t.kind AS direction,
                    s.category_id AS category_id,
                    ROUND(s.amount * t.idr_amount / t.amount, 2)::NUMERIC(18,2) AS amount_idr
                FROM transactions t
                INNER JOIN accounts a ON a.id = t.account_id
                INNER JOIN transaction_splits s ON s.transaction_id = t.id
                WHERE t.user_id = 
            "#,
        );
        cat_qb.push_bind(user_id);
        cat_qb.push(" AND t.kind IN ('income', 'expense') AND t.occurred_at >= ");
        cat_qb.push_bind(start);
        cat_qb.push(" AND t.occurred_at < ");
        cat_qb.push_bind(end_exclusive);
        if let Some(gid) = group_id {
            cat_qb.push(" AND a.group_id = ");
            cat_qb.push_bind(gid);
        }
        cat_qb.push(
            r#"
            )
            SELECT
                e.category_id,
                COALESCE(c.name, 'Belum Dikategorikan') AS category_name,
                e.direction,
                COALESCE(SUM(e.amount_idr), 0.00)::NUMERIC(18,2) AS total_idr,
                COUNT(DISTINCT e.tx_id)::BIGINT AS transaction_count
            FROM effective_lines e
            LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = 
            "#,
        );
        cat_qb.push_bind(user_id);
        cat_qb.push(
            r#"
            GROUP BY e.category_id, c.name, e.direction
            ORDER BY e.direction ASC, total_idr DESC, category_name ASC
            "#,
        );

        let cat_rows = cat_qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let mut category_totals = Vec::with_capacity(cat_rows.len());
        for row in &cat_rows {
            let raw_dir: String = row.try_get("direction").map_err(map_sqlx_error)?;
            category_totals.push(CategoryTotalRow {
                category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
                category_name: row.try_get("category_name").map_err(map_sqlx_error)?,
                direction: parse_enum(&raw_dir)?,
                total_idr: row.try_get("total_idr").map_err(map_sqlx_error)?,
                transaction_count: row.try_get("transaction_count").map_err(map_sqlx_error)?,
            });
        }

        Ok(PeriodSummaryData {
            total_income_idr,
            total_expense_idr,
            category_totals,
        })
    }

    /// Aggregates daily UTC income/expense totals in IDR for `[start, end_exclusive)`.
    /// Internal transfers are excluded.
    pub async fn daily_cashflow(
        &self,
        user_id: Uuid,
        start: DateTime<Utc>,
        end_exclusive: DateTime<Utc>,
        group_id: Option<Uuid>,
    ) -> Result<Vec<DailyCashflowRow>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT
                (t.occurred_at AT TIME ZONE 'UTC')::DATE AS day,
                COALESCE(SUM(CASE WHEN t.kind = 'income' THEN t.idr_amount ELSE 0.00 END), 0.00)::NUMERIC(18,2) AS income_idr,
                COALESCE(SUM(CASE WHEN t.kind = 'expense' THEN t.idr_amount ELSE 0.00 END), 0.00)::NUMERIC(18,2) AS expense_idr,
                COUNT(*)::BIGINT AS transaction_count
            FROM transactions t
            INNER JOIN accounts a ON a.id = t.account_id
            WHERE t.user_id = 
            "#,
        );
        qb.push_bind(user_id);
        qb.push(" AND t.kind IN ('income', 'expense') AND t.occurred_at >= ");
        qb.push_bind(start);
        qb.push(" AND t.occurred_at < ");
        qb.push_bind(end_exclusive);
        if let Some(gid) = group_id {
            qb.push(" AND a.group_id = ");
            qb.push_bind(gid);
        }
        qb.push(" GROUP BY day ORDER BY day ASC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(DailyCashflowRow {
                date: row.try_get("day").map_err(map_sqlx_error)?,
                income_idr: row.try_get("income_idr").map_err(map_sqlx_error)?,
                expense_idr: row.try_get("expense_idr").map_err(map_sqlx_error)?,
                transaction_count: row.try_get("transaction_count").map_err(map_sqlx_error)?,
            });
        }
        Ok(out)
    }

    /// Aggregates split-aware expense totals in IDR per category (with `parent_id`)
    /// for `[start, end_exclusive)`.
    pub async fn expense_totals_by_category_idr(
        &self,
        user_id: Uuid,
        start: DateTime<Utc>,
        end_exclusive: DateTime<Utc>,
    ) -> Result<Vec<CategoryExpenseRow>, DomainError> {
        let rows = sqlx::query(
            r#"
            WITH expense_lines AS (
                SELECT
                    t.category_id AS category_id,
                    t.idr_amount AS amount_idr
                FROM transactions t
                WHERE t.user_id = $1
                  AND t.kind = 'expense'
                  AND t.occurred_at >= $2
                  AND t.occurred_at < $3
                  AND NOT EXISTS (
                      SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id
                  )
                UNION ALL
                SELECT
                    s.category_id AS category_id,
                    ROUND(s.amount * t.idr_amount / t.amount, 2)::NUMERIC(18,2) AS amount_idr
                FROM transactions t
                INNER JOIN transaction_splits s ON s.transaction_id = t.id
                WHERE t.user_id = $1
                  AND t.kind = 'expense'
                  AND t.occurred_at >= $2
                  AND t.occurred_at < $3
            )
            SELECT
                e.category_id,
                c.parent_id,
                COALESCE(SUM(e.amount_idr), 0.00)::NUMERIC(18,2) AS total_idr
            FROM expense_lines e
            LEFT JOIN categories c ON c.id = e.category_id
            GROUP BY e.category_id, c.parent_id
            "#,
        )
        .bind(user_id)
        .bind(start)
        .bind(end_exclusive)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(CategoryExpenseRow {
                category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
                parent_id: row.try_get("parent_id").map_err(map_sqlx_error)?,
                total_idr: row.try_get("total_idr").map_err(map_sqlx_error)?,
            });
        }
        Ok(out)
    }
}
