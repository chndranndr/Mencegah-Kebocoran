//! Feature #7 (FR-13): Monthly budget progress, burn-rate projection, and daily safe-to-spend.
//!
//! Implements exact Section 5.6 (#32 and #34) formulas from `docs/generated/api-contract.md`
//! using pure `Decimal` arithmetic (`MidpointAwayFromZero` 2-dp rounding) with zero division-by-zero.

use chrono::NaiveDate;
use mk_domain::{money_decimal_str, Decimal, DomainError};
use serde::{Deserialize, Serialize};

use crate::period::BillingPeriod;
use crate::round_dp_2;

/// Computed progress and burn-rate metrics for a monthly budget (API Contract §5.6 #34).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetProgress {
    #[serde(with = "money_decimal_str")]
    pub amount_limit: Decimal,
    #[serde(with = "money_decimal_str")]
    pub spent: Decimal,
    #[serde(with = "money_decimal_str")]
    pub remaining: Decimal,
    #[serde(with = "money_decimal_str")]
    pub usage_pct: Decimal,
    #[serde(with = "money_decimal_str")]
    pub safe_to_spend_daily: Decimal,
    #[serde(with = "money_decimal_str")]
    pub projected_end_of_month: Decimal,
    pub elapsed_days: u32,
    pub remaining_days: u32,
    pub total_days: u32,
}

/// Computes exact `Decimal` budget progress, burn-rate projection, and daily safe-to-spend.
///
/// Rejects `amount_limit <= 0` or `spent < 0` with `DomainError::Validation`.
pub fn calculate_budget_progress(
    amount_limit: Decimal,
    spent: Decimal,
    period: BillingPeriod,
    ref_date: NaiveDate,
) -> Result<BudgetProgress, DomainError> {
    if amount_limit <= Decimal::ZERO {
        return Err(DomainError::Validation(
            "budget amount_limit must be strictly positive".to_string(),
        ));
    }
    if spent < Decimal::ZERO {
        return Err(DomainError::Validation(
            "budget spent amount must not be negative".to_string(),
        ));
    }

    let limit_2dp = round_dp_2(amount_limit);
    let spent_2dp = round_dp_2(spent);
    let remaining_raw = amount_limit
        .checked_sub(spent)
        .ok_or(DomainError::Overflow)?;
    let remaining = round_dp_2(remaining_raw);

    let hundred = Decimal::from(100u32);
    let usage_num = spent.checked_mul(hundred).ok_or(DomainError::Overflow)?;
    let usage_pct = round_dp_2(
        usage_num
            .checked_div(amount_limit)
            .ok_or(DomainError::Overflow)?,
    );

    let total_days = period.total_days();
    let elapsed_days = period.elapsed_days(ref_date);
    let remaining_days = period.remaining_days(ref_date);

    let zero_2dp = round_dp_2(Decimal::ZERO);

    let safe_to_spend_daily = if remaining_raw <= Decimal::ZERO || remaining_days == 0 {
        zero_2dp
    } else {
        let denom = Decimal::from(remaining_days);
        round_dp_2(
            remaining_raw
                .checked_div(denom)
                .ok_or(DomainError::Overflow)?,
        )
    };

    let projected_end_of_month = if elapsed_days == 0 {
        zero_2dp
    } else {
        let total_dec = Decimal::from(total_days);
        let elapsed_dec = Decimal::from(elapsed_days);
        let proj_num = spent.checked_mul(total_dec).ok_or(DomainError::Overflow)?;
        round_dp_2(
            proj_num
                .checked_div(elapsed_dec)
                .ok_or(DomainError::Overflow)?,
        )
    };

    Ok(BudgetProgress {
        amount_limit: limit_2dp,
        spent: spent_2dp,
        remaining,
        usage_pct,
        safe_to_spend_daily,
        projected_end_of_month,
        elapsed_days,
        remaining_days,
        total_days,
    })
}

/// Computes dashboard-level `safe_to_spend_daily` (API Contract §5.6 #32).
///
/// - When `overall_budget_limit` is `Some(limit)`: validates `limit > 0` and uses
///   `max(0, limit - total_expense) / remaining_days`.
/// - When `overall_budget_limit` is `None`: uses
///   `max(0, total_income - total_expense) / remaining_days`.
/// - Always returns `0.00` if headroom `<= 0` or `remaining_days == 0`.
pub fn calculate_dashboard_safe_to_spend(
    overall_budget_limit: Option<Decimal>,
    total_income: Decimal,
    total_expense: Decimal,
    period: BillingPeriod,
    ref_date: NaiveDate,
) -> Result<Decimal, DomainError> {
    if total_expense < Decimal::ZERO {
        return Err(DomainError::Validation(
            "total_expense must not be negative".to_string(),
        ));
    }

    let headroom = match overall_budget_limit {
        Some(limit) => {
            if limit <= Decimal::ZERO {
                return Err(DomainError::Validation(
                    "overall_budget_limit must be strictly positive".to_string(),
                ));
            }
            limit
                .checked_sub(total_expense)
                .ok_or(DomainError::Overflow)?
        }
        None => total_income
            .checked_sub(total_expense)
            .ok_or(DomainError::Overflow)?,
    };

    let remaining_days = period.remaining_days(ref_date);
    if headroom <= Decimal::ZERO || remaining_days == 0 {
        return Ok(round_dp_2(Decimal::ZERO));
    }

    let denom = Decimal::from(remaining_days);
    Ok(round_dp_2(
        headroom.checked_div(denom).ok_or(DomainError::Overflow)?,
    ))
}
