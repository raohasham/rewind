import { test, expect } from '@playwright/test';

test('inspect SQL, filter, replay and compare both server-approved builds', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '/v1/checkout' })).toBeVisible();
  await expect(page.locator('.inspector')).toContainText('card_declined');
  await page.getByRole('button', { name: /SELECT customers/ }).click();
  await expect(page.locator('.inspector')).toContainText('WHERE id = $1');
  await page.getByRole('button', { name: 'Result', exact: true }).click();
  await expect(page.locator('.inspector')).toContainText('cus_42');
  await page.locator('.tabs').getByText('Request').click();
  await expect(page.locator('.content')).toContainText('[REDACTED]');
  await page.getByRole('button', { name: 'Replay', exact: true }).click();
  await expect(page.getByText('3 changes')).toBeVisible();
  await expect(page.locator('.diffs')).toContainText('/status500402');
  await page.getByRole('button', { name: 'Choose replay build' }).click();
  await page.getByText('v1.8.2 · Recorded version').click();
  await page.getByRole('button', { name: 'Replay on v1.8.2' }).click();
  await expect(page.getByText('No differences in captured fields')).toBeVisible();
  await page.getByRole('button', { name: 'Filter requests' }).click();
  await page.getByLabel('Method', { exact: true }).selectOption('GET');
  await page.getByLabel('Status', { exact: true }).selectOption('4');
  await expect(page.locator('.row').first()).toContainText('sku_184');
  await page.keyboard.press('/');
  await expect(page.getByRole('textbox')).toBeFocused();
  await page.keyboard.type('foobar');
  await expect(page.getByText('No requests found')).toBeVisible();
  await page.getByText('Clear filters').click();
  await expect(page.locator('.row').first()).toContainText('checkout');
  await page.getByText('Live', { exact: true }).click();
  await expect(page.getByText('Paused')).toBeVisible();
  await page.getByRole('button', { name: 'Guide' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(errors).toEqual([]);
});

test('mobile list and detail navigation keep the timeline on screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  await page.locator('.row').first().click();
  await expect(page.getByText('POST api.stripe.com', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await page.getByRole('button', { name: 'All requests' }).click();
  await expect(page.getByRole('textbox')).toBeVisible();
});
