//! Layer 2 modular provider parsers (Bank BCA & ShopeePay MVP).
//!
//! Allowed internal dependency: `mk-domain` only.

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
            return Ok(ParseOutcome::IgnoredPromo);
        }

        Ok(ParseOutcome::NeedsReview {
            reason: "ShopeePay field extraction pending Phase 2 implementation".to_string(),
        })
    }
}

/// Parses Indonesian (`1.250.000,00`) or international (`1,250,000.00`) amount strings into
/// minor units (2 decimal places) without using floating-point math.
pub fn parse_decimal_to_minor_units(raw: &str) -> Result<i64, DomainError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainError::InvalidFormat("empty amount".to_string()));
    }

    let last_dot = trimmed.rfind('.');
    let last_comma = trimmed.rfind(',');

    let (int_part, frac_part) = match (last_dot, last_comma) {
        (Some(d), Some(c)) if c > d => (&trimmed[..c], Some(&trimmed[c + 1..])),
        (Some(d), Some(c)) if d > c => (&trimmed[..d], Some(&trimmed[d + 1..])),
        (None, Some(c)) if trimmed.len() - c - 1 == 2 => (&trimmed[..c], Some(&trimmed[c + 1..])),
        (Some(d), None) if trimmed.len() - d - 1 == 2 => (&trimmed[..d], Some(&trimmed[d + 1..])),
        _ => (trimmed, None),
    };

    let digits_int: String = int_part
        .chars()
        .filter(|ch| *ch != '.' && *ch != ',')
        .collect();
    let major: i64 = digits_int
        .parse()
        .map_err(|_| DomainError::InvalidFormat(format!("invalid integer part: {raw}")))?;

    let minor: i64 = match frac_part {
        None => 0,
        Some(f) if f.len() == 2 && f.chars().all(|ch| ch.is_ascii_digit()) => f
            .parse()
            .map_err(|_| DomainError::InvalidFormat(format!("invalid fraction part: {raw}")))?,
        Some(_) => {
            return Err(DomainError::InvalidFormat(format!(
                "expected 2 decimal digits: {raw}"
            )));
        }
    };

    major
        .checked_mul(100)
        .and_then(|v| v.checked_add(minor))
        .ok_or(DomainError::ArithmeticOverflow)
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
        assert_eq!(promo, Ok(ParseOutcome::IgnoredPromo));
    }
}
