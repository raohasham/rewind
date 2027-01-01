import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { MemoryStore } from '../dist/src/index.js';
import { createConsole } from '../dist/src/console.js';
import { sample } from '../dist/example/seed.js';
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

test('demo accepts incoming links while rejecting cross-site API calls', async ({ request }) => {
  const headers = { 'sec-fetch-site': 'cross-site' };
  expect((await request.get('/', { headers })).status()).toBe(200);
  expect((await request.get('/api/config', { headers })).status()).toBe(403);
});

test('signed-in console shows JSON null and keeps absent legacy payloads distinct', async ({
  page,
}) => {
  const store = new MemoryStore();
  const token = randomBytes(32).toString('hex');
  const row = sample(1);
  row.request = { headers: {}, body: null };
  row.response = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: null,
    jsonNull: true,
  };
  await store.put(row);
  const viewerToken = randomBytes(32).toString('hex');
  const server = createConsole({ store, token, viewerToken }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await page.goto('http://127.0.0.1:' + (server.address() as AddressInfo).port);
    const input = page.getByLabel('Access token');
    await input.fill('incorrect');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByRole('alert')).toContainText('Enter a valid access token.');
    await input.fill(token);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeDisabled();
    await page.reload();
    await page.locator('.tabs').getByText('Request').click();
    await expect(page.locator('.content')).toContainText('No body recorded.');
    await page.locator('.tabs').getByText('Response').click();
    await expect(page.locator('.content code').first()).toHaveText('null');
    await expect(page.locator('.content')).not.toContainText('No body recorded.');
    const received = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download sanitized recording' }).click();
    const file = await received;
    expect(file.suggestedFilename()).toBe(row.id + '.rewind.json');
    expect(JSON.parse(await readFile(await file.path(), 'utf8'))).toEqual(row);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(input).toBeVisible();
    await expect(page.locator('.row')).toHaveCount(0);
    await page.goto(page.url() + '#' + row.id);
    await input.fill(viewerToken);
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.getByText('Read only')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveValue(row.id);
    await expect(page.getByText('Paused', { exact: true })).toBeVisible();
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('an interrupted detail request can be retried without losing the selected recording', async ({
  page,
}) => {
  await page.route(
    '**/api/requests/*',
    (route) => route.fulfill({ status: 503, json: { error: 'Recording service unavailable.' } }),
    { times: 1 },
  );
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Recording service unavailable.');
  await page.getByRole('button', { name: 'Retry request' }).click();
  await expect(page.locator('.summary')).toContainText('/v1/checkout');
  await expect(page.getByText('POST api.stripe.com', { exact: true })).toBeVisible();
});
