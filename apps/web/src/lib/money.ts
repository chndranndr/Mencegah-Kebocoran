import type { Currency } from "./types";

/**
 * Pure BigInt fixed-precision decimal engine for Mencegah Kebocoran.
 *
 * Invariants:
 * - ZERO Number / parseFloat / Math floating-point arithmetic for parsing,
 *   validation, arithmetic, comparison, or display formatting.
 * - Monetary amounts use scale = 2 (minor units: 1 = 0.01).
 * - FX exchange rates use scale = 6 (micro units: 1 = 0.000001).
 * - Strict canonical regex parity with docs/generated/api-contract.md §2.1.
 */

export const CANONICAL_MONEY_RE = /^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,2})?$/;
export const CANONICAL_FX_RATE_RE = /^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,6})?$/;

const MAX_INT_DIGITS = 29;
const CURRENCY_PREFIX_RE = /^(?:rp\.?|idr|usd|sgd|jpy|s\$|\$|¥)\s*/i;
const DIGITS_ONLY_RE = /^[0-9]+$/;

export type MoneyParseResult =
  | { ok: true; canonical: string; minor: bigint }
  | { ok: false; error: string };

export type FxRateParseResult =
  | { ok: true; canonical: string; micro: bigint }
  | { ok: false; error: string };

export interface SplitValidationResult {
  valid: boolean;
  totalMinor: bigint;
  splitsSumMinor: bigint;
  diffMinor: bigint;
  totalCanonical: string;
  splitsSumCanonical: string;
  diffCanonical: string;
  error?: string;
}

export function isValidApiDecimal(value: string): boolean {
  return typeof value === "string" && CANONICAL_MONEY_RE.test(value);
}

export function isValidFxRate(value: string): boolean {
  if (typeof value !== "string" || !CANONICAL_FX_RATE_RE.test(value)) {
    return false;
  }
  try {
    return parseDecimalToScaled(value, 6) > 0n;
  } catch {
    return false;
  }
}

/**
 * Parse a strict canonical API decimal string into scaled BigInt units.
 */
export function parseDecimalToScaled(value: string, scale: 2 | 6 = 2): bigint {
  if (typeof value !== "string") {
    throw new Error("Nilai desimal harus berupa string");
  }
  const pattern = scale === 2 ? CANONICAL_MONEY_RE : CANONICAL_FX_RATE_RE;
  if (!pattern.test(value)) {
    throw new Error(`Format desimal API tidak valid: "${value}"`);
  }

  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dotIdx = unsigned.indexOf(".");
  const intPart = dotIdx === -1 ? unsigned : unsigned.slice(0, dotIdx);
  const fracRaw = dotIdx === -1 ? "" : unsigned.slice(dotIdx + 1);
  const fracPadded = fracRaw.padEnd(scale, "0");

  const combined = BigInt(intPart + fracPadded);
  if (combined === 0n) {
    return 0n;
  }
  return negative ? -combined : combined;
}

/**
 * Parse a strict canonical API money string (scale = 2) to BigInt minor units.
 */
export function parseMoneyToMinor(value: string): bigint {
  return parseDecimalToScaled(value, 2);
}

/**
 * Format a scaled BigInt back to a canonical fixed-scale API decimal string.
 */
export function formatScaledToApi(scaled: bigint, scale: 2 | 6 = 2): string {
  if (scaled === 0n) {
    return scale === 2 ? "0.00" : "0.000000";
  }
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const raw = abs.toString().padStart(scale + 1, "0");
  const splitIdx = raw.length - scale;
  const intPart = raw.slice(0, splitIdx);
  const fracPart = raw.slice(splitIdx);
  return `${negative ? "-" : ""}${intPart}.${fracPart}`;
}

/**
 * Format BigInt minor units (scale = 2) to canonical API decimal string ("1250000.00").
 */
export function formatMinorToApiDecimal(minor: bigint): string {
  return formatScaledToApi(minor, 2);
}

/**
 * Normalize a canonical API money string (e.g. "-0" -> "0.00", "100.5" -> "100.50").
 */
export function normalizeApiDecimal(value: string): string {
  return formatMinorToApiDecimal(parseMoneyToMinor(value));
}

/**
 * Normalize a canonical or user-entered FX rate to 6-dp API decimal string ("16000.000000").
 */
export function normalizeFxRate(value: string): string {
  const parsed = parseUserFxRateInput(value);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.canonical;
}

function stripLeadingZeros(intDigits: string): string {
  const stripped = intDigits.replace(/^0+/, "");
  return stripped.length === 0 ? "0" : stripped;
}

/**
 * Flexible user input parser for monetary inputs (supports Indonesian & international formats).
 * Rejects scientific notation, underscores, letters, >2 decimal digits, and >29 integer digits.
 */
export function parseUserMoneyInput(raw: string): MoneyParseResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "Nominal harus berupa teks." };
  }

  let s = raw.trim();
  if (s.length === 0) {
    return { ok: false, error: "Nominal tidak boleh kosong." };
  }

  if (/[eE_+]/.test(s)) {
    return {
      ok: false,
      error: "Format nominal tidak valid (tidak boleh mengandung e, +, atau _).",
    };
  }

  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1).trim();
  }

  s = s.replace(CURRENCY_PREFIX_RE, "").trim();

  if (s.startsWith("-")) {
    if (negative) {
      return { ok: false, error: "Tanda minus ganda tidak valid." };
    }
    negative = true;
    s = s.slice(1).trim();
  }

  if (s.length === 0) {
    return { ok: false, error: "Nominal tidak boleh kosong." };
  }

  // Only digits, dots, and commas are permitted beyond this point.
  if (!/^[0-9.,]+$/.test(s)) {
    return { ok: false, error: "Nominal hanya boleh berisi angka, titik, atau koma." };
  }

  if (s.startsWith(".") || s.startsWith(",") || s.endsWith(".") || s.endsWith(",")) {
    return { ok: false, error: "Posisi titik atau koma tidak valid." };
  }

  const hasDot = s.includes(".");
  const hasComma = s.includes(",");

  let intRaw = "";
  let fracRaw = "";

  if (hasDot && hasComma) {
    const lastDot = s.lastIndexOf(".");
    const lastComma = s.lastIndexOf(",");
    const decSep = lastDot > lastComma ? "." : ",";
    const thouSep = decSep === "." ? "," : ".";

    const parts = s.split(decSep);
    if (parts.length !== 2) {
      return { ok: false, error: "Pemisah desimal tidak valid." };
    }
    const [left, right] = parts;
    if (!DIGITS_ONLY_RE.test(right) || right.length < 1 || right.length > 2) {
      return { ok: false, error: "Maksimal 2 angka di belakang koma." };
    }
    const thouGroups = left.split(thouSep);
    if (
      thouGroups.length < 2 ||
      !/^[0-9]{1,3}$/.test(thouGroups[0]) ||
      !thouGroups.slice(1).every((g) => /^[0-9]{3}$/.test(g))
    ) {
      return { ok: false, error: "Format pemisah ribuan tidak valid." };
    }
    intRaw = thouGroups.join("");
    fracRaw = right;
  } else if (hasComma) {
    const groups = s.split(",");
    if (groups.length === 2 && groups[1].length >= 1 && groups[1].length <= 2) {
      intRaw = groups[0];
      fracRaw = groups[1];
    } else if (
      groups.length >= 2 &&
      /^[1-9][0-9]{0,2}$/.test(groups[0]) &&
      groups.slice(1).every((g) => /^[0-9]{3}$/.test(g))
    ) {
      intRaw = groups.join("");
      fracRaw = "";
    } else {
      return {
        ok: false,
        error: "Maksimal 2 angka di belakang koma atau gunakan pemisah ribuan 3 digit.",
      };
    }
  } else if (hasDot) {
    const groups = s.split(".");
    if (groups.length === 2 && groups[1].length >= 1 && groups[1].length <= 2) {
      intRaw = groups[0];
      fracRaw = groups[1];
    } else if (
      groups.length >= 2 &&
      /^[1-9][0-9]{0,2}$/.test(groups[0]) &&
      groups.slice(1).every((g) => /^[0-9]{3}$/.test(g))
    ) {
      intRaw = groups.join("");
      fracRaw = "";
    } else {
      return {
        ok: false,
        error: "Maksimal 2 angka di belakang titik atau gunakan pemisah ribuan 3 digit.",
      };
    }
  } else {
    intRaw = s;
    fracRaw = "";
  }

  if (!DIGITS_ONLY_RE.test(intRaw)) {
    return { ok: false, error: "Bagian angka bulat tidak valid." };
  }

  const intNormalized = stripLeadingZeros(intRaw);
  if (intNormalized.length > MAX_INT_DIGITS) {
    return { ok: false, error: "Nominal melebihi batas maksimum digit." };
  }

  const fracPadded = fracRaw.padEnd(2, "0");
  const absMinor = BigInt(intNormalized + fracPadded);
  const minor = absMinor === 0n ? 0n : negative ? -absMinor : absMinor;
  const canonical = formatMinorToApiDecimal(minor);

  return { ok: true, canonical, minor };
}

/**
 * Parse a user-entered FX rate (up to 6 decimal places, strictly > 0).
 */
export function parseUserFxRateInput(raw: string): FxRateParseResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "Kurs harus berupa teks." };
  }
  const s = raw.trim();
  if (s.length === 0) {
    return { ok: false, error: "Kurs tidak boleh kosong." };
  }
  if (/[eE_+-]/.test(s)) {
    return { ok: false, error: "Kurs harus berupa angka positif valid." };
  }

  // Allow single Indonesian comma decimal if no dot is present
  const normalized = s.includes(",") && !s.includes(".") ? s.replace(",", ".") : s;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(normalized)) {
    return { ok: false, error: "Format kurs tidak valid." };
  }

  const dotIdx = normalized.indexOf(".");
  const intRaw = dotIdx === -1 ? normalized : normalized.slice(0, dotIdx);
  const fracRaw = dotIdx === -1 ? "" : normalized.slice(dotIdx + 1);
  if (fracRaw.length > 6) {
    return { ok: false, error: "Kurs maksimal 6 angka di belakang koma." };
  }

  const intNormalized = stripLeadingZeros(intRaw);
  if (intNormalized.length > MAX_INT_DIGITS) {
    return { ok: false, error: "Kurs melebihi batas maksimum digit." };
  }

  const micro = BigInt(intNormalized + fracRaw.padEnd(6, "0"));
  if (micro <= 0n) {
    return { ok: false, error: "Kurs harus lebih besar dari 0." };
  }

  return {
    ok: true,
    canonical: formatScaledToApi(micro, 6),
    micro,
  };
}

export function addMoney(a: string, b: string): string {
  return formatMinorToApiDecimal(parseMoneyToMinor(a) + parseMoneyToMinor(b));
}

export function subMoney(a: string, b: string): string {
  return formatMinorToApiDecimal(parseMoneyToMinor(a) - parseMoneyToMinor(b));
}

export function sumMoney(values: readonly string[]): string {
  let total = 0n;
  for (const val of values) {
    total += parseMoneyToMinor(val);
  }
  return formatMinorToApiDecimal(total);
}

export function compareMoney(a: string, b: string): -1 | 0 | 1 {
  const ma = parseMoneyToMinor(a);
  const mb = parseMoneyToMinor(b);
  if (ma < mb) return -1;
  if (ma > mb) return 1;
  return 0;
}

export function isPositiveMoney(value: string): boolean {
  try {
    return parseMoneyToMinor(value) > 0n;
  } catch {
    return false;
  }
}

export function isNegativeMoney(value: string): boolean {
  try {
    return parseMoneyToMinor(value) < 0n;
  } catch {
    return false;
  }
}

/**
 * Convert an amount in a foreign currency to IDR using exact BigInt MidpointAwayFromZero rounding.
 * Matches docs/generated/api-contract.md §3:
 * idr_balance = round_dp_2(balance * rate_to_idr)
 */
export function convertToIdr(amount: string, rateToIdr: string): string {
  const amountMinor = parseMoneyToMinor(amount); // scale 2
  const rateMicro = parseDecimalToScaled(rateToIdr, 6); // scale 6
  if (rateMicro <= 0n) {
    throw new Error("Kurs konversi harus lebih besar dari 0.");
  }

  const product = amountMinor * rateMicro; // scale 8
  const negative = product < 0n;
  const absProduct = negative ? -product : product;
  const divisor = 1_000_000n;
  const quotient = absProduct / divisor;
  const remainder = absProduct % divisor;
  const roundedAbs = remainder >= 500_000n ? quotient + 1n : quotient;
  const signed = roundedAbs === 0n ? 0n : negative ? -roundedAbs : roundedAbs;
  return formatMinorToApiDecimal(signed);
}

/**
 * Validate split transaction amounts against parent transaction total using exact BigInt math.
 */
export function validateSplitSum(
  totalRaw: string,
  splitAmountsRaw: readonly string[],
  currency: Currency = "IDR",
): SplitValidationResult {
  const parsedTotal = parseUserMoneyInput(totalRaw);
  if (!parsedTotal.ok || parsedTotal.minor <= 0n) {
    return {
      valid: false,
      totalMinor: 0n,
      splitsSumMinor: 0n,
      diffMinor: 0n,
      totalCanonical: "0.00",
      splitsSumCanonical: "0.00",
      diffCanonical: "0.00",
      error: "Total transaksi harus lebih besar dari 0.",
    };
  }

  if (splitAmountsRaw.length === 0) {
    return {
      valid: false,
      totalMinor: parsedTotal.minor,
      splitsSumMinor: 0n,
      diffMinor: parsedTotal.minor,
      totalCanonical: parsedTotal.canonical,
      splitsSumCanonical: "0.00",
      diffCanonical: parsedTotal.canonical,
      error: "Tambahkan minimal 1 baris split.",
    };
  }

  let splitsSum = 0n;
  for (let i = 0; i < splitAmountsRaw.length; i += 1) {
    const parsedItem = parseUserMoneyInput(splitAmountsRaw[i]);
    if (!parsedItem.ok || parsedItem.minor <= 0n) {
      return {
        valid: false,
        totalMinor: parsedTotal.minor,
        splitsSumMinor: splitsSum,
        diffMinor: parsedTotal.minor - splitsSum,
        totalCanonical: parsedTotal.canonical,
        splitsSumCanonical: formatMinorToApiDecimal(splitsSum),
        diffCanonical: formatMinorToApiDecimal(parsedTotal.minor - splitsSum),
        error: `Nominal split baris #${i + 1} harus lebih besar dari 0.`,
      };
    }
    splitsSum += parsedItem.minor;
  }

  const diff = parsedTotal.minor - splitsSum;
  const valid = diff === 0n;

  return {
    valid,
    totalMinor: parsedTotal.minor,
    splitsSumMinor: splitsSum,
    diffMinor: diff,
    totalCanonical: parsedTotal.canonical,
    splitsSumCanonical: formatMinorToApiDecimal(splitsSum),
    diffCanonical: formatMinorToApiDecimal(diff),
    error: valid
      ? undefined
      : diff > 0n
        ? `Total split masih kurang ${formatMoney(formatMinorToApiDecimal(diff), currency)}`
        : `Total split kelebihan ${formatMoney(formatMinorToApiDecimal(-diff), currency)}`,
  };
}

function addThousandsSeparator(intDigits: string, sep: string): string {
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/**
 * Pure BigInt/string display formatting for IDR, USD, JPY, SGD.
 * Never converts to JS Number, so arbitrarily large amounts stay exact.
 */
export function formatMoney(
  value: string,
  currency: Currency = "IDR",
  options?: { showPlus?: boolean },
): string {
  let minor: bigint;
  try {
    minor = parseMoneyToMinor(value);
  } catch {
    const parsed = parseUserMoneyInput(value);
    minor = parsed.ok ? parsed.minor : 0n;
  }

  const negative = minor < 0n;
  const positive = minor > 0n;
  const absMinor = negative ? -minor : minor;
  const raw = absMinor.toString().padStart(3, "0");
  const intPart = raw.slice(0, raw.length - 2);
  const fracPart = raw.slice(raw.length - 2);

  const sign = negative ? "-" : positive && options?.showPlus ? "+" : "";

  switch (currency) {
    case "IDR":
      return `${sign}Rp ${addThousandsSeparator(intPart, ".")},${fracPart}`;
    case "USD":
      return `${sign}$${addThousandsSeparator(intPart, ",")}.${fracPart}`;
    case "SGD":
      return `${sign}S$${addThousandsSeparator(intPart, ",")}.${fracPart}`;
    case "JPY":
      return `${sign}¥${addThousandsSeparator(intPart, ",")}.${fracPart}`;
  }
}

/**
 * @internal Display-only helper for Recharts SVG axis plotting.
 * NEVER use for ledger math, comparisons, validation, or API submission.
 */
export function toChartNumber(decimalStr: string): number {
  const minor = parseMoneyToMinor(decimalStr);
  const canonical = formatMinorToApiDecimal(minor);
  const parsed = globalThis.Number(canonical);
  return globalThis.Number.isFinite(parsed) ? parsed : 0;
}
