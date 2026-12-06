import { randomUUID } from 'node:crypto';
import {
  bookingInvoice,
  generateSessions,
  type InvoiceClass,
  parseClassTemplate,
} from '@racket-club/core';
import { describe, expect, it, vi } from 'vitest';
import type { InvoiceDraft } from '../booking-store';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { dynamoBookingStore } from './booking-store';
import { joinWaitlist, MAX_SEATS } from './bookings';
import { createDb } from './client';
import { dynamoScheduleStore } from './schedule-store';

// Reference digits come from randomInt; a test can line up a clash.
const draws = vi.hoisted(() => ({ queue: [] as number[] }));
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return {
    ...real,
    randomInt: (max: number) => draws.queue.shift() ?? real.randomInt(max),
  };
});

const { data } = createDb(localNames.table);
const schedule = dynamoScheduleStore(data);
const bookings = dynamoBookingStore(data);
const now = '2026-12-01T00:00:00.000Z';

/** Mondays 6 pm Sydney, 7 to 28 December 2026: four sessions at $25 (or $90 the term). */
async function classWith(capacity: number, per: 'session' | 'term' = 'session') {
  const tenantId = `test-${randomUUID()}`;
  const parsed = parseClassTemplate({
    name: { en: 'Beginners' },
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity,
    price: { cents: per === 'term' ? 9000 : 2500, per },
    term: { start: '2026-12-07', end: '2026-12-28' },
  });
  if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
  const cls = newClass(parsed.value, {
    classId: randomUUID(),
    coachId: 'coach',
    currency: 'AUD',
    timeZone: 'Australia/Sydney',
    now,
  });
  await schedule.createClass(tenantId, cls, generateSessions(parsed.value, cls.timeZone));
  const sessions = (await schedule.getClass(tenantId, cls.classId))?.sessions ?? [];
  const draft = (picked: typeof sessions, kind: 'single' | 'term'): InvoiceDraft => {
    const inv = bookingInvoice(cls as InvoiceClass, picked, kind);
    return {
      invoiceId: randomUUID(),
      coachId: cls.coachId,
      referencePrefix: 'RC',
      currency: 'AUD',
      lines: inv.lines,
      totalCents: inv.total.cents,
      dueAt: inv.dueAt,
    };
  };
  const book = (userId: string, picked: typeof sessions, kind: 'single' | 'term' = 'term') =>
    bookings.book(
      tenantId,
      userId,
      picked.map((s) => ({ ...s, bookingId: randomUUID() })),
      now,
      draft(picked, kind),
    );
  const promotion = () =>
    per === 'term' ? null : draft([sessions[0] as (typeof sessions)[0]], 'single');
  const cancel = (userId: string, slot: string) =>
    bookings.cancel(tenantId, userId, cls.classId, slot, now, promotion);
  return { tenantId, classId: cls.classId, sessions, book, cancel };
}

describe('invoices raised with bookings', () => {
  it('raises one invoice for a whole term, due when it starts, with a fresh reference', async () => {
    const c = await classWith(5);
    const booked = await c.book('linh', c.sessions);
    expect(booked).toMatchObject({
      kind: 'booked',
      invoice: { reference: expect.stringMatching(/^RC-\d{4}$/) },
    });
    const [invoice, ...others] = await bookings.invoicesOf(c.tenantId, 'linh');
    expect(others).toEqual([]);
    expect(invoice).toMatchObject({
      status: 'unpaid',
      totalCents: 10_000,
      dueAt: '2026-12-07T07:00:00.000Z',
      coachId: 'coach',
    });
    expect(invoice?.lines.map((l) => [l.description, l.amount.cents])).toEqual([
      ['Beginners, 2026-12-07', 2500],
      ['Beginners, 2026-12-14', 2500],
      ['Beginners, 2026-12-21', 2500],
      ['Beginners, 2026-12-28', 2500],
    ]);
    // Every booking points at the invoice it raised.
    const items = await data.entities.booking.query
      .byUser({ tenantId: c.tenantId, userId: 'linh' })
      .go();
    expect(new Set(items.data.map((b) => b.invoiceId))).toEqual(new Set([invoice?.invoiceId]));
  });

  it('bills nothing when the booking is refused', async () => {
    const c = await classWith(1);
    await c.book('sam', [c.sessions[1] as (typeof c.sessions)[0]], 'single');
    expect(await c.book('linh', c.sessions)).toMatchObject({ kind: 'rejected', reason: 'full' });
    expect(await bookings.invoicesOf(c.tenantId, 'linh')).toEqual([]);
  });

  it('takes a cancelled session off an unpaid invoice, and voids it once empty', async () => {
    const c = await classWith(5);
    const [first, second] = c.sessions as [(typeof c.sessions)[0], (typeof c.sessions)[0]];
    await c.book('linh', [first, second]);
    await c.cancel('linh', first.slot);
    expect((await bookings.invoicesOf(c.tenantId, 'linh'))[0]).toMatchObject({
      status: 'unpaid',
      totalCents: 2500,
      lines: [{ source: { kind: 'session', ref: second.sessionId } }],
    });
    await c.cancel('linh', second.slot);
    expect((await bookings.invoicesOf(c.tenantId, 'linh'))[0]).toMatchObject({ status: 'void' });
  });

  it('leaves an invoice with money paid, and a whole-term line, as they are', async () => {
    const c = await classWith(5);
    const [first] = c.sessions as [(typeof c.sessions)[0]];
    await c.book('linh', [first], 'single');
    const [inv] = await bookings.invoicesOf(c.tenantId, 'linh');
    await data.entities.invoice
      .patch({ tenantId: c.tenantId, userId: 'linh', invoiceId: inv?.invoiceId as string })
      .set({ status: 'part_paid', dueAt: inv?.dueAt as string })
      .go();
    await c.cancel('linh', first.slot);
    expect((await bookings.invoicesOf(c.tenantId, 'linh'))[0]).toMatchObject({
      status: 'part_paid',
      totalCents: 2500,
    });

    const term = await classWith(5, 'term');
    await term.book('sam', term.sessions);
    await term.cancel('sam', (term.sessions[0] as (typeof term.sessions)[0]).slot);
    expect(await bookings.invoicesOf(term.tenantId, 'sam')).toMatchObject([
      { status: 'unpaid', totalCents: 9000, lines: [{ source: { kind: 'term' } }] },
    ]);
  });

  it('bills the student promoted from the waitlist in the same write', async () => {
    const c = await classWith(1);
    const [first] = c.sessions as [(typeof c.sessions)[0]];
    await c.book('sam', [first], 'single');
    await joinWaitlist(data, {
      tenantId: c.tenantId,
      userId: 'linh',
      classId: c.classId,
      slot: first.slot,
      joinedAt: now,
    });
    expect(await c.cancel('sam', first.slot)).toMatchObject({ promoted: { userId: 'linh' } });
    expect(await bookings.invoicesOf(c.tenantId, 'sam')).toMatchObject([{ status: 'void' }]);
    expect(await bookings.invoicesOf(c.tenantId, 'linh')).toMatchObject([
      { status: 'unpaid', totalCents: 2500, dueAt: first.startsAt },
    ]);
  });

  it('fits the largest booking, 49 seats and its invoice, in one transaction', async () => {
    const tenantId = `test-${randomUUID()}`;
    const seats = [];
    // Two weekly classes over 25 weeks give 50 sessions; book all but one.
    for (const weekday of [1, 3]) {
      const parsed = parseClassTemplate({
        name: { en: 'Squad' },
        venue: 'Sports Hall',
        weekday,
        startTime: '18:00',
        durationMinutes: 90,
        capacity: 5,
        price: { cents: 2500, per: 'session' },
        term: { start: '2027-01-04', end: '2027-06-24' },
      });
      if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
      const cls = newClass(parsed.value, {
        classId: randomUUID(),
        coachId: 'coach',
        currency: 'AUD',
        timeZone: 'Australia/Sydney',
        now,
      });
      await schedule.createClass(tenantId, cls, generateSessions(parsed.value, cls.timeZone));
      seats.push(...((await schedule.getClass(tenantId, cls.classId))?.sessions ?? []));
    }
    const picked = seats.slice(0, MAX_SEATS);
    expect(picked).toHaveLength(49);
    const inv = bookingInvoice(
      {
        classId: 'x',
        name: { en: 'Squad' },
        price: { cents: 2500, currency: 'AUD', per: 'session' },
        timeZone: 'Australia/Sydney',
      },
      picked,
      'term',
    );
    const booked = await bookings.book(
      tenantId,
      'linh',
      picked.map((s) => ({ ...s, bookingId: randomUUID() })),
      now,
      {
        invoiceId: randomUUID(),
        coachId: 'coach',
        referencePrefix: 'RC',
        currency: 'AUD',
        lines: inv.lines,
        totalCents: inv.total.cents,
        dueAt: inv.dueAt,
      },
    );
    expect(booked).toMatchObject({ kind: 'booked' });
    expect(await bookings.invoicesOf(tenantId, 'linh')).toMatchObject([{ totalCents: 49 * 2500 }]);
  });

  it('draws another reference when one is taken', async () => {
    const c = await classWith(5);
    const [first, second] = c.sessions as [(typeof c.sessions)[0], (typeof c.sessions)[0]];
    draws.queue.push(4821);
    expect(await c.book('sam', [first], 'single')).toMatchObject({
      invoice: { reference: 'RC-4821' },
    });
    draws.queue.push(4821, 1234);
    expect(await c.book('linh', [second], 'single')).toMatchObject({
      invoice: { reference: 'RC-1234' },
    });
    expect((await bookings.invoicesOf(c.tenantId, 'linh')).map((i) => i.reference)).toEqual([
      'RC-1234',
    ]);
  });
});

describe('the payments ledger', () => {
  const entry = (entryId: string, invoiceId: string, amountCents: number) => ({
    invoiceId,
    entryId,
    amountCents,
    method: 'cash' as const,
    note: null,
    recordedBy: 'coach',
    recordedAt: now,
  });
  async function invoiceFor(userId: string) {
    const c = await classWith(5);
    await c.book(userId, c.sessions.slice(0, 2));
    const [inv] = await bookings.invoicesOf(c.tenantId, userId);
    return { tenantId: c.tenantId, invoiceId: inv?.invoiceId as string };
  }

  it('records a resent entry once, even when both copies race', async () => {
    const { tenantId, invoiceId } = await invoiceFor('linh');
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        bookings.recordLedgerEntry(tenantId, 'linh', entry('e-1', invoiceId, 2000)),
      ),
    );
    expect(results.map((r) => r.kind).sort()).toEqual(['recorded', 'replayed', 'replayed']);
    expect(await bookings.ledgerOf(tenantId, 'linh')).toHaveLength(1);
    expect((await bookings.invoicesOf(tenantId, 'linh'))[0]).toMatchObject({
      status: 'part_paid',
      paidCents: 2000,
    });
  });

  it('counts every payment made at the same time', async () => {
    const { tenantId, invoiceId } = await invoiceFor('linh');
    await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((id) =>
        bookings.recordLedgerEntry(tenantId, 'linh', entry(`e-${id}`, invoiceId, 1000)),
      ),
    );
    expect((await bookings.invoicesOf(tenantId, 'linh'))[0]).toMatchObject({
      status: 'paid',
      paidCents: 5000,
      paidAt: now,
    });
    expect(await bookings.ledgerOf(tenantId, 'linh')).toHaveLength(5);
  });

  it('keeps refunds in the ledger and takes the invoice back below paid', async () => {
    const { tenantId, invoiceId } = await invoiceFor('linh');
    await bookings.recordLedgerEntry(tenantId, 'linh', entry('e-1', invoiceId, 5000));
    const refunded = await bookings.recordLedgerEntry(tenantId, 'linh', {
      ...entry('e-2', invoiceId, -1500),
      method: 'bank_transfer',
      note: 'one session missed',
    });
    expect(refunded).toMatchObject({
      kind: 'recorded',
      invoice: { status: 'part_paid', paidCents: 3500, paidAt: null },
    });
    expect(
      await bookings.recordLedgerEntry(tenantId, 'linh', entry('e-3', invoiceId, -3501)),
    ).toEqual({
      kind: 'rejected',
      reason: 'more-than-paid',
    });
    expect((await bookings.ledgerOf(tenantId, 'linh')).map((e) => [e.amountCents, e.note])).toEqual(
      [
        [5000, null],
        [-1500, 'one session missed'],
      ],
    );
    expect(await bookings.recordLedgerEntry(tenantId, 'sam', entry('e-4', invoiceId, 100))).toEqual(
      { kind: 'not-found' },
    );
  });
});
