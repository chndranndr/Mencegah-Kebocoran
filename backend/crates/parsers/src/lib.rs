//! Layer 2 modular provider parsers (Bank BCA & ShopeePay MVP).
//!
//! Allowed internal dependency: `mk-domain` only.

mod bca_common;
mod bca_csv;
mod bca_pdf;
mod decimal;

pub use bca_common::BcaStatementParser;
pub use bca_pdf::reparse_pdf_row;
pub use decimal::{parse_bca_decimal, parse_decimal_to_minor_units};

use mk_domain::{DomainError, ParseOutcome, TransactionParser};

/// Explicit transactional keywords required before parsing Shopee/ShopeePay notifications.
pub const SHOPEEPAY_TRANSACTION_ALLOWLIST: &[&str] = &[
    "pembayaran berhasil",
    "isi saldo",
    "transfer berhasil",
    "pengembalian dana",
    "cashback",
];

/// Placeholder parser for ShopeePay Android notifications (Phase 2).
///
/// Currently enforces promo rejection; full field extraction is implemented in Phase 2.
pub struct ShopeePayNotificationParser;

impl TransactionParser for ShopeePayNotificationParser {
    fn provider_key(&self) -> &'static str {
        "shopeepay_android_notification"
    }

    fn parse(&self, raw_payload: &str) -> Result<ParseOutcome, DomainError> {
        let lower = raw_payload.to_lowercase();
        let is_transactional = SHOPEEPAY_TRANSACTION_ALLOWLIST
            .iter()
            .any(|keyword| lower.contains(keyword));
        if !is_transactional {
            return Ok(ParseOutcome::IgnoredPromo {
                reason: "non-transactional notification".to_string(),
            });
        }

        Ok(ParseOutcome::NeedsReview {
            reason: "ShopeePay field extraction pending Phase 2 implementation".to_string(),
            raw_excerpt: raw_payload.chars().take(160).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_indonesian_and_international_bca_formats() {
        assert_eq!(
            parse_decimal_to_minor_units("1.250.000,00"),
            Ok(125_000_000)
        );
        assert_eq!(
            parse_decimal_to_minor_units("1,250,000.00"),
            Ok(125_000_000)
        );
        assert_eq!(parse_decimal_to_minor_units("25.000"), Ok(2_500_000));
    }

    #[test]
    fn shopeepay_parser_rejects_marketing_promos() {
        let parser = ShopeePayNotificationParser;
        let outcome = parser.parse("Flash Sale 12.12! Voucher Cashback menanti kamu hari ini!");
        assert!(matches!(outcome, Ok(ParseOutcome::NeedsReview { .. })));

        let promo = parser.parse("Gratis ongkir Rp0 khusus hari ini! Belanja sekarang!");
        assert!(matches!(promo, Ok(ParseOutcome::IgnoredPromo { .. })));
    }
}
