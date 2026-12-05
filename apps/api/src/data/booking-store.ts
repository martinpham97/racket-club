import type { BookingRecord, BookingStore } from '../booking-store';
import {
  bookingsOf,
  bookSeats,
  cancelOwnBooking,
  fillFromWaitlist,
  joinWaitlist,
  leaveWaitlist,
  sessionsBetween,
  waitlistOf,
} from './bookings';
import type { DataService } from './entities';
import { toSession } from './schedule-store';

export function dynamoBookingStore(data: DataService): BookingStore {
  return {
    book: (tenantId, userId, seats, createdAt) =>
      bookSeats(data, { tenantId, userId, createdAt, seats }),
    cancel: (tenantId, userId, classId, slot, now) =>
      cancelOwnBooking(data, { tenantId, userId, classId, slot, now }),
    joinWaitlist: (tenantId, userId, classId, slot, joinedAt) =>
      joinWaitlist(data, { tenantId, userId, classId, slot, joinedAt }),
    leaveWaitlist: (tenantId, userId, classId, slot) =>
      leaveWaitlist(data, { tenantId, userId, classId, slot }),
    waitlistOf: (tenantId, userId) => waitlistOf(data, tenantId, userId),
    fillFromWaitlist: (tenantId, classId, slot, now) =>
      fillFromWaitlist(data, { tenantId, classId, slot, now }),
    async bookingsOf(tenantId, userId) {
      const rows = await bookingsOf(data, tenantId, userId);
      return rows.map(
        (b): BookingRecord => ({
          bookingId: b.bookingId,
          sessionId: b.sessionId,
          classId: b.classId,
          slot: b.slot,
          startsAt: b.startsAt,
          venue: b.venue ?? '',
          sessionCancelled: b.sessionCancelled,
          createdAt: b.createdAt,
        }),
      );
    },
    async sessionsBetween(tenantId, from, to) {
      return (await sessionsBetween(data, tenantId, from, to)).map(toSession);
    },
  };
}
