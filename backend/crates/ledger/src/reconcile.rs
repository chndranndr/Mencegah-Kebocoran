//! Feature #5 (PRD 3.3): Bidirectional `BCA <-> ShopeePay` internal transfer reconciliation,
//! zero double-counting merge balance deltas, and SPayLater / Credit Card repayment semantics.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use mk_domain::{
    signed_balance_delta, AccountType, Currency, Decimal, DomainError, Money, ReconciliationStatus,
    TimestampPrecision, TransactionKind,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Maximum time window (`±30 minutes`) for pairing exact-timestamp internal BCA <-> ShopeePay transfers (PRD 3.3).
pub const INTERNAL_TRANSFER_WINDOW_SECS: i64 = 30 * 60;

/// Posting-date time window (`±24 hours`, plus same-UTC-day) when either leg is `DateOnly`
/// (e.g., KlikBCA CSV paired with timestamped ShopeePay notifications).
pub const DATE_ONLY_TRANSFER_WINDOW_SECS: i64 = 24 * 60 * 60;

/// Standard BCA -> ShopeePay VA admin fee (`Rp1.000,00`).
pub const BCA_SHOPEEPAY_ADMIN_FEE_IDR: Decimal = Decimal::from_parts(100_000, 0, 0, false, 2);

/// Canonical Kakeibo category name for BCA -> ShopeePay top-up admin fees.
pub const ADMIN_FEE_CATEGORY_NAME: &str = "Biaya Admin Bank";

/// Checks whether an outgoing BCA amount and incoming ShopeePay amount qualify as a top-up pair
/// within the `±30 minute` reconciliation window, allowing an optional Rp1.000 admin fee.
pub fn is_bca_to_shopeepay_topup_match(
    bca_outflow: Money,
    shopeepay_inflow: Money,
    delta_secs: i64,
) -> Option<Money> {
    if bca_outflow.currency() != Currency::Idr || shopeepay_inflow.currency() != Currency::Idr {
        return None;
    }
    if delta_secs.unsigned_abs() > INTERNAL_TRANSFER_WINDOW_SECS.unsigned_abs() {
        return None;
    }

    let Ok(fee_diff) = bca_outflow.checked_sub(shopeepay_inflow) else {
        return None;
    };
    if fee_diff.is_zero() || fee_diff.amount() == BCA_SHOPEEPAY_ADMIN_FEE_IDR {
        Some(fee_diff.rescale(2))
    } else {
        None
    }
}

/// Direction of a reconciled `BCA <-> ShopeePay` internal transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    /// BCA Bank -> ShopeePay Saldo (optional `Rp1.000` admin fee).
    BcaToShopeePay,
    /// ShopeePay Saldo -> BCA Bank (exact amount match).
    ShopeePayToBca,
}

impl TransferDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BcaToShopeePay => "bca_to_shopeepay",
            Self::ShopeePayToBca => "shopeepay_to_bca",
        }
    }
}

/// Minimal account metadata needed for transfer pairing without depending on storage entities.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountDescriptor {
    pub id: Uuid,
    pub account_type: AccountType,
    pub currency: Currency,
    pub name: String,
    pub institution: Option<String>,
}

/// One side (incoming or existing) of a potential internal transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferLeg {
    /// `Some(tx_id)` for already-persisted DB candidates; `None` for unsaved incoming rows.
    pub transaction_id: Option<Uuid>,
    pub account: AccountDescriptor,
    pub kind: TransactionKind,
    /// Strictly positive magnitude.
    pub amount: Money,
    pub occurred_at: DateTime<Utc>,
    pub timestamp_precision: TimestampPrecision,
    pub merchant: Option<String>,
    pub memo: String,
    pub is_shopeepay_va: bool,
    pub reconciliation_status: ReconciliationStatus,
}

/// Concrete matched transfer pair ready for preview or ACID commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferMatch {
    pub direction: TransferDirection,
    pub source_account_id: Uuid,
    pub destination_account_id: Uuid,
    pub matched_existing_transaction_id: Uuid,
    /// Principal transferred (`== shopeepay_inflow` for top-up; `== exact amount` for withdrawal).
    pub transfer_amount: Money,
    /// `Some(IDR 1000.00)` for BCA -> ShopeePay when `bca_outflow == shopeepay_inflow + 1000.00`;
    /// `None` when exact match or `ShopeePayToBca`.
    pub admin_fee: Option<Money>,
    /// Absolute timestamp delta in seconds used for tie-breaking / diagnostics.
    pub time_delta_secs: i64,
}

/// Result of evaluating an incoming leg against existing unreconciled counterparts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferReconciliationOutcome {
    /// Paired 1-to-1 with an existing counterpart transaction.
    Matched(TransferMatch),
    /// Incoming BCA outflow matches ShopeePay VA pattern, but no ShopeePay inflow exists yet.
    /// Preview may flag `Transfer Terdeteksi`; commit inserts BCA outflow until counterpart arrives.
    UnmatchedShopeePayTopUp {
        source_account_id: Uuid,
        outflow_amount: Money,
    },
    /// Not an internal transfer candidate.
    NotATransfer,
}

/// Exact incremental balance deltas to apply during ACID commit when merging an incoming leg
/// with an already-posted existing counterpart leg (guarantees zero double-counting).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconciledBalanceDeltas {
    pub source_account_id: Uuid,
    pub source_delta: Money,
    pub destination_account_id: Uuid,
    pub destination_delta: Money,
}

/// Planned signed balance & cashflow impact of a liability (`CreditCard` / `Loan`) repayment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiabilityRepaymentPlan {
    pub source_account_id: Uuid,
    pub source_delta: Money,
    pub liability_account_id: Uuid,
    pub liability_delta: Money,
    /// Always `0.00` — expense was booked once at purchase time, never on repayment.
    pub expense_impact: Money,
    /// Always `0.00` — asset decrease equals liability reduction.
    pub net_worth_impact: Money,
}

/// Returns `true` if `memo`/`merchant` indicates a BCA -> ShopeePay Saldo VA top-up.
///
/// Explicitly excludes `SPayLater` / `Shopee PayLater` memos so liability repayments are never
/// misclassified as ShopeePay Saldo top-ups.
pub fn is_shopeepay_va_memo(memo: &str, merchant: Option<&str>) -> bool {
    let combined = match merchant {
        Some(m) if !m.trim().is_empty() => format!("{memo} {m}").to_lowercase(),
        _ => memo.to_lowercase(),
    };

    if combined.contains("spaylater") || combined.contains("shopee paylater") {
        return false;
    }

    if combined.contains("shopeepay")
        || combined.contains("shopee pay")
        || combined.contains("va 122")
        || combined.contains("va:122")
    {
        return true;
    }

    contains_shopeepay_va_number(&combined)
}

fn contains_shopeepay_va_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let run = &text[start..i];
            if (11..=16).contains(&run.len()) && run.starts_with("12208") {
                return true;
            }
        } else {
            i += 1;
        }
    }
    false
}

/// Returns `true` if `memo`/`merchant` indicates a SPayLater or Credit Card repayment.
pub fn is_liability_repayment_memo(memo: &str, merchant: Option<&str>) -> bool {
    let combined = match merchant {
        Some(m) if !m.trim().is_empty() => format!("{memo} {m}").to_lowercase(),
        _ => memo.to_lowercase(),
    };

    combined.contains("spaylater")
        || combined.contains("shopee paylater")
        || combined.contains("kartu kredit")
        || combined.contains("bca card")
        || combined.contains("paylater bca")
        || combined.contains("pelunasan cc")
}

/// Returns `true` if the account descriptor represents a Bank BCA account.
pub fn is_bca_bank_account(
    account_type: AccountType,
    name: &str,
    institution: Option<&str>,
) -> bool {
    if account_type != AccountType::Bank {
        return false;
    }
    let name_match = name.to_lowercase().contains("bca");
    let inst_match = institution
        .map(|s| s.to_lowercase().contains("bca"))
        .unwrap_or(false);
    name_match || inst_match
}

/// Returns `true` if the account descriptor represents a ShopeePay e-wallet account.
pub fn is_shopeepay_ewallet_account(
    account_type: AccountType,
    name: &str,
    institution: Option<&str>,
) -> bool {
    if account_type != AccountType::Ewallet {
        return false;
    }
    let check = |s: &str| {
        let lower = s.to_lowercase();
        lower.contains("shopeepay") || lower.contains("shopee pay") || lower.contains("shopee")
    };
    check(name) || institution.map(check).unwrap_or(false)
}

/// Checks whether two timestamps fall within the allowed transfer reconciliation window.
///
/// - Both `ExactTimestamp`: `|a - b| <= 1800s` (`±30 minutes`).
/// - Either `DateOnly`: same UTC calendar date OR `|a - b| <= 86400s` (`±24 hours`).
pub fn within_transfer_window(
    a: DateTime<Utc>,
    pa: TimestampPrecision,
    b: DateTime<Utc>,
    pb: TimestampPrecision,
) -> Option<i64> {
    let delta_secs = (a - b).num_seconds().saturating_abs();
    if pa == TimestampPrecision::ExactTimestamp && pb == TimestampPrecision::ExactTimestamp {
        (delta_secs <= INTERNAL_TRANSFER_WINDOW_SECS).then_some(delta_secs)
    } else if a.date_naive() == b.date_naive() || delta_secs <= DATE_ONLY_TRANSFER_WINDOW_SECS {
        Some(delta_secs)
    } else {
        None
    }
}

fn is_bca_leg(leg: &TransferLeg) -> bool {
    is_bca_bank_account(
        leg.account.account_type,
        &leg.account.name,
        leg.account.institution.as_deref(),
    )
}

fn is_shopeepay_leg(leg: &TransferLeg) -> bool {
    is_shopeepay_ewallet_account(
        leg.account.account_type,
        &leg.account.name,
        leg.account.institution.as_deref(),
    )
}

fn is_bca_shopeepay_topup_leg(leg: &TransferLeg) -> bool {
    if !is_bca_leg(leg) || leg.kind != TransactionKind::Expense {
        return false;
    }
    if is_liability_repayment_memo(&leg.memo, leg.merchant.as_deref()) {
        return false;
    }
    leg.is_shopeepay_va || is_shopeepay_va_memo(&leg.memo, leg.merchant.as_deref())
}

fn try_match_pair(incoming: &TransferLeg, existing: &TransferLeg) -> Option<TransferMatch> {
    let existing_id = existing.transaction_id?;

    if incoming.account.id == existing.account.id {
        return None;
    }
    if incoming.amount.currency() != Currency::Idr || existing.amount.currency() != Currency::Idr {
        return None;
    }
    if !incoming.amount.is_positive() || !existing.amount.is_positive() {
        return None;
    }
    if incoming.kind == TransactionKind::Transfer || existing.kind == TransactionKind::Transfer {
        return None;
    }
    if existing.reconciliation_status == ReconciliationStatus::Reconciled {
        return None;
    }

    let time_delta_secs = within_transfer_window(
        incoming.occurred_at,
        incoming.timestamp_precision,
        existing.occurred_at,
        existing.timestamp_precision,
    )?;

    // Case 1: BCA -> ShopeePay (either leg can arrive first).
    let bca_to_sp = if is_bca_shopeepay_topup_leg(incoming)
        && is_shopeepay_leg(existing)
        && existing.kind == TransactionKind::Income
    {
        Some((incoming, existing))
    } else if is_shopeepay_leg(incoming)
        && incoming.kind == TransactionKind::Income
        && is_bca_shopeepay_topup_leg(existing)
    {
        Some((existing, incoming))
    } else {
        None
    };

    if let Some((bca_leg, sp_leg)) = bca_to_sp {
        let Ok(fee_diff) = bca_leg.amount.checked_sub(sp_leg.amount) else {
            return None;
        };
        if fee_diff.is_zero() || fee_diff.amount() == BCA_SHOPEEPAY_ADMIN_FEE_IDR {
            let admin_fee = if fee_diff.is_zero() {
                None
            } else {
                Some(fee_diff.rescale(2))
            };
            return Some(TransferMatch {
                direction: TransferDirection::BcaToShopeePay,
                source_account_id: bca_leg.account.id,
                destination_account_id: sp_leg.account.id,
                matched_existing_transaction_id: existing_id,
                transfer_amount: sp_leg.amount.rescale(2),
                admin_fee,
                time_delta_secs,
            });
        }
        return None;
    }

    // Case 2: ShopeePay -> BCA withdrawal (either leg can arrive first; exact amount only).
    let sp_to_bca = if is_shopeepay_leg(incoming)
        && incoming.kind == TransactionKind::Expense
        && is_bca_leg(existing)
        && existing.kind == TransactionKind::Income
    {
        Some((incoming, existing))
    } else if is_bca_leg(incoming)
        && incoming.kind == TransactionKind::Income
        && is_shopeepay_leg(existing)
        && existing.kind == TransactionKind::Expense
    {
        Some((existing, incoming))
    } else {
        None
    };

    if let Some((sp_leg, bca_leg)) = sp_to_bca {
        if sp_leg.amount.rescale(2) == bca_leg.amount.rescale(2) {
            return Some(TransferMatch {
                direction: TransferDirection::ShopeePayToBca,
                source_account_id: sp_leg.account.id,
                destination_account_id: bca_leg.account.id,
                matched_existing_transaction_id: existing_id,
                transfer_amount: bca_leg.amount.rescale(2),
                admin_fee: None,
                time_delta_secs,
            });
        }
    }

    None
}

/// Reconciles a batch of incoming legs against existing unreconciled counterpart legs.
///
/// Guarantees 1-to-1 matching (`consumed_existing_ids`) with deterministic ranking:
/// `(time_delta_secs ASC, has_admin_fee ASC, existing_transaction_id ASC)`.
pub fn reconcile_transfers_batch(
    incoming: &[TransferLeg],
    existing: &[TransferLeg],
) -> Result<Vec<TransferReconciliationOutcome>, DomainError> {
    for (idx, leg) in incoming.iter().enumerate() {
        if !leg.amount.is_positive() {
            return Err(DomainError::Validation(format!(
                "transfer leg at index {idx} must have a positive amount"
            )));
        }
    }

    let mut consumed_existing_ids: HashSet<Uuid> = HashSet::new();
    let mut outcomes = Vec::with_capacity(incoming.len());

    for leg in incoming {
        let mut best: Option<TransferMatch> = None;

        for candidate in existing {
            let Some(existing_id) = candidate.transaction_id else {
                continue;
            };
            if consumed_existing_ids.contains(&existing_id) {
                continue;
            }
            if let Some(m) = try_match_pair(leg, candidate) {
                let rank = (
                    m.time_delta_secs,
                    u8::from(m.admin_fee.is_some()),
                    m.matched_existing_transaction_id,
                );
                let is_better = match &best {
                    None => true,
                    Some(prev) => {
                        let prev_rank = (
                            prev.time_delta_secs,
                            u8::from(prev.admin_fee.is_some()),
                            prev.matched_existing_transaction_id,
                        );
                        rank < prev_rank
                    }
                };
                if is_better {
                    best = Some(m);
                }
            }
        }

        if let Some(matched) = best {
            consumed_existing_ids.insert(matched.matched_existing_transaction_id);
            outcomes.push(TransferReconciliationOutcome::Matched(matched));
        } else if is_bca_shopeepay_topup_leg(leg) {
            outcomes.push(TransferReconciliationOutcome::UnmatchedShopeePayTopUp {
                source_account_id: leg.account.id,
                outflow_amount: leg.amount.rescale(2),
            });
        } else {
            outcomes.push(TransferReconciliationOutcome::NotATransfer);
        }
    }

    Ok(outcomes)
}

/// Convenience wrapper for reconciling a single incoming leg against existing candidates.
pub fn reconcile_transfer_single(
    incoming: &TransferLeg,
    existing: &[TransferLeg],
) -> Result<TransferReconciliationOutcome, DomainError> {
    let mut results = reconcile_transfers_batch(std::slice::from_ref(incoming), existing)?;
    results.pop().ok_or_else(|| {
        DomainError::Internal("reconcile_transfers_batch returned empty result".to_string())
    })
}

/// Computes exact incremental balance deltas when merging an incoming leg with an already-posted
/// counterpart leg, guaranteeing zero double-counting regardless of arrival order.
///
/// - `incoming_is_source == true`: destination leg was already posted (`+transfer_amount`), so
///   source gets `-(transfer_amount + admin_fee)` and destination gets `0.00`.
/// - `incoming_is_source == false`: source leg was already posted (`-(transfer_amount + admin_fee)`),
///   so source gets `0.00` and destination gets `+transfer_amount`.
pub fn reconciled_merge_balance_deltas(
    transfer_match: &TransferMatch,
    incoming_is_source: bool,
) -> Result<ReconciledBalanceDeltas, DomainError> {
    let currency = transfer_match.transfer_amount.currency();
    let fee = transfer_match.admin_fee.unwrap_or(Money::zero(currency));
    let total_outflow = transfer_match.transfer_amount.checked_add(fee)?.rescale(2);

    let (source_delta, destination_delta) = if incoming_is_source {
        (total_outflow.checked_neg()?, Money::zero(currency))
    } else {
        (
            Money::zero(currency),
            transfer_match.transfer_amount.rescale(2),
        )
    };

    Ok(ReconciledBalanceDeltas {
        source_account_id: transfer_match.source_account_id,
        source_delta,
        destination_account_id: transfer_match.destination_account_id,
        destination_delta,
    })
}

/// Plans a SPayLater / Credit Card / Loan repayment under the Signed Ledger Balance Convention.
///
/// A repayment is a `TransactionKind::Transfer` from a funding account (e.g., Bank BCA) to a
/// liability account (`CreditCard` or `Loan`), decreasing the funding account by `amount` and
/// increasing the liability account by `+amount` (towards `0.00`) with zero expense and zero net
/// worth impact.
pub fn plan_liability_repayment(
    source: &AccountDescriptor,
    liability: &AccountDescriptor,
    amount: Money,
) -> Result<LiabilityRepaymentPlan, DomainError> {
    if source.id == liability.id {
        return Err(DomainError::Validation(
            "source and liability accounts must be distinct".to_string(),
        ));
    }
    if !liability.account_type.is_liability() {
        return Err(DomainError::Validation(
            "destination account must be a liability (credit_card or loan)".to_string(),
        ));
    }
    if source.currency != liability.currency || source.currency != amount.currency() {
        return Err(DomainError::CurrencyMismatch);
    }
    if !amount.is_positive() {
        return Err(DomainError::Validation(
            "repayment amount must be strictly positive".to_string(),
        ));
    }

    let (source_delta, counterparty_delta) =
        signed_balance_delta(TransactionKind::Transfer, amount)?;
    let liability_delta = counterparty_delta.ok_or_else(|| {
        DomainError::Internal("transfer delta missing counterparty adjustment".to_string())
    })?;

    Ok(LiabilityRepaymentPlan {
        source_account_id: source.id,
        source_delta,
        liability_account_id: liability.id,
        liability_delta,
        expense_impact: Money::zero(amount.currency()),
        net_worth_impact: Money::zero(amount.currency()),
    })
}
