import { DomainRuleError } from './domain.errors';

/**
 * Phase 0 financial kernel: supported currencies and manual exchange-rate
 * conversion with exact integer arithmetic.
 *
 * Invariants (see docs/architecture/exchange-rate-policy.md):
 * - Only DZD, SAR and EUR are supported. Anything else is rejected, never
 *   silently coerced.
 * - Amounts cross this module as decimal strings. Internally they are
 *   converted to BigInt minor units (1/100). Floating point is never used.
 * - An exchange rate is always an explicit manual entry with the direction
 *   "1 BASE = rate QUOTE" (for example 1 SAR = 36.50 DZD). This module only
 *   performs arithmetic on a rate the caller already captured; persisting
 *   the immutable snapshot on a Payment row is Phase 1 work.
 * - A same-currency transfer must carry no rate at all. Inventing a 1.0 rate
 *   would create a fake snapshot in the audit trail.
 * - Conversion rounds HALF_UP to the target minor unit. The rounding
 *   residual is part of the recorded conversion result; it is never
 *   classified as revenue or loss automatically.
 */
export const SUPPORTED_CURRENCIES = ['DZD', 'SAR', 'EUR'] as const;

export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number];

export const DEFAULT_AGENCY_CURRENCY: CurrencyCode = 'DZD';

/** Rates accept at most six decimal places; more precision is rejected. */
export const FX_RATE_DECIMAL_PLACES = 6;
const FX_RATE_SCALE = 10n ** BigInt(FX_RATE_DECIMAL_PLACES);

/**
 * Largest representable converted amount in minor units, aligned with the
 * Phase 1 persistence contract of Decimal(19,2) (ADR-0002/0005). Conversions
 * that would exceed the column they must be stored in are rejected here
 * instead of failing later at the database boundary.
 */
export const MAX_CONVERTED_MINOR_UNITS = 10n ** 19n - 1n;

/** Money amounts accept at most two decimal places (minor unit = 1/100). */
export const MONEY_DECIMAL_PLACES = 2;
const MINOR_UNIT_SCALE = 10n ** BigInt(MONEY_DECIMAL_PLACES);

const MONEY_PATTERN = /^(?:0|[1-9]\d{0,15})(?:\.(\d{1,2}))?$/;
const FX_RATE_PATTERN = /^(?:0|[1-9]\d{0,5})(?:\.(\d{1,6}))?$/;

export function isSupportedCurrency(value: string): value is CurrencyCode {
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(value);
}

/**
 * Normalizes (trim + upper-case) and validates a currency code against the
 * approved supported set. Throws DomainRuleError instead of guessing.
 */
export function assertSupportedCurrency(value: string): CurrencyCode {
  const normalized = value.trim().toUpperCase();
  if (!isSupportedCurrency(normalized)) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Unsupported currency "${value}". Supported currencies are ${SUPPORTED_CURRENCIES.join(', ')}.`,
    );
  }
  return normalized;
}

/**
 * Parses a non-negative decimal money string into BigInt minor units.
 * More than two decimal places is rejected rather than silently rounded,
 * because rounding a customer-entered amount without recording it would
 * corrupt the payment record.
 */
export function parseMoneyToMinorUnits(amount: string): bigint {
  const match = MONEY_PATTERN.exec(amount.trim());
  if (!match) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Money amounts must be non-negative decimal values with at most two decimal places.',
    );
  }
  const [whole] = amount.trim().split('.');
  const fraction = match[1] ?? '';
  return BigInt(whole) * MINOR_UNIT_SCALE + BigInt(fraction.padEnd(MONEY_DECIMAL_PLACES, '0') || '0');
}

/** Formats BigInt minor units back to a canonical decimal string. */
export function formatMinorUnits(minorUnits: bigint): string {
  if (minorUnits < 0n) {
    throw new DomainRuleError('INVALID_INPUT', 'Money amounts must not be negative.');
  }
  return `${minorUnits / MINOR_UNIT_SCALE}.${String(minorUnits % MINOR_UNIT_SCALE).padStart(2, '0')}`;
}

/** Parses a strictly positive payment amount. Zero/negative payments do not exist; refunds reference the original payment instead. */
export function parsePositiveMoneyToMinorUnits(amount: string): bigint {
  const minorUnits = parseMoneyToMinorUnits(amount);
  if (minorUnits === 0n) {
    throw new DomainRuleError('INVALID_INPUT', 'A payment amount must be greater than zero.');
  }
  return minorUnits;
}

/**
 * A manually entered exchange-rate quote: 1 unit of baseCurrency buys
 * `rate` units of quoteCurrency (e.g. base SAR, quote DZD, rate "36.50"
 * means 1 SAR = 36.50 DZD).
 */
export interface FxRateQuote {
  baseCurrency: CurrencyCode;
  quoteCurrency: CurrencyCode;
  /** Canonical decimal string of the rate, at most six decimal places. */
  rate: string;
}

export type FxConversionDirection = 'MULTIPLY' | 'DIVIDE';

export interface FxRateSnapshot extends FxRateQuote {
  /**
   * How this conversion used the quote:
   * MULTIPLY when converting base -> quote, DIVIDE when converting
   * quote -> base. Persisted with every payment so the direction used at
   * recording time can never be reinterpreted later.
   */
  direction: FxConversionDirection;
}

export interface ConvertMoneyInput {
  /** Positive decimal string amount in fromCurrency. */
  amount: string;
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  /** Required when fromCurrency !== toCurrency; must be absent when they are equal. */
  fxRate?: FxRateQuote | null;
}

export interface ConvertMoneyResult {
  /** Converted amount as a canonical decimal string in toCurrency. */
  amount: string;
  currency: CurrencyCode;
  /** Immutable snapshot of the rate used, or null for same-currency conversions. */
  fxRateSnapshot: FxRateSnapshot | null;
}

/**
 * Validates a caller-supplied rate quote and returns it in canonical form.
 * Zero, negative, non-decimal, scientific-notation and >6-decimal-place
 * rates are rejected. A quote whose base equals its quote is rejected:
 * same-currency amounts carry no rate (see module invariants).
 */
export function assertFxRateQuote(input: FxRateQuote): FxRateQuote {
  const baseCurrency = assertSupportedCurrency(input.baseCurrency);
  const quoteCurrency = assertSupportedCurrency(input.quoteCurrency);
  if (baseCurrency === quoteCurrency) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'An exchange-rate quote must name two different currencies; same-currency amounts carry no rate.',
    );
  }
  const rate = input.rate.trim();
  const match = FX_RATE_PATTERN.exec(rate);
  if (!match) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Exchange rates must be positive decimal values with at most six decimal places.',
    );
  }
  const rateScaled = parseFxRateToScaled(rate);
  if (rateScaled === 0n) {
    throw new DomainRuleError('INVALID_INPUT', 'Exchange rates must be greater than zero.');
  }
  return Object.freeze({ baseCurrency, quoteCurrency, rate: formatFxRate(rateScaled) });
}

/**
 * Converts a positive amount between supported currencies using an explicit
 * manual rate quote. Booking currency, payment currency and reporting
 * currency are independent inputs; this function never assumes they match.
 */
export function convertMoney(input: ConvertMoneyInput): ConvertMoneyResult {
  const fromCurrency = assertSupportedCurrency(input.fromCurrency);
  const toCurrency = assertSupportedCurrency(input.toCurrency);
  const amountMinor = parsePositiveMoneyToMinorUnits(input.amount);

  if (fromCurrency === toCurrency) {
    if (input.fxRate) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        'Same-currency conversions must not carry an exchange rate.',
      );
    }
    return { amount: formatMinorUnits(amountMinor), currency: toCurrency, fxRateSnapshot: null };
  }

  if (!input.fxRate) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Converting between different currencies requires an explicitly entered exchange rate.',
    );
  }

  const quote = assertFxRateQuote(input.fxRate);
  const rateScaled = parseFxRateToScaled(quote.rate);

  let direction: FxConversionDirection;
  let convertedMinor: bigint;
  if (fromCurrency === quote.baseCurrency && toCurrency === quote.quoteCurrency) {
    direction = 'MULTIPLY';
    convertedMinor = divideRoundingHalfUp(amountMinor * rateScaled, FX_RATE_SCALE);
  } else if (fromCurrency === quote.quoteCurrency && toCurrency === quote.baseCurrency) {
    direction = 'DIVIDE';
    convertedMinor = divideRoundingHalfUp(amountMinor * FX_RATE_SCALE, rateScaled);
  } else {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'The exchange-rate quote does not cover the conversion currency pair.',
    );
  }

  if (convertedMinor > MAX_CONVERTED_MINOR_UNITS) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'The converted amount exceeds the supported monetary range.',
    );
  }

  if (convertedMinor === 0n) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'The converted amount rounds to zero; check the amount and exchange rate.',
    );
  }

  return {
    amount: formatMinorUnits(convertedMinor),
    currency: toCurrency,
    fxRateSnapshot: Object.freeze({ ...quote, direction }),
  };
}

function parseFxRateToScaled(rate: string): bigint {
  const match = FX_RATE_PATTERN.exec(rate);
  if (!match) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Exchange rates must be positive decimal values with at most six decimal places.',
    );
  }
  const [whole] = rate.split('.');
  const fraction = match[1] ?? '';
  return BigInt(whole) * FX_RATE_SCALE + BigInt(fraction.padEnd(FX_RATE_DECIMAL_PLACES, '0') || '0');
}

function formatFxRate(rateScaled: bigint): string {
  const whole = rateScaled / FX_RATE_SCALE;
  const fraction = String(rateScaled % FX_RATE_SCALE)
    .padStart(FX_RATE_DECIMAL_PLACES, '0')
    .replace(/0+$/, '');
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}

/** Integer division rounding HALF_UP. Inputs are always non-negative here. */
function divideRoundingHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}
