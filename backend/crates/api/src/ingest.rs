use super::*;
use axum::extract::Multipart;
use mk_ledger::{dedup::*, reconcile::*, rules::RuleMatchTarget};
use mk_parsers::{BcaStatementParser, ShopeePayNotificationParser};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/ingestion-events", get(events))
        .route("/api/ingestion-events/{id}/reparse", post(reparse))
        .route("/api/ingest/notification", post(notification))
        .route(
            "/api/ingest/statement",
            post(statement).layer(DefaultBodyLimit::max(21 * 1024 * 1024)),
        )
}
#[derive(Deserialize)]
struct Page {
    status: Option<IngestionStatus>,
    source: Option<IngestionSource>,
    page: Option<u32>,
    per_page: Option<u32>,
}
async fn events(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Query(q): Query<Page>,
) -> Reply {
    let filter = IngestionEventFilter {
        status: q.status,
        source: q.source,
        page: q.page.unwrap_or(1),
        per_page: q.per_page.unwrap_or(50),
    };
    if filter.page == 0 || !(1..=500).contains(&filter.per_page) {
        return Err(BAD);
    }
    let rows = RawIngestionRepo::new(app.pool).list(u, filter).await?;
    ok(json!({"events":rows.into_iter().map(dto).collect::<Vec<_>>()}))
}
#[derive(Deserialize, Serialize)]
struct Notification {
    package_name: String,
    title: String,
    text: String,
    received_at: DateTime<Utc>,
    #[serde(default)]
    is_group_summary: bool,
}
async fn notification(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Json(n): Json<Notification>,
) -> Reply {
    if !is_allowed_android_package(&n.package_name) {
        return Err(Error(403, "PACKAGE_NOT_ALLOWLISTED"));
    }
    let provider = if n.package_name.starts_with("com.bca") {
        "bca_android_notification"
    } else {
        "shopeepay_android_notification"
    };
    let (event, _) = RawIngestionRepo::new(app.pool)
        .insert_idempotent(
            u,
            CreateRawIngestionEventInput {
                account_id: None,
                provider_key: provider.into(),
                source: IngestionSource::AndroidNotification,
                payload_hash: None,
                raw_payload: serde_json::to_string(&n).map_err(|_| BAD)?,
                parse_status: IngestionStatus::Pending,
                parse_error: None,
            },
        )
        .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"event_id":event.id,"status":"pending"})),
    )
        .into_response())
}
async fn reparse(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    Path(id): Path<Uuid>,
) -> Reply {
    let repo = RawIngestionRepo::new(app.pool.clone());
    let e = repo.find_by_id(u, id).await?;
    let mut transaction = None;
    let mut error = e.parse_error.clone();
    let status = if e.source == IngestionSource::AndroidNotification {
        if e.provider_key == ShopeePayNotificationParser.provider_key()
            && matches!(
                ShopeePayNotificationParser.parse(&e.raw_payload)?,
                ParseOutcome::IgnoredPromo { .. }
            )
        {
            IngestionStatus::IgnoredPromo
        } else {
            IngestionStatus::NeedsReview
        }
    } else if matches!(
        e.source,
        IngestionSource::StatementCsv | IngestionSource::StatementPdf
    ) && e.parse_status == IngestionStatus::NeedsReview
    {
        let account = AccountRepo::new(app.pool.clone())
            .find_by_id(u, e.account_id.ok_or(BAD)?)
            .await?;
        let pdf = e.source == IngestionSource::StatementPdf;
        let outcome = if pdf {
            Some(mk_parsers::reparse_pdf_row(
                &e.raw_payload,
                account.currency,
                account.account_type == AccountType::CreditCard,
            ))
        } else {
            // Do not infer a year for archived rows that lost their statement header.
            let date = e
                .raw_payload
                .split(',')
                .next()
                .unwrap_or_default()
                .trim_matches('"');
            if NaiveDate::parse_from_str(date, "%d/%m/%Y").is_ok() {
                BcaStatementParser
                    .parse_csv(e.raw_payload.as_bytes())
                    .ok()
                    .and_then(|mut s| s.rows.pop())
                    .map(|r| r.outcome)
            } else {
                None
            }
        };
        if let Some(ParseOutcome::Parsed(t)) = outcome {
            let parsed = StatementParseResult {
                format: if pdf { "bca_pdf" } else { "bca_csv" }.into(),
                opening_balance: None,
                closing_balance: None,
                rows: vec![StatementRowOutcome {
                    row_index: 0,
                    raw_payload: e.raw_payload.clone(),
                    outcome: ParseOutcome::Parsed(t),
                }],
            };
            let (_, tx) = batch(
                app.pool,
                u,
                account,
                parsed,
                true,
                pdf,
                Some(&e.payload_hash),
            )
            .await?;
            transaction = tx;
            error = None;
            IngestionStatus::Parsed
        } else {
            IngestionStatus::NeedsReview
        }
    } else {
        e.parse_status
    };
    let updated = repo
        .update_parse_outcome(u, id, status, error, true)
        .await?;
    ok(json!({"event":dto(updated),"transaction":transaction}))
}
async fn statement(
    State(app): State<App>,
    Extension(u): Extension<Uuid>,
    mut form: Multipart,
) -> Reply {
    let (mut file, mut account, mut password, mut commit) = (None, None, None, false);
    while let Some(part) = form.next_field().await.map_err(|_| BAD)? {
        match part.name() {
            Some("file") => file = Some(part.bytes().await.map_err(|_| BAD)?),
            Some("account_id") => {
                account = Some(
                    part.text()
                        .await
                        .map_err(|_| BAD)?
                        .parse::<Uuid>()
                        .map_err(|_| BAD)?,
                )
            }
            Some("password") => {
                password = Some(Zeroizing::new(part.text().await.map_err(|_| BAD)?))
            }
            Some("commit") => {
                commit = part
                    .text()
                    .await
                    .map_err(|_| BAD)?
                    .parse::<bool>()
                    .map_err(|_| BAD)?
            }
            _ => return Err(BAD),
        }
    }
    let id = account.ok_or(BAD)?;
    let account = AccountRepo::new(app.pool.clone()).find_by_id(u, id).await?;
    let file = file.ok_or(BAD)?;
    if file.len() > 20 * 1024 * 1024 {
        return Err(BAD);
    }
    let pdf = file.starts_with(b"%PDF");
    let parsed = tokio::task::spawn_blocking(move || {
        if pdf {
            BcaStatementParser.parse_pdf(&file, password.as_ref().map(|s| s.as_str()))
        } else {
            BcaStatementParser.parse_csv(&file)
        }
    })
    .await
    .map_err(|_| INTERNAL)??;
    let (result, _) = batch(app.pool, u, account, parsed, commit, pdf, None).await?;
    if commit {
        created(result)
    } else {
        ok(result)
    }
}
fn existing_legs(accounts: &[Account], existing: &[Transaction]) -> Vec<TransferLeg> {
    existing
        .iter()
        .filter_map(|t| {
            let a = accounts.iter().find(|a| a.id == t.account_id)?;
            Some(TransferLeg {
                transaction_id: Some(t.id),
                account: descriptor(a),
                kind: t.kind,
                amount: t.amount_money(),
                occurred_at: t.occurred_at,
                timestamp_precision: TimestampPrecision::ExactTimestamp,
                merchant: t.merchant.clone(),
                memo: t.memo.clone(),
                is_shopeepay_va: is_shopeepay_va_memo(&t.memo, t.merchant.as_deref()),
                reconciliation_status: t.reconciliation_status,
            })
        })
        .collect::<Vec<_>>()
}
pub async fn manual_transfer(
    pool: &PgPool,
    u: Uuid,
    input: &CreateTransactionInput,
) -> Result<Option<Response>> {
    if input.kind == TransactionKind::Transfer
        || !input.splits.is_empty()
        || input.counterparty_account_id.is_some()
        || input.amount <= Decimal::ZERO
    {
        return Ok(None);
    }
    let accounts = AccountRepo::new(pool.clone())
        .list(
            u,
            AccountFilter {
                group_id: None,
                account_type: None,
            },
        )
        .await?;
    let source = accounts
        .iter()
        .find(|a| a.id == input.account_id)
        .ok_or(Error(404, "NOT_FOUND"))?;
    if input.currency.is_some_and(|c| c != source.currency) {
        return Err(DomainError::CurrencyMismatch.into());
    }
    if source.currency != Currency::Idr
        || !matches!(
            source.account_type,
            AccountType::Bank | AccountType::Ewallet
        )
    {
        return Ok(None);
    }
    let repo = TransactionRepo::new(pool.clone());
    let gap = chrono::Duration::minutes(30);
    let existing = repo
        .find_candidates_for_dedup_and_recon(
            u,
            input.occurred_at.checked_sub_signed(gap).ok_or(BAD)?,
            input.occurred_at.checked_add_signed(gap).ok_or(BAD)?,
        )
        .await?;
    let legs = existing_legs(&accounts, &existing);
    let incoming = TransferLeg {
        transaction_id: None,
        account: descriptor(source),
        kind: input.kind,
        amount: Money::idr(input.amount),
        occurred_at: input.occurred_at,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: input.merchant.clone(),
        memo: input.memo.clone(),
        is_shopeepay_va: is_shopeepay_va_memo(&input.memo, input.merchant.as_deref()),
        reconciliation_status: input.reconciliation_status,
    };
    let TransferReconciliationOutcome::Matched(m) = reconcile_transfer_single(&incoming, &legs)?
    else {
        return Ok(None);
    };
    let action = StatementCommitAction::MergeTransfer {
        raw_event_index: None,
        existing_counterpart_id: m.matched_existing_transaction_id,
        source_account_id: m.source_account_id,
        counterparty_account_id: m.destination_account_id,
        transfer_amount: m.transfer_amount.amount,
        currency: Currency::Idr,
        occurred_at: input.occurred_at,
        posted_at: input.posted_at,
        merchant: input.merchant.clone(),
        memo: input.memo.clone(),
        provider_ref: input.provider_ref.clone(),
        admin_fee: m.admin_fee.map(|f| (f.amount, "Biaya Admin Bank".into())),
    };
    let mut result = repo
        .commit_statement_batch(
            u,
            StatementCommitPlan {
                target_account_id: source.id,
                raw_events: vec![],
                actions: vec![action],
            },
        )
        .await?;
    let (transfer, fee) = result.merged_transfers.pop().ok_or(INTERNAL)?;
    created(json!({"transaction":entries::transaction(transfer),"reconciled_transfer":true,"admin_fee_transaction":fee.map(entries::transaction)})).map(Some)
}

fn descriptor(a: &Account) -> AccountDescriptor {
    AccountDescriptor {
        id: a.id,
        account_type: a.account_type,
        currency: a.currency,
        name: a.name.clone(),
        institution: a.institution.clone(),
    }
}
fn leg(a: &Account, t: &ParsedTransaction) -> TransferLeg {
    TransferLeg {
        transaction_id: None,
        account: descriptor(a),
        kind: t.kind,
        amount: t.amount,
        occurred_at: t.occurred_at,
        timestamp_precision: t.timestamp_precision,
        merchant: t.merchant.clone(),
        memo: t.memo.clone(),
        is_shopeepay_va: t.is_shopeepay_va,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }
}
async fn batch(
    pool: PgPool,
    u: Uuid,
    account: Account,
    parsed: StatementParseResult,
    commit: bool,
    pdf: bool,
    replay_hash: Option<&str>,
) -> Result<(Value, Option<Value>)> {
    let id = account.id;
    let repo = TransactionRepo::new(pool.clone());
    let engine = catalog::engine(&pool, u).await?;
    let accounts = AccountRepo::new(pool)
        .list(
            u,
            AccountFilter {
                group_id: None,
                account_type: None,
            },
        )
        .await?;
    let valid = parsed
        .rows
        .iter()
        .filter_map(|r| {
            if let ParseOutcome::Parsed(t) = &r.outcome {
                Some(t)
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    let existing = if let (Some(lo), Some(hi)) = (
        valid.iter().map(|t| t.occurred_at).min(),
        valid.iter().map(|t| t.occurred_at).max(),
    ) {
        let gap = chrono::Duration::days(2);
        repo.find_candidates_for_dedup_and_recon(
            u,
            lo.checked_sub_signed(gap).ok_or(BAD)?,
            hi.checked_add_signed(gap).ok_or(BAD)?,
        )
        .await?
    } else {
        vec![]
    };
    let candidates = valid
        .iter()
        .map(|t| DedupCandidate {
            account_id: id,
            kind: t.kind,
            amount: t.amount,
            occurred_at: t.occurred_at,
            posted_at: t.posted_at,
            timestamp_precision: t.timestamp_precision,
            merchant: t.merchant.clone(),
            memo: t.memo.clone(),
            provider_ref: t.provider_ref.clone(),
        })
        .collect::<Vec<_>>();
    let mut decisions = deduplicate_batch(
        &candidates,
        &existing
            .iter()
            .map(ExistingTransactionRecord::from)
            .collect::<Vec<_>>(),
    )?
    .into_iter();
    let legs = existing_legs(&accounts, &existing);
    let mut matches = reconcile_transfers_batch(
        &valid
            .iter()
            .zip(decisions.clone())
            .filter(|(_, d)| matches!(d, DedupDecision::New { .. }))
            .map(|(t, _)| leg(&account, t))
            .collect::<Vec<_>>(),
        &legs,
    )?
    .into_iter();
    let mut plan = StatementCommitPlan {
        target_account_id: id,
        raw_events: vec![],
        actions: vec![],
    };
    let mut rows = vec![];
    let mut balance = account.balance;
    let (mut new, mut duplicate, mut transfer, mut review) = (0, 0, 0, 0);
    for r in parsed.rows {
        let index = plan.raw_events.len();
        let mut row = json!({"row_index":r.row_index,"transaction":null,"matched_existing_id":null,"transfer_candidate":null,"suggested_category_id":null,"admin_fee":null,"error_reason":null});
        let mut event = CreateRawIngestionEventInput {
            account_id: Some(id),
            provider_key: if pdf {
                "bca_statement_pdf"
            } else {
                "bca_statement_csv"
            }
            .into(),
            source: if pdf {
                IngestionSource::StatementPdf
            } else {
                IngestionSource::StatementCsv
            },
            payload_hash: Some(sha256_hex(
                format!("{id}:{}:{}", r.row_index, r.raw_payload).as_bytes(),
            )),
            raw_payload: r.raw_payload,
            parse_status: IngestionStatus::Parsed,
            parse_error: None,
        };
        if let Some(hash) = replay_hash {
            event.payload_hash = Some(hash.to_owned());
        }
        if let ParseOutcome::Parsed(t) = r.outcome {
            if t.amount.currency != account.currency {
                return Err(DomainError::CurrencyMismatch.into());
            }
            let amount = t.amount.amount;
            row["transaction"] = json!({"id":null,"kind":t.kind,"amount":format!("{amount:.2}"),"currency":t.amount.currency,"occurred_at":t.occurred_at,"posted_at":t.posted_at,"merchant":t.merchant,"memo":t.memo,"provider_ref":t.provider_ref});
            match decisions.next().ok_or(INTERNAL)? {
                DedupDecision::Duplicate {
                    existing_id,
                    enrichment,
                    ..
                } => {
                    duplicate += 1;
                    row["status"] = json!("Duplikat");
                    row["matched_existing_id"] = json!(existing_id);
                    plan.actions.push(StatementCommitAction::EnrichDuplicate {
                        existing_tx_id: existing_id,
                        merchant: enrichment.set_merchant,
                        memo: None,
                        provider_ref: enrichment.set_provider_ref,
                        posted_at: enrichment.set_posted_at,
                        dedup_hash: enrichment.set_dedup_hash,
                    });
                }
                DedupDecision::New { dedup_hash } => {
                    balance = if t.kind == TransactionKind::Income {
                        balance.checked_add(amount)
                    } else {
                        balance.checked_sub(amount)
                    }
                    .ok_or(DomainError::Overflow)?;
                    let outcome = matches.next().ok_or(INTERNAL)?;
                    if !matches!(outcome, TransferReconciliationOutcome::Matched(_)) {
                        new += 1;
                        row["status"] = json!("Baru")
                    } else {
                        transfer += 1;
                        row["status"] = json!("Transfer Terdeteksi")
                    }
                    if let TransferReconciliationOutcome::Matched(m) = outcome {
                        row["transfer_candidate"] = json!({"counterparty_account_id":if id==m.source_account_id{m.destination_account_id}else{m.source_account_id},"counterparty_transaction_id":m.matched_existing_transaction_id,"transfer_amount":format!("{:.2}",m.transfer_amount.amount),"direction":m.direction});
                        row["admin_fee"] = json!(m.admin_fee.map(|f| format!("{:.2}", f.amount)));
                        plan.actions.push(StatementCommitAction::MergeTransfer {
                            raw_event_index: Some(index),
                            existing_counterpart_id: m.matched_existing_transaction_id,
                            source_account_id: m.source_account_id,
                            counterparty_account_id: m.destination_account_id,
                            transfer_amount: m.transfer_amount.amount,
                            currency: t.amount.currency,
                            occurred_at: t.occurred_at,
                            posted_at: t.posted_at,
                            merchant: t.merchant,
                            memo: t.memo,
                            provider_ref: t.provider_ref,
                            admin_fee: m.admin_fee.map(|f| (f.amount, "Biaya Admin Bank".into())),
                        });
                    } else {
                        let category = engine
                            .evaluate(RuleMatchTarget {
                                kind: t.kind,
                                merchant: t.merchant.as_deref(),
                                memo: &t.memo,
                            })
                            .map(|m| m.category_id);
                        row["suggested_category_id"] = json!(category);
                        plan.actions.push(StatementCommitAction::InsertNew {
                            raw_event_index: Some(index),
                            input: CreateTransactionInput {
                                account_id: id,
                                counterparty_account_id: None,
                                category_id: category,
                                kind: t.kind,
                                amount,
                                currency: Some(t.amount.currency),
                                occurred_at: t.occurred_at,
                                posted_at: t.posted_at,
                                merchant: t.merchant,
                                memo: t.memo,
                                provider_ref: t.provider_ref,
                                dedup_hash: Some(dedup_hash),
                                reconciliation_status: if category.is_some() {
                                    ReconciliationStatus::Unreconciled
                                } else {
                                    ReconciliationStatus::NeedsReview
                                },
                                source_event_id: None,
                                splits: vec![],
                            },
                        });
                    }
                }
            }
        } else {
            review += 1;
            row["status"] = json!("Perlu Review");
            event.parse_status = IngestionStatus::NeedsReview;
            event.parse_error = Some("Unrecognized statement row".into());
            row["error_reason"] = json!(event.parse_error)
        }
        plan.raw_events.push(event);
        rows.push(row);
    }
    let mut replayed = None;
    if commit {
        let saved = repo.commit_statement_batch(u, plan).await?;
        balance = saved.account_balance;
        if replay_hash.is_some() {
            replayed = saved
                .created_transactions
                .into_iter()
                .next()
                .or_else(|| saved.merged_transfers.into_iter().next().map(|(t, _)| t))
                .map(entries::transaction);
        }
    }
    let result = json!({"format":parsed.format,"committed":commit,"summary":{"total":rows.len(),"baru":new,"duplikat":duplicate,"transfer_terdeteksi":transfer,"perlu_review":review},"rows":rows,"account_balance":format!("{balance:.2}")});
    Ok((result, replayed))
}
