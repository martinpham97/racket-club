import { expect, test } from '@playwright/test';
import { newStudent } from './helpers';

// Delivery into the inbox runs in the event worker, which the in-memory e2e API doesn't have:
// data/inbox.int.test.ts covers it against the AWS Emulator.
test('a student opens their inbox from the nav', async ({ page }) => {
  await newStudent(page);
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByTestId('inbox')).toContainText('No messages yet');
});
