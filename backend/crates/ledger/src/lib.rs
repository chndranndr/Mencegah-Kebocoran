//! Layer 2 core ledger, 2-layer deduplication, transfer reconciliation, and rule engine.
//!
//! Allowed internal dependency: `mk-domain` only.

use mk_domain::{Currency, Money};

/// Maximum time window (`±30 minutes`) for pairing internal BCA <-> ShopeePay transfers (PRD 3.3).
pub const INTERNAL_TRANSFER_WINDOW_SECS: i64 = 30 * 60;

/// Standard BCA -> ShopeePay VA admin fee (Rp1.000 = 100_000 minor units).
pub const BCA_SHOPEEPAY_ADMIN_FEE_MINOR: i64 = 100_000;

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
    if delta_secs.abs() > INTERNAL_TRANSFER_WINDOW_SECS {
        return None;
    }

    let fee_diff = bca_outflow.minor_units() - shopeepay_inflow.minor_units();
    if fee_diff == 0 || fee_diff == BCA_SHOPEEPAY_ADMIN_FEE_MINOR {
        Some(Money::from_minor_units(fee_diff, Currency::Idr))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_exact_and_admin_fee_topup_within_30_minutes() {
        let out_exact = Money::from_minor_units(10_000_000, Currency::Idr);
        let in_exact = Money::from_minor_units(10_000_000, Currency::Idr);
        assert_eq!(
            is_bca_to_shopeepay_topup_match(out_exact, in_exact, 120),
            Some(Money::from_minor_units(0, Currency::Idr))
        );

        let out_with_fee = Money::from_minor_units(10_100_000, Currency::Idr);
        assert_eq!(
            is_bca_to_shopeepay_topup_match(out_with_fee, in_exact, -600),
            Some(Money::from_minor_units(
                BCA_SHOPEEPAY_ADMIN_FEE_MINOR,
                Currency::Idr
            ))
        );

        assert_eq!(
            is_bca_to_shopeepay_topup_match(out_exact, in_exact, INTERNAL_TRANSFER_WINDOW_SECS + 1),
            None
        );
    }
}
