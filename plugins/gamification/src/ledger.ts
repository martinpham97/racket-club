import type { PluginStore, StoreWrite } from '@racket-club/plugin-sdk';
import type { Slot } from './avatar';

/**
 * XP and coins are an append-only ledger: one record per entry, keyed by the source event id,
 * so a retried event never pays twice. Each entry and its change to the student's `xp#` and
 * `coins#` counters land in one transaction, so concurrent awards never lose each other.
 */
export interface LedgerEntry {
  id: string; // `${sourceEventId}#${reason}` keeps awards idempotent
  userId: string;
  xp: number;
  coins: number;
  reason: string;
  at: string;
}

export interface Balance {
  xp: number;
  coins: number;
  level: number;
}

export interface EarningRules {
  bookSession: { xp: number; coins: number };
  attend: { xp: number; coins: number };
  streak4Weeks: { xp: number; coins: number };
  payOnTime: { xp: number; coins: number };
  referral: { xp: number; coins: number };
  stringingOrder: { xp: number; coins: number };
  /** Level n needs levelFactor * n^2 XP */
  levelFactor: number;
}

export const DEFAULT_RULES: EarningRules = {
  bookSession: { xp: 2, coins: 0 },
  attend: { xp: 10, coins: 5 },
  streak4Weeks: { xp: 25, coins: 15 },
  payOnTime: { xp: 5, coins: 5 },
  referral: { xp: 20, coins: 20 },
  stringingOrder: { xp: 0, coins: 5 },
  levelFactor: 50,
};

export function levelForXp(xp: number, factor = DEFAULT_RULES.levelFactor): number {
  // Level 0 at 0 XP; level n reached at factor * n^2
  return Math.floor(Math.sqrt(Math.max(0, xp) / factor));
}

export function xpForLevel(level: number, factor = DEFAULT_RULES.levelFactor): number {
  return factor * level * level;
}

export const ledgerKeys = {
  entry: (userId: string, entryId: string) => `ledger#${userId}#${entryId}`,
  entries: (userId: string) => `ledger#${userId}#`,
  xp: (userId: string) => `xp#${userId}`,
  coins: (userId: string) => `coins#${userId}`,
  levelUp: (userId: string, level: number) => `level-up#${userId}#${level}`,
};

/** Record an entry unless one with the same id exists. Returns whether it was added. */
export async function award(store: PluginStore, entry: LedgerEntry): Promise<boolean> {
  const writes: StoreWrite[] = [
    { kind: 'put', key: ledgerKeys.entry(entry.userId, entry.id), value: entry, ifNotExists: true },
  ];
  if (entry.xp) writes.push({ kind: 'add', key: ledgerKeys.xp(entry.userId), by: entry.xp });
  if (entry.coins) {
    writes.push({ kind: 'add', key: ledgerKeys.coins(entry.userId), by: entry.coins });
  }
  return (await store.transact(writes)).kind === 'committed';
}

export async function balanceOf(
  store: PluginStore,
  userId: string,
  factor = DEFAULT_RULES.levelFactor,
): Promise<Balance> {
  const [xp, coins] = await Promise.all([
    store.get<number>(ledgerKeys.xp(userId)),
    store.get<number>(ledgerKeys.coins(userId)),
  ]);
  return { xp: xp ?? 0, coins: coins ?? 0, level: levelForXp(xp ?? 0, factor) };
}

/** A student's ledger, oldest entry id first. */
export async function entriesOf(store: PluginStore, userId: string): Promise<LedgerEntry[]> {
  return (await store.query<LedgerEntry>(ledgerKeys.entries(userId))).map((r) => r.value);
}

/** The shop items a student owns: one purchase entry each. */
export async function inventoryOf(store: PluginStore, userId: string): Promise<string[]> {
  const bought = await store.query<LedgerEntry>(ledgerKeys.entry(userId, 'purchase#'));
  return bought.map((r) => r.key.slice(ledgerKeys.entry(userId, 'purchase#').length));
}

export interface ShopItem {
  id: string;
  name: { en: string; vi: string };
  slot: Slot;
  priceCoins: number;
  minLevel: number;
  /** Optional sale window, ISO strings */
  availableFrom?: string;
  availableUntil?: string;
  stock?: number;
}

export type PurchaseResult =
  | { kind: 'bought' }
  | {
      kind: 'rejected';
      reason: 'owned' | 'level-too-low' | 'not-enough-coins' | 'not-available' | 'sold-out';
    };

/**
 * Buy an item: the purchase entry and the coin deduction land together, and the deduction
 * can't take coins below zero, however many purchases race.
 */
export async function purchase(
  store: PluginStore,
  item: ShopItem,
  userId: string,
  now: Date,
  factor = DEFAULT_RULES.levelFactor,
): Promise<PurchaseResult> {
  if (item.stock !== undefined && item.stock <= 0) return { kind: 'rejected', reason: 'sold-out' };
  const t = now.getTime();
  if (
    (item.availableFrom && t < Date.parse(item.availableFrom)) ||
    (item.availableUntil && t > Date.parse(item.availableUntil))
  ) {
    return { kind: 'rejected', reason: 'not-available' };
  }
  // XP only grows, so a level read before the transaction can't go stale in the student's favour.
  if ((await balanceOf(store, userId, factor)).level < item.minLevel) {
    return { kind: 'rejected', reason: 'level-too-low' };
  }
  const entry: LedgerEntry = {
    id: `purchase#${item.id}`,
    userId,
    xp: 0,
    coins: -item.priceCoins,
    reason: `shop:${item.id}`,
    at: now.toISOString(),
  };
  const result = await store.transact([
    { kind: 'put', key: ledgerKeys.entry(userId, entry.id), value: entry, ifNotExists: true },
    { kind: 'add', key: ledgerKeys.coins(userId), by: -item.priceCoins, min: 0 },
  ]);
  if (result.kind === 'committed') return { kind: 'bought' };
  return { kind: 'rejected', reason: result.index === 0 ? 'owned' : 'not-enough-coins' };
}
