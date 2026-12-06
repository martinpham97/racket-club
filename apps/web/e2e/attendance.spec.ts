import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { as, coach, createClass, onboard, signIn } from './helpers';

test('the coach ticks attendance offline, goes back online, and each tick is saved once', async ({
  page,
  context,
}) => {
  const name = `Juniors ${randomUUID().slice(0, 8)}`;
  const { class: cls, sessions } = await createClass(page.request, name, 5);
  const slot = sessions[0]?.slot ?? '';
  const students = [
    await onboard(page.request, 'Minh Tran'),
    await onboard(page.request, 'Anh Le'),
  ];
  for (const s of students) {
    const booked = await page.request.post('/api/bookings', {
      ...as(s),
      data: { classId: cls.classId, slot },
    });
    expect(booked.status()).toBe(201);
  }

  // Every answer the server gives to a tick, to check nothing is saved twice.
  const outcomes: Array<{ userId: string; outcome: string }> = [];
  page.on('response', async (res) => {
    if (res.url().endsWith('/attendance') && res.ok()) {
      outcomes.push(...((await res.json()) as { results: typeof outcomes }).results);
    }
  });

  await signIn(page, coach);
  await page.goto(`/admin/schedule/${cls.classId}`);
  await page.getByTestId('session').first().getByRole('link', { name: 'Roster' }).click();
  const roster = page.getByTestId('roster');
  await expect(roster.getByTestId('roster-student').locator('label')).toHaveText([
    'Anh Le',
    'Minh Tran',
  ]);
  await expect(roster).toContainText('0 of 2 here');
  await expect(roster.getByRole('status')).toHaveText('All ticks saved.');

  // No reception at the court.
  await context.setOffline(true);
  await roster.getByRole('checkbox', { name: 'Minh Tran' }).check();
  await roster.getByRole('checkbox', { name: 'Anh Le' }).check();
  await expect(roster).toContainText('2 of 2 here');
  await expect(roster.getByRole('status')).toHaveText(
    '2 ticks are saved on this phone and will sync when you are back online.',
  );
  expect(outcomes).toEqual([]);

  await context.setOffline(false);
  await expect(roster.getByRole('status')).toHaveText('All ticks saved.');
  expect(
    outcomes
      .filter((o) => o.outcome === 'saved')
      .map((o) => o.userId)
      .sort(),
  ).toEqual(students.map((s) => s.id).sort());

  // Back from the server, and the ticks are there; nothing more is sent.
  await page.reload();
  await expect(roster).toContainText('2 of 2 here');
  await expect(roster.getByRole('checkbox', { name: 'Minh Tran' })).toBeChecked();
  await expect(roster.getByRole('checkbox', { name: 'Anh Le' })).toBeChecked();
  const saved = outcomes.filter((o) => o.outcome === 'saved');
  expect(saved).toHaveLength(2);
});
