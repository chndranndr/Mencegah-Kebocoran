//! Core Phase 1 domain entities matching `docs/generated/db-schema.md` and
//! `docs/generated/api-contract.md`.

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::enums::{
    AccountType, CategoryDirection, IngestionSource, IngestionStatus, ReconciliationStatus,
    RuleMatchType, RuleTargetField, TransactionKind,
};
use crate::error::DomainError;
use crate::money::{fx_rate_decimal_str, money_decimal_str, Currency, Money};

/// Validates a user's custom monthly cycle closing day (`1..=31`).
pub fn validate_closing_day(day: u8) -> Result<u8, DomainError> {
    if (1..=31).contains(&day) {
        Ok(day)
    } else {
        Err(DomainError::Validation(format!(
            "closing_day must be between 1 and 31, got {day}"
        )))
    }
}

/// Domain representation of a user profile (`users`).
///
/// SECURITY: Intentionally omits `password_hash` and `imap_config_encrypted` so `User` can be
/// serialized safely in HTTP responses and traced without risking secret exposure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub default_currency: Currency,
    pub closing_day: u8,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Account group (`account_groups`) for separating e.g. Personal, Family, Business portfolios.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountGroup {
    pub id: Uuid,
    pub user_id: Uuid,
    pub name: String,
    pub created_at: DateTime<Utc>,
}

/// Financial account (`accounts`) following the Signed Ledger Balance Convention.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: Uuid,
    pub user_id: Uuid,
    pub group_id: Option<Uuid>,
    pub name: String,
    pub account_type: AccountType,
    pub currency: Currency,
    #[serde(with = "money_decimal_str")]
    pub balance: Decimal,
    pub institution: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Account {
    pub const fn balance_money(&self) -> Money {
        Money::new(self.balance, self.currency)
    }
}

/// Historical daily balance snapshot for net-worth charting (`asset_snapshots`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetSnapshot {
    pub id: Uuid,
    pub user_id: Uuid,
    pub account_id: Uuid,
    pub snapshot_date: NaiveDate,
    #[serde(with = "money_decimal_str")]
    pub balance: Decimal,
    pub currency: Currency,
    #[serde(with = "money_decimal_str")]
    pub idr_balance: Decimal,
    pub created_at: DateTime<Utc>,
}

/// Kakeibo 2-level transaction category (`categories`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Category {
    pub id: Uuid,
    pub user_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub name: String,
    pub direction: CategoryDirection,
    pub created_at: DateTime<Utc>,
}

/// Priority-ordered deterministic auto-categorization rule (`category_rules`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CategoryRule {
    pub id: Uuid,
    pub user_id: Uuid,
    pub category_id: Uuid,
    pub priority: i32,
    pub match_type: RuleMatchType,
    pub pattern: String,
    pub field: RuleTargetField,
    pub is_active: bool,
    pub created_at: DateTime<Utc>,
}

/// Monthly overall (`category_id: None`) or category-specific spending budget (`budgets`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Budget {
    pub id: Uuid,
    pub user_id: Uuid,
    pub category_id: Option<Uuid>,
    #[serde(with = "money_decimal_str")]
    pub amount_limit: Decimal,
    pub currency: Currency,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Lossless raw ingestion event persisted prior to parsing (`raw_ingestion_events`).
///
/// SECURITY: Never store PDF passwords or banking credentials inside `raw_payload` or `parse_error`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawIngestionEvent {
    pub id: Uuid,
    pub user_id: Uuid,
    pub account_id: Option<Uuid>,
    pub provider_key: String,
    pub source: IngestionSource,
    pub payload_hash: String,
    pub raw_payload: String,
    pub parse_status: IngestionStatus,
    pub parse_error: Option<String>,
    pub reparse_count: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Core ledger transaction (`transactions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transaction {
    pub id: Uuid,
    pub user_id: Uuid,
    pub account_id: Uuid,
    pub counterparty_account_id: Option<Uuid>,
    pub category_id: Option<Uuid>,
    pub kind: TransactionKind,
    #[serde(with = "money_decimal_str")]
    pub amount: Decimal,
    pub currency: Currency,
    #[serde(with = "money_decimal_str")]
    pub idr_amount: Decimal,
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    pub dedup_hash: Option<String>,
    pub reconciliation_status: ReconciliationStatus,
    pub source_event_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Transaction {
    pub const fn amount_money(&self) -> Money {
        Money::new(self.amount, self.currency)
    }

    pub const fn idr_money(&self) -> Money {
        Money::idr(self.idr_amount)
    }
}

/// Persisted split allocation belonging to a parent transaction (`transaction_splits`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransactionSplit {
    pub id: Uuid,
    pub transaction_id: Uuid,
    pub category_id: Uuid,
    #[serde(with = "money_decimal_str")]
    pub amount: Decimal,
    pub memo: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Shared write input DTO for validating and persisting transaction splits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SplitInput {
    pub category_id: Uuid,
    #[serde(with = "money_decimal_str")]
    pub amount: Decimal,
    pub memo: Option<String>,
}

/// Currency exchange rate to IDR (`exchange_rates`, `NUMERIC(18,6)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExchangeRate {
    pub currency: Currency,
    #[serde(with = "fx_rate_decimal_str")]
    pub rate_to_idr: Decimal,
    pub updated_at: DateTime<Utc>,
}
