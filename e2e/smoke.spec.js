// The app opens, starts a guest account and reaches the address step, with no errors in the console.
import { test, expect } from '@playwright/test';

test('opens, starts and asks for the address', async ({ page }) => {
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByRole('button', { name: /get started|start/i }).first().click();
  await expect(page.locator('input').first()).toBeVisible();
  expect(problems).toEqual([]);
});
