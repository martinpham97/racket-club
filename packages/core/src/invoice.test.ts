import { describe, expect, it } from 'vitest';
import {
  balanceDue,
  bookingInvoice,
  checkBookingKind,
  type Invoice,
  invoiceStatus,
  isOverdue,
  makeReference,
  recordPayment,
  referencePrefix,
  removeSessionLine,
} from './invoice';
import { money } from './money';

const invoice = (): Invoice => ({
  id: 'inv1',
  reference: 'RC-0001',
  userId: 'u1',
  coachId: 'owner',
  currency: 'AUD',
  lines: [
    {
      description: 'Term 1 intermediate',
      amount: money(20000),
      source: { kind: 'term', ref: 't1' },
    },
    {
      description: 'Restring BG65',
      amount: money(3500),
      source: { kind: 'plugin', ref: 'stringing' },
    },
  ],
  payments: [],
  dueAt: '2026-12-01T00:00:00.000Z',
  voided: false,
});

const pay = (id: string, cents: number) => ({
  id,
  amount: money(cents),
  method: 'payid' as const,
  recordedBy: 'owner',
  recordedAt: '2026-11-20T00:00:00.000Z',
});

describe('invoices with manual payments', () => {
  it('moves from unpaid to part paid to paid', () => {
    let inv = invoice();
    expect(invoiceStatus(inv)).toBe('unpaid');
    inv = recordPayment(inv, pay('p1', 10000));
    expect(invoiceStatus(inv)).toBe('part_paid');
    expect(balanceDue(inv).cents).toBe(13500);
    inv = recordPayment(inv, pay('p2', 13500));
    expect(invoiceStatus(inv)).toBe('paid');
  });

  it('is idempotent for the same payment id', () => {
    const once = recordPayment(invoice(), pay('p1', 5000));
    const twice = recordPayment(once, pay('p1', 5000));
    expect(twice.payments).toHaveLength(1);
  });

  it('allows refunds as negative entries and detects overpayment', () => {
    let inv = recordPayment(invoice(), pay('p1', 25000));
    expect(invoiceStatus(inv)).toBe('overpaid');
    inv = recordPayment(inv, pay('r1', -1500));
    expect(invoiceStatus(inv)).toBe('paid');
  });

  it('refuses payments on void invoices and in another currency', () => {
    expect(() => recordPayment({ ...invoice(), voided: true }, pay('p1', 100))).toThrow();
    expect(() =>
      recordPayment(invoice(), { ...pay('p1', 100), amount: money(100, 'USD') }),
    ).toThrow();
  });

  it('knows when an invoice is overdue', () => {
    const inv = invoice();
    expect(isOverdue(inv, new Date('2026-11-30T00:00:00Z'))).toBe(false);
    expect(isOverdue(inv, new Date('2026-12-02T00:00:00Z'))).toBe(true);
    const paid = recordPayment(inv, pay('p1', 23500));
    expect(isOverdue(paid, new Date('2026-12-02T00:00:00Z'))).toBe(false);
  });

  it('makes short bank-transfer references', () => {
    expect(makeReference('rc', 42)).toBe('RC-0042');
    expect(makeReference('RC', 123456)).toBe('RC-3456');
  });
});

describe('the invoice a booking raises', () => {
  const perSession = {
    classId: 'c1',
    name: { en: 'Beginners' },
    price: { cents: 2500, currency: 'AUD', per: 'session' as const },
    timeZone: 'Australia/Sydney',
  };
  const perTerm = {
    ...perSession,
    price: { ...perSession.price, cents: 20000, per: 'term' as const },
  };
  // 6 pm Sydney on Monday 7 and 14 December 2026.
  const sessions = [
    { sessionId: 'c1_b', startsAt: '2026-12-14T07:00:00.000Z' },
    { sessionId: 'c1_a', startsAt: '2026-12-07T07:00:00.000Z' },
  ];

  it('bills one line per session, due when the first one starts', () => {
    const inv = bookingInvoice(perSession, sessions, 'term');
    expect(inv.total).toEqual(money(5000));
    expect(inv.dueAt).toBe('2026-12-07T07:00:00.000Z');
    expect(inv.lines).toEqual([
      {
        description: 'Beginners, 2026-12-14',
        amount: money(2500),
        source: { kind: 'session', ref: 'c1_b' },
      },
      {
        description: 'Beginners, 2026-12-07',
        amount: money(2500),
        source: { kind: 'session', ref: 'c1_a' },
      },
    ]);
  });

  it('bills a class priced per term as one line, and only as a whole term', () => {
    expect(bookingInvoice(perTerm, sessions, 'term').lines).toEqual([
      {
        description: 'Beginners, whole term',
        amount: money(20000),
        source: { kind: 'term', ref: 'c1' },
      },
    ]);
    expect(checkBookingKind(perTerm, 'single')).toEqual({ kind: 'rejected', reason: 'term-only' });
    expect(checkBookingKind(perTerm, 'term')).toEqual({ kind: 'allowed' });
    expect(checkBookingKind(perSession, 'single')).toEqual({ kind: 'allowed' });
    expect(() => bookingInvoice(perTerm, sessions, 'single')).toThrow('term only');
    expect(() => bookingInvoice(perSession, [], 'single')).toThrow('at least one');
  });

  it.each([
    ['Racket Club', 'RC'],
    ['Badminton Club Sydney', 'BCS'],
    ['Câu lạc bộ Cầu lông', 'CLB'],
    ['Smash', 'RC'],
    ['123', 'RC'],
  ])('takes the reference letters from %s', (name, prefix) => {
    expect(referencePrefix(name)).toBe(prefix);
  });
});

describe('cancelling a session on an invoice', () => {
  const line = (ref: string, kind: 'session' | 'term' = 'session') => ({
    description: ref,
    amount: money(2500),
    source: { kind, ref },
  });
  const inv = (status: 'unpaid' | 'part_paid', ...lines: ReturnType<typeof line>[]) => ({
    lines,
    currency: 'AUD',
    status,
  });

  it('takes the line off an unpaid invoice, and voids one left empty', () => {
    expect(removeSessionLine(inv('unpaid', line('a'), line('b')), 'a')).toEqual({
      kind: 'updated',
      lines: [line('b')],
      total: money(2500),
    });
    expect(removeSessionLine(inv('unpaid', line('a')), 'a')).toEqual({ kind: 'void' });
  });

  it('leaves term lines, other sessions and invoices with money paid alone', () => {
    expect(removeSessionLine(inv('unpaid', line('c1', 'term')), 'c1')).toEqual({
      kind: 'unchanged',
    });
    expect(removeSessionLine(inv('unpaid', line('a')), 'z')).toEqual({ kind: 'unchanged' });
    expect(removeSessionLine(inv('part_paid', line('a')), 'a')).toEqual({ kind: 'unchanged' });
  });
});
