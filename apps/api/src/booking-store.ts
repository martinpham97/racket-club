import type {
  AttendanceTick,
  InvoiceLine,
  InvoiceStatus,
  LedgerMethod,
  ManualMethod,
} from '@racket-club/core';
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
  userId: string;
  sessionId: string;
  classId: string;
  slot: string;
  startsAt: string;
  venue: string;
  /** The coach cancelled the session; the booking stays for invoices. */
  sessionCancelled: boolean;
  /** Ticked present or absent by the coach, or null if not yet. */
  attended: boolean | null;
  createdAt: string;
}

/**
 * An invoice to raise with a booking, in the same write: no booking without its invoice. The
 * reference is drawn when it is written (prefix plus random digits, checked unique).
 */
export interface InvoiceDraft {
  invoiceId: string;
  coachId: string;
  /** Letters before the number, from the app name (core referencePrefix). */
  referencePrefix: string;
  currency: string;
  lines: InvoiceLine[];
  totalCents: number;
  dueAt: string;
}

/** A session taken from the student's class pack, instead of an invoice. */
export interface PackUse {
  holdingId: string;
  /** The pack's invoice: it must be paid for the pack to be used. */
  invoiceId: string;
}

/** Builds the invoice for a student promoted from the waitlist; null for a free class. */
export type PromotionInvoice = (userId: string) => InvoiceDraft | null;

export interface InvoiceRecord {
  invoiceId: string;
  reference: string;
  userId: string;
  coachId: string;
  currency: string;
  lines: InvoiceLine[];
  totalCents: number;
  dueAt: string;
  status: InvoiceStatus;
  /** Paid net of refunds. */
  paidCents: number;
  paidAt: string | null;
  createdAt: string;
}

/**
 * One payment (positive cents) or refund (negative) in the append-only ledger. Method `credit`
 * is the app moving money from the student's credit (a booking) or to it (a cancellation).
 */
export interface LedgerEntryRecord {
  invoiceId: string;
  entryId: string;
  amountCents: number;
  method: LedgerMethod;
  note: string | null;
  recordedBy: string;
  recordedAt: string;
}

export type LedgerResult =
  /** `replayed`: an entry with this id was already recorded; nothing changed. */
  | { kind: 'recorded' | 'replayed'; invoice: InvoiceRecord }
  | { kind: 'not-found' }
  | { kind: 'rejected'; reason: 'void' | 'more-than-paid' };

/**
 * A change to a student's credit: in from a cancellation or an overpayment, out to a booking or
 * a refund.
 */
export interface CreditEntryRecord {
  entryId: string;
  amountCents: number;
  reason: 'cancellation' | 'overpayment' | 'booking' | 'refund';
  invoiceId: string | null;
  /** How a refund was paid back. */
  method: ManualMethod | null;
  note: string | null;
  recordedBy: string;
  recordedAt: string;
}

/** Credit paid back to the student by hand; `entryId` makes a resend change nothing. */
export interface CreditRefund {
  entryId: string;
  /** Positive: the amount paid back. */
  amountCents: number;
  method: ManualMethod;
  note: string | null;
  recordedBy: string;
  recordedAt: string;
}

export type CreditRefundResult =
  | { kind: 'recorded' | 'replayed'; balanceCents: number }
  | { kind: 'rejected'; reason: 'more-than-credit' };

/** A class pack the coach sells. */
export interface PackRecord {
  packId: string;
  coachId: string;
  name: { en: string; vi: string | null };
  sessions: number;
  priceCents: number;
  currency: string;
  validityDays: number;
  active: boolean;
  createdAt: string;
}

/** A pack a student bought, as it was when they bought it. */
export interface PackHoldingRecord {
  holdingId: string;
  packId: string;
  name: { en: string; vi: string | null };
  sessionsTotal: number;
  sessionsLeft: number;
  invoiceId: string;
  boughtAt: string;
  expiresAt: string;
}

export type BuyPackResult =
  /** `replayed`: a pack with this holding id was already bought; nothing changed. */
  | { kind: 'bought' | 'replayed'; holding: PackHoldingRecord; reference: string }
  | { kind: 'rejected'; reason: 'not-found' | 'not-on-sale' };

/** What happened to one attendance tick. */
export interface TickOutcome {
  userId: string;
  /** `unchanged`: a newer (or the same) tick is already saved; `not-booked`: no such booking. */
  outcome: 'saved' | 'unchanged' | 'not-booked';
}

/** Seats and bookings: what students do. Capacity is enforced here, never read-then-write. */
export interface BookingStore {
  /** Take every seat or none (see bookSeats). */
  book(
    tenantId: string,
    userId: string,
    seats: Seat[],
    createdAt: string,
    invoice: InvoiceDraft | null,
    /** Pay with a session of this pack instead (one seat only, and no invoice). */
    pack?: PackUse | null,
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
    promotionInvoice: PromotionInvoice,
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
    promotionInvoice: PromotionInvoice,
  ): Promise<Array<{ userId: string; bookingId: string }>>;
  /** Every student's invoices with one of `statuses`, soonest due first. */
  invoicesWithStatus(tenantId: string, statuses: InvoiceStatus[]): Promise<InvoiceRecord[]>;
  /** The user's invoices, newest first. */
  invoicesOf(tenantId: string, userId: string): Promise<InvoiceRecord[]>;
  /** Add a payment or refund to an invoice's ledger and update the invoice, both or neither. */
  recordLedgerEntry(
    tenantId: string,
    userId: string,
    entry: LedgerEntryRecord,
  ): Promise<LedgerResult>;
  /** The user's payments and refunds, oldest first. */
  ledgerOf(tenantId: string, userId: string): Promise<LedgerEntryRecord[]>;
  /** The user's credit balance and its history, oldest first. */
  creditOf(
    tenantId: string,
    userId: string,
  ): Promise<{ balanceCents: number; entries: CreditEntryRecord[] }>;
  /**
   * After the coach cancels a session, take it off each booked student's invoice and credit
   * what they paid for it. Safe to run again: it settles only what is left.
   */
  settleCancelledSession(
    tenantId: string,
    classId: string,
    slot: string,
    now: string,
  ): Promise<void>;
  /** Pay credit back: the entry and the lower balance, both or neither. */
  refundCredit(tenantId: string, userId: string, refund: CreditRefund): Promise<CreditRefundResult>;
  /** Every class pack, on sale or not. */
  listPacks(tenantId: string): Promise<PackRecord[]>;
  createPack(tenantId: string, pack: PackRecord): Promise<void>;
  /** Change a pack for future purchases; packs already bought keep what they were. */
  updatePack(
    tenantId: string,
    pack: Omit<PackRecord, 'coachId' | 'currency' | 'createdAt'>,
  ): Promise<{ kind: 'saved' } | { kind: 'rejected'; reason: 'not-found' }>;
  /**
   * Buy a pack: the student's pack and its invoice (paid from credit as far as it goes), both or
   * neither. The client picks `holdingId`, so a double tap buys one.
   */
  buyPack(
    tenantId: string,
    userId: string,
    input: {
      packId: string;
      holdingId: string;
      invoiceId: string;
      referencePrefix: string;
      now: string;
    },
  ): Promise<BuyPackResult>;
  /** The packs the user bought, newest first. */
  packsOf(tenantId: string, userId: string): Promise<PackHoldingRecord[]>;
  /** The user's own bookings, in start order. */
  bookingsOf(tenantId: string, userId: string): Promise<BookingRecord[]>;
  /** Everyone booked into one session. */
  roster(tenantId: string, classId: string, slot: string): Promise<BookingRecord[]>;
  /** Save attendance ticks; each applies only if newer than the one saved. */
  markAttendance(
    tenantId: string,
    classId: string,
    slot: string,
    ticks: AttendanceTick[],
    by: string,
  ): Promise<TickOutcome[]>;
  /** Sessions of every class starting in [from, to), in start order. */
  sessionsBetween(tenantId: string, from: string, to: string): Promise<SessionRecord[]>;
}
