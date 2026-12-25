/**
 * Date & month cycle helpers for Indonesian UI formatting and UTC ISO conversions.
 */

const MONTH_NAMES_ID = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
];

const SHORT_MONTH_NAMES_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

export function getCurrentYearMonth(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function shiftYearMonth(ym: string, deltaMonths: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!match) return getCurrentYearMonth();
  const year = parseInt(match[1], 10);
  const monthIndex = parseInt(match[2], 10) - 1;
  const d = new Date(Date.UTC(year, monthIndex + deltaMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function formatYearMonthId(ym: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!match) return ym;
  const year = match[1];
  const monthIndex = parseInt(match[2], 10) - 1;
  return `${MONTH_NAMES_ID[monthIndex] ?? match[2]} ${year}`;
}

export function formatIsoDateId(isoDate: string): string {
  const datePart = isoDate.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (!match) return isoDate;
  const day = parseInt(match[3], 10);
  const monthIdx = parseInt(match[2], 10) - 1;
  return `${day} ${SHORT_MONTH_NAMES_ID[monthIdx] ?? match[2]} ${match[1]}`;
}

export function formatIsoDateTimeId(isoString: string): string {
  const dateLabel = formatIsoDateId(isoString);
  const timeMatch = /T(\d{2}:\d{2})/.exec(isoString);
  return timeMatch ? `${dateLabel} ${timeMatch[1]}` : dateLabel;
}

export function getTodayDateInput(): string {
  const now = new Date();
  return now.toISOString().slice(0, 10);
}

export function dateInputToUtcIso(dateStr: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return `${dateStr}T12:00:00Z`;
  }
  return new Date(dateStr).toISOString();
}
