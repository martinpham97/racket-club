import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { as, coach, createClass, newStudent } from './helpers';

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
