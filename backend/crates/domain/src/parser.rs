//! Modular bank and e-wallet parser traits and normalized parsing outcomes.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::enums::{IngestionSource, TimestampPrecision, TransactionKind};
use crate::error::DomainError;
use crate::money::{money_decimal_str_option, Money};

/// Normalized transaction produced by any provider parser implementing [`TransactionParser`] or
/// [`StatementParser`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTransaction {
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub timestamp_precision: TimestampPrecision,
    pub amount: Money,
    pub kind: TransactionKind,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    #[serde(default, with = "money_decimal_str_option")]
    pub balance_after: Option<Decimal>,
    pub is_shopeepay_va: bool,
    pub source: IngestionSource,
}

/// Outcome of attempting to parse a raw provider payload or statement row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParseOutcome {
    Parsed(ParsedTransaction),
    NeedsReview { reason: String, raw_excerpt: String },
    IgnoredPromo { reason: String },
}

/// Per-row outcome inside a multi-row statement parse result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatementRowOutcome {
    pub row_index: usize,
    pub raw_payload: String,
    pub outcome: ParseOutcome,
}

/// Result of parsing a complete bank/e-wallet statement file (CSV or PDF).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatementParseResult {
    pub format: String,
    #[serde(default, with = "money_decimal_str_option")]
    pub opening_balance: Option<Decimal>,
    #[serde(default, with = "money_decimal_str_option")]
    pub closing_balance: Option<Decimal>,
    pub rows: Vec<StatementRowOutcome>,
}

/// Extensible single-payload parser boundary (PRD Section 7: `trait TransactionParser`).
pub trait TransactionParser: Send + Sync {
    fn provider_key(&self) -> &'static str;
    fn parse(&self, raw_payload: &str) -> Result<ParseOutcome, DomainError>;
}

/// Multi-row bank/e-wallet statement parser boundary (KlikBCA CSV & myBCA/KlikBCA PDF).
///
/// SECURITY: `password` is strictly transient in RAM; implementations must never persist,
/// log, or embed `password` in errors or `raw_payload`.
pub trait StatementParser: Send + Sync {
    fn provider_key(&self) -> &'static str;
    fn parse_csv(&self, input: &[u8]) -> Result<StatementParseResult, DomainError>;
    fn parse_pdf(
        &self,
        input: &[u8],
        password: Option<&str>,
    ) -> Result<StatementParseResult, DomainError>;
}
