use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};
use mk_domain::{
    Currency, DomainError, IngestionSource, ParseOutcome, ParsedTransaction, StatementParser,
    TimestampPrecision, TransactionKind,
};
use mk_parsers::BcaStatementParser;
use rust_decimal::dec;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const SYNTHETIC_PDF_PASSWORD: &str = "15081995";

fn expect_parsed(outcome: &ParseOutcome) -> Result<&ParsedTransaction, Box<dyn std::error::Error>> {
    match outcome {
        ParseOutcome::Parsed(tx) => Ok(tx),
        other => Err(format!("expected ParseOutcome::Parsed, got {other:?}").into()),
    }
}

fn build_synthetic_pdf_bytes(lines: &[&str]) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut doc = Document::with_version("1.4");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });

    let mut operations = vec![
        Operation::new("BT", vec![]),
        Operation::new("Tf", vec!["F1".into(), 10.into()]),
        Operation::new("Td", vec![36.into(), 756.into()]),
        Operation::new("TL", vec![14.into()]),
    ];
    for line in lines {
        operations.push(Operation::new(
            "Tj",
            vec![Object::string_literal((*line).to_string())],
        ));
        operations.push(Operation::new("T*", vec![]));
    }
    operations.push(Operation::new("ET", vec![]));

    let content = Content { operations };
    let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode()?));
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! {
            "F1" => font_id,
        },
    });
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => resources_id,
        "Contents" => content_id,
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);

    let mut out = Vec::new();
    doc.save_to(&mut out)?;
    Ok(out)
}

#[test]
fn parses_unencrypted_estatement_pdf_with_csv_parity() -> TestResult {
    let pdf_bytes =
        include_bytes!("../../../../fixtures/anonymized/bca/sample-estatement-unencrypted.pdf");
    let csv_bytes = include_bytes!("../../../../fixtures/anonymized/bca/sample-statement.csv");
    let parser = BcaStatementParser::new();

    let pdf_res = parser.parse_pdf(pdf_bytes, None)?;
    let csv_res = parser.parse_csv(csv_bytes)?;

    assert_eq!(pdf_res.format, "bca_pdf");
    assert_eq!(pdf_res.opening_balance, Some(dec!(5000000.00)));
    assert_eq!(pdf_res.closing_balance, Some(dec!(17349000.00)));
    assert_eq!(pdf_res.rows.len(), 4);
    assert_eq!(pdf_res.rows.len(), csv_res.rows.len());

    for (pdf_row, csv_row) in pdf_res.rows.iter().zip(csv_res.rows.iter()) {
        let p = expect_parsed(&pdf_row.outcome)?;
        let c = expect_parsed(&csv_row.outcome)?;

        assert_eq!(p.source, IngestionSource::StatementPdf);
        assert_eq!(p.timestamp_precision, TimestampPrecision::DateOnly);
        assert_eq!(p.amount.currency(), Currency::Idr);

        // Cross-format CSV <-> PDF parity required for deduplication
        assert_eq!(p.occurred_at, c.occurred_at);
        assert_eq!(p.posted_at, c.posted_at);
        assert_eq!(p.amount, c.amount);
        assert_eq!(p.kind, c.kind);
        assert_eq!(p.memo, c.memo);
        assert_eq!(p.provider_ref, c.provider_ref);
        assert_eq!(p.balance_after, c.balance_after);
        assert_eq!(p.is_shopeepay_va, c.is_shopeepay_va);
        assert_eq!(p.merchant, c.merchant);
    }

    Ok(())
}

#[test]
fn parses_encrypted_estatement_pdf_and_matches_unencrypted() -> TestResult {
    let enc_bytes =
        include_bytes!("../../../../fixtures/anonymized/bca/sample-estatement-encrypted.pdf");
    let plain_bytes =
        include_bytes!("../../../../fixtures/anonymized/bca/sample-estatement-unencrypted.pdf");
    let parser = BcaStatementParser::new();

    let enc_res = parser.parse_pdf(enc_bytes, Some(SYNTHETIC_PDF_PASSWORD))?;
    let plain_res = parser.parse_pdf(plain_bytes, None)?;

    assert_eq!(enc_res.format, "bca_pdf");
    assert_eq!(enc_res.opening_balance, plain_res.opening_balance);
    assert_eq!(enc_res.closing_balance, plain_res.closing_balance);
    assert_eq!(enc_res.rows.len(), plain_res.rows.len());
    for (e, p) in enc_res.rows.iter().zip(plain_res.rows.iter()) {
        assert_eq!(e.outcome, p.outcome);
    }

    let serialized = serde_json::to_string(&enc_res)?;
    assert!(!serialized.contains(SYNTHETIC_PDF_PASSWORD));

    Ok(())
}

#[test]
fn rejects_missing_and_wrong_passwords_without_secret_leak() -> TestResult {
    let enc_bytes =
        include_bytes!("../../../../fixtures/anonymized/bca/sample-estatement-encrypted.pdf");
    let parser = BcaStatementParser::new();

    assert!(matches!(
        parser.parse_pdf(enc_bytes, None),
        Err(DomainError::InvalidPassword(_))
    ));
    assert!(matches!(
        parser.parse_pdf(enc_bytes, Some("")),
        Err(DomainError::InvalidPassword(_))
    ));

    let canary = "CANARY_WRONG_PWD_998877";
    let err = parser
        .parse_pdf(enc_bytes, Some(canary))
        .err()
        .ok_or("expected InvalidPassword error")?;
    assert!(matches!(err, DomainError::InvalidPassword(_)));
    assert!(!err.to_string().contains(canary));

    Ok(())
}

#[test]
fn unencrypted_pdf_accepts_extra_password_without_echoing_it() -> TestResult {
    let plain_bytes =
        include_bytes!("../../../../fixtures/anonymized/bca/sample-estatement-unencrypted.pdf");
    let parser = BcaStatementParser::new();

    let canary = "CANARY_EXTRA_PWD_554433";
    let res = parser.parse_pdf(plain_bytes, Some(canary))?;
    assert_eq!(res.rows.len(), 4);

    let serialized = serde_json::to_string(&res)?;
    assert!(!serialized.contains(canary));

    Ok(())
}

#[test]
fn rejects_empty_and_corrupt_pdfs() -> TestResult {
    let parser = BcaStatementParser::new();
    assert!(matches!(
        parser.parse_pdf(b"", None),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parser.parse_pdf(b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog", None),
        Err(DomainError::InvalidFormat(_))
    ));
    assert!(matches!(
        parser.parse_pdf(b"not a pdf at all", None),
        Err(DomainError::InvalidFormat(_))
    ));
    Ok(())
}

#[test]
fn handles_header_only_pdf_and_mixed_malformed_lines() -> TestResult {
    let parser = BcaStatementParser::new();

    let header_only_pdf = build_synthetic_pdf_bytes(&[
        "PT BANK CENTRAL ASIA TBK",
        "REKENING TAHAPAN BCA - E-STATEMENT",
        "PERIODE : DESEMBER 2026",
        "SALDO AWAL : 3.000.000,00",
        "TANGGAL  KETERANGAN  CBG  MUTASI  SALDO",
        "SALDO AKHIR : 3.000.000,00",
    ])?;
    let empty_res = parser.parse_pdf(&header_only_pdf, None)?;
    assert_eq!(empty_res.format, "bca_pdf");
    assert_eq!(empty_res.opening_balance, Some(dec!(3000000.00)));
    assert_eq!(empty_res.closing_balance, Some(dec!(3000000.00)));
    assert!(empty_res.rows.is_empty());

    let mixed_pdf = build_synthetic_pdf_bytes(&[
        "PT BANK CENTRAL ASIA TBK",
        "PERIODE : DESEMBER 2026",
        "02/12/2026 QRIS 0212 WARUNG KOPI NUSANTARA 0000 35.000,00 DB 4.965.000,00",
        "99/99/2026 BARIS CORRUPT BUKAN_ANGKA XX",
        "05/12/2026 BI-FAST CR TRANSFER DARI PT CONTOH",
        "LANJUTAN KETERANGAN GAJI 0000 1.000.000,00 CR 5.965.000,00",
    ])?;
    let mixed_res = parser.parse_pdf(&mixed_pdf, None)?;
    assert_eq!(mixed_res.rows.len(), 3);

    let r0 = expect_parsed(&mixed_res.rows[0].outcome)?;
    assert_eq!(r0.amount.amount(), dec!(35000.00));

    assert!(matches!(
        mixed_res.rows[1].outcome,
        ParseOutcome::NeedsReview { .. }
    ));

    let r2 = expect_parsed(&mixed_res.rows[2].outcome)?;
    assert_eq!(r2.kind, TransactionKind::Income);
    assert_eq!(r2.amount.amount(), dec!(1000000.00));
    assert!(r2.memo.contains("LANJUTAN KETERANGAN GAJI"));

    Ok(())
}

#[test]
fn parses_cc_paylater_pdf_lines() -> TestResult {
    let parser = BcaStatementParser::new();
    let cc_pdf = build_synthetic_pdf_bytes(&[
        "PT BANK CENTRAL ASIA TBK",
        "KARTU KREDIT BCA - E-STATEMENT",
        "PERIODE : DESEMBER 2026",
        "01/12 02/12 TOKOPEDIA JAKARTA 150.000,00",
        "10/12 10/12 PEMBAYARAN - AUTO DEBET 150.000,00 CR",
    ])?;
    let res = parser.parse_pdf(&cc_pdf, None)?;
    assert_eq!(res.rows.len(), 2);

    let charge = expect_parsed(&res.rows[0].outcome)?;
    assert_eq!(charge.kind, TransactionKind::Expense);
    assert_eq!(charge.amount.amount(), dec!(150000.00));
    assert_eq!(charge.memo, "TOKOPEDIA JAKARTA");

    let payment = expect_parsed(&res.rows[1].outcome)?;
    assert_eq!(payment.kind, TransactionKind::Income);
    assert_eq!(payment.amount.amount(), dec!(150000.00));

    Ok(())
}
