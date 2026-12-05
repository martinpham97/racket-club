import type { BookSeatsResult, CancelOwnResult, Seat } from './data/bookings';
import type { SessionRecord } from './schedule-store';

export type { BookSeatsResult, CancelOwnResult, Seat };

/** A student's booking, as they see it in My bookings. */
export interface BookingRecord {
  bookingId: string;
  sessionId: string;
  classId: string;
  slot: string;
  startsAt: string;
  venue: string;
  /** The coach cancelled the session; the booking stays for invoices. */
  sessionCancelled: boolean;
  createdAt: string;
}

/** Seats and bookings: what students do. Capacity is enforced here, never read-then-write. */
export interface BookingStore {
  /** Take every seat or none (see bookSeats). */
  book(
    tenantId: string,
    userId: string,
    seats: Seat[],
    createdAt: string,
  ): Promise<BookSeatsResult>;
  /** Give a seat back; the caller has checked the cut-off. */
  cancel(tenantId: string, userId: string, classId: string, slot: string): Promise<CancelOwnResult>;
  /** The user's own bookings, in start order. */
  bookingsOf(tenantId: string, userId: string): Promise<BookingRecord[]>;
  /** Sessions of every class starting in [from, to), in start order. */
  sessionsBetween(tenantId: string, from: string, to: string): Promise<SessionRecord[]>;
}
