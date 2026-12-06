import { randomInt } from 'node:crypto';
import { applyLedgerEntry, type InvoiceLine, type InvoiceStatus, money } from '@racket-club/core';
import type {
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
  sourceKind: 'session' | 'term' | 'plugin';
  sourceRef: string;
}

export const toStoredLines = (lines: InvoiceLine[]): StoredLine[] =>
  lines.map((l) => ({
    description: l.description,
    amountCents: l.amount.cents,
    sourceKind: l.source.kind,
    sourceRef: l.source.ref,
  }));

export const fromStoredLines = (lines: StoredLine[], currency: string): InvoiceLine[] =>
  lines.map((l) => ({
    description: l.description,
    amount: money(l.amountCents, currency),
    source: { kind: l.sourceKind, ref: l.sourceRef },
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

/**
 * The two writes that raise an invoice inside a booking's transaction: the invoice, and the
 * claim on its reference (created on condition it doesn't exist, so references never repeat).
 *
 * Returned as `never[]`: ElectroDB's commit type carries a private symbol, so it can't be named
 * in this module's declarations, and `never[]` spreads into any transaction's list of writes.
 */
export function invoiceWrites(
  tx: TxEntities,
  input: { tenantId: string; userId: string; draft: InvoiceDraft; reference: string; now: string },
): never[] {
  const { tenantId, userId, draft, reference, now } = input;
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
        createdAt: now,
      })
      .commit(),
    tx.invoiceRef.create({ tenantId, reference, invoiceId: draft.invoiceId, userId }).commit(),
  ] as never[];
}

type InvoiceItem = NonNullable<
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

/** A resend of an entry, or another write to the invoice in between, is told apart and retried. */
const MAX_ATTEMPTS = 8;

/**
 * Record a payment or refund: the ledger entry (created on condition it doesn't exist) and the
 * invoice's new paid total and status (on condition its version is the one read) in one
 * transaction. An entry already recorded is a replay and changes nothing.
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
    const paidInFull = outcome.status === 'paid' || outcome.status === 'overpaid';
    const paidAt = paidInFull ? (inv.paidAt ?? entry.recordedAt) : undefined;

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
