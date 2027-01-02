import { randomInt } from 'node:crypto';
import {
  applyLedgerEntry,
  creditToApply,
  type InvoiceLine,
  type InvoiceStatus,
  money,
  type SessionCancelBilling,
  statusFor,
} from '@racket-club/core';
import type {
  CreditEntryRecord,
  CreditRefund,
  CreditRefundResult,
  InvoiceDraft,
  InvoiceRecord,
  LedgerEntryRecord,
  LedgerResult,
} from '../booking-store';
import type { DataService } from './entities';

/** The entities a transaction's write callback is given. */
export type TxEntities = Parameters<Parameters<DataService['transaction']['write']>[0]>[0];

/** The invoice entity's line shape: integer cents, never floats. */
interface StoredLine {
  description: string;
  amountCents: number;
  sourceKind: 'session' | 'term' | 'plugin' | 'cancelled' | 'pack';
  sourceRef: string;
  sessions?: number;
}

export const toStoredLines = (lines: InvoiceLine[]): StoredLine[] =>
  lines.map((l) => ({
    description: l.description,
    amountCents: l.amount.cents,
    sourceKind: l.source.kind,
    sourceRef: l.source.ref,
    ...(l.sessions !== undefined && { sessions: l.sessions }),
  }));

export const fromStoredLines = (lines: StoredLine[], currency: string): InvoiceLine[] =>
  lines.map((l) => ({
    description: l.description,
    amount: money(l.amountCents, currency),
    source: { kind: l.sourceKind, ref: l.sourceRef },
    ...(l.sessions !== undefined && { sessions: l.sessions }),
  }));

/**
 * A fresh reference: the prefix and random digits. Four digits keep it short to type into a
 * bank transfer; each retry after a clash (the reference item already exists) is a new draw,
 * and every third clash adds a digit, so a coach with thousands of invoices still gets one.
 */
export function drawReference(prefix: string, attempt: number): string {
  const digits = 4 + Math.floor((attempt - 1) / 3);
  return `${prefix}-${String(randomInt(10 ** digits)).padStart(digits, '0')}`;
}

/** Who recorded a move of money the app made itself (credit taken or given). */
export const SYSTEM = 'system';

/** The student's credit balance, read consistently: 0 if they never had any. */
export async function creditBalance(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.credit.get({ tenantId, userId }).go({ consistent: true });
  return res.data?.balanceCents ?? 0;
}

const settled = (status: InvoiceStatus) => status === 'paid' || status === 'overpaid';

/**
 * The writes that raise an invoice inside a booking's transaction: the invoice, and the claim on
 * its reference (created on condition it doesn't exist, so references never repeat). If the
 * student has credit (`creditCents`, as read), as much as the invoice needs is taken from it in
 * the same write: a ledger entry on the invoice, one on the credit ledger, and the balance, on
 * condition it still holds that much. That makes 2 writes, or 5 with credit.
 *
 * Returned as `never[]`: ElectroDB's commit type carries a private symbol, so it can't be named
 * in this module's declarations, and `never[]` spreads into any transaction's list of writes.
 */
export function invoiceWrites(
  tx: TxEntities,
  input: {
    tenantId: string;
    userId: string;
    draft: InvoiceDraft;
    reference: string;
    now: string;
    creditCents: number;
  },
): never[] {
  const { tenantId, userId, draft, reference, now } = input;
  const taken = creditToApply(input.creditCents, draft.totalCents);
  const status = statusFor(draft.totalCents, taken);
  return [
    tx.invoice
      .create({
        tenantId,
        userId,
        invoiceId: draft.invoiceId,
        reference,
        coachId: draft.coachId,
        currency: draft.currency,
        lines: toStoredLines(draft.lines),
        totalCents: draft.totalCents,
        dueAt: draft.dueAt,
        status,
        paidCents: taken,
        ...(settled(status) && { paidAt: now }),
        createdAt: now,
      })
      .commit(),
    tx.invoiceRef.create({ tenantId, reference, invoiceId: draft.invoiceId, userId }).commit(),
    ...(taken > 0
      ? [
          tx.ledgerEntry
            .create({
              tenantId,
              userId,
              invoiceId: draft.invoiceId,
              entryId: `credit-${draft.invoiceId}`,
              amountCents: taken,
              method: 'credit',
              recordedBy: SYSTEM,
              recordedAt: now,
            })
            .commit(),
          tx.creditEntry
            .create({
              tenantId,
              userId,
              entryId: `invoice-${draft.invoiceId}`,
              amountCents: -taken,
              reason: 'booking',
              invoiceId: draft.invoiceId,
              recordedBy: SYSTEM,
              recordedAt: now,
            })
            .commit(),
          tx.credit
            .patch({ tenantId, userId })
            .subtract({ balanceCents: taken })
            .where((a, op) => op.gte(a.balanceCents, taken))
            .commit(),
        ]
      : []),
  ] as never[];
}

/**
 * The writes that move money off an invoice onto the student's credit: a ledger entry taking it
 * off the invoice, one on the credit ledger (both keyed by `entryId`, so a repeat fails rather
 * than credit twice) and the balance. 3 writes.
 */
function creditWrites(
  tx: TxEntities,
  input: {
    tenantId: string;
    userId: string;
    invoiceId: string;
    entryId: string;
    cents: number;
    reason: 'cancellation' | 'overpayment';
    now: string;
  },
): never[] {
  const { tenantId, userId, invoiceId, entryId, cents, reason, now } = input;
  return [
    tx.ledgerEntry
      .create({
        tenantId,
        userId,
        invoiceId,
        entryId,
        amountCents: -cents,
        method: 'credit',
        recordedBy: SYSTEM,
        recordedAt: now,
      })
      .commit(),
    tx.creditEntry
      .create({
        tenantId,
        userId,
        entryId,
        amountCents: cents,
        reason,
        invoiceId,
        recordedBy: SYSTEM,
        recordedAt: now,
      })
      .commit(),
    tx.credit.upsert({ tenantId, userId }).add({ balanceCents: cents }).commit(),
  ] as never[];
}

/**
 * The writes that take a cancelled session off its invoice (core cancelSessionLine): the invoice
 * on condition its version is the one read, and, for money paid for it, a ledger entry moving it
 * off the invoice, one on the credit ledger and the balance. Entry ids come from the booking, so
 * settling the same cancellation twice can't credit it twice. 1 write, or 4 with credit.
 */
export function cancellationWrites(
  tx: TxEntities,
  input: {
    tenantId: string;
    userId: string;
    invoice: InvoiceItem;
    billing: Extract<SessionCancelBilling, { kind: 'changed' }>;
    bookingId: string;
    now: string;
  },
): never[] {
  const { tenantId, userId, invoice, billing, bookingId, now } = input;
  const keys = { tenantId, userId, invoiceId: invoice.invoiceId };
  const patch = tx.invoice
    .patch(keys)
    // dueAt goes with status: together they make the byStatus index key.
    .set({
      lines: toStoredLines(billing.lines),
      totalCents: billing.totalCents,
      status: billing.status,
      dueAt: invoice.dueAt,
      paidCents: billing.paidCents,
      ...(settled(billing.status) && { paidAt: invoice.paidAt ?? now }),
    });
  const credit = billing.creditCents;
  return [
    (settled(billing.status) ? patch : patch.remove(['paidAt']))
      .add({ version: 1 })
      .where((a, op) => op.eq(a.version, invoice.version))
      .commit(),
    ...(credit > 0
      ? creditWrites(tx, {
          tenantId,
          userId,
          invoiceId: invoice.invoiceId,
          entryId: `cancel-${bookingId}`,
          cents: credit,
          reason: 'cancellation',
          now,
        })
      : []),
  ] as never[];
}

export type InvoiceItem = NonNullable<
  Awaited<ReturnType<ReturnType<DataService['entities']['invoice']['get']>['go']>>['data']
>;

export const toInvoice = (i: InvoiceItem): InvoiceRecord => ({
  invoiceId: i.invoiceId,
  reference: i.reference,
  userId: i.userId,
  coachId: i.coachId,
  currency: i.currency,
  lines: fromStoredLines(i.lines, i.currency),
  totalCents: i.totalCents,
  dueAt: i.dueAt,
  status: i.status as InvoiceStatus,
  // Invoices raised before the ledger existed have no paidCents yet.
  paidCents: i.paidCents ?? 0,
  paidAt: i.paidAt ?? null,
  createdAt: i.createdAt,
});

/** A user's invoices, newest first. */
export async function invoicesOf(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.invoice.query.byUser({ tenantId, userId }).go({ pages: 'all' });
  return res.data.map(toInvoice).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Invoices across students by status (gsi2: `STATUS#<status>` / `DUE#<dueAt>#…`), soonest due first. */
export async function invoicesWithStatus(
  data: DataService,
  tenantId: string,
  statuses: InvoiceStatus[],
) {
  const found = await Promise.all(
    statuses.map((status) =>
      data.entities.invoice.query.byStatus({ tenantId, status }).go({ pages: 'all' }),
    ),
  );
  return found
    .flatMap((r) => r.data.map(toInvoice))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.invoiceId.localeCompare(b.invoiceId));
}

/** A resend of an entry, or another write to the invoice in between, is told apart and retried. */
const MAX_ATTEMPTS = 8;

/**
 * Record a payment or refund: the ledger entry (created on condition it doesn't exist) and the
 * invoice's new paid total and status (on condition its version is the one read) in one
 * transaction. An entry already recorded is a replay and changes nothing. A payment beyond the
 * total moves the excess to the student's credit in the same write.
 */
export async function recordLedgerEntry(
  data: DataService,
  tenantId: string,
  userId: string,
  entry: LedgerEntryRecord,
): Promise<LedgerResult> {
  const { invoiceId, entryId } = entry;
  const keys = { tenantId, userId, invoiceId };
  for (let attempt = 1; ; attempt++) {
    const [current, existing] = await Promise.all([
      data.entities.invoice.get(keys).go({ consistent: true }),
      data.entities.ledgerEntry.get({ ...keys, entryId }).go({ consistent: true }),
    ]);
    const inv = current.data;
    if (!inv) return { kind: 'not-found' };
    if (existing.data) return { kind: 'replayed', invoice: toInvoice(inv) };

    const outcome = applyLedgerEntry(
      {
        status: inv.status as InvoiceStatus,
        totalCents: inv.totalCents,
        paidCents: inv.paidCents ?? 0,
      },
      entry.amountCents,
    );
    if (outcome.kind === 'rejected') return outcome;
    const paidAt = settled(outcome.status) ? (inv.paidAt ?? entry.recordedAt) : undefined;

    const { canceled } = await data.transaction
      .write((tx) => [
        tx.ledgerEntry
          .create({ tenantId, userId, ...entry, note: entry.note ?? undefined })
          .commit(),
        (paidAt
          ? tx.invoice
              .patch(keys)
              // dueAt goes with status: together they make the byStatus index key.
              .set({
                status: outcome.status,
                dueAt: inv.dueAt,
                paidCents: outcome.paidCents,
                paidAt,
              })
              .add({ version: 1 })
              .where((a, op) => op.eq(a.version, inv.version))
          : tx.invoice
              .patch(keys)
              .set({ status: outcome.status, dueAt: inv.dueAt, paidCents: outcome.paidCents })
              .remove(['paidAt'])
              .add({ version: 1 })
              .where((a, op) => op.eq(a.version, inv.version))
        ).commit(),
        ...(outcome.creditCents > 0
          ? creditWrites(tx, {
              tenantId,
              userId,
              invoiceId,
              entryId: `over-${entryId}`,
              cents: outcome.creditCents,
              reason: 'overpayment',
              now: entry.recordedAt,
            })
          : []),
      ])
      .go();
    if (!canceled) {
      return {
        kind: 'recorded',
        invoice: toInvoice({
          ...inv,
          status: outcome.status,
          paidCents: outcome.paidCents,
          paidAt,
          version: inv.version + 1,
        }),
      };
    }
    // The entry appeared (a resend racing this one) or the invoice changed: read again.
    if (attempt >= MAX_ATTEMPTS) throw new Error(`Recording ${entryId} kept conflicting`);
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

/** A user's payments and refunds, oldest first. */
export async function ledgerOf(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.ledgerEntry.query
    .byUser({ tenantId, userId })
    .go({ pages: 'all' });
  return res.data
    .map(
      (e): LedgerEntryRecord => ({
        invoiceId: e.invoiceId,
        entryId: e.entryId,
        amountCents: e.amountCents,
        method: e.method,
        note: e.note ?? null,
        recordedBy: e.recordedBy,
        recordedAt: e.recordedAt,
      }),
    )
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
}

/** The student's credit and every change to it, oldest first. */
export async function creditOf(data: DataService, tenantId: string, userId: string) {
  const [balanceCents, res] = await Promise.all([
    creditBalance(data, tenantId, userId),
    data.entities.creditEntry.query.byUser({ tenantId, userId }).go({ pages: 'all' }),
  ]);
  const entries = res.data
    .map(
      (e): CreditEntryRecord => ({
        entryId: e.entryId,
        amountCents: e.amountCents,
        reason: e.reason,
        invoiceId: e.invoiceId ?? null,
        method: e.method ?? null,
        note: e.note ?? null,
        recordedBy: e.recordedBy,
        recordedAt: e.recordedAt,
      }),
    )
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  return { balanceCents, entries };
}

/**
 * Pay credit back to the student: a credit ledger entry (created on condition it doesn't exist,
 * so a resend is a replay) and the balance, on condition it holds that much.
 */
export async function refundCredit(
  data: DataService,
  tenantId: string,
  userId: string,
  refund: CreditRefund,
): Promise<CreditRefundResult> {
  const { entryId } = refund;
  for (let attempt = 1; ; attempt++) {
    const [balanceCents, existing] = await Promise.all([
      creditBalance(data, tenantId, userId),
      data.entities.creditEntry.get({ tenantId, userId, entryId }).go({ consistent: true }),
    ]);
    if (existing.data) return { kind: 'replayed', balanceCents };
    if (refund.amountCents > balanceCents) return { kind: 'rejected', reason: 'more-than-credit' };
    const { canceled } = await data.transaction
      .write((tx) => [
        tx.creditEntry
          .create({
            tenantId,
            userId,
            entryId,
            amountCents: -refund.amountCents,
            reason: 'refund',
            method: refund.method,
            note: refund.note ?? undefined,
            recordedBy: refund.recordedBy,
            recordedAt: refund.recordedAt,
          })
          .commit(),
        tx.credit
          .patch({ tenantId, userId })
          .subtract({ balanceCents: refund.amountCents })
          .where((a, op) => op.gte(a.balanceCents, refund.amountCents))
          .commit(),
      ])
      .go();
    if (!canceled) return { kind: 'recorded', balanceCents: balanceCents - refund.amountCents };
    // A resend raced this one, or a booking took some of the credit: read again.
    if (attempt >= MAX_ATTEMPTS) throw new Error(`Refunding credit ${entryId} kept conflicting`);
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}
