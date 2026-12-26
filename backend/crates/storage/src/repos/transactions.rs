//! Core ledger transactions (`transactions`) and multi-category splits (`transaction_splits`)
//! repository with single-transaction ACID balance updates and deterministic `SELECT ... FOR UPDATE`
//! account locking.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use mk_domain::{
    signed_balance_delta, Account, CategoryDirection, Currency, DomainError, Money,
    ReconciliationStatus, SplitInput, Transaction, TransactionKind, TransactionSplit,
};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Postgres, QueryBuilder, Row, Transaction as SqlxTx};
use uuid::Uuid;

use crate::db::{map_sqlx_error, parse_enum};
use crate::repos::accounts::row_to_account;
use crate::repos::exchange_rates::ExchangeRateRepo;
use crate::repos::ingestion::{CreateRawIngestionEventInput, RawIngestionRepo};
use crate::PatchField;

/// A transaction paired with its child splits (`[]` when unsplit).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransactionWithSplits {
    pub transaction: Transaction,
    pub splits: Vec<TransactionSplit>,
}

/// Paginated list result for `GET /api/transactions`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaginatedTransactions {
    pub transactions: Vec<TransactionWithSplits>,
    pub total: i64,
    pub page: u32,
    pub per_page: u32,
}

/// Enriched transaction row for CSV/JSON export (`GET /api/export`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportTransactionRow {
    pub transaction: Transaction,
    pub splits: Vec<TransactionSplit>,
    pub account_name: String,
    pub category_name: Option<String>,
}

/// Filter criteria for `GET /api/transactions`.
#[derive(Debug, Clone)]
pub struct TransactionFilter {
    pub account_id: Option<Uuid>,
    pub group_id: Option<Uuid>,
    pub category_id: Option<Uuid>,
    pub kind: Option<TransactionKind>,
    pub reconciliation_status: Option<ReconciliationStatus>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub search: Option<String>,
    pub page: u32,
    pub per_page: u32,
}

impl Default for TransactionFilter {
    fn default() -> Self {
        Self {
            account_id: None,
            group_id: None,
            category_id: None,
            kind: None,
            reconciliation_status: None,
            from: None,
            to: None,
            search: None,
            page: 1,
            per_page: 50,
        }
    }
}

/// Filter criteria for `GET /api/export`.
#[derive(Debug, Clone, Default)]
pub struct ExportFilter {
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub account_id: Option<Uuid>,
    pub group_id: Option<Uuid>,
}

/// Input for creating a ledger transaction (`POST /api/transactions`).
#[derive(Debug, Clone)]
pub struct CreateTransactionInput {
    pub account_id: Uuid,
    pub counterparty_account_id: Option<Uuid>,
    pub category_id: Option<Uuid>,
    pub kind: TransactionKind,
    pub amount: Decimal,
    pub currency: Option<Currency>,
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    pub dedup_hash: Option<String>,
    pub reconciliation_status: ReconciliationStatus,
    pub source_event_id: Option<Uuid>,
    pub splits: Vec<SplitInput>,
}

/// Input for partially updating a ledger transaction (`PATCH /api/transactions/:id`).
#[derive(Debug, Clone, Default)]
pub struct UpdateTransactionInput {
    pub account_id: Option<Uuid>,
    pub counterparty_account_id: PatchField<Uuid>,
    pub category_id: PatchField<Uuid>,
    pub kind: Option<TransactionKind>,
    pub amount: Option<Decimal>,
    pub occurred_at: Option<DateTime<Utc>>,
    pub posted_at: PatchField<DateTime<Utc>>,
    pub merchant: PatchField<String>,
    pub memo: Option<String>,
    pub provider_ref: PatchField<String>,
    pub reconciliation_status: Option<ReconciliationStatus>,
    /// `None` preserves existing splits; `Some(vec![])` clears; `Some(non_empty)` replaces atomically.
    pub splits: Option<Vec<SplitInput>>,
}

/// Classified row action inside an atomic statement import batch.
#[derive(Debug, Clone)]
pub enum StatementCommitAction {
    /// Insert a new transaction (and update account balance).
    InsertNew {
        raw_event_index: Option<usize>,
        input: CreateTransactionInput,
    },
    /// Enrich an existing duplicate transaction with missing metadata (zero balance change).
    EnrichDuplicate {
        existing_tx_id: Uuid,
        merchant: Option<String>,
        memo: Option<String>,
        provider_ref: Option<String>,
        posted_at: Option<DateTime<Utc>>,
        dedup_hash: Option<String>,
    },
    /// Merge an existing single-leg counterpart with the incoming leg into one reconciled `transfer`
    /// plus an optional bank admin fee expense (e.g. `Rp1.000` -> `Biaya Admin Bank`).
    MergeTransfer {
        raw_event_index: Option<usize>,
        existing_counterpart_id: Uuid,
        source_account_id: Uuid,
        counterparty_account_id: Uuid,
        transfer_amount: Decimal,
        currency: Currency,
        occurred_at: DateTime<Utc>,
        posted_at: Option<DateTime<Utc>>,
        merchant: Option<String>,
        memo: String,
        provider_ref: Option<String>,
        admin_fee: Option<(Decimal, String)>,
    },
}

/// Input plan for `TransactionRepo::commit_statement_batch`.
#[derive(Debug, Clone)]
pub struct StatementCommitPlan {
    pub target_account_id: Uuid,
    pub raw_events: Vec<CreateRawIngestionEventInput>,
    pub actions: Vec<StatementCommitAction>,
}

/// Summary returned after committing a statement batch in a single ACID transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatementCommitResult {
    pub inserted_events: usize,
    pub created_transactions: Vec<TransactionWithSplits>,
    pub enriched_transactions: Vec<Transaction>,
    pub merged_transfers: Vec<(TransactionWithSplits, Option<TransactionWithSplits>)>,
    pub account_balance: Decimal,
}

/// Parameters for [`TransactionRepo::enrich_and_reconcile_in_tx`].
#[derive(Debug, Clone)]
pub struct EnrichDuplicateParams<'a> {
    pub existing_tx_id: Uuid,
    pub merchant: Option<&'a str>,
    pub memo: Option<&'a str>,
    pub provider_ref: Option<&'a str>,
    pub posted_at: Option<DateTime<Utc>>,
    pub dedup_hash: Option<&'a str>,
}

/// Parameters for [`TransactionRepo::merge_into_transfer_in_tx`].
#[derive(Debug, Clone)]
pub struct MergeTransferParams {
    pub existing_counterpart_id: Uuid,
    pub source_account_id: Uuid,
    pub counterparty_account_id: Uuid,
    pub transfer_amount: Decimal,
    pub currency: Currency,
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    pub source_event_id: Option<Uuid>,
    pub admin_fee: Option<(Decimal, String)>,
}

/// Repository for `transactions` and `transaction_splits`.
#[derive(Debug, Clone)]
pub struct TransactionRepo {
    pool: PgPool,
}

impl TransactionRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists paginated transactions scoped to `user_id` with batch-loaded `splits[]`.
    pub async fn list(
        &self,
        user_id: Uuid,
        filter: TransactionFilter,
    ) -> Result<PaginatedTransactions, DomainError> {
        if filter.page < 1 || !(1..=500).contains(&filter.per_page) {
            return Err(DomainError::Validation(
                "page must be >= 1 and per_page must be between 1 and 500".to_string(),
            ));
        }

        let offset = i64::from(filter.page - 1) * i64::from(filter.per_page);
        let limit = i64::from(filter.per_page);

        let mut count_qb = QueryBuilder::<Postgres>::new(
            "SELECT COUNT(*)::BIGINT FROM transactions t WHERE t.user_id = ",
        );
        count_qb.push_bind(user_id);
        push_transaction_filters(&mut count_qb, user_id, &filter);
        let total: i64 = count_qb
            .build_query_scalar()
            .fetch_one(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let mut qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT t.id, t.user_id, t.account_id, t.counterparty_account_id, t.category_id,
                   t.kind, t.amount, t.currency, t.idr_amount, t.occurred_at, t.posted_at,
                   t.merchant, t.memo, t.provider_ref, t.dedup_hash, t.reconciliation_status,
                   t.source_event_id, t.created_at, t.updated_at
            FROM transactions t
            WHERE t.user_id = 
            "#,
        );
        qb.push_bind(user_id);
        push_transaction_filters(&mut qb, user_id, &filter);
        qb.push(" ORDER BY t.occurred_at DESC, t.created_at DESC, t.id DESC LIMIT ");
        qb.push_bind(limit);
        qb.push(" OFFSET ");
        qb.push_bind(offset);

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let mut txs = Vec::with_capacity(rows.len());
        let mut tx_ids = Vec::with_capacity(rows.len());
        for row in &rows {
            let tx = row_to_transaction(row)?;
            tx_ids.push(tx.id);
            txs.push(tx);
        }

        let mut splits_map = fetch_splits_batch(&self.pool, &tx_ids).await?;
        let transactions = txs
            .into_iter()
            .map(|transaction| {
                let splits = splits_map.remove(&transaction.id).unwrap_or_default();
                TransactionWithSplits {
                    transaction,
                    splits,
                }
            })
            .collect();

        Ok(PaginatedTransactions {
            transactions,
            total,
            page: filter.page,
            per_page: filter.per_page,
        })
    }

    /// Fetches a single transaction and its splits, strictly scoped to `user_id`.
    pub async fn find_by_id(
        &self,
        user_id: Uuid,
        tx_id: Uuid,
    ) -> Result<TransactionWithSplits, DomainError> {
        let row = sqlx::query(
            r#"
            SELECT id, user_id, account_id, counterparty_account_id, category_id,
                   kind, amount, currency, idr_amount, occurred_at, posted_at,
                   merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                   source_event_id, created_at, updated_at
            FROM transactions
            WHERE id = $1 AND user_id = $2
            "#,
        )
        .bind(tx_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        let transaction = match row {
            Some(r) => row_to_transaction(&r)?,
            None => return Err(DomainError::NotFound("transaction not found".to_string())),
        };

        let splits = fetch_splits_for_tx(&self.pool, transaction.id).await?;
        Ok(TransactionWithSplits {
            transaction,
            splits,
        })
    }

    /// Creates a transaction (with optional splits) and updates affected account balances
    /// inside a single PostgreSQL ACID transaction.
    pub async fn create(
        &self,
        user_id: Uuid,
        input: CreateTransactionInput,
    ) -> Result<TransactionWithSplits, DomainError> {
        let mut db_tx = self.pool.begin().await.map_err(map_sqlx_error)?;
        let created = Self::create_in_tx(&mut db_tx, user_id, input).await?;
        db_tx.commit().await.map_err(map_sqlx_error)?;
        Ok(created)
    }

    /// Composable transactional variant of [`Self::create`].
    pub async fn create_in_tx(
        db_tx: &mut SqlxTx<'_, Postgres>,
        user_id: Uuid,
        input: CreateTransactionInput,
    ) -> Result<TransactionWithSplits, DomainError> {
        let mut lock_ids = vec![input.account_id];
        if let Some(cp_id) = input.counterparty_account_id {
            lock_ids.push(cp_id);
        }
        let mut accounts = lock_accounts_for_update(db_tx, user_id, &lock_ids).await?;

        let primary = accounts
            .get(&input.account_id)
            .ok_or_else(|| DomainError::NotFound("account not found".to_string()))?
            .clone();

        let currency = input.currency.unwrap_or(primary.currency);
        if currency != primary.currency {
            return Err(DomainError::CurrencyMismatch);
        }

        validate_tx_kind_and_counterparty(
            input.kind,
            input.account_id,
            input.counterparty_account_id,
            &accounts,
            primary.currency,
        )?;

        validate_monetary_precision(input.amount, "transaction amount")?;

        if let Some(event_id) = input.source_event_id {
            ensure_source_event_owned(db_tx, user_id, event_id).await?;
        }

        let effective_category_id = if input.splits.is_empty() {
            if let Some(cid) = input.category_id {
                ensure_category_owned_and_direction(db_tx, user_id, cid, input.kind).await?;
                Some(cid)
            } else {
                None
            }
        } else {
            validate_splits_in_tx(db_tx, user_id, input.kind, input.amount, &input.splits).await?;
            None
        };

        let money = Money::new(input.amount, currency);
        let (primary_delta, cp_delta) = signed_balance_delta(input.kind, money)?;
        let rate_to_idr = ExchangeRateRepo::get_rate_in_tx(db_tx, user_id, currency).await?;
        let idr_amount = money.convert_to_idr(rate_to_idr)?.amount();

        // Apply balance deltas in memory first so any overflow rolls back before persisting.
        let updated_primary = primary.balance_money().checked_add(primary_delta)?;
        if let Some(acc) = accounts.get_mut(&input.account_id) {
            acc.balance = updated_primary.amount();
        }
        if let (Some(cp_id), Some(delta)) = (input.counterparty_account_id, cp_delta) {
            let cp = accounts.get_mut(&cp_id).ok_or_else(|| {
                DomainError::NotFound("counterparty account not found".to_string())
            })?;
            cp.balance = cp.balance_money().checked_add(delta)?.amount();
        }

        let provider_ref = normalize_optional(input.provider_ref);
        let merchant = normalize_optional(input.merchant);
        let dedup_hash = normalize_optional(input.dedup_hash);

        let tx_row = sqlx::query(
            r#"
            INSERT INTO transactions (
                user_id, account_id, counterparty_account_id, category_id,
                kind, amount, currency, idr_amount, occurred_at, posted_at,
                merchant, memo, provider_ref, dedup_hash, reconciliation_status, source_event_id
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
            RETURNING id, user_id, account_id, counterparty_account_id, category_id,
                      kind, amount, currency, idr_amount, occurred_at, posted_at,
                      merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                      source_event_id, created_at, updated_at
            "#,
        )
        .bind(user_id)
        .bind(input.account_id)
        .bind(input.counterparty_account_id)
        .bind(effective_category_id)
        .bind(input.kind.as_str())
        .bind(input.amount)
        .bind(currency.as_str())
        .bind(idr_amount)
        .bind(input.occurred_at)
        .bind(input.posted_at)
        .bind(merchant)
        .bind(&input.memo)
        .bind(provider_ref)
        .bind(dedup_hash)
        .bind(input.reconciliation_status.as_str())
        .bind(input.source_event_id)
        .fetch_one(&mut **db_tx)
        .await
        .map_err(map_tx_write_error)?;

        let transaction = row_to_transaction(&tx_row)?;
        let splits = insert_splits_in_tx(db_tx, transaction.id, &input.splits).await?;

        persist_account_balances_in_tx(db_tx, user_id, &accounts, &lock_ids).await?;

        Ok(TransactionWithSplits {
            transaction,
            splits,
        })
    }

    /// Updates a transaction and atomically reverses old balance deltas, applies new deltas,
    /// and replaces splits if supplied.
    pub async fn update(
        &self,
        user_id: Uuid,
        tx_id: Uuid,
        input: UpdateTransactionInput,
    ) -> Result<TransactionWithSplits, DomainError> {
        let mut db_tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, user_id, account_id, counterparty_account_id, category_id,
                   kind, amount, currency, idr_amount, occurred_at, posted_at,
                   merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                   source_event_id, created_at, updated_at
            FROM transactions
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(tx_id)
        .bind(user_id)
        .fetch_optional(&mut *db_tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing_row {
            Some(r) => row_to_transaction(&r)?,
            None => return Err(DomainError::NotFound("transaction not found".to_string())),
        };

        let new_account_id = input.account_id.unwrap_or(existing.account_id);
        let new_counterparty_id = match input.counterparty_account_id {
            PatchField::Missing => existing.counterparty_account_id,
            PatchField::Null => None,
            PatchField::Value(id) => Some(id),
        };
        let new_kind = input.kind.unwrap_or(existing.kind);
        let new_amount = input.amount.unwrap_or(existing.amount);
        let new_occurred_at = input.occurred_at.unwrap_or(existing.occurred_at);
        let new_posted_at = match input.posted_at {
            PatchField::Missing => existing.posted_at,
            PatchField::Null => None,
            PatchField::Value(ts) => Some(ts),
        };
        let new_merchant = match input.merchant {
            PatchField::Missing => existing.merchant,
            PatchField::Null => None,
            PatchField::Value(m) => normalize_optional(Some(m)),
        };
        let new_memo = input.memo.unwrap_or(existing.memo);
        let new_provider_ref = match input.provider_ref {
            PatchField::Missing => existing.provider_ref,
            PatchField::Null => None,
            PatchField::Value(pr) => normalize_optional(Some(pr)),
        };
        let new_recon_status = input
            .reconciliation_status
            .unwrap_or(existing.reconciliation_status);

        // Lock union of old and new accounts in deterministic sorted UUID order.
        let mut lock_ids = vec![existing.account_id, new_account_id];
        if let Some(cp) = existing.counterparty_account_id {
            lock_ids.push(cp);
        }
        if let Some(cp) = new_counterparty_id {
            lock_ids.push(cp);
        }
        let mut accounts = lock_accounts_for_update(&mut db_tx, user_id, &lock_ids).await?;

        let new_primary = accounts
            .get(&new_account_id)
            .ok_or_else(|| DomainError::NotFound("account not found".to_string()))?
            .clone();
        let new_currency = new_primary.currency;
        if new_currency != existing.currency {
            return Err(DomainError::Validation(
                "cannot move transaction to an account with a different currency".to_string(),
            ));
        }

        validate_tx_kind_and_counterparty(
            new_kind,
            new_account_id,
            new_counterparty_id,
            &accounts,
            new_currency,
        )?;

        validate_monetary_precision(new_amount, "transaction amount")?;

        // Reverse old balance effect.
        let old_money = Money::new(existing.amount, existing.currency);
        let (old_p_delta, old_cp_delta) = signed_balance_delta(existing.kind, old_money)?;
        if let Some(acc) = accounts.get_mut(&existing.account_id) {
            acc.balance = acc
                .balance_money()
                .checked_add(old_p_delta.checked_neg()?)?
                .amount();
        }
        if let (Some(cp_id), Some(delta)) = (existing.counterparty_account_id, old_cp_delta) {
            if let Some(acc) = accounts.get_mut(&cp_id) {
                acc.balance = acc
                    .balance_money()
                    .checked_add(delta.checked_neg()?)?
                    .amount();
            }
        }

        // Validate splits: either newly supplied or existing splits if omitted.
        let existing_splits = fetch_splits_for_tx_in_tx(&mut db_tx, tx_id).await?;
        let (replace_splits, effective_split_inputs) = match input.splits {
            Some(new_splits) => (true, new_splits),
            None => (
                false,
                existing_splits
                    .iter()
                    .map(|s| SplitInput {
                        category_id: s.category_id,
                        amount: s.amount,
                        memo: s.memo.clone(),
                    })
                    .collect(),
            ),
        };

        let new_category_id = if effective_split_inputs.is_empty() {
            let candidate_cat = match input.category_id {
                PatchField::Missing => existing.category_id,
                PatchField::Null => None,
                PatchField::Value(cid) => Some(cid),
            };
            if let Some(cid) = candidate_cat {
                if new_kind != TransactionKind::Transfer {
                    ensure_category_owned_and_direction(&mut db_tx, user_id, cid, new_kind).await?;
                    Some(cid)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            validate_splits_in_tx(
                &mut db_tx,
                user_id,
                new_kind,
                new_amount,
                &effective_split_inputs,
            )
            .await?;
            None
        };

        // Apply new balance effect. Preserve historical idr_amount on metadata-only updates.
        let new_money = Money::new(new_amount, new_currency);
        let (new_p_delta, new_cp_delta) = signed_balance_delta(new_kind, new_money)?;
        let new_idr_amount = if new_amount != existing.amount || new_currency != existing.currency {
            let rate_to_idr =
                ExchangeRateRepo::get_rate_in_tx(&mut db_tx, user_id, new_currency).await?;
            new_money.convert_to_idr(rate_to_idr)?.amount()
        } else {
            existing.idr_amount
        };

        if let Some(acc) = accounts.get_mut(&new_account_id) {
            acc.balance = acc.balance_money().checked_add(new_p_delta)?.amount();
        }
        if let (Some(cp_id), Some(delta)) = (new_counterparty_id, new_cp_delta) {
            if let Some(acc) = accounts.get_mut(&cp_id) {
                acc.balance = acc.balance_money().checked_add(delta)?.amount();
            }
        }

        let updated_row = sqlx::query(
            r#"
            UPDATE transactions
            SET account_id              = $3,
                counterparty_account_id = $4,
                category_id             = $5,
                kind                    = $6,
                amount                  = $7,
                currency                = $8,
                idr_amount              = $9,
                occurred_at             = $10,
                posted_at               = $11,
                merchant                = $12,
                memo                    = $13,
                provider_ref            = $14,
                reconciliation_status   = $15
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, account_id, counterparty_account_id, category_id,
                      kind, amount, currency, idr_amount, occurred_at, posted_at,
                      merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                      source_event_id, created_at, updated_at
            "#,
        )
        .bind(tx_id)
        .bind(user_id)
        .bind(new_account_id)
        .bind(new_counterparty_id)
        .bind(new_category_id)
        .bind(new_kind.as_str())
        .bind(new_amount)
        .bind(new_currency.as_str())
        .bind(new_idr_amount)
        .bind(new_occurred_at)
        .bind(new_posted_at)
        .bind(new_merchant)
        .bind(&new_memo)
        .bind(new_provider_ref)
        .bind(new_recon_status.as_str())
        .fetch_one(&mut *db_tx)
        .await
        .map_err(map_tx_write_error)?;

        let transaction = row_to_transaction(&updated_row)?;
        let final_splits = if replace_splits {
            sqlx::query("DELETE FROM transaction_splits WHERE transaction_id = $1")
                .bind(tx_id)
                .execute(&mut *db_tx)
                .await
                .map_err(map_sqlx_error)?;
            insert_splits_in_tx(&mut db_tx, tx_id, &effective_split_inputs).await?
        } else {
            existing_splits
        };

        persist_account_balances_in_tx(&mut db_tx, user_id, &accounts, &lock_ids).await?;
        db_tx.commit().await.map_err(map_sqlx_error)?;

        Ok(TransactionWithSplits {
            transaction,
            splits: final_splits,
        })
    }

    /// Deletes a transaction and atomically reverses its signed balance delta(s).
    pub async fn delete(&self, user_id: Uuid, tx_id: Uuid) -> Result<(), DomainError> {
        let mut db_tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, user_id, account_id, counterparty_account_id, category_id,
                   kind, amount, currency, idr_amount, occurred_at, posted_at,
                   merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                   source_event_id, created_at, updated_at
            FROM transactions
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(tx_id)
        .bind(user_id)
        .fetch_optional(&mut *db_tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing_row {
            Some(r) => row_to_transaction(&r)?,
            None => return Err(DomainError::NotFound("transaction not found".to_string())),
        };

        let mut lock_ids = vec![existing.account_id];
        if let Some(cp) = existing.counterparty_account_id {
            lock_ids.push(cp);
        }
        let mut accounts = lock_accounts_for_update(&mut db_tx, user_id, &lock_ids).await?;

        let old_money = Money::new(existing.amount, existing.currency);
        let (p_delta, cp_delta) = signed_balance_delta(existing.kind, old_money)?;
        if let Some(acc) = accounts.get_mut(&existing.account_id) {
            acc.balance = acc
                .balance_money()
                .checked_add(p_delta.checked_neg()?)?
                .amount();
        }
        if let (Some(cp_id), Some(delta)) = (existing.counterparty_account_id, cp_delta) {
            if let Some(acc) = accounts.get_mut(&cp_id) {
                acc.balance = acc
                    .balance_money()
                    .checked_add(delta.checked_neg()?)?
                    .amount();
            }
        }

        sqlx::query("DELETE FROM transactions WHERE id = $1 AND user_id = $2")
            .bind(tx_id)
            .bind(user_id)
            .execute(&mut *db_tx)
            .await
            .map_err(map_sqlx_error)?;

        persist_account_balances_in_tx(&mut db_tx, user_id, &accounts, &lock_ids).await?;
        db_tx.commit().await.map_err(map_sqlx_error)?;
        Ok(())
    }

    /// Lists non-transfer, non-split transactions for deterministic category rule application.
    pub async fn list_for_rule_application(
        &self,
        user_id: Uuid,
        only_uncategorized: bool,
    ) -> Result<Vec<Transaction>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT t.id, t.user_id, t.account_id, t.counterparty_account_id, t.category_id,
                   t.kind, t.amount, t.currency, t.idr_amount, t.occurred_at, t.posted_at,
                   t.merchant, t.memo, t.provider_ref, t.dedup_hash, t.reconciliation_status,
                   t.source_event_id, t.created_at, t.updated_at
            FROM transactions t
            WHERE t.user_id = 
            "#,
        );
        qb.push_bind(user_id);
        qb.push(" AND t.kind IN ('income', 'expense')");
        if only_uncategorized {
            qb.push(" AND t.category_id IS NULL");
        }
        qb.push(
            " AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id) ORDER BY t.occurred_at DESC",
        );

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_transaction).collect()
    }

    /// Atomically assigns categories to multiple transactions (`(tx_id, category_id)` pairs).
    ///
    /// Validates that every `category_id` belongs to `user_id` and matches the target
    /// transaction's `kind` direction; any mismatch rolls back the entire batch.
    pub async fn bulk_assign_categories(
        &self,
        user_id: Uuid,
        updates: &[(Uuid, Uuid)],
    ) -> Result<u64, DomainError> {
        if updates.is_empty() {
            return Ok(0);
        }

        let mut db_tx = self.pool.begin().await.map_err(map_sqlx_error)?;
        let mut updated_count = 0u64;

        for (tx_id, category_id) in updates {
            let raw_dir: Option<String> = sqlx::query_scalar(
                "SELECT direction FROM categories WHERE id = $1 AND user_id = $2",
            )
            .bind(*category_id)
            .bind(user_id)
            .fetch_optional(&mut *db_tx)
            .await
            .map_err(map_sqlx_error)?;

            let Some(raw_dir) = raw_dir else {
                return Err(DomainError::NotFound("category not found".to_string()));
            };
            let cat_dir: CategoryDirection = parse_enum(&raw_dir)?;

            let raw_kind: Option<String> =
                sqlx::query_scalar("SELECT kind FROM transactions WHERE id = $1 AND user_id = $2")
                    .bind(*tx_id)
                    .bind(user_id)
                    .fetch_optional(&mut *db_tx)
                    .await
                    .map_err(map_sqlx_error)?;

            if let Some(raw_kind) = raw_kind {
                let kind: TransactionKind = parse_enum(&raw_kind)?;
                match kind {
                    TransactionKind::Income if cat_dir != CategoryDirection::Income => {
                        return Err(DomainError::Validation(
                            "category direction must match transaction kind".to_string(),
                        ));
                    }
                    TransactionKind::Expense if cat_dir != CategoryDirection::Expense => {
                        return Err(DomainError::Validation(
                            "category direction must match transaction kind".to_string(),
                        ));
                    }
                    _ => {}
                }
            }

            let result = sqlx::query(
                r#"
                UPDATE transactions
                SET category_id = $3,
                    reconciliation_status = CASE
                        WHEN reconciliation_status = 'needs_review' THEN 'unreconciled'
                        ELSE reconciliation_status
                    END
                WHERE id = $1 AND user_id = $2
                  AND kind IN ('income', 'expense')
                  AND EXISTS (
                      SELECT 1 FROM categories c
                      WHERE c.id = $3 AND c.user_id = $2 AND c.direction = transactions.kind
                  )
                "#,
            )
            .bind(*tx_id)
            .bind(user_id)
            .bind(*category_id)
            .execute(&mut *db_tx)
            .await
            .map_err(map_sqlx_error)?;
            updated_count += result.rows_affected();
        }

        db_tx.commit().await.map_err(map_sqlx_error)?;
        Ok(updated_count)
    }

    /// Finds candidate transactions for deduplication and transfer reconciliation within a time window.
    pub async fn find_candidates_for_dedup_and_recon(
        &self,
        user_id: Uuid,
        min_occurred_at: DateTime<Utc>,
        max_occurred_at: DateTime<Utc>,
    ) -> Result<Vec<Transaction>, DomainError> {
        let rows = sqlx::query(
            r#"
            SELECT id, user_id, account_id, counterparty_account_id, category_id,
                   kind, amount, currency, idr_amount, occurred_at, posted_at,
                   merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                   source_event_id, created_at, updated_at
            FROM transactions
            WHERE user_id = $1 AND occurred_at >= $2 AND occurred_at <= $3
            ORDER BY occurred_at ASC, created_at ASC
            "#,
        )
        .bind(user_id)
        .bind(min_occurred_at)
        .bind(max_occurred_at)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_transaction).collect()
    }

    /// Enriches missing metadata on an existing duplicate transaction and marks it `reconciled`
    /// without altering account balances.
    pub async fn enrich_and_reconcile_in_tx(
        db_tx: &mut SqlxTx<'_, Postgres>,
        user_id: Uuid,
        params: EnrichDuplicateParams<'_>,
    ) -> Result<Transaction, DomainError> {
        let row = sqlx::query(
            r#"
            UPDATE transactions
            SET merchant              = COALESCE(NULLIF(btrim(merchant), ''), NULLIF(btrim($3), '')),
                memo                  = CASE WHEN btrim(memo) = '' AND $4 IS NOT NULL AND btrim($4) <> '' THEN $4 ELSE memo END,
                provider_ref          = COALESCE(provider_ref, NULLIF(btrim($5), '')),
                posted_at             = COALESCE(posted_at, $6),
                dedup_hash            = COALESCE(dedup_hash, NULLIF(btrim($7), '')),
                reconciliation_status = 'reconciled'
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, account_id, counterparty_account_id, category_id,
                      kind, amount, currency, idr_amount, occurred_at, posted_at,
                      merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                      source_event_id, created_at, updated_at
            "#,
        )
        .bind(params.existing_tx_id)
        .bind(user_id)
        .bind(params.merchant)
        .bind(params.memo)
        .bind(params.provider_ref)
        .bind(params.posted_at)
        .bind(params.dedup_hash)
        .fetch_optional(&mut **db_tx)
        .await
        .map_err(map_tx_write_error)?;

        match row {
            Some(r) => row_to_transaction(&r),
            None => Err(DomainError::NotFound("transaction not found".to_string())),
        }
    }

    /// Merges an existing single-leg transaction into a reconciled `transfer` (`source -> counterparty`)
    /// plus an optional bank admin fee expense (e.g. `Rp1.000` -> `Biaya Admin Bank`), all inside `db_tx`.
    pub async fn merge_into_transfer_in_tx(
        db_tx: &mut SqlxTx<'_, Postgres>,
        user_id: Uuid,
        params: MergeTransferParams,
    ) -> Result<(TransactionWithSplits, Option<TransactionWithSplits>), DomainError> {
        if params.source_account_id == params.counterparty_account_id {
            return Err(DomainError::Validation(
                "transfer source and counterparty accounts must differ".to_string(),
            ));
        }
        validate_monetary_precision(params.transfer_amount, "transfer amount")?;

        if let Some(event_id) = params.source_event_id {
            ensure_source_event_owned(db_tx, user_id, event_id).await?;
        }

        let existing_row = sqlx::query(
            r#"
            SELECT id, user_id, account_id, counterparty_account_id, category_id,
                   kind, amount, currency, idr_amount, occurred_at, posted_at,
                   merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                   source_event_id, created_at, updated_at
            FROM transactions
            WHERE id = $1 AND user_id = $2
            FOR UPDATE
            "#,
        )
        .bind(params.existing_counterpart_id)
        .bind(user_id)
        .fetch_optional(&mut **db_tx)
        .await
        .map_err(map_sqlx_error)?;

        let existing = match existing_row {
            Some(r) => row_to_transaction(&r)?,
            None => return Err(DomainError::NotFound("transaction not found".to_string())),
        };

        // A second importer may have planned this match before the row lock was acquired.
        if existing.kind == TransactionKind::Transfer
            || existing.reconciliation_status == ReconciliationStatus::Reconciled
        {
            return Err(DomainError::Conflict(
                "counterpart already reconciled".into(),
            ));
        }

        let mut lock_ids = vec![
            params.source_account_id,
            params.counterparty_account_id,
            existing.account_id,
        ];
        if let Some(cp) = existing.counterparty_account_id {
            lock_ids.push(cp);
        }
        let mut accounts = lock_accounts_for_update(db_tx, user_id, &lock_ids).await?;

        let source_acc = accounts
            .get(&params.source_account_id)
            .ok_or_else(|| DomainError::NotFound("account not found".to_string()))?;
        let dest_acc = accounts
            .get(&params.counterparty_account_id)
            .ok_or_else(|| DomainError::NotFound("counterparty account not found".to_string()))?;
        if source_acc.currency != params.currency || dest_acc.currency != params.currency {
            return Err(DomainError::CurrencyMismatch);
        }

        // Reverse existing counterpart leg delta.
        let old_money = Money::new(existing.amount, existing.currency);
        let (old_p_delta, old_cp_delta) = signed_balance_delta(existing.kind, old_money)?;
        if let Some(acc) = accounts.get_mut(&existing.account_id) {
            acc.balance = acc
                .balance_money()
                .checked_add(old_p_delta.checked_neg()?)?
                .amount();
        }
        if let (Some(cp_id), Some(delta)) = (existing.counterparty_account_id, old_cp_delta) {
            if let Some(acc) = accounts.get_mut(&cp_id) {
                acc.balance = acc
                    .balance_money()
                    .checked_add(delta.checked_neg()?)?
                    .amount();
            }
        }

        // Apply reconciled transfer delta.
        let transfer_money = Money::new(params.transfer_amount, params.currency);
        let (tx_p_delta, tx_cp_delta) =
            signed_balance_delta(TransactionKind::Transfer, transfer_money)?;
        let rate_to_idr = ExchangeRateRepo::get_rate_in_tx(db_tx, user_id, params.currency).await?;
        let idr_amount = transfer_money.convert_to_idr(rate_to_idr)?.amount();

        if let Some(acc) = accounts.get_mut(&params.source_account_id) {
            acc.balance = acc.balance_money().checked_add(tx_p_delta)?.amount();
        }
        if let Some(delta) = tx_cp_delta {
            if let Some(acc) = accounts.get_mut(&params.counterparty_account_id) {
                acc.balance = acc.balance_money().checked_add(delta)?.amount();
            }
        }

        // Remove any splits on the old leg before converting to transfer.
        sqlx::query("DELETE FROM transaction_splits WHERE transaction_id = $1")
            .bind(params.existing_counterpart_id)
            .execute(&mut **db_tx)
            .await
            .map_err(map_sqlx_error)?;

        let merged_row = sqlx::query(
            r#"
            UPDATE transactions
            SET account_id              = $3,
                counterparty_account_id = $4,
                category_id             = NULL,
                kind                    = 'transfer',
                amount                  = $5,
                currency                = $6,
                idr_amount              = $7,
                occurred_at             = $8,
                posted_at               = COALESCE($9, posted_at),
                merchant                = COALESCE($10, merchant),
                memo                    = $11,
                provider_ref            = COALESCE($12, provider_ref),
                reconciliation_status   = 'reconciled',
                source_event_id         = COALESCE($13, source_event_id)
            WHERE id = $1 AND user_id = $2
            RETURNING id, user_id, account_id, counterparty_account_id, category_id,
                      kind, amount, currency, idr_amount, occurred_at, posted_at,
                      merchant, memo, provider_ref, dedup_hash, reconciliation_status,
                      source_event_id, created_at, updated_at
            "#,
        )
        .bind(params.existing_counterpart_id)
        .bind(user_id)
        .bind(params.source_account_id)
        .bind(params.counterparty_account_id)
        .bind(params.transfer_amount)
        .bind(params.currency.as_str())
        .bind(idr_amount)
        .bind(params.occurred_at)
        .bind(params.posted_at)
        .bind(normalize_optional(params.merchant))
        .bind(&params.memo)
        .bind(normalize_optional(params.provider_ref))
        .bind(params.source_event_id)
        .fetch_one(&mut **db_tx)
        .await
        .map_err(map_tx_write_error)?;

        let merged_tx = TransactionWithSplits {
            transaction: row_to_transaction(&merged_row)?,
            splits: Vec::new(),
        };

        persist_account_balances_in_tx(db_tx, user_id, &accounts, &lock_ids).await?;

        let fee_tx = if let Some((fee_amount, fee_memo)) = params.admin_fee {
            if fee_amount > Decimal::ZERO {
                let fee_cat_id: Option<Uuid> = sqlx::query_scalar(
                    r#"
                    SELECT id FROM categories
                    WHERE user_id = $1 AND direction = 'expense' AND lower(btrim(name)) = 'biaya admin bank'
                    LIMIT 1
                    "#,
                )
                .bind(user_id)
                .fetch_optional(&mut **db_tx)
                .await
                .map_err(map_sqlx_error)?;

                let fee_input = CreateTransactionInput {
                    account_id: params.source_account_id,
                    counterparty_account_id: None,
                    category_id: fee_cat_id,
                    kind: TransactionKind::Expense,
                    amount: fee_amount,
                    currency: Some(params.currency),
                    occurred_at: params.occurred_at,
                    posted_at: params.posted_at,
                    merchant: Some("Bank BCA".to_string()),
                    memo: fee_memo,
                    provider_ref: None,
                    dedup_hash: None,
                    reconciliation_status: ReconciliationStatus::Reconciled,
                    source_event_id: params.source_event_id,
                    splits: Vec::new(),
                };
                Some(Self::create_in_tx(db_tx, user_id, fee_input).await?)
            } else {
                None
            }
        } else {
            None
        };

        Ok((merged_tx, fee_tx))
    }

    /// Executes an entire statement import batch (raw event archival, inserts, duplicate enrichments,
    /// and transfer merges with optional admin fee expenses) inside ONE PostgreSQL ACID transaction.
    pub async fn commit_statement_batch(
        &self,
        user_id: Uuid,
        plan: StatementCommitPlan,
    ) -> Result<StatementCommitResult, DomainError> {
        let mut db_tx = self.pool.begin().await.map_err(map_sqlx_error)?;

        // Enforce global `transactions -> accounts` lock order across commit_statement_batch,
        // update, and delete to eliminate AB-BA deadlocks.
        let mut lock_ids = vec![plan.target_account_id];
        let mut tx_ids_to_lock = Vec::new();
        for action in &plan.actions {
            match action {
                StatementCommitAction::InsertNew { input, .. } => {
                    lock_ids.push(input.account_id);
                    if let Some(cp) = input.counterparty_account_id {
                        lock_ids.push(cp);
                    }
                }
                StatementCommitAction::MergeTransfer {
                    existing_counterpart_id,
                    source_account_id,
                    counterparty_account_id,
                    ..
                } => {
                    tx_ids_to_lock.push(*existing_counterpart_id);
                    lock_ids.push(*source_account_id);
                    lock_ids.push(*counterparty_account_id);
                }
                StatementCommitAction::EnrichDuplicate { existing_tx_id, .. } => {
                    tx_ids_to_lock.push(*existing_tx_id);
                }
            }
        }

        if !tx_ids_to_lock.is_empty() {
            tx_ids_to_lock.sort_unstable();
            tx_ids_to_lock.dedup();

            let tx_rows = sqlx::query(
                r#"
                SELECT id, account_id, counterparty_account_id
                FROM transactions
                WHERE user_id = $1 AND id = ANY($2)
                ORDER BY id ASC
                FOR UPDATE
                "#,
            )
            .bind(user_id)
            .bind(&tx_ids_to_lock)
            .fetch_all(&mut *db_tx)
            .await
            .map_err(map_sqlx_error)?;

            if tx_rows.len() != tx_ids_to_lock.len() {
                return Err(DomainError::NotFound("transaction not found".to_string()));
            }

            for row in &tx_rows {
                let acc_id: Uuid = row.try_get("account_id").map_err(map_sqlx_error)?;
                let cp_id: Option<Uuid> = row
                    .try_get("counterparty_account_id")
                    .map_err(map_sqlx_error)?;
                lock_ids.push(acc_id);
                if let Some(cp) = cp_id {
                    lock_ids.push(cp);
                }
            }
        }

        let _locked = lock_accounts_for_update(&mut db_tx, user_id, &lock_ids).await?;

        // 1. Archive raw events idempotently before applying mutations.
        let mut event_ids = Vec::with_capacity(plan.raw_events.len());
        let mut inserted_events = 0usize;
        for event_input in plan.raw_events {
            let (ev, was_inserted) =
                RawIngestionRepo::insert_idempotent_in_tx(&mut db_tx, user_id, event_input).await?;
            if was_inserted {
                inserted_events += 1;
            }
            event_ids.push(ev.id);
        }

        // A concurrent import can finish between classification and account locking.
        // Read the persisted event links once under the account lock before inserting.
        let linked: Vec<Uuid> = sqlx::query_scalar(
            "SELECT source_event_id FROM transactions WHERE user_id = $1 AND source_event_id = ANY($2)",
        )
        .bind(user_id)
        .bind(&event_ids)
        .fetch_all(&mut *db_tx)
        .await
        .map_err(map_sqlx_error)?;
        let linked: HashSet<_> = linked.into_iter().collect();

        // 2. Apply each classified action inside the same transaction.
        let mut created_transactions = Vec::new();
        let mut enriched_transactions = Vec::new();
        let mut merged_transfers = Vec::new();

        for action in plan.actions {
            match action {
                StatementCommitAction::InsertNew {
                    raw_event_index,
                    mut input,
                } => {
                    if input.source_event_id.is_none() {
                        input.source_event_id =
                            raw_event_index.and_then(|idx| event_ids.get(idx).copied());
                    }
                    if input.source_event_id.is_some_and(|id| linked.contains(&id)) {
                        continue;
                    }
                    let created = Self::create_in_tx(&mut db_tx, user_id, input).await?;
                    created_transactions.push(created);
                }
                StatementCommitAction::EnrichDuplicate {
                    existing_tx_id,
                    merchant,
                    memo,
                    provider_ref,
                    posted_at,
                    dedup_hash,
                } => {
                    let enriched = Self::enrich_and_reconcile_in_tx(
                        &mut db_tx,
                        user_id,
                        EnrichDuplicateParams {
                            existing_tx_id,
                            merchant: merchant.as_deref(),
                            memo: memo.as_deref(),
                            provider_ref: provider_ref.as_deref(),
                            posted_at,
                            dedup_hash: dedup_hash.as_deref(),
                        },
                    )
                    .await?;
                    enriched_transactions.push(enriched);
                }
                StatementCommitAction::MergeTransfer {
                    raw_event_index,
                    existing_counterpart_id,
                    source_account_id,
                    counterparty_account_id,
                    transfer_amount,
                    currency,
                    occurred_at,
                    posted_at,
                    merchant,
                    memo,
                    provider_ref,
                    admin_fee,
                } => {
                    let source_event_id =
                        raw_event_index.and_then(|idx| event_ids.get(idx).copied());
                    let merged = Self::merge_into_transfer_in_tx(
                        &mut db_tx,
                        user_id,
                        MergeTransferParams {
                            existing_counterpart_id,
                            source_account_id,
                            counterparty_account_id,
                            transfer_amount,
                            currency,
                            occurred_at,
                            posted_at,
                            merchant,
                            memo,
                            provider_ref,
                            source_event_id,
                            admin_fee,
                        },
                    )
                    .await?;
                    merged_transfers.push(merged);
                }
            }
        }

        let account_balance: Decimal =
            sqlx::query_scalar("SELECT balance FROM accounts WHERE id = $1 AND user_id = $2")
                .bind(plan.target_account_id)
                .bind(user_id)
                .fetch_one(&mut *db_tx)
                .await
                .map_err(map_sqlx_error)?;

        db_tx.commit().await.map_err(map_sqlx_error)?;

        Ok(StatementCommitResult {
            inserted_events,
            created_transactions,
            enriched_transactions,
            merged_transfers,
            account_balance,
        })
    }

    /// Queries transactions with joined account/category names and batch-loaded splits for export.
    pub async fn list_for_export(
        &self,
        user_id: Uuid,
        filter: ExportFilter,
    ) -> Result<Vec<ExportTransactionRow>, DomainError> {
        let mut qb = QueryBuilder::<Postgres>::new(
            r#"
            SELECT t.id, t.user_id, t.account_id, t.counterparty_account_id, t.category_id,
                   t.kind, t.amount, t.currency, t.idr_amount, t.occurred_at, t.posted_at,
                   t.merchant, t.memo, t.provider_ref, t.dedup_hash, t.reconciliation_status,
                   t.source_event_id, t.created_at, t.updated_at,
                   a.name AS account_name,
                   c.name AS category_name
            FROM transactions t
            INNER JOIN accounts a ON a.id = t.account_id
            LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
            WHERE t.user_id = 
            "#,
        );
        qb.push_bind(user_id);

        if let Some(from) = filter.from {
            qb.push(" AND t.occurred_at >= ");
            qb.push_bind(from);
        }
        if let Some(to) = filter.to {
            qb.push(" AND t.occurred_at <= ");
            qb.push_bind(to);
        }
        if let Some(account_id) = filter.account_id {
            qb.push(" AND (t.account_id = ");
            qb.push_bind(account_id);
            qb.push(" OR t.counterparty_account_id = ");
            qb.push_bind(account_id);
            qb.push(')');
        }
        if let Some(group_id) = filter.group_id {
            qb.push(" AND (a.group_id = ");
            qb.push_bind(group_id);
            qb.push(
                " OR EXISTS (SELECT 1 FROM accounts cp WHERE cp.id = t.counterparty_account_id AND cp.group_id = ",
            );
            qb.push_bind(group_id);
            qb.push("))");
        }
        qb.push(" ORDER BY t.occurred_at DESC, t.created_at DESC, t.id DESC");

        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx_error)?;

        let mut tx_ids = Vec::with_capacity(rows.len());
        let mut temp = Vec::with_capacity(rows.len());
        for row in &rows {
            let transaction = row_to_transaction(row)?;
            let account_name: String = row.try_get("account_name").map_err(map_sqlx_error)?;
            let category_name: Option<String> =
                row.try_get("category_name").map_err(map_sqlx_error)?;
            tx_ids.push(transaction.id);
            temp.push((transaction, account_name, category_name));
        }

        let mut splits_map = fetch_splits_batch(&self.pool, &tx_ids).await?;
        let out = temp
            .into_iter()
            .map(|(transaction, account_name, category_name)| {
                let splits = splits_map.remove(&transaction.id).unwrap_or_default();
                ExportTransactionRow {
                    transaction,
                    splits,
                    account_name,
                    category_name,
                }
            })
            .collect();

        Ok(out)
    }
}

/// Deterministically locks all unique accounts in ascending UUID order (`ORDER BY id ASC FOR UPDATE`)
/// to prevent deadlocks under concurrent opposite transfers.
async fn lock_accounts_for_update(
    db_tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
    account_ids: &[Uuid],
) -> Result<HashMap<Uuid, Account>, DomainError> {
    let mut ids = account_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();

    let rows = sqlx::query(
        r#"
        SELECT id, user_id, group_id, name, account_type, currency, balance, institution, created_at, updated_at
        FROM accounts
        WHERE user_id = $1 AND id = ANY($2)
        ORDER BY id ASC
        FOR UPDATE
        "#,
    )
    .bind(user_id)
    .bind(&ids)
    .fetch_all(&mut **db_tx)
    .await
    .map_err(map_sqlx_error)?;

    if rows.len() != ids.len() {
        return Err(DomainError::NotFound("account not found".to_string()));
    }

    let mut map = HashMap::with_capacity(rows.len());
    for row in &rows {
        let acc = row_to_account(row)?;
        map.insert(acc.id, acc);
    }
    Ok(map)
}

async fn persist_account_balances_in_tx(
    db_tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
    accounts: &HashMap<Uuid, Account>,
    account_ids: &[Uuid],
) -> Result<(), DomainError> {
    let mut ids = account_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();

    for id in ids {
        if let Some(acc) = accounts.get(&id) {
            sqlx::query("UPDATE accounts SET balance = $3 WHERE id = $1 AND user_id = $2")
                .bind(id)
                .bind(user_id)
                .bind(acc.balance)
                .execute(&mut **db_tx)
                .await
                .map_err(map_sqlx_error)?;
        }
    }
    Ok(())
}

fn validate_tx_kind_and_counterparty(
    kind: TransactionKind,
    account_id: Uuid,
    counterparty_account_id: Option<Uuid>,
    accounts: &HashMap<Uuid, Account>,
    primary_currency: Currency,
) -> Result<(), DomainError> {
    match kind {
        TransactionKind::Transfer => {
            let cp_id = counterparty_account_id.ok_or_else(|| {
                DomainError::Validation(
                    "transfer transactions require counterparty_account_id".to_string(),
                )
            })?;
            if cp_id == account_id {
                return Err(DomainError::Validation(
                    "cannot transfer to the same account".to_string(),
                ));
            }
            let cp = accounts.get(&cp_id).ok_or_else(|| {
                DomainError::NotFound("counterparty account not found".to_string())
            })?;
            if cp.currency != primary_currency {
                return Err(DomainError::CurrencyMismatch);
            }
        }
        TransactionKind::Income | TransactionKind::Expense => {
            if counterparty_account_id.is_some() {
                return Err(DomainError::Validation(
                    "non-transfer transactions must not set counterparty_account_id".to_string(),
                ));
            }
        }
    }
    Ok(())
}

async fn ensure_category_owned_and_direction(
    db_tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
    category_id: Uuid,
    kind: TransactionKind,
) -> Result<(), DomainError> {
    let raw_dir: Option<String> =
        sqlx::query_scalar("SELECT direction FROM categories WHERE id = $1 AND user_id = $2")
            .bind(category_id)
            .bind(user_id)
            .fetch_optional(&mut **db_tx)
            .await
            .map_err(map_sqlx_error)?;

    let Some(raw) = raw_dir else {
        return Err(DomainError::NotFound("category not found".to_string()));
    };
    let dir: CategoryDirection = parse_enum(&raw)?;
    let expected = match kind {
        TransactionKind::Income => CategoryDirection::Income,
        TransactionKind::Expense => CategoryDirection::Expense,
        TransactionKind::Transfer => {
            return Err(DomainError::Validation(
                "transfer transactions cannot have a category".to_string(),
            ));
        }
    };
    if dir != expected {
        return Err(DomainError::Validation(
            "category direction must match transaction kind".to_string(),
        ));
    }
    Ok(())
}

async fn validate_splits_in_tx(
    db_tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
    kind: TransactionKind,
    tx_amount: Decimal,
    splits: &[SplitInput],
) -> Result<(), DomainError> {
    if kind == TransactionKind::Transfer {
        return Err(DomainError::Validation(
            "transfer transactions cannot have splits".to_string(),
        ));
    }

    let mut sum = Decimal::ZERO;
    let mut cat_ids = HashSet::with_capacity(splits.len());
    for split in splits {
        validate_monetary_precision(split.amount, "split amount")?;
        sum = sum.checked_add(split.amount).ok_or(DomainError::Overflow)?;
        cat_ids.insert(split.category_id);
    }

    if sum != tx_amount {
        return Err(DomainError::Validation(
            "split amounts must sum exactly to transaction amount".to_string(),
        ));
    }

    let distinct_ids: Vec<Uuid> = cat_ids.into_iter().collect();
    let rows =
        sqlx::query("SELECT id, direction FROM categories WHERE user_id = $1 AND id = ANY($2)")
            .bind(user_id)
            .bind(&distinct_ids)
            .fetch_all(&mut **db_tx)
            .await
            .map_err(map_sqlx_error)?;

    if rows.len() != distinct_ids.len() {
        return Err(DomainError::NotFound("category not found".to_string()));
    }

    let expected = match kind {
        TransactionKind::Income => CategoryDirection::Income,
        TransactionKind::Expense => CategoryDirection::Expense,
        TransactionKind::Transfer => {
            return Err(DomainError::Validation(
                "transfer transactions cannot have splits".to_string(),
            ));
        }
    };
    for row in &rows {
        let raw_dir: String = row.try_get("direction").map_err(map_sqlx_error)?;
        let dir: CategoryDirection = parse_enum(&raw_dir)?;
        if dir != expected {
            return Err(DomainError::Validation(
                "split category direction must match transaction kind".to_string(),
            ));
        }
    }

    Ok(())
}

fn validate_monetary_precision(amount: Decimal, label: &str) -> Result<(), DomainError> {
    if amount <= Decimal::ZERO {
        return Err(DomainError::Validation(format!("{label} must be positive")));
    }
    if amount.normalize().scale() > 2 {
        return Err(DomainError::Validation(format!(
            "{label} must have at most 2 decimal places"
        )));
    }
    Ok(())
}

async fn ensure_source_event_owned(
    db_tx: &mut SqlxTx<'_, Postgres>,
    user_id: Uuid,
    source_event_id: Uuid,
) -> Result<(), DomainError> {
    let exists: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM raw_ingestion_events WHERE id = $1 AND user_id = $2")
            .bind(source_event_id)
            .bind(user_id)
            .fetch_optional(&mut **db_tx)
            .await
            .map_err(map_sqlx_error)?;

    if exists.is_none() {
        return Err(DomainError::NotFound(
            "source ingestion event not found".to_string(),
        ));
    }
    Ok(())
}

async fn insert_splits_in_tx(
    db_tx: &mut SqlxTx<'_, Postgres>,
    tx_id: Uuid,
    splits: &[SplitInput],
) -> Result<Vec<TransactionSplit>, DomainError> {
    let mut out = Vec::with_capacity(splits.len());
    for split in splits {
        let row = sqlx::query(
            r#"
            INSERT INTO transaction_splits (transaction_id, category_id, amount, memo)
            VALUES ($1, $2, $3, $4)
            RETURNING id, transaction_id, category_id, amount, memo, created_at
            "#,
        )
        .bind(tx_id)
        .bind(split.category_id)
        .bind(split.amount)
        .bind(normalize_optional(split.memo.clone()))
        .fetch_one(&mut **db_tx)
        .await
        .map_err(map_sqlx_error)?;

        out.push(row_to_split(&row)?);
    }
    Ok(out)
}

async fn fetch_splits_for_tx(
    pool: &PgPool,
    tx_id: Uuid,
) -> Result<Vec<TransactionSplit>, DomainError> {
    let rows = sqlx::query(
        r#"
        SELECT id, transaction_id, category_id, amount, memo, created_at
        FROM transaction_splits
        WHERE transaction_id = $1
        ORDER BY created_at ASC, id ASC
        "#,
    )
    .bind(tx_id)
    .fetch_all(pool)
    .await
    .map_err(map_sqlx_error)?;

    rows.iter().map(row_to_split).collect()
}

async fn fetch_splits_for_tx_in_tx(
    db_tx: &mut SqlxTx<'_, Postgres>,
    tx_id: Uuid,
) -> Result<Vec<TransactionSplit>, DomainError> {
    let rows = sqlx::query(
        r#"
        SELECT id, transaction_id, category_id, amount, memo, created_at
        FROM transaction_splits
        WHERE transaction_id = $1
        ORDER BY created_at ASC, id ASC
        "#,
    )
    .bind(tx_id)
    .fetch_all(&mut **db_tx)
    .await
    .map_err(map_sqlx_error)?;

    rows.iter().map(row_to_split).collect()
}

async fn fetch_splits_batch(
    pool: &PgPool,
    tx_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<TransactionSplit>>, DomainError> {
    if tx_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let rows = sqlx::query(
        r#"
        SELECT id, transaction_id, category_id, amount, memo, created_at
        FROM transaction_splits
        WHERE transaction_id = ANY($1)
        ORDER BY created_at ASC, id ASC
        "#,
    )
    .bind(tx_ids)
    .fetch_all(pool)
    .await
    .map_err(map_sqlx_error)?;

    let mut map: HashMap<Uuid, Vec<TransactionSplit>> = HashMap::new();
    for row in &rows {
        let split = row_to_split(row)?;
        map.entry(split.transaction_id).or_default().push(split);
    }
    Ok(map)
}

fn push_transaction_filters(
    qb: &mut QueryBuilder<'_, Postgres>,
    user_id: Uuid,
    filter: &TransactionFilter,
) {
    if let Some(account_id) = filter.account_id {
        qb.push(" AND (t.account_id = ");
        qb.push_bind(account_id);
        qb.push(" OR t.counterparty_account_id = ");
        qb.push_bind(account_id);
        qb.push(')');
    }
    if let Some(group_id) = filter.group_id {
        qb.push(
            " AND (EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.account_id AND a.group_id = ",
        );
        qb.push_bind(group_id);
        qb.push(
            ") OR EXISTS (SELECT 1 FROM accounts cp WHERE cp.id = t.counterparty_account_id AND cp.group_id = ",
        );
        qb.push_bind(group_id);
        qb.push("))");
    }
    if let Some(category_id) = filter.category_id {
        qb.push(" AND (t.category_id = ");
        qb.push_bind(category_id);
        qb.push(" OR t.category_id IN (SELECT c.id FROM categories c WHERE c.parent_id = ");
        qb.push_bind(category_id);
        qb.push(" AND c.user_id = ");
        qb.push_bind(user_id);
        qb.push(") OR EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id AND (s.category_id = ");
        qb.push_bind(category_id);
        qb.push(" OR s.category_id IN (SELECT c2.id FROM categories c2 WHERE c2.parent_id = ");
        qb.push_bind(category_id);
        qb.push(" AND c2.user_id = ");
        qb.push_bind(user_id);
        qb.push("))))");
    }
    if let Some(kind) = filter.kind {
        qb.push(" AND t.kind = ");
        qb.push_bind(kind.as_str());
    }
    if let Some(status) = filter.reconciliation_status {
        qb.push(" AND t.reconciliation_status = ");
        qb.push_bind(status.as_str());
    }
    if let Some(from) = filter.from {
        qb.push(" AND t.occurred_at >= ");
        qb.push_bind(from);
    }
    if let Some(to) = filter.to {
        qb.push(" AND t.occurred_at <= ");
        qb.push_bind(to);
    }
    if let Some(ref search) = filter.search {
        let trimmed = search.trim();
        if !trimmed.is_empty() {
            let escaped = escape_ilike_pattern(trimmed);
            let pattern = format!("%{escaped}%");
            qb.push(" AND (COALESCE(t.merchant, '') ILIKE ");
            qb.push_bind(pattern.clone());
            qb.push(" ESCAPE '\\' OR t.memo ILIKE ");
            qb.push_bind(pattern);
            qb.push(" ESCAPE '\\')");
        }
    }
}

fn escape_ilike_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            other => escaped.push(other),
        }
    }
    escaped
}

fn map_tx_write_error(err: sqlx::Error) -> DomainError {
    match err {
        sqlx::Error::Database(ref db_err) if db_err.code().as_deref() == Some("23505") => {
            DomainError::Conflict("duplicate provider_ref for this account".to_string())
        }
        other => map_sqlx_error(other),
    }
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn row_to_transaction(row: &sqlx::postgres::PgRow) -> Result<Transaction, DomainError> {
    let raw_kind: String = row.try_get("kind").map_err(map_sqlx_error)?;
    let raw_currency: String = row.try_get("currency").map_err(map_sqlx_error)?;
    let raw_recon: String = row
        .try_get("reconciliation_status")
        .map_err(map_sqlx_error)?;

    Ok(Transaction {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        user_id: row.try_get("user_id").map_err(map_sqlx_error)?,
        account_id: row.try_get("account_id").map_err(map_sqlx_error)?,
        counterparty_account_id: row
            .try_get("counterparty_account_id")
            .map_err(map_sqlx_error)?,
        category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
        kind: parse_enum(&raw_kind)?,
        amount: row.try_get("amount").map_err(map_sqlx_error)?,
        currency: parse_enum(&raw_currency)?,
        idr_amount: row.try_get("idr_amount").map_err(map_sqlx_error)?,
        occurred_at: row.try_get("occurred_at").map_err(map_sqlx_error)?,
        posted_at: row.try_get("posted_at").map_err(map_sqlx_error)?,
        merchant: row.try_get("merchant").map_err(map_sqlx_error)?,
        memo: row.try_get("memo").map_err(map_sqlx_error)?,
        provider_ref: row.try_get("provider_ref").map_err(map_sqlx_error)?,
        dedup_hash: row.try_get("dedup_hash").map_err(map_sqlx_error)?,
        reconciliation_status: parse_enum(&raw_recon)?,
        source_event_id: row.try_get("source_event_id").map_err(map_sqlx_error)?,
        created_at: row.try_get("created_at").map_err(map_sqlx_error)?,
        updated_at: row.try_get("updated_at").map_err(map_sqlx_error)?,
    })
}

fn row_to_split(row: &sqlx::postgres::PgRow) -> Result<TransactionSplit, DomainError> {
    Ok(TransactionSplit {
        id: row.try_get("id").map_err(map_sqlx_error)?,
        transaction_id: row.try_get("transaction_id").map_err(map_sqlx_error)?,
        category_id: row.try_get("category_id").map_err(map_sqlx_error)?,
        amount: row.try_get("amount").map_err(map_sqlx_error)?,
        memo: row.try_get("memo").map_err(map_sqlx_error)?,
        created_at: row.try_get("created_at").map_err(map_sqlx_error)?,
    })
}
