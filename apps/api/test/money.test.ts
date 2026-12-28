import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '../src/domain/domain.errors';
import {
  assertFxRateQuote,
  assertSupportedCurrency,
  convertMoney,
  formatMinorUnits,
  isSupportedCurrency,
  parseMoneyToMinorUnits,
  parsePositiveMoneyToMinorUnits,
  type FxRateQuote,
} from '../src/domain/money';

const sarDzdQuote = { baseCurrency: 'SAR', quoteCurrency: 'DZD', rate: '36.50' } as const;

describe('supported currencies', () => {
  it('accepts exactly DZD, SAR and EUR (case-insensitively)', () => {
    expect(assertSupportedCurrency('DZD')).toBe('DZD');
    expect(assertSupportedCurrency('sar')).toBe('SAR');
    expect(assertSupportedCurrency(' EUR ')).toBe('EUR');
    expect(isSupportedCurrency('USD')).toBe(false);
  });

  it('rejects unsupported currencies instead of coercing them', () => {
    expect(() => assertSupportedCurrency('USD')).toThrow(DomainRuleError);
    expect(() => assertSupportedCurrency('US')).toThrow(DomainRuleError);
    expect(() => assertSupportedCurrency('')).toThrow(DomainRuleError);
  });
});

describe('money parsing (no floating point)', () => {
  it('parses decimal strings to exact BigInt minor units', () => {
    expect(parseMoneyToMinorUnits('7')).toBe(700n);
    expect(parseMoneyToMinorUnits('0.05')).toBe(5n);
    expect(parseMoneyToMinorUnits('1234567.89')).toBe(123456789n);
    expect(formatMinorUnits(700n)).toBe('7.00');
    expect(formatMinorUnits(5n)).toBe('0.05');
  });

  it('rejects more than two decimal places rather than rounding silently', () => {
    expect(() => parseMoneyToMinorUnits('10.999')).toThrow(DomainRuleError);
  });

  it('rejects negative and non-decimal amounts', () => {
    expect(() => parseMoneyToMinorUnits('-5.00')).toThrow(DomainRuleError);
    expect(() => parseMoneyToMinorUnits('1e3')).toThrow(DomainRuleError);
    expect(() => parseMoneyToMinorUnits('1,000.00')).toThrow(DomainRuleError);
  });

  it('rejects zero for positive payment amounts', () => {
    expect(() => parsePositiveMoneyToMinorUnits('0.00')).toThrow(DomainRuleError);
    expect(parsePositiveMoneyToMinorUnits('0.01')).toBe(1n);
  });
});

describe('exchange-rate quotes (manual rate: 1 BASE = rate QUOTE)', () => {
  it('canonicalizes a valid quote', () => {
    expect(assertFxRateQuote(sarDzdQuote)).toEqual({
      baseCurrency: 'SAR',
      quoteCurrency: 'DZD',
      rate: '36.5',
    });
  });

  it('rejects zero, negative and non-decimal rates', () => {
    for (const rate of ['0', '0.000000', '-36.50', 'abc', '1e2']) {
      expect(() => assertFxRateQuote({ ...sarDzdQuote, rate })).toThrow(DomainRuleError);
    }
  });

  it('rejects excessive rate precision beyond six decimal places', () => {
    expect(() => assertFxRateQuote({ ...sarDzdQuote, rate: '36.1234567' })).toThrow(DomainRuleError);
    expect(assertFxRateQuote({ ...sarDzdQuote, rate: '36.123456' }).rate).toBe('36.123456');
  });

  it('rejects a quote whose base and quote currencies are identical', () => {
    expect(() =>
      assertFxRateQuote({ baseCurrency: 'DZD', quoteCurrency: 'DZD', rate: '1' }),
    ).toThrow(DomainRuleError);
  });

  it('rejects unsupported currencies in a quote', () => {
    // Runtime callers supply untrusted strings; the type only holds after validation.
    const untrustedQuote = { baseCurrency: 'USD', quoteCurrency: 'DZD', rate: '150' } as unknown as FxRateQuote;
    expect(() => assertFxRateQuote(untrustedQuote)).toThrow(DomainRuleError);
  });
});

describe('convertMoney', () => {
  it('converts base -> quote by multiplying (1 SAR = 36.50 DZD)', () => {
    const result = convertMoney({
      amount: '100.00',
      fromCurrency: 'SAR',
      toCurrency: 'DZD',
      fxRate: sarDzdQuote,
    });
    expect(result.amount).toBe('3650.00');
    expect(result.currency).toBe('DZD');
    expect(result.fxRateSnapshot).toEqual({
      baseCurrency: 'SAR',
      quoteCurrency: 'DZD',
      rate: '36.5',
      direction: 'MULTIPLY',
    });
  });

  it('converts quote -> base by dividing with the same quote', () => {
    const result = convertMoney({
      amount: '3650.00',
      fromCurrency: 'DZD',
      toCurrency: 'SAR',
      fxRate: sarDzdQuote,
    });
    expect(result.amount).toBe('100.00');
    expect(result.fxRateSnapshot?.direction).toBe('DIVIDE');
  });

  it('rounds HALF_UP to the target minor unit in both directions', () => {
    // 0.05 SAR * 36.50 = 1.825 DZD -> 1.83 (half up, exact integer math)
    expect(
      convertMoney({ amount: '0.05', fromCurrency: 'SAR', toCurrency: 'DZD', fxRate: sarDzdQuote }).amount,
    ).toBe('1.83');
    // 100.00 DZD / 36.50 = 2.7397... SAR -> 2.74
    expect(
      convertMoney({ amount: '100.00', fromCurrency: 'DZD', toCurrency: 'SAR', fxRate: sarDzdQuote }).amount,
    ).toBe('2.74');
  });

  it('requires no rate for same-currency conversions and records no snapshot', () => {
    const result = convertMoney({ amount: '10.5', fromCurrency: 'DZD', toCurrency: 'DZD' });
    expect(result.amount).toBe('10.50');
    expect(result.fxRateSnapshot).toBeNull();

    expect(() =>
      convertMoney({ amount: '10.00', fromCurrency: 'DZD', toCurrency: 'DZD', fxRate: sarDzdQuote }),
    ).toThrow(DomainRuleError);
  });

  it('requires an explicit rate when currencies differ and never invents one', () => {
    expect(() =>
      convertMoney({ amount: '10.00', fromCurrency: 'EUR', toCurrency: 'DZD' }),
    ).toThrow(DomainRuleError);
  });

  it('rejects a quote that does not cover the conversion pair', () => {
    expect(() =>
      convertMoney({ amount: '10.00', fromCurrency: 'EUR', toCurrency: 'DZD', fxRate: sarDzdQuote }),
    ).toThrow(DomainRuleError);
  });

  it('rejects zero/negative payment amounts', () => {
    expect(() =>
      convertMoney({ amount: '0.00', fromCurrency: 'SAR', toCurrency: 'DZD', fxRate: sarDzdQuote }),
    ).toThrow(DomainRuleError);
    expect(() =>
      convertMoney({ amount: '-1.00', fromCurrency: 'SAR', toCurrency: 'DZD', fxRate: sarDzdQuote }),
    ).toThrow(DomainRuleError);
  });

  it('rejects conversions that round to a zero amount', () => {
    expect(() =>
      convertMoney({ amount: '0.01', fromCurrency: 'DZD', toCurrency: 'SAR', fxRate: sarDzdQuote }),
    ).toThrow(DomainRuleError);
  });

  it('rejects conversions that exceed the Decimal(19,2) supporting range', () => {
    // 9,999,999,999,999,999.99 (largest accepted input) x 100 exceeds
    // Decimal(19,2) max 99,999,999,999,999,999.99 and must be rejected
    // here rather than at a future database boundary.
    expect(() =>
      convertMoney({
        amount: '9999999999999999.99',
        fromCurrency: 'SAR',
        toCurrency: 'DZD',
        fxRate: { baseCurrency: 'SAR', quoteCurrency: 'DZD', rate: '100' },
      }),
    ).toThrow(DomainRuleError);
    // ... while a result inside the range is accepted exactly.
    expect(
      convertMoney({
        amount: '9999999999999999.99',
        fromCurrency: 'SAR',
        toCurrency: 'DZD',
        fxRate: { baseCurrency: 'SAR', quoteCurrency: 'DZD', rate: '10' },
      }).amount,
    ).toBe('99999999999999999.90');
  });

  it('documents round-trip drift: each conversion is independent and rounded once', () => {
    // 100.00 DZD / 36.50 = 2.74 SAR (HALF_UP); back-converting the recorded
    // 2.74 SAR gives 100.01 DZD. The +0.01 is a rounding residual of the two
    // recorded conversions — history is never re-converted to force symmetry.
    const toSar = convertMoney({ amount: '100.00', fromCurrency: 'DZD', toCurrency: 'SAR', fxRate: sarDzdQuote });
    const back = convertMoney({ amount: toSar.amount, fromCurrency: 'SAR', toCurrency: 'DZD', fxRate: sarDzdQuote });
    expect(toSar.amount).toBe('2.74');
    expect(back.amount).toBe('100.01');
  });

  it('documents quote orientation: inverse-oriented quotes quantize differently at 6dp', () => {
    // Direct quote 1 SAR = 36.50 DZD gives exactly 3650.00 for 100 SAR.
    // The inverse orientation 1 DZD = 0.027397 SAR (6dp truncation of
    // 1/36.50) gives 3650.03. Policy: quote as 1 foreign = X DZD (see
    // exchange-rate-policy.md) so the entered digits are the exact ones.
    const inverse = convertMoney({
      amount: '100.00',
      fromCurrency: 'SAR',
      toCurrency: 'DZD',
      fxRate: { baseCurrency: 'DZD', quoteCurrency: 'SAR', rate: '0.027397' },
    });
    expect(inverse.amount).toBe('3650.03');
    expect(Object.isFrozen(inverse.fxRateSnapshot)).toBe(true);
  });

  it('returns an immutable snapshot independent of later caller mutations or newer rates', () => {
    const mutableQuote = { baseCurrency: 'SAR', quoteCurrency: 'DZD', rate: '36.50' } as {
      baseCurrency: 'SAR';
      quoteCurrency: 'DZD';
      rate: string;
    };
    const recorded = convertMoney({
      amount: '100.00',
      fromCurrency: 'SAR',
      toCurrency: 'DZD',
      fxRate: mutableQuote,
    });

    // A newer manual rate entered afterwards must not rewrite history.
    mutableQuote.rate = '40.00';
    const later = convertMoney({
      amount: '100.00',
      fromCurrency: 'SAR',
      toCurrency: 'DZD',
      fxRate: mutableQuote,
    });

    expect(recorded.fxRateSnapshot?.rate).toBe('36.5');
    expect(recorded.amount).toBe('3650.00');
    expect(later.amount).toBe('4000.00');
    expect(later.fxRateSnapshot?.rate).toBe('40');
  });
});
