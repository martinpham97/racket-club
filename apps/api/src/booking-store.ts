import type {
  BookSeatsResult,
  CancelOwnResult,
  JoinWaitlistResult,
  LeaveWaitlistResult,
  Seat,
} from './data/bookings';
import type { SessionRecord } from './schedule-store';

export type { BookSeatsResult, CancelOwnResult, JoinWaitlistResult, LeaveWaitlistResult, Seat };

/** A session the student is waiting for, and their place in its queue (1 is next). */
export interface WaitlistEntry {
  sessionId: string;
  classId: string;
  slot: string;
  place: number;
}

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
  /**
   * Give a seat back; the caller has checked the cut-off. If anyone is waiting, the first of
   * them gets the seat in the same write.
   */
  cancel(
    tenantId: string,
    userId: string,
    classId: string,
    slot: string,
    now: string,
  ): Promise<CancelOwnResult>;
  /** Wait for a seat in a full session. */
  joinWaitlist(
    tenantId: string,
    userId: string,
    classId: string,
    slot: string,
    joinedAt: string,
  ): Promise<JoinWaitlistResult>;
  leaveWaitlist(
    tenantId: string,
    userId: string,
    classId: string,
    slot: string,
  ): Promise<LeaveWaitlistResult>;
  /** The sessions the user is waiting for. */
  waitlistOf(tenantId: string, userId: string): Promise<WaitlistEntry[]>;
  /** Give a session's free seats (after a capacity raise) to the waitlist, in order. */
  fillFromWaitlist(
    tenantId: string,
    classId: string,
    slot: string,
    now: string,
  ): Promise<Array<{ userId: string; bookingId: string }>>;
  /** The user's own bookings, in start order. */
  bookingsOf(tenantId: string, userId: string): Promise<BookingRecord[]>;
  /** Sessions of every class starting in [from, to), in start order. */
  sessionsBetween(tenantId: string, from: string, to: string): Promise<SessionRecord[]>;
}
