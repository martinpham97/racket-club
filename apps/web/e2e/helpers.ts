import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page } from '@playwright/test';

const SYDNEY = 'Australia/Sydney';
export const coach = { id: 'coach', email: 'coach@example.com', roles: ['owner'] };

/** A wall-clock date and time in Sydney, `hoursAhead` from now, as the API's forms take them. */
export function sydney(hoursAhead: number) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: SYDNEY,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(Date.now() + hoursAhead * 3_600_000))
      .map((p) => [p.type, p.value]),
  );
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday ?? '');
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday,
  };
}

export const as = (user: object) => ({
  headers: { 'x-mock-user': JSON.stringify(user), 'content-type': 'application/json' },
});

/** A weekly class whose three sessions start 2, 9 and 16 days from now, all in the next weeks. */
export async function createClass(request: APIRequestContext, name: string, capacity: number) {
  const first = sydney(48);
  const res = await request.post('/api/admin/classes', {
    ...as(coach),
    data: {
      name: { en: name },
      venue: 'Sports Hall',
      weekday: first.weekday,
      startTime: '18:00',
      durationMinutes: 90,
      capacity,
      price: { cents: 2500, per: 'session' },
      term: { start: sydney(24).date, end: sydney(24 * 17).date },
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as {
    class: { classId: string };
    sessions: Array<{ slot: string }>;
  };
}

/** A student the API has never seen, onboarded under `name`. */
export async function onboard(request: APIRequestContext, name = 'Linh Nguyen') {
  const id = `e2e-${randomUUID()}`;
  const user = { id, email: `${id}@example.com`, roles: ['student'] };
  const done = await request.put('/api/me/onboarding', {
    ...as(user),
    data: {
      name,
      phone: '0412 345 678',
      skillLevel: 'beginner',
      locale: 'en',
      emergencyContact: { name: 'Bao Nguyen', phone: '0412 000 111' },
      junior: false,
      guardian: null,
    },
  });
  expect(done.ok()).toBe(true);
  return user;
}

/** Sign `user` in on `page` (mock auth) from the next navigation on. */
export async function signIn(page: Page, user: object) {
  await page.addInitScript((u) => sessionStorage.setItem('rc.mockUser', JSON.stringify(u)), user);
}

/** A student the API has never seen, onboarded, signed in on `page`. */
export async function newStudent(page: Page) {
  const user = await onboard(page.request);
  await signIn(page, user);
  return user;
}
