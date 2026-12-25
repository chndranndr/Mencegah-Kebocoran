//! Layer 2 core ledger, 2-layer deduplication, transfer reconciliation, and rule engine.
//!
//! Allowed internal dependency: `mk-domain` only.

pub mod balance;
pub mod budget;
pub mod dedup;
pub mod fx;
pub mod period;
pub mod reconcile;
pub mod rules;
pub mod splits;

use mk_domain::{Decimal, RoundingStrategy};

pub use balance::{
    compute_asset_allocation, compute_balance_delta, compute_net_worth_idr, reverse_balance_delta,
    AssetAllocationBucket, BalanceDelta,
};
pub use budget::{calculate_budget_progress, calculate_dashboard_safe_to_spend, BudgetProgress};
pub use dedup::{
    compute_dedup_hash, deduplicate_batch, deduplicate_single, format_signed_amount_2dp,
    normalize_memo, normalize_provider_ref, plan_metadata_enrichment, DedupCandidate,
    DedupDecision, DedupMatchLayer, ExistingTransactionRecord, MetadataEnrichment,
    FUZZY_DEDUP_WINDOW_SECS,
};
pub use fx::{
    convert_from_idr, convert_to_idr, default_rate_to_idr, validate_exchange_rate,
    MAX_FX_RATE_SCALE,
};
pub use period::{clamp_day, last_day_of_month, parse_year_month, BillingPeriod};
pub use reconcile::{
    is_bca_bank_account, is_bca_to_shopeepay_topup_match, is_liability_repayment_memo,
    is_shopeepay_ewallet_account, is_shopeepay_va_memo, plan_liability_repayment,
    reconcile_transfer_single, reconcile_transfers_batch, reconciled_merge_balance_deltas,
    within_transfer_window, AccountDescriptor, LiabilityRepaymentPlan, ReconciledBalanceDeltas,
    TransferDirection, TransferLeg, TransferMatch, TransferReconciliationOutcome,
    ADMIN_FEE_CATEGORY_NAME, BCA_SHOPEEPAY_ADMIN_FEE_IDR, DATE_ONLY_TRANSFER_WINDOW_SECS,
    INTERNAL_TRANSFER_WINDOW_SECS,
};
pub use rules::{
    compile_safe_regex, match_category_rule, status_for_rule_match, validate_rule_pattern,
    validate_rule_priority, CategoryRuleEngine, RuleMatch, RuleMatchTarget, MAX_RULE_PATTERN_CHARS,
    REGEX_DFA_SIZE_LIMIT_BYTES, REGEX_SIZE_LIMIT_BYTES,
};
pub use splits::{validate_optional_splits, validate_splits};

/// Rounds `value` to exact 2 decimal places using `MidpointAwayFromZero`
/// and normalizes negative zero (`-0.00`) to `0.00`.
pub(crate) fn round_dp_2(value: Decimal) -> Decimal {
    normalize_decimal_scale(value, 2)
}

/// Rounds `value` to exact 6 decimal places using `MidpointAwayFromZero`
/// and normalizes negative zero (`-0.000000`) to `0.000000`.
pub(crate) fn round_dp_6(value: Decimal) -> Decimal {
    normalize_decimal_scale(value, 6)
}

fn normalize_decimal_scale(value: Decimal, scale: u32) -> Decimal {
    let rounded = value.round_dp_with_strategy(scale, RoundingStrategy::MidpointAwayFromZero);
    if rounded.is_zero() {
        Decimal::from_parts(0, 0, 0, false, scale)
    } else {
        let mut out = rounded;
        out.rescale(scale);
        out
    }
}
