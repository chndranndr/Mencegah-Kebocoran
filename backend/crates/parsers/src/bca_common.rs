//! Shared Bank BCA statement parser struct and normalization helpers used by both
//! KlikBCA CSV (`bca_csv`) and myBCA/KlikBCA PDF (`bca_pdf`) parsers.

use std::sync::OnceLock;

use chrono::{DateTime, Datelike, NaiveDate, TimeZone, Utc};
use mk_domain::{Currency, DomainError, StatementParseResult, StatementParser, TransactionKind};
use regex::Regex;
use rust_decimal::Decimal;

use crate::decimal::parse_bca_decimal;

/// Modular Bank BCA statement parser supporting KlikBCA CSV and myBCA/KlikBCA PDF e-Statements.
#[derive(Debug, Default, Clone, Copy)]
pub struct BcaStatementParser;

impl BcaStatementParser {
    /// Creates a new [`BcaStatementParser`] instance.
    pub const fn new() -> Self {
        Self
    }
}

impl StatementParser for BcaStatementParser {
    fn provider_key(&self) -> &'static str {
        "bca_statement"
    }

    fn parse_csv(&self, input: &[u8]) -> Result<StatementParseResult, DomainError> {
        crate::bca_csv::parse_bca_csv(input)
    }

    fn parse_pdf(
        &self,
        input: &[u8],
        password: Option<&str>,
    ) -> Result<StatementParseResult, DomainError> {
        crate::bca_pdf::parse_bca_pdf(input, password)
    }
}

/// Statement period context extracted from `Periode` metadata headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PeriodContext {
    pub start_year: i32,
    pub start_month: u32,
    pub end_year: i32,
    pub end_month: u32,
    pub end_date: Option<NaiveDate>,
}

impl PeriodContext {
    /// Resolves the statement year for a `DD/MM` date, handling Dec–Jan cross-year periods.
    pub fn resolve_year_for_month(&self, month: u32) -> i32 {
        if self.start_year != self.end_year {
            if month >= self.start_month {
                self.start_year
            } else {
                self.end_year
            }
        } else {
            self.end_year
        }
    }
}

/// Extracts statement period metadata from lines such as:
/// - `01/12/2026 - 31/12/2026`
/// - `20/12/2025 - 19/01/2026`
/// - `DESEMBER 2026`
pub(crate) fn parse_periode_header(text: &str) -> Option<PeriodContext> {
    let cleaned = text.trim();
    if cleaned.is_empty() {
        return None;
    }

    // Pattern 1: two DD/MM/YYYY dates in the header line.
    let mut found_dates: Vec<NaiveDate> = Vec::new();
    for token in cleaned.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
        let trimmed = token.trim_matches(|c: char| matches!(c, ':' | '-' | '"' | '\''));
        if let Some(d) = parse_dd_mm_yyyy(trimmed) {
            found_dates.push(d);
        }
    }
    if found_dates.len() >= 2 {
        let start = found_dates[0];
        let end = found_dates[1];
        return Some(PeriodContext {
            start_year: start.year(),
            start_month: start.month(),
            end_year: end.year(),
            end_month: end.month(),
            end_date: Some(end),
        });
    }
    if found_dates.len() == 1 {
        let d = found_dates[0];
        return Some(PeriodContext {
            start_year: d.year(),
            start_month: d.month(),
            end_year: d.year(),
            end_month: d.month(),
            end_date: Some(d),
        });
    }

    // Pattern 2: "<MONTH_NAME> <YYYY>" (e.g. "DESEMBER 2026", "JANUARI 2026").
    let tokens: Vec<String> = cleaned
        .split(|c: char| c.is_whitespace() || matches!(c, ':' | ',' | '-' | '/'))
        .filter(|t| !t.is_empty())
        .map(|t| t.to_ascii_uppercase())
        .collect();

    let mut found_month: Option<u32> = None;
    let mut found_year: Option<i32> = None;
    for tok in &tokens {
        if found_month.is_none() {
            if let Some(m) = parse_month_name(tok) {
                found_month = Some(m);
                continue;
            }
        }
        if tok.len() == 4 && tok.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(y) = tok.parse::<i32>() {
                if (1990..=2100).contains(&y) {
                    found_year = Some(y);
                }
            }
        }
    }

    match (found_month, found_year) {
        (Some(month), Some(year)) => Some(PeriodContext {
            start_year: year,
            start_month: month,
            end_year: year,
            end_month: month,
            end_date: last_day_of_month(year, month),
        }),
        (None, Some(year)) => Some(PeriodContext {
            start_year: year,
            start_month: 1,
            end_year: year,
            end_month: 12,
            end_date: NaiveDate::from_ymd_opt(year, 12, 31),
        }),
        _ => None,
    }
}

/// Parses a `DD/MM/YYYY`, `DD/MM`, or `PEND` date token into `(occurred_at, posted_at)`.
///
/// For `PEND` / `PENDING`, `posted_at` is `None` and `occurred_at` is inferred from an embedded
/// `DDMM` token in `memo`, then `period.end_date`, then `last_date`, then today's UTC date.
pub(crate) fn parse_bca_date(
    raw: &str,
    memo: &str,
    period: Option<&PeriodContext>,
    last_date: Option<NaiveDate>,
    fallback_year: i32,
) -> Result<(DateTime<Utc>, Option<DateTime<Utc>>), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("missing transaction date".to_string());
    }

    if trimmed.eq_ignore_ascii_case("PEND") || trimmed.eq_ignore_ascii_case("PENDING") {
        let inferred_date = extract_ddmm_from_memo(memo, period, fallback_year)
            .or_else(|| period.and_then(|p| p.end_date))
            .or(last_date)
            .unwrap_or_else(|| Utc::now().date_naive());
        return Ok((naive_date_to_utc_midnight(inferred_date), None));
    }

    if let Some(date) = parse_dd_mm_yyyy(trimmed) {
        let dt = naive_date_to_utc_midnight(date);
        return Ok((dt, Some(dt)));
    }

    if let Some((day, month)) = parse_dd_mm_parts(trimmed) {
        let year = period
            .map(|p| p.resolve_year_for_month(month))
            .unwrap_or(fallback_year);
        let Some(date) = NaiveDate::from_ymd_opt(year, month, day) else {
            return Err(format!("invalid calendar date: {trimmed}"));
        };
        let dt = naive_date_to_utc_midnight(date);
        return Ok((dt, Some(dt)));
    }

    Err(format!("invalid transaction date: {trimmed}"))
}

/// Parses a `DD/MM/YYYY` string strictly.
pub(crate) fn parse_dd_mm_yyyy(raw: &str) -> Option<NaiveDate> {
    let mut parts = raw.split('/');
    let d_str = parts.next()?;
    let m_str = parts.next()?;
    let y_str = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if d_str.len() != 2 || m_str.len() != 2 || y_str.len() != 4 {
        return None;
    }
    if !d_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
        || !y_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let day = d_str.parse::<u32>().ok()?;
    let month = m_str.parse::<u32>().ok()?;
    let year = y_str.parse::<i32>().ok()?;
    NaiveDate::from_ymd_opt(year, month, day)
}

/// Parses a `DD/MM` string into `(day, month)` (without calendar validation yet).
pub(crate) fn parse_dd_mm_parts(raw: &str) -> Option<(u32, u32)> {
    let (d_str, m_str) = raw.split_once('/')?;
    if m_str.contains('/') {
        return None;
    }
    if d_str.len() != 2 || m_str.len() != 2 {
        return None;
    }
    if !d_str.bytes().all(|b| b.is_ascii_digit()) || !m_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let day = d_str.parse::<u32>().ok()?;
    let month = m_str.parse::<u32>().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some((day, month))
}

/// Returns `true` if `token` syntactically looks like a BCA statement date (`DD/MM/YYYY`, `DD/MM`,
/// or `PEND`), even if the calendar numbers are out of range (e.g. `99/99/2026`), so malformed
/// rows are captured as `NeedsReview` instead of being silently dropped.
pub(crate) fn looks_like_date_token(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("PEND") || trimmed.eq_ignore_ascii_case("PENDING") {
        return true;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 5 {
        return bytes[0].is_ascii_digit()
            && bytes[1].is_ascii_digit()
            && bytes[2] == b'/'
            && bytes[3].is_ascii_digit()
            && bytes[4].is_ascii_digit();
    }
    if bytes.len() == 10 {
        return bytes[0].is_ascii_digit()
            && bytes[1].is_ascii_digit()
            && bytes[2] == b'/'
            && bytes[3].is_ascii_digit()
            && bytes[4].is_ascii_digit()
            && bytes[5] == b'/'
            && bytes[6].is_ascii_digit()
            && bytes[7].is_ascii_digit()
            && bytes[8].is_ascii_digit()
            && bytes[9].is_ascii_digit();
    }
    false
}

/// Parses direction marker (`DB` / `CR` / `DEBET` / `DEBIT` / `KREDIT` / `CREDIT`).
pub(crate) fn parse_direction_token(raw: &str) -> Option<TransactionKind> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "DB" | "DEBET" | "DEBIT" => Some(TransactionKind::Expense),
        "CR" | "KREDIT" | "CREDIT" => Some(TransactionKind::Income),
        _ => None,
    }
}

/// Parses an amount string and optional separate direction token into `(positive_amount, kind)`.
pub(crate) fn parse_amount_and_direction(
    amount_raw: &str,
    explicit_dir: Option<&str>,
) -> Result<(Decimal, TransactionKind), String> {
    let (amount_str, kind) = match explicit_dir {
        Some(dir_raw) => {
            let kind = parse_direction_token(dir_raw)
                .ok_or_else(|| format!("unknown transaction direction: {}", dir_raw.trim()))?;
            (amount_raw.trim(), kind)
        }
        None => {
            let trimmed = amount_raw.trim();
            let mut parts = trimmed.rsplitn(2, char::is_whitespace);
            let last = parts
                .next()
                .ok_or_else(|| "missing transaction amount".to_string())?;
            let Some(rest) = parts.next() else {
                return Err("missing DB/CR direction marker".to_string());
            };
            let kind = parse_direction_token(last)
                .ok_or_else(|| format!("missing or invalid DB/CR direction: {last}"))?;
            (rest.trim(), kind)
        }
    };

    let amount = parse_bca_decimal(amount_str)
        .map_err(|_| format!("invalid monetary amount: {amount_str}"))?;
    if amount <= Decimal::ZERO {
        return Err(format!("transaction amount must be positive: {amount_str}"));
    }
    Ok((amount, kind))
}

/// Normalizes a BCA transaction description by collapsing all internal newlines, tabs, and
/// consecutive spaces into single spaces so CSV and PDF representations match identically.
pub(crate) fn normalize_memo(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for (idx, word) in raw.split_whitespace().enumerate() {
        if idx > 0 {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Detects outgoing (`DB` / `Expense`) BCA transfers to ShopeePay Virtual Accounts.
///
/// Strictly returns `false` for `Income` (`CR`) rows and regular non-ShopeePay QRIS rows.
pub(crate) fn detect_shopeepay_va(memo: &str, kind: TransactionKind) -> bool {
    if kind != TransactionKind::Expense {
        return false;
    }
    let upper = memo.to_ascii_uppercase();
    if upper.contains("SHOPEEPAY") || upper.contains("SHOPEE PAY") || upper.contains("SHPPY") {
        return true;
    }
    shopeepay_va_regex().is_some_and(|re| re.is_match(&upper))
}

/// Extracts a deterministic BCA provider reference token from a normalized memo:
/// 1. KlikBCA slash references such as `0112/FTSCY/WS95011` (case-insensitive, supporting
///    hyphens and extra `/segment`s, while rejecting `YYYY/MM/DD` calendar dates)
/// 2. Explicit `REF:` / `NO. REF` tokens containing at least one ASCII digit
pub(crate) fn extract_provider_ref(memo: &str) -> Option<String> {
    if let Some(re) = bca_slash_ref_regex() {
        for m in re.find_iter(memo) {
            let candidate = m.as_str();
            if !is_calendar_slash_date(candidate) {
                return Some(candidate.to_ascii_uppercase());
            }
        }
    }
    if let Some(re) = explicit_ref_regex() {
        for caps in re.captures_iter(memo) {
            if let Some(m) = caps.get(1) {
                let candidate = m.as_str();
                if candidate.bytes().any(|b| b.is_ascii_digit()) {
                    return Some(candidate.to_ascii_uppercase());
                }
            }
        }
    }
    None
}

/// Extracts a clean merchant or counterparty name from a normalized BCA memo.
pub(crate) fn extract_merchant(memo: &str, is_shopeepay_va: bool) -> Option<String> {
    if is_shopeepay_va {
        return Some("ShopeePay VA".to_string());
    }

    let trimmed = memo.trim();
    if trimmed.is_empty() {
        return None;
    }

    let upper = trimmed.to_ascii_uppercase();
    if upper.starts_with("BIAYA ADM")
        || upper.starts_with("BUNGA")
        || upper.starts_with("PAJAK BUNGA")
        || upper.starts_with("ADMIN FEE")
    {
        return None;
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "QRIS ") {
        let mut s = rest.trim();
        if let Some(after_pending) = strip_prefix_ci(s, "PENDING ") {
            s = after_pending.trim();
        }
        s = strip_leading_ddmm_token(s);
        return non_empty_owned(s);
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "DEBIT CARD ") {
        let s = strip_leading_ddmm_token(rest.trim());
        return non_empty_owned(s);
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "BI-FAST ") {
        let mut s = rest.trim();
        for prefix in ["CR ", "DB ", "TRANSFER DARI ", "TRANSFER KE ", "TRANSFER "] {
            if let Some(after) = strip_prefix_ci(s, prefix) {
                s = after.trim();
            }
        }
        return non_empty_owned(s);
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "TRSF E-BANKING ") {
        let mut s = rest.trim();
        for prefix in ["DB ", "CR "] {
            if let Some(after) = strip_prefix_ci(s, prefix) {
                s = after.trim();
            }
        }
        // Strip leading KlikBCA ref token (e.g. "0112/FTSCY/WS95011")
        if let Some((first, tail)) = split_first_word(s) {
            if is_bca_slash_ref(first) {
                s = tail.trim();
            }
        }
        // Strip leading embedded numeric amount token (e.g. "101000.00")
        if let Some((first, tail)) = split_first_word(s) {
            if parse_bca_decimal(first).is_ok() {
                s = tail.trim();
            }
        }
        for prefix in ["TRANSFER DARI ", "TRANSFER KE ", "TRANSFER "] {
            if let Some(after) = strip_prefix_ci(s, prefix) {
                s = after.trim();
            }
        }
        return non_empty_owned(s);
    }

    non_empty_owned(trimmed)
}

/// Safely truncates raw row text on a UTF-8 char boundary for `NeedsReview.raw_excerpt`.
pub(crate) fn safe_excerpt(raw: &str) -> String {
    raw.chars().take(200).collect()
}

/// Attempts to extract a supported [`Currency`] from metadata text (e.g. `"Mata Uang,IDR"`).
pub(crate) fn parse_currency_hint(text: &str) -> Option<Currency> {
    for token in text.split(|c: char| !c.is_ascii_alphabetic()) {
        if token.len() == 3 {
            if let Ok(cur) = token.parse::<Currency>() {
                return Some(cur);
            }
        }
    }
    None
}

fn naive_date_to_utc_midnight(date: NaiveDate) -> DateTime<Utc> {
    Utc.from_utc_datetime(
        &date
            .and_hms_opt(0, 0, 0)
            .unwrap_or_else(|| Utc::now().naive_utc()),
    )
}

fn extract_ddmm_from_memo(
    memo: &str,
    period: Option<&PeriodContext>,
    fallback_year: i32,
) -> Option<NaiveDate> {
    for token in memo.split_whitespace() {
        // Case 1: "0112/FTSCY/WS95011"
        if let Some((prefix, _)) = token.split_once('/') {
            if let Some(date) = parse_ddmm_four_digits(prefix, period, fallback_year) {
                return Some(date);
            }
        }
        // Case 2: standalone "0212" (after QRIS / DEBIT CARD)
        if token.len() == 4 && token.bytes().all(|b| b.is_ascii_digit()) {
            if let Some(date) = parse_ddmm_four_digits(token, period, fallback_year) {
                return Some(date);
            }
        }
    }
    None
}

fn parse_ddmm_four_digits(
    digits: &str,
    period: Option<&PeriodContext>,
    fallback_year: i32,
) -> Option<NaiveDate> {
    if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let day = digits[..2].parse::<u32>().ok()?;
    let month = digits[2..].parse::<u32>().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let year = period
        .map(|p| p.resolve_year_for_month(month))
        .unwrap_or(fallback_year);
    NaiveDate::from_ymd_opt(year, month, day)
}

fn parse_month_name(upper: &str) -> Option<u32> {
    match upper {
        "JANUARI" | "JANUARY" | "JAN" => Some(1),
        "FEBRUARI" | "PEBRUARI" | "FEBRUARY" | "FEB" => Some(2),
        "MARET" | "MARCH" | "MAR" => Some(3),
        "APRIL" | "APR" => Some(4),
        "MEI" | "MAY" => Some(5),
        "JUNI" | "JUNE" | "JUN" => Some(6),
        "JULI" | "JULY" | "JUL" => Some(7),
        "AGUSTUS" | "AUGUST" | "AGU" | "AUG" => Some(8),
        "SEPTEMBER" | "SEP" | "SEPT" => Some(9),
        "OKTOBER" | "OCTOBER" | "OKT" | "OCT" => Some(10),
        "NOVEMBER" | "NOPEMBER" | "NOV" => Some(11),
        "DESEMBER" | "DECEMBER" | "DES" | "DEC" => Some(12),
        _ => None,
    }
}

fn last_day_of_month(year: i32, month: u32) -> Option<NaiveDate> {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(next_year, next_month, 1)?.pred_opt()
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() < prefix.len() {
        return None;
    }
    let head = s.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

fn strip_leading_ddmm_token(s: &str) -> &str {
    if let Some((first, tail)) = split_first_word(s) {
        if first.len() == 4 && first.bytes().all(|b| b.is_ascii_digit()) {
            return tail.trim();
        }
    }
    s
}

fn split_first_word(s: &str) -> Option<(&str, &str)> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.find(char::is_whitespace) {
        Some(idx) => Some((&trimmed[..idx], &trimmed[idx..])),
        None => Some((trimmed, "")),
    }
}

fn non_empty_owned(s: &str) -> Option<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn shopeepay_va_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b12208\d{8,12}\b").ok())
        .as_ref()
}

fn is_bca_slash_ref(token: &str) -> bool {
    !is_calendar_slash_date(token) && bca_slash_ref_regex().is_some_and(|re| re.is_match(token))
}

fn is_calendar_slash_date(token: &str) -> bool {
    let mut parts = token.split('/');
    let (Some(y_str), Some(m_str), Some(d_str), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if y_str.len() != 4 || m_str.len() != 2 || d_str.len() != 2 {
        return false;
    }
    if !y_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
        || !d_str.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        y_str.parse::<u32>(),
        m_str.parse::<u32>(),
        d_str.parse::<u32>(),
    ) else {
        return false;
    };
    (1900..=2099).contains(&year) && (1..=12).contains(&month) && (1..=31).contains(&day)
}

fn bca_slash_ref_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b\d{4}/[A-Z0-9]+(?:-[A-Z0-9]+)*(?:/[A-Z0-9]+(?:-[A-Z0-9]+)*)+\b").ok()
    })
    .as_ref()
}

fn explicit_ref_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\b(?:NO\.?\s*)?REF[:\s#-]+([A-Z0-9][A-Z0-9/-]{4,})\b").ok())
        .as_ref()
}
