import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { CoreEventMap, CoreEventName, DomainEvent } from '@racket-club/core';

/**
 * A DynamoDB stream record in the shape both sources share: the Lambda event source and the
 * DynamoDB Streams API (which the local runner polls). Images are in DynamoDB JSON.
 */
export interface StreamRecord {
  eventID?: string;
  eventName?: 'INSERT' | 'MODIFY' | 'REMOVE' | string;
  dynamodb?: {
    NewImage?: Record<string, unknown>;
    OldImage?: Record<string, unknown>;
    /** Seconds since epoch from Lambda; a Date from the Streams API. */
    ApproximateCreationDateTime?: number | Date;
  };
}

type Item = Record<string, unknown>;
type CoreEvent = { [N in CoreEventName]: DomainEvent<N, CoreEventMap[N]> }[CoreEventName];

const image = (img: Record<string, unknown> | undefined): Item | undefined =>
  img ? unmarshall(img as Parameters<typeof unmarshall>[0]) : undefined;

const str = (item: Item, key: string) => String(item[key] ?? '');

/**
 * The domain events one table change stands for. Only core entities (marked by ElectroDB's
 * `__edb_e__`) produce events; plugin records, settings and idempotency claims don't.
 * The event id is the stream record's id, so a redelivered record is the same event.
 */
export function domainEventsFrom(record: StreamRecord): CoreEvent[] {
  const after = image(record.dynamodb?.NewImage);
  const before = image(record.dynamodb?.OldImage);
  const item = after ?? before;
  if (!item || !record.eventID) return [];

  const at = record.dynamodb?.ApproximateCreationDateTime;
  const occurredAt = (
    at instanceof Date ? at : new Date(typeof at === 'number' ? at * 1000 : 0)
  ).toISOString();
  const base = { id: record.eventID, tenantId: str(item, 'tenantId'), occurredAt };
  const entity = item.__edb_e__;

  if (record.eventName === 'INSERT' && after) {
    if (entity === 'booking') {
      const payload = {
        bookingId: str(after, 'bookingId'),
        sessionId: str(after, 'sessionId'),
        userId: str(after, 'userId'),
      };
      const created: CoreEvent = { ...base, name: 'booking.created', payload };
      if (after.fromWaitlist !== true) return [created];
      // Two events from one record need two ids, so a redelivery still dedupes each.
      return [created, { ...base, id: `${base.id}#promoted`, name: 'booking.promoted', payload }];
    }
    if (entity === 'waitlist') {
      return [
        {
          ...base,
          name: 'booking.waitlisted',
          payload: { sessionId: str(after, 'sessionId'), userId: str(after, 'userId') },
        },
      ];
    }
    if (entity === 'user') {
      return [
        {
          ...base,
          name: 'user.registered',
          payload: { userId: str(after, 'userId'), locale: after.locale === 'vi' ? 'vi' : 'en' },
        },
      ];
    }
    if (entity === 'invoice') {
      return [
        {
          ...base,
          name: 'invoice.created',
          payload: {
            invoiceId: str(after, 'invoiceId'),
            userId: str(after, 'userId'),
            totalCents: Number(after.totalCents ?? 0),
          },
        },
      ];
    }
  }
  // The coach recorded the payment that settled the invoice.
  if (record.eventName === 'MODIFY' && before && after && entity === 'invoice') {
    const settled = (i: Item) => i.status === 'paid' || i.status === 'overpaid';
    if (!settled(after) || settled(before)) return [];
    return [
      {
        ...base,
        // Keyed by the invoice: paid, refunded and paid again is one payment to reward.
        id: `${str(after, 'invoiceId')}#paid`,
        name: 'payment.marked_paid',
        payload: {
          invoiceId: str(after, 'invoiceId'),
          userId: str(after, 'userId'),
          amountCents: Number(after.paidCents ?? 0),
          onTime: str(after, 'paidAt') <= str(after, 'dueAt'),
        },
      },
    ];
  }
  // The coach cancelled, moved or re-sited the session (each booking changes in the same write),
  // or ticked the student present.
  if (record.eventName === 'MODIFY' && before && after && entity === 'booking') {
    const ids = {
      sessionId: str(after, 'sessionId'),
      bookingId: str(after, 'bookingId'),
      userId: str(after, 'userId'),
    };
    const events: CoreEvent[] = [];
    // Several events from one record need their own ids; the first keeps the record's.
    const id = (name: string) => (events.length ? `${base.id}/${name}` : base.id);
    if (after.sessionCancelled === true && before.sessionCancelled !== true) {
      events.push({ ...base, id: id('cancelled'), name: 'session.cancelled', payload: ids });
    }
    if (str(before, 'startsAt') !== str(after, 'startsAt')) {
      events.push({
        ...base,
        id: id('moved'),
        name: 'session.moved',
        payload: { ...ids, from: str(before, 'startsAt'), to: str(after, 'startsAt') },
      });
    }
    if (after.attended === true && before.attended !== true) {
      // Keyed by the booking, not the record: ticked, unticked and ticked again is one
      // attendance, so plugins (XP) count it once.
      events.push({
        ...base,
        id: `${ids.bookingId}#attended`,
        name: 'session.attended',
        payload: { sessionId: ids.sessionId, userId: ids.userId },
      });
    }
    if (str(before, 'venue') !== str(after, 'venue')) {
      events.push({
        ...base,
        id: id('venue'),
        name: 'session.venue_changed',
        payload: { ...ids, from: str(before, 'venue'), to: str(after, 'venue') },
      });
    }
    return events;
  }
  if (record.eventName === 'REMOVE' && before && entity === 'booking') {
    return [
      {
        ...base,
        name: 'booking.cancelled',
        payload: {
          bookingId: str(before, 'bookingId'),
          sessionId: str(before, 'sessionId'),
          userId: str(before, 'userId'),
        },
      },
    ];
  }
  return [];
}
