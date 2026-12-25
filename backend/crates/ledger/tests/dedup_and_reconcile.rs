//! Integration tests for Feature #4 (2-layer deduplication) and Feature #5 (bidirectional
//! `BCA <-> ShopeePay` transfer reconciliation and SPayLater/CC repayment semantics).

use chrono::{DateTime, Duration, Utc};
use mk_domain::{
    AccountType, Currency, Money, ReconciliationStatus, TimestampPrecision, TransactionKind,
};
use mk_ledger::{
    compute_dedup_hash, deduplicate_batch, deduplicate_single, is_bca_bank_account,
    is_bca_to_shopeepay_topup_match, is_liability_repayment_memo, is_shopeepay_ewallet_account,
    is_shopeepay_va_memo, normalize_memo, normalize_provider_ref, plan_liability_repayment,
    reconcile_transfer_single, reconcile_transfers_batch, reconciled_merge_balance_deltas,
    AccountDescriptor, DedupCandidate, DedupDecision, DedupMatchLayer, ExistingTransactionRecord,
    TransferDirection, TransferLeg, TransferReconciliationOutcome, BCA_SHOPEEPAY_ADMIN_FEE_IDR,
    DATE_ONLY_TRANSFER_WINDOW_SECS, FUZZY_DEDUP_WINDOW_SECS, INTERNAL_TRANSFER_WINDOW_SECS,
};
use rust_decimal::dec;
use uuid::Uuid;

fn parse_utc(s: &str) -> Result<DateTime<Utc>, Box<dyn std::error::Error>> {
    Ok(DateTime::parse_from_rfc3339(s)?.with_timezone(&Utc))
}

fn idr(amount_str: rust_decimal::Decimal) -> Money {
    Money::idr(amount_str)
}

fn bca_account(id: Uuid) -> AccountDescriptor {
    AccountDescriptor {
        id,
        account_type: AccountType::Bank,
        currency: Currency::Idr,
        name: "BCA Tahapan".to_string(),
        institution: Some("Bank BCA".to_string()),
    }
}

fn shopeepay_account(id: Uuid) -> AccountDescriptor {
    AccountDescriptor {
        id,
        account_type: AccountType::Ewallet,
        currency: Currency::Idr,
        name: "ShopeePay Saldo".to_string(),
        institution: Some("ShopeePay".to_string()),
    }
}

fn spaylater_account(id: Uuid) -> AccountDescriptor {
    AccountDescriptor {
        id,
        account_type: AccountType::CreditCard,
        currency: Currency::Idr,
        name: "SPayLater".to_string(),
        institution: Some("Shopee".to_string()),
    }
}

#[test]
fn legacy_topup_helper_matches_exact_and_admin_fee_within_window() {
    let out_exact = Money::from_minor_units(10_000_000, Currency::Idr);
    let in_exact = Money::from_minor_units(10_000_000, Currency::Idr);
    assert_eq!(
        is_bca_to_shopeepay_topup_match(out_exact, in_exact, 120),
        Some(Money::zero(Currency::Idr))
    );

    let out_with_fee = Money::from_minor_units(10_100_000, Currency::Idr);
    assert_eq!(
        is_bca_to_shopeepay_topup_match(out_with_fee, in_exact, -600),
        Some(Money::idr(BCA_SHOPEEPAY_ADMIN_FEE_IDR))
    );

    assert_eq!(
        is_bca_to_shopeepay_topup_match(out_exact, in_exact, INTERNAL_TRANSFER_WINDOW_SECS),
        Some(Money::zero(Currency::Idr))
    );
    assert_eq!(
        is_bca_to_shopeepay_topup_match(out_exact, in_exact, INTERNAL_TRANSFER_WINDOW_SECS + 1),
        None
    );
    assert_eq!(
        is_bca_to_shopeepay_topup_match(
            Money::new(dec!(100.00), Currency::Usd),
            Money::new(dec!(100.00), Currency::Usd),
            0
        ),
        None
    );
}

#[test]
fn normalization_helpers_trim_and_collapse_whitespace() {
    assert_eq!(normalize_provider_ref(None), None);
    assert_eq!(normalize_provider_ref(Some("   ")), None);
    assert_eq!(
        normalize_provider_ref(Some("  BCA-REF-001 \n")),
        Some("BCA-REF-001".to_string())
    );
    assert_eq!(
        normalize_memo("TRSF  E-BANKING\nDB   0112/FTSCY/WS95011  KOPI"),
        "trsf e-banking db 0112/ftscy/ws95011 kopi"
    );
}

#[test]
fn dedup_layer1_exact_provider_ref_isolated_per_account() -> Result<(), Box<dyn std::error::Error>>
{
    let acc_a = Uuid::new_v4();
    let acc_b = Uuid::new_v4();
    let existing_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-01T08:00:00Z")?;

    let existing = vec![ExistingTransactionRecord {
        id: existing_id,
        account_id: acc_a,
        counterparty_account_id: None,
        kind: TransactionKind::Expense,
        amount: idr(dec!(50000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: None,
        memo: "Indomaret".to_string(),
        provider_ref: Some("REF-100".to_string()),
        dedup_hash: None,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }];

    // Same account, padded whitespace -> Duplicate via Layer 1 + metadata enrichment.
    let cand_same = DedupCandidate {
        account_id: acc_a,
        kind: TransactionKind::Expense,
        amount: idr(dec!(50000.00)),
        occurred_at: ts + Duration::days(3),
        posted_at: Some(ts + Duration::hours(1)),
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: Some("Indomaret Point".to_string()),
        memo: "Different memo".to_string(),
        provider_ref: Some("  REF-100  ".to_string()),
    };
    let decision = deduplicate_single(&cand_same, &existing)?;
    match decision {
        DedupDecision::Duplicate {
            existing_id: matched,
            layer,
            enrichment,
            ..
        } => {
            assert_eq!(matched, existing_id);
            assert_eq!(layer, DedupMatchLayer::ProviderRef);
            assert_eq!(enrichment.set_provider_ref, None);
            assert_eq!(enrichment.set_posted_at, Some(ts + Duration::hours(1)));
            assert_eq!(enrichment.set_merchant, Some("Indomaret Point".to_string()));
            assert!(enrichment.set_dedup_hash.is_some());
            assert_eq!(
                enrichment.reconciliation_status,
                ReconciliationStatus::Reconciled
            );
        }
        other => return Err(format!("expected Duplicate via ProviderRef, got {other:?}").into()),
    }

    // Different account with identical provider_ref -> New.
    let cand_other = DedupCandidate {
        account_id: acc_b,
        ..cand_same
    };
    let decision_other = deduplicate_single(&cand_other, &existing)?;
    assert!(matches!(decision_other, DedupDecision::New { .. }));
    Ok(())
}

#[test]
fn dedup_layer2a_same_day_identical_purchases_preserve_distinct_occurrences(
) -> Result<(), Box<dyn std::error::Error>> {
    let acc = Uuid::new_v4();
    let ts = parse_utc("2026-12-02T00:00:00Z")?;

    let coffee_1 = DedupCandidate {
        account_id: acc,
        kind: TransactionKind::Expense,
        amount: idr(dec!(35000.00)),
        occurred_at: ts,
        posted_at: None,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: Some("Kopi Kenangan".to_string()),
        memo: "QRIS KOPI KENANGAN".to_string(),
        provider_ref: None,
    };
    let coffee_2 = DedupCandidate {
        memo: "qris   kopi\nkenangan".to_string(),
        ..coffee_1.clone()
    };

    // First import: both must be New with distinct hashes (occurrence index 0 vs 1).
    let first = deduplicate_batch(&[coffee_1.clone(), coffee_2.clone()], &[])?;
    assert_eq!(first.len(), 2);

    let hash_0 = match &first[0] {
        DedupDecision::New { dedup_hash } => dedup_hash.clone(),
        other => return Err(format!("expected New[0], got {other:?}").into()),
    };
    let hash_1 = match &first[1] {
        DedupDecision::New { dedup_hash } => dedup_hash.clone(),
        other => return Err(format!("expected New[1], got {other:?}").into()),
    };
    assert_ne!(hash_0, hash_1);
    assert_eq!(
        hash_0,
        compute_dedup_hash(
            acc,
            TransactionKind::Expense,
            idr(dec!(35000.00)),
            ts,
            TimestampPrecision::DateOnly,
            "QRIS KOPI KENANGAN",
            0
        )
    );
    assert_eq!(
        hash_1,
        compute_dedup_hash(
            acc,
            TransactionKind::Expense,
            idr(dec!(35000.00)),
            ts,
            TimestampPrecision::DateOnly,
            "QRIS KOPI KENANGAN",
            1
        )
    );

    // Re-import: both match 1-to-1 via Layer 2a DedupHash.
    let id_0 = Uuid::new_v4();
    let id_1 = Uuid::new_v4();
    let existing = vec![
        ExistingTransactionRecord {
            id: id_0,
            account_id: acc,
            counterparty_account_id: None,
            kind: TransactionKind::Expense,
            amount: idr(dec!(35000.00)),
            occurred_at: ts,
            posted_at: None,
            merchant: Some("Kopi Kenangan".to_string()),
            memo: "QRIS KOPI KENANGAN".to_string(),
            provider_ref: None,
            dedup_hash: Some(hash_0),
            reconciliation_status: ReconciliationStatus::Unreconciled,
        },
        ExistingTransactionRecord {
            id: id_1,
            account_id: acc,
            counterparty_account_id: None,
            kind: TransactionKind::Expense,
            amount: idr(dec!(35000.00)),
            occurred_at: ts,
            posted_at: None,
            merchant: Some("Kopi Kenangan".to_string()),
            memo: "QRIS KOPI KENANGAN".to_string(),
            provider_ref: None,
            dedup_hash: Some(hash_1),
            reconciliation_status: ReconciliationStatus::Unreconciled,
        },
    ];

    let second = deduplicate_batch(&[coffee_1, coffee_2], &existing)?;
    assert!(matches!(
        &second[0],
        DedupDecision::Duplicate {
            existing_id,
            layer: DedupMatchLayer::DedupHash,
            ..
        } if *existing_id == id_0
    ));
    assert!(matches!(
        &second[1],
        DedupDecision::Duplicate {
            existing_id,
            layer: DedupMatchLayer::DedupHash,
            ..
        } if *existing_id == id_1
    ));
    Ok(())
}

#[test]
fn dedup_layer2b_fuzzy_window_boundary_and_distinct_ref_guard(
) -> Result<(), Box<dyn std::error::Error>> {
    let acc = Uuid::new_v4();
    let existing_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-05T12:00:00Z")?;

    let existing = vec![ExistingTransactionRecord {
        id: existing_id,
        account_id: acc,
        counterparty_account_id: None,
        kind: TransactionKind::Expense,
        amount: idr(dec!(75000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: Some("Grab".to_string()),
        memo: "Notif GrabFood".to_string(),
        provider_ref: Some("NOTIF-1".to_string()),
        dedup_hash: Some("hash-other".to_string()),
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }];

    // Exact +24h boundary without provider_ref -> Duplicate via FuzzyAmountAndWindow.
    let at_boundary = DedupCandidate {
        account_id: acc,
        kind: TransactionKind::Expense,
        amount: idr(dec!(75000.00)),
        occurred_at: ts + Duration::seconds(FUZZY_DEDUP_WINDOW_SECS),
        posted_at: None,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: None,
        memo: "TRSF GRAB".to_string(),
        provider_ref: None,
    };
    let dec_in = deduplicate_single(&at_boundary, &existing)?;
    assert!(matches!(
        dec_in,
        DedupDecision::Duplicate {
            existing_id: id,
            layer: DedupMatchLayer::FuzzyAmountAndWindow,
            ..
        } if id == existing_id
    ));

    // +24h + 1s -> New.
    let outside = DedupCandidate {
        occurred_at: ts + Duration::seconds(FUZZY_DEDUP_WINDOW_SECS + 1),
        ..at_boundary.clone()
    };
    assert!(matches!(
        deduplicate_single(&outside, &existing)?,
        DedupDecision::New { .. }
    ));

    // Distinct non-empty provider_ref must NEVER fuzzy-match.
    let distinct_ref = DedupCandidate {
        provider_ref: Some("CSV-999".to_string()),
        ..at_boundary
    };
    assert!(matches!(
        deduplicate_single(&distinct_ref, &existing)?,
        DedupDecision::New { .. }
    ));
    Ok(())
}

#[test]
fn dedup_batch_enforces_one_to_one_consumption_and_rejects_non_positive(
) -> Result<(), Box<dyn std::error::Error>> {
    let acc = Uuid::new_v4();
    let existing_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-06T09:00:00Z")?;

    let existing = vec![ExistingTransactionRecord {
        id: existing_id,
        account_id: acc,
        counterparty_account_id: None,
        kind: TransactionKind::Expense,
        amount: idr(dec!(20000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: None,
        memo: "Parkir".to_string(),
        provider_ref: None,
        dedup_hash: None,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }];

    // Two incoming rows with same amount/time vs one existing row -> 1 Duplicate, 1 New.
    let c1 = DedupCandidate {
        account_id: acc,
        kind: TransactionKind::Expense,
        amount: idr(dec!(20000.00)),
        occurred_at: ts,
        posted_at: None,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: None,
        memo: "Parkir".to_string(),
        provider_ref: None,
    };
    let c2 = c1.clone();

    let results = deduplicate_batch(&[c1, c2], &existing)?;
    let dup_count = results
        .iter()
        .filter(|d| matches!(d, DedupDecision::Duplicate { .. }))
        .count();
    let new_count = results
        .iter()
        .filter(|d| matches!(d, DedupDecision::New { .. }))
        .count();
    assert_eq!(dup_count, 1);
    assert_eq!(new_count, 1);

    // Zero amount rejected with Validation error.
    let zero_cand = DedupCandidate {
        account_id: acc,
        kind: TransactionKind::Expense,
        amount: Money::zero(Currency::Idr),
        occurred_at: ts,
        posted_at: None,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: None,
        memo: "Invalid".to_string(),
        provider_ref: None,
    };
    assert!(deduplicate_single(&zero_cand, &[]).is_err());
    Ok(())
}

#[test]
fn dedup_pass1_prevents_fuzzy_stealing() -> Result<(), Box<dyn std::error::Error>> {
    let acc = Uuid::new_v4();
    let existing_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-07T10:00:00Z")?;

    let existing = vec![ExistingTransactionRecord {
        id: existing_id,
        account_id: acc,
        counterparty_account_id: None,
        kind: TransactionKind::Expense,
        amount: idr(dec!(100000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: None,
        memo: "Belanja".to_string(),
        provider_ref: Some("EXACT-REF".to_string()),
        dedup_hash: None,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }];

    // First row would fuzzy-match, second row matches EXACT-REF via Pass 1.
    let fuzzy_first = DedupCandidate {
        account_id: acc,
        kind: TransactionKind::Expense,
        amount: idr(dec!(100000.00)),
        occurred_at: ts,
        posted_at: None,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: None,
        memo: "Belanja lain".to_string(),
        provider_ref: None,
    };
    let exact_second = DedupCandidate {
        provider_ref: Some("EXACT-REF".to_string()),
        ..fuzzy_first.clone()
    };

    let results = deduplicate_batch(&[fuzzy_first, exact_second], &existing)?;
    assert!(matches!(results[0], DedupDecision::New { .. }));
    assert!(matches!(
        &results[1],
        DedupDecision::Duplicate {
            existing_id: id,
            layer: DedupMatchLayer::ProviderRef,
            ..
        } if *id == existing_id
    ));
    Ok(())
}

#[test]
fn va_and_liability_detection_guards_against_spaylater_false_positive() {
    assert!(is_shopeepay_va_memo(
        "TRSF E-BANKING DB 122081234567890 SHOPEEPAY",
        None
    ));
    assert!(is_shopeepay_va_memo(
        "TRSF E-BANKING DB 122081200000000",
        None
    ));
    assert!(is_shopeepay_va_memo("Top up Shopee Pay", None));
    assert!(!is_shopeepay_va_memo(
        "BAYAR TAGIHAN SPAYLATER BULAN DES",
        None
    ));
    assert!(!is_shopeepay_va_memo(
        "Pelunasan Shopee PayLater",
        Some("Shopee")
    ));
    assert!(is_liability_repayment_memo("Bayar SPayLater", None));
    assert!(is_liability_repayment_memo("Pelunasan Kartu Kredit", None));
    assert!(!is_liability_repayment_memo("Kopi Kenangan", None));

    assert!(is_bca_bank_account(AccountType::Bank, "BCA Tahapan", None));
    assert!(!is_bca_bank_account(AccountType::Bank, "Mandiri", None));
    assert!(is_shopeepay_ewallet_account(
        AccountType::Ewallet,
        "Dompet",
        Some("ShopeePay")
    ));
    assert!(!is_shopeepay_ewallet_account(
        AccountType::CreditCard,
        "SPayLater",
        Some("Shopee")
    ));
}

#[test]
fn reconcile_bca_to_shopeepay_with_admin_fee_both_arrival_orders(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca_id = Uuid::new_v4();
    let sp_id = Uuid::new_v4();
    let bca_tx_id = Uuid::new_v4();
    let sp_tx_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-10T10:00:00Z")?;

    let bca_leg = TransferLeg {
        transaction_id: Some(bca_tx_id),
        account: bca_account(bca_id),
        kind: TransactionKind::Expense,
        amount: idr(dec!(101000.00)),
        occurred_at: ts,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: Some("ShopeePay VA".to_string()),
        memo: "TRSF E-BANKING DB 122081234567890 SHOPEEPAY".to_string(),
        is_shopeepay_va: true,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    let sp_leg = TransferLeg {
        transaction_id: Some(sp_tx_id),
        account: shopeepay_account(sp_id),
        kind: TransactionKind::Income,
        amount: idr(dec!(100000.00)),
        occurred_at: ts + Duration::minutes(10),
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: Some("Top Up".to_string()),
        memo: "Isi Saldo dari BCA".to_string(),
        is_shopeepay_va: false,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };

    // Order 1: ShopeePay already in DB, BCA arrives second.
    let incoming_bca = TransferLeg {
        transaction_id: None,
        ..bca_leg.clone()
    };
    let out1 = reconcile_transfer_single(&incoming_bca, std::slice::from_ref(&sp_leg))?;
    let m1 = match out1 {
        TransferReconciliationOutcome::Matched(m) => m,
        other => return Err(format!("expected Matched, got {other:?}").into()),
    };
    assert_eq!(m1.direction, TransferDirection::BcaToShopeePay);
    assert_eq!(m1.source_account_id, bca_id);
    assert_eq!(m1.destination_account_id, sp_id);
    assert_eq!(m1.matched_existing_transaction_id, sp_tx_id);
    assert_eq!(m1.transfer_amount, idr(dec!(100000.00)));
    assert_eq!(m1.admin_fee, Some(idr(dec!(1000.00))));

    let d1 = reconciled_merge_balance_deltas(&m1, true)?;
    assert_eq!(d1.source_delta, idr(dec!(-101000.00)));
    assert_eq!(d1.destination_delta, Money::zero(Currency::Idr));

    // Order 2: BCA already in DB, ShopeePay arrives second.
    let incoming_sp = TransferLeg {
        transaction_id: None,
        ..sp_leg
    };
    let out2 = reconcile_transfer_single(&incoming_sp, std::slice::from_ref(&bca_leg))?;
    let m2 = match out2 {
        TransferReconciliationOutcome::Matched(m) => m,
        other => return Err(format!("expected Matched, got {other:?}").into()),
    };
    assert_eq!(m2.direction, TransferDirection::BcaToShopeePay);
    assert_eq!(m2.matched_existing_transaction_id, bca_tx_id);
    assert_eq!(m2.admin_fee, Some(idr(dec!(1000.00))));

    let d2 = reconciled_merge_balance_deltas(&m2, false)?;
    assert_eq!(d2.source_delta, Money::zero(Currency::Idr));
    assert_eq!(d2.destination_delta, idr(dec!(100000.00)));
    Ok(())
}

#[test]
fn reconcile_date_only_window_and_reverse_shopeepay_to_bca(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca_id = Uuid::new_v4();
    let sp_id = Uuid::new_v4();
    let ts_csv = parse_utc("2026-12-11T00:00:00Z")?;
    let ts_notif = ts_csv + Duration::seconds(DATE_ONLY_TRANSFER_WINDOW_SECS);

    let incoming_bca_csv = TransferLeg {
        transaction_id: None,
        account: bca_account(bca_id),
        kind: TransactionKind::Expense,
        amount: idr(dec!(200000.00)),
        occurred_at: ts_csv,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: None,
        memo: "TRSF E-BANKING DB 122081200000000".to_string(),
        is_shopeepay_va: true,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    let existing_sp = TransferLeg {
        transaction_id: Some(Uuid::new_v4()),
        account: shopeepay_account(sp_id),
        kind: TransactionKind::Income,
        amount: idr(dec!(200000.00)),
        occurred_at: ts_notif,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: None,
        memo: "Top Up".to_string(),
        is_shopeepay_va: false,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    assert!(matches!(
        reconcile_transfer_single(&incoming_bca_csv, &[existing_sp])?,
        TransferReconciliationOutcome::Matched(_)
    ));

    // Unmatched VA top-up yields UnmatchedShopeePayTopUp.
    assert!(matches!(
        reconcile_transfer_single(&incoming_bca_csv, &[])?,
        TransferReconciliationOutcome::UnmatchedShopeePayTopUp { .. }
    ));

    // Reverse: ShopeePay -> BCA exact match succeeds; 1000 diff rejected.
    let existing_bca_in = TransferLeg {
        transaction_id: Some(Uuid::new_v4()),
        account: bca_account(bca_id),
        kind: TransactionKind::Income,
        amount: idr(dec!(150000.00)),
        occurred_at: ts_csv,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: None,
        memo: "CR TRANSFER".to_string(),
        is_shopeepay_va: false,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    let incoming_sp_exact = TransferLeg {
        transaction_id: None,
        account: shopeepay_account(sp_id),
        kind: TransactionKind::Expense,
        amount: idr(dec!(150000.00)),
        occurred_at: ts_csv + Duration::minutes(15),
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: None,
        memo: "Tarik Saldo ke BCA".to_string(),
        is_shopeepay_va: false,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    let rev =
        reconcile_transfer_single(&incoming_sp_exact, std::slice::from_ref(&existing_bca_in))?;
    match rev {
        TransferReconciliationOutcome::Matched(m) => {
            assert_eq!(m.direction, TransferDirection::ShopeePayToBca);
            assert_eq!(m.admin_fee, None);
            assert_eq!(m.transfer_amount, idr(dec!(150000.00)));
        }
        other => return Err(format!("expected ShopeePayToBca match, got {other:?}").into()),
    }

    let incoming_sp_fee_mismatch = TransferLeg {
        amount: idr(dec!(151000.00)),
        ..incoming_sp_exact
    };
    assert!(matches!(
        reconcile_transfer_single(&incoming_sp_fee_mismatch, &[existing_bca_in])?,
        TransferReconciliationOutcome::NotATransfer
    ));
    Ok(())
}

#[test]
fn reconcile_batch_tie_break_prefers_exact_over_fee_and_enforces_one_to_one(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca_id = Uuid::new_v4();
    let sp_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-12T08:00:00Z")?;

    let sp_fee_id = Uuid::new_v4();
    let sp_exact_id = Uuid::new_v4();

    let incoming = TransferLeg {
        transaction_id: None,
        account: bca_account(bca_id),
        kind: TransactionKind::Expense,
        amount: idr(dec!(101000.00)),
        occurred_at: ts,
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: None,
        memo: "SHOPEEPAY VA".to_string(),
        is_shopeepay_va: true,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };
    let existing = vec![
        TransferLeg {
            transaction_id: Some(sp_fee_id),
            account: shopeepay_account(sp_id),
            kind: TransactionKind::Income,
            amount: idr(dec!(100000.00)),
            occurred_at: ts,
            timestamp_precision: TimestampPrecision::ExactTimestamp,
            merchant: None,
            memo: "Top Up A".to_string(),
            is_shopeepay_va: false,
            reconciliation_status: ReconciliationStatus::Unreconciled,
        },
        TransferLeg {
            transaction_id: Some(sp_exact_id),
            account: shopeepay_account(sp_id),
            kind: TransactionKind::Income,
            amount: idr(dec!(101000.00)),
            occurred_at: ts,
            timestamp_precision: TimestampPrecision::ExactTimestamp,
            merchant: None,
            memo: "Top Up B".to_string(),
            is_shopeepay_va: false,
            reconciliation_status: ReconciliationStatus::Unreconciled,
        },
    ];

    let batch = reconcile_transfers_batch(&[incoming.clone(), incoming], &existing)?;
    assert!(matches!(
        &batch[0],
        TransferReconciliationOutcome::Matched(m)
            if m.matched_existing_transaction_id == sp_exact_id && m.admin_fee.is_none()
    ));
    assert!(matches!(
        &batch[1],
        TransferReconciliationOutcome::Matched(m)
            if m.matched_existing_transaction_id == sp_fee_id
                && m.admin_fee == Some(idr(dec!(1000.00)))
    ));
    Ok(())
}

#[test]
fn plan_liability_repayment_for_spaylater_preserves_net_worth(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca = bca_account(Uuid::new_v4());
    let spaylater = spaylater_account(Uuid::new_v4());

    let plan = plan_liability_repayment(&bca, &spaylater, idr(dec!(100000.00)))?;
    assert_eq!(plan.source_delta, idr(dec!(-100000.00)));
    assert_eq!(plan.liability_delta, idr(dec!(100000.00)));
    assert_eq!(plan.expense_impact, Money::zero(Currency::Idr));
    assert_eq!(plan.net_worth_impact, Money::zero(Currency::Idr));

    // Rejects non-liability destination.
    let ewallet = shopeepay_account(Uuid::new_v4());
    assert!(plan_liability_repayment(&bca, &ewallet, idr(dec!(100000.00))).is_err());

    // Rejects self-transfer.
    assert!(plan_liability_repayment(&spaylater, &spaylater, idr(dec!(100000.00))).is_err());

    // Rejects non-positive amount.
    assert!(plan_liability_repayment(&bca, &spaylater, Money::zero(Currency::Idr)).is_err());

    // Rejects currency mismatch.
    assert!(
        plan_liability_repayment(&bca, &spaylater, Money::new(dec!(10.00), Currency::Usd)).is_err()
    );
    Ok(())
}

#[test]
fn dedup_layer2a_distinct_provider_ref_guard_and_none_crosscheck(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca = Uuid::new_v4();
    let ts = parse_utc("2026-12-01T00:00:00Z")?;
    let hash_0 = compute_dedup_hash(
        bca,
        TransactionKind::Expense,
        idr(dec!(35000.00)),
        ts,
        TimestampPrecision::DateOnly,
        "QRIS KOPI KENANGAN",
        0,
    );

    let existing_ref_100 = ExistingTransactionRecord {
        id: Uuid::new_v4(),
        account_id: bca,
        counterparty_account_id: None,
        kind: TransactionKind::Expense,
        amount: idr(dec!(35000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: Some("Kopi Kenangan".to_string()),
        memo: "QRIS KOPI KENANGAN".to_string(),
        provider_ref: Some("REF-100".to_string()),
        dedup_hash: Some(hash_0.clone()),
        reconciliation_status: ReconciliationStatus::Unreconciled,
    };

    // Challenger scenario: distinct provider_ref REF-200 vs REF-100 must be New.
    let incoming_ref_200 = DedupCandidate {
        account_id: bca,
        kind: TransactionKind::Expense,
        amount: idr(dec!(35000.00)),
        occurred_at: ts,
        posted_at: None,
        timestamp_precision: TimestampPrecision::DateOnly,
        merchant: Some("Kopi Kenangan".to_string()),
        memo: "QRIS KOPI KENANGAN".to_string(),
        provider_ref: Some("REF-200".to_string()),
    };
    let decision_distinct =
        deduplicate_single(&incoming_ref_200, std::slice::from_ref(&existing_ref_100))?;
    assert!(
        matches!(decision_distinct, DedupDecision::New { .. }),
        "expected New for distinct provider_ref, got {decision_distinct:?}"
    );

    // Cross-check: incoming with provider_ref = None still matches via DedupHash.
    let incoming_no_ref = DedupCandidate {
        provider_ref: None,
        ..incoming_ref_200.clone()
    };
    let decision_none =
        deduplicate_single(&incoming_no_ref, std::slice::from_ref(&existing_ref_100))?;
    assert!(
        matches!(
            decision_none,
            DedupDecision::Duplicate {
                existing_id,
                layer: DedupMatchLayer::DedupHash,
                ..
            } if existing_id == existing_ref_100.id
        ),
        "expected Duplicate via DedupHash for None ref, got {decision_none:?}"
    );

    // Multi-row same hash: skips conflicting REF-100 row and matches the row with None ref.
    let existing_no_ref_id = Uuid::new_v4();
    let existing_no_ref = ExistingTransactionRecord {
        id: existing_no_ref_id,
        provider_ref: None,
        dedup_hash: Some(hash_0),
        ..existing_ref_100.clone()
    };
    let decision_skip =
        deduplicate_single(&incoming_ref_200, &[existing_ref_100, existing_no_ref])?;
    assert!(
        matches!(
            decision_skip,
            DedupDecision::Duplicate {
                existing_id,
                layer: DedupMatchLayer::DedupHash,
                ..
            } if existing_id == existing_no_ref_id
        ),
        "expected Duplicate matching non-conflicting same-hash row, got {decision_skip:?}"
    );
    Ok(())
}

#[test]
fn dedup_counterparty_transfer_match_suppresses_ref_and_hash_enrichment(
) -> Result<(), Box<dyn std::error::Error>> {
    let bca = Uuid::new_v4();
    let sp = Uuid::new_v4();
    let existing_id = Uuid::new_v4();
    let ts = parse_utc("2026-12-15T10:00:00Z")?;
    let posted = ts + Duration::minutes(5);

    let existing_transfer = vec![ExistingTransactionRecord {
        id: existing_id,
        account_id: bca,
        counterparty_account_id: Some(sp),
        kind: TransactionKind::Transfer,
        amount: idr(dec!(100000.00)),
        occurred_at: ts,
        posted_at: None,
        merchant: None,
        memo: "Top Up ShopeePay".to_string(),
        provider_ref: None,
        dedup_hash: None,
        reconciliation_status: ReconciliationStatus::Unreconciled,
    }];

    let incoming_counterparty = DedupCandidate {
        account_id: sp,
        kind: TransactionKind::Income,
        amount: idr(dec!(100000.00)),
        occurred_at: ts + Duration::minutes(2),
        posted_at: Some(posted),
        timestamp_precision: TimestampPrecision::ExactTimestamp,
        merchant: Some("ShopeePay Top Up".to_string()),
        memo: "Isi Saldo dari BCA".to_string(),
        provider_ref: Some("SP-REF-999".to_string()),
    };

    let decision = deduplicate_single(&incoming_counterparty, &existing_transfer)?;
    match decision {
        DedupDecision::Duplicate {
            existing_id: matched_id,
            layer,
            enrichment,
            ..
        } => {
            assert_eq!(matched_id, existing_id);
            assert_eq!(layer, DedupMatchLayer::FuzzyAmountAndWindow);
            assert_eq!(enrichment.set_provider_ref, None);
            assert_eq!(enrichment.set_dedup_hash, None);
            assert_eq!(enrichment.set_posted_at, Some(posted));
            assert_eq!(
                enrichment.set_merchant,
                Some("ShopeePay Top Up".to_string())
            );
            assert_eq!(
                enrichment.reconciliation_status,
                ReconciliationStatus::Reconciled
            );
        }
        other => {
            return Err(
                format!("expected Duplicate via FuzzyAmountAndWindow, got {other:?}").into(),
            );
        }
    }
    Ok(())
}
