//! Feature #7 (FR-05): Multi-currency FX validation and `IDR` conversion helpers.

use mk_domain::{Currency, Decimal, DomainError, Money};

use crate::{round_dp_2, round_dp_6};

/// Maximum fractional digits allowed on `rate_to_idr` (`NUMERIC(18,6)`).
pub const MAX_FX_RATE_SCALE: u32 = 6;

/// Returns the Phase 1 seeded default `rate_to_idr` (6 dp) for `currency`
/// (API Contract §5.7 #40).
pub fn default_rate_to_idr(currency: Currency) -> Decimal {
    match currency {
        Currency::Idr => rust_decimal::dec!(1.000000),
        Currency::Usd => rust_decimal::dec!(16000.000000),
        Currency::Jpy => rust_decimal::dec!(105.000000),
        Currency::Sgd => rust_decimal::dec!(11800.000000),
    }
}

/// Validates an exchange rate (`rate_to_idr > 0`, scale `<= 6`, and `IDR == 1.000000`).
///
/// Returns the rate normalized to exact 6 decimal places.
pub fn validate_exchange_rate(
    currency: Currency,
    rate_to_idr: Decimal,
) -> Result<Decimal, DomainError> {
    if rate_to_idr <= Decimal::ZERO {
        return Err(DomainError::Validation(
            "exchange rate must be strictly positive".to_string(),
        ));
    }
    if rate_to_idr.normalize().scale() > MAX_FX_RATE_SCALE {
        return Err(DomainError::Validation(format!(
            "exchange rate exceeds maximum scale of {MAX_FX_RATE_SCALE} decimal places"
        )));
    }
    if currency == Currency::Idr && rate_to_idr != Decimal::ONE {
        return Err(DomainError::Validation(
            "IDR exchange rate must be 1.000000".to_string(),
        ));
    }
    Ok(round_dp_6(rate_to_idr))
}

/// Converts `amount` in `currency` into `IDR` (`Money`, 2 dp, `MidpointAwayFromZero`).
///
/// Supports positive, zero, and negative (liability) balances.
pub fn convert_to_idr(
    amount: Decimal,
    currency: Currency,
    rate_to_idr: Decimal,
) -> Result<Money, DomainError> {
    let valid_rate = validate_exchange_rate(currency, rate_to_idr)?;
    let product = amount
        .checked_mul(valid_rate)
        .ok_or(DomainError::Overflow)?;
    Ok(Money::idr(round_dp_2(product)))
}

/// Converts `idr_amount` into `target_currency` (`Money`, 2 dp, `MidpointAwayFromZero`).
///
/// Used e.g. by `GET /api/budgets` when `budget.currency != IDR`.
pub fn convert_from_idr(
    idr_amount: Decimal,
    target_currency: Currency,
    rate_to_idr: Decimal,
) -> Result<Money, DomainError> {
    let valid_rate = validate_exchange_rate(target_currency, rate_to_idr)?;
    let quotient = idr_amount
        .checked_div(valid_rate)
        .ok_or(DomainError::Overflow)?;
    Ok(Money::new(round_dp_2(quotient), target_currency))
}
