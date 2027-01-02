import type { BookingRecord, BookingStore } from '../booking-store';
import {
  bookingsOf,
  bookSeats,
  cancelOwnBooking,
  fillFromWaitlist,
  joinWaitlist,
  leaveWaitlist,
  markAttendance,
  rosterOf,
  sessionsBetween,
  settleCancelledSession,
  waitlistOf,
} from './bookings';
import type { DataService } from './entities';
import {
  creditOf,
  invoicesOf,
  invoicesWithStatus,
  ledgerOf,
  recordLedgerEntry,
  refundCredit,
} from './invoices';
import { buyPack, createPack, listPacks, packsOf, updatePack } from './packs';
import { toSession } from './schedule-store';

type BookingItem = Awaited<ReturnType<typeof bookingsOf>>[number];

const toBooking = (b: BookingItem): BookingRecord => ({
  bookingId: b.bookingId,
  userId: b.userId,
  sessionId: b.sessionId,
  classId: b.classId,
  slot: b.slot,
  startsAt: b.startsAt,
  venue: b.venue ?? '',
  sessionCancelled: b.sessionCancelled,
  attended: b.attended ?? null,
  createdAt: b.createdAt,
});

export function dynamoBookingStore(data: DataService): BookingStore {
  return {
    book: (tenantId, userId, seats, createdAt, invoice, pack) =>
      bookSeats(data, { tenantId, userId, createdAt, seats, invoice, pack }),
    cancel: (tenantId, userId, classId, slot, now, promotionInvoice) =>
      cancelOwnBooking(data, { tenantId, userId, classId, slot, now, promotionInvoice }),
    joinWaitlist: (tenantId, userId, classId, slot, joinedAt) =>
      joinWaitlist(data, { tenantId, userId, classId, slot, joinedAt }),
    leaveWaitlist: (tenantId, userId, classId, slot) =>
      leaveWaitlist(data, { tenantId, userId, classId, slot }),
    waitlistOf: (tenantId, userId) => waitlistOf(data, tenantId, userId),
    fillFromWaitlist: (tenantId, classId, slot, now, promotionInvoice) =>
      fillFromWaitlist(data, { tenantId, classId, slot, now, promotionInvoice }),
    invoicesOf: (tenantId, userId) => invoicesOf(data, tenantId, userId),
    invoicesWithStatus: (tenantId, statuses) => invoicesWithStatus(data, tenantId, statuses),
    recordLedgerEntry: (tenantId, userId, entry) =>
      recordLedgerEntry(data, tenantId, userId, entry),
    ledgerOf: (tenantId, userId) => ledgerOf(data, tenantId, userId),
    creditOf: (tenantId, userId) => creditOf(data, tenantId, userId),
    refundCredit: (tenantId, userId, refund) => refundCredit(data, tenantId, userId, refund),
    settleCancelledSession: (tenantId, classId, slot, now) =>
      settleCancelledSession(data, { tenantId, classId, slot, now }),
    listPacks: (tenantId) => listPacks(data, tenantId),
    createPack: (tenantId, pack) => createPack(data, tenantId, pack),
    updatePack: (tenantId, pack) => updatePack(data, tenantId, pack),
    buyPack: (tenantId, userId, input) => buyPack(data, tenantId, userId, input),
    packsOf: (tenantId, userId) => packsOf(data, tenantId, userId),
    async bookingsOf(tenantId, userId) {
      return (await bookingsOf(data, tenantId, userId)).map(toBooking);
    },
    async roster(tenantId, classId, slot) {
      return (await rosterOf(data, tenantId, classId, slot)).map(toBooking);
    },
    markAttendance: (tenantId, classId, slot, ticks, by) =>
      markAttendance(data, { tenantId, classId, slot, ticks, by }),
    async sessionsBetween(tenantId, from, to) {
      return (await sessionsBetween(data, tenantId, from, to)).map(toSession);
    },
  };
}
