import { type Money, money } from './money';
import { formatLocalDate } from './schedule';
import { toLocal } from './time';

export type PaymentMethod =
  | 'cash'
  | 'bank_transfer'
  | 'payid'
  | 'credit'
  | 'stripe'
  | 'payto'
  | 'other';

export interface InvoiceLine {
  description: string;
  amount: Money;
  source: { kind: 'session' | 'term' | 'plugin'; ref: string };
}

export interface PaymentEntry {
  id: string;
  amount: Money;
  method: PaymentMethod;
  recordedBy: string; // user id of the coach or staff, or 'system' for webhooks
  recordedAt: string;
  note?: string;
}

export interface Invoice {
  id: string;
  reference: string; // short code students put on bank transfers, e.g. RC-4821
  userId: string;
  coachId: string;
  currency: string;
  lines: InvoiceLine[];
  payments: PaymentEntry[]; // append-only ledger
  dueAt: string;
  voided: boolean;
}

export type InvoiceStatus = 'unpaid' | 'part_paid' | 'paid' | 'overpaid' | 'void';

export function invoiceTotal(inv: Invoice): Money {
  return money(
    inv.lines.reduce((sum, l) => sum + l.amount.cents, 0),
    inv.currency,
  );
}

export function amountPaid(inv: Invoice): Money {
  return money(
    inv.payments.reduce((sum, p) => sum + p.amount.cents, 0),
    inv.currency,
  );
}

export function balanceDue(inv: Invoice): Money {
  return money(invoiceTotal(inv).cents - amountPaid(inv).cents, inv.currency);
}

export function invoiceStatus(inv: Invoice): InvoiceStatus {
  if (inv.voided) return 'void';
  return statusFor(invoiceTotal(inv).cents, amountPaid(inv).cents);
}

/** Where an invoice that isn't void stands, from its total and what has been paid net of refunds. */
export function statusFor(totalCents: number, paidCents: number): InvoiceStatus {
  if (paidCents === totalCents) return 'paid';
  if (paidCents > totalCents) return 'overpaid';
  return paidCents > 0 ? 'part_paid' : 'unpaid';
}

/** How a coach records money received by hand; card and PayTo come from provider plugins. */
export const MANUAL_METHODS = ['cash', 'payid', 'bank_transfer', 'other'] as const;
export type ManualMethod = (typeof MANUAL_METHODS)[number];
/** How money reached (or left) an invoice: by hand, or moved from or to the student's credit. */
export type LedgerMethod = ManualMethod | 'credit';

/** A payment or refund as the coach enters it; `entryId` makes a resend change nothing. */
export interface LedgerForm {
  entryId: string;
  amountCents: number;
  method: ManualMethod;
  note: string | null;
}

export type LedgerFormResult =
  | { kind: 'valid'; value: LedgerForm }
  | { kind: 'invalid'; fields: string[] };

/** Up to $100,000 in one entry: far above any lesson, low enough to catch a typo of zeros. */
const MAX_ENTRY_CENTS = 10_000_000;

export function parseLedgerForm(input: unknown): LedgerFormResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const fields: string[] = [];
  if (typeof i.entryId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(i.entryId)) {
    fields.push('entryId');
  }
  const cents = i.amountCents;
  if (!Number.isInteger(cents) || (cents as number) < 1 || (cents as number) > MAX_ENTRY_CENTS) {
    fields.push('amountCents');
  }
  if (!MANUAL_METHODS.includes(i.method as ManualMethod)) fields.push('method');
  const note = typeof i.note === 'string' ? i.note.trim() : '';
  if ((i.note != null && typeof i.note !== 'string') || note.length > 500) fields.push('note');
  if (fields.length) return { kind: 'invalid', fields };
  return {
    kind: 'valid',
    value: {
      entryId: i.entryId as string,
      amountCents: cents as number,
      method: i.method as ManualMethod,
      note: note || null,
    },
  };
}

export type LedgerOutcome =
  | { kind: 'applied'; status: InvoiceStatus; paidCents: number }
  | { kind: 'rejected'; reason: 'void' | 'more-than-paid' };

/**
 * An invoice after one ledger entry: a payment (positive cents) or a refund (negative). A void
 * invoice takes no payments but can still refund what was paid; nobody refunds more than that.
 */
export function applyLedgerEntry(
  inv: { status: InvoiceStatus; totalCents: number; paidCents: number },
  cents: number,
): LedgerOutcome {
  if (inv.status === 'void' && cents > 0) return { kind: 'rejected', reason: 'void' };
  const paidCents = inv.paidCents + cents;
  if (paidCents < 0) return { kind: 'rejected', reason: 'more-than-paid' };
  const status = inv.status === 'void' ? 'void' : statusFor(inv.totalCents, paidCents);
  return { kind: 'applied', status, paidCents };
}

export function isOverdue(inv: Invoice, now: Date): boolean {
  return isPastDue(invoiceStatus(inv), inv.dueAt, now);
}

/** Money is still owed and the due time (the first session's start) has passed. */
export const isPastDue = (status: InvoiceStatus, dueAt: string, now: Date): boolean =>
  (status === 'unpaid' || status === 'part_paid') && now.getTime() > Date.parse(dueAt);

/** Coach marks a (part) payment. Returns a new invoice; the ledger is never edited in place. */
export function recordPayment(inv: Invoice, entry: PaymentEntry): Invoice {
  if (inv.voided) throw new Error('Cannot record a payment on a void invoice');
  if (entry.amount.currency !== inv.currency) throw new Error('Currency mismatch');
  if (entry.amount.cents === 0) throw new Error('Payment amount must not be zero');
  if (inv.payments.some((p) => p.id === entry.id)) return inv; // idempotent
  return { ...inv, payments: [...inv.payments, entry] };
}

/** Short, unambiguous reference for bank transfers: prefix + 4 digits. */
export function makeReference(prefix: string, seq: number): string {
  return `${prefix.toUpperCase()}-${String(seq % 10_000).padStart(4, '0')}`;
}

/** What an invoice needs to know about the class a booking is for. */
export interface InvoiceClass {
  classId: string;
  name: { en: string };
  price: { cents: number; currency: string; per: 'session' | 'term' };
  timeZone: string;
}

/** A session being booked; its id is the line's source, its start sets the due date. */
export interface InvoiceSession {
  sessionId: string;
  startsAt: string;
}

/** The invoice one booking raises: its lines, total and due date. */
export interface BookingInvoice {
  lines: InvoiceLine[];
  total: Money;
  /** The first session's start: students pay before they play. */
  dueAt: string;
}

export type BookingKind = 'single' | 'term';

/**
 * Whether a class may be booked this way. A class priced per term is only sold as a whole
 * term (no pro rata), so it can't be booked or waitlisted one session at a time.
 */
export function checkBookingKind(
  cls: Pick<InvoiceClass, 'price'>,
  kind: BookingKind,
): { kind: 'allowed' } | { kind: 'rejected'; reason: 'term-only' } {
  return cls.price.per === 'term' && kind === 'single'
    ? { kind: 'rejected', reason: 'term-only' }
    : { kind: 'allowed' };
}

/**
 * The invoice for booking `sessions` of a class. A class priced per session gets one line per
 * session (so a cancelled one can come off); a whole term of a class priced per term is one
 * line at the term price, whatever is left of the term.
 */
export function bookingInvoice(
  cls: InvoiceClass,
  sessions: InvoiceSession[],
  kind: BookingKind,
): BookingInvoice {
  const first = [...sessions].sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0];
  if (!first) throw new Error('An invoice needs at least one session');
  if (checkBookingKind(cls, kind).kind === 'rejected') {
    throw new Error(`${cls.classId} is sold by the term only`);
  }
  const { currency } = cls.price;
  const lines: InvoiceLine[] =
    cls.price.per === 'term'
      ? [
          {
            description: `${cls.name.en}, whole term`,
            amount: money(cls.price.cents, currency),
            source: { kind: 'term', ref: cls.classId },
          },
        ]
      : sessions.map((s) => {
          const day = toLocal(new Date(s.startsAt), cls.timeZone);
          return {
            description: `${cls.name.en}, ${formatLocalDate(day)}`,
            amount: money(cls.price.cents, currency),
            source: { kind: 'session', ref: s.sessionId },
          };
        });
  const total = money(
    lines.reduce((sum, l) => sum + l.amount.cents, 0),
    currency,
  );
  return { lines, total, dueAt: first.startsAt };
}

/**
 * The letters before the number in a reference: the app name's initials ("Racket Club" gives
 * RC), so students recognise it on their bank statement. Letters A to Z only.
 */
export function referencePrefix(appName: string): string {
  const initials = appName
    .normalize('NFD')
    .replace(/[^A-Za-z\s]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase())
    .join('')
    .slice(0, 3);
  return initials.length >= 2 ? initials : 'RC';
}

export type SessionCancelBilling =
  | { kind: 'unchanged' }
  | {
      kind: 'changed';
      /** What is left on the invoice; a void invoice keeps its last lines on record. */
      lines: InvoiceLine[];
      totalCents: number;
      status: InvoiceStatus;
      paidCents: number;
      /** Paid for what came off: it leaves the invoice and goes on the student's credit. */
      creditCents: number;
    };

/**
 * What a cancelled session does to its invoice: its line comes off, and an invoice with nothing
 * left is voided. Money paid beyond the new total (all of it, if voided) becomes credit, used up
 * by later bookings, so a paid booking that is cancelled is never lost. A whole-term line stays:
 * a term is not sold by the session.
 */
export function cancelSessionLine(
  inv: { lines: InvoiceLine[]; status: InvoiceStatus; paidCents: number; totalCents: number },
  sessionId: string,
): SessionCancelBilling {
  if (inv.status === 'void') return { kind: 'unchanged' };
  const lines = inv.lines.filter(
    (l) => !(l.source.kind === 'session' && l.source.ref === sessionId),
  );
  if (lines.length === inv.lines.length) return { kind: 'unchanged' };
  if (lines.length === 0) {
    return {
      kind: 'changed',
      lines: inv.lines,
      totalCents: inv.totalCents,
      status: 'void',
      paidCents: 0,
      creditCents: inv.paidCents,
    };
  }
  const totalCents = lines.reduce((sum, l) => sum + l.amount.cents, 0);
  const creditCents = Math.max(0, inv.paidCents - totalCents);
  const paidCents = inv.paidCents - creditCents;
  return {
    kind: 'changed',
    lines,
    totalCents,
    status: statusFor(totalCents, paidCents),
    paidCents,
    creditCents,
  };
}

/** Credit a new invoice takes from the student's balance: as much as it needs, or all there is. */
export const creditToApply = (balanceCents: number, totalCents: number): number =>
  Math.max(0, Math.min(balanceCents, totalCents));
