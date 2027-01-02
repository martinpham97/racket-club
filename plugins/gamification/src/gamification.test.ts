import { PluginRegistry } from '@racket-club/plugin-sdk';
import {
  createTestContext,
  makeEvent,
  memoryIdempotencyStore,
  memoryPluginStore,
} from '@racket-club/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import plugin, {
  ANCHORS,
  award,
  balanceOf,
  entriesOf,
  inventoryOf,
  isSpecies,
  type LedgerEntry,
  levelForXp,
  purchase,
  type ShopItem,
  SPECIES,
  xpForLevel,
} from './index';

const entry = (id: string, xp: number, coins: number, userId = 'u1'): LedgerEntry => ({
  id,
  userId,
  xp,
  coins,
  reason: 'test',
  at: '2026-12-01T00:00:00Z',
});

const hat: ShopItem = {
  id: 'cap-red',
  name: { en: 'Red cap', vi: 'Mũ đỏ' },
  slot: 'headwear',
  priceCoins: 30,
  minLevel: 1,
};

describe('levels', () => {
  it('follows 50 x n^2', () => {
    expect(levelForXp(0)).toBe(0);
    expect(levelForXp(49)).toBe(0);
    expect(levelForXp(50)).toBe(1);
    expect(levelForXp(199)).toBe(1);
    expect(levelForXp(200)).toBe(2);
    expect(xpForLevel(3)).toBe(450);
  });
});

describe('ledger', () => {
  it('never awards the same event twice', async () => {
    const store = memoryPluginStore();
    expect(await award(store, entry('e1#attend', 10, 5))).toBe(true);
    expect(await award(store, entry('e1#attend', 10, 5))).toBe(false);
    expect(await balanceOf(store, 'u1')).toEqual({ xp: 10, coins: 5, level: 0 });
    expect(await entriesOf(store, 'u1')).toEqual([entry('e1#attend', 10, 5)]);
  });

  it('lands all of 20 parallel awards for one student', async () => {
    const store = memoryPluginStore();
    const added = await Promise.all(
      Array.from({ length: 20 }, (_, i) => award(store, entry(`e${i}#attend`, 10, 5))),
    );
    expect(added.every(Boolean)).toBe(true);
    expect(await balanceOf(store, 'u1')).toEqual({ xp: 200, coins: 100, level: 2 });
    expect(await entriesOf(store, 'u1')).toHaveLength(20);
  });

  it("keeps each student's ledger apart", async () => {
    const store = memoryPluginStore();
    await award(store, entry('e1#attend', 10, 5, 'u1'));
    await award(store, entry('e1#attend', 10, 5, 'u10'));
    expect(await entriesOf(store, 'u1')).toHaveLength(1);
    expect((await balanceOf(store, 'u10')).xp).toBe(10);
  });
});

describe('shop', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const richStore = async () => {
    const store = memoryPluginStore();
    await award(store, entry('a', 60, 100));
    return store;
  };

  it('buys an item and deducts coins', async () => {
    const store = await richStore();
    expect(await purchase(store, hat, 'u1', now)).toEqual({ kind: 'bought' });
    expect((await balanceOf(store, 'u1')).coins).toBe(70);
    expect(await inventoryOf(store, 'u1')).toEqual(['cap-red']);
    expect(await purchase(store, hat, 'u1', now)).toEqual({ kind: 'rejected', reason: 'owned' });
    expect((await balanceOf(store, 'u1')).coins).toBe(70);
  });

  it('refuses a purchase that would take coins below zero, and records nothing', async () => {
    const store = memoryPluginStore();
    await award(store, entry('a', 60, 29));
    expect(await purchase(store, hat, 'u1', now)).toEqual({
      kind: 'rejected',
      reason: 'not-enough-coins',
    });
    expect(await balanceOf(store, 'u1')).toMatchObject({ coins: 29 });
    expect(await inventoryOf(store, 'u1')).toEqual([]);
  });

  it('lets only as many racing purchases through as the coins pay for', async () => {
    const store = memoryPluginStore();
    await award(store, entry('a', 60, 70)); // two 30-coin items, not three
    const items = ['a', 'b', 'c'].map((id) => ({ ...hat, id }));
    const results = await Promise.all(items.map((item) => purchase(store, item, 'u1', now)));
    expect(results.filter((r) => r.kind === 'bought')).toHaveLength(2);
    expect((await balanceOf(store, 'u1')).coins).toBe(10);
  });

  it.each([
    [10, hat, 'level-too-low'],
    [60, { ...hat, stock: 0 }, 'sold-out'],
    [60, { ...hat, availableUntil: '2026-11-01T00:00:00Z' }, 'not-available'],
    [60, { ...hat, availableFrom: '2027-01-01T00:00:00Z' }, 'not-available'],
  ] as const)('refuses purchase %#', async (xp, item, reason) => {
    const store = memoryPluginStore();
    await award(store, entry('a', xp, 100));
    expect(await purchase(store, item, 'u1', now)).toEqual({ kind: 'rejected', reason });
  });
});

describe('avatar spec', () => {
  it('starts with chicken, cat and dog, each with anchors inside the 32px frame', () => {
    expect([...SPECIES]).toEqual(['chicken', 'cat', 'dog']);
    for (const s of SPECIES) {
      for (const [x, y] of Object.values(ANCHORS[s])) {
        expect(x >= 0 && x < 32 && y >= 0 && y < 32).toBe(true);
      }
    }
    expect(isSpecies('dog')).toBe(true);
    expect(isSpecies('dragon')).toBe(false);
  });
});

describe('gamification hooks', () => {
  it('awards attendance, levels up and notifies once', async () => {
    const ctx = createTestContext(plugin);
    await award(ctx.store, entry('old', 45, 0));
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    const idem = memoryIdempotencyStore();
    const evt = makeEvent('session.attended', { sessionId: 's1', userId: 'u1' }, 'att-1');

    await reg.dispatch(evt, () => ctx, idem);
    await reg.dispatch(evt, () => ctx, idem);

    expect(await balanceOf(ctx.store, 'u1')).toEqual({ xp: 55, coins: 5, level: 1 });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]?.message).toMatchObject({
      type: 'gamification.level_up',
      title: { key: 'levelUp.title', values: { level: 1 } },
      body: { key: 'levelUp.body' },
    });
    expect(ctx.emitted).toEqual([
      { name: 'gamification.level_up', payload: { userId: 'u1', level: 1 } },
    ]);
  });

  it('awards XP for booking a session, once per booking', async () => {
    const ctx = createTestContext(plugin);
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    const idem = memoryIdempotencyStore();
    const booked = makeEvent('booking.created', { bookingId: 'b1', sessionId: 's1', userId: 'u1' });

    await reg.dispatch(booked, () => ctx, idem);
    await reg.dispatch(booked, () => ctx, idem);

    expect((await entriesOf(ctx.store, 'u1')).map((e) => e.reason)).toEqual(['book']);
    expect(await balanceOf(ctx.store, 'u1')).toEqual({ xp: 2, coins: 0, level: 0 });
  });

  it('lets the coach turn the booking reward off', async () => {
    const ctx = createTestContext(plugin, { settings: { bookSession: { xp: 0, coins: 0 } } });
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    await reg.dispatch(
      makeEvent('booking.created', { bookingId: 'b1', sessionId: 's1', userId: 'u1' }),
      () => ctx,
      memoryIdempotencyStore(),
    );
    expect(await entriesOf(ctx.store, 'u1')).toEqual([]);
  });

  it('awards coins for events from the stringing plugin', async () => {
    const ctx = createTestContext(plugin);
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    await reg.dispatch(
      makeEvent('stringing.order.created', { orderId: 'o1', userId: 'u1' }),
      () => ctx,
      memoryIdempotencyStore(),
    );
    expect((await balanceOf(ctx.store, 'u1')).coins).toBe(5);
  });

  it('only rewards on-time payments', async () => {
    const ctx = createTestContext(plugin);
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    const late = makeEvent('payment.marked_paid', {
      invoiceId: 'i',
      userId: 'u1',
      amountCents: 1,
      onTime: false,
    });
    await reg.dispatch(late, () => ctx, memoryIdempotencyStore());
    expect(await entriesOf(ctx.store, 'u1')).toEqual([]);
  });

  it('announces a level reached by parallel awards once', async () => {
    const ctx = createTestContext(plugin);
    await award(ctx.store, entry('old', 45, 0));
    const reg = new PluginRegistry([plugin], '0.1.0');
    reg.activate('gamification');
    const idem = memoryIdempotencyStore();
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        reg.dispatch(
          makeEvent('session.attended', { sessionId: id, userId: 'u1' }),
          () => ctx,
          idem,
        ),
      ),
    );
    expect((await balanceOf(ctx.store, 'u1')).level).toBe(1);
    expect(ctx.sent).toHaveLength(1);
  });
});
