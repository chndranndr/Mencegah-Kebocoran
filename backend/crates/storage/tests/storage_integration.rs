//! Real PostgreSQL 16 integration tests for `mk-storage`.
//!
//! Run with:
//! `DATABASE_URL=postgres://mk_dev:mk_dev_password@localhost:5432/mencegah_kebocoran cargo test --manifest-path backend/Cargo.toml -p mk-storage`

use std::collections::HashSet;

use chrono::{NaiveDate, TimeZone, Utc};
use mk_domain::{
    AccountType, CategoryDirection, Currency, DomainError, IngestionSource, IngestionStatus,
    ReconciliationStatus, SplitInput, TransactionKind,
};
use mk_storage::{
    connect_pool, decrypt_aes256_gcm, encrypt_aes256_gcm, hash_password, health_check,
    run_migrations, verify_password, AccountFilter, AccountGroupRepo, AccountRepo, AnalyticsRepo,
    BudgetRepo, CategoryRepo, CreateAccountInput, CreateBudgetInput, CreateCategoryInput,
    CreateRawIngestionEventInput, CreateTransactionInput, CreateUserInput, EncryptionKey,
    ExchangeRateRepo, ExportFilter, PatchField, RawIngestionRepo, SnapshotRepo,
    StatementCommitAction, StatementCommitPlan, TransactionFilter, TransactionRepo,
    UpdateAccountInput, UpdateTransactionInput, UserRepo,
};
use rust_decimal::dec;
use sqlx::PgPool;
use tokio::sync::OnceCell;
use tokio::task::JoinSet;
use uuid::Uuid;

const DEFAULT_DB_URL: &str = "postgres://mk_dev:mk_dev_password@localhost:5432/mencegah_kebocoran";
static MIGRATED: OnceCell<()> = OnceCell::const_new();

async fn test_pool() -> Result<PgPool, Box<dyn std::error::Error>> {
    let url = std::env::var("DATABASE_URL").unwrap_or_else(|_| DEFAULT_DB_URL.to_string());
    let pool = connect_pool(&url, 16).await?;
    MIGRATED
        .get_or_try_init(|| async {
            run_migrations(&pool).await?;
            Ok::<(), DomainError>(())
        })
        .await?;
    Ok(pool)
}

async fn create_test_user(
    pool: &PgPool,
    label: &str,
) -> Result<mk_domain::User, Box<dyn std::error::Error>> {
    let users = UserRepo::new(pool.clone());
    let email = format!("{label}-{}@example.com", Uuid::new_v4());
    let user = users
        .create_with_starter_categories(CreateUserInput {
            email,
            password_hash: "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            default_currency: Currency::Idr,
            closing_day: 1,
        })
        .await?;
    Ok(user)
}

#[tokio::test]
async fn migrations_idempotent_and_seeded_fx_rates() -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    health_check(&pool).await?;
    // Calling migrations a second time must be a safe no-op.
    run_migrations(&pool).await?;

    let fx = ExchangeRateRepo::new(pool, Uuid::new_v4());
    let rates = fx.get_map().await?;
    assert_eq!(rates.get(&Currency::Idr).copied(), Some(dec!(1.000000)));
    assert_eq!(rates.get(&Currency::Usd).copied(), Some(dec!(16000.000000)));
    assert_eq!(rates.get(&Currency::Jpy).copied(), Some(dec!(105.000000)));
    assert_eq!(rates.get(&Currency::Sgd).copied(), Some(dec!(11800.000000)));

    // IDR rate must never be changed away from 1.000000.
    match fx.upsert(Currency::Idr, dec!(1.500000)).await {
        Err(DomainError::Validation(_)) => {}
        other => {
            return Err(format!("expected Validation error for IDR != 1, got {other:?}").into())
        }
    }
    Ok(())
}

#[tokio::test]
async fn register_seeds_starter_categories_and_enforces_email_uniqueness(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let users = UserRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());

    let email = format!("Starter-{}@Example.COM", Uuid::new_v4());
    let user = users
        .create_with_starter_categories(CreateUserInput {
            email: email.clone(),
            password_hash: "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            default_currency: Currency::Idr,
            closing_day: 25,
        })
        .await?;

    assert_eq!(user.email, email.to_ascii_lowercase());
    assert_eq!(user.closing_day, 25);

    let all_cats = cats.list(user.id, None).await?;
    // 8 expense roots + 10 expense children + 3 income roots = 21 categories.
    let expense_cats: Vec<_> = all_cats
        .iter()
        .filter(|c| c.direction == CategoryDirection::Expense)
        .collect();
    let income_cats: Vec<_> = all_cats
        .iter()
        .filter(|c| c.direction == CategoryDirection::Income)
        .collect();
    assert_eq!(expense_cats.len(), 18);
    assert_eq!(income_cats.len(), 3);

    let fee_cat = cats
        .find_by_name(user.id, "biaya admin bank", CategoryDirection::Expense)
        .await?;
    assert!(
        fee_cat.is_some(),
        "starter categories must include Biaya Admin Bank"
    );

    // Duplicate email (case-insensitive) must conflict.
    match users
        .create_with_starter_categories(CreateUserInput {
            email: email.to_ascii_lowercase(),
            password_hash: "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$ccccccccccccccccccccccccccccccccccccccccccc".to_string(),
            default_currency: Currency::Idr,
            closing_day: 1,
        })
        .await
    {
        Err(DomainError::Conflict(_)) => {}
        other => return Err(format!("expected Conflict for duplicate email, got {other:?}").into()),
    }

    users.delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn signed_ledger_crud_and_spaylater_liability_convention(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "signed-ledger").await?;
    let accounts = AccountRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let bca = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "BCA Tahapan".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                group_id: None,
                institution: Some("Bank BCA".to_string()),
            },
        )
        .await?;

    let spaylater = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "SPayLater".to_string(),
                account_type: AccountType::CreditCard,
                currency: Currency::Idr,
                initial_balance: dec!(0.00),
                group_id: None,
                institution: Some("ShopeePay".to_string()),
            },
        )
        .await?;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 10, 10, 0, 0)
        .single()
        .ok_or("invalid test timestamp")?;

    // Income on BCA: +500000.00 -> 1500000.00
    let income = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Income,
                amount: dec!(500000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("PT Contoh".to_string()),
                memo: "Bonus".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    assert_eq!(
        accounts.find_by_id(user.id, bca.id).await?.balance,
        dec!(1500000.00)
    );

    // SPayLater purchase (expense): 0.00 -> -100000.00
    let _purchase = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: spaylater.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(100000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("Shopee".to_string()),
                memo: "Beli headset".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    assert_eq!(
        accounts.find_by_id(user.id, spaylater.id).await?.balance,
        dec!(-100000.00)
    );

    // Repayment transfer BCA -> SPayLater: BCA 1400000.00, SPayLater 0.00
    let repayment = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: Some(spaylater.id),
                category_id: None,
                kind: TransactionKind::Transfer,
                amount: dec!(100000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("SPayLater Repayment".to_string()),
                memo: "Bayar SPayLater".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Reconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    assert_eq!(
        accounts.find_by_id(user.id, bca.id).await?.balance,
        dec!(1400000.00)
    );
    assert_eq!(
        accounts.find_by_id(user.id, spaylater.id).await?.balance,
        dec!(0.00)
    );

    // Update income amount from 500000 -> 300000: BCA 1200000.00
    txs.update(
        user.id,
        income.transaction.id,
        UpdateTransactionInput {
            amount: Some(dec!(300000.00)),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(
        accounts.find_by_id(user.id, bca.id).await?.balance,
        dec!(1200000.00)
    );

    // Delete repayment transfer: BCA 1300000.00, SPayLater -100000.00
    txs.delete(user.id, repayment.transaction.id).await?;
    assert_eq!(
        accounts.find_by_id(user.id, bca.id).await?.balance,
        dec!(1300000.00)
    );
    assert_eq!(
        accounts.find_by_id(user.id, spaylater.id).await?.balance,
        dec!(-100000.00)
    );

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn acid_split_rollback_on_sum_mismatch_and_foreign_category(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user_a = create_test_user(&pool, "split-a").await?;
    let user_b = create_test_user(&pool, "split-b").await?;
    let accounts = AccountRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let bca = accounts
        .create(
            user_a.id,
            CreateAccountInput {
                name: "BCA".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(500000.00),
                group_id: None,
                institution: None,
            },
        )
        .await?;

    let user_a_cats = cats
        .list(user_a.id, Some(CategoryDirection::Expense))
        .await?;
    let user_b_cats = cats
        .list(user_b.id, Some(CategoryDirection::Expense))
        .await?;
    let cat1 = user_a_cats.first().ok_or("missing cat1")?.id;
    let cat2 = user_a_cats.get(1).ok_or("missing cat2")?.id;
    let foreign_cat = user_b_cats.first().ok_or("missing foreign cat")?.id;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 11, 8, 0, 0)
        .single()
        .ok_or("invalid timestamp")?;

    // Valid split: 60000 + 40000 == 100000
    let valid = txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: None,
                category_id: Some(cat1), // must be cleared when splits are non-empty
                kind: TransactionKind::Expense,
                amount: dec!(100000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("Superindo".to_string()),
                memo: "Split belanja".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: vec![
                    SplitInput {
                        category_id: cat1,
                        amount: dec!(60000.00),
                        memo: Some("Sayur".to_string()),
                    },
                    SplitInput {
                        category_id: cat2,
                        amount: dec!(40000.00),
                        memo: Some("Sabun".to_string()),
                    },
                ],
            },
        )
        .await?;
    assert!(valid.transaction.category_id.is_none());
    assert_eq!(valid.splits.len(), 2);
    assert_eq!(
        accounts.find_by_id(user_a.id, bca.id).await?.balance,
        dec!(400000.00)
    );

    // Invalid split sum: 90000 + 5000 != 100000 -> must roll back completely.
    match txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(100000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "Bad sum".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: vec![
                    SplitInput {
                        category_id: cat1,
                        amount: dec!(90000.00),
                        memo: None,
                    },
                    SplitInput {
                        category_id: cat2,
                        amount: dec!(5000.00),
                        memo: None,
                    },
                ],
            },
        )
        .await
    {
        Err(DomainError::Validation(_)) => {}
        other => return Err(format!("expected Validation error, got {other:?}").into()),
    }

    // Foreign tenant split category -> must return NotFound and roll back completely.
    match txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(50000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "Foreign cat".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: vec![SplitInput {
                    category_id: foreign_cat,
                    amount: dec!(50000.00),
                    memo: None,
                }],
            },
        )
        .await
    {
        Err(DomainError::NotFound(_)) => {}
        other => return Err(format!("expected NotFound error, got {other:?}").into()),
    }

    assert_eq!(
        accounts.find_by_id(user_a.id, bca.id).await?.balance,
        dec!(400000.00)
    );
    let listed = txs.list(user_a.id, TransactionFilter::default()).await?;
    assert_eq!(listed.total, 1);

    let users = UserRepo::new(pool);
    users.delete(user_a.id).await?;
    users.delete(user_b.id).await?;
    Ok(())
}

#[tokio::test]
async fn deadlock_free_concurrent_opposite_transfers() -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "concurrent").await?;
    let accounts = AccountRepo::new(pool.clone());

    let acc_a = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "Account A".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                group_id: None,
                institution: None,
            },
        )
        .await?;
    let acc_b = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "Account B".to_string(),
                account_type: AccountType::Ewallet,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                group_id: None,
                institution: None,
            },
        )
        .await?;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 12, 12, 0, 0)
        .single()
        .ok_or("invalid timestamp")?;

    let mut set = JoinSet::new();
    for i in 0..10u32 {
        let p = pool.clone();
        let uid = user.id;
        let (src, dst) = if i % 2 == 0 {
            (acc_a.id, acc_b.id)
        } else {
            (acc_b.id, acc_a.id)
        };
        set.spawn(async move {
            TransactionRepo::new(p)
                .create(
                    uid,
                    CreateTransactionInput {
                        account_id: src,
                        counterparty_account_id: Some(dst),
                        category_id: None,
                        kind: TransactionKind::Transfer,
                        amount: dec!(10000.00),
                        currency: Some(Currency::Idr),
                        occurred_at: now,
                        posted_at: None,
                        merchant: None,
                        memo: format!("concurrent-{i}"),
                        provider_ref: None,
                        dedup_hash: None,
                        reconciliation_status: ReconciliationStatus::Reconciled,
                        source_event_id: None,
                        splits: Vec::new(),
                    },
                )
                .await
        });
    }

    while let Some(res) = set.join_next().await {
        res??;
    }

    assert_eq!(
        accounts.find_by_id(user.id, acc_a.id).await?.balance,
        dec!(1000000.00)
    );
    assert_eq!(
        accounts.find_by_id(user.id, acc_b.id).await?.balance,
        dec!(1000000.00)
    );

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn batch_statement_commit_with_transfer_merge_and_admin_fee(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "batch").await?;
    let accounts = AccountRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());
    let ingestion = RawIngestionRepo::new(pool.clone());

    let bca = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "BCA Tahapan".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                group_id: None,
                institution: Some("Bank BCA".to_string()),
            },
        )
        .await?;
    let sp = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "ShopeePay Saldo".to_string(),
                account_type: AccountType::Ewallet,
                currency: Currency::Idr,
                initial_balance: dec!(0.00),
                group_id: None,
                institution: Some("ShopeePay".to_string()),
            },
        )
        .await?;

    let t0 = Utc
        .with_ymd_and_hms(2026, 12, 15, 9, 0, 0)
        .single()
        .ok_or("invalid timestamp")?;

    // Existing ShopeePay top-up inflow (+100000.00) arrived via notification.
    let sp_leg = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: sp.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Income,
                amount: dec!(100000.00),
                currency: Some(Currency::Idr),
                occurred_at: t0,
                posted_at: None,
                merchant: Some("Top Up BCA".to_string()),
                memo: "Isi saldo dari BCA".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;

    // Existing BCA expense that will be enriched as a duplicate (zero balance change).
    let existing_dup = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: bca.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(50000.00),
                currency: Some(Currency::Idr),
                occurred_at: t0,
                posted_at: None,
                merchant: None,
                memo: "".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    // BCA balance is now 950000.00.

    let plan = StatementCommitPlan {
        target_account_id: bca.id,
        raw_events: vec![
            CreateRawIngestionEventInput {
                account_id: Some(bca.id),
                provider_key: "bca_csv".to_string(),
                source: IngestionSource::StatementCsv,
                payload_hash: None,
                raw_payload: "15/12/2026,KOPI KENANGAN,25000.00 DB".to_string(),
                parse_status: IngestionStatus::Parsed,
                parse_error: None,
            },
            CreateRawIngestionEventInput {
                account_id: Some(bca.id),
                provider_key: "bca_csv".to_string(),
                source: IngestionSource::StatementCsv,
                payload_hash: None,
                raw_payload: "15/12/2026,SHOPEEPAY VA,101000.00 DB".to_string(),
                parse_status: IngestionStatus::Parsed,
                parse_error: None,
            },
            CreateRawIngestionEventInput {
                account_id: Some(bca.id),
                provider_key: "bca_csv".to_string(),
                source: IngestionSource::StatementCsv,
                payload_hash: None,
                raw_payload: "15/12/2026,GARBAGE,BADAMT".to_string(),
                parse_status: IngestionStatus::NeedsReview,
                parse_error: Some("invalid amount".to_string()),
            },
        ],
        actions: vec![
            StatementCommitAction::InsertNew {
                raw_event_index: Some(0),
                input: CreateTransactionInput {
                    account_id: bca.id,
                    counterparty_account_id: None,
                    category_id: None,
                    kind: TransactionKind::Expense,
                    amount: dec!(25000.00),
                    currency: Some(Currency::Idr),
                    occurred_at: t0,
                    posted_at: Some(t0),
                    merchant: Some("Kopi Kenangan".to_string()),
                    memo: "QRIS Kopi".to_string(),
                    provider_ref: Some("BCA-NEW-001".to_string()),
                    dedup_hash: None,
                    reconciliation_status: ReconciliationStatus::Unreconciled,
                    source_event_id: None,
                    splits: Vec::new(),
                },
            },
            StatementCommitAction::EnrichDuplicate {
                existing_tx_id: existing_dup.transaction.id,
                merchant: Some("Indomaret".to_string()),
                memo: Some("Enriched memo".to_string()),
                provider_ref: Some("BCA-DUP-001".to_string()),
                posted_at: Some(t0),
                dedup_hash: Some("hash-dup-1".to_string()),
            },
            StatementCommitAction::MergeTransfer {
                raw_event_index: Some(1),
                existing_counterpart_id: sp_leg.transaction.id,
                source_account_id: bca.id,
                counterparty_account_id: sp.id,
                transfer_amount: dec!(100000.00),
                currency: Currency::Idr,
                occurred_at: t0,
                posted_at: Some(t0),
                merchant: Some("ShopeePay VA".to_string()),
                memo: "Top up ShopeePay VA".to_string(),
                provider_ref: Some("BCA-VA-001".to_string()),
                admin_fee: Some((dec!(1000.00), "Biaya admin top up ShopeePay".to_string())),
            },
        ],
    };

    let result = txs.commit_statement_batch(user.id, plan).await?;
    assert_eq!(result.inserted_events, 3);
    assert_eq!(result.created_transactions.len(), 1);
    assert_eq!(result.enriched_transactions.len(), 1);
    assert_eq!(result.merged_transfers.len(), 1);
    // 950000 - 25000 - 100000 - 1000 = 824000.00
    assert_eq!(result.account_balance, dec!(824000.00));
    assert_eq!(
        accounts.find_by_id(user.id, sp.id).await?.balance,
        dec!(100000.00)
    );

    let enriched = txs.find_by_id(user.id, existing_dup.transaction.id).await?;
    assert_eq!(enriched.transaction.merchant.as_deref(), Some("Indomaret"));
    assert_eq!(
        enriched.transaction.reconciliation_status,
        ReconciliationStatus::Reconciled
    );

    let (merged_tx, fee_tx) = result
        .merged_transfers
        .first()
        .ok_or("missing merged transfer")?;
    assert_eq!(merged_tx.transaction.kind, TransactionKind::Transfer);
    assert_eq!(
        merged_tx.transaction.reconciliation_status,
        ReconciliationStatus::Reconciled
    );
    let fee = fee_tx.as_ref().ok_or("missing admin fee transaction")?;
    assert_eq!(fee.transaction.amount, dec!(1000.00));
    let fee_cat = CategoryRepo::new(pool.clone())
        .find_by_name(user.id, "Biaya Admin Bank", CategoryDirection::Expense)
        .await?
        .ok_or("missing Biaya Admin Bank category")?;
    assert_eq!(fee.transaction.category_id, Some(fee_cat.id));

    let review_events = ingestion
        .list(
            user.id,
            mk_storage::IngestionEventFilter {
                status: Some(IngestionStatus::NeedsReview),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(review_events.len(), 1);

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn idempotent_raw_ingestion_events_and_reparse_count(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "raw-events").await?;
    let repo = RawIngestionRepo::new(pool.clone());

    let (ev1, inserted1) = repo
        .insert_idempotent(
            user.id,
            CreateRawIngestionEventInput {
                account_id: None,
                provider_key: "com.shopeepay.id".to_string(),
                source: IngestionSource::AndroidNotification,
                payload_hash: None,
                raw_payload: r#"{"title":"Pembayaran","text":"Rp25.000"}"#.to_string(),
                parse_status: IngestionStatus::Pending,
                parse_error: None,
            },
        )
        .await?;
    assert!(inserted1);

    let (ev2, inserted2) = repo
        .insert_idempotent(
            user.id,
            CreateRawIngestionEventInput {
                account_id: None,
                provider_key: "com.shopeepay.id".to_string(),
                source: IngestionSource::AndroidNotification,
                payload_hash: None,
                raw_payload: r#"{"title":"Pembayaran","text":"Rp25.000"}"#.to_string(),
                parse_status: IngestionStatus::Pending,
                parse_error: None,
            },
        )
        .await?;
    assert!(!inserted2);
    assert_eq!(ev1.id, ev2.id);

    let updated = repo
        .update_parse_outcome(user.id, ev1.id, IngestionStatus::Parsed, None, true)
        .await?;
    assert_eq!(updated.parse_status, IngestionStatus::Parsed);
    assert_eq!(updated.reparse_count, 1);

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn tenant_isolation_and_fk_delete_semantics() -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user_a = create_test_user(&pool, "iso-a").await?;
    let user_b = create_test_user(&pool, "iso-b").await?;
    let groups = AccountGroupRepo::new(pool.clone());
    let accounts = AccountRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let group = groups.create(user_a.id, "Personal").await?;
    let acc = accounts
        .create(
            user_a.id,
            CreateAccountInput {
                name: "Main BCA".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(100000.00),
                group_id: Some(group.id),
                institution: None,
            },
        )
        .await?;

    let exp_cat = cats
        .create(
            user_a.id,
            CreateCategoryInput {
                name: "Kategori Split".to_string(),
                direction: CategoryDirection::Expense,
                parent_id: None,
            },
        )
        .await?;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 16, 10, 0, 0)
        .single()
        .ok_or("invalid timestamp")?;
    let tx = txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: acc.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(20000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "With split".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: vec![SplitInput {
                    category_id: exp_cat.id,
                    amount: dec!(20000.00),
                    memo: None,
                }],
            },
        )
        .await?;

    // Cross-tenant reads/mutations must return NotFound.
    match accounts.find_by_id(user_b.id, acc.id).await {
        Err(DomainError::NotFound(_)) => {}
        other => return Err(format!("expected NotFound, got {other:?}").into()),
    }
    match txs.find_by_id(user_b.id, tx.transaction.id).await {
        Err(DomainError::NotFound(_)) => {}
        other => return Err(format!("expected NotFound, got {other:?}").into()),
    }
    match txs.delete(user_b.id, tx.transaction.id).await {
        Err(DomainError::NotFound(_)) => {}
        other => return Err(format!("expected NotFound, got {other:?}").into()),
    }

    // Deleting account with transactions must return Conflict (ON DELETE RESTRICT).
    match accounts.delete(user_a.id, acc.id).await {
        Err(DomainError::Conflict(_)) => {}
        other => return Err(format!("expected Conflict on account delete, got {other:?}").into()),
    }
    // Deleting category referenced by split must return Conflict (ON DELETE RESTRICT).
    match cats.delete(user_a.id, exp_cat.id).await {
        Err(DomainError::Conflict(_)) => {}
        other => {
            return Err(format!("expected Conflict on split category delete, got {other:?}").into())
        }
    }

    // Deleting account group sets member accounts.group_id = NULL.
    groups.delete(user_a.id, group.id).await?;
    let reloaded = accounts.find_by_id(user_a.id, acc.id).await?;
    assert!(reloaded.group_id.is_none());

    // PatchField::Value sets institution, PatchField::Null clears it.
    let patched = accounts
        .update(
            user_a.id,
            acc.id,
            UpdateAccountInput {
                institution: PatchField::Value("BCA".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(patched.institution.as_deref(), Some("BCA"));
    let cleared = accounts
        .update(
            user_a.id,
            acc.id,
            UpdateAccountInput {
                institution: PatchField::Null,
                ..Default::default()
            },
        )
        .await?;
    assert!(cleared.institution.is_none());

    let filtered = accounts
        .list(
            user_a.id,
            AccountFilter {
                account_type: Some(AccountType::Bank),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(filtered.len(), 1);

    let users = UserRepo::new(pool);
    users.delete(user_a.id).await?;
    users.delete(user_b.id).await?;
    Ok(())
}

#[tokio::test]
async fn dashboard_summary_calendar_budgets_and_snapshots() -> Result<(), Box<dyn std::error::Error>>
{
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "analytics").await?;
    let accounts = AccountRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());
    let budgets = BudgetRepo::new(pool.clone());
    let analytics = AnalyticsRepo::new(pool.clone());
    let snapshots = SnapshotRepo::new(pool.clone());

    let bca = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "BCA".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                group_id: None,
                institution: None,
            },
        )
        .await?;
    let usd_acc = accounts
        .create(
            user.id,
            CreateAccountInput {
                name: "USD Savings".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Usd,
                initial_balance: dec!(100.00),
                group_id: None,
                institution: None,
            },
        )
        .await?;

    let exp_cats = cats.list(user.id, Some(CategoryDirection::Expense)).await?;
    let cat1 = exp_cats.first().ok_or("missing exp cat1")?.id;
    let cat2 = exp_cats.get(1).ok_or("missing exp cat2")?.id;

    // Overall budget uniqueness enforced.
    let overall = budgets
        .create(
            user.id,
            CreateBudgetInput {
                category_id: None,
                amount_limit: dec!(2000000.00),
                currency: Currency::Idr,
            },
        )
        .await?;
    assert!(overall.category_id.is_none());
    match budgets
        .create(
            user.id,
            CreateBudgetInput {
                category_id: None,
                amount_limit: dec!(3000000.00),
                currency: Currency::Idr,
            },
        )
        .await
    {
        Err(DomainError::Conflict(_)) => {}
        other => {
            return Err(format!("expected Conflict for dup overall budget, got {other:?}").into())
        }
    }

    let start = Utc
        .with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
        .single()
        .ok_or("invalid start")?;
    let end_excl = Utc
        .with_ymd_and_hms(2027, 1, 1, 0, 0, 0)
        .single()
        .ok_or("invalid end")?;
    let tx_time = Utc
        .with_ymd_and_hms(2026, 12, 5, 12, 0, 0)
        .single()
        .ok_or("invalid tx time")?;

    txs.create(
        user.id,
        CreateTransactionInput {
            account_id: bca.id,
            counterparty_account_id: None,
            category_id: None,
            kind: TransactionKind::Expense,
            amount: dec!(100000.00),
            currency: Some(Currency::Idr),
            occurred_at: tx_time,
            posted_at: None,
            merchant: Some("Split Mart".to_string()),
            memo: "Belanja".to_string(),
            provider_ref: None,
            dedup_hash: None,
            reconciliation_status: ReconciliationStatus::Unreconciled,
            source_event_id: None,
            splits: vec![
                SplitInput {
                    category_id: cat1,
                    amount: dec!(70000.00),
                    memo: None,
                },
                SplitInput {
                    category_id: cat2,
                    amount: dec!(30000.00),
                    memo: None,
                },
            ],
        },
    )
    .await?;

    let summary = analytics
        .period_summary(user.id, start, end_excl, None)
        .await?;
    assert_eq!(summary.total_expense_idr, dec!(100000.00));
    let sum_cats: rust_decimal::Decimal = summary.category_totals.iter().map(|c| c.total_idr).sum();
    assert_eq!(sum_cats, dec!(100000.00));
    let cat_ids: HashSet<_> = summary
        .category_totals
        .iter()
        .filter_map(|c| c.category_id)
        .collect();
    assert!(cat_ids.contains(&cat1));
    assert!(cat_ids.contains(&cat2));

    let calendar = analytics
        .daily_cashflow(user.id, start, end_excl, None)
        .await?;
    assert_eq!(calendar.len(), 1);
    let day = calendar.first().ok_or("missing calendar day")?;
    assert_eq!(day.expense_idr, dec!(100000.00));

    let exp_totals = analytics
        .expense_totals_by_category_idr(user.id, start, end_excl)
        .await?;
    assert_eq!(exp_totals.len(), 2);

    // Snapshot capture is idempotent and converts USD -> IDR using seeded 16000.000000 rate.
    let snap_date = NaiveDate::from_ymd_opt(2026, 12, 5).ok_or("invalid date")?;
    let cap1 = snapshots.capture_for_user(user.id, snap_date).await?;
    assert_eq!(cap1.count, 2);
    // BCA (900000.00) + USD (100 * 16000 = 1600000.00) = 2500000.00
    assert_eq!(cap1.net_worth_idr, dec!(2500000.00));

    let cap2 = snapshots.capture_for_user(user.id, snap_date).await?;
    assert_eq!(cap2.count, 2);
    assert_eq!(cap2.net_worth_idr, dec!(2500000.00));

    let snap_rows = snapshots.list_range(user.id, Some(snap_date), None).await?;
    assert_eq!(snap_rows.len(), 2);
    assert!(
        snap_rows
            .iter()
            .any(|s| s.snapshot.account_id == usd_acc.id
                && s.snapshot.idr_balance == dec!(1600000.00))
    );

    let export_rows = txs
        .list_for_export(user.id, ExportFilter::default())
        .await?;
    assert_eq!(export_rows.len(), 1);
    assert_eq!(
        export_rows
            .first()
            .ok_or("missing export row")?
            .splits
            .len(),
        2
    );

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[test]
fn crypto_helpers_roundtrip_via_public_api() -> Result<(), Box<dyn std::error::Error>> {
    let hash = hash_password("phase1-pass-2026")?;
    assert!(verify_password("phase1-pass-2026", &hash)?);
    assert!(!verify_password("wrong", &hash)?);

    let key = EncryptionKey::from_bytes([0x42; 32]);
    assert_eq!(format!("{key:?}"), "EncryptionKey([REDACTED])");
    let ct = encrypt_aes256_gcm(&key, "synthetic-imap-secret")?;
    let pt = decrypt_aes256_gcm(&key, &ct)?;
    assert_eq!(pt.as_str(), "synthetic-imap-secret");

    let input = CreateUserInput {
        email: "debug-redact@example.com".to_string(),
        password_hash: "super-secret-argon2-hash".to_string(),
        default_currency: Currency::Idr,
        closing_day: 1,
    };
    let dbg = format!("{input:?}");
    assert!(dbg.contains("[REDACTED]"));
    assert!(!dbg.contains("super-secret-argon2-hash"));
    Ok(())
}

#[tokio::test]
async fn bulk_assign_categories_rejects_cross_tenant_and_wrong_direction_atomically(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user_a = create_test_user(&pool, "bulk-a").await?;
    let user_b = create_test_user(&pool, "bulk-b").await?;
    let accounts = AccountRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let acc_a = accounts
        .create(
            user_a.id,
            CreateAccountInput {
                group_id: None,
                name: "BCA A".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                institution: Some("BCA".to_string()),
            },
        )
        .await?;

    let cats_a = cats.list(user_a.id, None).await?;
    let exp_cat_a = cats_a
        .iter()
        .find(|c| c.direction == CategoryDirection::Expense)
        .ok_or("missing expense cat a")?
        .id;
    let inc_cat_a = cats_a
        .iter()
        .find(|c| c.direction == CategoryDirection::Income)
        .ok_or("missing income cat a")?
        .id;
    let cats_b = cats.list(user_b.id, None).await?;
    let exp_cat_b = cats_b
        .iter()
        .find(|c| c.direction == CategoryDirection::Expense)
        .ok_or("missing expense cat b")?
        .id;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 10, 9, 0, 0)
        .single()
        .ok_or("invalid date")?;
    let tx1 = txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: acc_a.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(25000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("Warung A".to_string()),
                memo: "Makan".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::NeedsReview,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    let tx2 = txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: acc_a.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(15000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("Kopi A".to_string()),
                memo: "Ngopi".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::NeedsReview,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;

    // Cross-tenant category must fail and roll back tx1's update.
    let res_foreign = txs
        .bulk_assign_categories(
            user_a.id,
            &[
                (tx1.transaction.id, exp_cat_a),
                (tx2.transaction.id, exp_cat_b),
            ],
        )
        .await;
    assert!(matches!(res_foreign, Err(DomainError::NotFound(_))));
    assert!(txs
        .find_by_id(user_a.id, tx1.transaction.id)
        .await?
        .transaction
        .category_id
        .is_none());
    assert!(txs
        .find_by_id(user_a.id, tx2.transaction.id)
        .await?
        .transaction
        .category_id
        .is_none());

    // Wrong direction (income category on expense tx) must fail and roll back tx1's update.
    let res_dir = txs
        .bulk_assign_categories(
            user_a.id,
            &[
                (tx1.transaction.id, exp_cat_a),
                (tx2.transaction.id, inc_cat_a),
            ],
        )
        .await;
    assert!(matches!(res_dir, Err(DomainError::Validation(_))));
    assert!(txs
        .find_by_id(user_a.id, tx1.transaction.id)
        .await?
        .transaction
        .category_id
        .is_none());
    assert!(txs
        .find_by_id(user_a.id, tx2.transaction.id)
        .await?
        .transaction
        .category_id
        .is_none());

    // Valid batch succeeds atomically.
    let updated = txs
        .bulk_assign_categories(
            user_a.id,
            &[
                (tx1.transaction.id, exp_cat_a),
                (tx2.transaction.id, exp_cat_a),
            ],
        )
        .await?;
    assert_eq!(updated, 2);

    UserRepo::new(pool.clone()).delete(user_a.id).await?;
    UserRepo::new(pool).delete(user_b.id).await?;
    Ok(())
}

#[tokio::test]
async fn cross_tenant_source_event_and_ingestion_account_are_rejected(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user_a = create_test_user(&pool, "tenant-ev-a").await?;
    let user_b = create_test_user(&pool, "tenant-ev-b").await?;
    let accounts = AccountRepo::new(pool.clone());
    let ingestion = RawIngestionRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let acc_a = accounts
        .create(
            user_a.id,
            CreateAccountInput {
                group_id: None,
                name: "BCA Tenant A".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(500000.00),
                institution: Some("BCA".to_string()),
            },
        )
        .await?;
    let acc_b = accounts
        .create(
            user_b.id,
            CreateAccountInput {
                group_id: None,
                name: "BCA Tenant B".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(500000.00),
                institution: Some("BCA".to_string()),
            },
        )
        .await?;

    let (ev_b, inserted) = ingestion
        .insert_idempotent(
            user_b.id,
            CreateRawIngestionEventInput {
                account_id: Some(acc_b.id),
                provider_key: "bca_csv".to_string(),
                source: IngestionSource::StatementCsv,
                payload_hash: None,
                raw_payload: "synthetic,csv,row".to_string(),
                parse_status: IngestionStatus::Parsed,
                parse_error: None,
            },
        )
        .await?;
    assert!(inserted);

    // RawIngestionRepo::insert_idempotent rejects foreign account_id.
    let res_foreign_acc = ingestion
        .insert_idempotent(
            user_a.id,
            CreateRawIngestionEventInput {
                account_id: Some(acc_b.id),
                provider_key: "bca_csv".to_string(),
                source: IngestionSource::StatementCsv,
                payload_hash: None,
                raw_payload: "synthetic,csv,row,a".to_string(),
                parse_status: IngestionStatus::Pending,
                parse_error: None,
            },
        )
        .await;
    assert!(matches!(res_foreign_acc, Err(DomainError::NotFound(_))));

    // TransactionRepo::create rejects foreign source_event_id.
    let now = Utc
        .with_ymd_and_hms(2026, 12, 11, 10, 0, 0)
        .single()
        .ok_or("invalid date")?;
    let res_foreign_ev = txs
        .create(
            user_a.id,
            CreateTransactionInput {
                account_id: acc_a.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(10000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "Attempt foreign event".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: Some(ev_b.id),
                splits: Vec::new(),
            },
        )
        .await;
    assert!(matches!(res_foreign_ev, Err(DomainError::NotFound(_))));

    // Balance untouched after failed insert.
    assert_eq!(
        accounts.find_by_id(user_a.id, acc_a.id).await?.balance,
        dec!(500000.00)
    );

    UserRepo::new(pool.clone()).delete(user_a.id).await?;
    UserRepo::new(pool).delete(user_b.id).await?;
    Ok(())
}

#[tokio::test]
async fn sub_cent_amounts_and_splits_are_rejected() -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "subcent").await?;
    let accounts = AccountRepo::new(pool.clone());
    let cats = CategoryRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let acc = accounts
        .create(
            user.id,
            CreateAccountInput {
                group_id: None,
                name: "USD Wallet".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Usd,
                initial_balance: dec!(500.00),
                institution: None,
            },
        )
        .await?;
    let exp_cat = cats
        .list(user.id, Some(CategoryDirection::Expense))
        .await?
        .into_iter()
        .next()
        .ok_or("missing expense cat")?
        .id;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 12, 12, 0, 0)
        .single()
        .ok_or("invalid date")?;
    let res_tx = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: acc.id,
                counterparty_account_id: None,
                category_id: Some(exp_cat),
                kind: TransactionKind::Expense,
                amount: dec!(100.006),
                currency: Some(Currency::Usd),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "Sub-cent amount".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await;
    assert!(matches!(res_tx, Err(DomainError::Validation(_))));

    let res_split = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: acc.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(100.01),
                currency: Some(Currency::Usd),
                occurred_at: now,
                posted_at: None,
                merchant: None,
                memo: "Sub-cent split".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: vec![
                    SplitInput {
                        category_id: exp_cat,
                        amount: dec!(50.005),
                        memo: None,
                    },
                    SplitInput {
                        category_id: exp_cat,
                        amount: dec!(50.005),
                        memo: None,
                    },
                ],
            },
        )
        .await;
    assert!(matches!(res_split, Err(DomainError::Validation(_))));

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn update_preserves_historical_fx_on_metadata_edit_and_rejects_cross_currency_move(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "fx-preserve").await?;
    let accounts = AccountRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());
    let fx = ExchangeRateRepo::new(pool.clone(), user.id);

    let usd_acc = accounts
        .create(
            user.id,
            CreateAccountInput {
                group_id: None,
                name: "USD Savings".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Usd,
                initial_balance: dec!(100.00),
                institution: None,
            },
        )
        .await?;
    let idr_acc = accounts
        .create(
            user.id,
            CreateAccountInput {
                group_id: None,
                name: "BCA IDR".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                institution: Some("BCA".to_string()),
            },
        )
        .await?;

    let orig_rate = fx
        .get_map()
        .await?
        .get(&Currency::Usd)
        .copied()
        .ok_or("missing USD rate")?;
    let now = Utc
        .with_ymd_and_hms(2026, 12, 13, 8, 0, 0)
        .single()
        .ok_or("invalid date")?;
    let created = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: usd_acc.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Expense,
                amount: dec!(10.00),
                currency: Some(Currency::Usd),
                occurred_at: now,
                posted_at: None,
                merchant: Some("Cloud".to_string()),
                memo: "Initial memo".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;
    let original_idr = created.transaction.idr_amount;

    // Change global FX rate, then perform metadata-only update -> idr_amount must stay unchanged.
    fx.upsert(Currency::Usd, dec!(18000.000000)).await?;
    let updated_meta = txs
        .update(
            user.id,
            created.transaction.id,
            UpdateTransactionInput {
                memo: Some("Updated memo only".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(updated_meta.transaction.idr_amount, original_idr);

    // Moving account_id across currencies must be rejected.
    let res_move = txs
        .update(
            user.id,
            created.transaction.id,
            UpdateTransactionInput {
                account_id: Some(idr_acc.id),
                ..Default::default()
            },
        )
        .await;
    assert!(matches!(res_move, Err(DomainError::Validation(_))));

    // Restore seeded USD rate so other tests remain deterministic.
    fx.upsert(Currency::Usd, orig_rate).await?;
    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}

#[tokio::test]
async fn commit_statement_batch_merge_transfer_and_literal_ilike_search(
) -> Result<(), Box<dyn std::error::Error>> {
    let pool = test_pool().await?;
    let user = create_test_user(&pool, "merge-ilike").await?;
    let accounts = AccountRepo::new(pool.clone());
    let txs = TransactionRepo::new(pool.clone());

    let bca = accounts
        .create(
            user.id,
            CreateAccountInput {
                group_id: None,
                name: "BCA".to_string(),
                account_type: AccountType::Bank,
                currency: Currency::Idr,
                initial_balance: dec!(1000000.00),
                institution: Some("BCA".to_string()),
            },
        )
        .await?;
    let shopeepay = accounts
        .create(
            user.id,
            CreateAccountInput {
                group_id: None,
                name: "ShopeePay".to_string(),
                account_type: AccountType::Ewallet,
                currency: Currency::Idr,
                initial_balance: dec!(50000.00),
                institution: Some("ShopeePay".to_string()),
            },
        )
        .await?;

    let now = Utc
        .with_ymd_and_hms(2026, 12, 14, 15, 0, 0)
        .single()
        .ok_or("invalid date")?;
    // Seed an existing single-leg income on ShopeePay (simulating top-up notification arriving first).
    let counterpart = txs
        .create(
            user.id,
            CreateTransactionInput {
                account_id: shopeepay.id,
                counterparty_account_id: None,
                category_id: None,
                kind: TransactionKind::Income,
                amount: dec!(200000.00),
                currency: Some(Currency::Idr),
                occurred_at: now,
                posted_at: None,
                merchant: Some("TopUp_100%".to_string()),
                memo: "Promo 50% cashback_bonus".to_string(),
                provider_ref: None,
                dedup_hash: None,
                reconciliation_status: ReconciliationStatus::Unreconciled,
                source_event_id: None,
                splits: Vec::new(),
            },
        )
        .await?;

    // Merge via commit_statement_batch (uses transactions -> accounts lock order).
    let commit = txs
        .commit_statement_batch(
            user.id,
            StatementCommitPlan {
                target_account_id: bca.id,
                raw_events: vec![CreateRawIngestionEventInput {
                    account_id: Some(bca.id),
                    provider_key: "bca_csv".to_string(),
                    source: IngestionSource::StatementCsv,
                    payload_hash: None,
                    raw_payload: "merge-transfer-payload".to_string(),
                    parse_status: IngestionStatus::Parsed,
                    parse_error: None,
                }],
                actions: vec![StatementCommitAction::MergeTransfer {
                    raw_event_index: Some(0),
                    existing_counterpart_id: counterpart.transaction.id,
                    source_account_id: bca.id,
                    counterparty_account_id: shopeepay.id,
                    transfer_amount: dec!(200000.00),
                    currency: Currency::Idr,
                    occurred_at: now,
                    posted_at: Some(now),
                    merchant: Some("ShopeePay TopUp_100%".to_string()),
                    memo: "Top-up ShopeePay 50% cashback_bonus".to_string(),
                    provider_ref: Some("REF-MERGE-1".to_string()),
                    admin_fee: Some((dec!(1000.00), "Biaya Admin Top-up".to_string())),
                }],
            },
        )
        .await?;

    assert_eq!(commit.inserted_events, 1);
    assert_eq!(commit.merged_transfers.len(), 1);
    // BCA: 1_000_000 - 200_000 - 1_000 = 799_000
    assert_eq!(commit.account_balance, dec!(799000.00));
    // ShopeePay: 50_000 + 200_000 = 250_000 (no double counting!)
    assert_eq!(
        accounts.find_by_id(user.id, shopeepay.id).await?.balance,
        dec!(250000.00)
    );

    // Add a decoy transaction without literal '%' or '_'.
    txs.create(
        user.id,
        CreateTransactionInput {
            account_id: bca.id,
            counterparty_account_id: None,
            category_id: None,
            kind: TransactionKind::Expense,
            amount: dec!(10000.00),
            currency: Some(Currency::Idr),
            occurred_at: now,
            posted_at: None,
            merchant: Some("TopUpX1000".to_string()),
            memo: "cashbackXbonus 500".to_string(),
            provider_ref: None,
            dedup_hash: None,
            reconciliation_status: ReconciliationStatus::Unreconciled,
            source_event_id: None,
            splits: Vec::new(),
        },
    )
    .await?;

    // Literal '%' search must only match rows containing literal '%'.
    let pct_res = txs
        .list(
            user.id,
            TransactionFilter {
                search: Some("50%".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(pct_res.total, 1);
    assert_eq!(
        pct_res
            .transactions
            .first()
            .ok_or("missing pct tx")?
            .transaction
            .id,
        counterpart.transaction.id
    );

    // Literal '_' search must only match rows containing literal '_'.
    let underscore_res = txs
        .list(
            user.id,
            TransactionFilter {
                search: Some("TopUp_100".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(underscore_res.total, 1);
    assert_eq!(
        underscore_res
            .transactions
            .first()
            .ok_or("missing underscore tx")?
            .transaction
            .id,
        counterpart.transaction.id
    );

    UserRepo::new(pool).delete(user.id).await?;
    Ok(())
}
