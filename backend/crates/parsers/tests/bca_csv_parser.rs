use std::time::Instant;

use chrono::{TimeZone, Utc};
use mk_domain::{
    Currency, DomainError, IngestionSource, ParseOutcome, ParsedTransaction, StatementParser,
    TimestampPrecision, TransactionKind,
};
use mk_parsers::BcaStatementParser;
use rust_decimal::dec;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn expect_parsed(outcome: &ParseOutcome) -> Result<&ParsedTransaction, Box<dyn std::error::Error>> {
    match outcome {
        ParseOutcome::Parsed(tx) => Ok(tx),
        other => Err(format!("expected ParseOutcome::Parsed, got {other:?}").into()),
    }
}

#[test]
fn parses_canonical_sample_statement_csv_exact_decimals() -> TestResult {
    let bytes = include_bytes!("../../../../fixtures/anonymized/bca/sample-statement.csv");
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(bytes)?;

    assert_eq!(result.format, "bca_csv");
    assert_eq!(result.rows.len(), 4);

    let r0 = expect_parsed(&result.rows[0].outcome)?;
    assert_eq!(
        r0.occurred_at,
        Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
            .single()
            .ok_or("bad date")?
    );
    assert_eq!(r0.posted_at, Some(r0.occurred_at));
    assert_eq!(r0.timestamp_precision, TimestampPrecision::DateOnly);
    assert_eq!(r0.amount.amount(), dec!(101000.00));
    assert_eq!(r0.amount.currency(), Currency::Idr);
    assert_eq!(r0.kind, TransactionKind::Expense);
    assert_eq!(r0.balance_after, Some(dec!(4899000.00)));
    assert!(r0.is_shopeepay_va);
    assert_eq!(r0.provider_ref.as_deref(), Some("0112/FTSCY/WS95011"));
    assert_eq!(r0.merchant.as_deref(), Some("ShopeePay VA"));
    assert_eq!(r0.source, IngestionSource::StatementCsv);
    assert_eq!(
        r0.memo,
        "TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000"
    );

    let r1 = expect_parsed(&result.rows[1].outcome)?;
    assert_eq!(r1.amount.amount(), dec!(35000.00));
    assert_eq!(r1.kind, TransactionKind::Expense);
    assert_eq!(r1.balance_after, Some(dec!(4864000.00)));
    assert!(!r1.is_shopeepay_va);
    assert_eq!(
        r1.merchant.as_deref(),
        Some("WARUNG KOPI NUSANTARA JAKARTA")
    );

    let r2 = expect_parsed(&result.rows[2].outcome)?;
    assert_eq!(r2.amount.amount(), dec!(12500000.00));
    assert_eq!(r2.kind, TransactionKind::Income);
    assert_eq!(r2.balance_after, Some(dec!(17364000.00)));
    assert!(!r2.is_shopeepay_va);
    assert_eq!(r2.merchant.as_deref(), Some("PT CONTOH MAKMUR GAJI"));

    let r3 = expect_parsed(&result.rows[3].outcome)?;
    assert_eq!(r3.amount.amount(), dec!(15000.00));
    assert_eq!(r3.kind, TransactionKind::Expense);
    assert_eq!(r3.balance_after, Some(dec!(17349000.00)));
    assert!(!r3.is_shopeepay_va);
    assert_eq!(r3.merchant, None);
    assert_eq!(r3.memo, "BIAYA ADM");

    Ok(())
}

#[test]
fn parses_klikbca_international_csv_with_headers_footers_and_multiline() -> TestResult {
    let bytes = include_bytes!("../../../../fixtures/anonymized/bca/klikbca-international.csv");
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(bytes)?;

    assert_eq!(result.format, "bca_csv");
    assert_eq!(result.opening_balance, Some(dec!(5000000.00)));
    assert_eq!(result.closing_balance, Some(dec!(6421250.50)));
    assert_eq!(result.rows.len(), 6);

    let r0 = expect_parsed(&result.rows[0].outcome)?;
    assert!(r0.is_shopeepay_va);
    assert_eq!(r0.amount.amount(), dec!(101000.00));

    // DD/MM date inferred from Periode header year 2026
    let r1 = expect_parsed(&result.rows[1].outcome)?;
    assert_eq!(
        r1.occurred_at,
        Utc.with_ymd_and_hms(2026, 12, 3, 0, 0, 0)
            .single()
            .ok_or("bad date")?
    );
    assert_eq!(r1.amount.amount(), dec!(35250.00));

    // Multi-line quoted description merged into single row and normalized memo
    let r3 = expect_parsed(&result.rows[3].outcome)?;
    assert_eq!(
        r3.memo,
        "TRSF E-BANKING DB 1012/FTSCY/WS95099 TOKO ELEKTRONIK CONTOH"
    );
    assert_eq!(r3.provider_ref.as_deref(), Some("1012/FTSCY/WS95099"));
    assert_eq!(r3.amount.amount(), dec!(178000.00));

    // Cent precision preserved
    let r4 = expect_parsed(&result.rows[4].outcome)?;
    assert_eq!(r4.kind, TransactionKind::Income);
    assert_eq!(r4.amount.amount(), dec!(500.50));
    assert_eq!(r4.balance_after, Some(dec!(6436250.50)));

    let r5 = expect_parsed(&result.rows[5].outcome)?;
    assert_eq!(r5.balance_after, Some(dec!(6421250.50)));

    Ok(())
}

#[test]
fn parses_five_column_merged_amount_direction_csv() -> TestResult {
    let csv = concat!(
        "Tanggal,Keterangan,Cabang,Jumlah,Saldo\n",
        "10/12/2026,\"DEBIT CARD SUPERINDO KEMANG\",0000,\"250,000.00 DB\",\"4,750,000.00\"\n",
        "11/12/2026,\"BI-FAST CR GAJI TAMBAHAN\",0000,\"1,500,000.00 CR\",\"6,250,000.00\"\n",
        "12/12/2026,\"QRIS WARUNG TEGAL\",0000,50.000,00 DB,6.200.000,00\n",
    );
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(csv.as_bytes())?;

    assert_eq!(result.rows.len(), 3);
    let r0 = expect_parsed(&result.rows[0].outcome)?;
    assert_eq!(r0.kind, TransactionKind::Expense);
    assert_eq!(r0.amount.amount(), dec!(250000.00));
    assert_eq!(r0.balance_after, Some(dec!(4750000.00)));

    let r1 = expect_parsed(&result.rows[1].outcome)?;
    assert_eq!(r1.kind, TransactionKind::Income);
    assert_eq!(r1.amount.amount(), dec!(1500000.00));
    assert_eq!(r1.balance_after, Some(dec!(6250000.00)));

    let r2 = expect_parsed(&result.rows[2].outcome)?;
    assert_eq!(r2.kind, TransactionKind::Expense);
    assert_eq!(r2.amount.amount(), dec!(50000.00));
    assert_eq!(r2.balance_after, Some(dec!(6200000.00)));

    Ok(())
}

#[test]
fn parses_dd_mm_cross_year_periode_and_pend_rows() -> TestResult {
    let csv = concat!(
        "Periode,20/12/2025 - 19/01/2026\n",
        "Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo\n",
        "28/12,\"QRIS 2812 KOPI MALAM\",0000,\"40,000.00\",DB,\"4,960,000.00\"\n",
        "02/01,\"QRIS 0201 SARAPAN PAGI\",0000,\"25,000.00\",DB,\"4,935,000.00\"\n",
        "PEND,\"QRIS 0301 WARUNG BAKSO SOLO\",0000,\"28,000.00\",DB,\"-\"\n",
    );
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(csv.as_bytes())?;

    assert_eq!(result.rows.len(), 3);
    let r0 = expect_parsed(&result.rows[0].outcome)?;
    assert_eq!(
        r0.occurred_at,
        Utc.with_ymd_and_hms(2025, 12, 28, 0, 0, 0)
            .single()
            .ok_or("bad date")?
    );

    let r1 = expect_parsed(&result.rows[1].outcome)?;
    assert_eq!(
        r1.occurred_at,
        Utc.with_ymd_and_hms(2026, 1, 2, 0, 0, 0)
            .single()
            .ok_or("bad date")?
    );

    let r2 = expect_parsed(&result.rows[2].outcome)?;
    assert_eq!(
        r2.occurred_at,
        Utc.with_ymd_and_hms(2026, 1, 3, 0, 0, 0)
            .single()
            .ok_or("bad date")?
    );
    assert_eq!(r2.posted_at, None);
    assert_eq!(r2.balance_after, None);

    Ok(())
}

#[test]
fn parses_unquoted_multiline_continuation_and_utf8_bom_crlf() -> TestResult {
    let sample = include_str!("../../../../fixtures/anonymized/bca/sample-statement.csv");
    let bom_crlf = format!("\u{FEFF}{}", sample.replace('\n', "\r\n"));
    let parser = BcaStatementParser::new();

    let plain_res = parser.parse_csv(sample.as_bytes())?;
    let bom_res = parser.parse_csv(bom_crlf.as_bytes())?;

    assert_eq!(plain_res.rows.len(), bom_res.rows.len());
    for (p, b) in plain_res.rows.iter().zip(bom_res.rows.iter()) {
        assert_eq!(p.outcome, b.outcome);
    }

    let unquoted_cont = concat!(
        "Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo\n",
        "14/12/2026,\"TRSF E-BANKING DB\",0000,\"120,000.00\",DB,\"4,880,000.00\"\n",
        ",\"1412/FTSCY/WS95044 TOKOPEDIA BELANJA\",,,,\n",
    );
    let cont_res = parser.parse_csv(unquoted_cont.as_bytes())?;
    assert_eq!(cont_res.rows.len(), 1);
    let tx = expect_parsed(&cont_res.rows[0].outcome)?;
    assert_eq!(tx.provider_ref.as_deref(), Some("1412/FTSCY/WS95044"));
    assert_eq!(
        tx.memo,
        "TRSF E-BANKING DB 1412/FTSCY/WS95044 TOKOPEDIA BELANJA"
    );

    Ok(())
}

#[test]
fn handles_malformed_rows_csv_without_aborting_valid_rows() -> TestResult {
    let bytes = include_bytes!("../../../../fixtures/anonymized/bca/malformed-rows.csv");
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(bytes)?;

    assert_eq!(result.rows.len(), 6);
    let mut parsed_count = 0usize;
    let mut review_count = 0usize;
    for (expected_idx, row) in result.rows.iter().enumerate() {
        assert_eq!(row.row_index, expected_idx);
        match &row.outcome {
            ParseOutcome::Parsed(_) => parsed_count += 1,
            ParseOutcome::NeedsReview {
                reason,
                raw_excerpt,
            } => {
                assert!(!reason.is_empty());
                assert!(!raw_excerpt.is_empty());
                review_count += 1;
            }
            ParseOutcome::IgnoredPromo { .. } => {
                return Err("unexpected IgnoredPromo in BCA CSV".into());
            }
        }
    }
    assert_eq!(parsed_count, 2);
    assert_eq!(review_count, 4);

    Ok(())
}

#[test]
fn handles_header_only_and_rejects_empty_or_binary_csv() -> TestResult {
    let parser = BcaStatementParser::new();

    let header_only = b"Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo\n";
    let empty_res = parser.parse_csv(header_only)?;
    assert_eq!(empty_res.format, "bca_csv");
    assert!(empty_res.rows.is_empty());

    assert!(matches!(
        parser.parse_csv(b""),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parser.parse_csv(b"   \n\t\r\n"),
        Err(DomainError::InvalidFormat(_))
    ));
    let png_magic = [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF];
    assert!(matches!(
        parser.parse_csv(&png_magic),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parser.parse_csv(b"random garbage with no headers or dates"),
        Err(DomainError::InvalidFormat(_))
    ));

    Ok(())
}

#[test]
fn parses_500_row_synthetic_csv_fast_with_exact_balance() -> TestResult {
    let bytes = include_bytes!("../../../../fixtures/anonymized/bca/synthetic-500-rows.csv");
    let parser = BcaStatementParser::new();

    let start = Instant::now();
    let result = parser.parse_csv(bytes)?;
    let elapsed_ms = start.elapsed().as_millis();

    assert_eq!(result.rows.len(), 500);
    let mut balance = dec!(50000000.00);
    let mut shopeepay_count = 0usize;
    for row in &result.rows {
        let tx = expect_parsed(&row.outcome)?;
        match tx.kind {
            TransactionKind::Income => balance += tx.amount.amount(),
            TransactionKind::Expense => balance -= tx.amount.amount(),
            TransactionKind::Transfer => return Err("unexpected transfer kind".into()),
        }
        assert_eq!(tx.balance_after, Some(balance));
        if tx.is_shopeepay_va {
            shopeepay_count += 1;
        }
    }
    assert_eq!(balance, dec!(52662449.25));
    assert_eq!(shopeepay_count, 1);

    let max_ms = if cfg!(debug_assertions) { 500 } else { 100 };
    assert!(
        elapsed_ms < max_ms,
        "500-row parse took {elapsed_ms}ms (limit {max_ms}ms)"
    );

    Ok(())
}

#[test]
fn provider_ref_rejects_dates_and_plain_words_and_extracts_full_refs() -> TestResult {
    let csv = concat!(
        "Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo\n",
        "01/12/2026,\"TAGIHAN 2026/12/01 LISTRIK\",0000,\"250,000.00\",DB,\"4,750,000.00\"\n",
        "02/12/2026,\"REF TRANSFER\",0000,\"100,000.00\",DB,\"4,650,000.00\"\n",
        "03/12/2026,\"REF: PEMBAYARAN\",0000,\"50,000.00\",DB,\"4,600,000.00\"\n",
        "04/12/2026,\"TRSF E-BANKING DB 0112/ftscy/ws95011 TOKO A\",0000,\"10,000.00\",DB,\"4,590,000.00\"\n",
        "05/12/2026,\"TRSF E-BANKING DB 0112/FTSCY/WS95011-01 TOKO B\",0000,\"20,000.00\",DB,\"4,570,000.00\"\n",
        "06/12/2026,\"TRSF E-BANKING DB 0112/FTSCY/WS95011/EXTRA TOKO C\",0000,\"30,000.00\",DB,\"4,540,000.00\"\n",
        "07/12/2026,\"PEMBAYARAN REF: INV-2026-001\",0000,\"40,000.00\",DB,\"4,500,000.00\"\n",
        "08/12/2026,\"PEMBAYARAN REF 12345678\",0000,\"50,000.00\",DB,\"4,450,000.00\"\n",
        "09/12/2026,\"TAGIHAN 2026/12/01 0912/FTSCY/WS95099\",0000,\"60,000.00\",DB,\"4,390,000.00\"\n",
    );
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(csv.as_bytes())?;

    assert_eq!(result.rows.len(), 9);
    let expected_refs: [Option<&str>; 9] = [
        None,
        None,
        None,
        Some("0112/FTSCY/WS95011"),
        Some("0112/FTSCY/WS95011-01"),
        Some("0112/FTSCY/WS95011/EXTRA"),
        Some("INV-2026-001"),
        Some("12345678"),
        Some("0912/FTSCY/WS95099"),
    ];
    for (idx, expected) in expected_refs.iter().enumerate() {
        let tx = expect_parsed(&result.rows[idx].outcome)?;
        assert_eq!(
            tx.provider_ref.as_deref(),
            *expected,
            "row {idx} memo: {}",
            tx.memo
        );
    }

    Ok(())
}

#[test]
fn headerless_malformed_date_prefixed_rows_emit_needs_review_and_skip_metadata() -> TestResult {
    let csv = concat!(
        "No. Rekening : 1234567890\n",
        "Nama : CONTOH PENGGUNA\n",
        "Periode : 01/12/2026 - 05/12/2026\n",
        "06/12/2026,\"BARIS KOLOM KURANG\"\n",
        "99/99/2026,\"BAD\"\n",
    );
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(csv.as_bytes())?;

    assert_eq!(result.rows.len(), 2);
    for row in &result.rows {
        assert!(
            matches!(row.outcome, ParseOutcome::NeedsReview { .. }),
            "expected NeedsReview, got {:?}",
            row.outcome
        );
    }

    Ok(())
}

#[test]
fn invalid_direction_token_reports_clear_direction_error() -> TestResult {
    let bytes = include_bytes!("../../../../fixtures/anonymized/bca/malformed-rows.csv");
    let parser = BcaStatementParser::new();
    let result = parser.parse_csv(bytes)?;

    let row = &result.rows[3];
    match &row.outcome {
        ParseOutcome::NeedsReview { reason, .. } => {
            assert!(
                reason.to_ascii_lowercase().contains("direction"),
                "expected direction error reason, got: {reason}"
            );
            assert!(
                reason.contains("XX"),
                "expected offending token XX in reason, got: {reason}"
            );
        }
        other => return Err(format!("expected NeedsReview for XX row, got {other:?}").into()),
    }

    Ok(())
}
