import { describe, expect, it } from 'vitest';
import { formatMoneyInput, parseMoneyInput } from './money';

describe('parseMoneyInput', () => {
  it.each([
    ['25', 2500],
    ['25.5', 2550],
    ['25.50', 2550],
    ['0.05', 5],
    [' 1,250.00 ', 125000],
    ['0', 0],
    // 0.1 + 0.2 style float errors can't happen: digits are read, not multiplied.
    ['19.99', 1999],
  ])('reads %j as %i cents', (text, cents) => {
    expect(parseMoneyInput(text)).toBe(cents);
  });

  it.each(['', 'abc', '25.555', '-5', '1,25', '$25', '25.'])('refuses %j', (text) => {
    expect(parseMoneyInput(text)).toBeNull();
  });
});

describe('formatMoneyInput', () => {
  it('writes cents back the way they are typed', () => {
    expect([2500, 2550, 5, 0, 125000].map(formatMoneyInput)).toEqual([
      '25',
      '25.50',
      '0.05',
      '0',
      '1250',
    ]);
  });

  it('round-trips with parseMoneyInput', () => {
    for (const cents of [0, 1, 99, 100, 1999, 123456]) {
      expect(parseMoneyInput(formatMoneyInput(cents))).toBe(cents);
    }
  });
});
