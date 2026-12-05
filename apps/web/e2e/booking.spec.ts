import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

const SYDNEY = 'Australia/Sydney';
const coach = { id: 'coach', email: 'coach@example.com', roles: ['owner'] };

/** A wall-clock date and time in Sydney, `hoursAhead` from now, as the API's forms take them. */
function sydney(hoursAhead: number) {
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

const as = (user: object) => ({
  headers: { 'x-mock-user': JSON.stringify(user), 'content-type': 'application/json' },
});

/** A weekly class whose three sessions start 2, 9 and 16 days from now, all in the next weeks. */
async function createClass(request: APIRequestContext, name: string, capacity: number) {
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

/** A student the API has never seen, onboarded, signed in on `page`. */
async function newStudent(page: Page) {
  const id = `e2e-${randomUUID()}`;
  const user = { id, email: `${id}@example.com`, roles: ['student'] };
  const done = await page.request.put('/api/me/onboarding', {
    ...as(user),
    data: {
      name: 'Linh Nguyen',
      phone: '0412 345 678',
      skillLevel: 'beginner',
      locale: 'en',
      emergencyContact: { name: 'Bao Nguyen', phone: '0412 000 111' },
      junior: false,
      guardian: null,
    },
  });
  expect(done.ok()).toBe(true);
  await page.addInitScript((u) => sessionStorage.setItem('rc.mockUser', JSON.stringify(u)), user);
  return user;
}

test('a student books, sees it in My bookings, cancels before the cut-off and not after', async ({
  page,
}) => {
  const name = `Beginners ${randomUUID().slice(0, 8)}`;
  const { class: cls } = await createClass(page.request, name, 12);
  // A one-off three hours from now: inside the default 24-hour cut-off.
  const soon = sydney(3);
  const added = await page.request.post(`/api/admin/classes/${cls.classId}/sessions`, {
    ...as(coach),
    data: { date: soon.date, startTime: soon.time },
  });
  expect(added.status()).toBe(201);
  await newStudent(page);

  await page.goto('/sessions');
  const cards = page.getByTestId('session-card').filter({ hasText: name });
  await expect(cards).toHaveCount(4);
  // Sessions are in time order: the one-off first, then the weekly ones.
  const weekly = cards.nth(1);
  await expect(weekly).toContainText('12 spots left');
  await weekly.getByRole('button', { name: 'Book' }).click();
  await expect(page.getByRole('status')).toHaveText('Booked. You can find it in My bookings.');
  await expect(cards.nth(1).getByText('Booked', { exact: true })).toBeVisible();
  await cards.nth(0).getByRole('button', { name: 'Book' }).click();
  await expect(cards.nth(0).getByText('Booked', { exact: true })).toBeVisible();

  await page.getByRole('navigation').getByRole('link', { name: 'My bookings' }).click();
  const mine = page.getByTestId('booking').filter({ hasText: name });
  await expect(mine).toHaveCount(2);

  // The one three hours away: past the cut-off, so no cancel, and the app says why.
  await expect(mine.nth(0).getByRole('button', { name: 'Cancel booking' })).toHaveCount(0);
  await expect(mine.nth(0)).toContainText('Too late to cancel here');
  await expect(mine.nth(0)).toContainText('24 hours before the start');

  // The one in two days: cancel, confirm, and it is gone.
  await mine.nth(1).getByRole('button', { name: 'Cancel booking' }).click();
  await mine.nth(1).getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Cancelled. Your spot is free for someone else.',
  );
  await expect(mine).toHaveCount(1);

  // And the seat is back for others.
  await page.getByRole('navigation').getByRole('link', { name: 'Sessions' }).click();
  await expect(cards.nth(1)).toContainText('12 spots left');
});

test('a whole-term booking with one full session books nothing', async ({ page }) => {
  const name = `Squad ${randomUUID().slice(0, 8)}`;
  const { class: cls, sessions } = await createClass(page.request, name, 1);
  // Someone else takes the only seat of the second session.
  const other = { id: `e2e-${randomUUID()}`, email: 'other@example.com', roles: ['student'] };
  const taken = await page.request.post('/api/bookings', {
    ...as(other),
    data: { classId: cls.classId, slot: sessions[1]?.slot },
  });
  expect(taken.status()).toBe(201);
  await newStudent(page);

  await page.goto('/sessions');
  const term = page.getByTestId('term-booking').getByRole('listitem').filter({ hasText: name });
  await term.getByRole('button', { name: 'Book the whole term' }).click();
  await expect(page.getByRole('status')).toContainText('so nothing was booked');
  const cards = page.getByTestId('session-card').filter({ hasText: name });
  await expect(cards.getByText('Booked', { exact: true })).toHaveCount(0);
  await expect(cards.nth(1)).toContainText('Full');

  await page.getByRole('navigation').getByRole('link', { name: 'My bookings' }).click();
  await expect(page.getByTestId('booking').filter({ hasText: name })).toHaveCount(0);
});

test('a whole term books every open session at once', async ({ page }) => {
  const name = `Drills ${randomUUID().slice(0, 8)}`;
  await createClass(page.request, name, 5);
  await newStudent(page);
  await page.goto('/sessions');
  const term = page.getByTestId('term-booking').getByRole('listitem').filter({ hasText: name });
  await term.getByRole('button', { name: 'Book the whole term' }).click();
  await expect(page.getByRole('status')).toHaveText('3 sessions booked.');
  const cards = page.getByTestId('session-card').filter({ hasText: name });
  await expect(cards.getByText('Booked', { exact: true })).toHaveCount(3);
});

test('a student waits for a full session, gets the freed seat, and can leave a waitlist', async ({
  page,
}) => {
  const name = `Smash ${randomUUID().slice(0, 8)}`;
  const { class: cls, sessions } = await createClass(page.request, name, 1);
  // Someone else holds the only seat of the first two sessions.
  const other = { id: `e2e-${randomUUID()}`, email: 'other@example.com', roles: ['student'] };
  for (const s of sessions.slice(0, 2)) {
    const taken = await page.request.post('/api/bookings', {
      ...as(other),
      data: { classId: cls.classId, slot: s.slot },
    });
    expect(taken.status()).toBe(201);
  }
  await newStudent(page);

  await page.goto('/sessions');
  const cards = page.getByTestId('session-card').filter({ hasText: name });
  for (const i of [0, 1]) {
    await cards.nth(i).getByRole('button', { name: 'Join waitlist' }).click();
    await expect(page.getByRole('status')).toHaveText(
      "You're on the waitlist. If a spot frees up, it's booked for you.",
    );
    await expect(cards.nth(i)).toContainText('You are number 1 on the waitlist');
  }

  await page.getByRole('navigation').getByRole('link', { name: 'My bookings' }).click();
  const waiting = page.getByTestId('waitlist-entry').filter({ hasText: name });
  await expect(waiting).toHaveCount(2);
  await expect(page.getByTestId('booking').filter({ hasText: name })).toHaveCount(0);

  // The other student gives up the first session: the seat is booked for us at once.
  const freed = await page.request.delete(
    `/api/bookings/${cls.classId}/${encodeURIComponent(sessions[0]?.slot ?? '')}`,
    as(other),
  );
  expect(freed.status()).toBe(200);
  await page.reload();
  await expect(page.getByTestId('booking').filter({ hasText: name })).toHaveCount(1);
  await expect(waiting).toHaveCount(1);

  await waiting.getByRole('button', { name: 'Leave waitlist' }).click();
  await expect(page.getByRole('status')).toHaveText("You've left the waitlist.");
  await expect(waiting).toHaveCount(0);
  await page.getByRole('navigation').getByRole('link', { name: 'Sessions' }).click();
  await expect(cards.nth(1).getByRole('button', { name: 'Join waitlist' })).toBeVisible();
});
