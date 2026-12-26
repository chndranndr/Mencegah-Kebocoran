use super::*;
use mk_ledger::rules::{validate_rule_pattern, CategoryRuleEngine, RuleMatchTarget};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/account-groups", get(list_group).post(create_group))
        .route(
            "/api/account-groups/{id}",
            axum::routing::patch(update_group).delete(delete_group),
        )
        .route("/api/accounts", get(list_account).post(create_account))
        .route(
            "/api/accounts/{id}",
            axum::routing::patch(update_account).delete(delete_account),
        )
        .route("/api/categories", get(list_category).post(create_category))
        .route(
            "/api/categories/{id}",
            axum::routing::patch(update_category).delete(delete_category),
        )
        .route("/api/category-rules", get(list_rule).post(create_rule))
        .route(
            "/api/category-rules/{id}",
            axum::routing::patch(update_rule).delete(delete_rule),
        )
        .route("/api/category-rules/apply", post(apply))
}
pub async fn engine(pool: &PgPool, u: Uuid) -> Result<CategoryRuleEngine> {
    let rules = CategoryRuleRepo::new(pool.clone()).list(u).await?;
    let directions = CategoryRepo::new(pool.clone())
        .list(u, None)
        .await?
        .into_iter()
        .map(|c| (c.id, c.direction))
        .collect();
    Ok(CategoryRuleEngine::compile(&rules, Some(&directions))?)
}
async fn apply(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let engine = engine(&app.pool, u).await?;
    let repo = TransactionRepo::new(app.pool);
    let txs = repo
        .list_for_rule_application(
            u,
            field::<Option<bool>>(&v, "only_uncategorized")?.unwrap_or(true),
        )
        .await?;
    let updates = txs
        .iter()
        .filter_map(|t| {
            engine
                .evaluate(RuleMatchTarget {
                    kind: t.kind,
                    merchant: t.merchant.as_deref(),
                    memo: &t.memo,
                })
                .map(|m| (t.id, m.category_id))
        })
        .collect::<Vec<_>>();
    ok(json!({"updated_count":repo.bulk_assign_categories(u,&updates).await?}))
}
pub fn account_dto(x: Account, rates: &HashMap<Currency, Decimal>) -> Result<Value> {
    let amount = Money::new(x.balance, x.currency)
        .convert_to_idr(*rates.get(&x.currency).ok_or(INTERNAL)?)?
        .amount;
    let mut v = dto(x);
    v["idr_balance"] = json!(format!("{amount:.2}"));
    Ok(v)
}
async fn list_group(State(app): State<App>, Extension(u): Extension<Uuid>) -> Reply {
    let repo = AccountGroupRepo::new(app.pool.clone());
    let rows = repo.list(u).await?;
    ok(json!({"groups":rows.into_iter().map(dto).collect::<Vec<_>>()}))
}
async fn delete_group(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    AccountGroupRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn create_group(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = AccountGroupRepo::new(app.pool.clone());

    let item = repo.create(u, &field::<String>(&v, "name")?).await?;
    created(json!({"group":dto(item)}))
}
async fn update_group(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = AccountGroupRepo::new(app.pool.clone());

    let item = repo.update(u, id, &field::<String>(&v, "name")?).await?;
    ok(json!({"group":dto(item)}))
}
async fn list_account(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Value>,
) -> Reply {
    let repo = AccountRepo::new(app.pool.clone());
    let rates = ExchangeRateRepo::new(app.pool, u).get_map().await?;
    let rows = repo
        .list(
            u,
            AccountFilter {
                group_id: field(&q, "group_id")?,
                account_type: field(&q, "account_type")?,
            },
        )
        .await?;
    ok(
        json!({"accounts":rows.into_iter().map(|x|account_dto(x,&rates)).collect::<Result<Vec<_>>>()?}),
    )
}
async fn delete_account(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    AccountRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn create_account(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = AccountRepo::new(app.pool.clone());
    let rates = ExchangeRateRepo::new(app.pool, u).get_map().await?;

    let item = repo
        .create(
            u,
            CreateAccountInput {
                name: field(&v, "name")?,
                account_type: field(&v, "account_type")?,
                currency: field(&v, "currency")?,
                initial_balance: v
                    .get("initial_balance")
                    .map(money)
                    .transpose()?
                    .unwrap_or_default(),
                group_id: field(&v, "group_id")?,
                institution: field(&v, "institution")?,
            },
        )
        .await?;
    created(json!({"account":account_dto(item,&rates)?}))
}
async fn update_account(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = AccountRepo::new(app.pool.clone());
    let rates = ExchangeRateRepo::new(app.pool, u).get_map().await?;

    let item = repo
        .update(
            u,
            id,
            UpdateAccountInput {
                name: field(&v, "name")?,
                group_id: patch(&v, "group_id")?,
                institution: patch(&v, "institution")?,
            },
        )
        .await?;
    ok(json!({"account":account_dto(item,&rates)?}))
}
async fn list_category(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Value>,
) -> Reply {
    let repo = CategoryRepo::new(app.pool.clone());
    let rows = repo.list(u, field(&q, "direction")?).await?;
    ok(json!({"categories":rows.into_iter().map(dto).collect::<Vec<_>>()}))
}
async fn delete_category(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    CategoryRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn create_category(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = CategoryRepo::new(app.pool.clone());

    let item = repo
        .create(
            u,
            CreateCategoryInput {
                name: field(&v, "name")?,
                direction: field(&v, "direction")?,
                parent_id: field(&v, "parent_id")?,
            },
        )
        .await?;
    created(json!({"category":dto(item)}))
}
async fn update_category(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = CategoryRepo::new(app.pool.clone());

    let item = repo
        .update(
            u,
            id,
            UpdateCategoryInput {
                name: field(&v, "name")?,
                parent_id: patch(&v, "parent_id")?,
            },
        )
        .await?;
    ok(json!({"category":dto(item)}))
}
async fn list_rule(State(app): State<App>, Extension(u): Extension<Uuid>) -> Reply {
    let repo = CategoryRuleRepo::new(app.pool.clone());
    let rows = repo.list(u).await?;
    ok(json!({"rules":rows.into_iter().map(dto).collect::<Vec<_>>()}))
}
async fn delete_rule(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    CategoryRuleRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn create_rule(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = CategoryRuleRepo::new(app.pool.clone());
    let match_type = field(&v, "match_type")?;
    let pattern = field::<String>(&v, "pattern")?;
    validate_rule_pattern(match_type, &pattern)?;
    let item = repo
        .create(
            u,
            CreateCategoryRuleInput {
                category_id: field(&v, "category_id")?,
                priority: field::<Option<i32>>(&v, "priority")?.unwrap_or(100),
                match_type,
                pattern,
                field: field::<Option<RuleTargetField>>(&v, "field")?.unwrap_or_default(),
                is_active: field::<Option<bool>>(&v, "is_active")?.unwrap_or(true),
            },
        )
        .await?;
    created(json!({"rule":dto(item)}))
}
async fn update_rule(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let repo = CategoryRuleRepo::new(app.pool.clone());
    let old = repo.find_by_id(u, id).await?;
    let match_type: Option<RuleMatchType> = field(&v, "match_type")?;
    let pattern: Option<String> = field(&v, "pattern")?;
    validate_rule_pattern(
        match_type.unwrap_or(old.match_type),
        pattern.as_deref().unwrap_or(&old.pattern),
    )?;
    let item = repo
        .update(
            u,
            id,
            UpdateCategoryRuleInput {
                category_id: field(&v, "category_id")?,
                priority: field(&v, "priority")?,
                match_type,
                pattern,
                field: field(&v, "field")?,
                is_active: field(&v, "is_active")?,
            },
        )
        .await?;
    ok(json!({"rule":dto(item)}))
}
