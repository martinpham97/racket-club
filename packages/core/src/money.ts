/** Money is stored as integer cents plus an ISO currency code. Never floats. */
export interface Money {
  cents: number;
  currency: string;
}

export function money(cents: number, currency = 'AUD'): Money {
  if (!Number.isInteger(cents)) throw new Error(`Money must be whole cents, got ${cents}`);
  return { cents, currency };
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { cents: a.cents + b.cents, currency: a.currency };
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { cents: a.cents - b.cents, currency: a.currency };
}

export function formatMoney(m: Money, locale = 'en-AU'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: m.currency }).format(
    m.cents / 100,
  );
}

/**
 * A price the coach typed, in whole currency units with up to two decimals ("25", "25.5",
 * "1,250.00"), as integer cents; null if it isn't one. Parsed from the digits, never via floats.
 */
export function parseMoneyInput(text: string): number | null {
  const m = /^\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (!m) return null;
  const whole = Number((m[1] ?? '').replaceAll(',', ''));
  const fraction = Number((m[2] ?? '').padEnd(2, '0'));
  const cents = whole * 100 + fraction;
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Cents as the coach would type them back: 2550 is "25.50", 2500 is "25". */
export function formatMoneyInput(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const fraction = cents % 100;
  return fraction === 0 ? String(whole) : `${whole}.${String(fraction).padStart(2, '0')}`;
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
}
