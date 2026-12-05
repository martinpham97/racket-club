import type { BookingRecord, BookingStore } from '../booking-store';
import { bookingsOf, bookSeats, cancelOwnBooking, sessionsBetween } from './bookings';
import type { DataService } from './entities';
import { toSession } from './schedule-store';

export function dynamoBookingStore(data: DataService): BookingStore {
  return {
    book: (tenantId, userId, seats, createdAt) =>
      bookSeats(data, { tenantId, userId, createdAt, seats }),
    cancel: (tenantId, userId, classId, slot) =>
      cancelOwnBooking(data, { tenantId, userId, classId, slot }),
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
