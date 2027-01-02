import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PackRecord } from '../booking-store';
import { localNames } from '../local-aws';
import { dynamoBookingStore } from './booking-store';
import { createDb } from './client';

const { data } = createDb(localNames.table);
const store = dynamoBookingStore(data);
const now = '2026-12-01T00:00:00.000Z';

async function withPack(overrides: Partial<PackRecord> = {}) {
  const tenantId = `test-${randomUUID()}`;
  const pack: PackRecord = {
    packId: randomUUID(),
    coachId: 'coach',
    name: { en: 'Ten pack', vi: 'Gói 10 buổi' },
    sessions: 10,
    priceCents: 20000,
    currency: 'AUD',
    validityDays: 180,
    active: true,
    createdAt: now,
    ...overrides,
  };
  await store.createPack(tenantId, pack);
  const buy = (userId: string, holdingId: string = randomUUID()) =>
    store.buyPack(tenantId, userId, {
      packId: pack.packId,
      holdingId,
      invoiceId: randomUUID(),
      referencePrefix: 'RC',
      now,
    });
  return { tenantId, pack, buy };
}

describe('class packs', () => {
  it('lists packs and changes one for later buyers only', async () => {
    const p = await withPack();
    await p.buy('linh');
    const { packId } = p.pack;
    const changed = { ...p.pack, name: { en: 'Ten pack', vi: null }, sessions: 12, active: false };
    expect(await store.updatePack(p.tenantId, changed)).toEqual({ kind: 'saved' });
    expect(await store.listPacks(p.tenantId)).toMatchObject([
      { packId, sessions: 12, active: false, name: { vi: null } },
    ]);
    expect(await store.packsOf(p.tenantId, 'linh')).toMatchObject([
      { sessionsTotal: 10, sessionsLeft: 10, name: { vi: 'Gói 10 buổi' } },
    ]);
    expect(await store.updatePack(p.tenantId, { ...changed, packId: 'nope' })).toEqual({
      kind: 'rejected',
      reason: 'not-found',
    });
    expect(await p.buy('sam')).toEqual({ kind: 'rejected', reason: 'not-on-sale' });
  });

  it('buys one pack and one invoice however often the tap is sent at once', async () => {
    const p = await withPack();
    const results = await Promise.all([1, 2, 3].map(() => p.buy('linh', 'holding-0001')));
    expect(results.map((r) => r.kind).sort()).toEqual(['bought', 'replayed', 'replayed']);
    const [mine] = await store.packsOf(p.tenantId, 'linh');
    expect(mine).toMatchObject({ expiresAt: '2027-05-30T00:00:00.000Z', sessionsLeft: 10 });
    const invoices = await store.invoicesOf(p.tenantId, 'linh');
    expect(invoices).toMatchObject([
      {
        invoiceId: mine?.invoiceId,
        totalCents: 20000,
        dueAt: '2026-12-08T00:00:00.000Z',
        lines: [{ source: { kind: 'pack', ref: 'holding-0001' } }],
      },
    ]);
    const references = results.map((r) => (r.kind === 'rejected' ? '' : r.reference));
    expect(new Set(references)).toEqual(new Set([invoices[0]?.reference]));
  });

  it('pays for a pack from credit first', async () => {
    const p = await withPack();
    await data.entities.credit
      .put({ tenantId: p.tenantId, userId: 'linh', balanceCents: 5000 })
      .go();
    await p.buy('linh');
    expect((await store.invoicesOf(p.tenantId, 'linh'))[0]).toMatchObject({
      status: 'part_paid',
      paidCents: 5000,
    });
    expect((await store.creditOf(p.tenantId, 'linh')).balanceCents).toBe(0);
  });
});
