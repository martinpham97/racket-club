import { packExpiry, packInvoice } from '@racket-club/core';
import type { BuyPackResult, InvoiceDraft, PackHoldingRecord, PackRecord } from '../booking-store';
import type { DataService } from './entities';
import { creditBalance, drawReference, invoiceWrites } from './invoices';

type PackItem = NonNullable<
  Awaited<ReturnType<ReturnType<DataService['entities']['pack']['get']>['go']>>['data']
>;
type HoldingItem = NonNullable<
  Awaited<ReturnType<ReturnType<DataService['entities']['packHolding']['get']>['go']>>['data']
>;

const toPack = (p: PackItem): PackRecord => ({
  packId: p.packId,
  coachId: p.coachId,
  name: { en: p.name, vi: p.nameVi ?? null },
  sessions: p.sessions,
  priceCents: p.priceCents,
  currency: p.currency,
  validityDays: p.validityDays,
  active: p.active,
  createdAt: p.createdAt,
});

const toHolding = (h: HoldingItem): PackHoldingRecord => ({
  holdingId: h.holdingId,
  packId: h.packId,
  name: { en: h.name, vi: h.nameVi ?? null },
  sessionsTotal: h.sessionsTotal,
  sessionsLeft: h.sessionsLeft,
  invoiceId: h.invoiceId,
  boughtAt: h.boughtAt,
  expiresAt: h.expiresAt,
});

export async function listPacks(data: DataService, tenantId: string) {
  const res = await data.entities.pack.query.byTenant({ tenantId }).go({ pages: 'all' });
  return res.data.map(toPack).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function createPack(data: DataService, tenantId: string, pack: PackRecord) {
  const { name, ...rest } = pack;
  await data.entities.pack
    .create({ tenantId, ...rest, name: name.en, ...(name.vi && { nameVi: name.vi }) })
    .go();
}

export async function updatePack(
  data: DataService,
  tenantId: string,
  pack: Omit<PackRecord, 'coachId' | 'currency' | 'createdAt'>,
) {
  const { packId, name, sessions, priceCents, validityDays, active } = pack;
  try {
    const update = data.entities.pack.patch({ tenantId, packId }).set({
      name: name.en,
      ...(name.vi && { nameVi: name.vi }),
      sessions,
      priceCents,
      validityDays,
      active,
    });
    await (name.vi ? update : update.remove(['nameVi'])).go();
    return { kind: 'saved' } as const;
  } catch (err) {
    if (/ConditionalCheckFailed|conditional request failed/i.test(String(err))) {
      return { kind: 'rejected', reason: 'not-found' } as const;
    }
    throw err;
  }
}

/** A reference clash draws again; the credit taken may change under us too. */
const MAX_ATTEMPTS = 8;

/**
 * Buy a pack: the student's pack, created on condition it doesn't exist (so a resend buys one),
 * and its invoice, in one transaction. The pack is what it was when bought: its sessions, and an
 * expiry counted from now.
 */
export async function buyPack(
  data: DataService,
  tenantId: string,
  userId: string,
  input: {
    packId: string;
    holdingId: string;
    invoiceId: string;
    referencePrefix: string;
    now: string;
  },
): Promise<BuyPackResult> {
  const { packId, holdingId, now } = input;
  for (let attempt = 1; ; attempt++) {
    const existing = await bought(data, tenantId, userId, holdingId);
    if (existing) return { kind: 'replayed', ...existing };
    const found = (await data.entities.pack.get({ tenantId, packId }).go({ consistent: true }))
      .data;
    if (!found) return { kind: 'rejected', reason: 'not-found' };
    if (!found.active) return { kind: 'rejected', reason: 'not-on-sale' };
    const inv = packInvoice(
      { name: { en: found.name }, sessions: found.sessions, priceCents: found.priceCents },
      holdingId,
      found.currency,
      now,
    );
    const draft: InvoiceDraft = {
      invoiceId: input.invoiceId,
      coachId: found.coachId,
      referencePrefix: input.referencePrefix,
      currency: found.currency,
      ...inv,
    };
    const reference = drawReference(draft.referencePrefix, attempt);
    const creditCents = await creditBalance(data, tenantId, userId);
    const holding = {
      tenantId,
      userId,
      holdingId,
      packId,
      name: found.name,
      ...(found.nameVi && { nameVi: found.nameVi }),
      sessionsTotal: found.sessions,
      sessionsLeft: found.sessions,
      invoiceId: draft.invoiceId,
      boughtAt: now,
      expiresAt: packExpiry(now, found.validityDays),
    };
    const { canceled } = await data.transaction
      .write((tx) => [
        tx.packHolding.create(holding).commit(),
        ...invoiceWrites(tx, { tenantId, userId, draft, reference, now, creditCents }),
      ])
      .go();
    if (!canceled) return { kind: 'bought', holding: toHolding(holding), reference };
    // A resend won, the reference was taken, or credit was used: read again.
    if (attempt >= MAX_ATTEMPTS) throw new Error(`Buying pack ${holdingId} kept conflicting`);
    await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
  }
}

async function bought(data: DataService, tenantId: string, userId: string, holdingId: string) {
  const h = (
    await data.entities.packHolding.get({ tenantId, userId, holdingId }).go({ consistent: true })
  ).data;
  if (!h) return null;
  const inv = (
    await data.entities.invoice
      .get({ tenantId, userId, invoiceId: h.invoiceId })
      .go({ consistent: true })
  ).data;
  return { holding: toHolding(h), reference: inv?.reference ?? '' };
}

/** The packs a student bought, newest first. */
export async function packsOf(data: DataService, tenantId: string, userId: string) {
  const res = await data.entities.packHolding.query
    .byUser({ tenantId, userId })
    .go({ pages: 'all' });
  return res.data.map(toHolding).sort((a, b) => b.boughtAt.localeCompare(a.boughtAt));
}
