//! Integration tests for Feature #6 (`category_rules` engine) and Feature #7 (splits,
//! custom `closing_day` periods, budgets/burn-rate, multi-currency FX, signed balance deltas,
//! net worth, and asset allocation).

use std::collections::HashMap;

use chrono::{DateTime, NaiveDate, Utc};
use mk_domain::{
    AccountType, CategoryDirection, CategoryRule, Currency, Decimal, DomainError, Money,
    ReconciliationStatus, RuleMatchType, RuleTargetField, SplitInput, TransactionKind,
};
use mk_ledger::{
    calculate_budget_progress, calculate_dashboard_safe_to_spend, clamp_day,
    compute_asset_allocation, compute_balance_delta, compute_net_worth_idr, convert_from_idr,
    convert_to_idr, default_rate_to_idr, last_day_of_month, match_category_rule, parse_year_month,
    reverse_balance_delta, status_for_rule_match, validate_exchange_rate, validate_optional_splits,
    validate_rule_pattern, validate_rule_priority, validate_splits, BillingPeriod,
    CategoryRuleEngine, RuleMatchTarget, MAX_RULE_PATTERN_CHARS,
};
use rust_decimal::dec;
use uuid::Uuid;

fn parse_utc(s: &str) -> Result<DateTime<Utc>, Box<dyn std::error::Error>> {
    Ok(DateTime::parse_from_rfc3339(s)?.with_timezone(&Utc))
}

fn date(y: i32, m: u32, d: u32) -> Result<NaiveDate, Box<dyn std::error::Error>> {
    NaiveDate::from_ymd_opt(y, m, d)
        .ok_or_else(|| format!("invalid test date {y}-{m:02}-{d:02}").into())
}

fn make_rule(
    category_id: Uuid,
    priority: i32,
    match_type: RuleMatchType,
    pattern: &str,
    field: RuleTargetField,
    is_active: bool,
    created_at: DateTime<Utc>,
) -> CategoryRule {
    CategoryRule {
        id: Uuid::new_v4(),
        user_id: Uuid::new_v4(),
        category_id,
        priority,
        match_type,
        pattern: pattern.to_string(),
        field,
        is_active,
        created_at,
    }
}

#[test]
fn rules_priority_ordering_tie_break_and_inactive_skip() -> Result<(), Box<dyn std::error::Error>> {
    let t1 = parse_utc("2026-12-01T00:00:00Z")?;
    let t2 = parse_utc("2026-12-02T00:00:00Z")?;
    let cat_low = Uuid::new_v4();
    let cat_high = Uuid::new_v4();
    let cat_inactive = Uuid::new_v4();
    let cat_later = Uuid::new_v4();

    let rules = vec![
        make_rule(
            cat_inactive,
            1,
            RuleMatchType::Keyword,
            "kopi",
            RuleTargetField::Any,
            false,
            t1,
        ),
        make_rule(
            cat_low,
            20,
            RuleMatchType::Keyword,
            "kopi",
            RuleTargetField::Any,
            true,
            t1,
        ),
        make_rule(
            cat_later,
            10,
            RuleMatchType::Keyword,
            "kopi",
            RuleTargetField::Any,
            true,
            t2,
        ),
        make_rule(
            cat_high,
            10,
            RuleMatchType::Keyword,
            "KOPI",
            RuleTargetField::Any,
            true,
            t1,
        ),
    ];

    let mut dirs = HashMap::new();
    dirs.insert(cat_low, CategoryDirection::Expense);
    dirs.insert(cat_high, CategoryDirection::Expense);
    dirs.insert(cat_inactive, CategoryDirection::Expense);
    dirs.insert(cat_later, CategoryDirection::Expense);

    let engine = CategoryRuleEngine::compile(&rules, Some(&dirs))?;
    assert_eq!(engine.len(), 3);
    assert!(!engine.is_empty());

    let matched = engine.evaluate(RuleMatchTarget {
        kind: TransactionKind::Expense,
        merchant: Some("Kopi Kenangan"),
        memo: "QRIS",
    });
    assert_eq!(matched.map(|m| m.category_id), Some(cat_high));
    assert_eq!(
        status_for_rule_match(matched),
        ReconciliationStatus::Unreconciled
    );

    // Transfer is NEVER auto-categorized.
    let transfer_match = engine.evaluate(RuleMatchTarget {
        kind: TransactionKind::Transfer,
        merchant: Some("Kopi Kenangan"),
        memo: "kopi",
    });
    assert!(transfer_match.is_none());

    // Income does NOT match Expense rules.
    let income_match = engine.evaluate(RuleMatchTarget {
        kind: TransactionKind::Income,
        merchant: Some("Kopi Kenangan"),
        memo: "kopi",
    });
    assert!(income_match.is_none());
    assert_eq!(
        status_for_rule_match(income_match),
        ReconciliationStatus::NeedsReview
    );
    Ok(())
}

#[test]
fn rules_regex_validation_and_target_fields() -> Result<(), Box<dyn std::error::Error>> {
    assert!(validate_rule_priority(0).is_ok());
    assert!(matches!(
        validate_rule_priority(-1),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_rule_pattern(RuleMatchType::Keyword, "   "),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_rule_pattern(RuleMatchType::Regex, "[unclosed"),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_rule_pattern(RuleMatchType::Regex, "a{1000000}"),
        Err(DomainError::Validation(_))
    ));
    let oversized = "a".repeat(MAX_RULE_PATTERN_CHARS + 1);
    assert!(matches!(
        validate_rule_pattern(RuleMatchType::Keyword, &oversized),
        Err(DomainError::Validation(_))
    ));
    assert!(validate_rule_pattern(RuleMatchType::Regex, "(?i)^pln\\s+\\d+$").is_ok());

    let t = parse_utc("2026-12-01T00:00:00Z")?;
    let cat_merchant = Uuid::new_v4();
    let cat_memo = Uuid::new_v4();
    let rules = vec![
        make_rule(
            cat_merchant,
            10,
            RuleMatchType::Regex,
            ".*",
            RuleTargetField::Merchant,
            true,
            t,
        ),
        make_rule(
            cat_memo,
            20,
            RuleMatchType::Regex,
            "(?i)^pln\\s+\\d+$",
            RuleTargetField::Memo,
            true,
            t,
        ),
    ];

    // Merchant rule must NOT match when merchant is None (even for `.*`).
    let m = match_category_rule(
        &rules,
        None,
        RuleMatchTarget {
            kind: TransactionKind::Expense,
            merchant: None,
            memo: "PLN 123456",
        },
    )?;
    assert_eq!(m.map(|r| r.category_id), Some(cat_memo));
    Ok(())
}

#[test]
fn splits_exact_sum_validation_and_edge_cases() -> Result<(), Box<dyn std::error::Error>> {
    let cat_a = Uuid::new_v4();
    let cat_b = Uuid::new_v4();

    // Valid multi-way split with cents.
    let valid = vec![
        SplitInput {
            category_id: cat_a,
            amount: dec!(33333.33),
            memo: Some("A".to_string()),
        },
        SplitInput {
            category_id: cat_b,
            amount: dec!(33333.33),
            memo: Some("B".to_string()),
        },
        SplitInput {
            category_id: cat_a,
            amount: dec!(33333.34),
            memo: Some("A2".to_string()),
        },
    ];
    assert_eq!(
        validate_splits(TransactionKind::Expense, dec!(100000.00), &valid)?,
        dec!(100000.00)
    );
    assert!(validate_optional_splits(TransactionKind::Transfer, dec!(100000.00), None).is_ok());
    assert!(
        validate_optional_splits(TransactionKind::Transfer, dec!(100000.00), Some(&[])).is_ok()
    );

    // Transfer cannot have non-empty splits.
    assert!(matches!(
        validate_splits(TransactionKind::Transfer, dec!(100000.00), &valid),
        Err(DomainError::Validation(_))
    ));

    // Off-by-one-cent mismatch.
    let off_by_cent = vec![SplitInput {
        category_id: cat_a,
        amount: dec!(99999.99),
        memo: None,
    }];
    assert!(matches!(
        validate_splits(TransactionKind::Expense, dec!(100000.00), &off_by_cent),
        Err(DomainError::Validation(_))
    ));

    // Empty slice rejected by validate_splits.
    assert!(matches!(
        validate_splits(TransactionKind::Expense, dec!(100.00), &[]),
        Err(DomainError::Validation(_))
    ));

    // Zero or negative split rejected.
    let neg_split = vec![
        SplitInput {
            category_id: cat_a,
            amount: dec!(110.00),
            memo: None,
        },
        SplitInput {
            category_id: cat_b,
            amount: dec!(-10.00),
            memo: None,
        },
    ];
    assert!(matches!(
        validate_splits(TransactionKind::Expense, dec!(100.00), &neg_split),
        Err(DomainError::Validation(_))
    ));

    // Overflow guard.
    let overflow_splits = vec![
        SplitInput {
            category_id: cat_a,
            amount: Decimal::MAX,
            memo: None,
        },
        SplitInput {
            category_id: cat_b,
            amount: dec!(1.00),
            memo: None,
        },
    ];
    assert!(matches!(
        validate_splits(TransactionKind::Expense, Decimal::MAX, &overflow_splits),
        Err(DomainError::Overflow)
    ));
    Ok(())
}

#[test]
fn period_closing_day_clamping_leap_years_and_gapless_invariant(
) -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(parse_year_month("2026-12")?, (2026, 12));
    assert!(parse_year_month("2026-13").is_err());
    assert!(parse_year_month("26-12").is_err());

    assert_eq!(last_day_of_month(2024, 2)?, 29);
    assert_eq!(last_day_of_month(2026, 2)?, 28);
    assert_eq!(last_day_of_month(2100, 2)?, 28);
    assert_eq!(last_day_of_month(2000, 2)?, 29);
    assert_eq!(clamp_day(2026, 2, 31)?, date(2026, 2, 28)?);

    // Contract Section 4 examples.
    let p_dec_1 = BillingPeriod::from_year_month_str("2026-12", 1)?;
    assert_eq!(p_dec_1.start, date(2026, 12, 1)?);
    assert_eq!(p_dec_1.end, date(2026, 12, 31)?);
    assert_eq!(p_dec_1.total_days(), 31);
    assert_eq!(p_dec_1.dates().len(), 31);

    let p_dec_25 = BillingPeriod::for_month(2026, 12, 25)?;
    assert_eq!(p_dec_25.start, date(2026, 11, 25)?);
    assert_eq!(p_dec_25.end, date(2026, 12, 24)?);
    assert_eq!(p_dec_25.total_days(), 30);

    // Dec -> Jan year rollover.
    let p_jan_25 = BillingPeriod::for_month(2026, 1, 25)?;
    assert_eq!(p_jan_25.start, date(2025, 12, 25)?);
    assert_eq!(p_jan_25.end, date(2026, 1, 24)?);
    assert_eq!(p_jan_25.total_days(), 31);

    // Short-month clamping with closing_day = 31.
    let p_feb_31 = BillingPeriod::for_month(2026, 2, 31)?;
    assert_eq!(p_feb_31.start, date(2026, 1, 31)?);
    assert_eq!(p_feb_31.end, date(2026, 2, 27)?);
    let p_mar_31 = BillingPeriod::for_month(2026, 3, 31)?;
    assert_eq!(p_mar_31.start, date(2026, 2, 28)?);
    assert_eq!(p_mar_31.end, date(2026, 3, 30)?);

    // Gapless & overlap-free invariant across both leap (2024) and non-leap (2026) years
    // for every closing_day in 1..=31.
    for year in [2024, 2026] {
        for closing_day in 1u8..=31 {
            for month in 1u32..12 {
                let curr = BillingPeriod::for_month(year, month, closing_day)?;
                let next = BillingPeriod::for_month(year, month + 1, closing_day)?;
                assert_eq!(curr.end.succ_opt(), Some(next.start));
            }
        }
    }

    assert!(BillingPeriod::for_month(2026, 12, 0).is_err());
    assert!(BillingPeriod::for_month(2026, 12, 32).is_err());
    Ok(())
}

#[test]
fn budget_progress_formulas_and_zero_division_safety() -> Result<(), Box<dyn std::error::Error>> {
    let period = BillingPeriod::for_month(2026, 12, 1)?;

    // API Contract §5.6 #34 reference example.
    let mid = calculate_budget_progress(
        dec!(3000000.00),
        dec!(1200000.00),
        period,
        date(2026, 12, 12)?,
    )?;
    assert_eq!(mid.remaining, dec!(1800000.00));
    assert_eq!(mid.usage_pct, dec!(40.00));
    assert_eq!(mid.elapsed_days, 12);
    assert_eq!(mid.remaining_days, 20);
    assert_eq!(mid.safe_to_spend_daily, dec!(90000.00));
    assert_eq!(mid.projected_end_of_month, dec!(3100000.00));

    // Future month (elapsed_days == 0 -> projected_end_of_month == 0.00).
    let future =
        calculate_budget_progress(dec!(3100000.00), dec!(0.00), period, date(2026, 11, 15)?)?;
    assert_eq!(future.elapsed_days, 0);
    assert_eq!(future.remaining_days, 31);
    assert_eq!(future.projected_end_of_month, dec!(0.00));
    assert_eq!(future.safe_to_spend_daily, dec!(100000.00));

    // Past month (remaining_days == 0 -> safe_to_spend_daily == 0.00).
    let past = calculate_budget_progress(
        dec!(3000000.00),
        dec!(2000000.00),
        period,
        date(2027, 1, 5)?,
    )?;
    assert_eq!(past.remaining_days, 0);
    assert_eq!(past.safe_to_spend_daily, dec!(0.00));
    assert_eq!(past.projected_end_of_month, dec!(2000000.00));

    // Over-budget clamps safe_to_spend_daily to 0.00.
    let over = calculate_budget_progress(
        dec!(1000000.00),
        dec!(1250000.00),
        period,
        date(2026, 12, 15)?,
    )?;
    assert_eq!(over.remaining, dec!(-250000.00));
    assert_eq!(over.usage_pct, dec!(125.00));
    assert_eq!(over.safe_to_spend_daily, dec!(0.00));

    // Dashboard fallback when overall budget is None.
    assert_eq!(
        calculate_dashboard_safe_to_spend(
            None,
            dec!(5000000.00),
            dec!(6000000.00),
            period,
            date(2026, 12, 15)?,
        )?,
        dec!(0.00)
    );
    assert_eq!(
        calculate_dashboard_safe_to_spend(
            Some(dec!(4000000.00)),
            dec!(10000000.00),
            dec!(1000000.00),
            period,
            date(2026, 12, 22)?,
        )?,
        dec!(300000.00)
    );

    // Invalid inputs rejected.
    assert!(calculate_budget_progress(dec!(0.00), dec!(0.00), period, date(2026, 12, 1)?).is_err());
    assert!(
        calculate_budget_progress(dec!(100.00), dec!(-1.00), period, date(2026, 12, 1)?).is_err()
    );
    Ok(())
}

#[test]
fn fx_validation_and_midpoint_away_from_zero_rounding() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(default_rate_to_idr(Currency::Idr), dec!(1.000000));
    assert_eq!(default_rate_to_idr(Currency::Usd), dec!(16000.000000));
    assert_eq!(default_rate_to_idr(Currency::Jpy), dec!(105.000000));
    assert_eq!(default_rate_to_idr(Currency::Sgd), dec!(11800.000000));

    // IDR must be strictly 1.000000.
    assert!(validate_exchange_rate(Currency::Idr, dec!(1.0)).is_ok());
    assert!(matches!(
        validate_exchange_rate(Currency::Idr, dec!(1.5)),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_exchange_rate(Currency::Usd, dec!(0.0)),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_exchange_rate(Currency::Usd, dec!(-16000.0)),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        validate_exchange_rate(Currency::Usd, dec!(16000.1234567)),
        Err(DomainError::Validation(_))
    ));

    // Signed negative liability conversion.
    assert_eq!(
        convert_to_idr(dec!(-100.50), Currency::Usd, dec!(16000.000000))?,
        Money::idr(dec!(-1608000.00))
    );
    // Reverse conversion with rounding.
    assert_eq!(
        convert_from_idr(dec!(100000.00), Currency::Usd, dec!(16000.000000))?,
        Money::new(dec!(6.25), Currency::Usd)
    );
    assert_eq!(
        convert_from_idr(dec!(1000.00), Currency::Jpy, dec!(105.000000))?,
        Money::new(dec!(9.52), Currency::Jpy)
    );
    Ok(())
}

#[test]
fn balance_deltas_reversal_net_worth_and_allocation() -> Result<(), Box<dyn std::error::Error>> {
    let inc = compute_balance_delta(TransactionKind::Income, Money::idr(dec!(100000.00)))?;
    assert_eq!(inc.primary_delta, Money::idr(dec!(100000.00)));
    assert_eq!(inc.counterparty_delta, None);
    let inc_rev = reverse_balance_delta(TransactionKind::Income, Money::idr(dec!(100000.00)))?;
    assert_eq!(inc_rev.primary_delta, Money::idr(dec!(-100000.00)));

    let exp = compute_balance_delta(TransactionKind::Expense, Money::idr(dec!(45000.00)))?;
    assert_eq!(exp.primary_delta, Money::idr(dec!(-45000.00)));
    assert_eq!(exp.reverse()?.primary_delta, Money::idr(dec!(45000.00)));

    let xfer = compute_balance_delta(TransactionKind::Transfer, Money::idr(dec!(200000.00)))?;
    assert_eq!(xfer.primary_delta, Money::idr(dec!(-200000.00)));
    assert_eq!(xfer.counterparty_delta, Some(Money::idr(dec!(200000.00))));
    let xfer_rev = xfer.reverse()?;
    assert_eq!(xfer_rev.primary_delta, Money::idr(dec!(200000.00)));
    assert_eq!(
        xfer_rev.counterparty_delta,
        Some(Money::idr(dec!(-200000.00)))
    );

    // Uniform net worth including liabilities.
    let nw = compute_net_worth_idr([Money::idr(dec!(1000000.00)), Money::idr(dec!(-250000.00))])?;
    assert_eq!(nw, Money::idr(dec!(750000.00)));

    // Asset allocation: empty, all-zero, net-zero portfolio, and same-type netting.
    assert!(compute_asset_allocation([])?.is_empty());

    let zeros = compute_asset_allocation([(AccountType::Bank, dec!(0.00))])?;
    assert_eq!(zeros[0].share_pct, dec!(0.00));

    let net_zero = compute_asset_allocation([
        (AccountType::CreditCard, dec!(-100000.00)),
        (AccountType::Bank, dec!(100000.00)),
    ])?;
    assert_eq!(net_zero.len(), 2);
    assert_eq!(net_zero[0].account_type, AccountType::Bank);
    assert_eq!(net_zero[0].share_pct, dec!(50.00));
    assert_eq!(net_zero[1].account_type, AccountType::CreditCard);
    assert_eq!(net_zero[1].share_pct, dec!(50.00));

    let netted = compute_asset_allocation([
        (AccountType::CreditCard, dec!(-100000.00)),
        (AccountType::CreditCard, dec!(100000.00)),
        (AccountType::Bank, dec!(500000.00)),
    ])?;
    assert_eq!(netted[0].account_type, AccountType::Bank);
    assert_eq!(netted[0].share_pct, dec!(100.00));
    assert_eq!(netted[1].account_type, AccountType::CreditCard);
    assert_eq!(netted[1].idr_balance, dec!(0.00));
    assert_eq!(netted[1].share_pct, dec!(0.00));

    // Verify exact decimal-string JSON serialization (zero JSON numbers for money/percentages).
    let json = serde_json::to_value(&netted)?;
    assert_eq!(json[0]["idr_balance"], "500000.00");
    assert_eq!(json[0]["share_pct"], "100.00");
    assert_eq!(json[1]["idr_balance"], "0.00");
    assert_eq!(json[1]["share_pct"], "0.00");
    Ok(())
}
