import assert from 'node:assert/strict';

export const DEFAULT_MONETARY_FIELDS = new Set([
  'balance',
  'idr_balance',
  'amount',
  'idr_amount',
  'account_balance',
  'admin_fee',
  'total_income',
  'total_expense',
  'net_cashflow',
  'net_worth_idr',
  'safe_to_spend_daily',
  'amount_limit',
  'spent',
  'remaining',
  'usage_pct',
  'projected_end_of_month',
  'rate_to_idr',
  'income',
  'expense',
  'net',
  'share_pct',
  'total_idr',
  'transfer_amount',
]);

const DECIMAL_STR_RE = /^-?\d+(?:\.\d+)?$/;
const SIGNED_DECIMAL_STR_RE = /^[+-]?\d+(?:\.\d+)?$/;

function pow10(scale) {
  if (!Number.isInteger(scale) || scale < 0) {
    throw new RangeError(`scale must be a non-negative integer, got ${scale}`);
  }
  return 10n ** BigInt(scale);
}

/**
 * Returns true iff `val` is a canonical decimal string (never a JS number, never scientific notation).
 */
export function isDecimalString(val) {
  return typeof val === 'string' && DECIMAL_STR_RE.test(val);
}

/**
 * Parses an exact decimal string (or bigint minor units) into a BigInt at the given decimal scale.
 * Explicitly rejects JS `number` values to prevent IEEE-754 float drift.
 */
export function parseDecimalToMinor(value, scale = 2) {
  if (typeof value === 'number') {
    throw new TypeError(`JS number is forbidden for monetary math: ${value}`);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value !== 'string' || !SIGNED_DECIMAL_STR_RE.test(value)) {
    throw new TypeError(`Invalid decimal string: ${JSON.stringify(value)}`);
  }

  let s = value;
  let negative = false;
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }

  const dotIdx = s.indexOf('.');
  let intPart = s;
  let fracPart = '';
  if (dotIdx !== -1) {
    intPart = s.slice(0, dotIdx);
    fracPart = s.slice(dotIdx + 1);
  }

  if (fracPart.length > scale) {
    // Allow trailing zeros beyond scale only if strictly zero? No — throw if > scale to catch precision overflow.
    throw new RangeError(
      `Decimal "${value}" has ${fracPart.length} fractional digits, exceeding scale=${scale}`,
    );
  }

  const factor = pow10(scale);
  const paddedFrac = scale === 0 ? '' : fracPart.padEnd(scale, '0');
  const major = BigInt(intPart) * factor;
  const minor = scale === 0 ? 0n : BigInt(paddedFrac);
  const absVal = major + minor;
  if (absVal === 0n) {
    return 0n;
  }
  return negative ? -absVal : absVal;
}

/**
 * Formats a BigInt minor-unit value into a fixed-scale decimal string.
 * Normalizes -0n to "0.00" (or "0" when scale === 0).
 */
export function formatMinor(minor, scale = 2) {
  if (typeof minor !== 'bigint') {
    throw new TypeError(`formatMinor requires a bigint, got ${typeof minor}`);
  }
  const factor = pow10(scale);
  if (minor === 0n) {
    return scale === 0 ? '0' : `0.${'0'.repeat(scale)}`;
  }
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  if (scale === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }
  const intPart = abs / factor;
  const fracPart = (abs % factor).toString().padStart(scale, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

export function addDec(a, b, scale = 2) {
  return formatMinor(parseDecimalToMinor(a, scale) + parseDecimalToMinor(b, scale), scale);
}

export function subDec(a, b, scale = 2) {
  return formatMinor(parseDecimalToMinor(a, scale) - parseDecimalToMinor(b, scale), scale);
}

export function sumDec(values, scale = 2) {
  let acc = 0n;
  for (const v of values) {
    acc += parseDecimalToMinor(v, scale);
  }
  return formatMinor(acc, scale);
}

export function cmpDec(a, b, scale = 2) {
  const ma = parseDecimalToMinor(a, scale);
  const mb = parseDecimalToMinor(b, scale);
  if (ma < mb) return -1;
  if (ma > mb) return 1;
  return 0;
}

export function negDec(a, scale = 2) {
  const m = parseDecimalToMinor(a, scale);
  return formatMinor(m === 0n ? 0n : -m, scale);
}

/**
 * Exact BigInt currency conversion: amount (scale=2) * rate_to_idr (scale=6) -> IDR (scale=2).
 * Supports 'HALF_EVEN' (banker's rounding, default) and 'HALF_UP'.
 */
export function mulRateToIdr(amountStr, rateToIdrStr, rounding = 'HALF_EVEN') {
  if (rounding !== 'HALF_EVEN' && rounding !== 'HALF_UP') {
    throw new RangeError(`Unsupported rounding mode: ${rounding}`);
  }
  const amountMinor = parseDecimalToMinor(amountStr, 2);
  const rateMicro = parseDecimalToMinor(rateToIdrStr, 6);
  const product = amountMinor * rateMicro; // scale = 8
  const divisor = 1_000_000n; // 10^6 -> scale 2
  const half = divisor / 2n;

  const negative = product < 0n;
  const absProd = negative ? -product : product;
  const quotient = absProd / divisor;
  const remainder = absProd % divisor;

  let roundUp = false;
  if (remainder > half) {
    roundUp = true;
  } else if (remainder === half) {
    if (rounding === 'HALF_UP') {
      roundUp = true;
    } else {
      // HALF_EVEN: round up only if quotient is odd
      roundUp = (quotient & 1n) === 1n;
    }
  }

  const finalAbs = roundUp ? quotient + 1n : quotient;
  const signed = negative && finalAbs !== 0n ? -finalAbs : finalAbs;
  return formatMinor(signed, 2);
}

/**
 * Asserts that `actual` is a decimal string (NOT a JSON number) equal in exact minor units to `expected`.
 */
export function assertDecimalEq(actual, expected, message = '', scale = 2) {
  const prefix = message ? `${message}: ` : '';
  assert.equal(
    typeof actual,
    'string',
    `${prefix}expected decimal string, got ${typeof actual} (${JSON.stringify(actual)})`,
  );
  assert.ok(
    isDecimalString(actual),
    `${prefix}expected canonical decimal string, got ${JSON.stringify(actual)}`,
  );
  const actualMinor = parseDecimalToMinor(actual, scale);
  const expectedMinor = parseDecimalToMinor(expected, scale);
  assert.equal(
    actualMinor,
    expectedMinor,
    `${prefix}expected decimal ${formatMinor(expectedMinor, scale)}, got ${actual}`,
  );
}

/**
 * Asserts that `actual` is a decimal string and <= 0.
 */
export function assertDecimalLeZero(actual, message = '', scale = 2) {
  const prefix = message ? `${message}: ` : '';
  assert.equal(
    typeof actual,
    'string',
    `${prefix}expected decimal string, got ${typeof actual} (${JSON.stringify(actual)})`,
  );
  assert.ok(
    isDecimalString(actual),
    `${prefix}expected canonical decimal string, got ${JSON.stringify(actual)}`,
  );
  const minor = parseDecimalToMinor(actual, scale);
  assert.ok(minor <= 0n, `${prefix}expected decimal <= 0, got ${actual}`);
}

/**
 * Verifies both parsed JSON structure and raw JSON text so no monetary/rate field
 * is serialized as a JS number or in scientific notation (e/E).
 */
export function assertNoFloatDrift(rawJsonText, monetaryFieldNames = DEFAULT_MONETARY_FIELDS) {
  assert.equal(typeof rawJsonText, 'string', 'assertNoFloatDrift requires raw JSON text');
  const fieldSet =
    monetaryFieldNames instanceof Set ? monetaryFieldNames : new Set(monetaryFieldNames);

  let parsed;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (err) {
    assert.fail(`assertNoFloatDrift: invalid JSON payload: ${err.message}`);
  }

  function walk(node, path) {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [key, val] of Object.entries(node)) {
        const childPath = path ? `${path}.${key}` : key;
        if (fieldSet.has(key) && val !== null && val !== undefined) {
          assert.notEqual(
            typeof val,
            'number',
            `Float drift violation at ${childPath}: monetary field serialized as JSON number (${val})`,
          );
          assert.equal(
            typeof val,
            'string',
            `Monetary field at ${childPath} must be a decimal string, got ${typeof val}`,
          );
          assert.ok(
            !/[eE]/.test(val),
            `Scientific notation forbidden at ${childPath}: ${JSON.stringify(val)}`,
          );
          assert.ok(
            isDecimalString(val),
            `Invalid decimal string at ${childPath}: ${JSON.stringify(val)}`,
          );
        }
        walk(val, childPath);
      }
    }
  }

  walk(parsed, '$');

  // Also scan raw JSON text for unquoted numeric tokens or scientific-notation strings on monetary keys.
  for (const field of fieldSet) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const unquotedNumRe = new RegExp(`"${escaped}"\\s*:\\s*-?\\d`, 'g');
    const matchNum = unquotedNumRe.exec(rawJsonText);
    assert.equal(
      matchNum,
      null,
      `Raw JSON float drift violation: key "${field}" has an unquoted numeric value`,
    );

    const sciStrRe = new RegExp(`"${escaped}"\\s*:\\s*"[^"]*[eE][+-]?\\d+[^"]*"`, 'g');
    const matchSci = sciStrRe.exec(rawJsonText);
    assert.equal(
      matchSci,
      null,
      `Raw JSON scientific notation violation: key "${field}" contains exponent notation`,
    );
  }
}
