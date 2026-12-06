import { marshall } from '@aws-sdk/util-dynamodb';
import { describe, expect, it } from 'vitest';
import { domainEventsFrom, type StreamRecord } from './from-stream';

const booking = {
  pk: 'T#default#SESSION#beginners_2026-12-07T07:00:00.000Z',
  sk: 'BOOKING#u1',
  __edb_e__: 'booking',
  __edb_v__: '1',
  tenantId: 'default',
  bookingId: 'b1',
  sessionId: 'beginners_2026-12-07T07:00:00.000Z',
  userId: 'u1',
};

const record = (
  eventName: string,
  images: { new?: object; old?: object },
  at: number | Date = 1_796_000_000,
): StreamRecord => ({
  eventID: 'rec-1',
  eventName,
  dynamodb: {
    NewImage: images.new ? marshall(images.new) : undefined,
    OldImage: images.old ? marshall(images.old) : undefined,
    ApproximateCreationDateTime: at,
  },
});

describe('domainEventsFrom', () => {
  it('turns a new booking into booking.created, keyed by the stream record', () => {
    expect(domainEventsFrom(record('INSERT', { new: booking }))).toEqual([
      {
        id: 'rec-1',
        name: 'booking.created',
        tenantId: 'default',
        occurredAt: new Date(1_796_000_000_000).toISOString(),
        payload: { bookingId: 'b1', sessionId: booking.sessionId, userId: 'u1' },
      },
    ]);
  });

  it('accepts the Date timestamps the DynamoDB Streams API returns', () => {
    const at = new Date('2026-12-01T10:00:00.000Z');
    expect(domainEventsFrom(record('INSERT', { new: booking }, at))[0]?.occurredAt).toBe(
      '2026-12-01T10:00:00.000Z',
    );
  });

  it('turns a deleted booking into booking.cancelled', () => {
    const [event] = domainEventsFrom(record('REMOVE', { old: booking }));
    expect(event?.name).toBe('booking.cancelled');
    expect(event?.payload).toEqual({
      bookingId: 'b1',
      sessionId: booking.sessionId,
      userId: 'u1',
    });
  });

  it('adds booking.promoted for a seat given from the waitlist, with its own id', () => {
    const events = domainEventsFrom(record('INSERT', { new: { ...booking, fromWaitlist: true } }));
    expect(events.map((e) => [e.id, e.name])).toEqual([
      ['rec-1', 'booking.created'],
      ['rec-1#promoted', 'booking.promoted'],
    ]);
    expect(events[1]?.payload).toEqual({
      bookingId: 'b1',
      sessionId: booking.sessionId,
      userId: 'u1',
    });
  });

  it('turns a present tick into one session.attended per booking', () => {
    const tick = (before: object, after: object) =>
      domainEventsFrom(
        record('MODIFY', { old: { ...booking, ...before }, new: { ...booking, ...after } }),
      );
    const [first] = tick({}, { attended: true });
    expect(first).toMatchObject({
      id: 'b1#attended',
      name: 'session.attended',
      payload: { sessionId: booking.sessionId, userId: 'u1' },
    });
    // Ticked again after an untick: the same event id, so it dedupes downstream.
    expect(tick({ attended: false }, { attended: true })[0]?.id).toBe('b1#attended');
    expect(tick({}, { attended: false })).toEqual([]);
    expect(tick({ attended: true }, { attended: true })).toEqual([]);
  });

  it('turns joining a waitlist into booking.waitlisted', () => {
    const entry = { ...booking, __edb_e__: 'waitlist', sk: 'WAIT#u1', joinedAt: 'x' };
    expect(domainEventsFrom(record('INSERT', { new: entry }))[0]).toMatchObject({
      name: 'booking.waitlisted',
      payload: { sessionId: booking.sessionId, userId: 'u1' },
    });
    // Leaving or being promoted is told by the booking, not the waitlist entry.
    expect(domainEventsFrom(record('REMOVE', { old: entry }))).toEqual([]);
  });

  it('turns new users and invoices into user.registered and invoice.created', () => {
    const user = { __edb_e__: 'user', tenantId: 't', userId: 'u2', locale: 'vi' };
    const invoice = {
      __edb_e__: 'invoice',
      tenantId: 't',
      invoiceId: 'i1',
      userId: 'u2',
      totalCents: 25000,
    };
    expect(domainEventsFrom(record('INSERT', { new: user }))[0]).toMatchObject({
      name: 'user.registered',
      tenantId: 't',
      payload: { userId: 'u2', locale: 'vi' },
    });
    expect(domainEventsFrom(record('INSERT', { new: invoice }))[0]).toMatchObject({
      name: 'invoice.created',
      payload: { invoiceId: 'i1', userId: 'u2', totalCents: 25000 },
    });
  });

  it('turns the payment that settles an invoice into payment.marked_paid, once per invoice', () => {
    const unpaid = {
      __edb_e__: 'invoice',
      tenantId: 't',
      invoiceId: 'i1',
      userId: 'u2',
      totalCents: 2500,
      paidCents: 1000,
      status: 'part_paid',
      dueAt: '2026-12-07T07:00:00.000Z',
    };
    const paid = (paidAt: string) => ({ ...unpaid, status: 'paid', paidCents: 2500, paidAt });
    expect(
      domainEventsFrom(record('MODIFY', { old: unpaid, new: paid('2026-12-07T07:00:00.000Z') })),
    ).toEqual([
      {
        id: 'i1#paid',
        name: 'payment.marked_paid',
        tenantId: 't',
        occurredAt: expect.any(String),
        payload: { invoiceId: 'i1', userId: 'u2', amountCents: 2500, onTime: true },
      },
    ]);
    const late = domainEventsFrom(
      record('MODIFY', { old: unpaid, new: paid('2026-12-08T01:00:00.000Z') }),
    );
    expect(late[0]?.payload).toMatchObject({ onTime: false });
    // A part payment, or another change to an invoice already paid, is no such event.
    expect(
      domainEventsFrom(record('MODIFY', { old: { ...unpaid, paidCents: 0 }, new: unpaid })),
    ).toEqual([]);
    const settled = paid('2026-12-07T07:00:00.000Z');
    expect(
      domainEventsFrom(record('MODIFY', { old: settled, new: { ...settled, status: 'overpaid' } })),
    ).toEqual([]);
  });

  it('turns each booking in a cancelled session into session.cancelled', () => {
    const at = { ...booking, startsAt: '2026-12-07T07:00:00.000Z', sessionCancelled: false };
    const events = domainEventsFrom(
      record('MODIFY', { old: at, new: { ...at, sessionCancelled: true } }),
    );
    expect(events).toEqual([
      {
        id: 'rec-1',
        name: 'session.cancelled',
        tenantId: 'default',
        occurredAt: new Date(1_796_000_000 * 1000).toISOString(),
        payload: { sessionId: booking.sessionId, bookingId: 'b1', userId: 'u1' },
      },
    ]);
  });

  it('turns each booking in a moved session into session.moved, with both times', () => {
    const at = { ...booking, startsAt: '2026-12-07T07:00:00.000Z', sessionCancelled: false };
    const moved = { ...at, startsAt: '2026-12-08T07:00:00.000Z' };
    expect(domainEventsFrom(record('MODIFY', { old: at, new: moved }))).toMatchObject([
      {
        id: 'rec-1',
        name: 'session.moved',
        payload: {
          sessionId: booking.sessionId,
          bookingId: 'b1',
          userId: 'u1',
          from: '2026-12-07T07:00:00.000Z',
          to: '2026-12-08T07:00:00.000Z',
        },
      },
    ]);
    const resited = { ...at, venue: 'Court 9' };
    expect(
      domainEventsFrom(record('MODIFY', { old: { ...at, venue: 'Hall' }, new: resited })),
    ).toMatchObject([
      {
        id: 'rec-1',
        name: 'session.venue_changed',
        payload: { userId: 'u1', from: 'Hall', to: 'Court 9' },
      },
    ]);
    // Both in one change: two events, each with its own id.
    const both = domainEventsFrom(
      record('MODIFY', { old: at, new: { ...moved, sessionCancelled: true } }),
    );
    expect(both.map((e) => [e.id, e.name])).toEqual([
      ['rec-1', 'session.cancelled'],
      ['rec-1/moved', 'session.moved'],
    ]);
  });

  it('ignores updates, plugin records, settings and idempotency claims', () => {
    expect(domainEventsFrom(record('MODIFY', { new: booking, old: booking }))).toEqual([]);
    for (const item of [
      { pk: 'T#default#P#gamification#', sk: 'ledger#u1#e1', value: {} },
      { pk: 'T#default#IDEMP#x', sk: 'IDEMP' },
      { __edb_e__: 'settings', tenantId: 'default' },
      { __edb_e__: 'session', tenantId: 'default' },
    ]) {
      expect(domainEventsFrom(record('INSERT', { new: item }))).toEqual([]);
    }
    expect(domainEventsFrom({ eventName: 'INSERT' })).toEqual([]);
  });
});
