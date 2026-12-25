//! Monthly budgets (`budgets`) repository.

use chrono::{DateTime, Utc};
use mk_domain::{Budget, CategoryDirection, Currency, DomainError};
use rust_decimal::Decimal;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::db::{map_sqlx_error, parse_enum};

/// Input for creating an overall or category-specific monthly budget (`POST /api/budgets`).
#[derive(Debug, Clone)]
pub struct CreateBudgetInput {
    pub category_id: Option<Uuid>,
    pub amount_limit: Decimal,
    pub currency: Currency,
}

/// Repository for `budgets`.
#[derive(Debug, Clone)]
pub struct BudgetRepo {
    pool: PgPool,
}

impl BudgetRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list(&self, user_id: Uuid) -> Result<Vec<Budget>, DomainError> {
        let rows = sqlx::query(
            r#"
            SELECT id, user_id, category_id, amount_limit, currency, created_at, updated_at
            FROM budgets
            WHERE user_id = $1
            ORDER BY (category_id IS NOT NULL) ASC, created_at ASC
            "#,
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_budget).collect()
    }

    pub async fn find_by_id(&self, user_id: Uuid, budget_id: Uuid) -> Result<Budget, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, category_id, amount_limit, currency, created_at, updated_at
            FROM budgets
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(budget_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_budget(&r),
            None => Err(DomainError::NotFound("budget not found".to_string())),
        }
    }

    pub async fn create(
        &self,
        user_id: Uuid,
        input: CreateBudgetInput,
    ) -> Result<Budget, DomainError> {
        if input.amount_limit <= Decimal::ZERO {
            return Err(DomainError::Validation(
                "budget amount_limit must be positive".to_string(),
            ));
        }

        if let Some(category_id) = input.category_id {
            let dir_row: Option<String> = sqlx::query_scalar(
                "SELECT direction FROM categories WHERE id = $1 AND user_id = $2",
            )
            .bind(category_id)
            .bind(user_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

            match dir_row {
                None => return Err(DomainError::NotFound("category not found".to_string())),
                Some(raw_dir) => {
                    let direction: CategoryDirection = parse_enum(&raw_dir)?;
                    if direction != CategoryDirection::Expense {
                        return Err(DomainError::Validation(
                            "budgets can only target expense categories".to_string(),
                        ));
                    }
                }
            }
        }

        let row = sqlx::query(
            r#"
            INSERT INTO budgets (user_id, category_id, amount_limit, currency)
            VALUES ($1, $2, $3, $4)
            RETURNING id, user_id, category_id, amount_limit, currency, created_at, updated_at
            "#,
        )
        .bind(user_id)
        .bind(input.category_id)
        .bind(input.amount_limit)
        .bind(input.currency.as_str())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("budget already exists for this scope".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        row_to_budget(&row)
    }

    pub async fn update(
        &self,
        user_id: Uuid,
        budget_id: Uuid,
        amount_limit: Decimal,
    ) -> Result<Budget, DomainError> {
        if amount_limit <= Decimal::ZERO {
            return Err(DomainError::Validation(
                "budget amount_limit must be positive".to_string(),
            ));
        }

        let row = sqlx::query(
            r#"
            UPDATE budgets
            SET amount_limit = $3
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, category_id, amount_limit, currency, created_at, updated_at
            "#,
        )
        .bind(budget_id)
        .bind(user_id)
        .bind(amount_limit)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_budget(&r),
            None => Err(DomainError::NotFound("budget not found".to_string())),
        }
    }

    pub async fn delete(&self, user_id: Uuid, budget_id: Uuid) -> Result<(), DomainError> {
        let result = sqlx::query("DELETE FROM budgets WHERE id = $1 AND user_id = $2")
            .bind(budget_id)
            .bind(user_id)
            .execute(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("budget not found".to_string()));
        }
        Ok(())
    }
}

fn row_to_budget(row: &sqlx::postgres::PgRow) -> Result<Budget, DomainError> {
    let raw_currency: String = row.try_get("currency").map_err(map_sqlx_error)?;
    let amount_limit: Decimal = row.try_get("amount_limit").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(map_sqlx_error)?;

    Ok(Budget {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
        amount_limit,
        currency: parse_enum(&raw_currency)?,
        created_at,
        updated_at,
    })
}
