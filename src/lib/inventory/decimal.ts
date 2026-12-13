/**
 * Exact fixed-point decimal arithmetic backed by BigInt.
 *
 * Mirrors PostgreSQL NUMERIC rounding (`ROUND(x, scale)`, half away from zero)
 * so UI previews, validation helpers, and domain unit tests match database
 * calculations without IEEE-754 floating-point drift.
 *
 * NOTE: PostgreSQL remains the sole authoritative ledger & valuation engine.
 */

export type DecimalInput = string | number | bigint;

const DECIMAL_REGEX = /^([+-])?(\d+)(?:\.(\d+))?$/;

export function pow10(scale: number): bigint {
  if (!Number.isInteger(scale) || scale < 0 || scale > 18) {
    throw new RangeError(`Invalid decimal scale: ${scale}`);
  }
  return 10n ** BigInt(scale);
}

/**
 * Rounds an integer numerator/denominator ratio half-away-from-zero,
 * matching PostgreSQL `ROUND(numeric, scale)`.
 */
export function divideRoundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new RangeError('Division by zero in exact decimal arithmetic.');
  }

  const negative = numerator < 0n !== denominator < 0n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;

  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  const rounded = remainder * 2n >= absDen ? quotient + 1n : quotient;

  return negative ? -rounded : rounded;
}

/**
 * Parses a decimal string/number/bigint into an exact scaled BigInt at `scale`.
 * Extra fractional digits beyond `scale` are rounded half-away-from-zero.
 */
export function parseScaledDecimal(value: DecimalInput, scale = 4): bigint {
  if (typeof value === 'bigint') {
    return value * pow10(scale);
  }

  const raw = typeof value === 'number' ? value.toString() : value.trim();
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError(`Non-finite numeric value: ${value}`);
  }

  // Handle scientific notation from JS numbers (e.g. 1e-6) deterministically.
  const normalized = normalizeDecimalString(raw);
  const match = DECIMAL_REGEX.exec(normalized);
  if (!match) {
    throw new RangeError(`Invalid decimal format: "${raw}"`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';

  if (fracPart.length <= scale) {
    const paddedFrac = fracPart.padEnd(scale, '0');
    const combined = BigInt(intPart + paddedFrac);
    return sign * combined;
  }

  // Exact rounding when source has more fractional digits than target scale.
  const sourceScale = fracPart.length;
  const rawInt = BigInt(intPart + fracPart);
  const divisor = pow10(sourceScale - scale);
  const rounded = divideRoundHalfAwayFromZero(rawInt, divisor);
  return sign * rounded;
}

function normalizeDecimalString(input: string): string {
  const trimmed = input.trim();
  if (!/[eE]/.test(trimmed)) {
    return trimmed;
  }

  const [mantissaRaw, expRaw] = trimmed.split(/[eE]/);
  const exp = Number.parseInt(expRaw ?? '0', 10);
  if (!Number.isInteger(exp)) {
    throw new RangeError(`Invalid scientific notation: "${input}"`);
  }

  let mantissa = mantissaRaw ?? '';
  let sign = '';
  if (mantissa.startsWith('-') || mantissa.startsWith('+')) {
    sign = mantissa[0] === '-' ? '-' : '';
    mantissa = mantissa.slice(1);
  }

  const [intPart = '0', fracPart = ''] = mantissa.split('.');
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;

  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Formats a scaled BigInt into a canonical fixed-scale string (e.g. "12.5000").
 */
export function formatScaledDecimal(scaled: bigint, scale = 4): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const factor = pow10(scale);

  if (scale === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }

  const intPart = abs / factor;
  const fracPart = (abs % factor).toString().padStart(scale, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

/**
 * Multiplies two scaled BigInts (with scales `scaleA` and `scaleB`) and returns
 * the result rounded half-away-from-zero at `targetScale`.
 */
export function multiplyScaled(
  a: bigint,
  scaleA: number,
  b: bigint,
  scaleB: number,
  targetScale = 4,
): bigint {
  const product = a * b;
  const combinedScale = scaleA + scaleB;

  if (combinedScale === targetScale) {
    return product;
  }
  if (combinedScale < targetScale) {
    return product * pow10(targetScale - combinedScale);
  }
  return divideRoundHalfAwayFromZero(product, pow10(combinedScale - targetScale));
}

/**
 * Divides two scaled BigInts (with scales `scaleA` and `scaleB`) and returns
 * the quotient rounded half-away-from-zero at `targetScale`.
 */
export function divideScaled(
  a: bigint,
  scaleA: number,
  b: bigint,
  scaleB: number,
  targetScale = 4,
): bigint {
  if (b === 0n) {
    throw new RangeError('Division by zero in scaled decimal division.');
  }

  const exponentDiff = targetScale + scaleB - scaleA;
  if (exponentDiff >= 0) {
    return divideRoundHalfAwayFromZero(a * pow10(exponentDiff), b);
  }
  return divideRoundHalfAwayFromZero(a, b * pow10(-exponentDiff));
}

export function isWholeScaledQuantity(scaled: bigint, scale = 4): boolean {
  return scaled % pow10(scale) === 0n;
}
