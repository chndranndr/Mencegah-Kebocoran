//! Fixed-precision monetary values, strict decimal-string serde helpers, and signed ledger math.
//!
//! # Signed Ledger Balance Convention
//!
//! For ALL account types (`cash`, `bank`, `ewallet`, `credit_card`, `investment`, `loan`):
//! - [`TransactionKind::Income`] adds `+amount` to `account_id`.
//! - [`TransactionKind::Expense`] adds `-amount` to `account_id`.
//! - [`TransactionKind::Transfer`] adds `-amount` to `account_id` and `+amount` to
//!   `counterparty_account_id`.
//!
//! Example for a liability account (`credit_card` / SPayLater):
//! - Starting balance is `0.00`.
//! - A Rp100.000 purchase (`Expense`) moves the balance to `-100000.00` (counted as expense once).
//! - A Rp100.000 repayment (`Transfer` from BCA to SPayLater) moves BCA by `-100000.00` and
//!   SPayLater by `+100000.00` back to `0.00`, without inflating total expenses.
//! - Consequently, `net_worth_idr = SUM(account_idr_balance)` uniformly across all accounts.

use std::fmt;
use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};
use serde::de;
use serde::{Deserialize, Serialize};

use crate::enums::TransactionKind;
use crate::error::DomainError;

const MONEY_SCALE: u32 = 2;
const FX_RATE_SCALE: u32 = 6;
const MAX_DECIMAL_SCALE: u32 = 28;
const MAX_DECIMAL_INTEGER_DIGITS: usize = 29;

/// Rounds and rescales a [`Decimal`] to exact `scale` decimal places using midpoint-away-from-zero
/// rounding, normalizing negative zero (`-0.00`) to positive zero (`0.00`).
pub(crate) fn normalize_decimal_scale(value: Decimal, scale: u32) -> Decimal {
    let clamped_scale = scale.min(MAX_DECIMAL_SCALE);
    let mut rounded =
        value.round_dp_with_strategy(clamped_scale, RoundingStrategy::MidpointAwayFromZero);
    if rounded.is_zero() {
        return Decimal::from_parts(0, 0, 0, false, clamped_scale);
    }
    rounded.rescale(clamped_scale);
    rounded
}

fn validate_decimal_syntax(raw: &str, max_scale: u32) -> bool {
    let body = raw.strip_prefix('-').unwrap_or(raw);
    let max_body_len = MAX_DECIMAL_INTEGER_DIGITS + 1 + max_scale as usize;
    if body.is_empty() || body.len() > max_body_len {
        return false;
    }
    let (int_part, frac_part) = match body.split_once('.') {
        Some((int_part, frac_part)) => (int_part, Some(frac_part)),
        None => (body, None),
    };
    if int_part.is_empty() || int_part.len() > MAX_DECIMAL_INTEGER_DIGITS {
        return false;
    }
    if int_part.len() > 1 && int_part.starts_with('0') {
        return false;
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if let Some(frac) = frac_part {
        if frac.is_empty() || frac.len() > max_scale as usize {
            return false;
        }
        if !frac.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    true
}

fn format_decimal_exact_scale(value: Decimal, target_scale: u32) -> String {
    let normalized = normalize_decimal_scale(value, target_scale);
    let mut rendered = normalized.to_string();
    let current_scale = normalized.scale();
    if current_scale < target_scale {
        if current_scale == 0 {
            rendered.push('.');
        }
        let missing = (target_scale - current_scale) as usize;
        for _ in 0..missing {
            rendered.push('0');
        }
    }
    rendered
}

fn parse_decimal_string<E: de::Error>(raw: &str, max_scale: u32) -> Result<Decimal, E> {
    if !validate_decimal_syntax(raw, max_scale) {
        return Err(E::custom(format!(
            "expected exact decimal string with at most {max_scale} decimal places"
        )));
    }
    let parsed = Decimal::from_str_exact(raw)
        .map_err(|_| E::custom("decimal value exceeds representable precision"))?;
    if parsed.is_zero() {
        return Ok(Decimal::from_parts(0, 0, 0, false, max_scale));
    }
    let mut rescaled = parsed;
    rescaled.rescale(max_scale);
    if rescaled.scale() != max_scale {
        return Err(E::custom(
            "decimal value exceeds representable range for required scale",
        ));
    }
    Ok(rescaled)
}

/// Strict serde helper for monetary [`Decimal`] values normalized to exact 2 decimal places.
///
/// - **Serialize:** Rounds via `MidpointAwayFromZero`, normalizes `-0.00` to `"0.00"`, and emits a
///   JSON string with exact 2 decimal places (e.g., `"1250000.00"`, `"-100000.00"`).
/// - **Deserialize:** Accepts ONLY strict ASCII decimal JSON strings
///   (`^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,2})?$`), rejecting raw JSON numbers/floats, redundant
///   leading zeros, >29 integer digits, scientific notation, underscores, leading `+`, bare dots,
///   excessive fractional digits (including trailing zeros), and unrepresentable precision/scale.
pub mod money_decimal_str {
    use super::{format_decimal_exact_scale, parse_decimal_string, MONEY_SCALE};
    use std::fmt;

    use rust_decimal::Decimal;
    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};

    pub fn serialize<S>(value: &Decimal, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let rendered = format_decimal_exact_scale(*value, MONEY_SCALE);
        serializer.serialize_str(&rendered)
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Decimal, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct MoneyDecimalVisitor;

        impl Visitor<'_> for MoneyDecimalVisitor {
            type Value = Decimal;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a decimal string with at most 2 decimal places")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                parse_decimal_string(value, MONEY_SCALE)
            }
        }

        deserializer.deserialize_str(MoneyDecimalVisitor)
    }
}

/// Strict serde helper for optional monetary [`Decimal`] values normalized to exact 2 decimal
/// places. Pair with `#[serde(default, with = "mk_domain::money_decimal_str_option")]`.
pub mod money_decimal_str_option {
    use super::money_decimal_str;
    use std::fmt;

    use rust_decimal::Decimal;
    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};

    pub fn serialize<S>(value: &Option<Decimal>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match value {
            Some(decimal) => money_decimal_str::serialize(decimal, serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Decimal>, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct OptionMoneyDecimalVisitor;

        impl<'de> Visitor<'de> for OptionMoneyDecimalVisitor {
            type Value = Option<Decimal>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("null or a decimal string with at most 2 decimal places")
            }

            fn visit_none<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(None)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(None)
            }

            fn visit_some<D2>(self, deserializer: D2) -> Result<Self::Value, D2::Error>
            where
                D2: Deserializer<'de>,
            {
                money_decimal_str::deserialize(deserializer).map(Some)
            }
        }

        deserializer.deserialize_option(OptionMoneyDecimalVisitor)
    }
}

/// Strict serde helper for FX exchange rate [`Decimal`] values normalized to exact 6 decimal
/// places.
///
/// - **Serialize:** Rounds via `MidpointAwayFromZero`, normalizes `-0.000000` to `"0.000000"`, and
///   emits a JSON string with exact 6 decimal places (e.g., `"1.000000"`, `"16000.000000"`).
/// - **Deserialize:** Accepts ONLY strict ASCII decimal JSON strings
///   (`^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,6})?$`), rejecting raw JSON numbers/floats, redundant
///   leading zeros, >29 integer digits, scientific notation, underscores, leading `+`, bare dots,
///   excessive fractional digits (including trailing zeros), and unrepresentable precision/scale.
pub mod fx_rate_decimal_str {
    use super::{format_decimal_exact_scale, parse_decimal_string, FX_RATE_SCALE};
    use std::fmt;

    use rust_decimal::Decimal;
    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};

    pub fn serialize<S>(value: &Decimal, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let rendered = format_decimal_exact_scale(*value, FX_RATE_SCALE);
        serializer.serialize_str(&rendered)
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Decimal, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct FxRateDecimalVisitor;

        impl Visitor<'_> for FxRateDecimalVisitor {
            type Value = Decimal;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a decimal string with at most 6 decimal places")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                parse_decimal_string(value, FX_RATE_SCALE)
            }
        }

        deserializer.deserialize_str(FxRateDecimalVisitor)
    }
}

/// Supported currency codes (FR-02). `Idr` is the default reporting currency.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize,
)]
#[serde(rename_all = "UPPERCASE")]
pub enum Currency {
    #[default]
    Idr,
    Usd,
    Jpy,
    Sgd,
}

impl Currency {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idr => "IDR",
            Self::Usd => "USD",
            Self::Jpy => "JPY",
            Self::Sgd => "SGD",
        }
    }

    pub const fn all() -> &'static [Currency] {
        &[Self::Idr, Self::Usd, Self::Jpy, Self::Sgd]
    }
}

impl fmt::Display for Currency {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Currency {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_uppercase().as_str() {
            "IDR" => Ok(Self::Idr),
            "USD" => Ok(Self::Usd),
            "JPY" => Ok(Self::Jpy),
            "SGD" => Ok(Self::Sgd),
            other => Err(DomainError::InvalidFormat(format!(
                "unsupported currency code: {other}"
            ))),
        }
    }
}

/// Exact fixed-precision monetary amount backed by [`rust_decimal::Decimal`].
///
/// Always serializes/deserializes `amount` as an exact 2-decimal-place JSON string via
/// [`money_decimal_str`]. Binary floating-point numbers are strictly forbidden.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Money {
    #[serde(with = "money_decimal_str")]
    pub amount: Decimal,
    pub currency: Currency,
}

impl Money {
    pub const fn new(amount: Decimal, currency: Currency) -> Self {
        Self { amount, currency }
    }

    /// Returns a zero monetary value with exact scale 2 (`0.00`).
    pub const fn zero(currency: Currency) -> Self {
        Self {
            amount: Decimal::from_parts(0, 0, 0, false, MONEY_SCALE),
            currency,
        }
    }

    pub const fn idr(amount: Decimal) -> Self {
        Self {
            amount,
            currency: Currency::Idr,
        }
    }

    /// Constructs a 2-decimal-place [`Money`] value from minor units (e.g., `100_000` -> `1000.00`).
    pub fn from_minor_units(minor_units: i64, currency: Currency) -> Self {
        Self {
            amount: Decimal::new(minor_units, MONEY_SCALE),
            currency,
        }
    }

    pub const fn amount(self) -> Decimal {
        self.amount
    }

    pub const fn currency(self) -> Currency {
        self.currency
    }

    pub fn checked_add(self, rhs: Self) -> Result<Self, DomainError> {
        if self.currency != rhs.currency {
            return Err(DomainError::CurrencyMismatch);
        }
        let min_sig_scale = self
            .amount
            .normalize()
            .scale()
            .max(rhs.amount.normalize().scale());
        let sum = self
            .amount
            .checked_add(rhs.amount)
            .ok_or(DomainError::Overflow)?;
        if sum.scale() < min_sig_scale {
            return Err(DomainError::Overflow);
        }
        let amount = if sum.is_zero() {
            Decimal::from_parts(0, 0, 0, false, sum.scale())
        } else {
            sum
        };
        Ok(Self {
            amount,
            currency: self.currency,
        })
    }

    pub fn checked_sub(self, rhs: Self) -> Result<Self, DomainError> {
        if self.currency != rhs.currency {
            return Err(DomainError::CurrencyMismatch);
        }
        let min_sig_scale = self
            .amount
            .normalize()
            .scale()
            .max(rhs.amount.normalize().scale());
        let diff = self
            .amount
            .checked_sub(rhs.amount)
            .ok_or(DomainError::Overflow)?;
        if diff.scale() < min_sig_scale {
            return Err(DomainError::Overflow);
        }
        let amount = if diff.is_zero() {
            Decimal::from_parts(0, 0, 0, false, diff.scale())
        } else {
            diff
        };
        Ok(Self {
            amount,
            currency: self.currency,
        })
    }

    pub fn checked_mul(self, factor: Decimal) -> Result<Self, DomainError> {
        let product = self
            .amount
            .checked_mul(factor)
            .ok_or(DomainError::Overflow)?;
        Ok(Self {
            amount: product,
            currency: self.currency,
        })
    }

    pub fn checked_div(self, divisor: Decimal) -> Result<Self, DomainError> {
        if divisor.is_zero() {
            return Err(DomainError::Validation("division by zero".to_string()));
        }
        let quotient = self
            .amount
            .checked_div(divisor)
            .ok_or(DomainError::Overflow)?;
        Ok(Self {
            amount: quotient,
            currency: self.currency,
        })
    }

    /// Negates this monetary amount while ensuring zero never becomes `-0.00`.
    pub fn checked_neg(self) -> Result<Self, DomainError> {
        if self.amount.is_zero() {
            return Ok(Self {
                amount: Decimal::from_parts(0, 0, 0, false, self.amount.scale()),
                currency: self.currency,
            });
        }
        Ok(Self {
            amount: -self.amount,
            currency: self.currency,
        })
    }

    pub fn abs(self) -> Self {
        Self {
            amount: self.amount.abs(),
            currency: self.currency,
        }
    }

    pub fn is_positive(self) -> bool {
        self.amount > Decimal::ZERO
    }

    pub fn is_negative(self) -> bool {
        self.amount < Decimal::ZERO
    }

    pub fn is_zero(self) -> bool {
        self.amount.is_zero()
    }

    /// Rounds via `MidpointAwayFromZero` and rescales to exact `dp` decimal places (clamped to 28),
    /// normalizing negative zero to positive zero.
    pub fn rescale(self, dp: u32) -> Self {
        Self {
            amount: normalize_decimal_scale(self.amount, dp),
            currency: self.currency,
        }
    }

    /// Converts this monetary value to IDR (2 decimal places) using a strictly positive FX rate.
    pub fn convert_to_idr(self, rate_to_idr: Decimal) -> Result<Self, DomainError> {
        if rate_to_idr <= Decimal::ZERO {
            return Err(DomainError::Validation(
                "exchange rate must be positive".to_string(),
            ));
        }
        if self.currency == Currency::Idr {
            return Ok(self.rescale(MONEY_SCALE));
        }
        let converted = self
            .amount
            .checked_mul(rate_to_idr)
            .ok_or(DomainError::Overflow)?;
        Ok(Self::idr(converted).rescale(MONEY_SCALE))
    }
}

impl fmt::Display for Money {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let display_amount = if self.amount.is_zero() {
            Decimal::from_parts(0, 0, 0, false, self.amount.scale())
        } else {
            self.amount
        };
        write!(f, "{} {}", self.currency, display_amount)
    }
}

/// Computes the signed balance delta `(primary_account_delta, counterparty_account_delta)` for a
/// ledger transaction according to the Signed Ledger Balance Convention.
///
/// Rejects zero or negative `amount` values with [`DomainError::Validation`].
pub fn signed_balance_delta(
    kind: TransactionKind,
    amount: Money,
) -> Result<(Money, Option<Money>), DomainError> {
    if !amount.is_positive() {
        return Err(DomainError::Validation(
            "transaction amount must be positive".to_string(),
        ));
    }
    match kind {
        TransactionKind::Income => Ok((amount, None)),
        TransactionKind::Expense => Ok((amount.checked_neg()?, None)),
        TransactionKind::Transfer => Ok((amount.checked_neg()?, Some(amount))),
    }
}

/// Computes total net worth in IDR (`SUM(account_idr_balance)`) uniformly across all accounts,
/// including signed liability accounts (`credit_card` / `loan`).
pub fn net_worth_idr<I>(account_idr_balances: I) -> Result<Money, DomainError>
where
    I: IntoIterator<Item = Money>,
{
    let mut total = Money::zero(Currency::Idr);
    for balance in account_idr_balances {
        total = total.checked_add(balance)?;
    }
    Ok(total.rescale(MONEY_SCALE))
}
