//! Feature #7 (FR-14): Custom `closing_day` (`1..=31`) billing cycle period calculator.
//!
//! Implements Section 4 of `docs/generated/api-contract.md` with short-month clamping,
//! leap-year handling, Dec/Jan year rollovers, and gapless/overlap-free consecutive months.

use chrono::NaiveDate;
use mk_domain::{validate_closing_day, DomainError};
use serde::{Deserialize, Serialize};

/// Inclusive monthly billing cycle `[start, end]` computed from `(year, month, closing_day)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BillingPeriod {
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub closing_day: u8,
}

/// Parses strict `"YYYY-MM"` into `(year, month)` where `1 <= year <= 9999` and `1 <= month <= 12`.
pub fn parse_year_month(raw: &str) -> Result<(i32, u32), DomainError> {
    let bytes = raw.as_bytes();
    if bytes.len() != 7 || bytes[4] != b'-' {
        return Err(DomainError::Validation(format!(
            "invalid year-month '{raw}', expected YYYY-MM"
        )));
    }
    if !bytes[..4].iter().all(u8::is_ascii_digit) || !bytes[5..].iter().all(u8::is_ascii_digit) {
        return Err(DomainError::Validation(format!(
            "invalid year-month '{raw}', expected YYYY-MM"
        )));
    }

    let year: i32 = raw[..4]
        .parse()
        .map_err(|_| DomainError::Validation(format!("invalid year in '{raw}'")))?;
    let month: u32 = raw[5..]
        .parse()
        .map_err(|_| DomainError::Validation(format!("invalid month in '{raw}'")))?;

    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) {
        return Err(DomainError::Validation(format!(
            "year-month '{raw}' out of supported range"
        )));
    }

    Ok((year, month))
}

/// Returns the last calendar day (`28..=31`) of `(year, month)`, accounting for leap years.
pub fn last_day_of_month(year: i32, month: u32) -> Result<u32, DomainError> {
    if !(1..=9999).contains(&year) {
        return Err(DomainError::Validation(format!(
            "year {year} out of supported range (1..=9999)"
        )));
    }
    if !(1..=12).contains(&month) {
        return Err(DomainError::Validation(format!(
            "month {month} out of supported range (1..=12)"
        )));
    }

    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };

    let first_of_next = NaiveDate::from_ymd_opt(next_year, next_month, 1).ok_or_else(|| {
        DomainError::Validation(format!(
            "invalid calendar date {next_year}-{next_month:02}-01"
        ))
    })?;
    let last_of_current = first_of_next.pred_opt().ok_or_else(|| {
        DomainError::Validation(format!("could not compute last day of {year}-{month:02}"))
    })?;

    Ok(chrono::Datelike::day(&last_of_current))
}

/// Clamps `day` (`1..=31`) to the last valid calendar day of `(year, month)`.
pub fn clamp_day(year: i32, month: u32, day: u8) -> Result<NaiveDate, DomainError> {
    let valid_day = validate_closing_day(day)?;
    let last_day = last_day_of_month(year, month)?;
    let clamped = u32::from(valid_day).min(last_day);
    NaiveDate::from_ymd_opt(year, month, clamped).ok_or_else(|| {
        DomainError::Validation(format!(
            "invalid clamped date {year}-{month:02}-{clamped:02}"
        ))
    })
}

impl BillingPeriod {
    /// Computes the inclusive billing period for `(year, month)` and `closing_day` (`1..=31`).
    ///
    /// - `closing_day == 1`: `YYYY-MM-01 ..= last_day_of(YYYY, MM)`.
    /// - `closing_day > 1`: `clamp_day(prev_year, prev_month, closing_day) ..= clamp_day(year, month, closing_day) - 1 day`.
    pub fn for_month(year: i32, month: u32, closing_day: u8) -> Result<Self, DomainError> {
        let closing_day = validate_closing_day(closing_day)?;
        if !(1..=9999).contains(&year) {
            return Err(DomainError::Validation(format!(
                "year {year} out of supported range (1..=9999)"
            )));
        }
        if !(1..=12).contains(&month) {
            return Err(DomainError::Validation(format!(
                "month {month} out of supported range (1..=12)"
            )));
        }

        if closing_day == 1 {
            let start = NaiveDate::from_ymd_opt(year, month, 1).ok_or_else(|| {
                DomainError::Validation(format!("invalid period start {year}-{month:02}-01"))
            })?;
            let last = last_day_of_month(year, month)?;
            let end = NaiveDate::from_ymd_opt(year, month, last).ok_or_else(|| {
                DomainError::Validation(format!("invalid period end {year}-{month:02}-{last:02}"))
            })?;
            return Ok(Self {
                start,
                end,
                closing_day,
            });
        }

        let (prev_year, prev_month) = if month == 1 {
            if year <= 1 {
                return Err(DomainError::Validation(
                    "cannot compute previous month before year 0001".to_string(),
                ));
            }
            (year - 1, 12)
        } else {
            (year, month - 1)
        };

        let start = clamp_day(prev_year, prev_month, closing_day)?;
        let end_boundary = clamp_day(year, month, closing_day)?;
        let end = end_boundary.pred_opt().ok_or_else(|| {
            DomainError::Validation(format!(
                "could not compute period end before {end_boundary}"
            ))
        })?;

        Ok(Self {
            start,
            end,
            closing_day,
        })
    }

    /// Convenience constructor parsing `"YYYY-MM"` (e.g., `?month=2026-12`).
    pub fn from_year_month_str(year_month: &str, closing_day: u8) -> Result<Self, DomainError> {
        let (year, month) = parse_year_month(year_month)?;
        Self::for_month(year, month, closing_day)
    }

    /// Inclusive count of calendar days in `[start, end]` (always `>= 1`).
    pub fn total_days(self) -> u32 {
        let diff = (self.end - self.start).num_days();
        if diff < 0 {
            1
        } else {
            u32::try_from(diff + 1).unwrap_or(u32::MAX)
        }
    }

    /// Returns `true` if `date` falls within `[start, end]` inclusive.
    pub fn contains(self, date: NaiveDate) -> bool {
        date >= self.start && date <= self.end
    }

    /// Inclusive elapsed days from `start` through `ref_date`, clamped to `1..=total_days`,
    /// or `0` if `ref_date < start` (API Contract §5.6 #34).
    pub fn elapsed_days(self, ref_date: NaiveDate) -> u32 {
        if ref_date < self.start {
            return 0;
        }
        let total = self.total_days();
        let diff = (ref_date - self.start).num_days();
        let days = u32::try_from(diff + 1).unwrap_or(total);
        days.clamp(1, total)
    }

    /// Inclusive remaining days from `max(ref_date, start)` through `end`, clamped to `1..=total_days`,
    /// or `0` if `ref_date > end` (API Contract §5.6 #34).
    pub fn remaining_days(self, ref_date: NaiveDate) -> u32 {
        if ref_date > self.end {
            return 0;
        }
        let total = self.total_days();
        let effective_start = ref_date.max(self.start);
        let diff = (self.end - effective_start).num_days();
        let days = u32::try_from(diff + 1).unwrap_or(total);
        days.clamp(1, total)
    }

    /// Yields every `NaiveDate` from `start` through `end` ascending (for daily calendar endpoint).
    pub fn dates(self) -> Vec<NaiveDate> {
        let count = usize::try_from(self.total_days()).unwrap_or(0);
        let mut out = Vec::with_capacity(count);
        let mut cursor = Some(self.start);
        while let Some(day) = cursor {
            if day > self.end {
                break;
            }
            out.push(day);
            cursor = day.succ_opt();
        }
        out
    }
}
