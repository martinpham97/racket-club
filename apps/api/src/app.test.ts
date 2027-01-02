import { fixedClock, HOUR_MS } from '@racket-club/core';
import { definePlugin } from '@racket-club/plugin-sdk';
import type { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import themeCourt from '../../../plugins/theme-court/src/index';
import { createApp } from './app';
import { declaresAccess, mockAuth } from './auth';
import type { GoogleSetup } from './google-sign-in';
import { memoryInboxStore } from './inbox-store';
import { memoryScheduleStore } from './schedule-store';
import { memorySettingsStore } from './settings-store';
import { memoryUserStore } from './users';

const owner = JSON.stringify({ id: 'coach', email: 'coach@example.com', roles: ['owner'] });
const student = JSON.stringify({ id: 'stu', email: 'stu@example.com', roles: ['student'] });
const staff = JSON.stringify({ id: 'alex', email: 'alex@example.com', roles: ['staff'] });

const hello = definePlugin({
  id: 'hello',
  name: { en: 'Hello', vi: 'Xin chào' },
  version: '0.1.0',
  requiresCore: '^0.1.0',
  routes: (router) => {
    (router as Hono).get('/ping', (c) => c.json({ pong: true }));
  },
});

const coachTools = definePlugin({
  id: 'coach-tools',
  name: { en: 'Coach tools', vi: 'Công cụ huấn luyện viên' },
  version: '0.1.0',
  requiresCore: '^0.1.0',
  routeRoles: ['owner', 'staff'],
  routes: (router) => {
    (router as Hono).get('/report', (c) => c.json({ ok: true }));
  },
});

const make = (env: Record<string, string> = {}, extra: { googleSetup?: GoogleSetup } = {}) =>
  createApp({
    ...extra,
    plugins: [hello, coachTools, themeCourt],
    settings: memorySettingsStore(),
    users: memoryUserStore(),
    ...((store) => ({ schedule: store, bookings: store }))(memoryScheduleStore()),
    inbox: memoryInboxStore(),
    clock: fixedClock('2026-12-01T00:00:00.000Z'),
    auth: mockAuth,
    env,
  });

type PublicConfig = { branding: { appName: string } };

const as = (user: string, init: RequestInit = {}) => ({
  ...init,
  headers: { 'x-mock-user': user, 'content-type': 'application/json', ...(init.headers ?? {}) },
});

describe('public config', () => {
  it('reports the default name, or the deploy-time APP_NAME', async () => {
    const def = (await (await make().request('/api/config')).json()) as PublicConfig;
    expect(def.branding.appName).toBe('Racket Club');
    const custom = (await (
      await make({ APP_NAME: 'Smash Academy' }).request('/api/config')
    ).json()) as PublicConfig;
    expect(custom.branding.appName).toBe('Smash Academy');
  });

  it('serves the theme as CSS variables', async () => {
    const res = await make().request('/api/theme.css');
    expect(res.headers.get('content-type')).toContain('text/css');
    expect(await res.text()).toContain('--rc-color-primary');
  });
});

describe('roles', () => {
  it('blocks signed-out users and students from admin routes', async () => {
    const app = make();
    expect((await app.request('/api/admin/plugins')).status).toBe(401);
    expect((await app.request('/api/admin/plugins', as(student))).status).toBe(403);
    expect((await app.request('/api/admin/plugins', as(owner))).status).toBe(200);
  });
});

describe('me and onboarding', () => {
  type Me = { needsOnboarding: boolean; roles: string[] };
  const answers = {
    name: 'Linh Nguyen',
    phone: '0412 345 678',
    skillLevel: 'improver',
    locale: 'vi',
    emergencyContact: { name: 'Minh Nguyen', phone: '0412 000 111' },
    junior: false,
  };
  const put = (body: unknown) => as(student, { method: 'PUT', body: JSON.stringify(body) });

  it('creates the record on first sight and asks students, not the coach, to onboard', async () => {
    const app = make();
    expect((await app.request('/api/me')).status).toBe(401);
    const me = (await (await app.request('/api/me', as(student))).json()) as Me;
    expect(me).toMatchObject({
      userId: 'stu',
      name: 'stu',
      roles: ['student'],
      needsOnboarding: true,
    });
    const coach = await (await app.request('/api/me', as(owner))).json();
    expect(coach).toMatchObject({ userId: 'coach', needsOnboarding: false });
  });

  it('saves valid answers and stops asking', async () => {
    const app = make();
    const res = await app.request('/api/me/onboarding', put(answers));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: 'Linh Nguyen',
      locale: 'vi',
      needsOnboarding: false,
      onboarding: {
        skillLevel: 'improver',
        junior: false,
        completedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    const me = (await (await app.request('/api/me', as(student))).json()) as Me;
    expect(me.needsOnboarding).toBe(false);
  });

  it('names the fields to fix, including a junior without a guardian', async () => {
    const app = make();
    const res = await app.request('/api/me/onboarding', put({ ...answers, junior: true }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid',
      fields: ['guardian.name', 'guardian.phone', 'guardian.email'],
    });
    expect(
      (await app.request('/api/me/onboarding', as(student, { method: 'PUT', body: '{' }))).status,
    ).toBe(400);
  });

  it('takes roles from the token, not from what was stored', async () => {
    const app = make();
    await app.request('/api/me', as(student));
    const promoted = JSON.stringify({ id: 'stu', email: 'stu@example.com', roles: ['staff'] });
    const me = (await (await app.request('/api/me', as(promoted))).json()) as Me;
    expect(me.roles).toEqual(['staff']);
  });
});

describe('setup wizard: Google sign-in', () => {
  const valid = {
    clientId: '1234-abc.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-abcdefghijkl',
  };
  function fakeSetup(fail = false) {
    const saved: unknown[] = [];
    let clientId: string | null = null;
    const setup: GoogleSetup = {
      status: async () => ({ configured: clientId !== null, clientId }),
      configure: async (g) => {
        if (fail) throw new Error('InvalidParameterException: bad client');
        saved.push(g);
        clientId = g.clientId;
      },
      reapply: async () => clientId !== null,
    };
    return { setup, saved };
  }
  const env = { COGNITO_DOMAIN: 'https://rc-1.auth.ap-southeast-2.amazoncognito.com' };
  const put = (who: string, body: unknown) =>
    as(who, { method: 'PUT', body: JSON.stringify(body) });

  it('shows the coach the redirect URL, and only the coach', async () => {
    const app = make(env, { googleSetup: fakeSetup().setup });
    expect((await app.request('/api/admin/setup/google', as(student))).status).toBe(403);
    expect(await (await app.request('/api/admin/setup/google', as(owner))).json()).toEqual({
      configured: false,
      clientId: null,
      redirectUrl: 'https://rc-1.auth.ap-southeast-2.amazoncognito.com/oauth2/idpresponse',
    });
  });

  it('turns Google on, and the sign-in screen offers it from then on', async () => {
    const { setup, saved } = fakeSetup();
    const app = make(env, { googleSetup: setup });
    type Config = { auth: { google: boolean } };
    expect(((await (await app.request('/api/config')).json()) as Config).auth.google).toBe(false);
    const res = await app.request('/api/admin/setup/google', put(owner, valid));
    expect(res.status).toBe(200);
    expect(saved).toEqual([valid]);
    expect(((await (await app.request('/api/config')).json()) as Config).auth.google).toBe(true);
    expect((await app.request('/api/admin/setup/google', put(student, valid))).status).toBe(403);
  });

  it('says what is wrong, or that Cognito refused, and saves nothing', async () => {
    const { setup, saved } = fakeSetup(true);
    const app = make(env, { googleSetup: setup });
    const bad = await app.request('/api/admin/setup/google', put(owner, { clientId: 'x' }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid', fields: ['clientId', 'clientSecret'] });
    const refused = await app.request('/api/admin/setup/google', put(owner, valid));
    expect(refused.status).toBe(502);
    expect(saved).toEqual([]);
  });

  it('is unavailable without Cognito (local development)', async () => {
    const res = await make().request('/api/admin/setup/google', as(owner));
    expect(res.status).toBe(503);
  });
});

describe('every route declares who may call it', () => {
  it('has requireRole or publicRoute on each route, its own or its mount', () => {
    const { routes } = make();
    const mounts = routes.filter((r) => r.method === 'ALL' && r.path.endsWith('/*'));
    const endpoints = routes.filter((r) => r.method !== 'ALL');
    const undeclared = endpoints
      .filter(
        (e) =>
          !routes.some(
            (r) => r.method === e.method && r.path === e.path && declaresAccess(r.handler),
          ) &&
          !mounts.some((m) => e.path.startsWith(m.path.slice(0, -1)) && declaresAccess(m.handler)),
      )
      .map((e) => `${e.method} ${e.path}`);
    expect(endpoints.length).toBeGreaterThan(5);
    expect(undeclared).toEqual([]);
  });
});

describe('plugins and themes', () => {
  it("checks a plugin route's roles before the plugin runs", async () => {
    const app = make();
    await app.request('/api/admin/plugins/hello/activate', as(owner, { method: 'POST' }));
    await app.request('/api/admin/plugins/coach-tools/activate', as(owner, { method: 'POST' }));

    expect((await app.request('/api/p/hello/ping')).status).toBe(401);
    expect((await app.request('/api/p/hello/ping', as(student))).status).toBe(200);
    expect((await app.request('/api/p/coach-tools/report')).status).toBe(401);
    expect((await app.request('/api/p/coach-tools/report', as(student))).status).toBe(403);
    expect((await app.request('/api/p/coach-tools/report', as(owner))).status).toBe(200);
  });

  it('only serves plugin routes once the coach activates the plugin', async () => {
    const app = make();
    expect((await app.request('/api/p/hello/ping', as(student))).status).toBe(404);
    await app.request('/api/admin/plugins/hello/activate', as(owner, { method: 'POST' }));
    expect(await (await app.request('/api/p/hello/ping', as(student))).json()).toEqual({
      pong: true,
    });
  });

  it('switches theme and rejects unreadable colours', async () => {
    const app = make();
    await app.request('/api/admin/plugins/theme-court/activate', as(owner, { method: 'POST' }));
    const ok = await app.request(
      '/api/admin/branding',
      as(owner, {
        method: 'PUT',
        body: JSON.stringify({ activeThemeId: 'theme-court', appName: 'Coach Linh' }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(await (await app.request('/api/theme.css')).text()).toContain('#0b6b3a');

    const bad = await app.request(
      '/api/admin/branding',
      as(owner, {
        method: 'PUT',
        body: JSON.stringify({ tokenOverrides: { 'color.primary': '#fafafa' } }),
      }),
    );
    expect(bad.status).toBe(400);
  });
});

describe('schedule', () => {
  const classForm = {
    name: { en: 'Beginners', vi: 'Người mới bắt đầu' },
    level: 'beginner',
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity: 12,
    price: { cents: 2500, per: 'session' },
    // Crosses the end of daylight saving in Sydney (4 April 2027).
    term: { start: '2027-03-22', end: '2027-04-12' },
  };
  type ClassView = {
    class: { classId: string; coachId: string; price: unknown; timeZone: string };
    sessions: Array<{ startsAt: string; capacity: number; booked: number; cancelled: boolean }>;
  };
  const create = (app: ReturnType<typeof make>, user = owner, body: unknown = classForm) =>
    app.request('/api/admin/classes', as(user, { method: 'POST', body: JSON.stringify(body) }));

  it("creates a class and its sessions in the coach's timezone", async () => {
    const app = make();
    const res = await create(app);
    expect(res.status).toBe(201);
    const view = (await res.json()) as ClassView;
    expect(view.class).toMatchObject({
      coachId: 'coach',
      timeZone: 'Australia/Sydney',
      price: { cents: 2500, currency: 'AUD', per: 'session' },
    });
    expect(view.sessions.map((s) => s.startsAt)).toEqual([
      '2027-03-22T07:00:00.000Z',
      '2027-03-29T07:00:00.000Z',
      '2027-04-05T08:00:00.000Z',
      '2027-04-12T08:00:00.000Z',
    ]);
    expect(view.sessions.every((s) => s.capacity === 12 && s.booked === 0)).toBe(true);

    const list = await app.request('/api/admin/classes', as(staff));
    expect(((await list.json()) as unknown[]).length).toBe(1);
    const one = await app.request(`/api/admin/classes/${view.class.classId}`, as(staff));
    expect(((await one.json()) as ClassView).sessions).toHaveLength(4);
  });

  it('uses the timezone the deployment is set to', async () => {
    const view = (await (await create(make({ TIMEZONE: 'Asia/Ho_Chi_Minh' }))).json()) as ClassView;
    expect(view.sessions[0]?.startsAt).toBe('2027-03-22T11:00:00.000Z');
  });

  it('says which fields are wrong', async () => {
    const res = await create(make(), owner, { ...classForm, startTime: '6pm', capacity: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid', fields: ['startTime', 'capacity'] });
  });

  it('lets staff see the schedule but only the coach change it', async () => {
    const app = make();
    expect((await create(app, staff)).status).toBe(403);
    expect((await create(app, student)).status).toBe(403);
    expect((await app.request('/api/admin/classes', as(student))).status).toBe(403);
    expect((await app.request('/api/admin/classes')).status).toBe(401);
    const { class: cls } = (await (await create(app)).json()) as ClassView;
    const edit = (user: string) =>
      app.request(
        `/api/admin/classes/${cls.classId}`,
        as(user, { method: 'PATCH', body: JSON.stringify({ price: { cents: 1, per: 'term' } }) }),
      );
    expect((await edit(staff)).status).toBe(403);
    expect((await edit(owner)).status).toBe(200);
  });

  it('edits a class and brings its sessions in line', async () => {
    const app = make();
    const { class: cls } = (await (await create(app)).json()) as ClassView;
    const patch = (body: unknown, id = cls.classId) =>
      app.request(
        `/api/admin/classes/${id}`,
        as(owner, { method: 'PATCH', body: JSON.stringify(body) }),
      );
    const sessions = async () =>
      (
        (await (
          await app.request(`/api/admin/classes/${cls.classId}`, as(owner))
        ).json()) as ClassView & { sessions: Array<{ startsAt: string; cancelled: boolean }> }
      ).sessions;

    const named = await patch({ name: { en: 'Starters' }, price: { cents: 9000, per: 'term' } });
    expect(await named.json()).toMatchObject({
      class: {
        name: { en: 'Starters', vi: null },
        level: 'beginner',
        price: { cents: 9000, currency: 'AUD', per: 'term' },
      },
      sessions: { updated: 0, added: 0, cancelled: 0 },
    });

    // 7:30 pm instead of 6 pm, every session (the clock is in December 2026).
    const later = await patch({ startTime: '19:30' });
    expect(((await later.json()) as { sessions: unknown }).sessions).toEqual({
      updated: 4,
      added: 0,
      cancelled: 0,
    });
    expect((await sessions()).map((s) => s.startsAt)).toEqual([
      '2027-03-22T08:30:00.000Z',
      '2027-03-29T08:30:00.000Z',
      '2027-04-05T09:30:00.000Z',
      '2027-04-12T09:30:00.000Z',
    ]);

    const longer = await patch({ term: { start: '2027-03-22', end: '2027-04-26' } });
    expect(((await longer.json()) as { sessions: unknown }).sessions).toEqual({
      updated: 0,
      added: 2,
      cancelled: 0,
    });
    const shorter = await patch({ term: { start: '2027-03-22', end: '2027-04-05' } });
    expect(((await shorter.json()) as { sessions: unknown }).sessions).toEqual({
      updated: 0,
      added: 0,
      cancelled: 3,
    });
    expect((await sessions()).filter((s) => !s.cancelled)).toHaveLength(3);

    const notBool = await patch({ startTime: '19:00', overrideMoved: 'yes' });
    expect(await notBool.json()).toEqual({ error: 'invalid', fields: ['overrideMoved'] });
    const bad = await patch({ colour: 'red' });
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'invalid', fields: ['colour'] }]);
    expect((await patch({ level: null }, 'missing')).status).toBe(404);
    expect((await app.request('/api/admin/classes/missing', as(owner))).status).toBe(404);
  });

  it('adds, moves and cancels sessions in the class timezone, coach only', async () => {
    const app = make();
    const { class: cls, sessions } = (await (await create(app)).json()) as ClassView & {
      sessions: Array<{ slot: string }>;
    };
    const base = `/api/admin/classes/${cls.classId}/sessions`;
    const send = (method: string, path: string, body?: unknown, user = owner) =>
      app.request(path, as(user, { method, body: body ? JSON.stringify(body) : undefined }));

    // A one-off on Saturday 10 April 2027, 9 am Sydney (UTC+10 by then).
    const added = await send('POST', base, { date: '2027-04-10', startTime: '09:00' });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({
      slot: '2027-04-09T23:00:00.000Z',
      startsAt: '2027-04-09T23:00:00.000Z',
      endsAt: '2027-04-10T00:30:00.000Z',
    });
    const again = await send('POST', base, { date: '2027-04-10', startTime: '09:00' });
    expect([again.status, await again.json()]).toEqual([409, { error: 'slot-taken' }]);

    // Move the first session a day later; it keeps its slot.
    const first = sessions[0]?.slot ?? '';
    const path = `${base}/${encodeURIComponent(first)}`;
    const moved = await send('PATCH', path, { date: '2027-03-23', startTime: '18:00' });
    expect(await moved.json()).toMatchObject({
      kind: 'changed',
      session: { slot: first, startsAt: '2027-03-23T07:00:00.000Z', movedByHand: true },
    });

    expect((await send('POST', `${path}/cancel`, undefined, staff)).status).toBe(403);
    expect(await (await send('POST', `${path}/cancel`)).json()).toEqual({
      kind: 'cancelled',
      bookings: 0,
    });
    const twice = await send('POST', `${path}/cancel`);
    expect([twice.status, await twice.json()]).toEqual([409, { error: 'already-cancelled' }]);
    const moveCancelled = await send('PATCH', path, { date: '2027-03-24', startTime: '18:00' });
    expect([moveCancelled.status, await moveCancelled.json()]).toEqual([
      409,
      { error: 'cancelled' },
    ]);

    const bad = await send('PATCH', path, { date: 'tomorrow' });
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { error: 'invalid', fields: ['date', 'startTime'] },
    ]);
    expect((await send('POST', `${base}/nope/cancel`)).status).toBe(404);
    const noClass = await send('POST', '/api/admin/classes/missing/sessions', {
      date: '2027-04-10',
      startTime: '09:00',
    });
    expect(noClass.status).toBe(404);
  });
});

describe('booking', () => {
  // Mondays 6 pm Sydney (07:00Z in summer), 7 December 2026 to 4 January 2027: five sessions.
  const term = (capacity: number) => ({
    name: { en: 'Beginners' },
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity,
    price: { cents: 2500, per: 'session' },
    term: { start: '2026-12-07', end: '2027-01-04' },
  });
  const person = (id: string, roles = ['student']) =>
    JSON.stringify({ id, email: `${id}@example.com`, roles });
  type Session = { classId: string; slot: string; spotsLeft: number; bookedByMe: boolean };

  async function setup(capacity = 12) {
    const clock = fixedClock('2026-12-01T00:00:00.000Z');
    const store = memoryScheduleStore();
    const inbox = memoryInboxStore();
    const app = createApp({
      plugins: [],
      settings: memorySettingsStore(),
      users: memoryUserStore(),
      schedule: store,
      bookings: store,
      inbox,
      clock,
      auth: mockAuth,
      env: {},
    });
    const send = (user: string, method: string, path: string, body?: unknown) =>
      app.request(
        `/api${path}`,
        as(user, { method, body: body ? JSON.stringify(body) : undefined }),
      );
    const created = (await (
      await send(owner, 'POST', '/admin/classes', term(capacity))
    ).json()) as {
      class: { classId: string };
      sessions: Array<{ slot: string }>;
    };
    const sessions = async (user: string) =>
      (await (await send(user, 'GET', '/sessions')).json()) as Session[];
    const book = (user: string, slot: string) =>
      send(user, 'POST', '/bookings', { classId: created.class.classId, slot });
    const cancel = (user: string, slot: string) =>
      send(user, 'DELETE', `/bookings/${created.class.classId}/${encodeURIComponent(slot)}`);
    const mine = async (user: string) =>
      (await (await send(user, 'GET', '/me/bookings')).json()) as {
        upcoming: Array<{ slot: string; cancellable: boolean; className: { en: string } }>;
        past: unknown[];
      };
    const slots = created.sessions.map((s) => s.slot);
    return {
      clock,
      send,
      inbox,
      classId: created.class.classId,
      slots,
      sessions,
      book,
      cancel,
      mine,
    };
  }

  it('lets a student book, see it, and cancel before the cut-off', async () => {
    const t = await setup();
    const linh = person('linh');
    const first = t.slots[0] as string;

    expect((await t.sessions(linh)).map((s) => [s.spotsLeft, s.bookedByMe])[0]).toEqual([
      12,
      false,
    ]);
    expect((await t.book(linh, first)).status).toBe(201);
    expect((await t.sessions(linh))[0]).toMatchObject({ spotsLeft: 11, bookedByMe: true });
    const again = await t.book(linh, first);
    expect([again.status, await again.json()]).toEqual([409, { error: 'already-booked' }]);

    const { upcoming } = await t.mine(linh);
    expect(upcoming).toMatchObject([
      { slot: first, cancellable: true, className: { en: 'Beginners' } },
    ]);
    expect((await t.cancel(linh, first)).status).toBe(200);
    expect((await t.sessions(linh))[0]).toMatchObject({ spotsLeft: 12, bookedByMe: false });
    expect((await t.mine(linh)).upcoming).toEqual([]);
  });

  it("refuses to cancel inside the coach's cut-off, with a reason", async () => {
    const t = await setup();
    const linh = person('linh');
    const first = t.slots[0] as string;
    await t.book(linh, first);
    t.clock.advance(Date.parse(first) - Date.parse('2026-12-01T00:00:00.000Z') - 23 * HOUR_MS);

    expect((await t.mine(linh)).upcoming[0]?.cancellable).toBe(false);
    const late = await t.cancel(linh, first);
    expect([late.status, await late.json()]).toEqual([409, { error: 'past-cutoff' }]);
  });

  it('books a whole term, or nothing if one session is full', async () => {
    const t = await setup(1);
    const [, second] = t.slots as [string, string];
    expect((await t.book(person('sam'), second)).status).toBe(201);

    const linh = person('linh');
    const refused = await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'full', slot: second }]);
    expect((await t.mine(linh)).upcoming).toEqual([]);

    const an = person('an');
    expect((await t.cancel(person('sam'), second)).status).toBe(200);
    const whole = await t.send(an, 'POST', '/bookings/term', { classId: t.classId });
    expect(whole.status).toBe(201);
    expect((await t.mine(an)).upcoming).toHaveLength(5);
    const nothing = await t.send(an, 'POST', '/bookings/term', { classId: t.classId });
    expect(await nothing.json()).toEqual({ error: 'nothing-to-book' });
  });

  it('refuses closed and cancelled sessions', async () => {
    const t = await setup();
    const [first, second] = t.slots as [string, string];
    await t.send(
      owner,
      'POST',
      `/admin/classes/${t.classId}/sessions/${encodeURIComponent(second)}/cancel`,
    );
    expect(await (await t.book(person('linh'), second)).json()).toEqual({ error: 'cancelled' });
    t.clock.advance(Date.parse(first) - Date.parse('2026-12-01T00:00:00.000Z'));
    expect(await (await t.book(person('linh'), first)).json()).toEqual({ error: 'closed' });
  });

  it('shows students only their own bookings', async () => {
    const t = await setup();
    await t.book(person('linh'), t.slots[0] as string);
    expect((await t.mine(person('sam'))).upcoming).toEqual([]);
    expect((await t.sessions(person('sam')))[0]).toMatchObject({
      spotsLeft: 11,
      bookedByMe: false,
    });
  });

  it('holds back students who join after the coach turns on approval', async () => {
    const t = await setup();
    const early = person('early');
    await t.send(early, 'GET', '/me'); // joined before approval was on
    const rules = {
      cancelCutoffHours: 12,
      bookingClosesMinutesBefore: 0,
      approveNewStudents: true,
    };
    expect((await t.send(staff, 'PUT', '/admin/settings/booking', rules)).status).toBe(403);
    expect((await t.send(owner, 'PUT', '/admin/settings/booking', rules)).status).toBe(200);
    expect(await (await t.send(owner, 'GET', '/admin/settings/booking')).json()).toEqual(rules);
    t.clock.advance(60_000);

    const late = person('late');
    expect(await (await t.send(late, 'GET', '/me')).json()).toMatchObject({
      awaitingApproval: true,
    });
    expect(await (await t.book(late, t.slots[0] as string)).json()).toEqual({
      error: 'awaiting-approval',
    });
    expect((await t.book(early, t.slots[0] as string)).status).toBe(201);

    expect((await t.send(late, 'POST', '/admin/students/late/approve')).status).toBe(403);
    expect((await t.send(staff, 'POST', '/admin/students/late/approve')).status).toBe(200);
    expect(await (await t.send(late, 'GET', '/me')).json()).toMatchObject({
      awaitingApproval: false,
    });
    expect((await t.book(late, t.slots[0] as string)).status).toBe(201);
    expect((await t.send(staff, 'POST', '/admin/students/nobody/approve')).status).toBe(404);

    const bad = await t.send(owner, 'PUT', '/admin/settings/booking', { cancelCutoffHours: -1 });
    expect((await bad.json()) as unknown).toMatchObject({ error: 'invalid' });
  });

  it('shows a student only their own inbox, and what is new since they last read it', async () => {
    const t = await setup();
    const linh = person('linh');
    const message = (id: string, sentAt: string) => ({
      messageId: id,
      sentAt,
      type: 'session.cancelled',
      title: 'Session cancelled',
      body: 'Squad on Tue is cancelled.',
      url: '/bookings',
    });
    await t.inbox.deliver('default', 'linh', message('m1', '2026-12-01T01:00:00.000Z'));
    await t.inbox.deliver('default', 'linh', message('m2', '2026-12-01T02:00:00.000Z'));
    await t.inbox.deliver('default', 'sam', message('m3', '2026-12-01T03:00:00.000Z'));
    const inbox = async () => (await t.send(linh, 'GET', '/me/inbox')).json();

    expect(await inbox()).toMatchObject({
      unread: 2,
      seenAt: null,
      timeZone: 'Australia/Sydney',
      messages: [{ messageId: 'm2' }, { messageId: 'm1' }],
    });
    const seen = (upTo: unknown) => t.send(linh, 'POST', '/me/inbox/seen', { upTo });
    expect((await seen('yesterday')).status).toBe(400);
    expect((await seen('2026-12-01T01:00:00.000Z')).status).toBe(204);
    expect(await inbox()).toMatchObject({ unread: 1, seenAt: '2026-12-01T01:00:00.000Z' });
    // Another tab that read less can't make messages new again.
    await seen('2026-12-01T02:00:00.000Z');
    await seen('2026-12-01T00:00:00.000Z');
    expect(await inbox()).toMatchObject({ unread: 0, seenAt: '2026-12-01T02:00:00.000Z' });
  });

  describe('invoices', () => {
    type Invoice = {
      reference: string;
      status: string;
      totalCents: number;
      dueAt: string;
      lines: Array<{ description: string }>;
    };
    const invoices = async (t: Awaited<ReturnType<typeof setup>>, user: string) =>
      (await (await t.send(user, 'GET', '/me/invoices')).json()) as Invoice[];

    it('raises an invoice with each booking, and takes a cancelled session off it', async () => {
      const t = await setup();
      const linh = person('linh');
      const [first] = t.slots as [string];
      await t.book(linh, first);
      t.clock.advance(60_000);
      const whole = await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
      expect(await whole.json()).toMatchObject({
        invoice: { reference: expect.stringMatching(/^RC-\d{4}$/) },
      });
      const [term, single] = await invoices(t, linh);
      expect(single).toMatchObject({ status: 'unpaid', totalCents: 2500, dueAt: first });
      expect(term?.totalCents).toBe(4 * 2500);
      expect(term?.lines).toHaveLength(4);
      expect(term?.reference).not.toBe(single?.reference);

      await t.cancel(linh, first);
      expect((await invoices(t, linh)).map((i) => i.status)).toEqual(['unpaid', 'void']);
      expect(await invoices(t, person('sam'))).toEqual([]);
    });

    it("shows one of the student's own invoices with the coach's payment details", async () => {
      const t = await setup();
      const details = {
        payId: '0412 345 678',
        bankAccount: { accountName: 'Coach Linh', bsb: '062000', accountNumber: '12345678' },
      };
      expect((await t.send(staff, 'PUT', '/admin/settings/payment', details)).status).toBe(403);
      const bad = await t.send(owner, 'PUT', '/admin/settings/payment', { payId: 'nope' });
      expect(await bad.json()).toEqual({ error: 'invalid', fields: ['payId'] });
      expect((await t.send(owner, 'PUT', '/admin/settings/payment', details)).status).toBe(200);
      const payTo = {
        payId: '0412345678',
        bankAccount: { accountName: 'Coach Linh', bsb: '062-000', accountNumber: '12345678' },
      };
      expect(await (await t.send(owner, 'GET', '/admin/settings/payment')).json()).toEqual(payTo);
      expect((await t.send(person('linh'), 'GET', '/admin/settings/payment')).status).toBe(403);

      const linh = person('linh');
      const [first] = t.slots as [string];
      await t.book(linh, first);
      const [listed] = await invoices(t, linh);
      expect(listed).toMatchObject({ overdue: false, timeZone: 'Australia/Sydney' });
      const id = (listed as Invoice & { invoiceId: string }).invoiceId;
      const one = await t.send(linh, 'GET', `/me/invoices/${id}`);
      expect(await one.json()).toMatchObject({ reference: listed?.reference, payTo });
      // Someone else's invoice is not found, as if it didn't exist.
      expect((await t.send(person('sam'), 'GET', `/me/invoices/${id}`)).status).toBe(404);

      // Once the session starts, money still owed is overdue.
      t.clock.advance(Date.parse(first) - Date.parse('2026-12-01T00:00:00.000Z') + 1);
      expect((await invoices(t, linh))[0]).toMatchObject({ overdue: true });
    });

    it('records payments and refunds once each, and the balance follows', async () => {
      const t = await setup();
      const linh = person('linh');
      await t.send(linh, 'GET', '/me');
      const [first] = t.slots as [string];
      await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
      const [inv] = await invoices(t, linh);
      const id = (inv as Invoice & { invoiceId: string }).invoiceId;
      expect(inv?.totalCents).toBe(12_500);
      const pay = (user: string, kind: string, entryId: string, amountCents: number, more = {}) =>
        t.send(user, 'POST', `/admin/students/linh/invoices/${id}/${kind}`, {
          entryId,
          amountCents,
          method: 'cash',
          note: 'at the court',
          ...more,
        });

      // Staff take $40 cash; a double tap records it once.
      const first40 = await pay(staff, 'payments', 'entry-0001', 4000);
      expect(first40.status).toBe(201);
      expect(await first40.json()).toMatchObject({ status: 'part_paid', paidCents: 4000 });
      const again = await pay(staff, 'payments', 'entry-0001', 4000);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ paidCents: 4000 });

      // The rest by bank transfer settles it; a cent too many goes to credit.
      const rest = await pay(owner, 'payments', 'entry-0002', 8500, { method: 'bank_transfer' });
      expect(await rest.json()).toMatchObject({ status: 'paid', paidCents: 12_500 });
      expect(await (await pay(owner, 'payments', 'entry-0003', 1)).json()).toMatchObject({
        status: 'paid',
        paidCents: 12_500,
      });
      const credit = await (await t.send(linh, 'GET', '/me/credit')).json();
      expect(credit).toMatchObject({ balanceCents: 1, entries: [{ reason: 'overpayment' }] });

      // Only the coach refunds, and never more than was paid.
      expect((await pay(staff, 'refunds', 'entry-0004', 1)).status).toBe(403);
      const tooMuch = await pay(owner, 'refunds', 'entry-0004', 12_501);
      expect(await tooMuch.json()).toEqual({ error: 'more-than-paid' });
      expect(await (await pay(owner, 'refunds', 'entry-0005', 2500)).json()).toMatchObject({
        status: 'part_paid',
        paidCents: 10_000,
      });

      // Students can't record money. A cancel takes its session off: $100 paid now covers it.
      expect((await pay(linh, 'payments', 'entry-0006', 100)).status).toBe(403);
      await t.cancel(linh, first);
      const mine = (await invoices(t, linh))[0] as Invoice & {
        paidCents: number;
        entries: object[];
      };
      expect(mine).toMatchObject({ status: 'paid', totalCents: 10_000, paidCents: 10_000 });
      // The student sees each entry, without the coach's notes or who recorded it.
      expect(mine.entries).toEqual([
        {
          entryId: 'entry-0001',
          amountCents: 4000,
          method: 'cash',
          recordedAt: expect.any(String),
        },
        expect.objectContaining({ entryId: 'entry-0002', method: 'bank_transfer' }),
        expect.objectContaining({ entryId: 'entry-0003' }),
        expect.objectContaining({ entryId: 'over-entry-0003', amountCents: -1, method: 'credit' }),
        expect.objectContaining({ entryId: 'entry-0005', amountCents: -2500 }),
      ]);

      const view = await t.send(staff, 'GET', '/admin/students/linh/invoices');
      expect(await view.json()).toMatchObject({
        student: { userId: 'linh', email: 'linh@example.com' },
        invoices: [
          {
            invoiceId: id,
            entries: expect.arrayContaining([
              expect.objectContaining({
                note: 'at the court',
                recordedBy: 'alex',
                recordedByName: expect.any(String),
              }),
            ]),
          },
        ],
      });
      expect((await t.send(linh, 'GET', '/admin/students/linh/invoices')).status).toBe(403);
      expect((await t.send(staff, 'GET', '/admin/students/nobody/invoices')).status).toBe(404);
    });

    it('refuses a payment that is malformed, for no invoice, or on a void one', async () => {
      const t = await setup();
      const linh = person('linh');
      const [first] = t.slots as [string];
      await t.book(linh, first);
      const [inv] = await invoices(t, linh);
      const url = `/admin/students/linh/invoices/${(inv as Invoice & { invoiceId: string }).invoiceId}/payments`;
      const form = { entryId: 'entry-0001', amountCents: 2500, method: 'cash' };
      const bad = await t.send(owner, 'POST', url, { ...form, amountCents: 25.5, method: 'card' });
      expect(await bad.json()).toEqual({ error: 'invalid', fields: ['amountCents', 'method'] });
      const elsewhere = '/admin/students/sam/invoices/nope/payments';
      expect((await t.send(owner, 'POST', elsewhere, form)).status).toBe(404);
      await t.cancel(linh, first);
      const onVoid = await t.send(owner, 'POST', url, form);
      expect(onVoid.status).toBe(409);
      expect(await onVoid.json()).toEqual({ error: 'void' });
    });

    it('turns paid sessions that are cancelled into credit, used by the next booking', async () => {
      const t = await setup();
      const linh = person('linh');
      const [first, second] = t.slots as [string, string];
      type Credit = { balanceCents: number; currency: string; entries: object[] };
      const credit = async () => (await (await t.send(linh, 'GET', '/me/credit')).json()) as Credit;
      const idOf = async () =>
        ((await invoices(t, linh))[0] as Invoice & { invoiceId: string }).invoiceId;
      const form = (entryId: string, amountCents: number) => ({
        entryId,
        amountCents,
        method: 'cash',
        note: 'see you next term',
      });

      // Paid, then cancelled by the student: the invoice is void and the $25 is credit.
      await t.book(linh, first);
      const paidFor = await idOf();
      await t.send(owner, 'POST', `/admin/students/linh/invoices/${paidFor}/payments`, {
        ...form('entry-0001', 2500),
        note: null,
      });
      t.clock.advance(60_000);
      await t.cancel(linh, first);
      expect((await invoices(t, linh))[0]).toMatchObject({
        status: 'void',
        paidCents: 0,
        entries: [
          expect.objectContaining({ amountCents: 2500, method: 'cash' }),
          expect.objectContaining({ amountCents: -2500, method: 'credit' }),
        ],
      });
      expect(await credit()).toEqual({
        balanceCents: 2500,
        currency: 'AUD',
        timeZone: 'Australia/Sydney',
        entries: [
          {
            entryId: expect.any(String),
            amountCents: 2500,
            reason: 'cancellation',
            invoiceId: paidFor,
            method: null,
            recordedAt: expect.any(String),
          },
        ],
      });

      // The next booking is paid from it.
      t.clock.advance(60_000);
      await t.book(linh, second);
      expect((await invoices(t, linh))[0]).toMatchObject({
        status: 'paid',
        paidCents: 2500,
        entries: [expect.objectContaining({ amountCents: 2500, method: 'credit' })],
      });
      expect((await credit()).balanceCents).toBe(0);

      // The coach cancels that session: credit again, once, however often it is cancelled.
      t.clock.advance(60_000);
      const cancelSecond = `/admin/classes/${t.classId}/sessions/${encodeURIComponent(second)}/cancel`;
      expect((await t.send(owner, 'POST', cancelSecond)).status).toBe(200);
      expect((await t.send(owner, 'POST', cancelSecond)).status).toBe(409);
      expect((await invoices(t, linh))[0]).toMatchObject({ status: 'void', paidCents: 0 });
      expect((await credit()).balanceCents).toBe(2500);

      // Only the coach pays credit back, never more than there is, and a resend once.
      const refunds = '/admin/students/linh/credit/refunds';
      expect((await t.send(staff, 'POST', refunds, form('refund-0001', 1000))).status).toBe(403);
      const tooMuch = await t.send(owner, 'POST', refunds, form('refund-0001', 2501));
      expect([tooMuch.status, await tooMuch.json()]).toEqual([409, { error: 'more-than-credit' }]);
      const refunded = await t.send(owner, 'POST', refunds, form('refund-0001', 1000));
      expect([refunded.status, await refunded.json()]).toEqual([201, { balanceCents: 1500 }]);
      const resent = await t.send(owner, 'POST', refunds, form('refund-0001', 1000));
      expect([resent.status, await resent.json()]).toEqual([200, { balanceCents: 1500 }]);
      expect(
        (
          await t.send(
            owner,
            'POST',
            '/admin/students/nobody/credit/refunds',
            form('refund-0002', 1),
          )
        ).status,
      ).toBe(404);

      // What is left goes towards the whole term (first is free again; second is cancelled).
      t.clock.advance(60_000);
      await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
      expect((await invoices(t, linh))[0]).toMatchObject({
        status: 'part_paid',
        totalCents: 4 * 2500,
        paidCents: 1500,
      });
      expect((await credit()).balanceCents).toBe(0);

      // Staff see the credit, the coach's note on the refund and who made it.
      const view = (await (await t.send(staff, 'GET', '/admin/students/linh/invoices')).json()) as {
        credit: Credit;
      };
      expect(view.credit.entries).toEqual([
        expect.objectContaining({ reason: 'cancellation', recordedByName: null }),
        expect.objectContaining({ reason: 'booking', amountCents: -2500 }),
        expect.objectContaining({ reason: 'cancellation', amountCents: 2500 }),
        expect.objectContaining({
          reason: 'refund',
          amountCents: -1000,
          method: 'cash',
          note: 'see you next term',
          recordedBy: 'coach',
          recordedByName: expect.any(String),
        }),
        expect.objectContaining({ reason: 'booking', amountCents: -1500 }),
      ]);
      // The student doesn't see the note.
      expect(JSON.stringify(await credit())).not.toContain('see you next term');
    });

    it('sells class packs that work once paid, until they expire', async () => {
      const t = await setup();
      const linh = person('linh');
      const form = { name: { en: 'Ten pack' }, sessions: 10, priceCents: 20000, validityDays: 180 };
      expect((await t.send(staff, 'POST', '/admin/packs', form)).status).toBe(403);
      const bad = await t.send(owner, 'POST', '/admin/packs', { ...form, sessions: 0 });
      expect(await bad.json()).toEqual({ error: 'invalid', fields: ['sessions'] });
      const created = await t.send(owner, 'POST', '/admin/packs', form);
      expect(created.status).toBe(201);
      const { packId } = (await created.json()) as { packId: string };
      await t.send(owner, 'POST', '/admin/packs', { ...form, name: { en: 'Old' }, active: false });

      type Packs = {
        forSale: Array<{ packId: string; name: { en: string } }>;
        mine: Array<{ state: string; sessionsLeft: number; expiresAt: string }>;
      };
      const packs = async () => (await (await t.send(linh, 'GET', '/packs')).json()) as Packs;
      expect((await packs()).forSale).toEqual([
        expect.objectContaining({ packId, name: { en: 'Ten pack', vi: null }, currency: 'AUD' }),
      ]);

      // Bought once, however often the tap is sent; it waits for its invoice to be paid.
      const buy = (holdingId: string, id = packId) =>
        t.send(linh, 'POST', `/packs/${id}/buy`, { holdingId });
      const first = await buy('holding-0001');
      expect(first.status).toBe(201);
      const { invoice } = (await first.json()) as {
        invoice: { invoiceId: string; reference: string };
      };
      expect(invoice.reference).toMatch(/^RC-\d{4}$/);
      expect((await buy('holding-0001')).status).toBe(200);
      expect((await buy('bad')).status).toBe(400);
      expect((await buy('holding-0002', 'nope')).status).toBe(404);
      const old = (await (await t.send(owner, 'GET', '/admin/packs')).json()) as Array<{
        packId: string;
        active: boolean;
      }>;
      const offSale = old.find((p) => !p.active)?.packId as string;
      expect(await (await buy('holding-0003', offSale)).json()).toEqual({ error: 'not-on-sale' });
      expect((await packs()).mine).toEqual([
        expect.objectContaining({
          state: 'awaiting-payment',
          sessionsLeft: 10,
          expiresAt: '2027-05-30T00:00:00.000Z',
        }),
      ]);
      expect((await invoices(t, linh))[0]).toMatchObject({
        totalCents: 20000,
        lines: [{ description: 'Ten pack, 10 sessions' }],
      });

      await t.send(owner, 'POST', `/admin/students/linh/invoices/${invoice.invoiceId}/payments`, {
        entryId: 'entry-0001',
        amountCents: 20000,
        method: 'cash',
      });
      expect((await packs()).mine[0]?.state).toBe('active');
      t.clock.advance(181 * 24 * 60 * 60 * 1000);
      expect((await packs()).mine[0]?.state).toBe('expired');
    });

    it('books with a session from a paid pack, and gives it back on a cancel', async () => {
      const t = await setup();
      const linh = person('linh');
      const [first, second, third] = t.slots as [string, string, string];
      const created = await t.send(owner, 'POST', '/admin/packs', {
        name: { en: 'Two pack' },
        sessions: 2,
        priceCents: 4500,
        validityDays: 30,
      });
      const { packId } = (await created.json()) as { packId: string };
      const bought = await t.send(linh, 'POST', `/packs/${packId}/buy`, {
        holdingId: 'holding-0001',
      });
      const { invoice } = (await bought.json()) as { invoice: { invoiceId: string } };
      const left = async () =>
        (
          (await (await t.send(linh, 'GET', '/packs')).json()) as {
            mine: Array<{ sessionsLeft: number }>;
          }
        ).mine[0]?.sessionsLeft;

      // Not paid yet: the booking is invoiced as usual.
      expect(await (await t.book(linh, first)).json()).toMatchObject({ pack: null });
      await t.cancel(linh, first);
      const pay = (entryId: string, amountCents: number, kind = 'payments') =>
        t.send(owner, 'POST', `/admin/students/linh/invoices/${invoice.invoiceId}/${kind}`, {
          entryId,
          amountCents,
          method: 'cash',
        });
      await pay('entry-0001', 4500);

      const count = (await invoices(t, linh)).length;
      const booked = await t.book(linh, first);
      expect([booked.status, await booked.json()]).toEqual([
        201,
        expect.objectContaining({ pack: 'holding-0001', invoice: null }),
      ]);
      expect(await invoices(t, linh)).toHaveLength(count);
      expect(await left()).toBe(1);
      await t.cancel(linh, first);
      expect(await left()).toBe(2);

      // The coach cancelling gives it back too, once.
      await t.book(linh, second);
      const url = `/admin/classes/${t.classId}/sessions/${encodeURIComponent(second)}/cancel`;
      await t.send(owner, 'POST', url);
      await t.send(owner, 'POST', url);
      expect(await left()).toBe(2);

      // A refund takes the pack's invoice below paid: the pack waits, and booking is invoiced.
      await pay('entry-0002', 100, 'refunds');
      expect(await (await t.book(linh, third)).json()).toMatchObject({ pack: null });
      expect(await left()).toBe(2);
    });

    it('lists what is owed for staff, and exports invoices as a spreadsheet for the coach', async () => {
      const t = await setup();
      const [linh, sam, mai] = [person('linh'), person('sam'), person('mai')];
      const [first, second] = t.slots as [string, string];
      for (const p of [linh, sam, mai]) await t.send(p, 'GET', '/me');
      await t.book(linh, second);
      await t.book(sam, first);
      await t.book(mai, first);
      const idOf = async (user: string) =>
        ((await invoices(t, person(user)))[0] as Invoice & { invoiceId: string }).invoiceId;
      const pay = async (user: string, cents: number) =>
        t.send(owner, 'POST', `/admin/students/${user}/invoices/${await idOf(user)}/payments`, {
          entryId: `entry-${user}-0001`,
          amountCents: cents,
          method: 'cash',
        });
      await pay('sam', 1000);
      await pay('mai', 2500);

      expect((await t.send(linh, 'GET', '/admin/invoices/unpaid')).status).toBe(403);
      const unpaid = (await (await t.send(staff, 'GET', '/admin/invoices/unpaid')).json()) as {
        invoices: Array<{ studentEmail: string }>;
      };
      expect(unpaid).toMatchObject({
        timeZone: 'Australia/Sydney',
        invoices: [
          { userId: 'sam', status: 'part_paid', owingCents: 1500, dueAt: first, overdue: false },
          { userId: 'linh', status: 'unpaid', owingCents: 2500, dueAt: second },
        ],
      });
      expect(unpaid.invoices[0]?.studentEmail).toBe('sam@example.com');

      expect((await t.send(staff, 'GET', '/admin/invoices/export.csv')).status).toBe(403);
      const CRLF = String.fromCharCode(13, 10);
      const all = await t.send(owner, 'GET', '/admin/invoices/export.csv');
      expect(all.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(all.headers.get('content-disposition')).toBe(
        'attachment; filename="invoices-2026-12-01.csv"',
      );
      // UTF-8 with a byte order mark, so Excel reads Vietnamese names right. (text() drops it.)
      const bytes = new Uint8Array(await all.clone().arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const lines = (await all.text()).split(CRLF);
      expect(lines[0]).toBe('Reference,Student,Email,Issued,Due,Status,Total,Paid,Owing,Currency');
      // Sam and Mai are due at the same time, so only Linh's place (due last) is fixed.
      const rows = lines.slice(1, -1).map((l) => l.split(',').slice(2).join(','));
      expect(rows[2]).toMatch(/^linh@example.com,.*,unpaid,25.00,0.00,25.00,AUD$/);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^sam@example.com,.*,part_paid,25.00,10.00,15.00,AUD$/),
          expect.stringMatching(/^mai@example.com,.*,paid,25.00,25.00,0.00,AUD$/),
          expect.stringMatching(/^linh@example.com,.*,unpaid,25.00,0.00,25.00,AUD$/),
        ]),
      );
      expect(rows).toHaveLength(3);
      const owed = await (
        await t.send(owner, 'GET', '/admin/invoices/export.csv?scope=unpaid')
      ).text();
      expect(owed.split(CRLF)).toHaveLength(4);
    });

    it('sells a class priced per term by the whole term only, once', async () => {
      const t = await setup(5);
      await t.send(owner, 'PATCH', `/admin/classes/${t.classId}`, {
        price: { cents: 9000, per: 'term' },
      });
      const linh = person('linh');
      const [first] = t.slots as [string];
      expect((await t.sessions(linh))[0]).toMatchObject({ termOnly: true });
      expect(await (await t.book(linh, first)).json()).toEqual({ error: 'term-only' });
      const join = await t.send(linh, 'POST', '/waitlist', { classId: t.classId, slot: first });
      expect(await join.json()).toEqual({ error: 'term-only' });

      expect((await t.send(linh, 'POST', '/bookings/term', { classId: t.classId })).status).toBe(
        201,
      );
      expect(await invoices(t, linh)).toMatchObject([
        { totalCents: 9000, lines: [{ description: 'Beginners, whole term' }] },
      ]);
      // Cancelling one session leaves a term invoice as it is, and the term can't be bought twice.
      await t.cancel(linh, first);
      const again = await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
      expect(await again.json()).toEqual({ error: 'already-booked' });
      expect(await invoices(t, linh)).toMatchObject([{ status: 'unpaid', totalCents: 9000 }]);
    });

    it("credits a term student that session's share when the coach cancels it", async () => {
      const t = await setup(5);
      await t.send(owner, 'PATCH', `/admin/classes/${t.classId}`, {
        price: { cents: 9000, per: 'term' },
      });
      const linh = person('linh');
      await t.send(linh, 'POST', '/bookings/term', { classId: t.classId });
      const [inv] = (await invoices(t, linh)) as Array<Invoice & { invoiceId: string }>;
      const n = t.slots.length;
      await t.send(owner, 'POST', `/admin/students/linh/invoices/${inv?.invoiceId}/payments`, {
        entryId: 'entry-0001',
        amountCents: 9000,
        method: 'cash',
      });
      const [, second] = t.slots as [string, string];
      const url = `/admin/classes/${t.classId}/sessions/${encodeURIComponent(second)}/cancel`;
      expect((await t.send(owner, 'POST', url)).status).toBe(200);
      await t.send(owner, 'POST', url); // a repeat credits nothing more

      const share = Math.floor(9000 / n);
      expect((await invoices(t, linh))[0]).toMatchObject({
        status: 'paid',
        totalCents: 9000 - share,
        lines: [
          { description: 'Beginners, whole term' },
          { description: expect.stringMatching(/^Beginners, \d{4}-\d{2}-\d{2}, cancelled$/) },
        ],
      });
      const credit = await (await t.send(linh, 'GET', '/me/credit')).json();
      expect(credit).toMatchObject({ balanceCents: share, entries: [{ reason: 'cancellation' }] });
    });

    it('bills the student who gets a seat from the waitlist, and nothing for a free class', async () => {
      const t = await setup(1);
      const [first, second] = t.slots as [string, string];
      await t.book(person('sam'), first);
      await t.send(person('linh'), 'POST', '/waitlist', { classId: t.classId, slot: first });
      await t.cancel(person('sam'), first);
      expect(await invoices(t, person('linh'))).toMatchObject([
        { status: 'unpaid', totalCents: 2500, dueAt: first },
      ]);

      await t.send(owner, 'PATCH', `/admin/classes/${t.classId}`, {
        price: { cents: 0, per: 'session' },
      });
      expect((await t.book(person('an'), second)).status).toBe(201);
      expect(await invoices(t, person('an'))).toEqual([]);
    });
  });

  describe('roster and attendance', () => {
    it('lets coach and staff tick attendance; a replayed or older tick changes nothing', async () => {
      const t = await setup();
      const first = t.slots[0] as string;
      for (const id of ['sam', 'linh']) {
        await t.send(person(id), 'GET', '/me');
        await t.book(person(id), first);
      }
      const base = `/admin/classes/${t.classId}/sessions/${encodeURIComponent(first)}`;
      expect((await t.send(person('linh'), 'GET', `${base}/roster`)).status).toBe(403);
      const roster = async () =>
        (await (await t.send(staff, 'GET', `${base}/roster`)).json()) as {
          session: { slot: string; className: { en: string } };
          students: Array<{ userId: string; attended: boolean | null }>;
        };
      expect(await roster()).toMatchObject({
        session: { slot: first, className: { en: 'Beginners' } },
        students: [
          { userId: 'linh', attended: null },
          { userId: 'sam', attended: null },
        ],
      });

      const tick = (userId: string, attended: boolean, at: string) =>
        t.send(staff, 'POST', `${base}/attendance`, { ticks: [{ userId, attended, at }] });
      const outcome = async (r: Response | Promise<Response>) =>
        ((await (await r).json()) as { results: Array<{ outcome: string }> }).results[0]?.outcome;
      expect(await outcome(tick('linh', true, '2026-11-30T23:00:00.000Z'))).toBe('saved');
      expect(await outcome(tick('linh', true, '2026-11-30T23:00:00.000Z'))).toBe('unchanged');
      expect(await outcome(tick('linh', false, '2026-11-30T22:00:00.000Z'))).toBe('unchanged');
      expect(await outcome(tick('nobody', true, '2026-11-30T23:00:00.000Z'))).toBe('not-booked');
      expect((await roster()).students).toMatchObject([
        { userId: 'linh', attended: true },
        { userId: 'sam', attended: null },
      ]);

      expect((await t.send(staff, 'POST', `${base}/attendance`, { ticks: [] })).status).toBe(400);
      const other = `/admin/classes/${t.classId}/sessions/nope`;
      expect((await t.send(staff, 'GET', `${other}/roster`)).status).toBe(404);
      const missing = await t.send(staff, 'POST', `${other}/attendance`, {
        ticks: [{ userId: 'linh', attended: true, at: '2026-11-30T23:00:00.000Z' }],
      });
      expect(missing.status).toBe(404);
      await t.send(owner, 'POST', `${base}/cancel`);
      expect((await tick('sam', true, '2026-11-30T23:30:00.000Z')).status).toBe(409);
    });
  });

  describe('waitlist', () => {
    const join = (t: Awaited<ReturnType<typeof setup>>, user: string, slot: string) =>
      t.send(user, 'POST', '/waitlist', { classId: t.classId, slot });

    it('queues students for a full session and gives the next one a freed seat', async () => {
      const t = await setup(1);
      const first = t.slots[0] as string;
      const [sam, linh, an] = [person('sam'), person('linh'), person('an')];
      const early = await join(t, linh, first);
      expect([early.status, await early.json()]).toEqual([409, { error: 'not-full' }]);

      await t.book(sam, first);
      expect((await join(t, linh, first)).status).toBe(201);
      t.clock.advance(1000);
      expect((await join(t, an, first)).status).toBe(201);
      expect(await (await join(t, an, first)).json()).toEqual({ error: 'already-waiting' });
      expect(await (await join(t, sam, first)).json()).toEqual({ error: 'already-booked' });
      expect((await t.sessions(an))[0]).toMatchObject({
        spotsLeft: 0,
        waiting: 2,
        waitlistPlace: 2,
      });
      expect((await (await t.send(an, 'GET', '/me/bookings')).json()) as unknown).toMatchObject({
        waitlist: [{ slot: first, place: 2, className: { en: 'Beginners' } }],
      });

      const freed = await t.cancel(sam, first);
      expect(await freed.json()).toMatchObject({ promoted: { userId: 'linh' } });
      expect((await t.mine(linh)).upcoming).toMatchObject([{ slot: first }]);
      expect((await t.sessions(an))[0]).toMatchObject({
        spotsLeft: 0,
        waiting: 1,
        waitlistPlace: 1,
      });

      const leave = `/waitlist/${t.classId}/${encodeURIComponent(first)}`;
      expect((await t.send(an, 'DELETE', leave)).status).toBe(200);
      expect((await t.send(an, 'DELETE', leave)).status).toBe(404);
      expect(await (await t.cancel(linh, first)).json()).toMatchObject({ promoted: null });
      expect((await t.sessions(an))[0]).toMatchObject({
        spotsLeft: 1,
        waiting: 0,
        waitlistPlace: null,
      });
    });

    it('has the same gate as booking', async () => {
      const t = await setup(1);
      const first = t.slots[0] as string;
      await t.book(person('sam'), first);
      const bad = await t.send(person('linh'), 'POST', '/waitlist', { classId: t.classId });
      expect(bad.status).toBe(400);
      const missing = await t.send(person('linh'), 'POST', '/waitlist', {
        classId: t.classId,
        slot: 'x',
      });
      expect(missing.status).toBe(404);
      t.clock.advance(Date.parse(first) - Date.parse('2026-12-01T00:00:00.000Z'));
      expect(await (await join(t, person('linh'), first)).json()).toEqual({ error: 'closed' });
    });

    it('gives seats the coach adds to the students already waiting', async () => {
      const t = await setup(1);
      const first = t.slots[0] as string;
      await t.book(person('sam'), first);
      await join(t, person('linh'), first);
      t.clock.advance(1000);
      await join(t, person('an'), first);
      t.clock.advance(1000);
      await join(t, person('bao'), first);

      const raised = await t.send(owner, 'PATCH', `/admin/classes/${t.classId}`, { capacity: 3 });
      expect(raised.status).toBe(200);
      expect((await t.mine(person('linh'))).upcoming).toMatchObject([{ slot: first }]);
      expect((await t.mine(person('an'))).upcoming).toMatchObject([{ slot: first }]);
      expect((await t.sessions(person('bao')))[0]).toMatchObject({
        spotsLeft: 0,
        waiting: 1,
        waitlistPlace: 1,
      });
    });
  });
});
