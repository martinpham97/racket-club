import type { InvoiceLine } from './invoice';
import { money } from './money';

/**
 * A class pack the coach sells: a number of sessions, used on any class priced per session,
 * within `validityDays` of being bought. Students pay its invoice before they can use it.
 */
export interface PackForm {
  name: { en: string; vi: string | null };
  sessions: number;
  priceCents: number;
  validityDays: number;
  /** Still on sale; a pack taken off sale stays with the students who bought it. */
  active: boolean;
}

export type PackFormResult =
  | { kind: 'valid'; value: PackForm }
  | { kind: 'invalid'; fields: string[] };

const MAX_SESSIONS = 100;
const MAX_VALIDITY_DAYS = 730;
const MAX_PRICE_CENTS = 10_000_000;

const int = (v: unknown, min: number, max: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function parsePackForm(input: unknown): PackFormResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const name = (i.name ?? {}) as Record<string, unknown>;
  const en = typeof name.en === 'string' ? name.en.trim() : '';
  const vi = typeof name.vi === 'string' ? name.vi.trim() : '';
  const fields: string[] = [];
  if (!en || en.length > 60) fields.push('name.en');
  if (vi.length > 60 || (name.vi != null && typeof name.vi !== 'string')) fields.push('name.vi');
  if (!int(i.sessions, 1, MAX_SESSIONS)) fields.push('sessions');
  if (!int(i.priceCents, 1, MAX_PRICE_CENTS)) fields.push('priceCents');
  if (!int(i.validityDays, 1, MAX_VALIDITY_DAYS)) fields.push('validityDays');
  if (i.active !== undefined && typeof i.active !== 'boolean') fields.push('active');
  if (fields.length) return { kind: 'invalid', fields };
  return {
    kind: 'valid',
    value: {
      name: { en, vi: vi || null },
      sessions: i.sessions as number,
      priceCents: i.priceCents as number,
      validityDays: i.validityDays as number,
      active: i.active !== false,
    },
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A pack lasts `validityDays` from when it was bought; unused sessions lapse then. */
export function packExpiry(boughtAt: string, validityDays: number): string {
  return new Date(Date.parse(boughtAt) + validityDays * DAY_MS).toISOString();
}

/** Students have a week to pay for a pack; it can't be used until they have. */
export const PACK_PAYMENT_DAYS = 7;

/** The invoice buying a pack raises: one line, whose source is the student's pack. */
export function packInvoice(
  pack: { name: { en: string }; sessions: number; priceCents: number },
  holdingId: string,
  currency: string,
  boughtAt: string,
): { lines: InvoiceLine[]; totalCents: number; dueAt: string } {
  return {
    lines: [
      {
        description: `${pack.name.en}, ${pack.sessions} sessions`,
        amount: money(pack.priceCents, currency),
        source: { kind: 'pack', ref: holdingId },
      },
    ],
    totalCents: pack.priceCents,
    dueAt: packExpiry(boughtAt, PACK_PAYMENT_DAYS),
  };
}

export type PackState = 'awaiting-payment' | 'active' | 'used' | 'expired';

/**
 * Where a student's pack stands: usable only once its invoice is paid, with sessions left,
 * before it expires. Expired wins over the rest: nothing can be done with it any more.
 */
export function packState(
  holding: { sessionsLeft: number; expiresAt: string },
  invoicePaid: boolean,
  now: Date,
): PackState {
  if (now.getTime() >= Date.parse(holding.expiresAt)) return 'expired';
  if (holding.sessionsLeft <= 0) return 'used';
  return invoicePaid ? 'active' : 'awaiting-payment';
}
