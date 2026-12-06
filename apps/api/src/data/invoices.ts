import { randomInt } from 'node:crypto';
import { type InvoiceLine, type InvoiceStatus, money } from '@racket-club/core';
import type { InvoiceDraft, InvoiceRecord } from '../booking-store';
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
  createdAt: i.createdAt,
});

/** A user's invoices, newest first. */
export async function invoicesOf(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.invoice.query.byUser({ tenantId, userId }).go({ pages: 'all' });
  return res.data.map(toInvoice).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
