//! Core domain enumerations with deterministic string/JSON serialization.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::error::DomainError;

/// Supported financial account categories from PRD v1.2 (FR-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountType {
    Cash,
    Bank,
    Ewallet,
    CreditCard,
    Investment,
    Loan,
}

impl AccountType {
    /// Returns the canonical snake_case string representation used in SQL and JSON.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cash => "cash",
            Self::Bank => "bank",
            Self::Ewallet => "ewallet",
            Self::CreditCard => "credit_card",
            Self::Investment => "investment",
            Self::Loan => "loan",
        }
    }

    /// Returns `true` for liability account types (`credit_card` and `loan`).
    pub const fn is_liability(self) -> bool {
        matches!(self, Self::CreditCard | Self::Loan)
    }
}

impl fmt::Display for AccountType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AccountType {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "cash" => Ok(Self::Cash),
            "bank" => Ok(Self::Bank),
            "ewallet" => Ok(Self::Ewallet),
            "credit_card" => Ok(Self::CreditCard),
            "investment" => Ok(Self::Investment),
            "loan" => Ok(Self::Loan),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported account type: {other}"
            ))),
        }
    }
}

/// Core ledger transaction directions (FR-03).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionKind {
    Income,
    Expense,
    Transfer,
}

impl TransactionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Income => "income",
            Self::Expense => "expense",
            Self::Transfer => "transfer",
        }
    }
}

impl fmt::Display for TransactionKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TransactionKind {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "income" => Ok(Self::Income),
            "expense" => Ok(Self::Expense),
            "transfer" => Ok(Self::Transfer),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported transaction kind: {other}"
            ))),
        }
    }
}

/// Cashflow direction of a Kakeibo category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CategoryDirection {
    Income,
    Expense,
}

impl CategoryDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Income => "income",
            Self::Expense => "expense",
        }
    }
}

impl fmt::Display for CategoryDirection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for CategoryDirection {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "income" => Ok(Self::Income),
            "expense" => Ok(Self::Expense),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported category direction: {other}"
            ))),
        }
    }
}

/// Ingestion channel origin preserved in `raw_ingestion_events`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestionSource {
    Manual,
    ReceiptOcr,
    StatementCsv,
    StatementPdf,
    AndroidNotification,
    EmailImap,
}

impl IngestionSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::ReceiptOcr => "receipt_ocr",
            Self::StatementCsv => "statement_csv",
            Self::StatementPdf => "statement_pdf",
            Self::AndroidNotification => "android_notification",
            Self::EmailImap => "email_imap",
        }
    }
}

impl fmt::Display for IngestionSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for IngestionSource {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "manual" => Ok(Self::Manual),
            "receipt_ocr" => Ok(Self::ReceiptOcr),
            "statement_csv" => Ok(Self::StatementCsv),
            "statement_pdf" => Ok(Self::StatementPdf),
            "android_notification" => Ok(Self::AndroidNotification),
            "email_imap" => Ok(Self::EmailImap),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported ingestion source: {other}"
            ))),
        }
    }
}

/// Parse status for a `raw_ingestion_events` record.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestionStatus {
    #[default]
    Pending,
    Parsed,
    NeedsReview,
    IgnoredPromo,
}

/// Canonical API contract alias for [`IngestionStatus`].
pub type ParseStatus = IngestionStatus;

impl IngestionStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Parsed => "parsed",
            Self::NeedsReview => "needs_review",
            Self::IgnoredPromo => "ignored_promo",
        }
    }
}

impl fmt::Display for IngestionStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for IngestionStatus {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "pending" => Ok(Self::Pending),
            "parsed" => Ok(Self::Parsed),
            "needs_review" => Ok(Self::NeedsReview),
            "ignored_promo" => Ok(Self::IgnoredPromo),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported ingestion status: {other}"
            ))),
        }
    }
}

/// Reconciliation lifecycle state of a ledger transaction.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReconciliationStatus {
    #[default]
    Unreconciled,
    Reconciled,
    NeedsReview,
}

impl ReconciliationStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unreconciled => "unreconciled",
            Self::Reconciled => "reconciled",
            Self::NeedsReview => "needs_review",
        }
    }
}

impl fmt::Display for ReconciliationStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ReconciliationStatus {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "unreconciled" => Ok(Self::Unreconciled),
            "reconciled" => Ok(Self::Reconciled),
            "needs_review" => Ok(Self::NeedsReview),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported reconciliation status: {other}"
            ))),
        }
    }
}

/// Row classification badge returned by `POST /api/ingest/statement` (FR-10 / PRD 3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PreviewRowStatus {
    #[serde(rename = "Baru")]
    Baru,
    #[serde(rename = "Duplikat")]
    Duplikat,
    #[serde(rename = "Transfer Terdeteksi")]
    TransferTerdeteksi,
    #[serde(rename = "Perlu Review")]
    PerluReview,
}

impl PreviewRowStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Baru => "Baru",
            Self::Duplikat => "Duplikat",
            Self::TransferTerdeteksi => "Transfer Terdeteksi",
            Self::PerluReview => "Perlu Review",
        }
    }
}

impl fmt::Display for PreviewRowStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for PreviewRowStatus {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "Baru" => Ok(Self::Baru),
            "Duplikat" => Ok(Self::Duplikat),
            "Transfer Terdeteksi" => Ok(Self::TransferTerdeteksi),
            "Perlu Review" => Ok(Self::PerluReview),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported preview row status: {other}"
            ))),
        }
    }
}

/// Precision level of a parsed transaction timestamp.
///
/// Used by transfer reconciliation to choose between exact `±30m` matching and same-day / `±24h`
/// posting-date matching for date-only statements (e.g., KlikBCA CSV).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimestampPrecision {
    ExactTimestamp,
    DateOnly,
}

impl TimestampPrecision {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExactTimestamp => "exact_timestamp",
            Self::DateOnly => "date_only",
        }
    }
}

impl fmt::Display for TimestampPrecision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TimestampPrecision {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "exact_timestamp" => Ok(Self::ExactTimestamp),
            "date_only" => Ok(Self::DateOnly),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported timestamp precision: {other}"
            ))),
        }
    }
}

/// Matching mode for deterministic auto-categorization rules (FR-12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleMatchType {
    Keyword,
    Regex,
}

impl RuleMatchType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Keyword => "keyword",
            Self::Regex => "regex",
        }
    }
}

impl fmt::Display for RuleMatchType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RuleMatchType {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "keyword" => Ok(Self::Keyword),
            "regex" => Ok(Self::Regex),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported rule match type: {other}"
            ))),
        }
    }
}

/// Transaction text field inspected by a category rule (FR-12).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleTargetField {
    Merchant,
    Memo,
    #[default]
    Any,
}

impl RuleTargetField {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Merchant => "merchant",
            Self::Memo => "memo",
            Self::Any => "any",
        }
    }
}

impl fmt::Display for RuleTargetField {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RuleTargetField {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "merchant" => Ok(Self::Merchant),
            "memo" => Ok(Self::Memo),
            "any" => Ok(Self::Any),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported rule target field: {other}"
            ))),
        }
    }
}
