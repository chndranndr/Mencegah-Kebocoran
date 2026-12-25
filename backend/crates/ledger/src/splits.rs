//! Feature #7 (FR-02 / FR-05): Exact `Decimal` transaction split sum validator.

use mk_domain::{Decimal, DomainError, SplitInput, TransactionKind};

use crate::round_dp_2;

/// Validates a non-empty split allocation against `kind` and `tx_amount`.
///
/// Enforces:
/// - `kind != TransactionKind::Transfer`
/// - `!splits.is_empty()`
/// - `tx_amount > 0`
/// - every `split.amount > 0`
/// - exact `Decimal` sum equals `tx_amount` (checked addition with silent-truncation overflow guard)
///
/// Returns the verified exact total rescaled to 2 decimal places on success.
pub fn validate_splits(
    kind: TransactionKind,
    tx_amount: Decimal,
    splits: &[SplitInput],
) -> Result<Decimal, DomainError> {
    if kind == TransactionKind::Transfer {
        return Err(DomainError::Validation(
            "transfer transactions cannot have splits".to_string(),
        ));
    }
    if splits.is_empty() {
        return Err(DomainError::Validation(
            "splits must not be empty".to_string(),
        ));
    }
    if tx_amount <= Decimal::ZERO {
        return Err(DomainError::Validation(
            "transaction amount must be positive".to_string(),
        ));
    }

    let mut sum = Decimal::ZERO;
    for (idx, split) in splits.iter().enumerate() {
        if split.amount <= Decimal::ZERO {
            return Err(DomainError::Validation(format!(
                "split at index {idx} must have a positive amount"
            )));
        }

        let min_sig_scale = sum
            .normalize()
            .scale()
            .max(split.amount.normalize().scale());
        let next = sum.checked_add(split.amount).ok_or(DomainError::Overflow)?;
        if next.scale() < min_sig_scale {
            return Err(DomainError::Overflow);
        }
        sum = next;
    }

    if sum != tx_amount {
        return Err(DomainError::Validation(format!(
            "split sum ({sum}) does not equal transaction amount ({tx_amount})"
        )));
    }

    Ok(round_dp_2(sum))
}

/// Convenience wrapper for create/patch flows where `None` or `Some(&[])` means "no splits"
/// (valid for `Transfer`, `Income`, and `Expense`), while any non-empty slice is validated via
/// [`validate_splits`].
pub fn validate_optional_splits(
    kind: TransactionKind,
    tx_amount: Decimal,
    splits: Option<&[SplitInput]>,
) -> Result<(), DomainError> {
    match splits {
        None | Some([]) => Ok(()),
        Some(non_empty) => {
            validate_splits(kind, tx_amount, non_empty)?;
            Ok(())
        }
    }
}
