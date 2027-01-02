import { randomUUID } from 'node:crypto';
import {
  applyLedgerEntry,
  type ClassTemplate,
  cancelledSessionDescription,
  cancelSessionLine,
  creditToApply,
  formatLocalDate,
  type GeneratedSession,
  type PricePer,
  packExpiry,
  packInvoice,
  parseLocalDate,
  type SkillLevel,
  statusFor,
} from '@racket-club/core';
import type {
  BookingRecord,
  BookingStore,
  CreditEntryRecord,
  InvoiceDraft,
  InvoiceRecord,
  LedgerEntryRecord,
  PackHoldingRecord,
  PackRecord,
  PromotionInvoice,
} from './booking-store';
import { MAX_SEATS } from './data/bookings';
import { sessionIdOf } from './data/entities';
import { drawReference, SYSTEM } from './data/invoices';

/** A class as the admin console sees it: the template, in the coach's wall-clock time. */
export interface ClassRecord {
  classId: string;
  coachId: string;
  name: { en: string; vi: string | null };
  level: SkillLevel | null;
  venue: string;
  capacity: number;
  price: { cents: number; currency: string; per: PricePer };
  weekday: number;
  startTime: string; // HH:MM
  durationMinutes: number;
  term: { start: string; end: string }; // YYYY-MM-DD
  /** The timezone the sessions were generated in. */
  timeZone: string;
  active: boolean;
  createdAt: string;
}

export interface SessionRecord {
  sessionId: string;
  classId: string;
  slot: string;
  startsAt: string;
  endsAt: string;
  venue: string;
  capacity: number;
  booked: number;
  /** Students on the waitlist. */
  waiting: number;
  cancelled: boolean;
  oneOff: boolean;
  movedByHand: boolean;
}

export interface ScheduleStore {
  /** The class and all its sessions, in one write: none are created if any fails. */
  createClass(tenantId: string, cls: ClassRecord, sessions: GeneratedSession[]): Promise<void>;
  listClasses(tenantId: string): Promise<ClassRecord[]>;
  /** The class with its sessions in start order, or null. */
  getClass(
    tenantId: string,
    classId: string,
  ): Promise<{ class: ClassRecord; sessions: SessionRecord[] } | null>;
  /**
   * Save an edited class and give the listed sessions its capacity, in one write that fails if
   * any of them has more students booked than the new capacity.
   */
  saveClass(tenantId: string, cls: ClassRecord, sessionSlots: string[]): Promise<SaveClassResult>;
  /**
   * Cancel a session and mark every booking in it, in one write. Each marked booking becomes a
   * `session.cancelled` event for that student.
   */
  cancelSession(tenantId: string, classId: string, slot: string): Promise<CancelSessionResult>;
  /**
   * Change a session's times and/or venue; it keeps its slot, id and bookings. Each booking
   * follows in the same write and becomes a `session.moved` or `session.venue_changed` event.
   * `movedByHand` sets or clears the mark when given.
   */
  changeSession(
    tenantId: string,
    classId: string,
    slot: string,
    changes: SessionChanges,
  ): Promise<ChangeSessionResult>;
  /** A session of the class at `times`, with the class's venue and capacity. */
  addSession(
    tenantId: string,
    classId: string,
    times: SessionTimes,
    opts: { oneOff: boolean },
  ): Promise<AddSessionResult>;
}

export interface SessionTimes {
  startsAt: string;
  endsAt: string;
}

export interface SessionChanges {
  startsAt?: string;
  endsAt?: string;
  venue?: string;
  movedByHand?: boolean;
}

export type SaveClassResult =
  | { kind: 'saved' }
  | { kind: 'rejected'; reason: 'not-found' | 'over-capacity' };

export type CancelSessionResult =
  | { kind: 'cancelled'; bookings: number }
  | { kind: 'rejected'; reason: 'not-found' | 'already-cancelled' };

export type ChangeSessionResult =
  | { kind: 'changed'; session: SessionRecord; bookings: number }
  | { kind: 'rejected'; reason: 'not-found' | 'cancelled' };

export type AddSessionResult =
  | { kind: 'added'; session: SessionRecord }
  | { kind: 'rejected'; reason: 'not-found' | 'slot-taken' };

/** A new class record from a checked template. */
export function newClass(
  template: ClassTemplate,
  fields: { classId: string; coachId: string; currency: string; timeZone: string; now: string },
): ClassRecord {
  const { hour, minute } = template.startTime;
  return {
    classId: fields.classId,
    coachId: fields.coachId,
    name: template.name,
    level: template.level,
    venue: template.venue,
    capacity: template.capacity,
    price: { ...template.price, currency: fields.currency },
    weekday: template.weekday,
    startTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    durationMinutes: template.durationMinutes,
    term: { start: formatLocalDate(template.term.start), end: formatLocalDate(template.term.end) },
    timeZone: fields.timeZone,
    active: true,
    createdAt: fields.now,
  };
}

/** The template a class record holds, to edit and plan against. */
export function templateOf(cls: ClassRecord): ClassTemplate {
  const [hour, minute] = cls.startTime.split(':').map(Number);
  const date = (d: string) => {
    const parsed = parseLocalDate(d);
    if (!parsed) throw new Error(`Class ${cls.classId} has a bad term date "${d}"`);
    return parsed;
  };
  return {
    name: cls.name,
    level: cls.level,
    venue: cls.venue,
    weekday: cls.weekday,
    startTime: { hour: hour ?? 0, minute: minute ?? 0 },
    durationMinutes: cls.durationMinutes,
    capacity: cls.capacity,
    price: { cents: cls.price.cents, per: cls.price.per },
    term: { start: date(cls.term.start), end: date(cls.term.end) },
  };
}

/**
 * For local dev without a table, and tests: classes, sessions and their bookings in one place,
 * with the same rules as DynamoDB. No await between a check and its write, so concurrent calls
 * can't interleave.
 */
export function memoryScheduleStore(): ScheduleStore & BookingStore {
  const classes = new Map<string, ClassRecord>();
  const sessions = new Map<string, SessionRecord[]>();
  // tenant#sessionId -> userId -> booking
  const bookings = new Map<string, Map<string, BookingRecord>>();
  // tenant#sessionId#userId -> when the saved attendance tick was made
  const attendanceAt = new Map<string, string>();
  // tenant#userId -> invoices; tenant#sessionId#userId -> the invoice that booking raised
  const invoices = new Map<string, InvoiceRecord[]>();
  const invoiceOfBooking = new Map<string, string>();
  const references = new Set<string>();
  // tenant#userId -> payments and refunds, in the order recorded
  const ledger = new Map<string, LedgerEntryRecord[]>();
  // tenant#packId -> pack; tenant#userId -> packs bought
  const packs = new Map<string, PackRecord>();
  const holdings = new Map<string, PackHoldingRecord[]>();
  // tenant#sessionId#userId -> the pack that booking took a session from (gone once returned)
  const packOfBooking = new Map<string, string>();
  const holdingOf = (tenantId: string, userId: string, holdingId: string) =>
    holdings.get(`${tenantId}#${userId}`)?.find((h) => h.holdingId === holdingId);
  /** Give a cancelled booking's session back to its pack, once. */
  const returnToPack = (tenantId: string, s: SessionRecord, userId: string) => {
    const k = `${tenantId}#${s.sessionId}#${userId}`;
    const holdingId = packOfBooking.get(k);
    const holding = holdingId && holdingOf(tenantId, userId, holdingId);
    if (!holding) return;
    holding.sessionsLeft += 1;
    packOfBooking.delete(k);
  };
  // tenant#userId -> credit balance and its ledger
  const credits = new Map<string, { balanceCents: number; entries: CreditEntryRecord[] }>();
  const creditFor = (k: string) => {
    if (!credits.has(k)) credits.set(k, { balanceCents: 0, entries: [] });
    return credits.get(k) as { balanceCents: number; entries: CreditEntryRecord[] };
  };
  const addLedger = (k: string, entry: LedgerEntryRecord) =>
    ledger.set(k, [...(ledger.get(k) ?? []), entry]);
  const settled = (status: InvoiceRecord['status']) => status === 'paid' || status === 'overpaid';
  /**
   * Raise an invoice as the DynamoDB store does: a fresh reference, never reused, paid from the
   * student's credit as far as it goes.
   */
  const raise = (tenantId: string, userId: string, draft: InvoiceDraft, now: string) => {
    let reference = '';
    for (let attempt = 1; !reference || references.has(`${tenantId}#${reference}`); attempt++) {
      reference = drawReference(draft.referencePrefix, attempt);
    }
    references.add(`${tenantId}#${reference}`);
    const k = `${tenantId}#${userId}`;
    const { referencePrefix: _, ...rest } = draft;
    const credit = creditFor(k);
    const taken = creditToApply(credit.balanceCents, draft.totalCents);
    const status = statusFor(draft.totalCents, taken);
    invoices.set(k, [
      ...(invoices.get(k) ?? []),
      {
        ...rest,
        reference,
        userId,
        status,
        paidCents: taken,
        paidAt: settled(status) ? now : null,
        createdAt: now,
      },
    ]);
    if (taken > 0) {
      const { invoiceId } = draft;
      credit.balanceCents -= taken;
      credit.entries.push({
        entryId: `invoice-${invoiceId}`,
        amountCents: -taken,
        reason: 'booking',
        invoiceId,
        method: null,
        note: null,
        recordedBy: SYSTEM,
        recordedAt: now,
      });
      addLedger(k, {
        invoiceId,
        entryId: `credit-${invoiceId}`,
        amountCents: taken,
        method: 'credit',
        note: null,
        recordedBy: SYSTEM,
        recordedAt: now,
      });
    }
    return { invoiceId: draft.invoiceId, reference };
  };
  /** Move money paid on an invoice to the student's credit, as the DynamoDB store does. */
  const toCredit = (
    k: string,
    move: {
      invoiceId: string;
      entryId: string;
      cents: number;
      reason: 'cancellation' | 'overpayment';
      now: string;
    },
  ) => {
    const credit = creditFor(k);
    credit.balanceCents += move.cents;
    credit.entries.push({
      entryId: move.entryId,
      amountCents: move.cents,
      reason: move.reason,
      invoiceId: move.invoiceId,
      method: null,
      note: null,
      recordedBy: SYSTEM,
      recordedAt: move.now,
    });
    addLedger(k, {
      invoiceId: move.invoiceId,
      entryId: move.entryId,
      amountCents: -move.cents,
      method: 'credit',
      note: null,
      recordedBy: SYSTEM,
      recordedAt: move.now,
    });
  };
  /** Take a cancelled session off the invoice its booking raised, crediting what was paid. */
  const settle = (
    tenantId: string,
    s: SessionRecord,
    booking: BookingRecord,
    now: string,
    coachCancel?: { description: string },
  ): void => {
    const k = `${tenantId}#${booking.userId}`;
    const invoiceId = invoiceOfBooking.get(`${tenantId}#${s.sessionId}#${booking.userId}`);
    const inv = invoices.get(k)?.find((i) => i.invoiceId === invoiceId);
    const billing = inv ? cancelSessionLine(inv, s.sessionId, coachCancel) : null;
    if (!inv || billing?.kind !== 'changed') return;
    Object.assign(inv, {
      lines: billing.lines,
      totalCents: billing.totalCents,
      status: billing.status,
      paidCents: billing.paidCents,
      paidAt: settled(billing.status) ? (inv.paidAt ?? now) : null,
    });
    if (billing.creditCents === 0) return;
    toCredit(k, {
      invoiceId: inv.invoiceId,
      entryId: `cancel-${booking.bookingId}`,
      cents: billing.creditCents,
      reason: 'cancellation',
      now,
    });
  };
  // tenant#sessionId -> userId -> joinedAt
  const waitlists = new Map<string, Map<string, string>>();
  const key = (tenantId: string, classId: string) => `${tenantId}#${classId}`;
  const find = (tenantId: string, classId: string, slot: string) =>
    sessions.get(key(tenantId, classId))?.find((x) => x.slot === slot);
  const rosterOf = (tenantId: string, s: SessionRecord) => {
    const k = `${tenantId}#${s.sessionId}`;
    if (!bookings.has(k)) bookings.set(k, new Map());
    return bookings.get(k) as Map<string, BookingRecord>;
  };
  const queueOf = (tenantId: string, s: SessionRecord) => {
    const k = `${tenantId}#${s.sessionId}`;
    if (!waitlists.has(k)) waitlists.set(k, new Map());
    return waitlists.get(k) as Map<string, string>;
  };
  /** The waitlist in the order students joined (ties by user id). */
  const inOrder = (queue: Map<string, string>) =>
    [...queue.entries()]
      .sort(([u1, j1], [u2, j2]) => j1.localeCompare(j2) || u1.localeCompare(u2))
      .map(([userId]) => userId);
  /** Book the first student waiting into `s`; the caller has made room. */
  const promoteFirst = (
    tenantId: string,
    s: SessionRecord,
    now: string,
    promotionInvoice?: PromotionInvoice,
  ) => {
    const queue = queueOf(tenantId, s);
    const roster = rosterOf(tenantId, s);
    for (const userId of inOrder(queue)) {
      queue.delete(userId);
      s.waiting -= 1;
      // Booked themselves after the coach added seats: they no longer need the waitlist.
      if (roster.has(userId)) continue;
      const bookingId = randomUUID();
      roster.set(userId, {
        bookingId,
        userId,
        sessionId: s.sessionId,
        classId: s.classId,
        slot: s.slot,
        startsAt: s.startsAt,
        venue: s.venue,
        sessionCancelled: false,
        attended: null,
        createdAt: now,
      });
      const draft = promotionInvoice?.(userId);
      if (draft) {
        raise(tenantId, userId, draft, now);
        invoiceOfBooking.set(`${tenantId}#${s.sessionId}#${userId}`, draft.invoiceId);
      }
      return { userId, bookingId };
    }
    return null;
  };
  return {
    async createClass(tenantId, cls, generated) {
      const k = key(tenantId, cls.classId);
      if (classes.has(k)) throw new Error(`Class ${cls.classId} already exists`);
      classes.set(k, structuredClone(cls));
      sessions.set(
        k,
        generated.map((s) => ({
          sessionId: sessionIdOf(cls.classId, s.slot),
          classId: cls.classId,
          ...s,
          venue: cls.venue,
          capacity: cls.capacity,
          booked: 0,
          waiting: 0,
          cancelled: false,
          oneOff: false,
          movedByHand: false,
        })),
      );
    },
    async listClasses(tenantId) {
      return [...classes.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .map(([, c]) => structuredClone(c));
    },
    async getClass(tenantId, classId) {
      const cls = classes.get(key(tenantId, classId));
      if (!cls) return null;
      const list = sessions.get(key(tenantId, classId)) ?? [];
      return {
        class: structuredClone(cls),
        sessions: structuredClone(list).sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
      };
    },
    async saveClass(tenantId, cls, sessionSlots) {
      const k = key(tenantId, cls.classId);
      if (!classes.has(k)) return { kind: 'rejected', reason: 'not-found' };
      const touched = (sessions.get(k) ?? []).filter((x) => sessionSlots.includes(x.slot));
      if (touched.some((x) => x.booked > cls.capacity)) {
        return { kind: 'rejected', reason: 'over-capacity' };
      }
      classes.set(k, structuredClone(cls));
      for (const x of touched) x.capacity = cls.capacity;
      return { kind: 'saved' };
    },
    async cancelSession(tenantId, classId, slot) {
      const s = sessions.get(key(tenantId, classId))?.find((x) => x.slot === slot);
      if (!s) return { kind: 'rejected', reason: 'not-found' };
      if (s.cancelled) return { kind: 'rejected', reason: 'already-cancelled' };
      s.cancelled = true;
      const roster = rosterOf(tenantId, s);
      for (const b of roster.values()) b.sessionCancelled = true;
      return { kind: 'cancelled', bookings: roster.size };
    },
    async changeSession(tenantId, classId, slot, changes) {
      const s = sessions.get(key(tenantId, classId))?.find((x) => x.slot === slot);
      if (!s) return { kind: 'rejected', reason: 'not-found' };
      if (s.cancelled) return { kind: 'rejected', reason: 'cancelled' };
      const { startsAt, endsAt, venue, movedByHand } = changes;
      Object.assign(s, {
        ...(startsAt && { startsAt }),
        ...(endsAt && { endsAt }),
        ...(venue && { venue }),
        ...(movedByHand !== undefined && { movedByHand }),
      });
      const roster = rosterOf(tenantId, s);
      for (const b of roster.values()) Object.assign(b, { startsAt: s.startsAt, venue: s.venue });
      return { kind: 'changed', session: structuredClone(s), bookings: roster.size };
    },
    async addSession(tenantId, classId, times, opts) {
      const cls = classes.get(key(tenantId, classId));
      const list = sessions.get(key(tenantId, classId));
      if (!cls || !list) return { kind: 'rejected', reason: 'not-found' };
      if (list.some((x) => x.slot === times.startsAt)) {
        return { kind: 'rejected', reason: 'slot-taken' };
      }
      const session: SessionRecord = {
        sessionId: sessionIdOf(classId, times.startsAt),
        classId,
        slot: times.startsAt,
        startsAt: times.startsAt,
        endsAt: times.endsAt,
        venue: cls.venue,
        capacity: cls.capacity,
        booked: 0,
        waiting: 0,
        cancelled: false,
        oneOff: opts.oneOff,
        movedByHand: false,
      };
      list.push(session);
      return { kind: 'added', session: structuredClone(session) };
    },

    async book(tenantId, userId, seats, createdAt, invoice, pack) {
      if (seats.length === 0 || seats.length > MAX_SEATS) {
        throw new Error(`A booking takes 1 to ${MAX_SEATS} seats, not ${seats.length}`);
      }
      if (pack && (invoice || seats.length !== 1)) {
        throw new Error('A pack pays for one seat, and no invoice goes with it');
      }
      for (const seat of seats) {
        const where = { classId: seat.classId, slot: seat.slot };
        const s = find(tenantId, seat.classId, seat.slot);
        if (!s || s.cancelled) return { kind: 'rejected', reason: 'unavailable', ...where };
        if (s.booked >= s.capacity) return { kind: 'rejected', reason: 'full', ...where };
        if (rosterOf(tenantId, s).has(userId)) {
          return { kind: 'rejected', reason: 'already-booked', ...where };
        }
      }
      if (pack) {
        const holding = holdingOf(tenantId, userId, pack.holdingId);
        const inv = invoices
          .get(`${tenantId}#${userId}`)
          ?.find((i) => i.invoiceId === pack.invoiceId);
        const seat = seats[0] as (typeof seats)[0];
        if (
          !holding ||
          holding.sessionsLeft <= 0 ||
          holding.expiresAt <= createdAt ||
          inv?.status !== 'paid'
        ) {
          return {
            kind: 'rejected',
            reason: 'pack-unavailable',
            classId: seat.classId,
            slot: seat.slot,
          };
        }
        holding.sessionsLeft -= 1;
        const s = find(tenantId, seat.classId, seat.slot) as SessionRecord;
        packOfBooking.set(`${tenantId}#${s.sessionId}#${userId}`, pack.holdingId);
      }
      return {
        kind: 'booked',
        bookings: seats.map((seat) => {
          const s = find(tenantId, seat.classId, seat.slot) as SessionRecord;
          s.booked += 1;
          rosterOf(tenantId, s).set(userId, {
            bookingId: seat.bookingId,
            userId,
            sessionId: s.sessionId,
            classId: seat.classId,
            slot: seat.slot,
            startsAt: seat.startsAt,
            venue: seat.venue,
            sessionCancelled: false,
            attended: null,
            createdAt,
          });
          if (invoice) {
            invoiceOfBooking.set(`${tenantId}#${s.sessionId}#${userId}`, invoice.invoiceId);
          }
          return { sessionId: s.sessionId, bookingId: seat.bookingId };
        }),
        invoice: invoice ? raise(tenantId, userId, invoice, createdAt) : null,
      };
    },
    async cancel(tenantId, userId, classId, slot, now, promotionInvoice) {
      const s = find(tenantId, classId, slot);
      const booking = s && rosterOf(tenantId, s).get(userId);
      if (!s || !booking) return { kind: 'rejected', reason: 'not-booked' };
      if (booking.sessionCancelled) return { kind: 'rejected', reason: 'session-cancelled' };
      rosterOf(tenantId, s).delete(userId);
      returnToPack(tenantId, s, userId);
      settle(tenantId, s, booking, now);
      const promoted = promoteFirst(tenantId, s, now, promotionInvoice);
      if (!promoted) s.booked -= 1;
      return { kind: 'cancelled', bookingId: booking.bookingId, promoted };
    },
    async joinWaitlist(tenantId, userId, classId, slot, joinedAt) {
      const s = find(tenantId, classId, slot);
      if (!s || s.cancelled) return { kind: 'rejected', reason: 'unavailable' };
      const queue = queueOf(tenantId, s);
      if (queue.has(userId)) return { kind: 'rejected', reason: 'already-waiting' };
      if (rosterOf(tenantId, s).has(userId)) return { kind: 'rejected', reason: 'already-booked' };
      if (s.booked < s.capacity) return { kind: 'rejected', reason: 'not-full' };
      queue.set(userId, joinedAt);
      s.waiting += 1;
      return { kind: 'joined' };
    },
    async leaveWaitlist(tenantId, userId, classId, slot) {
      const s = find(tenantId, classId, slot);
      if (!s || !queueOf(tenantId, s).delete(userId)) {
        return { kind: 'rejected', reason: 'not-waiting' };
      }
      s.waiting -= 1;
      return { kind: 'left' };
    },
    async waitlistOf(tenantId, userId) {
      return [...sessions.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .flatMap(([, list]) =>
          list.flatMap((s) => {
            const place = inOrder(queueOf(tenantId, s)).indexOf(userId) + 1;
            return place
              ? [{ sessionId: s.sessionId, classId: s.classId, slot: s.slot, place }]
              : [];
          }),
        );
    },
    async fillFromWaitlist(tenantId, classId, slot, now, promotionInvoice) {
      const s = find(tenantId, classId, slot);
      const promoted: Array<{ userId: string; bookingId: string }> = [];
      while (s && !s.cancelled && s.booked < s.capacity) {
        const next = promoteFirst(tenantId, s, now, promotionInvoice);
        if (!next) break;
        s.booked += 1;
        promoted.push(next);
      }
      return promoted;
    },
    async recordLedgerEntry(tenantId, userId, entry) {
      const k = `${tenantId}#${userId}`;
      const inv = invoices.get(k)?.find((i) => i.invoiceId === entry.invoiceId);
      if (!inv) return { kind: 'not-found' };
      const entries = ledger.get(k) ?? [];
      const same = (e: LedgerEntryRecord) =>
        e.invoiceId === entry.invoiceId && e.entryId === entry.entryId;
      if (entries.some(same)) return { kind: 'replayed', invoice: structuredClone(inv) };
      const outcome = applyLedgerEntry(inv, entry.amountCents);
      if (outcome.kind === 'rejected') return outcome;
      inv.status = outcome.status;
      inv.paidCents = outcome.paidCents;
      inv.paidAt = settled(outcome.status) ? (inv.paidAt ?? entry.recordedAt) : null;
      addLedger(k, structuredClone(entry));
      if (outcome.creditCents > 0) {
        toCredit(k, {
          invoiceId: inv.invoiceId,
          entryId: `over-${entry.entryId}`,
          cents: outcome.creditCents,
          reason: 'overpayment',
          now: entry.recordedAt,
        });
      }
      return { kind: 'recorded', invoice: structuredClone(inv) };
    },
    async listPacks(tenantId) {
      return [...packs.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .map(([, p]) => structuredClone(p))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async createPack(tenantId, pack) {
      const k = `${tenantId}#${pack.packId}`;
      if (packs.has(k)) throw new Error(`Pack ${pack.packId} already exists`);
      packs.set(k, structuredClone(pack));
    },
    async updatePack(tenantId, pack) {
      const found = packs.get(`${tenantId}#${pack.packId}`);
      if (!found) return { kind: 'rejected', reason: 'not-found' };
      const { name, sessions, priceCents, validityDays, active } = pack;
      Object.assign(found, { name: { ...name }, sessions, priceCents, validityDays, active });
      return { kind: 'saved' };
    },
    async buyPack(tenantId, userId, input) {
      const k = `${tenantId}#${userId}`;
      const mine = holdings.get(k) ?? [];
      const existing = mine.find((h) => h.holdingId === input.holdingId);
      if (existing) {
        const inv = invoices.get(k)?.find((i) => i.invoiceId === existing.invoiceId);
        return {
          kind: 'replayed',
          holding: structuredClone(existing),
          reference: inv?.reference ?? '',
        };
      }
      const pack = packs.get(`${tenantId}#${input.packId}`);
      if (!pack) return { kind: 'rejected', reason: 'not-found' };
      if (!pack.active) return { kind: 'rejected', reason: 'not-on-sale' };
      const holding: PackHoldingRecord = {
        holdingId: input.holdingId,
        packId: pack.packId,
        name: { ...pack.name },
        sessionsTotal: pack.sessions,
        sessionsLeft: pack.sessions,
        invoiceId: input.invoiceId,
        boughtAt: input.now,
        expiresAt: packExpiry(input.now, pack.validityDays),
      };
      const { reference } = raise(
        tenantId,
        userId,
        {
          invoiceId: input.invoiceId,
          coachId: pack.coachId,
          referencePrefix: input.referencePrefix,
          currency: pack.currency,
          ...packInvoice(pack, input.holdingId, pack.currency, input.now),
        },
        input.now,
      );
      holdings.set(k, [...mine, holding]);
      return { kind: 'bought', holding: structuredClone(holding), reference };
    },
    async packsOf(tenantId, userId) {
      return structuredClone(holdings.get(`${tenantId}#${userId}`) ?? []).sort((a, b) =>
        b.boughtAt.localeCompare(a.boughtAt),
      );
    },
    async creditOf(tenantId, userId) {
      return structuredClone(creditFor(`${tenantId}#${userId}`));
    },
    async refundCredit(tenantId, userId, refund) {
      const credit = creditFor(`${tenantId}#${userId}`);
      if (credit.entries.some((e) => e.entryId === refund.entryId)) {
        return { kind: 'replayed', balanceCents: credit.balanceCents };
      }
      if (refund.amountCents > credit.balanceCents) {
        return { kind: 'rejected', reason: 'more-than-credit' };
      }
      credit.balanceCents -= refund.amountCents;
      credit.entries.push({
        ...refund,
        amountCents: -refund.amountCents,
        reason: 'refund',
        invoiceId: null,
      });
      return { kind: 'recorded', balanceCents: credit.balanceCents };
    },
    async settleCancelledSession(tenantId, classId, slot, now) {
      const s = find(tenantId, classId, slot);
      const cls = classes.get(key(tenantId, classId));
      if (!s || !cls) return;
      for (const booking of rosterOf(tenantId, s).values()) {
        returnToPack(tenantId, s, booking.userId);
        settle(tenantId, s, booking, now, {
          description: cancelledSessionDescription(cls, booking.startsAt),
        });
      }
    },
    async ledgerOf(tenantId, userId) {
      return structuredClone(ledger.get(`${tenantId}#${userId}`) ?? []);
    },
    async invoicesWithStatus(tenantId, statuses) {
      return [...invoices.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .flatMap(([, list]) => list.filter((i) => statuses.includes(i.status)))
        .map((i) => structuredClone(i))
        .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.invoiceId.localeCompare(b.invoiceId));
    },
    async invoicesOf(tenantId, userId) {
      return structuredClone(invoices.get(`${tenantId}#${userId}`) ?? []).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    },
    async roster(tenantId, classId, slot) {
      const s = find(tenantId, classId, slot);
      return s ? [...rosterOf(tenantId, s).values()].map((b) => structuredClone(b)) : [];
    },
    async markAttendance(tenantId, classId, slot, ticks) {
      const s = find(tenantId, classId, slot);
      return ticks.map(({ userId, attended, at }) => {
        const b = s && rosterOf(tenantId, s).get(userId);
        if (!s || !b) return { userId, outcome: 'not-booked' };
        const k = `${tenantId}#${s.sessionId}#${userId}`;
        const saved = attendanceAt.get(k);
        if (b.sessionCancelled || (saved !== undefined && saved >= at)) {
          return { userId, outcome: 'unchanged' };
        }
        attendanceAt.set(k, at);
        b.attended = attended;
        return { userId, outcome: 'saved' };
      });
    },
    async bookingsOf(tenantId, userId) {
      return [...bookings.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .flatMap(([, roster]) => {
          const b = roster.get(userId);
          return b ? [structuredClone(b)] : [];
        })
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    },
    async sessionsBetween(tenantId, from, to) {
      return [...sessions.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .flatMap(([, list]) => list.filter((s) => s.startsAt >= from && s.startsAt < to))
        .map((s) => structuredClone(s))
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    },
  };
}
