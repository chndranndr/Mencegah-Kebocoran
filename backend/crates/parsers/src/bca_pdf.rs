//! Pure-Rust myBCA / KlikBCA PDF e-Statement parser.
//!
//! Security invariants:
//! - Encrypted PDFs are decrypted strictly in RAM using `zeroize::Zeroizing<String>`.
//! - Passwords are dropped immediately after decryption and NEVER logged, persisted,
//!   or echoed inside error messages or `raw_payload`.
//! - Never calls `doc.decrypt` when `!doc.is_encrypted()`.
//! - Zero binary floating-point types or operations are used.

use std::collections::BTreeMap;

use chrono::{Datelike, NaiveDate, Utc};
use lopdf::content::Content;
use lopdf::{Document, Encoding, Object, ObjectId};
use mk_domain::{
    Currency, DomainError, IngestionSource, Money, ParseOutcome, ParsedTransaction,
    StatementParseResult, StatementRowOutcome, TimestampPrecision,
};
use rust_decimal::Decimal;
use zeroize::Zeroizing;

use crate::bca_common::{
    detect_shopeepay_va, extract_merchant, extract_provider_ref, looks_like_date_token,
    normalize_memo, parse_amount_and_direction, parse_bca_date, parse_currency_hint,
    parse_dd_mm_yyyy, parse_direction_token, parse_periode_header, safe_excerpt, PeriodContext,
};
use crate::decimal::parse_bca_decimal;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum YCoord {
    Int(i64),
    RealBits(u32),
}

/// Parses a Bank BCA PDF e-Statement (Tabungan/Giro or Kartu Kredit/Paylater).
pub(crate) fn parse_bca_pdf(
    input: &[u8],
    password: Option<&str>,
) -> Result<StatementParseResult, DomainError> {
    if input.is_empty() {
        return Err(DomainError::InvalidFormat("empty PDF document".to_string()));
    }

    let mut doc = Document::load_mem(input)
        .map_err(|_| DomainError::InvalidFormat("invalid or corrupted PDF document".to_string()))?;

    if doc.is_encrypted() {
        let Some(raw_pwd) = password else {
            return Err(DomainError::InvalidPassword(
                "PDF is password-protected; password required".to_string(),
            ));
        };
        if raw_pwd.is_empty() {
            return Err(DomainError::InvalidPassword(
                "PDF is password-protected; password required".to_string(),
            ));
        }

        // Wrap strictly in zeroized RAM buffer and drop immediately after decrypt.
        let transient_pwd = Zeroizing::new(raw_pwd.to_owned());
        let decrypt_result = doc.decrypt(transient_pwd.as_str());
        drop(transient_pwd);

        if decrypt_result.is_err() {
            return Err(DomainError::InvalidPassword(
                "invalid PDF password".to_string(),
            ));
        }
    }

    let lines = extract_pdf_lines(&doc);
    if lines.is_empty() {
        return Err(DomainError::InvalidFormat(
            "PDF contains no readable text content".to_string(),
        ));
    }

    parse_bca_pdf_lines(&lines)
}

/// Custom content-stream line extractor that respects `T*`, `Td`, `TD`, `Tm`, `'`, `"`, and `ET`.
///
/// `lopdf::Document::extract_text` ignores `T*`/`Td`/`Tm` and concatenates single `BT...ET` blocks
/// into one line, which breaks `tests/e2e/lib/pdf.mjs` and many real myBCA PDFs.
fn extract_pdf_lines(doc: &Document) -> Vec<String> {
    let mut all_lines: Vec<String> = Vec::new();
    for (_page_num, page_id) in doc.get_pages() {
        let Ok(content_bytes) = doc.get_page_content(page_id) else {
            continue;
        };
        let encodings = load_page_font_encodings(doc, page_id);
        match Content::decode(&content_bytes) {
            Ok(content) => {
                extract_lines_from_operations(&content, &encodings, &mut all_lines);
            }
            Err(_) => {
                extract_lines_fallback_literal_tj(&content_bytes, &mut all_lines);
            }
        }
    }
    all_lines
}

fn load_page_font_encodings(doc: &Document, page_id: ObjectId) -> BTreeMap<Vec<u8>, Encoding<'_>> {
    let mut map: BTreeMap<Vec<u8>, Encoding> = BTreeMap::new();
    let Ok(fonts) = doc.get_page_fonts(page_id) else {
        return map;
    };
    for (font_name, font_dict) in fonts {
        if let Ok(enc) = font_dict.get_font_encoding(doc) {
            map.insert(font_name, enc);
        }
    }
    map
}

fn extract_lines_from_operations(
    content: &Content,
    encodings: &BTreeMap<Vec<u8>, Encoding>,
    out_lines: &mut Vec<String>,
) {
    let mut current_encoding: Option<&Encoding> = None;
    let mut current_line = String::new();
    let mut last_tm_y: Option<YCoord> = None;

    for operation in &content.operations {
        match operation.operator.as_ref() {
            "Tf" => {
                if let Some(Object::Name(font_name)) = operation.operands.first() {
                    current_encoding = encodings.get(font_name);
                }
            }
            "Tj" => {
                if let Some(Object::String(bytes, _)) = operation.operands.first() {
                    current_line.push_str(&decode_pdf_bytes(current_encoding, bytes));
                }
            }
            "TJ" => {
                if let Some(Object::Array(items)) = operation.operands.first() {
                    for item in items {
                        match item {
                            Object::String(bytes, _) => {
                                current_line.push_str(&decode_pdf_bytes(current_encoding, bytes));
                            }
                            Object::Integer(adjust) if *adjust < -100 => {
                                current_line.push(' ');
                            }
                            _ => {}
                        }
                    }
                }
            }
            "T*" => {
                flush_line(&mut current_line, out_lines);
            }
            "'" => {
                flush_line(&mut current_line, out_lines);
                if let Some(Object::String(bytes, _)) = operation.operands.first() {
                    current_line.push_str(&decode_pdf_bytes(current_encoding, bytes));
                }
            }
            "\"" => {
                flush_line(&mut current_line, out_lines);
                if let Some(Object::String(bytes, _)) = operation.operands.get(2) {
                    current_line.push_str(&decode_pdf_bytes(current_encoding, bytes));
                }
            }
            "Td" | "TD" => {
                if let Some(ty) = operation.operands.get(1) {
                    if is_nonzero_operand(ty) {
                        flush_line(&mut current_line, out_lines);
                    }
                }
            }
            "Tm" => {
                if let Some(y_obj) = operation.operands.get(5) {
                    if let Some(new_y) = operand_to_ycoord(y_obj) {
                        if last_tm_y.is_some() && last_tm_y != Some(new_y) {
                            flush_line(&mut current_line, out_lines);
                        }
                        last_tm_y = Some(new_y);
                    }
                }
            }
            "ET" => {
                flush_line(&mut current_line, out_lines);
                last_tm_y = None;
            }
            _ => {}
        }
    }

    flush_line(&mut current_line, out_lines);
}

fn decode_pdf_bytes(encoding: Option<&Encoding>, bytes: &[u8]) -> String {
    if let Some(enc) = encoding {
        if let Ok(decoded) = Document::decode_text(enc, bytes) {
            return decoded;
        }
    }
    bytes.iter().map(|&b| char::from(b)).collect()
}

fn is_nonzero_operand(obj: &Object) -> bool {
    match obj {
        Object::Integer(i) => *i != 0,
        Object::Real(r) => (r.to_bits() & 0x7fff_ffff) != 0,
        _ => false,
    }
}

fn operand_to_ycoord(obj: &Object) -> Option<YCoord> {
    match obj {
        Object::Integer(i) => Some(YCoord::Int(*i)),
        Object::Real(r) => Some(YCoord::RealBits(r.to_bits())),
        _ => None,
    }
}

fn flush_line(current_line: &mut String, out_lines: &mut Vec<String>) {
    let trimmed = current_line.trim();
    if !trimmed.is_empty() {
        out_lines.push(trimmed.to_string());
    }
    current_line.clear();
}

/// Fallback scanner for quirks where `Content::decode` fails on simple `(...) Tj` streams.
fn extract_lines_fallback_literal_tj(bytes: &[u8], out_lines: &mut Vec<String>) {
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            i += 1;
            let mut literal = Vec::new();
            let mut depth = 1usize;
            while i < bytes.len() && depth > 0 {
                match bytes[i] {
                    b'\\' if i + 1 < bytes.len() => {
                        i += 1;
                        let ch = match bytes[i] {
                            b'n' => b'\n',
                            b'r' => b'\r',
                            b't' => b'\t',
                            other => other,
                        };
                        literal.push(ch);
                        i += 1;
                    }
                    b'(' => {
                        depth += 1;
                        literal.push(b'(');
                        i += 1;
                    }
                    b')' => {
                        depth -= 1;
                        if depth > 0 {
                            literal.push(b')');
                        }
                        i += 1;
                    }
                    b => {
                        literal.push(b);
                        i += 1;
                    }
                }
            }
            let text: String = literal.into_iter().map(char::from).collect();
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                out_lines.push(trimmed.to_string());
            }
        } else {
            i += 1;
        }
    }
}

fn parse_bca_pdf_lines(lines: &[String]) -> Result<StatementParseResult, DomainError> {
    let mut period: Option<PeriodContext> = None;
    let mut currency = Currency::Idr;
    let mut opening_balance: Option<Decimal> = None;
    let mut closing_balance: Option<Decimal> = None;
    let mut is_cc_or_paylater = false;
    let mut saw_statement_marker = false;

    let mut raw_entries: Vec<String> = Vec::new();
    let mut current_entry: Option<String> = None;

    for raw_line in lines {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let upper = line.to_ascii_uppercase();

        if upper.contains("KARTU KREDIT") || upper.contains("PAYLATER BCA") {
            is_cc_or_paylater = true;
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            continue;
        }

        if upper.starts_with("PERIODE") || upper.starts_with("PERIOD") {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            if let Some(ctx) = parse_periode_header(line) {
                period = Some(ctx);
            }
            continue;
        }

        if upper.starts_with("MATA UANG") || upper.starts_with("CURRENCY") {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            if let Some(cur) = parse_currency_hint(line) {
                currency = cur;
            }
            continue;
        }

        if upper.starts_with("SALDO AWAL") || upper.starts_with("OPENING BALANCE") {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            if let Some(val) = extract_trailing_decimal(line) {
                opening_balance = Some(val);
            }
            continue;
        }

        if upper.starts_with("SALDO AKHIR")
            || upper.starts_with("CLOSING BALANCE")
            || upper.starts_with("ENDING BALANCE")
        {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            if let Some(val) = extract_trailing_decimal(line) {
                closing_balance = Some(val);
            }
            continue;
        }

        if is_pdf_header_or_footer(&upper) {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            continue;
        }

        let first_token = line.split_whitespace().next().unwrap_or("");
        if looks_like_date_token(first_token) {
            saw_statement_marker = true;
            flush_entry(&mut current_entry, &mut raw_entries);
            current_entry = Some(line.to_string());
        } else if let Some(entry) = current_entry.as_mut() {
            entry.push('\n');
            entry.push_str(line);
        }
    }

    flush_entry(&mut current_entry, &mut raw_entries);

    if !saw_statement_marker
        && raw_entries.is_empty()
        && opening_balance.is_none()
        && closing_balance.is_none()
    {
        return Err(DomainError::InvalidFormat(
            "unrecognized BCA PDF statement format".to_string(),
        ));
    }

    let fallback_year = infer_fallback_year_from_entries(&raw_entries, period.as_ref());
    let mut rows: Vec<StatementRowOutcome> = Vec::with_capacity(raw_entries.len());
    let mut last_date: Option<NaiveDate> = None;

    for (row_index, raw_payload) in raw_entries.into_iter().enumerate() {
        let outcome = parse_pdf_entry(
            &raw_payload,
            currency,
            period.as_ref(),
            &mut last_date,
            fallback_year,
            is_cc_or_paylater,
        );
        rows.push(StatementRowOutcome {
            row_index,
            raw_payload,
            outcome,
        });
    }

    Ok(StatementParseResult {
        format: "bca_pdf".to_string(),
        opening_balance,
        closing_balance,
        rows,
    })
}

fn flush_entry(current_entry: &mut Option<String>, raw_entries: &mut Vec<String>) {
    if let Some(entry) = current_entry.take() {
        if !entry.trim().is_empty() {
            raw_entries.push(entry);
        }
    }
}

fn is_pdf_header_or_footer(upper: &str) -> bool {
    upper.starts_with("PT BANK CENTRAL ASIA")
        || upper.starts_with("REKENING TAHAPAN")
        || upper.starts_with("REKENING GIRO")
        || upper.starts_with("NO. REKENING")
        || upper.starts_with("NO REKENING")
        || upper.starts_with("NOMOR REKENING")
        || upper.starts_with("HALAMAN")
        || upper.starts_with("TANGGAL")
        || upper.starts_with("TGL.")
        || upper.starts_with("MUTASI CR")
        || upper.starts_with("MUTASI DB")
        || upper.starts_with("MUTASI KREDIT")
        || upper.starts_with("MUTASI DEBET")
        || upper.starts_with("MUTASI DEBIT")
        || upper.starts_with("TOTAL KREDIT")
        || upper.starts_with("TOTAL DEBET")
        || upper.starts_with("TOTAL DEBIT")
        || upper.starts_with("BERSAMBUNG KE HALAMAN")
        || upper.starts_with("E-STATEMENT")
        || upper.starts_with("KCP ")
        || upper.starts_with("CABANG :")
        || upper.starts_with("NAMA :")
        || upper.starts_with("CATATAN")
        || upper.starts_with("APABILA NASABAH")
}

fn extract_trailing_decimal(line: &str) -> Option<Decimal> {
    for token in line.split_whitespace().rev() {
        let cleaned = token.trim_matches(|c: char| matches!(c, ':' | ';' | ','));
        if let Ok(val) = parse_bca_decimal(cleaned) {
            return Some(val);
        }
    }
    None
}

fn infer_fallback_year_from_entries(entries: &[String], period: Option<&PeriodContext>) -> i32 {
    if let Some(p) = period {
        return p.end_year;
    }
    for entry in entries {
        if let Some(tok) = entry.split_whitespace().next() {
            if let Some(d) = parse_dd_mm_yyyy(tok.trim()) {
                return d.year();
            }
        }
    }
    Utc::now().year()
}

/// Revisit an extracted row without retaining a password or inventing a statement year.
pub fn reparse_pdf_row(raw: &str, currency: Currency, credit_card: bool) -> ParseOutcome {
    let date = raw
        .split_whitespace()
        .next()
        .and_then(crate::bca_common::parse_dd_mm_yyyy);
    let Some(date) = date else {
        return ParseOutcome::NeedsReview {
            reason: "statement period required".into(),
            raw_excerpt: safe_excerpt(raw),
        };
    };
    parse_pdf_entry(raw, currency, None, &mut None, date.year(), credit_card)
}

fn parse_pdf_entry(
    raw_payload: &str,
    currency: Currency,
    period: Option<&PeriodContext>,
    last_date: &mut Option<NaiveDate>,
    fallback_year: i32,
    is_cc_or_paylater: bool,
) -> ParseOutcome {
    let needs_review = |reason: String| ParseOutcome::NeedsReview {
        reason,
        raw_excerpt: safe_excerpt(raw_payload),
    };

    let normalized_line = normalize_memo(raw_payload);
    let tokens: Vec<&str> = normalized_line.split_whitespace().collect();
    if tokens.len() < 3 {
        return needs_review("insufficient tokens in PDF statement row".to_string());
    }

    let date_raw = tokens[0];
    let mut desc_start = 1usize;
    let mut explicit_posted_raw: Option<&str> = None;

    // Credit card / Paylater statements often carry <TGL_TRANSAKSI> <TGL_PEMBUKUAN>.
    if is_cc_or_paylater && tokens.len() >= 4 && looks_like_date_token(tokens[1]) {
        explicit_posted_raw = Some(tokens[1]);
        desc_start = 2;
    }

    let body = tokens.get(desc_start..).unwrap_or(&[]);
    let tail = match split_pdf_numeric_tail(body, is_cc_or_paylater) {
        Ok(parts) => parts,
        Err(err) => return needs_review(err),
    };

    let memo_tokens = body.get(..tail.memo_end).unwrap_or(&[]);
    let memo = memo_tokens.join(" ");

    let (occurred_at, mut posted_at) =
        match parse_bca_date(date_raw, &memo, period, *last_date, fallback_year) {
            Ok(pair) => pair,
            Err(err) => return needs_review(err),
        };

    if let Some(post_tok) = explicit_posted_raw {
        if let Ok((post_dt, _)) = parse_bca_date(post_tok, &memo, period, *last_date, fallback_year)
        {
            posted_at = Some(post_dt);
        }
    }

    let (amount_dec, kind) = match parse_amount_and_direction(tail.amount_raw, tail.explicit_dir) {
        Ok(pair) => pair,
        Err(err) => return needs_review(err),
    };

    let amount = Money::new(amount_dec, currency);

    if posted_at.is_some() {
        *last_date = Some(occurred_at.date_naive());
    }

    let is_shopeepay_va = detect_shopeepay_va(&memo, kind);
    let provider_ref = extract_provider_ref(&memo);
    let merchant = extract_merchant(&memo, is_shopeepay_va);

    ParseOutcome::Parsed(ParsedTransaction {
        occurred_at,
        posted_at,
        timestamp_precision: TimestampPrecision::DateOnly,
        amount,
        kind,
        merchant,
        memo,
        provider_ref,
        balance_after: tail.balance_after,
        is_shopeepay_va,
        source: IngestionSource::StatementPdf,
    })
}

struct PdfNumericTail<'a> {
    memo_end: usize,
    amount_raw: &'a str,
    explicit_dir: Option<&'a str>,
    balance_after: Option<Decimal>,
}

/// Splits trailing `[CBG] <AMOUNT> <DB|CR> [<SALDO>]` (or CC/Paylater `<AMOUNT> [DB|CR]`)
/// from the tokenized transaction body.
fn split_pdf_numeric_tail<'a>(
    body: &'a [&'a str],
    is_cc_or_paylater: bool,
) -> Result<PdfNumericTail<'a>, String> {
    let n = body.len();
    if n < 2 {
        return Err("missing amount or direction in PDF row".to_string());
    }

    // Pattern 1: <KETERANGAN...> [<CBG>] <AMOUNT> <DB|CR> <SALDO>
    if n >= 3 {
        if let Ok(saldo) = parse_bca_decimal(body[n - 1]) {
            if parse_direction_token(body[n - 2]).is_some()
                && parse_bca_decimal(body[n - 3]).is_ok()
            {
                let mut memo_end = n - 3;
                if memo_end > 0 && is_branch_code(body[memo_end - 1]) {
                    memo_end -= 1;
                }
                return Ok(PdfNumericTail {
                    memo_end,
                    amount_raw: body[n - 3],
                    explicit_dir: Some(body[n - 2]),
                    balance_after: Some(saldo),
                });
            }
        }
    }

    // Pattern 2: <KETERANGAN...> [<CBG>] <AMOUNT> <DB|CR>
    if parse_direction_token(body[n - 1]).is_some() && parse_bca_decimal(body[n - 2]).is_ok() {
        let mut memo_end = n - 2;
        if memo_end > 0 && is_branch_code(body[memo_end - 1]) {
            memo_end -= 1;
        }
        return Ok(PdfNumericTail {
            memo_end,
            amount_raw: body[n - 2],
            explicit_dir: Some(body[n - 1]),
            balance_after: None,
        });
    }

    // Pattern 3: CC/Paylater charge without explicit DB/CR defaults to Expense (DB).
    if is_cc_or_paylater && parse_bca_decimal(body[n - 1]).is_ok() {
        return Ok(PdfNumericTail {
            memo_end: n - 1,
            amount_raw: body[n - 1],
            explicit_dir: Some("DB"),
            balance_after: None,
        });
    }

    Err("unrecognized amount/direction format in PDF row".to_string())
}

fn is_branch_code(token: &str) -> bool {
    token.len() == 4 && token.bytes().all(|b| b.is_ascii_digit())
}
