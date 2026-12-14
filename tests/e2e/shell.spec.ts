import { expect, test } from '@playwright/test';

test('shell renders and the theme switch changes the document theme', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByText('PENGUIN AI', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
  await expect(page.getByText('No sessions yet')).toBeVisible();

  const toggle = page.getByRole('button', { name: /Switch to (dark|light) theme/ });
  const initialTheme = await page.locator('html').getAttribute('data-theme');

  await toggle.click();

  await expect(page.locator('html')).not.toHaveAttribute('data-theme', initialTheme ?? 'light');
});
