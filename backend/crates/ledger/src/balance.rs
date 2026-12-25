//! Feature #7: Signed Ledger Balance Convention deltas, reversal, net worth, and asset allocation.

use std::collections::HashMap;

use mk_domain::{
    money_decimal_str, net_worth_idr, signed_balance_delta, AccountType, Decimal, DomainError,
    Money, TransactionKind,
};
use serde::{Deserialize, Serialize};

use crate::round_dp_2;

const CANONICAL_ACCOUNT_TYPES: [AccountType; 6] = [
    AccountType::Cash,
    AccountType::Bank,
    AccountType::Ewallet,
    AccountType::CreditCard,
    AccountType::Investment,
    AccountType::Loan,
];

/// Signed balance adjustments to apply to primary and (for transfers) counterparty accounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BalanceDelta {
    pub primary_delta: Money,
    pub counterparty_delta: Option<Money>,
}

impl BalanceDelta {
    /// Returns the exact inverse delta for reversing a transaction on `PATCH` or `DELETE`.
    pub fn reverse(self) -> Result<Self, DomainError> {
        let primary_delta = self.primary_delta.checked_neg()?;
        let counterparty_delta = match self.counterparty_delta {
            Some(delta) => Some(delta.checked_neg()?),
            None => None,
        };
        Ok(Self {
            primary_delta,
            counterparty_delta,
        })
    }
}

/// Computes the signed balance delta for posting a transaction (`amount > 0`).
pub fn compute_balance_delta(
    kind: TransactionKind,
    amount: Money,
) -> Result<BalanceDelta, DomainError> {
    let (primary_delta, counterparty_delta) = signed_balance_delta(kind, amount)?;
    Ok(BalanceDelta {
        primary_delta,
        counterparty_delta,
    })
}

/// Computes the exact reversal delta for undoing a previously posted transaction (`amount > 0`).
pub fn reverse_balance_delta(
    kind: TransactionKind,
    amount: Money,
) -> Result<BalanceDelta, DomainError> {
    compute_balance_delta(kind, amount)?.reverse()
}

/// Computes uniform signed net worth in IDR (`SUM(account_idr_balance)`).
pub fn compute_net_worth_idr<I>(account_idr_balances: I) -> Result<Money, DomainError>
where
    I: IntoIterator<Item = Money>,
{
    net_worth_idr(account_idr_balances)
}

/// Grouped asset allocation bucket for `GET /api/snapshots` (API Contract §5.7 #38).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetAllocationBucket {
    pub account_type: AccountType,
    #[serde(with = "money_decimal_str")]
    pub idr_balance: Decimal,
    #[serde(with = "money_decimal_str")]
    pub share_pct: Decimal,
}

/// Groups account `idr_balance` values by `AccountType` and computes `share_pct` using
/// `round_dp_2(abs(bucket.idr_balance) * 100 / SUM(abs(all_buckets.idr_balance)))`
/// (`"0.00"` when denominator is zero).
///
/// Output is deterministically ordered by canonical `AccountType` (`Cash`, `Bank`, `Ewallet`,
/// `CreditCard`, `Investment`, `Loan`) and only includes account types present in the input.
pub fn compute_asset_allocation<I>(accounts: I) -> Result<Vec<AssetAllocationBucket>, DomainError>
where
    I: IntoIterator<Item = (AccountType, Decimal)>,
{
    let mut totals: HashMap<AccountType, Decimal> = HashMap::new();
    for (account_type, idr_balance) in accounts {
        let entry = totals.entry(account_type).or_insert(Decimal::ZERO);
        *entry = entry
            .checked_add(idr_balance)
            .ok_or(DomainError::Overflow)?;
    }

    if totals.is_empty() {
        return Ok(Vec::new());
    }

    let mut denom = Decimal::ZERO;
    for &bucket_total in totals.values() {
        denom = denom
            .checked_add(bucket_total.abs())
            .ok_or(DomainError::Overflow)?;
    }

    let hundred = Decimal::from(100u32);
    let zero_2dp = round_dp_2(Decimal::ZERO);

    let mut buckets = Vec::with_capacity(totals.len());
    for account_type in CANONICAL_ACCOUNT_TYPES {
        let Some(&bucket_total) = totals.get(&account_type) else {
            continue;
        };

        let share_pct = if denom.is_zero() {
            zero_2dp
        } else {
            let num = bucket_total
                .abs()
                .checked_mul(hundred)
                .ok_or(DomainError::Overflow)?;
            round_dp_2(num.checked_div(denom).ok_or(DomainError::Overflow)?)
        };

        buckets.push(AssetAllocationBucket {
            account_type,
            idr_balance: round_dp_2(bucket_total),
            share_pct,
        });
    }

    Ok(buckets)
}
