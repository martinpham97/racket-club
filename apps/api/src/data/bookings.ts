import { randomUUID } from 'node:crypto';
import { cancelledSessionDescription, cancelSessionLine } from '@racket-club/core';
import type { InvoiceDraft, PackUse, PromotionInvoice } from '../booking-store';
import type { DataService } from './entities';
import { sessionIdOf } from './entities';
import {
  cancellationWrites,
  creditBalance,
  drawReference,
  fromStoredLines,
  type InvoiceItem,
  invoiceWrites,
} from './invoices';

/** One seat to take: the session (by class and slot), and what the booking records. */
export interface Seat {
  classId: string;
  /** The session's slot (its identity) and current start and venue. */
  slot: string;
  startsAt: string;
  venue: string;
  bookingId: string;
}

export type BookSeatsResult =
  | {
      kind: 'booked';
      bookings: Array<{ sessionId: string; bookingId: string }>;
      /** The invoice raised with it, or null for a free class. */
      invoice: { invoiceId: string; reference: string } | null;
    }
  | {
      kind: 'rejected';
      /** `pack-unavailable`: the pack was used up, expired or refunded meanwhile. */
      reason: 'full' | 'already-booked' | 'unavailable' | 'pack-unavailable';
      /** The seat that was refused; nothing was booked. */
      classId: string;
      slot: string;
    };

/**
 * Seats one transaction can take: two writes each, plus the invoice's (five, when it is paid from
 * credit), and DynamoDB takes 100. A whole term is at most 26 weeks (core MAX_TERM_DAYS), so it
 * fits with room for one-offs.
 */
export const MAX_SEATS = 47;

/** Concurrent transactions on one session can conflict; DynamoDB asks the caller to retry. */
const MAX_ATTEMPTS = 8;

/**
 * Take seats, all or none, and raise their invoice in the same transaction. For each seat it
 * increments the session's `booked` count on condition `booked < capacity` (and not cancelled)
 * and creates the booking on condition it doesn't exist, so parallel requests for the last seat
 * can never overbook, and a whole-term booking with one full session books (and bills) nothing.
 */
export async function bookSeats(
  data: DataService,
  input: {
    tenantId: string;
    userId: string;
    createdAt: string;
    seats: Seat[];
    invoice?: InvoiceDraft | null;
    pack?: PackUse | null;
  },
): Promise<BookSeatsResult> {
  const { tenantId, userId, seats } = input;
  const draft = input.invoice ?? null;
  const pack = input.pack ?? null;
  if (seats.length === 0 || seats.length > MAX_SEATS) {
    throw new Error(`A booking takes 1 to ${MAX_SEATS} seats, not ${seats.length}`);
  }
  if (pack && (draft || seats.length !== 1)) {
    throw new Error('A pack pays for one seat, and no invoice goes with it');
  }

  for (let attempt = 1; ; attempt++) {
    const reference = draft ? drawReference(draft.referencePrefix, attempt) : '';
    const creditCents = draft ? await creditBalance(data, tenantId, userId) : 0;
    const { canceled, data: results } = await data.transaction
      .write((tx) => [
        ...seats.flatMap((s) => [
          tx.session
            .patch({ tenantId, classId: s.classId, slot: s.slot })
            .add({ booked: 1 })
            .where(
              (a, op) =>
                `${op.name(a.booked)} < ${op.name(a.capacity)} AND ${op.eq(a.cancelled, false)}`,
            )
            .commit(),
          tx.booking
            .create({
              tenantId,
              sessionId: sessionIdOf(s.classId, s.slot),
              userId,
              bookingId: s.bookingId,
              classId: s.classId,
              slot: s.slot,
              startsAt: s.startsAt,
              venue: s.venue,
              ...(draft && { invoiceId: draft.invoiceId }),
              ...(pack && { packHoldingId: pack.holdingId }),
              createdAt: input.createdAt,
            })
            .commit(),
        ]),
        // A session from the pack: on condition there is one left, it hasn't expired, and its
        // invoice is (still) paid.
        ...(pack
          ? [
              tx.packHolding
                .patch({ tenantId, userId, holdingId: pack.holdingId })
                .subtract({ sessionsLeft: 1 })
                .where(
                  (a, op) =>
                    `${op.gt(a.sessionsLeft, 0)} AND ${op.gt(a.expiresAt, input.createdAt)}`,
                )
                .commit(),
              tx.invoice
                .check({ tenantId, userId, invoiceId: pack.invoiceId })
                .where((a, op) => op.eq(a.status, 'paid'))
                .commit(),
            ]
          : []),
        ...(draft
          ? invoiceWrites(tx, {
              tenantId,
              userId,
              draft,
              reference,
              now: input.createdAt,
              creditCents,
            })
          : []),
      ])
      .go();
    if (!canceled) {
      return {
        kind: 'booked',
        bookings: seats.map((s) => ({
          sessionId: sessionIdOf(s.classId, s.slot),
          bookingId: s.bookingId,
        })),
        invoice: draft ? { invoiceId: draft.invoiceId, reference } : null,
      };
    }

    // Built with flatMap, so ElectroDB can't type each result; each one carries a `code`.
    const codes = (results as Array<{ code: string }>).map((r) => r.code);
    const failed = codes.indexOf('ConditionalCheckFailed');
    if (pack && failed >= seats.length * 2) {
      const seat = seats[0] as Seat;
      return {
        kind: 'rejected',
        reason: 'pack-unavailable',
        classId: seat.classId,
        slot: seat.slot,
      };
    }
    // Past the seats: the reference was taken, or a parallel booking used the credit. Draw
    // another reference, read the credit again and try again.
    if (failed >= seats.length * 2 && attempt < MAX_ATTEMPTS) continue;
    if (failed >= 0 && failed < seats.length * 2) {
      const seat = seats[Math.floor(failed / 2)] as Seat;
      const where = { classId: seat.classId, slot: seat.slot };
      if (failed % 2 === 1) return { kind: 'rejected', reason: 'already-booked', ...where };
      // The condition fails alike for a full, cancelled or missing session; tell them apart.
      const current = await data.entities.session.get({ tenantId, ...where }).go();
      const s = current.data;
      return { kind: 'rejected', reason: s && !s.cancelled ? 'full' : 'unavailable', ...where };
    }
    if (!codes.includes('TransactionConflict') || attempt >= MAX_ATTEMPTS) {
      throw new Error(`Booking transaction failed: ${codes.join(', ')} (attempt ${attempt})`);
    }
    // Jittered backoff so the contenders don't collide again in lockstep.
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

export interface BookSeatInput extends Seat {
  tenantId: string;
  userId: string;
  createdAt: string;
}

export type BookSeatResult =
  | { kind: 'booked'; sessionId: string; bookingId: string }
  | { kind: 'rejected'; reason: 'full' | 'already-booked' | 'unavailable' | 'pack-unavailable' };

/** Take one seat (see bookSeats). */
export async function bookSeat(data: DataService, input: BookSeatInput): Promise<BookSeatResult> {
  const { tenantId, userId, createdAt, ...seat } = input;
  const result = await bookSeats(data, { tenantId, userId, createdAt, seats: [seat] });
  if (result.kind === 'rejected') return { kind: 'rejected', reason: result.reason };
  return { kind: 'booked', ...(result.bookings[0] as { sessionId: string; bookingId: string }) };
}

export type CancelOwnResult =
  | {
      kind: 'cancelled';
      bookingId: string;
      /** The student who got the seat from the waitlist, if anyone was waiting. */
      promoted: { userId: string; bookingId: string } | null;
    }
  | { kind: 'rejected'; reason: 'not-booked' | 'session-cancelled' };

/** A session's waitlist in the order students joined (ties by user id, so it is total). */
async function queueOf(data: DataService, tenantId: string, sessionId: string) {
  const res = await data.entities.waitlist.query
    .queue({ tenantId, sessionId })
    .go({ pages: 'all', consistent: true });
  return res.data.sort(
    (a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.userId.localeCompare(b.userId),
  );
}

type Waiter = Awaited<ReturnType<typeof queueOf>>[number];

/** What cancelling `sessionId` does to the invoice its booking raised (core cancelSessionLine). */
const billingOnCancel = (
  invoice: InvoiceItem,
  sessionId: string,
  coachCancel?: { description: string },
) =>
  cancelSessionLine(
    {
      lines: fromStoredLines(invoice.lines, invoice.currency),
      status: invoice.status,
      paidCents: invoice.paidCents ?? 0,
      totalCents: invoice.totalCents,
    },
    sessionId,
    coachCancel,
  );

/**
 * Give a cancelled session back to the pack it was paid with, once: the booking is marked on
 * condition it wasn't already, in the same write.
 */
export async function returnToPack(
  data: DataService,
  tenantId: string,
  booking: { sessionId: string; userId: string; packHoldingId?: string },
) {
  const { sessionId, userId, packHoldingId } = booking;
  if (!packHoldingId) return;
  for (let attempt = 1; ; attempt++) {
    const { canceled, data: results } = await data.transaction
      .write((tx) => [
        tx.booking
          .patch({ tenantId, sessionId, userId })
          .set({ packReturned: true })
          .where(
            (a, op) => `${op.notExists(a.packReturned)} AND ${op.eq(a.sessionCancelled, true)}`,
          )
          .commit(),
        tx.packHolding
          .patch({ tenantId, userId, holdingId: packHoldingId })
          .add({ sessionsLeft: 1 })
          .commit(),
      ])
      .go();
    // Done, or the condition failed because another run returned it first.
    if (!canceled || !results.some((r) => r.code === 'TransactionConflict')) return;
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(`Returning ${sessionId} to pack ${packHoldingId} kept conflicting`);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

/**
 * After the coach cancels a session: take it off each booked student's invoice, crediting what
 * they paid for it. One transaction per student, as a session's roster with credit moves would
 * not fit in one; each is guarded by the invoice's version and keyed by the booking, so running
 * this again (after a failure part-way) settles only what is left.
 */
export async function settleCancelledSession(
  data: DataService,
  input: { tenantId: string; classId: string; slot: string; now: string },
) {
  const { tenantId, classId, slot, now } = input;
  const sessionId = sessionIdOf(classId, slot);
  const [bookings, cls] = await Promise.all([
    rosterOf(data, tenantId, classId, slot),
    data.entities.class.get({ tenantId, classId }).go(),
  ]);
  if (!cls.data) return;
  const className = { en: cls.data.name };
  const timeZone = cls.data.timeZone;
  for (const booking of bookings) {
    if (booking.packHoldingId && !booking.packReturned) {
      await returnToPack(data, tenantId, booking);
    }
    // The coach called it off: a whole term's student gets that session's share back too.
    const coachCancel = {
      description: cancelledSessionDescription({ name: className, timeZone }, booking.startsAt),
    };
    const { userId, invoiceId } = booking;
    if (!invoiceId) continue;
    for (let attempt = 1; ; attempt++) {
      const invoice = (
        await data.entities.invoice.get({ tenantId, userId, invoiceId }).go({ consistent: true })
      ).data;
      const billing = invoice ? billingOnCancel(invoice, sessionId, coachCancel) : null;
      if (!invoice || billing?.kind !== 'changed') break;
      const { canceled } = await data.transaction
        .write((tx) =>
          cancellationWrites(tx, {
            tenantId,
            userId,
            invoice,
            billing,
            bookingId: booking.bookingId,
            now,
          }),
        )
        .go();
      if (!canceled) break;
      // A payment was recorded in between: read the invoice again.
      if (attempt >= MAX_ATTEMPTS) throw new Error(`Settling ${sessionId} for ${userId} failed`);
      await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
    }
  }
}

/**
 * A student gives back their seat. With nobody waiting, the booking is deleted and the session's
 * count goes down, on condition `waiting = 0`. With a waitlist, the same transaction deletes the
 * booking, takes the first student off the waitlist and books them (with their invoice), so the
 * seat never stands free and `booked` doesn't change. Parallel cancels both aim at the same first
 * student; the waitlist delete is conditional, so one wins and the other reads the queue again.
 * The cancelled session's line comes off the student's invoice in the same write, guarded by the
 * invoice's version; what was paid for it becomes credit. (The cut-off is checked by the caller.)
 */
export async function cancelOwnBooking(
  data: DataService,
  input: {
    tenantId: string;
    userId: string;
    classId: string;
    slot: string;
    now: string;
    promotionInvoice?: PromotionInvoice;
  },
): Promise<CancelOwnResult> {
  const { tenantId, userId, classId, slot } = input;
  const sessionId = sessionIdOf(classId, slot);
  for (let attempt = 1; ; attempt++) {
    const [found, queue] = await Promise.all([
      data.entities.booking.get({ tenantId, sessionId, userId }).go({ consistent: true }),
      queueOf(data, tenantId, sessionId),
    ]);
    const booking = found.data;
    if (!booking) return { kind: 'rejected', reason: 'not-booked' };
    // A session the coach cancelled keeps its bookings (for invoices); nothing to give back.
    if (booking.sessionCancelled) return { kind: 'rejected', reason: 'session-cancelled' };
    const next = queue[0];
    const promoted = next ? { userId: next.userId, bookingId: randomUUID() } : null;
    const promotedInvoice =
      next && input.promotionInvoice ? input.promotionInvoice(next.userId) : null;
    const promotedCredit =
      next && promotedInvoice ? await creditBalance(data, tenantId, next.userId) : 0;
    const invoice = booking.invoiceId
      ? (
          await data.entities.invoice
            .get({ tenantId, userId, invoiceId: booking.invoiceId })
            .go({ consistent: true })
        ).data
      : null;
    const billing = invoice
      ? billingOnCancel(invoice, sessionId)
      : ({ kind: 'unchanged' } as const);

    const { canceled, data: results } = await data.transaction
      .write((tx) => [
        tx.booking
          .delete({ tenantId, sessionId, userId })
          .where(
            (a, op) =>
              `${op.eq(a.bookingId, booking.bookingId)} AND ${op.eq(a.sessionCancelled, false)}`,
          )
          .commit(),
        ...(next && promoted
          ? [
              tx.waitlist
                .delete({ tenantId, sessionId, userId: next.userId })
                .where((a, op) => op.exists(a.joinedAt))
                .commit(),
              tx.booking
                .create({
                  tenantId,
                  sessionId,
                  userId: next.userId,
                  bookingId: promoted.bookingId,
                  classId,
                  slot,
                  startsAt: booking.startsAt,
                  venue: booking.venue,
                  ...(promotedInvoice && { invoiceId: promotedInvoice.invoiceId }),
                  createdAt: input.now,
                  fromWaitlist: true,
                })
                .commit(),
              tx.session
                .patch({ tenantId, classId, slot })
                .subtract({ waiting: 1 })
                .where((a, op) => `${op.gt(a.waiting, 0)} AND ${op.eq(a.cancelled, false)}`)
                .commit(),
            ]
          : [
              tx.session
                .patch({ tenantId, classId, slot })
                .subtract({ booked: 1 })
                .where(
                  (a, op) =>
                    `${op.gt(a.booked, 0)} AND (${op.notExists(a.waiting)} OR ${op.eq(a.waiting, 0)})`,
                )
                .commit(),
            ]),
        // Paid with a pack: the session goes back to it.
        ...(booking.packHoldingId
          ? [
              tx.packHolding
                .patch({ tenantId, userId, holdingId: booking.packHoldingId })
                .add({ sessionsLeft: 1 })
                .commit(),
            ]
          : []),
        ...(invoice && billing.kind === 'changed'
          ? cancellationWrites(tx, {
              tenantId,
              userId,
              invoice,
              billing,
              bookingId: booking.bookingId,
              now: input.now,
            })
          : []),
        ...(next && promotedInvoice
          ? invoiceWrites(tx, {
              tenantId,
              userId: next.userId,
              draft: promotedInvoice,
              reference: drawReference(promotedInvoice.referencePrefix, attempt),
              now: input.now,
              creditCents: promotedCredit,
            })
          : []),
      ])
      .go();
    if (!canceled) return { kind: 'cancelled', bookingId: booking.bookingId, promoted };
    // The first student on the waitlist already holds a seat (booked themselves after the coach
    // added seats): they no longer need the waitlist.
    if (next && (results as Array<{ code: string }>)[2]?.code === 'ConditionalCheckFailed') {
      await leaveWaitlist(data, { tenantId, userId: next.userId, classId, slot });
    }
    // Otherwise the booking, the queue or the invoice changed under us (the coach cancelled the
    // session, a second tap won, someone joined or left the waitlist, a payment was recorded, a
    // reference was taken, credit was used): read again and decide from what is there now.
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(`Cancelling failed: ${results.map((r) => r.code).join(', ')}`);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

export type JoinWaitlistResult =
  | { kind: 'joined' }
  | {
      kind: 'rejected';
      reason: 'not-full' | 'already-waiting' | 'already-booked' | 'unavailable';
    };

/**
 * Join a session's waitlist. Only a full session has one: the join is conditional on
 * `booked >= capacity`, so a seat freed a moment ago is booked rather than waited for.
 */
export async function joinWaitlist(
  data: DataService,
  input: { tenantId: string; userId: string; classId: string; slot: string; joinedAt: string },
): Promise<JoinWaitlistResult> {
  const { tenantId, userId, classId, slot } = input;
  const sessionId = sessionIdOf(classId, slot);
  for (let attempt = 1; ; attempt++) {
    const { canceled, data: results } = await data.transaction
      .write(({ session, booking, waitlist }) => [
        session
          .patch({ tenantId, classId, slot })
          .add({ waiting: 1 })
          .where(
            (a, op) =>
              `${op.name(a.booked)} >= ${op.name(a.capacity)} AND ${op.eq(a.cancelled, false)}`,
          )
          .commit(),
        waitlist
          .create({ tenantId, sessionId, userId, classId, slot, joinedAt: input.joinedAt })
          .commit(),
        booking
          .check({ tenantId, sessionId, userId })
          .where((a, op) => op.notExists(a.bookingId))
          .commit(),
      ])
      .go();
    if (!canceled) return { kind: 'joined' };
    const codes = results.map((r) => r.code);
    if (codes[1] === 'ConditionalCheckFailed')
      return { kind: 'rejected', reason: 'already-waiting' };
    if (codes[2] === 'ConditionalCheckFailed')
      return { kind: 'rejected', reason: 'already-booked' };
    if (codes[0] === 'ConditionalCheckFailed') {
      const s = (await data.entities.session.get({ tenantId, classId, slot }).go()).data;
      return { kind: 'rejected', reason: s && !s.cancelled ? 'not-full' : 'unavailable' };
    }
    if (!codes.includes('TransactionConflict') || attempt >= MAX_ATTEMPTS) {
      throw new Error(`Joining the waitlist failed: ${codes.join(', ')} (attempt ${attempt})`);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

export type LeaveWaitlistResult = { kind: 'left' } | { kind: 'rejected'; reason: 'not-waiting' };

export async function leaveWaitlist(
  data: DataService,
  input: { tenantId: string; userId: string; classId: string; slot: string },
): Promise<LeaveWaitlistResult> {
  const { tenantId, userId, classId, slot } = input;
  const sessionId = sessionIdOf(classId, slot);
  for (let attempt = 1; ; attempt++) {
    const { canceled, data: results } = await data.transaction
      .write(({ session, waitlist }) => [
        waitlist
          .delete({ tenantId, sessionId, userId })
          .where((a, op) => op.exists(a.joinedAt))
          .commit(),
        session
          .patch({ tenantId, classId, slot })
          .subtract({ waiting: 1 })
          .where((a, op) => op.gt(a.waiting, 0))
          .commit(),
      ])
      .go();
    if (!canceled) return { kind: 'left' };
    const codes = results.map((r) => r.code);
    if (codes[0] === 'ConditionalCheckFailed') return { kind: 'rejected', reason: 'not-waiting' };
    if (!codes.includes('TransactionConflict') || attempt >= MAX_ATTEMPTS) {
      throw new Error(`Leaving the waitlist failed: ${codes.join(', ')} (attempt ${attempt})`);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

/**
 * Give free seats to the waitlist, first come first served: after the coach raises a class's
 * capacity, each promotion takes a seat (`booked < capacity`) and the first student off the
 * waitlist in one transaction, with their invoice. Returns who was promoted.
 */
export async function fillFromWaitlist(
  data: DataService,
  input: {
    tenantId: string;
    classId: string;
    slot: string;
    now: string;
    promotionInvoice?: PromotionInvoice;
  },
): Promise<Array<{ userId: string; bookingId: string }>> {
  const { tenantId, classId, slot } = input;
  const sessionId = sessionIdOf(classId, slot);
  const promoted: Array<{ userId: string; bookingId: string }> = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; ) {
    const [current, queue] = await Promise.all([
      data.entities.session.get({ tenantId, classId, slot }).go({ consistent: true }),
      queueOf(data, tenantId, sessionId),
    ]);
    const s = current.data;
    const next: Waiter | undefined = queue[0];
    if (!s || s.cancelled || !next || s.booked >= s.capacity) return promoted;
    const bookingId = randomUUID();
    const draft = input.promotionInvoice?.(next.userId) ?? null;
    const creditCents = draft ? await creditBalance(data, tenantId, next.userId) : 0;
    const { canceled, data: results } = await data.transaction
      .write((tx) => [
        tx.waitlist
          .delete({ tenantId, sessionId, userId: next.userId })
          .where((a, op) => op.exists(a.joinedAt))
          .commit(),
        tx.booking
          .create({
            tenantId,
            sessionId,
            userId: next.userId,
            bookingId,
            classId,
            slot,
            startsAt: s.startsAt,
            venue: s.venue,
            ...(draft && { invoiceId: draft.invoiceId }),
            createdAt: input.now,
            fromWaitlist: true,
          })
          .commit(),
        tx.session
          .patch({ tenantId, classId, slot })
          .add({ booked: 1 })
          .subtract({ waiting: 1 })
          .where(
            (a, op) =>
              `${op.name(a.booked)} < ${op.name(a.capacity)} AND ${op.gt(a.waiting, 0)} AND ${op.eq(a.cancelled, false)}`,
          )
          .commit(),
        ...(draft
          ? invoiceWrites(tx, {
              tenantId,
              userId: next.userId,
              draft,
              reference: drawReference(draft.referencePrefix, attempt),
              now: input.now,
              creditCents,
            })
          : []),
      ])
      .go();
    if (!canceled) {
      promoted.push({ userId: next.userId, bookingId });
      attempt = 1;
      continue;
    }
    if (results[1]?.code === 'ConditionalCheckFailed') {
      await leaveWaitlist(data, { tenantId, userId: next.userId, classId, slot });
    }
    attempt++;
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
  throw new Error(`Filling ${sessionId} from its waitlist kept conflicting`);
}

/** The sessions a student is waiting for, with their place in each queue (1 is next). */
export async function waitlistOf(data: DataService, tenantId: string, userId: string) {
  const mine = await data.entities.waitlist.query.byUser({ tenantId, userId }).go({ pages: 'all' });
  return Promise.all(
    mine.data.map(async (w) => {
      const queue = await queueOf(data, tenantId, w.sessionId);
      const place = queue.findIndex((q) => q.userId === userId) + 1;
      return { sessionId: w.sessionId, classId: w.classId, slot: w.slot, place };
    }),
  );
}

const isConditionFailure = (err: unknown) =>
  /ConditionalCheckFailed/.test(
    `${(err as { cause?: { name?: string } })?.cause?.name ?? ''} ${String(err)}`,
  );

/** Everyone booked into a session, read consistently. */
export async function rosterOf(data: DataService, tenantId: string, classId: string, slot: string) {
  const res = await data.entities.booking.query
    .roster({ tenantId, sessionId: sessionIdOf(classId, slot) })
    .go({ pages: 'all', consistent: true });
  return res.data;
}

/**
 * Save attendance ticks. Each one writes its booking on condition that no tick is saved yet or
 * the saved one is older, so ticks queued offline and sent twice, or arriving after a newer tick,
 * change nothing. Ticks are independent: one student's booking per write.
 */
export async function markAttendance(
  data: DataService,
  input: {
    tenantId: string;
    classId: string;
    slot: string;
    ticks: Array<{ userId: string; attended: boolean; at: string }>;
    by: string;
  },
): Promise<Array<{ userId: string; outcome: 'saved' | 'unchanged' | 'not-booked' }>> {
  const { tenantId, classId, slot, by } = input;
  const sessionId = sessionIdOf(classId, slot);
  return Promise.all(
    input.ticks.map(async ({ userId, attended, at }) => {
      try {
        await data.entities.booking
          .patch({ tenantId, sessionId, userId })
          .set({ attended, attendanceAt: at, attendanceBy: by })
          .where(
            (a, op) =>
              `(${op.notExists(a.attendanceAt)} OR ${op.lt(a.attendanceAt, at)}) AND ${op.eq(a.sessionCancelled, false)}`,
          )
          .go({ response: 'none' });
        return { userId, outcome: 'saved' as const };
      } catch (err) {
        if (!isConditionFailure(err)) throw err;
        const found = await data.entities.booking.get({ tenantId, sessionId, userId }).go();
        return { userId, outcome: found.data ? ('unchanged' as const) : ('not-booked' as const) };
      }
    }),
  );
}

/** A student's bookings, oldest first (gsi1: `USER#<id>` / `BOOKING#<startsAt>#…`). */
export async function bookingsOf(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.booking.query.byUser({ tenantId, userId }).go({ pages: 'all' });
  return res.data;
}

/** Sessions starting in [from, to), across classes, in start order (gsi1 calendar). */
export async function sessionsBetween(
  data: DataService,
  tenantId: string,
  from: string,
  to: string,
) {
  const res = await data.entities.session.query
    .calendar({ tenantId })
    .between({ startsAt: from }, { startsAt: to })
    .go({ pages: 'all' });
  return res.data.filter((s) => s.startsAt < to);
}
