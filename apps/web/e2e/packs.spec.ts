import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { as, coach, createClass, newStudent, signIn } from './helpers';

test('the coach sells a class pack; the student buys it and can use it once paid', async ({
  browser,
  page,
}) => {
  const name = `Ten pack ${randomUUID().slice(0, 8)}`;
  const coachPage = await (await browser.newContext()).newPage();
  await signIn(coachPage, coach);
  await coachPage.goto('/admin/schedule');
  await coachPage.getByRole('link', { name: 'Class packs' }).click();
  const create = coachPage.getByRole('article').filter({ hasText: 'New pack' });
  await create.getByLabel('Pack name').fill(name);
  await create.getByLabel('Sessions').fill('10');
  await create.getByLabel('Price').fill('200');
  await create.getByLabel('Valid for (days)').fill('180');
  await create.getByRole('button', { name: 'Create pack' }).click();
  await expect(coachPage.getByTestId('pack-admin').filter({ hasText: name })).toContainText(
    '10 sessions · $200.00',
  );

  const student = await newStudent(page);
  await page.goto('/payments');
  const packs = page.getByTestId('packs');
  await packs.getByRole('button', { name: `Buy ${name}` }).click();
  const screen = page.getByTestId('invoice-page');
  await expect(screen).toContainText(`${name}, 10 sessions`);
  await expect(screen).toContainText('$200.00');

  await page.goto('/payments');
  const mine = packs.getByTestId('my-pack').filter({ hasText: name });
  await expect(mine).toContainText('Waiting for payment');
  await expect(mine).toContainText('10 of 10 sessions left');

  const [invoice] = await (await page.request.get('/api/me/invoices', as(student))).json();
  const paid = await page.request.post(
    `/api/admin/students/${student.id}/invoices/${invoice.invoiceId}/payments`,
    { ...as(coach), data: { entryId: randomUUID(), amountCents: 20000, method: 'payid' } },
  );
  expect(paid.status()).toBe(201);
  await page.reload();
  await expect(mine).toContainText('Ready to use');

  // Booking now takes a session from the pack, not a new invoice.
  const className = `Squad ${randomUUID().slice(0, 8)}`;
  await createClass(page.request, className, 12);
  await page.goto('/sessions');
  const card = page.getByTestId('session-card').filter({ hasText: className }).first();
  await card.getByRole('button', { name: 'Book' }).click();
  await expect(page.getByText('Booked with a session from your class pack.')).toBeVisible();
  await page.goto('/payments');
  await expect(mine).toContainText('9 of 10 sessions left');
  await expect(page.getByTestId('invoice')).toHaveCount(1);
});
