import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { as, coach, createClass, onboard, signIn } from './helpers';

test('the coach sees what is owed and downloads it as a CSV for Excel', async ({ page }) => {
  const { class: cls, sessions } = await createClass(
    page.request,
    `Squad ${randomUUID().slice(0, 8)}`,
    12,
  );
  const name = `Nguyễn ${randomUUID().slice(0, 6)}`;
  const student = await onboard(page.request, name);
  const booked = await page.request.post('/api/bookings', {
    ...as(student),
    data: { classId: cls.classId, slot: sessions[0]?.slot },
  });
  expect(booked.status()).toBe(201);
  const { invoice } = await booked.json();
  await page.request.post(
    `/api/admin/students/${student.id}/invoices/${invoice.invoiceId}/payments`,
    { ...as(coach), data: { entryId: randomUUID(), amountCents: 1050, method: 'cash' } },
  );

  await signIn(page, coach);
  await page.goto('/admin/schedule');
  await page.getByRole('link', { name: 'Unpaid invoices' }).click();
  const row = page.getByTestId('unpaid-invoice').filter({ hasText: name });
  await expect(row).toContainText('$14.50 owing');
  await expect(row).toContainText('Part paid');
  await expect(row).toContainText(invoice.reference);

  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download unpaid (CSV)' }).click(),
  ]);
  expect(file.suggestedFilename()).toMatch(/^invoices-\d{4}-\d{2}-\d{2}\.csv$/);
  const bytes = await readFile((await file.path()) as string);
  // UTF-8 with a byte order mark, so Excel shows the Vietnamese name as written.
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const rows = bytes.subarray(3).toString('utf8').split('\r\n');
  expect(rows[0]).toBe('Reference,Student,Email,Issued,Due,Status,Total,Paid,Owing,Currency');
  const mine = rows.find((r) => r.startsWith(`${invoice.reference},`)) ?? '';
  expect(mine).toContain(`,${name},${student.email},`);
  expect(mine).toMatch(/,part_paid,25\.00,10\.50,14\.50,AUD$/);
});
