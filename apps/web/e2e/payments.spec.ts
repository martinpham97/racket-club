import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { as, coach, createClass, newStudent, signIn } from './helpers';

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test("a booking's invoice shows the coach's PayID and bank details with its reference", async ({
  page,
}) => {
  const saved = await page.request.put('/api/admin/settings/payment', {
    ...as(coach),
    data: {
      payId: 'coach@example.com',
      bankAccount: { accountName: 'Coach Linh', bsb: '062 000', accountNumber: '1234 5678' },
    },
  });
  expect(saved.ok()).toBe(true);
  const name = `Beginners ${randomUUID().slice(0, 8)}`;
  await createClass(page.request, name, 12);
  await newStudent(page);

  await page.goto('/sessions');
  const card = page.getByTestId('session-card').filter({ hasText: name }).first();
  await card.getByRole('button', { name: 'Book' }).click();
  await expect(card.getByText('Booked', { exact: true })).toBeVisible();

  await page.getByRole('navigation').getByRole('link', { name: 'Payments' }).click();
  const invoice = page.getByTestId('invoice');
  await expect(invoice).toHaveCount(1);
  await expect(invoice).toContainText('$25.00');
  await expect(invoice).toContainText('Unpaid');
  const reference = (await invoice.getByRole('link').textContent()) ?? '';
  expect(reference).toMatch(/^RC-\d{4}$/);

  await invoice.getByRole('link').click();
  const screen = page.getByTestId('invoice-page');
  await expect(screen.getByRole('heading', { level: 2 })).toHaveText(`Invoice ${reference}`);
  await expect(screen).toContainText(name);
  await expect(screen).toContainText(`Put ${reference} in the payment description`);
  for (const value of ['coach@example.com', 'Coach Linh', '062-000', '12345678']) {
    await expect(screen.getByText(value, { exact: true })).toBeVisible();
  }

  await screen.getByRole('button', { name: 'Copy Reference' }).click();
  await expect(screen.getByRole('button', { name: 'Copy Reference' })).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(reference);
});

test('the coach records part payments and a refund, and the student sees the balance', async ({
  browser,
  page,
}) => {
  const name = `Squad ${randomUUID().slice(0, 8)}`;
  const { class: cls, sessions } = await createClass(page.request, name, 12);
  const slot = sessions[0]?.slot ?? '';
  const student = await newStudent(page);
  const booked = await page.request.post('/api/bookings', {
    ...as(student),
    data: { classId: cls.classId, slot },
  });
  expect(booked.status()).toBe(201);

  // The coach, on another phone: from the session's roster to the student's payments.
  const coachPage = await (await browser.newContext()).newPage();
  await signIn(coachPage, coach);
  await coachPage.goto(`/admin/schedule/${cls.classId}/sessions/${encodeURIComponent(slot)}`);
  await coachPage.getByRole('link', { name: 'Payments: Linh Nguyen' }).click();
  const invoice = coachPage.getByTestId('admin-invoice');
  await expect(invoice).toHaveCount(1);
  await expect(invoice.getByLabel('Amount')).toHaveValue('25');
  await invoice.getByLabel('Amount').fill('10');
  await invoice.getByLabel('Note (only you and staff see it)').fill('cash at the court');
  await invoice.getByRole('button', { name: 'Record payment' }).click();
  await expect(invoice.getByRole('status')).toHaveText('Payment recorded.');
  await expect(invoice).toContainText('Part paid');
  await expect(invoice.getByTestId('ledger-entry')).toContainText('cash at the court');

  // The student sees what's left, but not the coach's note.
  await page.goto('/payments');
  await page.getByTestId('invoice').getByRole('link').click();
  const screen = page.getByTestId('invoice-page');
  await expect(screen).toContainText('Part paid');
  await expect(screen.getByText('Left to pay')).toBeVisible();
  await expect(screen).toContainText('$15.00');
  await expect(screen.getByTestId('ledger-entry')).toHaveCount(1);
  await expect(screen).not.toContainText('cash at the court');

  // The rest by bank transfer settles it, then the coach gives $5 back.
  await expect(invoice.getByLabel('Amount')).toHaveValue('15');
  await invoice.getByLabel('Method').selectOption({ label: 'Bank transfer' });
  await invoice.getByRole('button', { name: 'Record payment' }).click();
  await expect(invoice).toContainText('Paid');
  // Nothing is owed now, so the saved response clears the amount: wait for it before typing.
  await expect(invoice.getByLabel('Amount')).toHaveValue('');
  await invoice.getByLabel('Amount').fill('5');
  await invoice.getByRole('button', { name: 'Record refund' }).click();
  await expect(invoice.getByRole('status')).toHaveText('Refund recorded.');
  await expect(invoice.getByTestId('ledger-entry')).toHaveCount(3);
  await expect(invoice).toContainText('Part paid');

  await page.reload();
  await expect(screen.getByTestId('ledger-entry')).toHaveCount(3);
  await expect(screen).toContainText('Refund');
  await expect(screen).toContainText('$5.00');
});

test('a paid session the coach cancels becomes credit for the next booking', async ({
  browser,
  page,
}) => {
  const name = `Squad ${randomUUID().slice(0, 8)}`;
  const { class: cls, sessions } = await createClass(page.request, name, 12);
  const [first, second] = sessions.map((s) => s.slot) as [string, string];
  const student = await newStudent(page);
  const book = (slot: string) =>
    page.request.post('/api/bookings', { ...as(student), data: { classId: cls.classId, slot } });
  expect((await book(first)).status()).toBe(201);
  const [invoice] = await (await page.request.get('/api/me/invoices', as(student))).json();
  const paid = await page.request.post(
    `/api/admin/students/${student.id}/invoices/${invoice.invoiceId}/payments`,
    { ...as(coach), data: { entryId: randomUUID(), amountCents: 2500, method: 'cash' } },
  );
  expect(paid.status()).toBe(201);
  const cancelled = await page.request.post(
    `/api/admin/classes/${cls.classId}/sessions/${encodeURIComponent(first)}/cancel`,
    as(coach),
  );
  expect(cancelled.ok()).toBe(true);

  // The student sees the $25 as credit.
  await page.goto('/payments');
  const credit = page.getByTestId('credit');
  await expect(credit.getByRole('heading')).toHaveText('Credit: $25.00');
  await expect(credit.getByTestId('credit-entry')).toContainText('Cancelled session');

  // The coach pays $10 of it back.
  const coachPage = await (await browser.newContext()).newPage();
  await signIn(coachPage, coach);
  await coachPage.goto(`/admin/students/${student.id}/payments`);
  const held = coachPage.getByTestId('admin-credit');
  await expect(held.getByLabel('Amount')).toHaveValue('25');
  await held.getByLabel('Amount').fill('10');
  await held.getByLabel('Method').selectOption({ label: 'Bank transfer' });
  await held.getByRole('button', { name: 'Pay credit back' }).click();
  await expect(held.getByRole('status')).toHaveText('Credit paid back.');
  await expect(held.getByRole('heading')).toHaveText('Credit: $15.00');
  await expect(held.getByLabel('Amount')).toHaveValue('15');

  // The rest goes towards the next booking.
  expect((await book(second)).status()).toBe(201);
  await page.reload();
  await expect(credit.getByRole('heading')).toHaveText('Credit: $0.00');
  const newest = page.getByTestId('invoice').first();
  await expect(newest).toContainText('Part paid');
  await newest.getByRole('link').click();
  const screen = page.getByTestId('invoice-page');
  await expect(screen.getByTestId('ledger-entry')).toContainText('From credit');
  await expect(screen.getByText('Left to pay')).toBeVisible();
  await expect(screen).toContainText('$10.00');
});
