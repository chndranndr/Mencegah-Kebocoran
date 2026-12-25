//! Fixed-precision Indonesian and international monetary decimal parser.
//!
//! Zero binary floating-point types or operations are used anywhere in this module.

use mk_domain::DomainError;
use rust_decimal::Decimal;

/// Parses Indonesian (`1.250.000,00`, `25.000`, `101.000,00`) and international
/// (`1,250,000.00`, `250000.00`, `1000`) amount strings into an exact 2-decimal-place
/// [`Decimal`].
///
/// Accepts optional leading `Rp`, `Rp.`, or `IDR` currency prefixes (case-insensitive)
/// and an optional leading `+` or `-` sign. Normalizes `-0.00` to positive `0.00`.
pub fn parse_bca_decimal(raw: &str) -> Result<Decimal, DomainError> {
    let mut s = raw.trim();
    if s.is_empty() {
        return Err(DomainError::InvalidFormat("empty amount".to_string()));
    }

    // Extract optional leading sign before currency prefix (e.g., "-Rp 25.000,00").
    let mut is_negative = false;
    let mut has_sign = false;
    if let Some(rest) = s.strip_prefix('-') {
        is_negative = true;
        has_sign = true;
        s = rest.trim_start();
    } else if let Some(rest) = s.strip_prefix('+') {
        has_sign = true;
        s = rest.trim_start();
    }

    // Strip optional case-insensitive currency prefix ("IDR", "Rp.", "Rp").
    s = strip_currency_prefix(s).trim_start();

    // Extract optional sign after currency prefix (e.g., "Rp -25.000,00").
    if !has_sign {
        if let Some(rest) = s.strip_prefix('-') {
            is_negative = true;
            s = rest.trim_start();
        } else if let Some(rest) = s.strip_prefix('+') {
            s = rest.trim_start();
        }
    }

    if s.is_empty() {
        return Err(DomainError::InvalidFormat(format!(
            "missing numeric value: {raw}"
        )));
    }

    if !s
        .bytes()
        .all(|b| b.is_ascii_digit() || b == b'.' || b == b',')
    {
        return Err(DomainError::InvalidFormat(format!(
            "invalid numeric characters: {raw}"
        )));
    }

    let last_dot = s.rfind('.');
    let last_comma = s.rfind(',');

    let (int_digits, frac_digits): (String, Option<&str>) = match (last_dot, last_comma) {
        (Some(d), Some(c)) if c > d => {
            // Indonesian format: '.' thousands, ',' decimal (e.g. "1.250.000,00").
            let int_part = &s[..c];
            let frac_part = &s[c + 1..];
            if int_part.contains(',') {
                return Err(DomainError::InvalidFormat(format!(
                    "multiple decimal commas: {raw}"
                )));
            }
            validate_fraction(frac_part, raw)?;
            let digits = parse_grouped_integer(int_part, '.', raw)?;
            (digits, Some(frac_part))
        }
        (Some(d), Some(_c)) => {
            // International format: ',' thousands, '.' decimal (e.g. "1,250,000.00").
            let int_part = &s[..d];
            let frac_part = &s[d + 1..];
            if int_part.contains('.') {
                return Err(DomainError::InvalidFormat(format!(
                    "multiple decimal dots: {raw}"
                )));
            }
            validate_fraction(frac_part, raw)?;
            let digits = parse_grouped_integer(int_part, ',', raw)?;
            (digits, Some(frac_part))
        }
        (None, Some(c)) => {
            let comma_count = s.bytes().filter(|&b| b == b',').count();
            if comma_count > 1 {
                let digits = parse_grouped_integer(s, ',', raw)?;
                (digits, None)
            } else {
                let left = &s[..c];
                let right = &s[c + 1..];
                if left.is_empty() || right.is_empty() {
                    return Err(DomainError::InvalidFormat(format!(
                        "malformed comma decimal: {raw}"
                    )));
                }
                if right.len() <= 2 {
                    validate_digits(left, raw)?;
                    validate_fraction(right, raw)?;
                    (left.to_string(), Some(right))
                } else if right.len() == 3 && left.len() <= 3 {
                    let digits = parse_grouped_integer(s, ',', raw)?;
                    (digits, None)
                } else {
                    return Err(DomainError::InvalidFormat(format!(
                        "ambiguous or invalid decimal digits: {raw}"
                    )));
                }
            }
        }
        (Some(d), None) => {
            let dot_count = s.bytes().filter(|&b| b == b'.').count();
            if dot_count > 1 {
                let digits = parse_grouped_integer(s, '.', raw)?;
                (digits, None)
            } else {
                let left = &s[..d];
                let right = &s[d + 1..];
                if left.is_empty() || right.is_empty() {
                    return Err(DomainError::InvalidFormat(format!(
                        "malformed dot decimal: {raw}"
                    )));
                }
                if right.len() <= 2 {
                    validate_digits(left, raw)?;
                    validate_fraction(right, raw)?;
                    (left.to_string(), Some(right))
                } else if right.len() == 3 && left.len() <= 3 {
                    let digits = parse_grouped_integer(s, '.', raw)?;
                    (digits, None)
                } else {
                    return Err(DomainError::InvalidFormat(format!(
                        "ambiguous or invalid decimal digits: {raw}"
                    )));
                }
            }
        }
        (None, None) => {
            validate_digits(s, raw)?;
            (s.to_string(), None)
        }
    };

    let mut canonical = String::with_capacity(int_digits.len() + 4);
    if is_negative {
        canonical.push('-');
    }
    canonical.push_str(&int_digits);
    canonical.push('.');
    match frac_digits {
        None => canonical.push_str("00"),
        Some(f) if f.len() == 1 => {
            canonical.push_str(f);
            canonical.push('0');
        }
        Some(f) => canonical.push_str(f),
    }

    let mut value = Decimal::from_str_exact(&canonical).map_err(|_| DomainError::Overflow)?;
    if value.is_zero() {
        return Ok(Decimal::from_parts(0, 0, 0, false, 2));
    }
    value.rescale(2);
    if value.scale() != 2 {
        return Err(DomainError::Overflow);
    }
    Ok(value)
}

/// Parses Indonesian (`1.250.000,00`) or international (`1,250,000.00`) amount strings into
/// minor units (2 decimal places) without using floating-point math.
pub fn parse_decimal_to_minor_units(raw: &str) -> Result<i64, DomainError> {
    let dec = parse_bca_decimal(raw)?;
    let minor = dec
        .checked_mul(Decimal::from(100))
        .ok_or(DomainError::Overflow)?;
    i64::try_from(minor).map_err(|_| DomainError::Overflow)
}

fn strip_currency_prefix(s: &str) -> &str {
    let bytes = s.as_bytes();
    if bytes.len() >= 3 && bytes[..3].eq_ignore_ascii_case(b"idr") {
        let rest = &s[3..];
        if rest.is_empty()
            || rest.starts_with(char::is_whitespace)
            || rest.starts_with(|c: char| c.is_ascii_digit() || c == '+' || c == '-')
        {
            return rest;
        }
    }
    if bytes.len() >= 3 && bytes[..3].eq_ignore_ascii_case(b"rp.") {
        return &s[3..];
    }
    if bytes.len() >= 2 && bytes[..2].eq_ignore_ascii_case(b"rp") {
        let rest = &s[2..];
        if rest.is_empty()
            || rest.starts_with(char::is_whitespace)
            || rest.starts_with(|c: char| c.is_ascii_digit() || c == '+' || c == '-')
        {
            return rest;
        }
    }
    s
}

fn validate_digits(part: &str, raw: &str) -> Result<(), DomainError> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DomainError::InvalidFormat(format!(
            "invalid integer part: {raw}"
        )));
    }
    Ok(())
}

fn validate_fraction(frac: &str, raw: &str) -> Result<(), DomainError> {
    if frac.is_empty() || frac.len() > 2 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DomainError::InvalidFormat(format!(
            "expected 1 or 2 decimal digits: {raw}"
        )));
    }
    Ok(())
}

fn parse_grouped_integer(part: &str, sep: char, raw: &str) -> Result<String, DomainError> {
    let mut groups = part.split(sep);
    let Some(first) = groups.next() else {
        return Err(DomainError::InvalidFormat(format!(
            "empty integer part: {raw}"
        )));
    };
    if first.is_empty() || first.len() > 3 || !first.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DomainError::InvalidFormat(format!(
            "invalid thousands group: {raw}"
        )));
    }

    let mut digits = String::with_capacity(part.len());
    digits.push_str(first);

    for group in groups {
        if group.len() != 3 || !group.bytes().all(|b| b.is_ascii_digit()) {
            return Err(DomainError::InvalidFormat(format!(
                "invalid thousands group: {raw}"
            )));
        }
        digits.push_str(group);
    }

    Ok(digits)
}
