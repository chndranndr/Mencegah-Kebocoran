//! Pure-Rust KlikBCA CSV e-Statement parser.
//!
//! Handles:
//! - Unquoted Indonesian comma-decimals (`101.000,00`, `4.899.000,00` yielding 8 CSV tokens)
//! - RFC-4180 quoted international CSV (`"1,250,000.00"`)
//! - 5-column merged `Jumlah DB/CR` layouts
//! - Metadata headers (`No. Rekening`, `Periode`, `Mata Uang`, `Saldo Awal`)
//! - Summary footers (`Saldo Awal`, `Mutasi Kredit`, `Mutasi Debet`, `Saldo Akhir`)
//! - `DD/MM/YYYY`, `DD/MM` (cross-year safe), and `PEND` dates
//! - Multi-line quoted and unquoted continuation descriptions
//! - UTF-8 BOM and CRLF line endings
//! - Lossless `ParseOutcome::NeedsReview` fallback for malformed rows

use chrono::{Datelike, NaiveDate, Utc};
use mk_domain::{
    Currency, DomainError, IngestionSource, Money, ParseOutcome, ParsedTransaction,
    StatementParseResult, StatementRowOutcome, TimestampPrecision,
};
use rust_decimal::Decimal;

use crate::bca_common::{
    detect_shopeepay_va, extract_merchant, extract_provider_ref, looks_like_date_token,
    normalize_memo, parse_amount_and_direction, parse_bca_date, parse_currency_hint,
    parse_dd_mm_yyyy, parse_direction_token, parse_periode_header, safe_excerpt, PeriodContext,
};
use crate::decimal::parse_bca_decimal;

#[derive(Debug, Clone, Copy)]
struct CsvColumnLayout {
    has_branch: bool,
    has_separate_type_col: bool,
    has_balance_col: bool,
}

impl Default for CsvColumnLayout {
    fn default() -> Self {
        Self {
            has_branch: true,
            has_separate_type_col: true,
            has_balance_col: true,
        }
    }
}

impl CsvColumnLayout {
    fn expected_tail_len(self) -> usize {
        match (self.has_separate_type_col, self.has_balance_col) {
            (true, true) => 3,
            (true, false) | (false, true) => 2,
            (false, false) => 1,
        }
    }

    fn numeric_start(self) -> usize {
        if self.has_branch {
            3
        } else {
            2
        }
    }
}

enum PendingRow {
    Fields {
        raw_payload: String,
        fields: Vec<String>,
    },
    CsvError {
        raw_payload: String,
        reason: String,
    },
}

/// Parses a KlikBCA CSV statement byte slice into a [`StatementParseResult`].
pub(crate) fn parse_bca_csv(input: &[u8]) -> Result<StatementParseResult, DomainError> {
    if input.is_empty() {
        return Err(DomainError::InvalidFormat(
            "empty CSV statement".to_string(),
        ));
    }

    // Strip optional UTF-8 BOM.
    let without_bom = input.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(input);

    let text = std::str::from_utf8(without_bom)
        .map_err(|_| DomainError::InvalidFormat("CSV input is not valid UTF-8".to_string()))?;

    if text.trim().is_empty() {
        return Err(DomainError::InvalidFormat(
            "empty CSV statement".to_string(),
        ));
    }

    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .trim(csv::Trim::None)
        .from_reader(text.as_bytes());

    let mut in_table = false;
    let mut layout = CsvColumnLayout::default();
    let mut period: Option<PeriodContext> = None;
    let mut currency = Currency::Idr;
    let mut opening_balance: Option<Decimal> = None;
    let mut closing_balance: Option<Decimal> = None;
    let mut pending_rows: Vec<PendingRow> = Vec::new();
    let mut record = csv::StringRecord::new();

    loop {
        let start_byte = reader.position().byte() as usize;
        match reader.read_record(&mut record) {
            Ok(false) => break,
            Ok(true) => {
                let end_byte = reader.position().byte() as usize;
                let raw_line = extract_raw_slice(text, start_byte, end_byte);
                let fields: Vec<String> = record.iter().map(str::to_string).collect();

                if fields.iter().all(|f| f.trim().is_empty()) {
                    continue;
                }

                if !in_table {
                    if let Some(inferred_layout) = detect_table_header(&fields) {
                        layout = inferred_layout;
                        in_table = true;
                        continue;
                    }

                    if handle_metadata_row(
                        &fields,
                        &mut period,
                        &mut currency,
                        &mut opening_balance,
                        &mut closing_balance,
                    ) {
                        continue;
                    }

                    // Headerless CSV fallback when a row clearly starts with a date token.
                    // Short/malformed date-prefixed rows are still queued so they become
                    // NeedsReview instead of being silently dropped.
                    if fields
                        .first()
                        .is_some_and(|f| looks_like_date_token(f.trim()))
                    {
                        if fields.len() >= 4 {
                            layout = infer_headerless_layout(&fields);
                            in_table = true;
                        }
                        pending_rows.push(PendingRow::Fields {
                            raw_payload: raw_line,
                            fields,
                        });
                        continue;
                    }

                    continue;
                }

                // Inside table: detect footer summary rows.
                if handle_footer_row(&fields, &mut opening_balance, &mut closing_balance) {
                    continue;
                }

                // Inside table: detect unquoted multi-line continuation row.
                if is_continuation_row(&fields) {
                    if let Some(PendingRow::Fields {
                        raw_payload: prev_raw,
                        fields: prev_fields,
                    }) = pending_rows.last_mut()
                    {
                        if let (Some(cont), Some(prev_desc)) =
                            (fields.get(1), prev_fields.get_mut(1))
                        {
                            prev_desc.push('\n');
                            prev_desc.push_str(cont.trim());
                            prev_raw.push('\n');
                            prev_raw.push_str(&raw_line);
                            continue;
                        }
                    }
                }

                pending_rows.push(PendingRow::Fields {
                    raw_payload: raw_line,
                    fields,
                });
            }
            Err(err) => {
                let end_byte = reader.position().byte() as usize;
                let raw_line = extract_raw_slice(text, start_byte, end_byte);
                pending_rows.push(PendingRow::CsvError {
                    raw_payload: raw_line,
                    reason: format!("CSV parse error: {err}"),
                });
            }
        }
    }

    if !in_table
        && pending_rows.is_empty()
        && opening_balance.is_none()
        && closing_balance.is_none()
    {
        return Err(DomainError::InvalidFormat(
            "unrecognized BCA CSV statement format".to_string(),
        ));
    }

    let fallback_year = infer_fallback_year(&pending_rows, period.as_ref());
    let mut rows: Vec<StatementRowOutcome> = Vec::with_capacity(pending_rows.len());
    let mut last_date: Option<NaiveDate> = None;

    for (row_index, pending) in pending_rows.into_iter().enumerate() {
        match pending {
            PendingRow::CsvError {
                raw_payload,
                reason,
            } => {
                let raw_excerpt = safe_excerpt(&raw_payload);
                rows.push(StatementRowOutcome {
                    row_index,
                    raw_payload,
                    outcome: ParseOutcome::NeedsReview {
                        reason,
                        raw_excerpt,
                    },
                });
            }
            PendingRow::Fields {
                raw_payload,
                fields,
            } => {
                let outcome = parse_data_row(
                    &fields,
                    &raw_payload,
                    layout,
                    currency,
                    period.as_ref(),
                    &mut last_date,
                    fallback_year,
                );
                rows.push(StatementRowOutcome {
                    row_index,
                    raw_payload,
                    outcome,
                });
            }
        }
    }

    Ok(StatementParseResult {
        format: "bca_csv".to_string(),
        opening_balance,
        closing_balance,
        rows,
    })
}

fn extract_raw_slice(text: &str, start: usize, end: usize) -> String {
    let safe_start = floor_char_boundary(text, start.min(text.len()));
    let safe_end = floor_char_boundary(text, end.min(text.len()));
    let slice = if safe_start <= safe_end {
        text.get(safe_start..safe_end).unwrap_or("")
    } else {
        ""
    };
    slice.trim_end_matches(['\r', '\n']).to_string()
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx > s.len() {
        idx = s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn detect_table_header(fields: &[String]) -> Option<CsvColumnLayout> {
    if fields.len() < 3 {
        return None;
    }
    let first = fields.first()?.trim().to_ascii_lowercase();
    let is_date_col = matches!(first.as_str(), "tanggal" | "tanggal transaksi" | "date");
    if !is_date_col {
        return None;
    }

    let lower: Vec<String> = fields
        .iter()
        .map(|f| f.trim().to_ascii_lowercase())
        .collect();
    let has_desc = lower
        .iter()
        .any(|f| f.contains("keterangan") || f.contains("description") || f.contains("uraian"));
    if !has_desc {
        return None;
    }

    let has_branch = lower
        .iter()
        .any(|f| f.contains("cabang") || f == "cbg" || f.contains("branch"));
    let has_separate_type_col = lower
        .iter()
        .any(|f| f == "tipe" || f == "type" || f == "db/cr" || f == "cr/db" || f == "d/k");
    let has_balance_col = lower
        .iter()
        .any(|f| f.contains("saldo") || f.contains("balance"));

    Some(CsvColumnLayout {
        has_branch,
        has_separate_type_col,
        has_balance_col,
    })
}

fn infer_headerless_layout(fields: &[String]) -> CsvColumnLayout {
    let has_branch = fields.get(2).is_some_and(|f| {
        let t = f.trim();
        t.len() == 4 && t.bytes().all(|b| b.is_ascii_digit())
    });
    let numeric_start = if has_branch { 3 } else { 2 };
    let tail = fields.get(numeric_start..).unwrap_or(&[]);
    let has_separate_type_col = tail.iter().any(|t| parse_direction_token(t).is_some());
    let has_balance_col = tail.len() >= 2;
    CsvColumnLayout {
        has_branch,
        has_separate_type_col,
        has_balance_col,
    }
}

fn handle_metadata_row(
    fields: &[String],
    period: &mut Option<PeriodContext>,
    currency: &mut Currency,
    opening_balance: &mut Option<Decimal>,
    closing_balance: &mut Option<Decimal>,
) -> bool {
    let first = fields
        .first()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let key = first.trim_end_matches(':').trim();

    let joined_rest = fields
        .get(1..)
        .map(|rest| rest.join(","))
        .unwrap_or_default();
    let joined_all = fields.join(" ");

    if key.starts_with("periode") || key.starts_with("period") {
        let source = if joined_rest.trim().is_empty() {
            &joined_all
        } else {
            &joined_rest
        };
        if let Some(ctx) = parse_periode_header(source) {
            *period = Some(ctx);
        }
        return true;
    }

    if key.starts_with("mata uang") || key.starts_with("currency") {
        let source = if joined_rest.trim().is_empty() {
            &joined_all
        } else {
            &joined_rest
        };
        if let Some(cur) = parse_currency_hint(source) {
            *currency = cur;
        }
        return true;
    }

    if key.starts_with("saldo awal") || key.starts_with("opening balance") {
        if let Some(val) = extract_balance_from_fields(fields.get(1..).unwrap_or(&[])) {
            *opening_balance = Some(val);
        }
        return true;
    }

    if key.starts_with("saldo akhir")
        || key.starts_with("closing balance")
        || key.starts_with("ending balance")
    {
        if let Some(val) = extract_balance_from_fields(fields.get(1..).unwrap_or(&[])) {
            *closing_balance = Some(val);
        }
        return true;
    }

    key.starts_with("no. rekening")
        || key.starts_with("no rekening")
        || key.starts_with("nomor rekening")
        || key == "nama"
        || key.starts_with("nama :")
        || key.starts_with("account")
        || key.starts_with("cabang")
        || key.starts_with("branch")
}

fn handle_footer_row(
    fields: &[String],
    opening_balance: &mut Option<Decimal>,
    closing_balance: &mut Option<Decimal>,
) -> bool {
    let first = fields
        .first()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let (label, value_start) = if !first.is_empty() {
        (first, 1usize)
    } else if let Some(second) = fields.get(1) {
        (second.trim().to_ascii_lowercase(), 2usize)
    } else {
        return false;
    };

    let key = label.trim_end_matches(':').trim();
    if key.starts_with("saldo awal") || key.starts_with("opening balance") {
        if opening_balance.is_none() {
            if let Some(val) = extract_balance_from_fields(fields.get(value_start..).unwrap_or(&[]))
            {
                *opening_balance = Some(val);
            }
        }
        return true;
    }

    if key.starts_with("saldo akhir")
        || key.starts_with("ending balance")
        || key.starts_with("closing balance")
    {
        if let Some(val) = extract_balance_from_fields(fields.get(value_start..).unwrap_or(&[])) {
            *closing_balance = Some(val);
        }
        return true;
    }

    key.starts_with("mutasi kredit")
        || key.starts_with("total kredit")
        || key.starts_with("mutasi debet")
        || key.starts_with("mutasi debit")
        || key.starts_with("total debet")
        || key.starts_with("total debit")
        || key.starts_with("jumlah kredit")
        || key.starts_with("jumlah debet")
        || key.starts_with("jumlah debit")
}

fn extract_balance_from_fields(fields: &[String]) -> Option<Decimal> {
    let non_empty: Vec<&str> = fields
        .iter()
        .map(|s| s.trim().trim_start_matches(':').trim())
        .filter(|s| !s.is_empty())
        .collect();
    if non_empty.is_empty() {
        return None;
    }

    // First try coalescing an unquoted Indonesian pair like ["5.000.000", "00"].
    if non_empty.len() >= 2
        && is_indonesian_int_part(non_empty[0])
        && is_two_digit_frac(non_empty[1])
    {
        let merged = format!("{},{}", non_empty[0], non_empty[1]);
        if let Ok(val) = parse_bca_decimal(&merged) {
            return Some(val);
        }
    }

    for token in non_empty {
        if let Ok(val) = parse_bca_decimal(token) {
            return Some(val);
        }
    }
    None
}

fn is_continuation_row(fields: &[String]) -> bool {
    let first_empty = fields.first().is_some_and(|f| f.trim().is_empty());
    let second_non_empty = fields.get(1).is_some_and(|f| !f.trim().is_empty());
    let rest_empty = fields
        .get(2..)
        .map(|rest| rest.iter().all(|f| f.trim().is_empty()))
        .unwrap_or(true);
    first_empty && second_non_empty && rest_empty
}

fn infer_fallback_year(pending_rows: &[PendingRow], period: Option<&PeriodContext>) -> i32 {
    if let Some(p) = period {
        return p.end_year;
    }
    for pending in pending_rows {
        if let PendingRow::Fields { fields, .. } = pending {
            if let Some(date_str) = fields.first() {
                if let Some(d) = parse_dd_mm_yyyy(date_str.trim()) {
                    return d.year();
                }
            }
        }
    }
    Utc::now().year()
}

fn parse_data_row(
    fields: &[String],
    raw_payload: &str,
    layout: CsvColumnLayout,
    currency: Currency,
    period: Option<&PeriodContext>,
    last_date: &mut Option<NaiveDate>,
    fallback_year: i32,
) -> ParseOutcome {
    let needs_review = |reason: String| ParseOutcome::NeedsReview {
        reason,
        raw_excerpt: safe_excerpt(raw_payload),
    };

    let numeric_start = layout.numeric_start();
    if fields.len() <= numeric_start {
        return needs_review("insufficient columns in CSV row".to_string());
    }

    let date_raw = fields.first().map(|s| s.trim()).unwrap_or("");
    let desc_raw = fields.get(1).map(|s| s.as_str()).unwrap_or("");
    let memo = normalize_memo(desc_raw);

    let (occurred_at, posted_at) =
        match parse_bca_date(date_raw, &memo, period, *last_date, fallback_year) {
            Ok(pair) => pair,
            Err(err) => return needs_review(err),
        };

    let tail = fields.get(numeric_start..).unwrap_or(&[]);
    let coalesced = coalesce_indonesian_decimals(tail, layout.expected_tail_len());

    let (amount_str, explicit_dir, balance_opt_str) = match coalesced.as_slice() {
        [amt, dir, bal] if layout.has_separate_type_col || parse_direction_token(dir).is_some() => {
            (amt.as_str(), Some(dir.as_str()), Some(bal.as_str()))
        }
        [amt, second] => {
            if parse_direction_token(second).is_some() {
                (amt.as_str(), Some(second.as_str()), None)
            } else {
                (amt.as_str(), None, Some(second.as_str()))
            }
        }
        [amt] if !layout.has_balance_col => (amt.as_str(), None, None),
        _ => {
            return needs_review(format!(
                "unexpected column count ({}) in CSV row",
                coalesced.len()
            ));
        }
    };

    let (amount_dec, kind) = match parse_amount_and_direction(amount_str, explicit_dir) {
        Ok(pair) => pair,
        Err(err) => return needs_review(err),
    };

    let balance_after = match balance_opt_str {
        None => None,
        Some(bal_raw) => {
            let trimmed = bal_raw.trim();
            if trimmed.is_empty() || trimmed == "-" {
                None
            } else {
                match parse_bca_decimal(trimmed) {
                    Ok(bal) => Some(bal),
                    Err(_) => {
                        return needs_review(format!("invalid running balance: {trimmed}"));
                    }
                }
            }
        }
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
        balance_after,
        is_shopeepay_va,
        source: IngestionSource::StatementCsv,
    })
}

fn coalesce_indonesian_decimals(tail: &[String], expected_tail_len: usize) -> Vec<String> {
    let mut result: Vec<String> = Vec::with_capacity(tail.len());
    let mut i = 0usize;
    while i < tail.len() {
        let remaining_after = tail.len() - i;
        let current = tail[i].trim();
        if result.len() + remaining_after > expected_tail_len && i + 1 < tail.len() {
            let next = tail[i + 1].trim();
            if is_indonesian_int_part(current) && is_two_digit_frac_or_dir(next) {
                result.push(format!("{current},{next}"));
                i += 2;
                continue;
            }
        }
        result.push(current.to_string());
        i += 1;
    }
    result
}

fn is_indonesian_int_part(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let body = s
        .strip_prefix('-')
        .or_else(|| s.strip_prefix('+'))
        .unwrap_or(s);
    if body.is_empty() {
        return false;
    }
    body.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && body.bytes().any(|b| b.is_ascii_digit())
}

fn is_two_digit_frac(s: &str) -> bool {
    s.len() == 2 && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_two_digit_frac_or_dir(s: &str) -> bool {
    if is_two_digit_frac(s) {
        return true;
    }
    let mut parts = s.split_whitespace();
    let Some(first) = parts.next() else {
        return false;
    };
    let Some(second) = parts.next() else {
        return false;
    };
    parts.next().is_none() && is_two_digit_frac(first) && parse_direction_token(second).is_some()
}
