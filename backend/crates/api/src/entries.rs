use super::*;
use mk_ledger::rules::RuleMatchTarget;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/transactions", get(list).post(create))
        .route(
            "/api/transactions/{id}",
            get(one).patch(update).delete(remove),
        )
        .route("/api/export", get(export))
}
#[derive(Deserialize)]
struct Filters {
    account_id: Option<Uuid>,
    group_id: Option<Uuid>,
    category_id: Option<Uuid>,
    kind: Option<TransactionKind>,
    reconciliation_status: Option<ReconciliationStatus>,
    search: Option<String>,
    page: Option<u32>,
    per_page: Option<u32>,
    from: Option<String>,
    to: Option<String>,
    format: Option<String>,
}
fn date(raw: Option<&str>, end: bool) -> Result<Option<DateTime<Utc>>> {
    raw.map(|s| {
        if let Ok(d) = s.parse::<NaiveDate>() {
            let t = if end {
                d.and_hms_micro_opt(23, 59, 59, 999999)
            } else {
                d.and_hms_opt(0, 0, 0)
            };
            Ok(t.ok_or(BAD)?.and_utc())
        } else {
            s.parse().map_err(|_| BAD)
        }
    })
    .transpose()
}
pub fn transaction(t: TransactionWithSplits) -> Value {
    let mut v = dto(t.transaction);
    v["splits"] = json!(t.splits);
    v
}
async fn list(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Filters>,
) -> Reply {
    let f = TransactionFilter {
        account_id: q.account_id,
        group_id: q.group_id,
        category_id: q.category_id,
        kind: q.kind,
        reconciliation_status: q.reconciliation_status,
        from: date(q.from.as_deref(), false)?,
        to: date(q.to.as_deref(), true)?,
        search: q.search,
        page: q.page.unwrap_or(1),
        per_page: q.per_page.unwrap_or(50),
    };
    if f.page == 0 || !(1..=500).contains(&f.per_page) {
        return Err(BAD);
    }
    let r = TransactionRepo::new(app.pool).list(u, f).await?;
    ok(
        json!({"transactions":r.transactions.into_iter().map(transaction).collect::<Vec<_>>(),"total":r.total,"page":r.page,"per_page":r.per_page}),
    )
}
async fn one(State(app): State<App>, Extension(u): Extension<Uuid>, Path(id): Path<Uuid>) -> Reply {
    ok(json!({"transaction":transaction(TransactionRepo::new(app.pool).find_by_id(u,id).await?)}))
}
async fn remove(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    TransactionRepo::new(app.pool).delete(u, id).await?;
    empty()
}
async fn update(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let input = UpdateTransactionInput {
        account_id: field(&v, "account_id")?,
        counterparty_account_id: patch(&v, "counterparty_account_id")?,
        category_id: patch(&v, "category_id")?,
        kind: field(&v, "kind")?,
        amount: v.get("amount").map(money).transpose()?,
        occurred_at: field(&v, "occurred_at")?,
        posted_at: patch(&v, "posted_at")?,
        merchant: patch(&v, "merchant")?,
        memo: field(&v, "memo")?,
        provider_ref: patch(&v, "provider_ref")?,
        reconciliation_status: field(&v, "reconciliation_status")?,
        splits: field(&v, "splits")?,
    };
    ok(json!({"transaction":transaction(TransactionRepo::new(app.pool).update(u,id,input).await?)}))
}
async fn create(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(v): Json<Value>,
) -> Reply {
    let mut input = CreateTransactionInput {
        account_id: field(&v, "account_id")?,
        counterparty_account_id: field(&v, "counterparty_account_id")?,
        category_id: field(&v, "category_id")?,
        kind: field(&v, "kind")?,
        amount: money(&v["amount"])?,
        currency: field(&v, "currency")?,
        occurred_at: field(&v, "occurred_at")?,
        posted_at: field(&v, "posted_at")?,
        merchant: field(&v, "merchant")?,
        memo: field::<Option<String>>(&v, "memo")?.unwrap_or_default(),
        provider_ref: field(&v, "provider_ref")?,
        dedup_hash: None,
        reconciliation_status: ReconciliationStatus::Unreconciled,
        source_event_id: None,
        splits: field::<Option<Vec<SplitInput>>>(&v, "splits")?.unwrap_or_default(),
    };
    if input.kind != TransactionKind::Transfer
        && input.splits.is_empty()
        && input.category_id.is_none()
    {
        input.category_id = catalog::engine(&app.pool, u)
            .await?
            .evaluate(RuleMatchTarget {
                kind: input.kind,
                merchant: input.merchant.as_deref(),
                memo: &input.memo,
            })
            .map(|m| m.category_id);
        if input.category_id.is_none() {
            input.reconciliation_status = ReconciliationStatus::NeedsReview;
        }
    }
    if let Some(response) = ingest::manual_transfer(&app.pool, u, &input).await? {
        return Ok(response);
    }
    let t = TransactionRepo::new(app.pool).create(u, input).await?;
    created(
        json!({"transaction":transaction(t),"reconciled_transfer":false,"admin_fee_transaction":null}),
    )
}
async fn export(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Filters>,
) -> Reply {
    let format = q.format.as_deref().ok_or(BAD)?;
    if !matches!(format, "csv" | "json") {
        return Err(BAD);
    }
    let filter = ExportFilter {
        from: date(q.from.as_deref(), false)?,
        to: date(q.to.as_deref(), true)?,
        account_id: q.account_id,
        group_id: q.group_id,
    };
    let rows = TransactionRepo::new(app.pool)
        .list_for_export(u, filter)
        .await?;
    let values = rows
        .into_iter()
        .map(|r| {
            let mut v = transaction(TransactionWithSplits {
                transaction: r.transaction,
                splits: r.splits,
            });
            v["account_name"] = json!(r.account_name);
            v["category_name"] = json!(r.category_name);
            v
        })
        .collect::<Vec<_>>();
    let attachment = format!("attachment; filename=\"mencegah-kebocoran-transactions.{format}\"");
    if format == "json" {
        return Ok(([(header::CONTENT_DISPOSITION,attachment)],Json(json!({"exported_at":Utc::now(),"filters":{"account_id":q.account_id,"group_id":q.group_id,"from":q.from,"to":q.to},"transactions":values}))).into_response());
    }
    let fields="id,occurred_at,posted_at,account_id,account_name,counterparty_account_id,kind,amount,currency,idr_amount,category_id,category_name,merchant,memo,provider_ref,reconciliation_status".split(',').collect::<Vec<_>>();
    let mut out = csv::Writer::from_writer(Vec::new());
    out.write_record(&fields).map_err(|_| INTERNAL)?;
    for v in values {
        out.write_record(fields.iter().map(|k| {
            let s = v[*k].as_str().unwrap_or_default();
            if matches!(
                *k,
                "memo" | "merchant" | "account_name" | "category_name" | "provider_ref"
            ) && s.trim_start().starts_with(['=', '+', '-', '@'])
            {
                format!("'{s}")
            } else {
                s.to_owned()
            }
        }))
        .map_err(|_| INTERNAL)?;
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, attachment),
        ],
        out.into_inner().map_err(|_| INTERNAL)?,
    )
        .into_response())
}
