use super::*;
use mk_ledger::{
    budget::{calculate_budget_progress, calculate_dashboard_safe_to_spend},
    period::BillingPeriod,
};
use std::collections::BTreeMap;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/dashboard/summary", get(summary))
        .route("/api/dashboard/calendar", get(calendar))
        .route("/api/budgets", get(budgets).post(add))
        .route(
            "/api/budgets/{id}",
            axum::routing::patch(edit).delete(remove),
        )
        .route("/api/snapshots", get(snapshots))
        .route("/api/snapshots/trigger", post(trigger))
        .route("/api/exchange-rates", get(rates).put(rate))
}
#[derive(Default, Deserialize)]
struct Scope {
    month: Option<String>,
    group_id: Option<Uuid>,
    range: Option<String>,
}
fn fmt(d: Decimal) -> String {
    format!(
        "{:.2}",
        d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
    )
}
fn share(n: Decimal, total: Decimal) -> String {
    fmt((n * Decimal::from(100))
        .checked_div(total)
        .unwrap_or_default())
}
async fn period(pool: &PgPool, u: Uuid, q: &Scope) -> Result<BillingPeriod> {
    let user = UserRepo::new(pool.clone()).find_by_id(u).await?;
    let month = q
        .month
        .clone()
        .unwrap_or_else(|| Utc::now().format("%Y-%m").to_string());
    Ok(BillingPeriod::from_year_month_str(
        &month,
        user.closing_day,
    )?)
}
fn bounds(p: BillingPeriod) -> Result<(DateTime<Utc>, DateTime<Utc>)> {
    Ok((
        p.start.and_hms_opt(0, 0, 0).ok_or(BAD)?.and_utc(),
        p.end
            .succ_opt()
            .and_then(|d| d.and_hms_opt(0, 0, 0))
            .ok_or(BAD)?
            .and_utc(),
    ))
}
async fn calendar(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Scope>,
) -> Reply {
    let p = period(&app.pool, u, &q).await?;
    let (start, end) = bounds(p)?;
    let rows = AnalyticsRepo::new(app.pool)
        .daily_cashflow(u, start, end, q.group_id)
        .await?;
    let days=p.dates().into_iter().map(|date|{
 let (i,e,n)=rows.iter().find(|r|r.date==date).map(|r|(r.income_idr,r.expense_idr,r.transaction_count)).unwrap_or_default();
 json!({"date":date,"income":fmt(i),"expense":fmt(e),"net":fmt(i-e),"transaction_count":n})
 }).collect::<Vec<_>>();
    ok(json!({"period":p,"days":days}))
}
async fn accounts(pool: &PgPool, u: Uuid, q: &Scope) -> Result<Vec<Account>> {
    Ok(AccountRepo::new(pool.clone())
        .list(
            u,
            AccountFilter {
                group_id: q.group_id,
                account_type: None,
            },
        )
        .await?)
}
async fn summary(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Scope>,
) -> Reply {
    let p = period(&app.pool, u, &q).await?;
    let (start, end) = bounds(p)?;
    let data = AnalyticsRepo::new(app.pool.clone())
        .period_summary(u, start, end, q.group_id)
        .await?;
    let fx = ExchangeRateRepo::new(app.pool.clone(), u).get_map().await?;
    let i = data.total_income_idr;
    let e = data.total_expense_idr;
    let mut balances = vec![];
    let mut worth = Decimal::ZERO;
    for account in accounts(&app.pool, u, &q).await? {
        let id = account.id;
        let mut v = catalog::account_dto(account, &fx)?;
        worth += money(&v["idr_balance"])?;
        v["account_id"] = json!(id);
        balances.push(v);
    }
    let overall = BudgetRepo::new(app.pool)
        .list(u)
        .await?
        .into_iter()
        .find(|b| b.category_id.is_none());
    let limit = match overall {
        Some(b) => Some(
            Money::new(b.amount_limit, b.currency)
                .convert_to_idr(*fx.get(&b.currency).ok_or(INTERNAL)?)?
                .amount,
        ),
        None => None,
    };
    let safe = calculate_dashboard_safe_to_spend(limit, i, e, p, Utc::now().date_naive())?;
    let breakdown=data.category_totals.iter().map(|r|json!({"category_id":r.category_id,"category_name":r.category_name,"direction":r.direction,"total_idr":fmt(r.total_idr),"share_pct":share(r.total_idr,if r.direction==CategoryDirection::Income{i}else{e}),"transaction_count":r.transaction_count})).collect::<Vec<_>>();
    ok(
        json!({"period":p,"total_income":fmt(i),"total_expense":fmt(e),"net_cashflow":fmt(i-e),"net_worth_idr":fmt(worth),"safe_to_spend_daily":fmt(safe),"category_breakdown":breakdown,"account_balances":balances}),
    )
}
async fn progress(
    pool: PgPool,
    u: Uuid,
    p: BillingPeriod,
    items: Vec<Budget>,
) -> Result<Vec<Value>> {
    let (start, end) = bounds(p)?;
    let expenses = AnalyticsRepo::new(pool.clone())
        .expense_totals_by_category_idr(u, start, end)
        .await?;
    let cats = CategoryRepo::new(pool.clone()).list(u, None).await?;
    let fx = ExchangeRateRepo::new(pool, u).get_map().await?;
    let mut values = vec![];
    for b in items {
        let total: Decimal = expenses
            .iter()
            .filter(|r| {
                b.category_id.is_none()
                    || b.category_id == r.category_id
                    || b.category_id == r.parent_id
            })
            .map(|r| r.total_idr)
            .sum();
        let spent = total
            .checked_div(*fx.get(&b.currency).ok_or(INTERNAL)?)
            .ok_or(INTERNAL)?
            .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
        let mut v = json!(calculate_budget_progress(
            b.amount_limit,
            spent,
            p,
            Utc::now().date_naive()
        )?);
        v["id"] = json!(b.id);
        v["category_id"] = json!(b.category_id);
        v["currency"] = json!(b.currency);
        v["category_name"] = json!(cats
            .iter()
            .find(|c| Some(c.id) == b.category_id)
            .map(|c| &c.name));
        values.push(v);
    }
    Ok(values)
}
async fn budgets(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Scope>,
) -> Reply {
    let p = period(&app.pool, u, &q).await?;
    let items = BudgetRepo::new(app.pool.clone()).list(u).await?;
    ok(json!({"period":p,"budgets":progress(app.pool,u,p,items).await?}))
}
async fn add(State(app): State<App>, Extension(u): Extension<Uuid>, Json(v): Json<Value>) -> Reply {
    let p = period(&app.pool, u, &Scope::default()).await?;
    let item = BudgetRepo::new(app.pool.clone())
        .create(
            u,
            CreateBudgetInput {
                category_id: field(&v, "category_id")?,
                currency: field::<Option<Currency>>(&v, "currency")?.unwrap_or(Currency::Idr),
                amount_limit: money(&v["amount_limit"])?,
            },
        )
        .await?;
    created(json!({"budget":progress(app.pool,u,p,vec![item]).await?.pop()}))
}
async fn edit(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let p = period(&app.pool, u, &Scope::default()).await?;
    let item = BudgetRepo::new(app.pool.clone())
        .update(u, id, money(&v["amount_limit"])?)
        .await?;
    ok(json!({"budget":progress(app.pool,u,p,vec![item]).await?.pop()}))
}
async fn remove(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    BudgetRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn rates(State(app): State<App>, Extension(u): Extension<Uuid>) -> Reply {
    ok(json!({"rates":ExchangeRateRepo::new(app.pool, u).list().await?}))
}
async fn rate(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let n = fx_rate_decimal_str::deserialize(&v["rate_to_idr"]).map_err(|_| BAD)?;
    ok(json!({"rate":ExchangeRateRepo::new(app.pool, u).upsert(field(&v,"currency")?,n).await?}))
}
async fn trigger(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let date =
        field::<Option<NaiveDate>>(&v, "snapshot_date")?.unwrap_or_else(|| Utc::now().date_naive());
    let r = SnapshotRepo::new(app.pool)
        .capture_for_user(u, date)
        .await?;
    created(json!({"snapshot_date":date,"count":r.count,"net_worth_idr":fmt(r.net_worth_idr)}))
}
async fn snapshots(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Scope>,
) -> Reply {
    let window = match q.range.as_deref().unwrap_or("1M") {
        "1M" => 30,
        "3M" => 90,
        "6M" => 180,
        "1Y" => 365,
        "ALL" => 0,
        _ => return Err(BAD),
    };
    let from = (window > 0).then(|| Utc::now().date_naive() - chrono::Duration::days(window - 1));
    let mut days = BTreeMap::new();
    for row in SnapshotRepo::new(app.pool.clone())
        .list_range(u, from, q.group_id)
        .await?
    {
        let s = row.snapshot;
        let (total, items) = days
            .entry(s.snapshot_date)
            .or_insert((Decimal::ZERO, Vec::new()));
        *total += s.idr_balance;
        items.push(json!({"account_id":s.account_id,"account_name":row.account_name,"account_type":row.account_type,"currency":s.currency,"balance":fmt(s.balance),"idr_balance":fmt(s.idr_balance)}));
    }
    let series = days
        .into_iter()
        .map(|(d, (n, items))| json!({"date":d,"net_worth_idr":fmt(n),"by_account":items}))
        .collect::<Vec<_>>();
    let mut buckets = BTreeMap::new();
    let fx = ExchangeRateRepo::new(app.pool.clone(), u).get_map().await?;
    for x in accounts(&app.pool, u, &q).await? {
        *buckets
            .entry(x.account_type.to_string())
            .or_insert(Decimal::ZERO) += Money::new(x.balance, x.currency)
            .convert_to_idr(*fx.get(&x.currency).ok_or(INTERNAL)?)?
            .amount;
    }
    let sum = buckets.values().map(|x| x.abs()).sum();
    let allocation = buckets
        .into_iter()
        .map(|(k, v)| json!({"account_type":k,"idr_balance":fmt(v),"share_pct":share(v.abs(),sum)}))
        .collect::<Vec<_>>();
    ok(json!({"series":series,"allocation":allocation}))
}
