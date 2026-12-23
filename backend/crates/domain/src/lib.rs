//! Layer 1 core domain models and traits for Mencegah Kebocoran.
//!
//! This crate intentionally has zero I/O, HTTP, or database dependencies.

/// Supported financial account categories from PRD v1.2 (FR-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountType {
    Cash,
    Bank,
    Ewallet,
    CreditCard,
    Investment,
    Loan,
}

/// Core ledger transaction directions (FR-03).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransactionKind {
    Income,
    Expense,
    Transfer,
}

/// Supported currency codes (FR-02). `Idr` is the default reporting currency.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Currency {
    Idr,
    Usd,
    Jpy,
    Sgd,
}

/// Exact fixed-precision monetary amount represented in minor units (2 decimal places, e.g., sen).
///
/// Tracked in `docs/exec-plans/tech-debt-tracker.md` (TD-001) to migrate to `rust_decimal::Decimal`
/// once external crates are enabled in Phase 1. Binary floats (`f32`/`f64`) are forbidden.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Money {
    minor_units: i64,
    currency: Currency,
}

impl Money {
    pub const fn from_minor_units(minor_units: i64, currency: Currency) -> Self {
        Self {
            minor_units,
            currency,
        }
    }

    pub const fn minor_units(self) -> i64 {
        self.minor_units
    }

    pub const fn currency(self) -> Currency {
        self.currency
    }

    pub fn checked_add(self, rhs: Self) -> Result<Self, DomainError> {
        if self.currency != rhs.currency {
            return Err(DomainError::CurrencyMismatch);
        }
        self.minor_units
            .checked_add(rhs.minor_units)
            .map(|sum| Self::from_minor_units(sum, self.currency))
            .ok_or(DomainError::ArithmeticOverflow)
    }
}

/// Ingestion channel origin preserved in `raw_ingestion_events`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestionSource {
    Manual,
    ReceiptOcr,
    StatementCsv,
    StatementPdf,
    AndroidNotification,
    EmailImap,
}

/// Outcome of attempting to parse a raw provider payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseOutcome {
    Parsed(ParsedTransaction),
    IgnoredPromo,
    NeedsReview { reason: String },
}

/// Normalized transaction produced by any provider parser implementing [`TransactionParser`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTransaction {
    pub provider_key: String,
    pub source: IngestionSource,
    pub kind: TransactionKind,
    pub amount: Money,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    pub occurred_at_unix_secs: i64,
}

/// Extensible parser boundary (PRD Section 7: `trait TransactionParser`).
pub trait TransactionParser: Send + Sync {
    fn provider_key(&self) -> &'static str;
    fn parse(&self, raw_payload: &str) -> Result<ParseOutcome, DomainError>;
}

/// Explicit Android package allowlist enforced prior to reading notification extras (FR-08).
pub const ANDROID_PACKAGE_ALLOWLIST: &[&str] = &[
    "com.bca.mybca.omni.android",
    "com.bca",
    "com.shopeepay.id",
    "com.shopee.id",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DomainError {
    CurrencyMismatch,
    ArithmeticOverflow,
    InvalidFormat(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_addition_checks_currency_and_precision() {
        let a = Money::from_minor_units(15_000_000, Currency::Idr);
        let b = Money::from_minor_units(100_000, Currency::Idr);
        assert_eq!(
            a.checked_add(b),
            Ok(Money::from_minor_units(15_100_000, Currency::Idr))
        );

        let usd = Money::from_minor_units(1_000, Currency::Usd);
        assert_eq!(a.checked_add(usd), Err(DomainError::CurrencyMismatch));
    }

    #[test]
    fn android_allowlist_contains_exact_mvp_packages() {
        assert_eq!(ANDROID_PACKAGE_ALLOWLIST.len(), 4);
        assert!(ANDROID_PACKAGE_ALLOWLIST.contains(&"com.bca.mybca.omni.android"));
        assert!(ANDROID_PACKAGE_ALLOWLIST.contains(&"com.bca"));
        assert!(ANDROID_PACKAGE_ALLOWLIST.contains(&"com.shopeepay.id"));
        assert!(ANDROID_PACKAGE_ALLOWLIST.contains(&"com.shopee.id"));
    }
}
