import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';

async function signInAs(page: Page, email: RegExp) {
  await page.goto('/');
  await page.getByRole('button', { name: email }).click();
}

/** Mondays at 6 pm, 4 to 25 March 2030: four sessions, all still to come. */
async function createClass(page: Page, name: string) {
  await page.getByRole('link', { name: 'Admin' }).click();
  await page.getByRole('link', { name: 'New class' }).click();
  const form = page.getByTestId('class-form');
  await form.getByLabel('Class name').fill(name);
  await form.getByLabel('Name in Vietnamese (optional)').fill(`${name} (vi)`);
  await form.getByLabel('Level (optional)').selectOption('beginner');
  await form.getByLabel('Venue').fill('Sports Hall');
  await form.getByLabel('Day').selectOption({ label: 'Monday' });
  await form.getByLabel('Start time').fill('18:00');
  await form.getByLabel('Price').fill('25.50');
  await form.getByLabel('Term starts').fill('2030-03-04');
  await form.getByLabel('Term ends').fill('2030-03-25');
  await form.getByRole('button', { name: 'Create class and sessions' }).click();
  await expect(page.getByTestId('class-page').getByRole('heading', { name })).toBeVisible();
}

test('the coach builds a term, moves, edits, cancels and adds sessions', async ({ page }) => {
  const name = `Beginners ${randomUUID().slice(0, 8)}`;
  await signInAs(page, /coach@example.com/);
  await createClass(page, name);

  const page$ = page.getByTestId('class-page');
  await expect(page$.getByText('$25.50 per session')).toBeVisible();
  const sessions = page.getByTestId('session');
  await expect(sessions).toHaveCount(4);

  // Move the second session to Tuesday 7 pm: it is marked as moved by hand.
  const second = sessions.nth(1);
  await second.getByRole('button', { name: 'Move' }).click();
  await second.getByLabel('Date').fill('2030-03-12');
  await second.getByLabel('Time').fill('19:00');
  await second.getByRole('button', { name: 'Move session' }).click();
  await expect(sessions.nth(1).getByText('Moved by hand')).toBeVisible();
  await expect(sessions.nth(1)).toContainText('Tue');

  // A new class time moves the other three and leaves the hand-moved one where it is.
  await page.getByText('Edit class details').click();
  const form = page.getByTestId('class-form');
  await form.getByLabel('Start time').fill('19:30');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Saved. 3 sessions changed, 0 added, 0 cancelled.',
  );
  await expect(sessions.nth(1).getByText('Moved by hand')).toBeVisible();
  await expect(sessions.nth(0)).toContainText('7:30');

  // Overriding puts it back on the class's day and time and clears the mark.
  await form.getByLabel('Also move sessions I moved by hand').check();
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Saved. 1 session changed, 0 added, 0 cancelled.',
  );
  await expect(
    page.getByTestId('sessions').getByText('Moved by hand', { exact: true }),
  ).toHaveCount(0);
  await expect(sessions.nth(1)).toContainText('Mon');

  // Cancel the first: nobody is booked yet, and the button says so.
  const first = sessions.nth(0);
  await first.getByRole('button', { name: 'Cancel session' }).click();
  await first.getByRole('button', { name: 'Yes, cancel it and tell nobody' }).click();
  await expect(sessions.nth(0).getByText('Cancelled')).toBeVisible();
  await expect(sessions.nth(0).getByRole('button', { name: 'Move' })).toHaveCount(0);

  // A one-off on Saturday 9 March at 10 am.
  const add = page.getByTestId('add-session');
  await add.getByLabel('Date').fill('2030-03-09');
  await add.getByLabel('Time').fill('10:00');
  await add.getByRole('button', { name: 'Add session' }).click();
  await expect(sessions).toHaveCount(5);
  await expect(page.getByTestId('sessions').getByText('One-off', { exact: true })).toBeVisible();
  // The same slot again is refused with a reason.
  await add.getByLabel('Date').fill('2030-03-09');
  await add.getByRole('button', { name: 'Add session' }).click();
  await expect(
    add.getByText('There is already a session of this class at that time'),
  ).toBeVisible();

  // In Vietnamese, the class shows its Vietnamese name.
  await page.getByRole('combobox', { name: 'Language' }).selectOption('vi');
  await expect(page$.getByRole('heading', { name: `${name} (vi)` })).toBeVisible();
  await expect(
    page.getByTestId('sessions').getByRole('heading', { name: 'Các buổi học' }),
  ).toBeVisible();
});

test('says which fields to fix', async ({ page }) => {
  await signInAs(page, /coach@example.com/);
  await page.getByRole('link', { name: 'Admin' }).click();
  await page.getByRole('link', { name: 'New class' }).click();
  const form = page.getByTestId('class-form');
  await form.getByLabel('Class name').fill('Broken');
  await form.getByLabel('Venue').fill('Court 1');
  await form.getByLabel('Price').fill('twenty');
  await form.getByLabel('Term starts').fill('2030-03-25');
  await form.getByLabel('Term ends').fill('2030-03-04');
  await form.getByRole('button', { name: 'Create class and sessions' }).click();
  await expect(form.getByText('Must be on or after the start')).toBeVisible();
  await expect(form.getByLabel('Price')).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByLabel('Class name')).toHaveAttribute('aria-invalid', 'false');
});

test('staff see the schedule but cannot change it; students have no admin', async ({ page }) => {
  const name = `Squad ${randomUUID().slice(0, 8)}`;
  await signInAs(page, /coach@example.com/);
  await createClass(page, name);

  await page.evaluate(() => sessionStorage.clear());
  await signInAs(page, /assistant@example.com/);
  await page.getByRole('link', { name: 'Admin' }).click();
  await expect(page.getByRole('link', { name: 'New class' })).toHaveCount(0);
  await page.getByRole('link', { name }).click();
  await expect(page.getByText('Only the coach can change the schedule.')).toBeVisible();
  await expect(page.getByTestId('class-form')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Move' })).toHaveCount(0);

  await page.evaluate(() => sessionStorage.clear());
  await signInAs(page, /linh@example.com/);
  await expect(page.getByRole('link', { name: 'Admin' })).toHaveCount(0);
});
