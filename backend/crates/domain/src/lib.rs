//! Layer 1 core domain models and traits for Mencegah Kebocoran.
//!
//! This crate intentionally has zero I/O, HTTP, or database dependencies.

pub mod entities;
pub mod enums;
pub mod error;
pub mod money;
pub mod parser;

pub use entities::*;
pub use enums::*;
pub use error::DomainError;
pub use money::*;
pub use parser::*;
pub use rust_decimal::serde::{str as decimal_str, str_option as decimal_str_option};
pub use rust_decimal::{Decimal, RoundingStrategy};

/// Explicit Android package allowlist enforced prior to reading notification extras (FR-08).
pub const ANDROID_PACKAGE_ALLOWLIST: &[&str] = &[
    "com.bca.mybca.omni.android",
    "com.bca",
    "com.shopeepay.id",
    "com.shopee.id",
];

/// Returns `true` if `package_name` is explicitly permitted by [`ANDROID_PACKAGE_ALLOWLIST`].
pub fn is_allowed_android_package(package_name: &str) -> bool {
    ANDROID_PACKAGE_ALLOWLIST.contains(&package_name)
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use chrono::{NaiveDate, TimeZone, Utc};
    use rust_decimal::dec;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn money_arithmetic_currency_and_overflow_checks() -> Result<(), Box<dyn std::error::Error>> {
        let a = Money::from_minor_units(15_000_000, Currency::Idr);
        let b = Money::from_minor_units(100_000, Currency::Idr);
        assert_eq!(
            a.checked_add(b)?,
            Money::from_minor_units(15_100_000, Currency::Idr)
        );
        assert_eq!(
            a.checked_sub(b)?,
            Money::from_minor_units(14_900_000, Currency::Idr)
        );

        let usd = Money::from_minor_units(1_000, Currency::Usd);
        assert_eq!(a.checked_add(usd), Err(DomainError::CurrencyMismatch));
        assert_eq!(a.checked_sub(usd), Err(DomainError::CurrencyMismatch));

        let multiplied = Money::idr(dec!(100.50)).checked_mul(dec!(3))?;
        assert_eq!(multiplied.amount(), dec!(301.50));

        let divided = Money::idr(dec!(100.00)).checked_div(dec!(4))?;
        assert_eq!(divided.amount(), dec!(25.00));
        assert!(matches!(
            Money::idr(dec!(100.00)).checked_div(Decimal::ZERO),
            Err(DomainError::Validation(_))
        ));

        let max = Money::idr(Decimal::MAX);
        assert_eq!(
            max.checked_add(Money::idr(dec!(1))),
            Err(DomainError::Overflow)
        );
        assert_eq!(max.checked_mul(dec!(2)), Err(DomainError::Overflow));

        let neg_zero = Money::zero(Currency::Idr).checked_neg()?;
        assert!(neg_zero.is_zero());
        assert!(!neg_zero.is_negative());
        assert!(!neg_zero.is_positive());
        assert_eq!(neg_zero.amount().to_string(), "0.00");

        let neg_val = Money::idr(dec!(125.50)).checked_neg()?;
        assert!(neg_val.is_negative());
        assert!(!neg_val.is_positive());
        assert_eq!(neg_val.abs(), Money::idr(dec!(125.50)));

        assert_eq!(
            Money::idr(dec!(100)).rescale(2).amount().to_string(),
            "100.00"
        );
        assert_eq!(
            Money::idr(dec!(100.125)).rescale(2).amount().to_string(),
            "100.13"
        );
        assert_eq!(
            Money::idr(dec!(-100.125)).rescale(2).amount().to_string(),
            "-100.13"
        );

        Ok(())
    }

    #[test]
    fn money_convert_to_idr_and_validation() -> Result<(), Box<dyn std::error::Error>> {
        let usd = Money::new(dec!(10.50), Currency::Usd);
        let idr = usd.convert_to_idr(dec!(16000.123456))?;
        assert_eq!(idr.currency(), Currency::Idr);
        assert_eq!(idr.amount().to_string(), "168001.30");

        let already_idr = Money::idr(dec!(50000));
        let unchanged = already_idr.convert_to_idr(dec!(1))?;
        assert_eq!(unchanged.amount().to_string(), "50000.00");

        assert!(matches!(
            usd.convert_to_idr(Decimal::ZERO),
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            usd.convert_to_idr(dec!(-15000)),
            Err(DomainError::Validation(_))
        ));

        Ok(())
    }

    #[test]
    fn money_and_entity_serde_enforce_strict_decimal_strings(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let m = Money::new(dec!(1250000), Currency::Idr);
        let json = serde_json::to_string(&m)?;
        assert_eq!(json, r#"{"amount":"1250000.00","currency":"IDR"}"#);

        let parsed: Money = serde_json::from_str(&json)?;
        assert_eq!(parsed.amount().to_string(), "1250000.00");
        assert_eq!(parsed.currency(), Currency::Idr);

        // Accepts 0, 1, or 2 decimal places in string form and rescales to 2 dp.
        let int_str: Money = serde_json::from_str(r#"{"amount":"500","currency":"IDR"}"#)?;
        assert_eq!(int_str.amount().to_string(), "500.00");

        let one_dp: Money = serde_json::from_str(r#"{"amount":"500.5","currency":"IDR"}"#)?;
        assert_eq!(one_dp.amount().to_string(), "500.50");

        let neg_zero: Money = serde_json::from_str(r#"{"amount":"-0.00","currency":"IDR"}"#)?;
        assert_eq!(neg_zero.amount().to_string(), "0.00");

        // Rejects raw JSON numbers (integer or decimal).
        assert!(
            serde_json::from_str::<Money>(r#"{"amount":1250000.00,"currency":"IDR"}"#).is_err()
        );
        assert!(serde_json::from_str::<Money>(r#"{"amount":1250000,"currency":"IDR"}"#).is_err());

        // Rejects excessive fractional scale (> 2 dp) and non-numeric strings.
        assert!(serde_json::from_str::<Money>(r#"{"amount":"100.125","currency":"IDR"}"#).is_err());
        assert!(serde_json::from_str::<Money>(r#"{"amount":"abc","currency":"IDR"}"#).is_err());

        // FX rate exact 6 decimal places serialization & validation.
        let now = Utc
            .with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
            .single()
            .ok_or("invalid timestamp")?;
        let rate = ExchangeRate {
            currency: Currency::Usd,
            rate_to_idr: dec!(16000),
            updated_at: now,
        };
        let rate_json = serde_json::to_string(&rate)?;
        assert!(rate_json.contains(r#""rate_to_idr":"16000.000000""#));

        let parsed_rate: ExchangeRate = serde_json::from_str(&rate_json)?;
        assert_eq!(parsed_rate.rate_to_idr.to_string(), "16000.000000");

        // Reject raw JSON number and > 6 dp scale on FX rates.
        assert!(serde_json::from_str::<ExchangeRate>(
            r#"{"currency":"USD","rate_to_idr":16000.0,"updated_at":"2026-12-01T00:00:00Z"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ExchangeRate>(
            r#"{"currency":"USD","rate_to_idr":"16000.1234567","updated_at":"2026-12-01T00:00:00Z"}"#
        )
        .is_err());

        // Entity serialization emits exact 2-dp strings for Account, AssetSnapshot, Transaction.
        let acc = Account {
            id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            group_id: None,
            name: "BCA Tahapan".to_string(),
            account_type: AccountType::Bank,
            currency: Currency::Idr,
            balance: dec!(4899000),
            institution: Some("BCA".to_string()),
            created_at: now,
            updated_at: now,
        };
        let acc_json = serde_json::to_string(&acc)?;
        assert!(acc_json.contains(r#""balance":"4899000.00""#));
        assert_eq!(acc.balance_money(), Money::idr(dec!(4899000)));

        let snap = AssetSnapshot {
            id: Uuid::new_v4(),
            user_id: acc.user_id,
            account_id: acc.id,
            snapshot_date: NaiveDate::from_ymd_opt(2026, 12, 1).ok_or("invalid date")?,
            balance: dec!(-100000),
            currency: Currency::Idr,
            idr_balance: dec!(-100000),
            created_at: now,
        };
        let snap_json = serde_json::to_string(&snap)?;
        assert!(snap_json.contains(r#""balance":"-100000.00""#));
        assert!(snap_json.contains(r#""idr_balance":"-100000.00""#));

        Ok(())
    }

    #[test]
    fn optional_money_decimal_serde_roundtrip_and_rejection(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc
            .with_ymd_and_hms(2026, 12, 1, 8, 30, 0)
            .single()
            .ok_or("invalid timestamp")?;
        let tx = ParsedTransaction {
            occurred_at: now,
            posted_at: None,
            timestamp_precision: TimestampPrecision::ExactTimestamp,
            amount: Money::idr(dec!(101000)),
            kind: TransactionKind::Expense,
            merchant: Some("ShopeePay VA".to_string()),
            memo: "TRSF E-BANKING DB 122081234567890".to_string(),
            provider_ref: Some("REF-001".to_string()),
            balance_after: Some(dec!(4899000)),
            is_shopeepay_va: true,
            source: IngestionSource::StatementCsv,
        };
        let tx_json = serde_json::to_string(&tx)?;
        assert!(tx_json.contains(r#""balance_after":"4899000.00""#));
        let roundtrip: ParsedTransaction = serde_json::from_str(&tx_json)?;
        assert_eq!(roundtrip, tx);

        // Omitted optional decimal fields default to None.
        let omitted: StatementParseResult =
            serde_json::from_str(r#"{"format":"bca_csv","rows":[]}"#)?;
        assert_eq!(omitted.opening_balance, None);
        assert_eq!(omitted.closing_balance, None);

        // Explicit null deserializes to None.
        let explicit_null: StatementParseResult = serde_json::from_str(
            r#"{"format":"bca_csv","opening_balance":null,"closing_balance":"5000000.00","rows":[]}"#,
        )?;
        assert_eq!(explicit_null.opening_balance, None);
        assert_eq!(explicit_null.closing_balance, Some(dec!(5000000.00)));

        // Raw JSON number on optional decimal is rejected.
        assert!(serde_json::from_str::<StatementParseResult>(
            r#"{"format":"bca_csv","opening_balance":5000000.00,"rows":[]}"#
        )
        .is_err());

        Ok(())
    }

    #[test]
    fn all_domain_enums_roundtrip_str_and_json() -> Result<(), Box<dyn std::error::Error>> {
        for currency in Currency::all() {
            assert_eq!(Currency::from_str(currency.as_str())?, *currency);
            let encoded = serde_json::to_string(currency)?;
            assert_eq!(encoded, format!(r#""{}""#, currency.as_str()));
            let decoded: Currency = serde_json::from_str(&encoded)?;
            assert_eq!(decoded, *currency);
        }
        assert_eq!(Currency::from_str(" usd ")?, Currency::Usd);
        assert!(Currency::from_str("EUR").is_err());

        let account_types = [
            (AccountType::Cash, false),
            (AccountType::Bank, false),
            (AccountType::Ewallet, false),
            (AccountType::CreditCard, true),
            (AccountType::Investment, false),
            (AccountType::Loan, true),
        ];
        for (ty, expected_liability) in account_types {
            assert_eq!(ty.is_liability(), expected_liability);
            assert_eq!(AccountType::from_str(ty.as_str())?, ty);
            let encoded = serde_json::to_string(&ty)?;
            assert_eq!(serde_json::from_str::<AccountType>(&encoded)?, ty);
        }

        for kind in [
            TransactionKind::Income,
            TransactionKind::Expense,
            TransactionKind::Transfer,
        ] {
            assert_eq!(TransactionKind::from_str(kind.as_str())?, kind);
            let encoded = serde_json::to_string(&kind)?;
            assert_eq!(serde_json::from_str::<TransactionKind>(&encoded)?, kind);
        }

        for dir in [CategoryDirection::Income, CategoryDirection::Expense] {
            assert_eq!(CategoryDirection::from_str(dir.as_str())?, dir);
            let encoded = serde_json::to_string(&dir)?;
            assert_eq!(serde_json::from_str::<CategoryDirection>(&encoded)?, dir);
        }

        for src in [
            IngestionSource::Manual,
            IngestionSource::ReceiptOcr,
            IngestionSource::StatementCsv,
            IngestionSource::StatementPdf,
            IngestionSource::AndroidNotification,
            IngestionSource::EmailImap,
        ] {
            assert_eq!(IngestionSource::from_str(src.as_str())?, src);
            let encoded = serde_json::to_string(&src)?;
            assert_eq!(serde_json::from_str::<IngestionSource>(&encoded)?, src);
        }

        for status in [
            IngestionStatus::Pending,
            IngestionStatus::Parsed,
            IngestionStatus::NeedsReview,
            IngestionStatus::IgnoredPromo,
        ] {
            assert_eq!(IngestionStatus::from_str(status.as_str())?, status);
            let encoded = serde_json::to_string(&status)?;
            assert_eq!(serde_json::from_str::<IngestionStatus>(&encoded)?, status);
        }
        assert_eq!(IngestionStatus::default(), IngestionStatus::Pending);

        for recon in [
            ReconciliationStatus::Unreconciled,
            ReconciliationStatus::Reconciled,
            ReconciliationStatus::NeedsReview,
        ] {
            assert_eq!(ReconciliationStatus::from_str(recon.as_str())?, recon);
            let encoded = serde_json::to_string(&recon)?;
            assert_eq!(
                serde_json::from_str::<ReconciliationStatus>(&encoded)?,
                recon
            );
        }
        assert_eq!(
            ReconciliationStatus::default(),
            ReconciliationStatus::Unreconciled
        );

        let preview_cases = [
            (PreviewRowStatus::Baru, "Baru"),
            (PreviewRowStatus::Duplikat, "Duplikat"),
            (PreviewRowStatus::TransferTerdeteksi, "Transfer Terdeteksi"),
            (PreviewRowStatus::PerluReview, "Perlu Review"),
        ];
        for (status, expected) in preview_cases {
            assert_eq!(status.as_str(), expected);
            assert_eq!(PreviewRowStatus::from_str(expected)?, status);
            let encoded = serde_json::to_string(&status)?;
            assert_eq!(encoded, format!(r#""{expected}""#));
            assert_eq!(serde_json::from_str::<PreviewRowStatus>(&encoded)?, status);
        }

        for precision in [
            TimestampPrecision::ExactTimestamp,
            TimestampPrecision::DateOnly,
        ] {
            assert_eq!(TimestampPrecision::from_str(precision.as_str())?, precision);
            let encoded = serde_json::to_string(&precision)?;
            assert_eq!(
                serde_json::from_str::<TimestampPrecision>(&encoded)?,
                precision
            );
        }

        for match_type in [RuleMatchType::Keyword, RuleMatchType::Regex] {
            assert_eq!(RuleMatchType::from_str(match_type.as_str())?, match_type);
            let encoded = serde_json::to_string(&match_type)?;
            assert_eq!(serde_json::from_str::<RuleMatchType>(&encoded)?, match_type);
        }

        for field in [
            RuleTargetField::Merchant,
            RuleTargetField::Memo,
            RuleTargetField::Any,
        ] {
            assert_eq!(RuleTargetField::from_str(field.as_str())?, field);
            let encoded = serde_json::to_string(&field)?;
            assert_eq!(serde_json::from_str::<RuleTargetField>(&encoded)?, field);
        }
        assert_eq!(RuleTargetField::default(), RuleTargetField::Any);

        Ok(())
    }

    #[test]
    fn signed_ledger_balance_convention_and_net_worth() -> Result<(), Box<dyn std::error::Error>> {
        // Start: BCA = 500_000.00, SPayLater (credit_card) = 0.00 -> net_worth = 500_000.00.
        let mut bca = Money::idr(dec!(500000.00));
        let mut spaylater = Money::zero(Currency::Idr);

        // 1. Purchase Rp100.000 using SPayLater (expense -> -100_000.00).
        let (expense_delta, counterparty_delta) =
            signed_balance_delta(TransactionKind::Expense, Money::idr(dec!(100000.00)))?;
        assert_eq!(counterparty_delta, None);
        spaylater = spaylater.checked_add(expense_delta)?;
        assert_eq!(spaylater.amount(), dec!(-100000.00));

        let net_worth_before_repayment = net_worth_idr([bca, spaylater])?;
        assert_eq!(net_worth_before_repayment.amount().to_string(), "400000.00");

        // 2. Repay Rp100.000 via Transfer from BCA -> SPayLater.
        let (src_delta, dst_delta) =
            signed_balance_delta(TransactionKind::Transfer, Money::idr(dec!(100000.00)))?;
        let Some(dst_delta) = dst_delta else {
            return Err("expected counterparty delta for transfer".into());
        };
        bca = bca.checked_add(src_delta)?;
        spaylater = spaylater.checked_add(dst_delta)?;
        assert_eq!(bca.amount(), dec!(400000.00));
        assert_eq!(spaylater.amount(), dec!(0.00));

        // Net worth remains identical before and after liability repayment.
        let net_worth_after_repayment = net_worth_idr([bca, spaylater])?;
        assert_eq!(net_worth_after_repayment, net_worth_before_repayment);

        // Income increases balance.
        let (inc_delta, inc_counterparty) =
            signed_balance_delta(TransactionKind::Income, Money::idr(dec!(50000.00)))?;
        assert_eq!(inc_counterparty, None);
        assert_eq!(inc_delta.amount(), dec!(50000.00));

        // Zero and negative amounts are rejected.
        assert!(matches!(
            signed_balance_delta(TransactionKind::Expense, Money::zero(Currency::Idr)),
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            signed_balance_delta(TransactionKind::Income, Money::idr(dec!(-1.00))),
            Err(DomainError::Validation(_))
        ));

        // Non-IDR balance in net_worth_idr returns CurrencyMismatch.
        assert_eq!(
            net_worth_idr([Money::new(dec!(10.00), Currency::Usd)]),
            Err(DomainError::CurrencyMismatch)
        );

        Ok(())
    }

    #[test]
    fn android_allowlist_and_closing_day_validation() {
        assert_eq!(ANDROID_PACKAGE_ALLOWLIST.len(), 4);
        assert!(is_allowed_android_package("com.bca.mybca.omni.android"));
        assert!(is_allowed_android_package("com.bca"));
        assert!(is_allowed_android_package("com.shopeepay.id"));
        assert!(is_allowed_android_package("com.shopee.id"));

        assert!(!is_allowed_android_package("com.bca.evil"));
        assert!(!is_allowed_android_package("com.whatsapp"));
        assert!(!is_allowed_android_package(""));

        assert_eq!(validate_closing_day(1), Ok(1));
        assert_eq!(validate_closing_day(25), Ok(25));
        assert_eq!(validate_closing_day(31), Ok(31));
        assert!(matches!(
            validate_closing_day(0),
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            validate_closing_day(32),
            Err(DomainError::Validation(_))
        ));
    }

    #[test]
    fn entities_roundtrip_and_money_helpers_work() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc
            .with_ymd_and_hms(2026, 12, 1, 9, 0, 0)
            .single()
            .ok_or("invalid timestamp")?;
        let user_id = Uuid::new_v4();
        let account_id = Uuid::new_v4();
        let category_id = Uuid::new_v4();
        let tx_id = Uuid::new_v4();

        let user = User {
            id: user_id,
            email: "user@example.com".to_string(),
            default_currency: Currency::Idr,
            closing_day: 25,
            created_at: now,
            updated_at: now,
        };
        let user_json = serde_json::to_string(&user)?;
        assert!(!user_json.contains("password"));
        assert_eq!(serde_json::from_str::<User>(&user_json)?, user);

        let group = AccountGroup {
            id: Uuid::new_v4(),
            user_id,
            name: "Personal".to_string(),
            created_at: now,
        };
        assert_eq!(
            serde_json::from_str::<AccountGroup>(&serde_json::to_string(&group)?)?,
            group
        );

        let category = Category {
            id: category_id,
            user_id,
            parent_id: None,
            name: "Biaya Admin Bank".to_string(),
            direction: CategoryDirection::Expense,
            created_at: now,
        };
        assert_eq!(
            serde_json::from_str::<Category>(&serde_json::to_string(&category)?)?,
            category
        );

        let rule = CategoryRule {
            id: Uuid::new_v4(),
            user_id,
            category_id,
            priority: 10,
            match_type: RuleMatchType::Keyword,
            pattern: "shopeepay".to_string(),
            field: RuleTargetField::Any,
            is_active: true,
            created_at: now,
        };
        assert_eq!(
            serde_json::from_str::<CategoryRule>(&serde_json::to_string(&rule)?)?,
            rule
        );

        let budget = Budget {
            id: Uuid::new_v4(),
            user_id,
            category_id: Some(category_id),
            amount_limit: dec!(3000000),
            currency: Currency::Idr,
            created_at: now,
            updated_at: now,
        };
        let budget_json = serde_json::to_string(&budget)?;
        assert!(budget_json.contains(r#""amount_limit":"3000000.00""#));
        assert_eq!(serde_json::from_str::<Budget>(&budget_json)?, budget);

        let event = RawIngestionEvent {
            id: Uuid::new_v4(),
            user_id,
            account_id: Some(account_id),
            provider_key: "bca_statement_csv".to_string(),
            source: IngestionSource::StatementCsv,
            payload_hash: "abc123".to_string(),
            raw_payload: "01/12,TRSF,0000,101.000,00,DB,4.899.000,00".to_string(),
            parse_status: IngestionStatus::Parsed,
            parse_error: None,
            reparse_count: 0,
            created_at: now,
            updated_at: now,
        };
        assert_eq!(
            serde_json::from_str::<RawIngestionEvent>(&serde_json::to_string(&event)?)?,
            event
        );

        let tx = Transaction {
            id: tx_id,
            user_id,
            account_id,
            counterparty_account_id: None,
            category_id: Some(category_id),
            kind: TransactionKind::Expense,
            amount: dec!(100.125),
            currency: Currency::Usd,
            idr_amount: dec!(1602000),
            occurred_at: now,
            posted_at: Some(now),
            merchant: Some("Coffee".to_string()),
            memo: "Latte".to_string(),
            provider_ref: Some("REF-1".to_string()),
            dedup_hash: Some("hash-1".to_string()),
            reconciliation_status: ReconciliationStatus::Unreconciled,
            source_event_id: Some(event.id),
            created_at: now,
            updated_at: now,
        };
        assert_eq!(tx.amount_money(), Money::new(dec!(100.125), Currency::Usd));
        assert_eq!(tx.idr_money(), Money::idr(dec!(1602000)));
        let tx_json = serde_json::to_string(&tx)?;
        assert!(tx_json.contains(r#""amount":"100.13""#));
        assert!(tx_json.contains(r#""idr_amount":"1602000.00""#));

        let split = TransactionSplit {
            id: Uuid::new_v4(),
            transaction_id: tx_id,
            category_id,
            amount: dec!(50000),
            memo: Some("Half".to_string()),
            created_at: now,
        };
        let split_json = serde_json::to_string(&split)?;
        assert!(split_json.contains(r#""amount":"50000.00""#));
        assert_eq!(
            serde_json::from_str::<TransactionSplit>(&split_json)?,
            split
        );

        let split_input = SplitInput {
            category_id,
            amount: dec!(50000),
            memo: None,
        };
        let split_input_json = serde_json::to_string(&split_input)?;
        assert!(split_input_json.contains(r#""amount":"50000.00""#));
        assert_eq!(
            serde_json::from_str::<SplitInput>(&split_input_json)?,
            split_input
        );

        // Verify negative zero normalization for FX rate strings.
        let neg_zero_rate: ExchangeRate = serde_json::from_str(
            r#"{"currency":"USD","rate_to_idr":"-0.000000","updated_at":"2026-12-01T09:00:00Z"}"#,
        )?;
        assert_eq!(neg_zero_rate.rate_to_idr.to_string(), "0.000000");

        // Verify parser trait paths are accessible both flat and via `parser::`.
        fn _assert_parser_traits(
            _tx_parser: &dyn crate::parser::TransactionParser,
            _stmt_parser: &dyn crate::parser::StatementParser,
        ) {
        }

        // Verify ParseStatus alias matches IngestionStatus.
        let alias_status: ParseStatus = IngestionStatus::NeedsReview;
        assert_eq!(alias_status, ParseStatus::NeedsReview);
        assert_eq!(serde_json::to_string(&alias_status)?, r#""needs_review""#);

        Ok(())
    }

    #[test]
    fn strict_decimal_deserialization_rejects_all_adversarial_bypass_inputs(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let rejected_money_inputs = [
            // >28-digit underflow / silent rounding bypasses
            "0.00000000000000000000000000001",
            "100.0000000000000000000000000001",
            // 96-bit precision overflow with 2 fractional digits
            "1000000000000000000000000000.01",
            "1000000000000000000000000000.99",
            "79228162514264337593543950335.49",
            // Scale-enforcement overflow (cannot reach exact 2 dp)
            "79228162514264337593543950335",
            "1000000000000000000000000000",
            // Scientific notation
            "1e5",
            "1E-2",
            "1.234e1",
            // Rust underscore digit separators
            "100_000.00",
            "1__0.50",
            "100_.00",
            "100._00",
            // Bare dots and leading '+'
            ".5",
            "5.",
            "+100.00",
            // Excessive fractional digits even when trailing zeros
            "100.000",
            "-0.000",
            "100.00000000000000000000000000000",
            // Whitespace / empty / malformed
            "",
            "-",
            " 100.00",
            "100.00 ",
            "1.2.3",
        ];

        for raw in rejected_money_inputs {
            let payload = format!(r#"{{"amount":"{raw}","currency":"IDR"}}"#);
            assert!(
                serde_json::from_str::<Money>(&payload).is_err(),
                "expected Money deserialization to reject input: {raw}"
            );

            let opt_payload =
                format!(r#"{{"format":"bca_csv","opening_balance":"{raw}","rows":[]}}"#);
            assert!(
                serde_json::from_str::<StatementParseResult>(&opt_payload).is_err(),
                "expected optional decimal deserialization to reject input: {raw}"
            );
        }

        let rejected_fx_inputs = [
            "1.0000000",
            "1e4",
            "1E-6",
            "16_000.00",
            "1.00000000000000000000000000001",
            "0.00000000000000000000000000001",
            "792281625142643375935439",
            "+16000.00",
            ".5",
            "5.",
        ];

        for raw in rejected_fx_inputs {
            let payload = format!(
                r#"{{"currency":"USD","rate_to_idr":"{raw}","updated_at":"2026-12-01T00:00:00Z"}}"#
            );
            assert!(
                serde_json::from_str::<ExchangeRate>(&payload).is_err(),
                "expected ExchangeRate deserialization to reject input: {raw}"
            );
        }

        // Exact max representable 2-dp money value succeeds with exact scale 2.
        let max_2dp: Money = serde_json::from_str(
            r#"{"amount":"792281625142643375935439503.35","currency":"IDR"}"#,
        )?;
        assert_eq!(max_2dp.amount().scale(), 2);
        assert_eq!(
            max_2dp.amount().to_string(),
            "792281625142643375935439503.35"
        );

        // Negative zeros normalize cleanly to positive zero at exact required scale.
        for zero_raw in ["-0", "-0.0", "-0.00", "0", "0.0", "0.00"] {
            let parsed: Money =
                serde_json::from_str(&format!(r#"{{"amount":"{zero_raw}","currency":"IDR"}}"#))?;
            assert_eq!(parsed.amount().to_string(), "0.00");
            assert!(!parsed.amount().is_sign_negative());
        }

        Ok(())
    }

    #[test]
    fn serialization_guarantees_exact_scale_and_display_normalizes_neg_zero(
    ) -> Result<(), Box<dyn std::error::Error>> {
        // Huge values serialize with exact 2 dp for Money.
        let max_money_json = serde_json::to_string(&Money::idr(Decimal::MAX))?;
        assert_eq!(
            max_money_json,
            r#"{"amount":"79228162514264337593543950335.00","currency":"IDR"}"#
        );

        let min_money_json = serde_json::to_string(&Money::idr(Decimal::MIN))?;
        assert_eq!(
            min_money_json,
            r#"{"amount":"-79228162514264337593543950335.00","currency":"IDR"}"#
        );

        let e27_json = serde_json::to_string(&Money::idr(dec!(1000000000000000000000000000)))?;
        assert_eq!(
            e27_json,
            r#"{"amount":"1000000000000000000000000000.00","currency":"IDR"}"#
        );

        // Huge values serialize with exact 6 dp for ExchangeRate.
        let now = Utc
            .with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
            .single()
            .ok_or("invalid timestamp")?;
        let huge_fx_scale5 = ExchangeRate {
            currency: Currency::Usd,
            rate_to_idr: dec!(792281625142643375935439),
            updated_at: now,
        };
        let huge_fx_json = serde_json::to_string(&huge_fx_scale5)?;
        assert!(huge_fx_json.contains(r#""rate_to_idr":"792281625142643375935439.000000""#));

        let max_fx = ExchangeRate {
            currency: Currency::Usd,
            rate_to_idr: Decimal::MAX,
            updated_at: now,
        };
        let max_fx_json = serde_json::to_string(&max_fx)?;
        assert!(max_fx_json.contains(r#""rate_to_idr":"79228162514264337593543950335.000000""#));

        // Manually constructed negative zero normalizes to positive zero in Display & JSON.
        let mut raw_neg_zero = dec!(0.00);
        raw_neg_zero.set_sign_negative(true);
        let money_neg_zero = Money::idr(raw_neg_zero);
        assert_eq!(money_neg_zero.to_string(), "IDR 0.00");
        assert_eq!(
            serde_json::to_string(&money_neg_zero)?,
            r#"{"amount":"0.00","currency":"IDR"}"#
        );

        Ok(())
    }

    #[test]
    fn money_checked_add_and_sub_reject_silent_scale_reduction(
    ) -> Result<(), Box<dyn std::error::Error>> {
        // Adding 0.01 to Decimal::MAX must fail with Overflow instead of silently dropping 0.01.
        assert_eq!(
            Money::idr(Decimal::MAX).checked_add(Money::idr(dec!(0.01))),
            Err(DomainError::Overflow)
        );
        // Subtracting 0.01 from Decimal::MIN must fail with Overflow instead of silently dropping it.
        assert_eq!(
            Money::idr(Decimal::MIN).checked_sub(Money::idr(dec!(0.01))),
            Err(DomainError::Overflow)
        );
        // Adding 0.01 to max_2dp must fail with Overflow instead of rounding +0.01 into +0.05.
        let max_2dp = Decimal::from_parts(u32::MAX, u32::MAX, u32::MAX, false, 2);
        assert_eq!(
            Money::idr(max_2dp).checked_add(Money::idr(dec!(0.01))),
            Err(DomainError::Overflow)
        );
        // Subtracting 0.01 from min_2dp must also fail with Overflow.
        let min_2dp = Decimal::from_parts(u32::MAX, u32::MAX, u32::MAX, true, 2);
        assert_eq!(
            Money::idr(min_2dp).checked_sub(Money::idr(dec!(0.01))),
            Err(DomainError::Overflow)
        );

        // Exact boundary operations that do not lose precision continue to succeed.
        let near_max = Money::idr(max_2dp).checked_sub(Money::idr(dec!(0.01)))?;
        assert_eq!(
            near_max.amount().to_string(),
            "792281625142643375935439503.34"
        );
        let restored = near_max.checked_add(Money::idr(dec!(0.01)))?;
        assert_eq!(restored.amount(), max_2dp);

        let mixed_scale = Money::idr(dec!(1.5)).checked_add(Money::idr(dec!(0.25)))?;
        assert_eq!(mixed_scale.amount().to_string(), "1.75");

        let cancels_to_zero = Money::idr(dec!(0.10)).checked_sub(Money::idr(dec!(0.10)))?;
        assert_eq!(cancels_to_zero.amount().to_string(), "0.00");
        assert!(!cancels_to_zero.amount().is_sign_negative());

        Ok(())
    }

    #[test]
    fn strict_decimal_deserialization_rejects_leading_zeros_and_unbounded_inputs(
    ) -> Result<(), Box<dyn std::error::Error>> {
        // Unbounded leading-zero and huge integer strings must be rejected in O(1) without stack
        // overflow or aborting inside Decimal::from_str_exact.
        let unbounded_zeros_money = format!("{}.00", "0".repeat(100_000));
        let unbounded_nines_money = format!("{}.00", "9".repeat(100_000));
        let unbounded_zeros_int = "0".repeat(100_000);
        let unbounded_nines_int = "9".repeat(100_000);
        let thirty_digits_int = format!("1{}", "0".repeat(29));
        let unbounded_zeros_fx = format!("{}.000000", "0".repeat(100_000));
        let unbounded_nines_fx = format!("{}.000000", "9".repeat(100_000));

        let rejected_unbounded_money = [
            unbounded_zeros_money.as_str(),
            unbounded_nines_money.as_str(),
            unbounded_zeros_int.as_str(),
            unbounded_nines_int.as_str(),
            thirty_digits_int.as_str(),
        ];

        for raw in rejected_unbounded_money {
            let money_payload = format!(r#"{{"amount":"{raw}","currency":"IDR"}}"#);
            assert!(
                serde_json::from_str::<Money>(&money_payload).is_err(),
                "expected Money to reject unbounded input of len {}",
                raw.len()
            );

            let opt_payload =
                format!(r#"{{"format":"bca_csv","opening_balance":"{raw}","rows":[]}}"#);
            assert!(
                serde_json::from_str::<StatementParseResult>(&opt_payload).is_err(),
                "expected optional decimal to reject unbounded input of len {}",
                raw.len()
            );
        }

        for raw in [
            unbounded_zeros_money.as_str(),
            unbounded_nines_money.as_str(),
            unbounded_zeros_fx.as_str(),
            unbounded_nines_fx.as_str(),
            unbounded_zeros_int.as_str(),
            unbounded_nines_int.as_str(),
            thirty_digits_int.as_str(),
        ] {
            let fx_payload = format!(
                r#"{{"currency":"USD","rate_to_idr":"{raw}","updated_at":"2026-12-01T00:00:00Z"}}"#
            );
            assert!(
                serde_json::from_str::<ExchangeRate>(&fx_payload).is_err(),
                "expected ExchangeRate to reject unbounded input of len {}",
                raw.len()
            );
        }

        // Redundant leading zeros on multi-digit integer parts must be rejected across all helpers.
        let redundant_leading_zeros = [
            "00",
            "-00",
            "00.00",
            "-00.00",
            "01.00",
            "-01.50",
            "000123.45",
        ];

        for raw in redundant_leading_zeros {
            let money_payload = format!(r#"{{"amount":"{raw}","currency":"IDR"}}"#);
            assert!(
                serde_json::from_str::<Money>(&money_payload).is_err(),
                "expected Money to reject redundant leading zero: {raw}"
            );

            let opt_payload =
                format!(r#"{{"format":"bca_csv","opening_balance":"{raw}","rows":[]}}"#);
            assert!(
                serde_json::from_str::<StatementParseResult>(&opt_payload).is_err(),
                "expected optional decimal to reject redundant leading zero: {raw}"
            );

            let fx_payload = format!(
                r#"{{"currency":"USD","rate_to_idr":"{raw}","updated_at":"2026-12-01T00:00:00Z"}}"#
            );
            assert!(
                serde_json::from_str::<ExchangeRate>(&fx_payload).is_err(),
                "expected ExchangeRate to reject redundant leading zero: {raw}"
            );
        }

        // Valid single-zero forms remain accepted and properly normalized.
        let valid_money_cases = [
            ("0", "0.00", false),
            ("-0", "0.00", false),
            ("0.0", "0.00", false),
            ("-0.0", "0.00", false),
            ("0.00", "0.00", false),
            ("-0.00", "0.00", false),
            ("0.50", "0.50", false),
            ("-0.50", "-0.50", true),
        ];

        for (raw, expected, expected_neg) in valid_money_cases {
            let parsed_money: Money =
                serde_json::from_str(&format!(r#"{{"amount":"{raw}","currency":"IDR"}}"#))?;
            assert_eq!(parsed_money.amount().to_string(), expected);
            assert_eq!(parsed_money.amount().is_sign_negative(), expected_neg);

            let parsed_opt: StatementParseResult = serde_json::from_str(&format!(
                r#"{{"format":"bca_csv","opening_balance":"{raw}","rows":[]}}"#
            ))?;
            let opt_val = parsed_opt
                .opening_balance
                .ok_or("expected Some(Decimal) for valid optional money")?;
            assert_eq!(opt_val.to_string(), expected);
            assert_eq!(opt_val.is_sign_negative(), expected_neg);
        }

        let valid_fx_cases = [
            ("0", "0.000000", false),
            ("-0", "0.000000", false),
            ("0.0", "0.000000", false),
            ("-0.0", "0.000000", false),
            ("0.00", "0.000000", false),
            ("-0.00", "0.000000", false),
            ("0.50", "0.500000", false),
            ("-0.50", "-0.500000", true),
            ("0.000001", "0.000001", false),
        ];

        for (raw, expected, expected_neg) in valid_fx_cases {
            let parsed_fx: ExchangeRate = serde_json::from_str(&format!(
                r#"{{"currency":"USD","rate_to_idr":"{raw}","updated_at":"2026-12-01T00:00:00Z"}}"#
            ))?;
            assert_eq!(parsed_fx.rate_to_idr.to_string(), expected);
            assert_eq!(parsed_fx.rate_to_idr.is_sign_negative(), expected_neg);
        }

        Ok(())
    }
}
