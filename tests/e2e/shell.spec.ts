import { expect, test } from '@playwright/test';

test('shell renders in Arabic RTL and switches language, theme and settings', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByText('PENGUIN AI', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'المحادثة' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'الجلسات' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'الاتصال بالمضيف المحلي' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

  await page.getByRole('button', { name: 'التبديل إلى اللغة الإنجليزية' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Conversation' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();

  const toggle = page.getByRole('button', { name: /Switch to (dark|light) theme/ });
  const initialTheme = await page.locator('html').getAttribute('data-theme');
  await toggle.click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', initialTheme ?? 'light');

  await page.getByRole('button', { name: 'Provider settings' }).click();
  await expect(page.getByRole('heading', { name: 'Provider settings' })).toBeVisible();
  await expect(page.getByText('Connect to the local engine host first.')).toBeVisible();
});
