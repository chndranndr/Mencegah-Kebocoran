//! User identity and profile persistence (`users`) with atomic starter Kakeibo category seeding.

use chrono::{DateTime, Utc};
use mk_domain::{validate_closing_day, CategoryDirection, Currency, DomainError, User};
use sqlx::{PgPool, Postgres, Row, Transaction as SqlxTx};
use uuid::Uuid;

use crate::db::{decode_closing_day, map_sqlx_error, parse_enum};

/// Input for creating a new user account alongside starter Indonesian Kakeibo categories.
#[derive(Clone)]
pub struct CreateUserInput {
    pub email: String,
    pub password_hash: String,
    pub default_currency: Currency,
    pub closing_day: u8,
}

impl std::fmt::Debug for CreateUserInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreateUserInput")
            .field("email", &self.email)
            .field("password_hash", &"[REDACTED]")
            .field("default_currency", &self.default_currency)
            .field("closing_day", &self.closing_day)
            .finish()
    }
}

/// Input for updating mutable user profile preferences (`PATCH /api/me`).
#[derive(Debug, Clone, Default)]
pub struct UpdateUserProfileInput {
    pub default_currency: Option<Currency>,
    pub closing_day: Option<u8>,
}

/// Internal authentication lookup record containing the PHC Argon2id hash.
///
/// SECURITY: Never serialize this struct in HTTP responses or log its contents.
#[derive(Clone)]
pub struct UserAuthRecord {
    pub user: User,
    pub password_hash: String,
}

impl std::fmt::Debug for UserAuthRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UserAuthRecord")
            .field("user", &self.user)
            .field("password_hash", &"[REDACTED]")
            .finish()
    }
}

/// Starter Indonesian Kakeibo categories seeded atomically on user registration
/// (`docs/generated/api-contract.md` §5.1.2).
const STARTER_EXPENSE_CATEGORIES: &[(&str, &[&str])] = &[
    (
        "Makanan & Minuman",
        &["Kopi & Jajan", "Makan Harian", "Belanja Dapur"],
    ),
    (
        "Transportasi",
        &["Bensin & Parkir", "Transportasi Online", "Tol"],
    ),
    ("Tagihan & Utilitas", &["Listrik & Air", "Internet & Pulsa"]),
    ("Belanja", &["Kebutuhan Rumah", "E-Commerce"]),
    ("Biaya Admin Bank", &[]),
    ("Kesehatan", &[]),
    ("Hiburan", &[]),
    ("Lainnya", &[]),
];

const STARTER_INCOME_CATEGORIES: &[&str] = &["Gaji", "Bunga & Cashback", "Pendapatan Lainnya"];

/// Repository for `users`.
#[derive(Debug, Clone)]
pub struct UserRepo {
    pool: PgPool,
}

impl UserRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Creates a user and atomically seeds all starter Indonesian Kakeibo categories
    /// (including `Biaya Admin Bank`) inside a single PostgreSQL ACID transaction.
    pub async fn create_with_starter_categories(
        &self,
        input: CreateUserInput,
    ) -> Result<User, DomainError> {
        let email = input.email.trim().to_ascii_lowercase();
        if email.is_empty() || !email.contains('@') {
            return Err(DomainError::Validation("invalid email address".to_string()));
        }
        if input.password_hash.trim().is_empty() {
            return Err(DomainError::Validation(
                "password hash must not be empty".to_string(),
            ));
        }
        let closing_day = validate_closing_day(input.closing_day)?;

        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let row = sqlx::query(
            r#"
            INSERT INTO users (email, password_hash, default_currency, closing_day)
            VALUES ($1, $2, $3, $4)
            RETURNING id, email, default_currency, closing_day, created_at, updated_at
            "#,
        )
        .bind(&email)
        .bind(&input.password_hash)
        .bind(input.default_currency.as_str())
        .bind(i16::from(closing_day))
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("email is already registered".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        let user = row_to_user(&row)?;
        seed_starter_categories(&mut tx, user.id).await?;
        tx.commit().await.map_err(map_sqlx_error)?;

        Ok(user)
    }

    /// Looks up a user and password hash by case-insensitive email for login verification.
    pub async fn find_auth_by_email(
        &self,
        email: &str,
    ) -> Result<Option<UserAuthRecord>, DomainError> {
        let normalized = email.trim().to_ascii_lowercase();
        let row = sqlx::query(
            r#"
            SELECT id, email, password_hash, default_currency, closing_day, created_at, updated_at
            FROM users
            WHERE lower(btrim(email)) = $1
            "#,
        )
        .bind(&normalized)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => {
                let user = row_to_user(&r)?;
                let password_hash: String = r.try_get("password_hash").map_err(map_sqlx_error)?;
                Ok(Some(UserAuthRecord {
                    user,
                    password_hash,
                }))
            }
            None => Ok(None),
        }
    }

    /// Fetches a user profile by UUID.
    pub async fn find_by_id(&self, user_id: Uuid) -> Result<User, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, email, default_currency, closing_day, created_at, updated_at
            FROM users
            WHERE id = $1
            "#,
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_user(&r),
            None => Err(DomainError::NotFound("user not found".to_string())),
        }
    }

    /// Updates mutable user profile preferences (`default_currency`, `closing_day`).
    pub async fn update_profile(
        &self,
        user_id: Uuid,
        input: UpdateUserProfileInput,
    ) -> Result<User, DomainError> {
        let closing_day = match input.closing_day {
            Some(day) => Some(i16::from(validate_closing_day(day)?)),
            None => None,
        };
        let default_currency = input.default_currency.map(Currency::as_str);

        let row = sqlx::query(
            r#"
            UPDATE users
            SET default_currency = COALESCE($2, default_currency),
                closing_day      = COALESCE($3, closing_day)
            WHERE id = $1
            RETURNING id, email, default_currency, closing_day, created_at, updated_at
            "#,
        )
        .bind(user_id)
        .bind(default_currency)
        .bind(closing_day)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_user(&r),
            None => Err(DomainError::NotFound("user not found".to_string())),
        }
    }

    /// Lists all user IDs (used by `mk-worker` for scheduled daily `asset_snapshots`).
    pub async fn list_all_ids(&self) -> Result<Vec<Uuid>, DomainError> {
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM users ORDER BY created_at ASC, id ASC")
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)
    }

    /// Deletes a user and cascades all owned records (primarily for cleanup/testing).
    ///
    /// Deletes the user's `transactions` first (cascading `transaction_splits`) so the
    /// `ON DELETE RESTRICT` constraint on `transaction_splits.category_id` does not race
    /// with cascading deletes from `categories`.
    pub async fn delete(&self, user_id: Uuid) -> Result<(), DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;
        sqlx::query("DELETE FROM transactions WHERE user_id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx_error)?;

        let result = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx_error)?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("user not found".to_string()));
        }
        tx.commit().await.map_err(map_sqlx_error)?;
        Ok(())
    }
}

async fn seed_starter_categories(
    tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
) -> Result<(), DomainError> {
    for (parent_name, children) in STARTER_EXPENSE_CATEGORIES {
        let parent_id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO categories (user_id, parent_id, name, direction)
            VALUES ($1, NULL, $2, $3)
            RETURNING id
            "#,
        )
        .bind(user_id)
        .bind(*parent_name)
        .bind(CategoryDirection::Expense.as_str())
        .fetch_one(&mut **tx)
        .await
        .map_err(map_sqlx_error)?;

        for child_name in *children {
            sqlx::query(
                r#"
                INSERT INTO categories (user_id, parent_id, name, direction)
                VALUES ($1, $2, $3, $4)
                "#,
            )
            .bind(user_id)
            .bind(parent_id)
            .bind(*child_name)
            .bind(CategoryDirection::Expense.as_str())
            .execute(&mut **tx)
            .await
            .map_err(map_sqlx_error)?;
        }
    }

    for income_name in STARTER_INCOME_CATEGORIES {
        sqlx::query(
            r#"
            INSERT INTO categories (user_id, parent_id, name, direction)
            VALUES ($1, NULL, $2, $3)
            "#,
        )
        .bind(user_id)
        .bind(*income_name)
        .bind(CategoryDirection::Income.as_str())
        .execute(&mut **tx)
        .await
        .map_err(map_sqlx_error)?;
    }

    Ok(())
}

fn row_to_user(row: &sqlx::postgres::PgRow) -> Result<User, DomainError> {
    let id: Uuid = row.try_get("id").map_err(map_sqlx_error)?;
    let email: String = row.try_get("email").map_err(map_sqlx_error)?;
    let raw_currency: String = row.try_get("default_currency").map_err(map_sqlx_error)?;
    let raw_closing_day: i16 = row.try_get("closing_day").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(map_sqlx_error)?;

    Ok(User {
        id,
        email,
        default_currency: parse_enum(&raw_currency)?,
        closing_day: decode_closing_day(raw_closing_day)?,
        created_at,
        updated_at,
    })
}
