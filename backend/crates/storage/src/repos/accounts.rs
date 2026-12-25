//! Account groups (`account_groups`) and financial accounts (`accounts`) repositories.

use chrono::{DateTime, Utc};
use mk_domain::{Account, AccountGroup, AccountType, Currency, DomainError};
use rust_decimal::Decimal;
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db::{map_delete_error, map_sqlx_error, parse_enum};
use crate::PatchField;

/// Filter criteria for listing user accounts (`GET /api/accounts`).
#[derive(Debug, Clone, Default)]
pub struct AccountFilter {
    pub group_id: Option<Uuid>,
    pub account_type: Option<AccountType>,
}

/// Input for creating a new financial account (`POST /api/accounts`).
#[derive(Debug, Clone)]
pub struct CreateAccountInput {
    pub name: String,
    pub account_type: AccountType,
    pub currency: Currency,
    pub initial_balance: Decimal,
    pub group_id: Option<Uuid>,
    pub institution: Option<String>,
}

/// Input for patching mutable account metadata (`PATCH /api/accounts/:id`).
#[derive(Debug, Clone, Default)]
pub struct UpdateAccountInput {
    pub name: Option<String>,
    pub group_id: PatchField<Uuid>,
    pub institution: PatchField<String>,
}

/// Repository for `account_groups`.
#[derive(Debug, Clone)]
pub struct AccountGroupRepo {
    pool: PgPool,
}

impl AccountGroupRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list(&self, user_id: Uuid) -> Result<Vec<AccountGroup>, DomainError> {
        let rows = sqlx::query(
            r#"
            SELECT id, user_id, name, created_at
            FROM account_groups
            WHERE user_id = $1
            ORDER BY created_at ASC, name ASC
            "#,
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_account_group).collect()
    }

    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        group_id: Uuid,
    ) -> Result<AccountGroup, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, name, created_at
            FROM account_groups
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(group_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_account_group(&r),
            None => Err(DomainError::NotFound("account group not found".to_string())),
        }
    }

    pub async fn create(&self, user_id: Uuid, name: &str) -> Result<AccountGroup, DomainError> {
        let trimmed = validate_group_name(name)?;
        let row = sqlx::query(
            r#"
            INSERT INTO account_groups (user_id, name)
            VALUES ($1, $2)
            RETURNING id, user_id, name, created_at
            "#,
        )
        .bind(user_id)
        .bind(trimmed)
        .fetch_one(&self.pool)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("account group name already exists".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        row_to_account_group(&row)
    }

    pub async fn update(
        &self,
        user_id: Uuid,
        group_id: Uuid,
        name: &str,
    ) -> Result<AccountGroup, DomainError> {
        let trimmed = validate_group_name(name)?;
        let row = sqlx::query(
            r#"
            UPDATE account_groups
            SET name = $3
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, name, created_at
            "#,
        )
        .bind(group_id)
        .bind(user_id)
        .bind(trimmed)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("account group name already exists".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        match row {
            Some(r) => row_to_account_group(&r),
            None => Err(DomainError::NotFound("account group not found".to_string())),
        }
    }

    pub async fn delete(&self, user_id: Uuid, group_id: Uuid) -> Result<(), DomainError> {
        let result = sqlx::query("DELETE FROM account_groups WHERE id = $1 AND user_id = $2")
            .bind(group_id)
            .bind(user_id)
            .execute(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("account group not found".to_string()));
        }
        Ok(())
    }
}

/// Repository for `accounts`.
#[derive(Debug, Clone)]
pub struct AccountRepo {
    pool: PgPool,
}

impl AccountRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list(
        &self,
        user_id: Uuid,
        filter: AccountFilter,
    ) -> Result<Vec<Account>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at FROM accounts WHERE user_id = ",
        );
        qb.push_bind(user_id);

        if let Some(group_id) = filter.group_id {
            qb.push(" AND group_id = ");
            qb.push_bind(group_id);
        }
        if let Some(account_type) = filter.account_type {
            qb.push(" AND account_type = ");
            qb.push_bind(account_type.as_str());
        }
        qb.push(" ORDER BY created_at ASC, name ASC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_account).collect()
    }

    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        account_id: Uuid,
    ) -> Result<Account, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
            FROM accounts
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(account_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_account(&r),
            None => Err(DomainError::NotFound("account not found".to_string())),
        }
    }

    pub async fn create(
        &self,
        user_id: Uuid,
        input: CreateAccountInput,
    ) -> Result<Account, DomainError> {
        let name = validate_account_name(&input.name)?;
        let institution = normalize_optional_text(input.institution);

        if let Some(group_id) = input.group_id {
            ensure_group_owned(&self.pool, user_id, group_id).await?;
        }

        let row = sqlx::query(
            r#"
            INSERT INTO accounts (user_id, group_id, name, account_type, currency, balance, institution)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
            "#,
        )
        .bind(user_id)
        .bind(input.group_id)
        .bind(name)
        .bind(input.account_type.as_str())
        .bind(input.currency.as_str())
        .bind(input.initial_balance)
        .bind(institution)
        .fetch_one(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        row_to_account(&row)
    }

    pub async fn update(
        &self,
        user_id: Uuid,
        account_id: Uuid,
        input: UpdateAccountInput,
    ) -> Result<Account, DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let existing = sqlx::query(
            r#"
            SELECT id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
            FROM accounts
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(account_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing {
            Some(r) => row_to_account(&r)?,
            None => return Err(DomainError::NotFound("account not found".to_string())),
        };

        let new_name = match input.name {
            Some(n) => validate_account_name(&n)?.to_string(),
            None => existing.name,
        };

        let new_group_id = match input.group_id {
            PatchField::Missing => existing.group_id,
            PatchField::Null => None,
            PatchField::Value(gid) => {
                let exists: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM account_groups WHERE id = $1 AND user_id = $2)",
                )
                .bind(gid)
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(map_sqlx_error)?;
                if !exists {
                    return Err(DomainError::NotFound("account group not found".to_string()));
                }
                Some(gid)
            }
        };

        let new_institution = match input.institution {
            PatchField::Missing => existing.institution,
            PatchField::Null => None,
            PatchField::Value(inst) => normalize_optional_text(Some(inst)),
        };

        let row = sqlx::query(
            r#"
            UPDATE accounts
            SET name        = $3,
                group_id    = $4,
                institution = $5
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
            "#,
        )
        .bind(account_id)
        .bind(user_id)
        .bind(new_name)
        .bind(new_group_id)
        .bind(new_institution)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        tx.commit().await.map_err(map_sqlx_error)?;
        row_to_account(&row)
    }

    pub async fn delete(&self, user_id: Uuid, account_id: Uuid) -> Result<(), DomainError> {
        let result = sqlx::query("DELETE FROM accounts WHERE id = $1 AND user_id = $2")
            .bind(account_id)
            .bind(user_id)
            .execute(&self.pool)
            .await
            .map_err(|err| map_delete_error(err, "account"))?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("account not found".to_string()));
        }
        Ok(())
    }
}

async fn ensure_group_owned(
    pool: &PgPool,
    user_id: Uuid,
    group_id: Uuid,
) -> Result<(), DomainError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM account_groups WHERE id = $1 AND user_id = $2)",
    )
    .bind(group_id)
    .bind(user_id)
    .fetch_one(pool)
    .await
    .map_err(map_sqlx_error)?;

    if !exists {
        return Err(DomainError::NotFound("account group not found".to_string()));
    }
    Ok(())
}

fn validate_group_name(name: &str) -> Result<&str, DomainError> {
    let trimmed = name.trim();
    let len = trimmed.chars().count();
    if !(1..=100).contains(&len) {
        return Err(DomainError::Validation(
            "account group name must be between 1 and 100 characters".to_string(),
        ));
    }
    Ok(trimmed)
}

fn validate_account_name(name: &str) -> Result<&str, DomainError> {
    let trimmed = name.trim();
    let len = trimmed.chars().count();
    if !(1..=120).contains(&len) {
        return Err(DomainError::Validation(
            "account name must be between 1 and 120 characters".to_string(),
        ));
    }
    Ok(trimmed)
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

pub(crate) fn row_to_account_group(
    row: &sqlx::postgres::PgRow,
) -> Result<AccountGroup, DomainError> {
    Ok(AccountGroup {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        name: row.try_get("name").map_err(map_sqlx_error)?,
        created_at: row.try_get("created_at").map_err(map_sqlx_error)?,
    })
}

pub(crate) fn row_to_account(row: &sqlx::postgres::PgRow) -> Result<Account, DomainError> {
    let raw_type: String = row.try_get("account_type").map_err(map_sqlx_error)?;
    let raw_currency: String = row.try_get("currency").map_err(map_sqlx_error)?;
    let balance: Decimal = row.try_get("balance").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(map_sqlx_error)?;

    Ok(Account {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        group_id: row.try_get("group_id").map_err(map_sqlx_error)?,
        name: row.try_get("name").map_err(map_sqlx_error)?,
        account_type: parse_enum(&raw_type)?,
        currency: parse_enum(&raw_currency)?,
        balance,
        institution: row.try_get("institution").map_err(map_sqlx_error)?,
        created_at,
        updated_at,
    })
}
