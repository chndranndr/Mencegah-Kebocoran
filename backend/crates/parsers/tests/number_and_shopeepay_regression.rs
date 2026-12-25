use mk_domain::{DomainError, ParseOutcome, TransactionParser};
use mk_parsers::{parse_bca_decimal, parse_decimal_to_minor_units, ShopeePayNotificationParser};
use rust_decimal::dec;
use serde::Deserialize;

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[derive(Debug, Deserialize)]
struct NotificationSample {
    label: String,
    title: String,
    big_text: String,
    expected_outcome: String,
}

#[test]
fn parses_indonesian_and_international_decimals_exact() -> TestResult {
    assert_eq!(parse_bca_decimal("1.250.000,00")?, dec!(1250000.00));
    assert_eq!(parse_bca_decimal("35.000,00")?, dec!(35000.00));
    assert_eq!(parse_bca_decimal("0,50")?, dec!(0.50));
    assert_eq!(parse_bca_decimal("101.000,25")?, dec!(101000.25));
    assert_eq!(parse_bca_decimal("25.000")?, dec!(25000.00));

    assert_eq!(parse_bca_decimal("1,250,000.00")?, dec!(1250000.00));
    assert_eq!(parse_bca_decimal("35,000.00")?, dec!(35000.00));
    assert_eq!(parse_bca_decimal("0.50")?, dec!(0.50));
    assert_eq!(parse_bca_decimal("101000.00")?, dec!(101000.00));
    assert_eq!(parse_bca_decimal("1000")?, dec!(1000.00));

    assert_eq!(parse_bca_decimal("Rp 35.000,00")?, dec!(35000.00));
    assert_eq!(parse_bca_decimal("IDR 1,250,000.00")?, dec!(1250000.00));
    assert_eq!(parse_bca_decimal("-0,00")?, dec!(0.00));

    assert_eq!(parse_decimal_to_minor_units("1.250.000,00")?, 125_000_000);
    assert_eq!(parse_decimal_to_minor_units("1,250,000.00")?, 125_000_000);
    assert_eq!(parse_decimal_to_minor_units("25.000")?, 2_500_000);

    Ok(())
}

#[test]
fn rejects_invalid_decimal_strings() {
    assert!(matches!(
        parse_bca_decimal(""),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parse_bca_decimal("BUKAN_ANGKA"),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parse_bca_decimal("12.34.56,789"),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parse_bca_decimal("12..34"),
        Err(DomainError::InvalidFormat(_))
    ));
}

#[test]
fn shopeepay_notification_parser_promo_gate_regression() -> TestResult {
    let raw = include_str!("../../../../fixtures/anonymized/shopeepay/sample-notifications.json");
    let samples: Vec<NotificationSample> = serde_json::from_str(raw)?;
    let parser = ShopeePayNotificationParser;
    assert_eq!(parser.provider_key(), "shopeepay_android_notification");

    for sample in samples {
        let payload = format!("{} {}", sample.title, sample.big_text);
        let outcome = parser.parse(&payload)?;
        match sample.expected_outcome.as_str() {
            "ignored_promo" => {
                assert!(
                    matches!(outcome, ParseOutcome::IgnoredPromo { .. }),
                    "expected IgnoredPromo for {}, got {outcome:?}",
                    sample.label
                );
            }
            _ => {
                assert!(
                    matches!(outcome, ParseOutcome::NeedsReview { .. }),
                    "expected NeedsReview for {}, got {outcome:?}",
                    sample.label
                );
            }
        }
    }

    Ok(())
}
