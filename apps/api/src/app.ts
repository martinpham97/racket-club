import { randomUUID } from 'node:crypto';
import {
  applyBookingRules,
  awaitsApproval,
  type BookingKind,
  type BookingRules,
  bookingInvoice,
  type Clock,
  checkBooking,
  checkBookingKind,
  checkCancel,
  generateSessions,
  type InvoiceStatus,
  invoicesCsv,
  isPastDue,
  packState,
  parseAttendanceTicks,
  parseBookingRules,
  parseClassEdit,
  parseClassTemplate,
  parseLedgerForm,
  parseOnboarding,
  parsePackForm,
  parsePaymentDetails,
  parseSessionTime,
  planSchedule,
  referencePrefix,
  resolveBranding,
  sessionTimes,
  spotsLeft,
  systemClock,
} from '@racket-club/core';
import {
  resolveTheme,
  type ThemeDefinition,
  ThemeValidationError,
  themeStylesheet,
} from '@racket-club/plugin-sdk';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { type AuthUser, type AuthVariables, publicRoute, requireRole } from './auth';
import type { BookingStore, InvoiceDraft, PromotionInvoice } from './booking-store';
import { MAX_SEATS } from './data/bookings';
import { SYSTEM } from './data/invoices';
import { type GoogleSetup, parseGoogleClient } from './google-sign-in';
import type { InboxStore } from './inbox-store';
import { type AnyPlugin, CORE_VERSION, registryFor as registryForTenant } from './plugins';
import {
  type ClassRecord,
  newClass,
  type ScheduleStore,
  type SessionRecord,
  templateOf,
} from './schedule-store';
import type { SettingsStore } from './settings-store';
import type { UserStore } from './users';

export { CORE_VERSION };

export interface AppDeps {
  plugins: AnyPlugin[];
  settings: SettingsStore;
  users: UserStore;
  schedule: ScheduleStore;
  bookings: BookingStore;
  inbox: InboxStore;
  clock?: Clock;
  /** Only in AWS: there is no Cognito locally. */
  googleSetup?: GoogleSetup;
  auth: MiddlewareHandler<{ Variables: AuthVariables }>;
  env: Record<string, string | undefined>;
  /** Resolved from the host name later (multi-tenant ready); always 'default' for now. */
  tenantOf?: (host: string | undefined) => string;
}

type AppEnv = { Variables: AuthVariables & { tenantId: string } };

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>().basePath('/api');
  const tenantOf = deps.tenantOf ?? (() => 'default');

  app.use('*', async (c, next) => {
    c.set('tenantId', tenantOf(c.req.header('host')));
    await next();
  });
  app.use('*', deps.auth);

  const registryFor = (tenantId: string) =>
    registryForTenant(deps.plugins, deps.settings, tenantId);

  const themeFor = async (tenantId: string) => {
    const reg = await registryFor(tenantId);
    const branding = resolveBranding(await deps.settings.getBranding(tenantId), deps.env);
    const themes = reg.themes().map((p) => p.theme as ThemeDefinition);
    return {
      branding,
      theme: resolveTheme(themes, branding.activeThemeId, branding.tokenOverrides),
      reg,
    };
  };

  app.get('/health', publicRoute, (c) => c.json({ ok: true, version: CORE_VERSION }));

  // Public: what the web app needs before sign-in (name, theme, languages, active plugins).
  app.get('/config', publicRoute, async (c) => {
    const { branding, theme, reg } = await themeFor(c.get('tenantId'));
    return c.json({
      branding,
      theme: { id: theme.id, layout: theme.layout },
      locales: ['en', 'vi'],
      plugins: reg.activePlugins().map((p) => ({ id: p.id, name: p.name })),
      auth: {
        mode: deps.env.AUTH_MODE ?? 'cognito',
        userPoolClientId: deps.env.USER_POOL_CLIENT_ID ?? null,
        domain: deps.env.COGNITO_DOMAIN ?? null,
        // Until the coach finishes this setup step, students sign up with email.
        google: deps.googleSetup ? (await deps.googleSetup.status()).configured : false,
      },
    });
  });

  app.get('/theme.css', publicRoute, async (c) => {
    const { theme } = await themeFor(c.get('tenantId'));
    c.header('content-type', 'text/css; charset=utf-8');
    c.header('cache-control', 'public, max-age=60');
    return c.body(themeStylesheet(theme));
  });

  const clock = deps.clock ?? systemClock;
  const signedIn = requireRole('owner', 'staff', 'student');
  const coachOrStaff = requireRole('owner', 'staff');
  // Signed in means a token (or mock user); the record is created on first sight, which covers
  // the coach, whose account is made at deploy time without the sign-up trigger.
  const profileOf = async (c: { get(k: 'user'): AuthUser | null; get(k: 'tenantId'): string }) => {
    const u = c.get('user') as AuthUser;
    const profile = await deps.users.ensure(
      c.get('tenantId'),
      { userId: u.id, email: u.email, name: u.name, roles: u.roles, locale: u.locale },
      clock.now().toISOString(),
    );
    return { u, profile };
  };
  const meView = (
    u: AuthUser,
    profile: Awaited<ReturnType<UserStore['ensure']>>,
    rules: BookingRules,
  ) => ({
    ...profile,
    // Roles come from the token (Cognito groups), never from what is stored.
    roles: u.roles,
    // The first-sign-in form is for students; the coach and staff skip it.
    needsOnboarding: u.roles.includes('student') && profile.onboarding === null,
    awaitingApproval: u.roles.includes('student') && awaitsApproval(profile, rules),
  });
  const rulesFor = (c: { get(k: 'tenantId'): string }) =>
    deps.settings.getBookingRules(c.get('tenantId'));

  app.get('/me', signedIn, async (c) => {
    const { u, profile } = await profileOf(c);
    return c.json(meView(u, profile, await rulesFor(c)));
  });

  app.put('/me/onboarding', signedIn, async (c) => {
    const parsed = parseOnboarding(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const { u } = await profileOf(c);
    const saved = await deps.users.completeOnboarding(
      c.get('tenantId'),
      u.id,
      parsed.value,
      clock.now().toISOString(),
    );
    return c.json(meView(u, saved, await rulesFor(c)));
  });

  // ---- Students: sessions and bookings ---------------------------------------------
  // Every signed-in user books for themselves only: the user id always comes from the token.

  /** How far ahead students can see sessions. */
  const SESSION_DAYS = 56;

  app.get('/sessions', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const now = clock.now();
    const to = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
    const userId = (c.get('user') as AuthUser).id;
    const [sessions, classes, mine, waiting, rules] = await Promise.all([
      deps.bookings.sessionsBetween(tenantId, now.toISOString(), to.toISOString()),
      deps.schedule.listClasses(tenantId),
      deps.bookings.bookingsOf(tenantId, userId),
      deps.bookings.waitlistOf(tenantId, userId),
      rulesFor(c),
    ]);
    const byId = new Map(classes.map((k) => [k.classId, k]));
    const booked = new Set(mine.map((b) => b.sessionId));
    const places = new Map(waiting.map((w) => [w.sessionId, w.place]));
    return c.json(
      sessions.flatMap((s) => {
        const cls = byId.get(s.classId);
        if (!cls) return [];
        return [
          {
            classId: s.classId,
            slot: s.slot,
            startsAt: s.startsAt,
            endsAt: s.endsAt,
            venue: s.venue,
            timeZone: cls.timeZone,
            className: cls.name,
            level: cls.level,
            price: cls.price,
            spotsLeft: spotsLeft(s),
            cancelled: s.cancelled,
            open: checkBooking(s, now, rules).kind === 'open',
            bookedByMe: booked.has(s.sessionId),
            /** Sold by the whole term only: no Book or waitlist on single sessions. */
            termOnly: checkBookingKind(cls, 'single').kind === 'rejected',
            waiting: s.waiting,
            /** The student's place on this session's waitlist (1 is next), or null. */
            waitlistPlace: places.get(s.sessionId) ?? null,
          },
        ];
      }),
    );
  });

  // ---- Invoices raised with bookings (docs/phase-1.md 1.9) -------------------------

  /**
   * Cancel a session, then take it off its students' invoices, crediting what they paid. A
   * repeat (after a failure part-way) finds it already cancelled and settles what is left.
   */
  const cancelSession = async (tenantId: string, classId: string, slot: string) => {
    const result = await deps.schedule.cancelSession(tenantId, classId, slot);
    if (result.kind === 'cancelled' || result.reason === 'already-cancelled') {
      await deps.bookings.settleCancelledSession(
        tenantId,
        classId,
        slot,
        clock.now().toISOString(),
      );
    }
    return result;
  };

  /** The letters before every reference number, from the app's name. */
  const prefixFor = async (tenantId: string) =>
    referencePrefix(resolveBranding(await deps.settings.getBranding(tenantId), deps.env).appName);

  /** The invoice a booking raises with it, or null for a free class. */
  const draftInvoice = (
    prefix: string,
    cls: ClassRecord,
    sessions: SessionRecord[],
    kind: BookingKind,
  ): InvoiceDraft | null => {
    if (cls.price.cents === 0) return null;
    const inv = bookingInvoice(cls, sessions, kind);
    return {
      invoiceId: randomUUID(),
      coachId: cls.coachId,
      referencePrefix: prefix,
      currency: inv.total.currency,
      lines: inv.lines,
      totalCents: inv.total.cents,
      dueAt: inv.dueAt,
    };
  };

  /** The invoice for whoever gets a seat in `session` from its waitlist. */
  const promotionInvoice = async (
    tenantId: string,
    cls: ClassRecord,
    session: SessionRecord,
  ): Promise<PromotionInvoice> => {
    const prefix = await prefixFor(tenantId);
    // A class sold by the term has no waitlist for single sessions, so no promotion to bill.
    if (checkBookingKind(cls, 'single').kind === 'rejected') return () => null;
    return () => draftInvoice(prefix, cls, [session], 'single');
  };

  /** The student's packs ready to use (paid, sessions left, not expired), soonest to expire first. */
  const usablePacks = async (tenantId: string, userId: string) => {
    const [held, invoices] = await Promise.all([
      deps.bookings.packsOf(tenantId, userId),
      deps.bookings.invoicesOf(tenantId, userId),
    ]);
    const paid = new Set(invoices.filter((i) => i.status === 'paid').map((i) => i.invoiceId));
    const now = clock.now();
    return held
      .filter((h) => packState(h, paid.has(h.invoiceId), now) === 'active')
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
      .map((h) => ({ holdingId: h.holdingId, invoiceId: h.invoiceId }));
  };

  /** Why a student can't book right now, if they can't: approval comes before anything else. */
  const mayBook = async (c: Parameters<typeof profileOf>[0]) => {
    const { profile } = await profileOf(c);
    const rules = await rulesFor(c);
    return awaitsApproval(profile, rules) ? null : rules;
  };

  app.post('/bookings', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (typeof body.classId !== 'string' || typeof body.slot !== 'string') {
      return c.json({ error: 'invalid', fields: ['classId', 'slot'] }, 400);
    }
    const rules = await mayBook(c);
    if (!rules) return c.json({ error: 'awaiting-approval' }, 409);
    const found = await deps.schedule.getClass(tenantId, body.classId);
    const session = found?.sessions.find((s) => s.slot === body.slot);
    if (!found || !session) return c.json({ error: 'not found' }, 404);
    const kind = checkBookingKind(found.class, 'single');
    if (kind.kind === 'rejected') return c.json({ error: kind.reason }, 409);
    const check = checkBooking(session, clock.now(), rules);
    if (check.kind === 'rejected') return c.json({ error: check.reason }, 409);

    const userId = (c.get('user') as AuthUser).id;
    const now = clock.now().toISOString();
    const seat = () => [{ ...session, bookingId: randomUUID() }];
    // A paid class takes a session from the student's pack that expires first; if each one is
    // used up (or refunded) by the time it is written, it is invoiced after all.
    const packs = found.class.price.cents > 0 ? await usablePacks(tenantId, userId) : [];
    for (const pack of packs) {
      const result = await deps.bookings.book(tenantId, userId, seat(), now, null, pack);
      if (result.kind === 'booked') return c.json({ ...result, pack: pack.holdingId }, 201);
      if (result.reason !== 'pack-unavailable') return c.json({ error: result.reason }, 409);
    }
    const result = await deps.bookings.book(
      tenantId,
      userId,
      seat(),
      now,
      draftInvoice(await prefixFor(tenantId), found.class, [session], 'single'),
    );
    if (result.kind === 'booked') return c.json({ ...result, pack: null }, 201);
    return c.json({ error: result.reason }, 409);
  });

  // A whole term: every session of the class still open to booking that the student doesn't
  // already have, all or none.
  app.post('/bookings/term', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (typeof body.classId !== 'string') {
      return c.json({ error: 'invalid', fields: ['classId'] }, 400);
    }
    const rules = await mayBook(c);
    if (!rules) return c.json({ error: 'awaiting-approval' }, 409);
    const found = await deps.schedule.getClass(tenantId, body.classId);
    if (!found) return c.json({ error: 'not found' }, 404);
    const userId = (c.get('user') as AuthUser).id;
    const mine = new Set(
      (await deps.bookings.bookingsOf(tenantId, userId)).map((b) => b.sessionId),
    );
    // A term is sold once: a student holding any of its sessions already paid for the term.
    const sold = checkBookingKind(found.class, 'single').kind === 'rejected';
    if (sold && found.sessions.some((s) => mine.has(s.sessionId))) {
      return c.json({ error: 'already-booked' }, 409);
    }
    const now = clock.now();
    const seats = found.sessions
      .filter((s) => checkBooking(s, now, rules).kind === 'open' && !mine.has(s.sessionId))
      .map((s) => ({ ...s, bookingId: randomUUID() }));
    if (seats.length === 0) return c.json({ error: 'nothing-to-book' }, 409);
    if (seats.length > MAX_SEATS) return c.json({ error: 'too-many-sessions' }, 409);

    const result = await deps.bookings.book(
      tenantId,
      userId,
      seats,
      now.toISOString(),
      draftInvoice(await prefixFor(tenantId), found.class, seats, 'term'),
    );
    if (result.kind === 'booked') return c.json(result, 201);
    return c.json({ error: result.reason, slot: result.slot }, 409);
  });

  app.delete('/bookings/:classId/:slot', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const classId = c.req.param('classId');
    const slot = c.req.param('slot');
    const found = await deps.schedule.getClass(tenantId, classId);
    const session = found?.sessions.find((s) => s.slot === slot);
    if (!found || !session) return c.json({ error: 'not found' }, 404);
    // Refused with a reason, not an error: the app explains the coach's cut-off.
    const check = checkCancel(session, clock.now(), await rulesFor(c));
    if (check.kind === 'rejected') return c.json({ error: check.reason }, 409);
    const result = await deps.bookings.cancel(
      tenantId,
      (c.get('user') as AuthUser).id,
      classId,
      slot,
      clock.now().toISOString(),
      await promotionInvoice(tenantId, found.class, session),
    );
    if (result.kind === 'cancelled') return c.json(result);
    return c.json({ error: result.reason }, result.reason === 'not-booked' ? 404 : 409);
  });

  // A full session's waitlist. Same gate as booking: approved, and bookings still open.
  app.post('/waitlist', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (typeof body.classId !== 'string' || typeof body.slot !== 'string') {
      return c.json({ error: 'invalid', fields: ['classId', 'slot'] }, 400);
    }
    const rules = await mayBook(c);
    if (!rules) return c.json({ error: 'awaiting-approval' }, 409);
    const found = await deps.schedule.getClass(tenantId, body.classId);
    const session = found?.sessions.find((s) => s.slot === body.slot);
    if (!found || !session) return c.json({ error: 'not found' }, 404);
    // No waiting for one session of a class sold by the term.
    const kind = checkBookingKind(found.class, 'single');
    if (kind.kind === 'rejected') return c.json({ error: kind.reason }, 409);
    const now = clock.now();
    const check = checkBooking(session, now, rules);
    if (check.kind === 'rejected') return c.json({ error: check.reason }, 409);
    const result = await deps.bookings.joinWaitlist(
      tenantId,
      (c.get('user') as AuthUser).id,
      body.classId,
      body.slot,
      now.toISOString(),
    );
    if (result.kind === 'joined') return c.json(result, 201);
    return c.json({ error: result.reason }, 409);
  });

  app.delete('/waitlist/:classId/:slot', signedIn, async (c) => {
    const result = await deps.bookings.leaveWaitlist(
      c.get('tenantId'),
      (c.get('user') as AuthUser).id,
      c.req.param('classId'),
      c.req.param('slot'),
    );
    if (result.kind === 'left') return c.json(result);
    return c.json({ error: result.reason }, 404);
  });

  /**
   * A user's invoices, each with its payments and refunds, whether it is overdue, and the zone
   * to show dates in.
   */
  async function invoicesFor(tenantId: string, userId: string) {
    const [invoices, ledger, branding] = await Promise.all([
      deps.bookings.invoicesOf(tenantId, userId),
      deps.bookings.ledgerOf(tenantId, userId),
      deps.settings.getBranding(tenantId),
    ]);
    const { timezone } = resolveBranding(branding, deps.env);
    const now = clock.now();
    return invoices.map((i) => ({
      ...i,
      overdue: isPastDue(i.status, i.dueAt, now),
      timeZone: timezone,
      entries: ledger.filter((e) => e.invoiceId === i.invoiceId).map(({ invoiceId: _, ...e }) => e),
    }));
  }

  // The student's own invoices only: the user id comes from the token. Notes and who recorded
  // an entry are for the coach and staff.
  const myInvoices = async (c: Context<AppEnv>) =>
    (await invoicesFor(c.get('tenantId'), (c.get('user') as AuthUser).id)).map((i) => ({
      ...i,
      entries: i.entries.map(({ note: _n, recordedBy: _b, ...e }) => e),
    }));

  app.get('/me/invoices', signedIn, async (c) => c.json(await myInvoices(c)));

  /** A user's credit, in the coach's currency, with its history. */
  async function creditFor(tenantId: string, userId: string) {
    const [credit, branding] = await Promise.all([
      deps.bookings.creditOf(tenantId, userId),
      deps.settings.getBranding(tenantId),
    ]);
    const { currency, timezone } = resolveBranding(branding, deps.env);
    return { ...credit, currency, timeZone: timezone };
  }

  app.get('/me/credit', signedIn, async (c) => {
    const credit = await creditFor(c.get('tenantId'), (c.get('user') as AuthUser).id);
    return c.json({
      ...credit,
      entries: credit.entries.map(({ note: _n, recordedBy: _b, ...e }) => e),
    });
  });

  // ---- Inbox: every message the student was sent, in their language ----------------------

  app.get('/me/inbox', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const [inbox, branding] = await Promise.all([
      deps.inbox.inboxOf(tenantId, (c.get('user') as AuthUser).id),
      deps.settings.getBranding(tenantId),
    ]);
    const unread = inbox.messages.filter((m) => !inbox.seenAt || m.sentAt > inbox.seenAt).length;
    return c.json({ ...inbox, unread, timeZone: resolveBranding(branding, deps.env).timezone });
  });

  // Read up to the newest message shown; the marker only moves forward.
  app.post('/me/inbox/seen', signedIn, async (c) => {
    const { upTo } = (await c.req.json().catch(() => ({}))) as { upTo?: unknown };
    if (typeof upTo !== 'string' || Number.isNaN(Date.parse(upTo))) {
      return c.json({ error: 'invalid_time' }, 400);
    }
    await deps.inbox.markSeen(c.get('tenantId'), (c.get('user') as AuthUser).id, upTo);
    return c.body(null, 204);
  });

  // One invoice and how to pay it. Invoices are keyed by user, so another's is never found.
  app.get('/me/invoices/:invoiceId', signedIn, async (c) => {
    const invoice = (await myInvoices(c)).find((i) => i.invoiceId === c.req.param('invoiceId'));
    if (!invoice) return c.json({ error: 'not-found' }, 404);
    const payTo = await deps.settings.getPaymentDetails(c.get('tenantId'));
    return c.json({ ...invoice, payTo });
  });

  app.get('/me/bookings', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const userId = (c.get('user') as AuthUser).id;
    const [mine, waiting, classes, rules] = await Promise.all([
      deps.bookings.bookingsOf(tenantId, userId),
      deps.bookings.waitlistOf(tenantId, userId),
      deps.schedule.listClasses(tenantId),
      rulesFor(c),
    ]);
    const byId = new Map(classes.map((k) => [k.classId, k]));
    const now = clock.now();
    const view = mine.map((b) => ({
      ...b,
      className: byId.get(b.classId)?.name ?? { en: '', vi: null },
      timeZone: byId.get(b.classId)?.timeZone ?? 'UTC',
      cancellable: !b.sessionCancelled && checkCancel(b, now, rules).kind === 'allowed',
    }));
    const past = (b: { startsAt: string }) => Date.parse(b.startsAt) <= now.getTime();
    // Sessions they wait for, with where and when (the waitlist keeps only the slot).
    const found = await Promise.all(
      [...new Set(waiting.map((w) => w.classId))].map((id) => deps.schedule.getClass(tenantId, id)),
    );
    const sessions = new Map(found.flatMap((f) => f?.sessions ?? []).map((s) => [s.sessionId, s]));
    const waitlist = waiting.flatMap((w) => {
      const s = sessions.get(w.sessionId);
      if (!s || s.cancelled || past(s)) return [];
      return [
        {
          classId: w.classId,
          slot: w.slot,
          place: w.place,
          startsAt: s.startsAt,
          venue: s.venue,
          className: byId.get(w.classId)?.name ?? { en: '', vi: null },
          timeZone: byId.get(w.classId)?.timeZone ?? 'UTC',
        },
      ];
    });
    waitlist.sort((x, y) => x.startsAt.localeCompare(y.startsAt));
    return c.json({
      upcoming: view.filter((b) => !past(b)),
      past: view.filter(past).reverse(),
      waitlist,
      cancelCutoffHours: rules.cancelCutoffHours,
    });
  });

  // ---- Admin: booking rules and approving students ---------------------------------

  app.get('/admin/settings/booking', requireRole('owner'), async (c) => {
    const rules = await rulesFor(c);
    return c.json({
      cancelCutoffHours: rules.cancelCutoffHours,
      bookingClosesMinutesBefore: rules.bookingClosesMinutesBefore,
      approveNewStudents: rules.approveStudentsSince !== null,
    });
  });

  app.put('/admin/settings/booking', requireRole('owner'), async (c) => {
    const parsed = parseBookingRules(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const next = applyBookingRules(await rulesFor(c), parsed.value, clock.now());
    await deps.settings.saveBookingRules(c.get('tenantId'), next);
    return c.json(parsed.value);
  });

  app.get('/admin/settings/payment', requireRole('owner'), async (c) =>
    c.json(await deps.settings.getPaymentDetails(c.get('tenantId'))),
  );

  app.put('/admin/settings/payment', requireRole('owner'), async (c) => {
    const parsed = parsePaymentDetails(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    await deps.settings.savePaymentDetails(c.get('tenantId'), parsed.value);
    return c.json(parsed.value);
  });

  // ---- Admin: a student's invoices, payments and refunds -----------------------------

  app.get('/admin/students/:userId/invoices', coachOrStaff, async (c) => {
    const tenantId = c.get('tenantId');
    const userId = c.req.param('userId');
    const [student] = await deps.users.getMany(tenantId, [userId]);
    if (!student) return c.json({ error: 'not-found' }, 404);
    const [invoices, credit] = await Promise.all([
      invoicesFor(tenantId, userId),
      creditFor(tenantId, userId),
    ]);
    // Who recorded each entry, by name: the coach or one of the staff (none for the app's own).
    const ids = [
      ...new Set([
        ...invoices.flatMap((i) => i.entries.map((e) => e.recordedBy)),
        ...credit.entries.map((e) => e.recordedBy),
      ]),
    ].filter((id) => id !== SYSTEM);
    const names = new Map((await deps.users.getMany(tenantId, ids)).map((u) => [u.userId, u.name]));
    const named = <E extends { recordedBy: string }>(e: E) => ({
      ...e,
      recordedByName: e.recordedBy === SYSTEM ? null : (names.get(e.recordedBy) ?? e.recordedBy),
    });
    return c.json({
      student: { userId, name: student.name, email: student.email },
      invoices: invoices.map((i) => ({ ...i, entries: i.entries.map(named) })),
      credit: { ...credit, entries: credit.entries.map(named) },
    });
  });

  /**
   * Record money received (cents > 0) or paid back (a refund, cents < 0). The client picks the
   * entry id, so a double tap or a resend after a dropped connection records it once.
   */
  const ledgerRoute = (sign: 1 | -1) => async (c: Context<AppEnv>) => {
    const parsed = parseLedgerForm(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') {
      return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    }
    const { entryId, amountCents, method, note } = parsed.value;
    const result = await deps.bookings.recordLedgerEntry(
      c.get('tenantId'),
      c.req.param('userId') as string,
      {
        invoiceId: c.req.param('invoiceId') as string,
        entryId,
        amountCents: sign * amountCents,
        method,
        note,
        recordedBy: (c.get('user') as AuthUser).id,
        recordedAt: clock.now().toISOString(),
      },
    );
    if (result.kind === 'not-found') return c.json({ error: 'not-found' }, 404);
    if (result.kind === 'rejected') return c.json({ error: result.reason }, 409);
    return c.json(result.invoice, result.kind === 'recorded' ? 201 : 200);
  };

  // Staff take cash at the court; only the coach gives money back.
  app.post('/admin/students/:userId/invoices/:invoiceId/payments', coachOrStaff, ledgerRoute(1));
  app.post(
    '/admin/students/:userId/invoices/:invoiceId/refunds',
    requireRole('owner'),
    ledgerRoute(-1),
  );

  // ---- Admin: unpaid invoices and the export ---------------------------------------------

  /** Invoices with their student's name and email, in the coach's timezone. */
  async function withStudents(tenantId: string, statuses: InvoiceStatus[]) {
    const [invoices, branding] = await Promise.all([
      deps.bookings.invoicesWithStatus(tenantId, statuses),
      deps.settings.getBranding(tenantId),
    ]);
    const ids = [...new Set(invoices.map((i) => i.userId))];
    const people = new Map((await deps.users.getMany(tenantId, ids)).map((u) => [u.userId, u]));
    const { timezone } = resolveBranding(branding, deps.env);
    return {
      timeZone: timezone,
      invoices: invoices.map((i) => ({
        ...i,
        studentName: people.get(i.userId)?.name ?? '',
        studentEmail: people.get(i.userId)?.email ?? '',
      })),
    };
  }

  // What is still owed, soonest due first: staff chase these at the court.
  app.get('/admin/invoices/unpaid', coachOrStaff, async (c) => {
    const { invoices, timeZone } = await withStudents(c.get('tenantId'), ['unpaid', 'part_paid']);
    const now = clock.now();
    return c.json({
      timeZone,
      invoices: invoices.map(({ lines: _, ...i }) => ({
        ...i,
        owingCents: i.totalCents - i.paidCents,
        overdue: isPastDue(i.status, i.dueAt, now),
      })),
    });
  });

  // Every invoice (or only what is owed) for the coach's books, as a spreadsheet.
  app.get('/admin/invoices/export.csv', requireRole('owner'), async (c) => {
    const statuses: InvoiceStatus[] =
      c.req.query('scope') === 'unpaid'
        ? ['unpaid', 'part_paid']
        : ['unpaid', 'part_paid', 'paid', 'overpaid', 'void'];
    const { invoices, timeZone } = await withStudents(c.get('tenantId'), statuses);
    const day = clock.now().toISOString().slice(0, 10);
    return c.body(invoicesCsv(invoices, timeZone), 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="invoices-${day}.csv"`,
    });
  });

  // ---- Class packs --------------------------------------------------------------------

  app.get('/admin/packs', requireRole('owner'), async (c) =>
    c.json(await deps.bookings.listPacks(c.get('tenantId'))),
  );

  app.post('/admin/packs', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const parsed = parsePackForm(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const { currency } = resolveBranding(await deps.settings.getBranding(tenantId), deps.env);
    const pack = {
      ...parsed.value,
      packId: randomUUID(),
      coachId: (c.get('user') as AuthUser).id,
      currency,
      createdAt: clock.now().toISOString(),
    };
    await deps.bookings.createPack(tenantId, pack);
    return c.json(pack, 201);
  });

  // Changes what later buyers get; packs already bought keep what they were.
  app.put('/admin/packs/:packId', requireRole('owner'), async (c) => {
    const parsed = parsePackForm(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const result = await deps.bookings.updatePack(c.get('tenantId'), {
      ...parsed.value,
      packId: c.req.param('packId'),
    });
    if (result.kind === 'rejected') return c.json({ error: 'not-found' }, 404);
    return c.json(parsed.value);
  });

  // Packs on sale, and the student's own: where each stands, from its invoice and expiry.
  app.get('/packs', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const userId = (c.get('user') as AuthUser).id;
    const [all, mine, invoices, branding] = await Promise.all([
      deps.bookings.listPacks(tenantId),
      deps.bookings.packsOf(tenantId, userId),
      deps.bookings.invoicesOf(tenantId, userId),
      deps.settings.getBranding(tenantId),
    ]);
    const { timezone } = resolveBranding(branding, deps.env);
    const status = new Map(invoices.map((i) => [i.invoiceId, i.status]));
    const now = clock.now();
    return c.json({
      forSale: all.filter((p) => p.active).map(({ coachId: _, createdAt: _c, ...p }) => p),
      mine: mine.map((h) => ({
        ...h,
        state: packState(h, status.get(h.invoiceId) === 'paid', now),
      })),
      timeZone: timezone,
    });
  });

  // The client picks the holding id, so a double tap or a resend buys one pack.
  app.post('/packs/:packId/buy', signedIn, async (c) => {
    const tenantId = c.get('tenantId');
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (typeof body.holdingId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(body.holdingId)) {
      return c.json({ error: 'invalid', fields: ['holdingId'] }, 400);
    }
    if (!(await mayBook(c))) return c.json({ error: 'awaiting-approval' }, 409);
    const result = await deps.bookings.buyPack(tenantId, (c.get('user') as AuthUser).id, {
      packId: c.req.param('packId'),
      holdingId: body.holdingId,
      invoiceId: randomUUID(),
      referencePrefix: await prefixFor(tenantId),
      now: clock.now().toISOString(),
    });
    if (result.kind === 'rejected') {
      return c.json({ error: result.reason }, result.reason === 'not-found' ? 404 : 409);
    }
    return c.json(
      {
        holding: result.holding,
        invoice: { invoiceId: result.holding.invoiceId, reference: result.reference },
      },
      result.kind === 'bought' ? 201 : 200,
    );
  });

  // Credit paid back to a student who won't use it: the coach's call, like any refund.
  app.post('/admin/students/:userId/credit/refunds', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const userId = c.req.param('userId');
    const parsed = parseLedgerForm(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') {
      return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    }
    const [student] = await deps.users.getMany(tenantId, [userId]);
    if (!student) return c.json({ error: 'not-found' }, 404);
    const result = await deps.bookings.refundCredit(tenantId, userId, {
      ...parsed.value,
      recordedBy: (c.get('user') as AuthUser).id,
      recordedAt: clock.now().toISOString(),
    });
    if (result.kind === 'rejected') return c.json({ error: result.reason }, 409);
    return c.json({ balanceCents: result.balanceCents }, result.kind === 'recorded' ? 201 : 200);
  });

  app.post('/admin/students/:userId/approve', coachOrStaff, async (c) => {
    const approved = await deps.users.approve(
      c.get('tenantId'),
      c.req.param('userId'),
      clock.now().toISOString(),
    );
    return approved
      ? c.json({ userId: approved.userId, approvedAt: approved.approvedAt })
      : c.json({ error: 'not found' }, 404);
  });

  // ---- Admin: plugins -------------------------------------------------------------
  app.get('/admin/plugins', requireRole('owner'), async (c) => {
    const reg = await registryFor(c.get('tenantId'));
    return c.json(
      reg.installed().map((p) => ({
        id: p.id,
        name: p.name,
        version: p.version,
        active: reg.isActive(p.id),
        isTheme: p.theme !== undefined,
      })),
    );
  });

  app.post('/admin/plugins/:id/:action{activate|deactivate}', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const reg = await registryFor(tenantId);
    try {
      if (c.req.param('action') === 'activate') reg.activate(c.req.param('id'));
      else reg.deactivate(c.req.param('id'));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
    await deps.settings.setActivePlugins(
      tenantId,
      reg.activePlugins().map((p) => p.id),
    );
    return c.json({ active: reg.activePlugins().map((p) => p.id) });
  });

  // ---- Admin: setup wizard, Google sign-in ---------------------------------------
  const noGoogleSetup = { error: 'google-setup-unavailable' } as const;

  app.get('/admin/setup/google', requireRole('owner'), async (c) => {
    if (!deps.googleSetup) return c.json(noGoogleSetup, 503);
    const domain = deps.env.COGNITO_DOMAIN;
    return c.json({
      ...(await deps.googleSetup.status()),
      // The exact URL the coach pastes into Google Cloud Console as an authorised redirect URI.
      redirectUrl: domain ? `${domain}/oauth2/idpresponse` : null,
    });
  });

  app.put('/admin/setup/google', requireRole('owner'), async (c) => {
    if (!deps.googleSetup) return c.json(noGoogleSetup, 503);
    const parsed = parseGoogleClient(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    try {
      await deps.googleSetup.configure(parsed.value);
    } catch (err) {
      // Cognito rejected it (e.g. a malformed client); nothing was saved.
      return c.json({ error: 'google-setup-failed', message: (err as Error).message }, 502);
    }
    return c.json({ configured: true, clientId: parsed.value.clientId });
  });

  // ---- Admin: schedule ------------------------------------------------------------
  // Staff can see the schedule; only the coach changes it.

  app.get('/admin/classes', coachOrStaff, async (c) => {
    const classes = await deps.schedule.listClasses(c.get('tenantId'));
    classes.sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime));
    return c.json(classes);
  });

  app.get('/admin/classes/:classId', coachOrStaff, async (c) => {
    const found = await deps.schedule.getClass(c.get('tenantId'), c.req.param('classId'));
    return found ? c.json(found) : c.json({ error: 'not found' }, 404);
  });

  app.post('/admin/classes', requireRole('owner'), async (c) => {
    const parsed = parseClassTemplate(await c.req.json().catch(() => null));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const tenantId = c.get('tenantId');
    const branding = resolveBranding(await deps.settings.getBranding(tenantId), deps.env);
    const cls = newClass(parsed.value, {
      classId: randomUUID(),
      // The owner coaches every class until the multi-coach plugin.
      coachId: (c.get('user') as AuthUser).id,
      currency: branding.currency,
      timeZone: branding.timezone,
      now: clock.now().toISOString(),
    });
    await deps.schedule.createClass(
      tenantId,
      cls,
      generateSessions(parsed.value, branding.timezone),
    );
    return c.json(await deps.schedule.getClass(tenantId, cls.classId), 201);
  });

  // An edit saves the class, then brings its upcoming sessions in line (planSchedule); moved,
  // re-sited and cancelled sessions tell their students. Sessions the coach moved by hand keep
  // their times unless the edit says `overrideMoved: true`. Sending the same edit again
  // finishes one that stopped part-way.
  app.patch('/admin/classes/:classId', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const found = await deps.schedule.getClass(tenantId, c.req.param('classId'));
    if (!found) return c.json({ error: 'not found' }, 404);
    const { overrideMoved = false, ...edit } = ((await c.req.json().catch(() => null)) ??
      {}) as Record<string, unknown>;
    if (typeof overrideMoved !== 'boolean') {
      return c.json({ error: 'invalid', fields: ['overrideMoved'] }, 400);
    }
    const parsed = parseClassEdit(edit, templateOf(found.class));
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);

    const now = clock.now();
    const old = found.class;
    const cls = newClass(parsed.value, {
      classId: old.classId,
      coachId: old.coachId,
      currency: old.price.currency,
      timeZone: old.timeZone,
      now: old.createdAt,
    });
    const upcoming = found.sessions.filter(
      (s) => !s.cancelled && Date.parse(s.startsAt) > now.getTime(),
    );
    const full = upcoming.filter((s) => s.booked > cls.capacity);
    if (full.length) {
      return c.json(
        { error: 'over-capacity', sessions: full.map((s) => ({ slot: s.slot, booked: s.booked })) },
        409,
      );
    }
    const resized = upcoming.filter((s) => s.capacity !== cls.capacity);
    const saved = await deps.schedule.saveClass(
      tenantId,
      cls,
      resized.map((s) => s.slot),
    );
    if (saved.kind === 'rejected') {
      const r = refused(saved.reason);
      return c.json(r.body, r.status);
    }

    const plan = planSchedule(parsed.value, found.sessions, cls.timeZone, now, { overrideMoved });
    const { classId } = cls;
    for (const u of plan.updates) {
      await deps.schedule.changeSession(tenantId, classId, u.slot, u);
    }
    for (const a of plan.adds) {
      await deps.schedule.addSession(tenantId, classId, a, { oneOff: false });
    }
    for (const slot of plan.cancels) await cancelSession(tenantId, classId, slot);
    // New seats go to the students already waiting, in order, before anyone else can take them.
    // Billed at the new price, for the sessions as they are after the edit.
    const toFill = resized.filter((s) => s.waiting > 0 && cls.capacity > s.capacity);
    const edited = toFill.length ? await deps.schedule.getClass(tenantId, classId) : null;
    for (const s of edited?.sessions.filter((e) => toFill.some((f) => f.slot === e.slot)) ?? []) {
      await deps.bookings.fillFromWaitlist(
        tenantId,
        classId,
        s.slot,
        now.toISOString(),
        await promotionInvoice(tenantId, edited?.class ?? cls, s),
      );
    }
    return c.json({
      class: cls,
      sessions: {
        updated: plan.updates.length,
        added: plan.adds.length,
        cancelled: plan.cancels.length,
      },
    });
  });

  /** A rejected session change: 404 when there is nothing to change, else 409 with why. */
  const refused = (reason: string) =>
    reason === 'not-found'
      ? ({ body: { error: 'not found' }, status: 404 } as const)
      : ({ body: { error: reason }, status: 409 } as const);

  /** New session times from the coach's local date and time, in the class's timezone. */
  const timesFor = async (tenantId: string, classId: string, input: unknown) => {
    const parsed = parseSessionTime(input);
    if (parsed.kind === 'invalid') return parsed;
    const found = await deps.schedule.getClass(tenantId, classId);
    if (!found) return { kind: 'not-found' } as const;
    const { date, startTime } = parsed.value;
    const cls = found.class;
    return {
      kind: 'valid',
      times: sessionTimes(date, startTime, cls.durationMinutes, cls.timeZone),
    } as const;
  };

  app.post('/admin/classes/:classId/sessions', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const classId = c.req.param('classId');
    const t = await timesFor(tenantId, classId, await c.req.json().catch(() => null));
    if (t.kind === 'invalid') return c.json({ error: 'invalid', fields: t.fields }, 400);
    if (t.kind === 'not-found') return c.json({ error: 'not found' }, 404);
    const result = await deps.schedule.addSession(tenantId, classId, t.times, { oneOff: true });
    if (result.kind === 'added') return c.json(result.session, 201);
    const r = refused(result.reason);
    return c.json(r.body, r.status);
  });

  app.patch('/admin/classes/:classId/sessions/:slot', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const classId = c.req.param('classId');
    const t = await timesFor(tenantId, classId, await c.req.json().catch(() => null));
    if (t.kind === 'invalid') return c.json({ error: 'invalid', fields: t.fields }, 400);
    if (t.kind === 'not-found') return c.json({ error: 'not found' }, 404);
    // Marked, so a later class-wide time change leaves it where the coach put it.
    const result = await deps.schedule.changeSession(tenantId, classId, c.req.param('slot'), {
      ...t.times,
      movedByHand: true,
    });
    if (result.kind === 'changed') return c.json(result);
    const r = refused(result.reason);
    return c.json(r.body, r.status);
  });

  app.post('/admin/classes/:classId/sessions/:slot/cancel', requireRole('owner'), async (c) => {
    const result = await cancelSession(
      c.get('tenantId'),
      c.req.param('classId'),
      c.req.param('slot'),
    );
    if (result.kind === 'cancelled') return c.json(result);
    const r = refused(result.reason);
    return c.json(r.body, r.status);
  });

  // ---- Roster and attendance (coach and staff, at the court) -----------------------

  app.get('/admin/classes/:classId/sessions/:slot/roster', coachOrStaff, async (c) => {
    const tenantId = c.get('tenantId');
    const { classId, slot } = c.req.param();
    const found = await deps.schedule.getClass(tenantId, classId);
    const session = found?.sessions.find((s) => s.slot === slot);
    if (!found || !session) return c.json({ error: 'not found' }, 404);
    const roster = await deps.bookings.roster(tenantId, classId, slot);
    const people = new Map(
      (
        await deps.users.getMany(
          tenantId,
          roster.map((b) => b.userId),
        )
      ).map((u) => [u.userId, u]),
    );
    const students = roster
      .map((b) => ({
        userId: b.userId,
        name: people.get(b.userId)?.name ?? b.userId,
        attended: b.attended,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return c.json({
      session: {
        classId,
        slot,
        startsAt: session.startsAt,
        venue: session.venue,
        cancelled: session.cancelled,
        className: found.class.name,
        timeZone: found.class.timeZone,
      },
      students,
    });
  });

  // Ticks may arrive late and more than once (queued on the phone while offline): each one is
  // saved only if it is newer than what is saved, so replays change nothing.
  app.post('/admin/classes/:classId/sessions/:slot/attendance', coachOrStaff, async (c) => {
    const tenantId = c.get('tenantId');
    const { classId, slot } = c.req.param();
    const parsed = parseAttendanceTicks(await c.req.json().catch(() => null), clock.now());
    if (parsed.kind === 'invalid') return c.json({ error: 'invalid', fields: parsed.fields }, 400);
    const found = await deps.schedule.getClass(tenantId, classId);
    const session = found?.sessions.find((s) => s.slot === slot);
    if (!session) return c.json({ error: 'not found' }, 404);
    if (session.cancelled) return c.json({ error: 'cancelled' }, 409);
    const results = await deps.bookings.markAttendance(
      tenantId,
      classId,
      slot,
      parsed.value,
      (c.get('user') as AuthUser).id,
    );
    return c.json({ results });
  });

  // ---- Admin: branding and appearance --------------------------------------------
  app.put('/admin/branding', requireRole('owner'), async (c) => {
    const tenantId = c.get('tenantId');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const update: Record<string, unknown> = {};
    for (const k of [
      'appName',
      'shortName',
      'logoUrl',
      'activeThemeId',
      'tokenOverrides',
      'defaultLocale',
    ]) {
      if (k in body) update[k] = body[k];
    }
    if (typeof update.appName === 'string' && !update.appName.trim()) {
      return c.json({ error: 'appName must not be empty' }, 400);
    }
    const reg = await registryFor(tenantId);
    const current = resolveBranding(await deps.settings.getBranding(tenantId), deps.env);
    const next = { ...current, ...update } as typeof current;
    try {
      resolveTheme(
        reg.themes().map((p) => p.theme as ThemeDefinition),
        next.activeThemeId,
        next.tokenOverrides,
      );
    } catch (err) {
      if (err instanceof ThemeValidationError) return c.json({ error: err.message }, 400);
      throw err;
    }
    await deps.settings.saveBranding(tenantId, update);
    return c.json(resolveBranding(await deps.settings.getBranding(tenantId), deps.env));
  });

  // ---- Plugin routes: /api/p/<id>/..., 404 unless the plugin is active ------------
  // Roles are checked before any plugin code runs: the manifest's `routeRoles`, or any
  // signed-in user.
  for (const plugin of deps.plugins) {
    if (!plugin.routes) continue;
    const sub = new Hono<AppEnv>();
    sub.use('*', plugin.routeRoles ? requireRole(...plugin.routeRoles) : signedIn);
    sub.use('*', async (c, next) => {
      const active = await deps.settings.getActivePlugins(c.get('tenantId'));
      if (!active.includes(plugin.id)) return c.json({ error: 'not found' }, 404);
      await next();
    });
    plugin.routes(sub);
    app.route(`/p/${plugin.id}`, sub);
  }

  return app;
}
