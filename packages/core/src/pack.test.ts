import { describe, expect, it } from 'vitest';
import { money } from './money';
import { packExpiry, packInvoice, packState, parsePackForm } from './pack';

describe('class packs', () => {
  const form = { name: { en: ' Ten pack ' }, sessions: 10, priceCents: 20000, validityDays: 180 };

  it('takes a name, whole sessions and cents, and a validity in days', () => {
    expect(parsePackForm(form)).toEqual({
      kind: 'valid',
      value: {
        name: { en: 'Ten pack', vi: null },
        sessions: 10,
        priceCents: 20000,
        validityDays: 180,
        active: true,
      },
    });
    expect(
      parsePackForm({ ...form, active: false, name: { en: 'A', vi: 'Gói 10' } }),
    ).toMatchObject({ value: { active: false, name: { vi: 'Gói 10' } } });
    expect(
      parsePackForm({ name: { en: '' }, sessions: 0, priceCents: 19.5, validityDays: 731 }),
    ).toEqual({
      kind: 'invalid',
      fields: ['name.en', 'sessions', 'priceCents', 'validityDays'],
    });
  });

  it('lasts its validity from when it was bought', () => {
    expect(packExpiry('2026-12-01T00:00:00.000Z', 180)).toBe('2027-05-30T00:00:00.000Z');
  });

  it('bills one line for the pack, due a week after it is bought', () => {
    expect(packInvoice(form as never, 'h1', 'AUD', '2026-12-01T00:00:00.000Z')).toEqual({
      lines: [
        {
          description: ' Ten pack , 10 sessions',
          amount: money(20000),
          source: { kind: 'pack', ref: 'h1' },
        },
      ],
      totalCents: 20000,
      dueAt: '2026-12-08T00:00:00.000Z',
    });
  });

  it('is usable once paid, with sessions left, until it expires', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const held = { sessionsLeft: 3, expiresAt: '2026-12-31T00:00:00.000Z' };
    expect(packState(held, false, now)).toBe('awaiting-payment');
    expect(packState(held, true, now)).toBe('active');
    expect(packState({ ...held, sessionsLeft: 0 }, true, now)).toBe('used');
    expect(packState({ ...held, expiresAt: '2026-12-10T00:00:00.000Z' }, true, now)).toBe(
      'expired',
    );
  });
});
