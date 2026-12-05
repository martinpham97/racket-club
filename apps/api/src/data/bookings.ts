import type { DataService } from './entities';
import { sessionIdOf } from './entities';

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
  | { kind: 'booked'; bookings: Array<{ sessionId: string; bookingId: string }> }
  | {
      kind: 'rejected';
      reason: 'full' | 'already-booked' | 'unavailable';
      /** The seat that was refused; nothing was booked. */
      classId: string;
      slot: string;
    };

/**
 * Seats one transaction can take: two writes each, and DynamoDB takes 100. A whole term is at
 * most 26 weeks (core MAX_TERM_DAYS), so it fits with room for one-offs.
 */
export const MAX_SEATS = 49;

/** Concurrent transactions on one session can conflict; DynamoDB asks the caller to retry. */
const MAX_ATTEMPTS = 8;

/**
 * Take seats, all or none. For each one, a DynamoDB transaction increments the session's `booked`
 * count on condition `booked < capacity` (and not cancelled) and creates the booking on condition
 * it doesn't exist, so parallel requests for the last seat can never overbook, and a whole-term
 * booking with one full session books nothing.
 */
export async function bookSeats(
  data: DataService,
  input: { tenantId: string; userId: string; createdAt: string; seats: Seat[] },
): Promise<BookSeatsResult> {
  const { tenantId, userId, seats } = input;
  if (seats.length === 0 || seats.length > MAX_SEATS) {
    throw new Error(`A booking takes 1 to ${MAX_SEATS} seats, not ${seats.length}`);
  }

  for (let attempt = 1; ; attempt++) {
    const { canceled, data: results } = await data.transaction
      .write(({ session, booking }) =>
        seats.flatMap((s) => [
          session
            .patch({ tenantId, classId: s.classId, slot: s.slot })
            .add({ booked: 1 })
            .where(
              (a, op) =>
                `${op.name(a.booked)} < ${op.name(a.capacity)} AND ${op.eq(a.cancelled, false)}`,
            )
            .commit(),
          booking
            .create({
              tenantId,
              sessionId: sessionIdOf(s.classId, s.slot),
              userId,
              bookingId: s.bookingId,
              classId: s.classId,
              slot: s.slot,
              startsAt: s.startsAt,
              venue: s.venue,
              createdAt: input.createdAt,
            })
            .commit(),
        ]),
      )
      .go();
    if (!canceled) {
      return {
        kind: 'booked',
        bookings: seats.map((s) => ({
          sessionId: sessionIdOf(s.classId, s.slot),
          bookingId: s.bookingId,
        })),
      };
    }

    // Built with flatMap, so ElectroDB can't type each result; each one carries a `code`.
    const codes = (results as Array<{ code: string }>).map((r) => r.code);
    const failed = codes.indexOf('ConditionalCheckFailed');
    if (failed >= 0) {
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
  | { kind: 'rejected'; reason: 'full' | 'already-booked' | 'unavailable' };

/** Take one seat (see bookSeats). */
export async function bookSeat(data: DataService, input: BookSeatInput): Promise<BookSeatResult> {
  const { tenantId, userId, createdAt, ...seat } = input;
  const result = await bookSeats(data, { tenantId, userId, createdAt, seats: [seat] });
  if (result.kind === 'rejected') return { kind: 'rejected', reason: result.reason };
  return { kind: 'booked', ...(result.bookings[0] as { sessionId: string; bookingId: string }) };
}

export type CancelOwnResult =
  | { kind: 'cancelled'; bookingId: string }
  | { kind: 'rejected'; reason: 'not-booked' | 'session-cancelled' };

/**
 * A student gives back their seat: the booking is deleted and the session's count goes down, in
 * one transaction. (The cut-off is checked by the caller, against the session's start.) Deleting
 * the booking puts `booking.cancelled` on the stream.
 */
export async function cancelOwnBooking(
  data: DataService,
  input: { tenantId: string; userId: string; classId: string; slot: string },
): Promise<CancelOwnResult> {
  const { tenantId, userId, classId, slot } = input;
  const sessionId = sessionIdOf(classId, slot);
  for (let attempt = 1; ; attempt++) {
    const found = await data.entities.booking
      .get({ tenantId, sessionId, userId })
      .go({ consistent: true });
    const booking = found.data;
    if (!booking) return { kind: 'rejected', reason: 'not-booked' };
    // A session the coach cancelled keeps its bookings (for invoices); nothing to give back.
    if (booking.sessionCancelled) return { kind: 'rejected', reason: 'session-cancelled' };

    const { canceled, data: results } = await data.transaction
      .write(({ session, booking: b }) => [
        b
          .delete({ tenantId, sessionId, userId })
          .where(
            (a, op) =>
              `${op.eq(a.bookingId, booking.bookingId)} AND ${op.eq(a.sessionCancelled, false)}`,
          )
          .commit(),
        session
          .patch({ tenantId, classId, slot })
          .subtract({ booked: 1 })
          .where((a, op) => op.gt(a.booked, 0))
          .commit(),
      ])
      .go();
    if (!canceled) return { kind: 'cancelled', bookingId: booking.bookingId };
    // The booking changed under us (the coach cancelled the session, or a second tap won):
    // read it again and decide from what is there now.
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(`Cancelling failed: ${results.map((r) => r.code).join(', ')}`);
    }
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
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
