//! 2-level Kakeibo categories (`categories`) and priority-ordered auto-categorization rules
//! (`category_rules`) repositories.

use chrono::{DateTime, Utc};
use mk_domain::{
    Category, CategoryDirection, CategoryRule, DomainError, RuleMatchType, RuleTargetField,
};
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use uuid::Uuid;

use crate::db::{map_delete_error, map_sqlx_error, parse_enum};
use crate::PatchField;

/// Input for creating a category (`POST /api/categories`).
#[derive(Debug, Clone)]
pub struct CreateCategoryInput {
    pub name: String,
    pub direction: CategoryDirection,
    pub parent_id: Option<Uuid>,
}

/// Input for updating a category (`PATCH /api/categories/:id`).
#[derive(Debug, Clone, Default)]
pub struct UpdateCategoryInput {
    pub name: Option<String>,
    pub parent_id: PatchField<Uuid>,
}

/// Input for creating a category rule (`POST /api/category-rules`).
#[derive(Debug, Clone)]
pub struct CreateCategoryRuleInput {
    pub category_id: Uuid,
    pub priority: i32,
    pub match_type: RuleMatchType,
    pub pattern: String,
    pub field: RuleTargetField,
    pub is_active: bool,
}

/// Input for patching a category rule (`PATCH /api/category-rules/:id`).
#[derive(Debug, Clone, Default)]
pub struct UpdateCategoryRuleInput {
    pub category_id: Option<Uuid>,
    pub priority: Option<i32>,
    pub match_type: Option<RuleMatchType>,
    pub pattern: Option<String>,
    pub field: Option<RuleTargetField>,
    pub is_active: Option<bool>,
}

/// Repository for `categories`.
#[derive(Debug, Clone)]
pub struct CategoryRepo {
    pool: PgPool,
}

impl CategoryRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list(
        &self,
        user_id: Uuid,
        direction: Option<CategoryDirection>,
    ) -> Result<Vec<Category>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT id, user_id, parent_id, name, direction, created_at FROM categories WHERE user_id = ",
        );
        qb.push_bind(user_id);

        if let Some(dir) = direction {
            qb.push(" AND direction = ");
            qb.push_bind(dir.as_str());
        }
        qb.push(" ORDER BY (parent_id IS NOT NULL) ASC, name ASC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_category).collect()
    }

    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        category_id: Uuid,
    ) -> Result<Category, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, parent_id, name, direction, created_at
            FROM categories
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(category_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_category(&r),
            None => Err(DomainError::NotFound("category not found".to_string())),
        }
    }

    /// Case-insensitive lookup by name and direction (e.g. `"Biaya Admin Bank"`).
    pub async fn find_by_name(
        &self,
        user_id: Uuid,
        name: &str,
        direction: CategoryDirection,
    ) -> Result<Option<Category>, DomainError> {
        let normalized = name.trim().to_ascii_lowercase();
        let row = sqlx::query(
            r#"
            SELECT id, user_id, parent_id, name, direction, created_at
            FROM categories
            WHERE user_id = $1 AND direction = $2 AND lower(btrim(name)) = $3
            ORDER BY (parent_id IS NOT NULL) ASC, created_at ASC
            LIMIT 1
            "#,
        )
        .bind(user_id)
        .bind(direction.as_str())
        .bind(normalized)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => Ok(Some(row_to_category(&r)?)),
            None => Ok(None),
        }
    }

    pub async fn create(
        &self,
        user_id: Uuid,
        input: CreateCategoryInput,
    ) -> Result<Category, DomainError> {
        let name = validate_category_name(&input.name)?;

        if let Some(parent_id) = input.parent_id {
            let parent = self.find_by_id(user_id, parent_id).await?;
            if parent.parent_id.is_some() {
                return Err(DomainError::Validation(
                    "category hierarchy cannot exceed 2 levels".to_string(),
                ));
            }
            if parent.direction != input.direction {
                return Err(DomainError::Validation(
                    "subcategory direction must match parent category direction".to_string(),
                ));
            }
        }

        let row = sqlx::query(
            r#"
            INSERT INTO categories (user_id, parent_id, name, direction)
            VALUES ($1, $2, $3, $4)
            RETURNING id, user_id, parent_id, name, direction, created_at
            "#,
        )
        .bind(user_id)
        .bind(input.parent_id)
        .bind(name)
        .bind(input.direction.as_str())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("category name already exists".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        row_to_category(&row)
    }

    pub async fn update(
        &self,
        user_id: Uuid,
        category_id: Uuid,
        input: UpdateCategoryInput,
    ) -> Result<Category, DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let existing = sqlx::query(
            r#"
            SELECT id, user_id, parent_id, name, direction, created_at
            FROM categories
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(category_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing {
            Some(r) => row_to_category(&r)?,
            None => return Err(DomainError::NotFound("category not found".to_string())),
        };

        let new_name = match input.name {
            Some(n) => validate_category_name(&n)?.to_string(),
            None => existing.name,
        };

        let new_parent_id = match input.parent_id {
            PatchField::Missing => existing.parent_id,
            PatchField::Null => None,
            PatchField::Value(pid) => {
                if pid == category_id {
                    return Err(DomainError::Validation(
                        "category cannot be its own parent".to_string(),
                    ));
                }
                let parent_row = sqlx::query(
                    r#"
                    SELECT id, user_id, parent_id, name, direction, created_at
                    FROM categories
                    WHERE id = $1 AND user_id = $2
                    "#,
                )
                .bind(pid)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(map_sqlx_error)?;

                let parent = match parent_row {
                    Some(r) => row_to_category(&r)?,
                    None => {
                        return Err(DomainError::NotFound(
                            "parent category not found".to_string(),
                        ))
                    }
                };

                if parent.parent_id.is_some() {
                    return Err(DomainError::Validation(
                        "category hierarchy cannot exceed 2 levels".to_string(),
                    ));
                }
                if parent.direction != existing.direction {
                    return Err(DomainError::Validation(
                        "subcategory direction must match parent category direction".to_string(),
                    ));
                }

                let has_children: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM categories WHERE parent_id = $1 AND user_id = $2)",
                )
                .bind(category_id)
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(map_sqlx_error)?;

                if has_children {
                    return Err(DomainError::Validation(
                        "cannot move a parent category with existing subcategories under another parent"
                            .to_string(),
                    ));
                }

                Some(pid)
            }
        };

        let row = sqlx::query(
            r#"
            UPDATE categories
            SET name      = $3,
                parent_id = $4
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, parent_id, name, direction, created_at
            "#,
        )
        .bind(category_id)
        .bind(user_id)
        .bind(new_name)
        .bind(new_parent_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| match err {
            sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
                DomainError::Conflict("category name already exists".to_string())
            }
            other => map_sqlx_error(other),
        })?;

        tx.commit().await.map_err(map_sqlx_error)?;
        row_to_category(&row)
    }

    pub async fn delete(&self, user_id: Uuid, category_id: Uuid) -> Result<(), DomainError> {
        let result = sqlx::query("DELETE FROM categories WHERE id = $1 AND user_id = $2")
            .bind(category_id)
            .bind(user_id)
            .execute(&self.pool)
            .await
            .map_err(|err| map_delete_error(err, "category"))?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("category not found".to_string()));
        }
        Ok(())
    }
}

/// Repository for `category_rules`.
#[derive(Debug, Clone)]
pub struct CategoryRuleRepo {
    pool: PgPool,
}

impl CategoryRuleRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn list(&self, user_id: Uuid) -> Result<Vec<CategoryRule>, DomainError> {
        let rows = sqlx::query(
            r#"
            SELECT id, user_id, category_id, priority, match_type, pattern, field, is_active, created_at
            FROM category_rules
            WHERE user_id = $1
            ORDER BY priority ASC, created_at ASC
            "#,
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_category_rule).collect()
    }

    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        rule_id: Uuid,
    ) -> Result<CategoryRule, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, category_id, priority, match_type, pattern, field, is_active, created_at
            FROM category_rules
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(rule_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        match row {
            Some(r) => row_to_category_rule(&r),
            None => Err(DomainError::NotFound("category rule not found".to_string())),
        }
    }

    pub async fn create(
        &self,
        user_id: Uuid,
        input: CreateCategoryRuleInput,
    ) -> Result<CategoryRule, DomainError> {
        validate_rule_fields(input.priority, &input.pattern)?;
        ensure_category_owned(&self.pool, user_id, input.category_id).await?;

        let row = sqlx::query(
            r#"
            INSERT INTO category_rules (user_id, category_id, priority, match_type, pattern, field, is_active)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, user_id, category_id, priority, match_type, pattern, field, is_active, created_at
            "#,
        )
        .bind(user_id)
        .bind(input.category_id)
        .bind(input.priority)
        .bind(input.match_type.as_str())
        .bind(&input.pattern)
        .bind(input.field.as_str())
        .bind(input.is_active)
        .fetch_one(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        row_to_category_rule(&row)
    }

    pub async fn update(
        &self,
        user_id: Uuid,
        rule_id: Uuid,
        input: UpdateCategoryRuleInput,
    ) -> Result<CategoryRule, DomainError> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, user_id, category_id, priority, match_type, pattern, field, is_active, created_at
            FROM category_rules
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(rule_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing_row {
            Some(r) => row_to_category_rule(&r)?,
            None => return Err(DomainError::NotFound("category rule not found".to_string())),
        };

        let category_id = input.category_id.unwrap_or(existing.category_id);
        let priority = input.priority.unwrap_or(existing.priority);
        let match_type = input.match_type.unwrap_or(existing.match_type);
        let pattern = input.pattern.unwrap_or(existing.pattern);
        let field = input.field.unwrap_or(existing.field);
        let is_active = input.is_active.unwrap_or(existing.is_active);

        validate_rule_fields(priority, &pattern)?;

        if input.category_id.is_some() {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM categories WHERE id = $1 AND user_id = $2)",
            )
            .bind(category_id)
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(map_sqlx_error)?;
            if !exists {
                return Err(DomainError::NotFound("category not found".to_string()));
            }
        }

        let row = sqlx::query(
            r#"
            UPDATE category_rules
            SET category_id = $3,
                priority    = $4,
                match_type  = $5,
                pattern     = $6,
                field       = $7,
                is_active   = $8
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, category_id, priority, match_type, pattern, field, is_active, created_at
            "#,
        )
        .bind(rule_id)
        .bind(user_id)
        .bind(category_id)
        .bind(priority)
        .bind(match_type.as_str())
        .bind(&pattern)
        .bind(field.as_str())
        .bind(is_active)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_sqlx_error)?;

        tx.commit().await.map_err(map_sqlx_error)?;
        row_to_category_rule(&row)
    }

    pub async fn delete(&self, user_id: Uuid, rule_id: Uuid) -> Result<(), DomainError> {
        let result = sqlx::query("DELETE FROM category_rules WHERE id = $1 AND user_id = $2")
            .bind(rule_id)
            .bind(user_id)
            .execute(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        if result.rows_affected() == 0 {
            return Err(DomainError::NotFound("category rule not found".to_string()));
        }
        Ok(())
    }
}

async fn ensure_category_owned(
    pool: &PgPool,
    user_id: Uuid,
    category_id: Uuid,
) -> Result<(), DomainError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM categories WHERE id = $1 AND user_id = $2)",
    )
    .bind(category_id)
    .bind(user_id)
    .fetch_one(pool)
    .await
    .map_err(map_sqlx_error)?;

    if !exists {
        return Err(DomainError::NotFound("category not found".to_string()));
    }
    Ok(())
}

fn validate_category_name(name: &str) -> Result<&str, DomainError> {
    let trimmed = name.trim();
    let len = trimmed.chars().count();
    if !(1..=100).contains(&len) {
        return Err(DomainError::Validation(
            "category name must be between 1 and 100 characters".to_string(),
        ));
    }
    Ok(trimmed)
}

fn validate_rule_fields(priority: i32, pattern: &str) -> Result<(), DomainError> {
    if priority < 0 {
        return Err(DomainError::Validation(
            "rule priority must be non-negative".to_string(),
        ));
    }
    let len = pattern.chars().count();
    if !(1..=256).contains(&len) {
        return Err(DomainError::Validation(
            "rule pattern must be between 1 and 256 characters".to_string(),
        ));
    }
    Ok(())
}

fn row_to_category(row: &sqlx::postgres::PgRow) -> Result<Category, DomainError> {
    let raw_direction: String = row.try_get("direction").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;

    Ok(Category {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        parent_id: row.try_get("parent_id").map_err(map_sqlx_error)?,
        name: row.try_get("name").map_err(map_sqlx_error)?,
        direction: parse_enum(&raw_direction)?,
        created_at,
    })
}

fn row_to_category_rule(row: &sqlx::postgres::PgRow) -> Result<CategoryRule, DomainError> {
    let raw_match_type: String = row.try_get("match_type").map_err(map_sqlx_error)?;
    let raw_field: String = row.try_get("field").map_err(map_sqlx_error)?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(map_sqlx_error)?;

    Ok(CategoryRule {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
        priority: row.try_get("priority").map_err(map_sqlx_error)?,
        match_type: parse_enum(&raw_match_type)?,
        pattern: row.try_get("pattern").map_err(map_sqlx_error)?,
        field: parse_enum(&raw_field)?,
        is_active: row.try_get("is_active").map_err(map_sqlx_error)?,
        created_at,
    })
}
