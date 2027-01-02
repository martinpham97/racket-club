// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ElectroDB key templates are plain strings it fills in
/**
 * Core entities in the single table (docs/design.md, "Data model"). Every key starts with the
 * tenant (`T#<tenantId>#`) so multi-coach needs no migration. `casing: 'none'` keeps ids as
 * written; ElectroDB lowercases keys by default.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Entity, Service } from 'electrodb';

const SERVICE = 'racket-club';
const tenantId = { type: 'string', required: true, readOnly: true } as const;
// `const` keeps `composite` a tuple of attribute names, which ElectroDB needs to type keys.
const key = <const F extends string, const C extends readonly string[]>(
  field: F,
  template: string,
  composite: C,
) => ({ field, template, composite, casing: 'none' }) as const;

/**
 * A session is one occurrence of a class: its id comes from the class and its slot, the start
 * it was first scheduled for. Moving a session changes `startsAt`, never the slot, so its id,
 * bookings and seat count stay with it.
 */
export function sessionIdOf(classId: string, slot: string): string {
  return `${classId}_${slot}`;
}

export function createEntities(client: DynamoDBDocumentClient, table: string) {
  const config = { client, table };

  const settings = new Entity(
    {
      model: { entity: 'settings', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        branding: { type: 'any' },
        bookingRules: { type: 'any' },
        paymentDetails: { type: 'any' },
        activePlugins: { type: 'list', items: { type: 'string' } },
      },
      indexes: {
        byTenant: {
          pk: key('pk', 'T#${tenantId}#TENANT', ['tenantId']),
          sk: key('sk', 'SETTINGS', []),
        },
      },
    },
    config,
  );

  const user = new Entity(
    {
      model: { entity: 'user', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        email: { type: 'string', required: true },
        name: { type: 'string', required: true },
        roles: { type: 'list', items: { type: 'string' }, required: true },
        /** The role users are listed under (gsi1); the highest of `roles`. */
        primaryRole: { type: ['owner', 'staff', 'student'] as const, required: true },
        locale: { type: ['en', 'vi'] as const, required: true, default: 'en' },
        // Onboarding answers (core/onboarding.ts); empty until the first-sign-in form is done.
        phone: { type: 'string' },
        skillLevel: { type: ['beginner', 'improver', 'intermediate', 'advanced'] as const },
        emergencyContact: {
          type: 'map',
          properties: { name: { type: 'string' }, phone: { type: 'string' } },
        },
        junior: { type: 'boolean' },
        guardian: {
          type: 'map',
          properties: {
            name: { type: 'string' },
            phone: { type: 'string' },
            email: { type: 'string' },
          },
        },
        onboardedAt: { type: 'string' },
        /** When the coach approved them (only asked of students who joined with approval on). */
        approvedAt: { type: 'string' },
        createdAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byId: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'PROFILE', []),
        },
        byRole: {
          index: 'gsi1',
          pk: key('gsi1pk', 'T#${tenantId}#ROLE#${primaryRole}', ['tenantId', 'primaryRole']),
          sk: { ...key('gsi1sk', 'NAME#${name}#${userId}', ['name', 'userId']), casing: 'lower' },
        },
      },
    },
    config,
  );

  const klass = new Entity(
    {
      model: { entity: 'class', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        classId: { type: 'string', required: true, readOnly: true },
        coachId: { type: 'string', required: true },
        name: { type: 'string', required: true },
        /** Optional Vietnamese name; the app falls back to `name`. */
        nameVi: { type: 'string' },
        level: { type: 'string' },
        venue: { type: 'string', required: true },
        capacity: { type: 'number', required: true },
        priceCents: { type: 'number', required: true },
        pricePer: { type: ['session', 'term'] as const, required: true },
        currency: { type: 'string', required: true },
        // The template the sessions were generated from, in the coach's wall-clock time.
        weekday: { type: 'number', required: true },
        startTime: { type: 'string', required: true }, // HH:MM
        durationMinutes: { type: 'number', required: true },
        termStart: { type: 'string', required: true }, // YYYY-MM-DD
        termEnd: { type: 'string', required: true },
        timeZone: { type: 'string', required: true },
        active: { type: 'boolean', required: true, default: true },
        createdAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byId: {
          pk: key('pk', 'T#${tenantId}#CLASS#${classId}', ['tenantId', 'classId']),
          sk: key('sk', 'META', []),
        },
        all: {
          index: 'gsi1',
          pk: key('gsi1pk', 'T#${tenantId}#CLASSES', ['tenantId']),
          sk: key('gsi1sk', 'CLASS#${classId}', ['classId']),
        },
      },
    },
    config,
  );

  const session = new Entity(
    {
      model: { entity: 'session', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        classId: { type: 'string', required: true, readOnly: true },
        /** The start this session was scheduled for: its identity (see sessionIdOf). */
        slot: { type: 'string', required: true, readOnly: true },
        startsAt: { type: 'string', required: true },
        sessionId: {
          type: 'string',
          readOnly: true,
          watch: ['classId', 'slot'],
          set: (_, item) => sessionIdOf(item.classId, item.slot),
        },
        coachId: { type: 'string', required: true },
        endsAt: { type: 'string', required: true },
        venue: { type: 'string' },
        capacity: { type: 'number', required: true },
        /** Seats taken. Only changed inside the booking transaction (condition booked < capacity). */
        booked: { type: 'number', required: true, default: 0 },
        /**
         * Students on the waitlist. Changes in the same transaction as the waitlist itself, so a
         * cancel that finds nobody waiting can require `waiting = 0` and never miss a join.
         */
        waiting: { type: 'number', required: true, default: 0 },
        cancelled: { type: 'boolean', required: true, default: false },
        /** Added by hand rather than generated: class edits leave its times alone. */
        oneOff: { type: 'boolean', required: true, default: false },
        /** Moved on its own by the coach: class-wide time changes skip it unless overridden. */
        movedByHand: { type: 'boolean', required: true, default: false },
      },
      indexes: {
        byClass: {
          pk: key('pk', 'T#${tenantId}#CLASS#${classId}', ['tenantId', 'classId']),
          sk: key('sk', 'SESSION#${slot}', ['slot']),
        },
        calendar: {
          index: 'gsi1',
          pk: key('gsi1pk', 'T#${tenantId}#SESSIONS', ['tenantId']),
          sk: key('gsi1sk', '${startsAt}#${classId}', ['startsAt', 'classId']),
        },
      },
    },
    config,
  );

  const booking = new Entity(
    {
      model: { entity: 'booking', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        sessionId: { type: 'string', required: true, readOnly: true },
        userId: { type: 'string', required: true, readOnly: true },
        bookingId: { type: 'string', required: true, readOnly: true },
        classId: { type: 'string', required: true, readOnly: true },
        slot: { type: 'string', required: true, readOnly: true },
        /** The session's start and venue, for the student's list; they follow the session. */
        startsAt: { type: 'string', required: true },
        venue: { type: 'string' },
        /** Set when the coach cancels the session; the booking is kept for invoices. */
        sessionCancelled: { type: 'boolean', required: true, default: false },
        /** The invoice this booking raised (none for a free class or one paid with a pack). */
        invoiceId: { type: 'string' },
        /** The student's class pack this booking took a session from. */
        packHoldingId: { type: 'string', readOnly: true },
        /** The session went back to the pack after the coach cancelled (so only once). */
        packReturned: { type: 'boolean' },
        /** A seat given from the waitlist (the stream adds booking.promoted). */
        fromWaitlist: { type: 'boolean' },
        /** Ticked present (true) or absent (false) by the coach; unset until then. */
        attended: { type: 'boolean' },
        /** When the tick was made on the coach's phone: a later tick wins, a replay changes nothing. */
        attendanceAt: { type: 'string' },
        attendanceBy: { type: 'string' },
        createdAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        roster: {
          pk: key('pk', 'T#${tenantId}#SESSION#${sessionId}', ['tenantId', 'sessionId']),
          sk: key('sk', 'BOOKING#${userId}', ['userId']),
        },
        byUser: {
          index: 'gsi1',
          pk: key('gsi1pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('gsi1sk', 'BOOKING#${startsAt}#${sessionId}', ['startsAt', 'sessionId']),
        },
      },
    },
    config,
  );

  /** A student waiting for a seat in a full session; promoted in the order they joined. */
  const waitlist = new Entity(
    {
      model: { entity: 'waitlist', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        sessionId: { type: 'string', required: true, readOnly: true },
        userId: { type: 'string', required: true, readOnly: true },
        classId: { type: 'string', required: true, readOnly: true },
        slot: { type: 'string', required: true, readOnly: true },
        joinedAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        queue: {
          pk: key('pk', 'T#${tenantId}#SESSION#${sessionId}', ['tenantId', 'sessionId']),
          sk: key('sk', 'WAIT#${userId}', ['userId']),
        },
        byUser: {
          index: 'gsi1',
          pk: key('gsi1pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('gsi1sk', 'WAIT#${sessionId}', ['sessionId']),
        },
      },
    },
    config,
  );

  /** Claims an invoice reference, so no two invoices share one (created with the invoice). */
  const invoiceRef = new Entity(
    {
      model: { entity: 'invoiceRef', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        reference: { type: 'string', required: true, readOnly: true },
        invoiceId: { type: 'string', required: true, readOnly: true },
        userId: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byReference: {
          pk: key('pk', 'T#${tenantId}#INVREF#${reference}', ['tenantId', 'reference']),
          sk: key('sk', 'REF', []),
        },
      },
    },
    config,
  );

  const invoice = new Entity(
    {
      model: { entity: 'invoice', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        invoiceId: { type: 'string', required: true, readOnly: true },
        reference: { type: 'string', required: true, readOnly: true },
        coachId: { type: 'string', required: true },
        currency: { type: 'string', required: true },
        lines: {
          type: 'list',
          required: true,
          items: {
            type: 'map',
            properties: {
              description: { type: 'string', required: true },
              amountCents: { type: 'number', required: true },
              sourceKind: {
                type: ['session', 'term', 'plugin', 'cancelled', 'pack'] as const,
                required: true,
              },
              sourceRef: { type: 'string', required: true },
              /** On a whole-term line: how many sessions it paid for. */
              sessions: { type: 'number' },
            },
          },
        },
        totalCents: { type: 'number', required: true },
        dueAt: { type: 'string', required: true },
        // Payments are a separate append-only ledger (Phase 1); status is kept here for gsi2.
        status: {
          type: ['unpaid', 'part_paid', 'paid', 'overpaid', 'void'] as const,
          required: true,
          default: 'unpaid',
        },
        /** Paid net of refunds: the sum of the invoice's ledger entries, kept with each one. */
        paidCents: { type: 'number', required: true, default: 0 },
        /** When it became paid in full (cleared if a refund takes it back below). */
        paidAt: { type: 'string' },
        /** Bumped by every change, so a change made from a stale read fails its condition. */
        version: { type: 'number', required: true, default: 0 },
        createdAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'INVOICE#${invoiceId}', ['invoiceId']),
        },
        byStatus: {
          index: 'gsi2',
          pk: key('gsi2pk', 'T#${tenantId}#STATUS#${status}', ['tenantId', 'status']),
          sk: key('gsi2sk', 'DUE#${dueAt}#${invoiceId}', ['dueAt', 'invoiceId']),
        },
      },
    },
    config,
  );

  /**
   * The payments ledger: append-only, one item per payment (positive cents) or refund
   * (negative), created on condition it doesn't exist, so a resent entry changes nothing.
   */
  const ledgerEntry = new Entity(
    {
      model: { entity: 'ledgerEntry', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        invoiceId: { type: 'string', required: true, readOnly: true },
        entryId: { type: 'string', required: true, readOnly: true },
        amountCents: { type: 'number', required: true, readOnly: true },
        method: {
          // `credit`: moved from the student's credit (a booking) or to it (a cancellation).
          type: ['cash', 'payid', 'bank_transfer', 'other', 'credit'] as const,
          required: true,
          readOnly: true,
        },
        note: { type: 'string', readOnly: true },
        recordedBy: { type: 'string', required: true, readOnly: true },
        recordedAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'PAY#${invoiceId}#${entryId}', ['invoiceId', 'entryId']),
        },
      },
    },
    config,
  );

  /**
   * A student's credit: money paid for sessions that were cancelled, used up by later bookings.
   * Every change is a creditEntry in the same transaction; the balance is kept here so a booking
   * can take it on condition there is enough (`balanceCents >= taken`), never read-then-write.
   */
  const credit = new Entity(
    {
      model: { entity: 'credit', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        balanceCents: { type: 'number', required: true, default: 0 },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'CREDIT', []),
        },
      },
    },
    config,
  );

  /**
   * The credit ledger: append-only, created on condition it doesn't exist. Positive cents came
   * from a cancelled session; negative went to a booking's invoice or back to the student.
   */
  const creditEntry = new Entity(
    {
      model: { entity: 'creditEntry', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        entryId: { type: 'string', required: true, readOnly: true },
        amountCents: { type: 'number', required: true, readOnly: true },
        reason: {
          type: ['cancellation', 'overpayment', 'booking', 'refund'] as const,
          required: true,
          readOnly: true,
        },
        /** The invoice it came from or went to; none for a refund. */
        invoiceId: { type: 'string', readOnly: true },
        /** How a refund was paid back. */
        method: { type: ['cash', 'payid', 'bank_transfer', 'other'] as const, readOnly: true },
        note: { type: 'string', readOnly: true },
        recordedBy: { type: 'string', required: true, readOnly: true },
        recordedAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'CREDIT#${entryId}', ['entryId']),
        },
      },
    },
    config,
  );

  /** A class pack the coach sells (core PackForm). */
  const pack = new Entity(
    {
      model: { entity: 'pack', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        packId: { type: 'string', required: true, readOnly: true },
        coachId: { type: 'string', required: true },
        name: { type: 'string', required: true },
        nameVi: { type: 'string' },
        sessions: { type: 'number', required: true },
        priceCents: { type: 'number', required: true },
        currency: { type: 'string', required: true },
        validityDays: { type: 'number', required: true },
        active: { type: 'boolean', required: true },
        createdAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byTenant: {
          pk: key('pk', 'T#${tenantId}#PACKS', ['tenantId']),
          sk: key('sk', 'PACK#${packId}', ['packId']),
        },
      },
    },
    config,
  );

  /**
   * A pack a student bought: what it was when they bought it (later edits to the pack don't
   * change it), its invoice, and the sessions left. Usable once that invoice is paid.
   */
  const packHolding = new Entity(
    {
      model: { entity: 'packHolding', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        holdingId: { type: 'string', required: true, readOnly: true },
        packId: { type: 'string', required: true, readOnly: true },
        name: { type: 'string', required: true, readOnly: true },
        nameVi: { type: 'string', readOnly: true },
        sessionsTotal: { type: 'number', required: true, readOnly: true },
        sessionsLeft: { type: 'number', required: true },
        invoiceId: { type: 'string', required: true, readOnly: true },
        boughtAt: { type: 'string', required: true, readOnly: true },
        expiresAt: { type: 'string', required: true, readOnly: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'HOLDING#${holdingId}', ['holdingId']),
        },
      },
    },
    config,
  );

  /**
   * A message in a student's inbox, already in their language. Created on condition it doesn't
   * exist (the id comes from the event that caused it, so a retried event delivers it once);
   * the table's TTL removes it after `INBOX_KEEP_DAYS`.
   */
  const inboxMessage = new Entity(
    {
      model: { entity: 'inboxMessage', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        messageId: { type: 'string', required: true, readOnly: true },
        sentAt: { type: 'string', required: true, readOnly: true },
        type: { type: 'string', required: true, readOnly: true },
        title: { type: 'string', required: true, readOnly: true },
        body: { type: 'string', required: true, readOnly: true },
        url: { type: 'string', readOnly: true },
        /** Epoch seconds, for the table's TTL. */
        expiresAt: { type: 'number', required: true, readOnly: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          // Sent time first, so a query reads the newest first.
          sk: key('sk', 'INBOX#${sentAt}#${messageId}', ['sentAt', 'messageId']),
        },
      },
    },
    config,
  );

  /** How far the student has read their inbox: messages sent after `seenAt` are new. */
  const inboxSeen = new Entity(
    {
      model: { entity: 'inboxSeen', version: '1', service: SERVICE },
      attributes: {
        tenantId,
        userId: { type: 'string', required: true, readOnly: true },
        seenAt: { type: 'string', required: true },
      },
      indexes: {
        byUser: {
          pk: key('pk', 'T#${tenantId}#USER#${userId}', ['tenantId', 'userId']),
          sk: key('sk', 'SEEN#INBOX', []),
        },
      },
    },
    config,
  );

  return new Service(
    {
      settings,
      user,
      class: klass,
      session,
      booking,
      waitlist,
      invoice,
      invoiceRef,
      ledgerEntry,
      credit,
      creditEntry,
      pack,
      packHolding,
      inboxMessage,
      inboxSeen,
    },
    config,
  );
}

export type DataService = ReturnType<typeof createEntities>;
