import { describe, expect, it } from 'vitest';
import {
  applyLedgerEntry,
  balanceDue,
  bookingInvoice,
  cancelledSessionDescription,
  cancelSessionLine,
  checkBookingKind,
  creditToApply,
  type Invoice,
  type InvoiceLine,
  type InvoiceStatus,
  invoiceStatus,
  isOverdue,
  makeReference,
  parseLedgerForm,
  recordPayment,
  referencePrefix,
  statusFor,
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
        sessions: sessions.length,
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
  const inv = (paidCents: number, ...lines: ReturnType<typeof line>[]) => {
    const totalCents = lines.length * 2500;
    return { lines, totalCents, paidCents, status: statusFor(totalCents, paidCents) };
  };

  it('takes the line off an unpaid invoice, and voids one left empty', () => {
    expect(cancelSessionLine(inv(0, line('a'), line('b')), 'a')).toEqual({
      kind: 'changed',
      lines: [line('b')],
      totalCents: 2500,
      status: 'unpaid',
      paidCents: 0,
      creditCents: 0,
    });
    expect(cancelSessionLine(inv(0, line('a')), 'a')).toMatchObject({
      status: 'void',
      lines: [line('a')],
      creditCents: 0,
    });
  });

  it('turns what was paid for the cancelled session into credit', () => {
    // Paid in full for two: one comes off, its $25 is credit, the other stays paid.
    expect(cancelSessionLine(inv(5000, line('a'), line('b')), 'a')).toMatchObject({
      totalCents: 2500,
      status: 'paid',
      paidCents: 2500,
      creditCents: 2500,
    });
    // Part paid: what was paid still covers the rest, so nothing is credit yet.
    expect(cancelSessionLine(inv(2000, line('a'), line('b')), 'a')).toMatchObject({
      status: 'part_paid',
      paidCents: 2000,
      creditCents: 0,
    });
    // Voided: all of it.
    expect(cancelSessionLine(inv(1000, line('a')), 'a')).toMatchObject({
      status: 'void',
      paidCents: 0,
      creditCents: 1000,
    });
  });

  it('leaves term lines, other sessions and void invoices alone', () => {
    expect(cancelSessionLine(inv(0, line('c1', 'term')), 'c1')).toEqual({ kind: 'unchanged' });
    expect(cancelSessionLine(inv(0, line('a')), 'z')).toEqual({ kind: 'unchanged' });
    expect(cancelSessionLine({ ...inv(0, line('a')), status: 'void' }, 'a')).toEqual({
      kind: 'unchanged',
    });
  });

  describe('a session of a whole term', () => {
    const term = (cents: number, sessions: number) => ({
      description: 'Squad, whole term',
      amount: money(cents),
      source: { kind: 'term' as const, ref: 'c1' },
      sessions,
    });
    const coach = (ref: string) => ({ description: `${ref}, cancelled` });

    it('takes a share of the price off when the coach cancels it, and credits what was paid', () => {
      const paid = {
        lines: [term(10000, 4)],
        totalCents: 10000,
        paidCents: 10000,
        status: 'paid' as const,
      };
      const after = cancelSessionLine(paid, 's1', coach('s1'));
      expect(after).toMatchObject({
        totalCents: 7500,
        status: 'paid',
        paidCents: 7500,
        creditCents: 2500,
      });
      expect(after.kind === 'changed' && after.lines[1]).toEqual({
        description: 's1, cancelled',
        amount: money(-2500),
        source: { kind: 'cancelled', ref: 's1' },
      });
    });

    it('adds the shares up to the term price exactly, and voids it once all are cancelled', () => {
      let inv: {
        lines: InvoiceLine[];
        totalCents: number;
        paidCents: number;
        status: InvoiceStatus;
      } = { lines: [term(10000, 3)], totalCents: 10000, paidCents: 0, status: 'unpaid' };
      const shares: number[] = [];
      for (const ref of ['s1', 's2', 's3']) {
        const next = cancelSessionLine(inv, ref, coach(ref));
        if (next.kind !== 'changed') throw new Error('unchanged');
        shares.push(inv.totalCents - next.totalCents);
        inv = { ...inv, ...next };
      }
      expect(shares).toEqual([3333, 3333, 3334]);
      expect(inv.status).toBe('void');
    });

    it('changes nothing when a student cancels, twice for one session, or on an old invoice', () => {
      const inv = {
        lines: [term(9000, 3)],
        totalCents: 9000,
        paidCents: 0,
        status: 'unpaid' as const,
      };
      expect(cancelSessionLine(inv, 's1')).toEqual({ kind: 'unchanged' });
      const once = cancelSessionLine(inv, 's1', coach('s1'));
      if (once.kind !== 'changed') throw new Error('unchanged');
      expect(cancelSessionLine({ ...inv, ...once }, 's1', coach('s1'))).toEqual({
        kind: 'unchanged',
      });
      const { sessions: _, ...old } = term(9000, 3);
      expect(cancelSessionLine({ ...inv, lines: [old] }, 's1', coach('s1'))).toEqual({
        kind: 'unchanged',
      });
    });

    it('names the cancelled session by its date in the class timezone', () => {
      expect(
        cancelledSessionDescription(
          { name: { en: 'Squad' }, timeZone: 'Australia/Sydney' },
          '2026-12-14T07:00:00.000Z',
        ),
      ).toBe('Squad, 2026-12-14, cancelled');
    });
  });

  it('applies as much credit as a new invoice needs, or all there is', () => {
    expect(creditToApply(1000, 2500)).toBe(1000);
    expect(creditToApply(4000, 2500)).toBe(2500);
    expect(creditToApply(0, 2500)).toBe(0);
  });
});

describe('the payment ledger', () => {
  const inv = (status: 'unpaid' | 'void' = 'unpaid', paidCents = 0) => ({
    status,
    totalCents: 5000,
    paidCents,
  });

  it('moves an invoice through part paid and paid, and back with refunds', () => {
    expect(applyLedgerEntry(inv(), 2000)).toEqual({
      kind: 'applied',
      status: 'part_paid',
      paidCents: 2000,
      creditCents: 0,
    });
    expect(applyLedgerEntry(inv('unpaid', 2000), 3000)).toMatchObject({ status: 'paid' });
    expect(applyLedgerEntry(inv('unpaid', 5000), -5000)).toMatchObject({
      status: 'unpaid',
      paidCents: 0,
    });
  });

  it('turns a payment beyond the total into credit, leaving the invoice paid', () => {
    expect(applyLedgerEntry(inv('unpaid', 4000), 1500)).toEqual({
      kind: 'applied',
      status: 'paid',
      paidCents: 5000,
      creditCents: 500,
    });
  });

  it('refuses a payment on a void invoice and a refund beyond what was paid', () => {
    expect(applyLedgerEntry(inv('void'), 100)).toEqual({ kind: 'rejected', reason: 'void' });
    expect(applyLedgerEntry(inv('void', 300), -300)).toEqual({
      kind: 'applied',
      status: 'void',
      paidCents: 0,
      creditCents: 0,
    });
    expect(applyLedgerEntry(inv('unpaid', 300), -301)).toEqual({
      kind: 'rejected',
      reason: 'more-than-paid',
    });
  });

  it('takes whole cents, a manual method and a short note', () => {
    const form = {
      entryId: 'b3c1f6a2-0000',
      amountCents: 2500,
      method: 'cash',
      note: '  at court ',
    };
    expect(parseLedgerForm(form)).toEqual({
      kind: 'valid',
      value: { ...form, note: 'at court' },
    });
    expect(parseLedgerForm({ ...form, note: undefined })).toMatchObject({ value: { note: null } });
    expect(
      parseLedgerForm({ entryId: 'x', amountCents: 25.5, method: 'stripe', note: 'n'.repeat(501) }),
    ).toEqual({ kind: 'invalid', fields: ['entryId', 'amountCents', 'method', 'note'] });
    expect(parseLedgerForm({ ...form, amountCents: 0 })).toMatchObject({ fields: ['amountCents'] });
    expect(parseLedgerForm(null)).toMatchObject({ kind: 'invalid' });
  });
});
