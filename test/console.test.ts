import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConsole } from '../dist/src/console.js';
import { MemoryStore } from '../dist/src/index.js';
import { sample } from '../example/seed.js';
import { listen } from './helpers.js';

test('console requires auth and rejects arbitrary modules, invalid filters and non-UUID keys', async (t) => {
  const store = new MemoryStore();
  const token = randomBytes(32).toString('hex');
  assert.throws(() => createConsole({ store, token: 'weak' }));
  const app = createConsole({
    store,
    token,
    targets: [{ version: 'test', module: 'dist/example/baseline.js' }],
  });
  const row = sample();
  await store.put(row);
  const url = (await listen(t, app)) + '/api';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const list = url + '/requests';
  const record = list + '/' + row.id;
  const action = record + '/replay';
  assert.equal((await fetch(list)).status, 401);
  assert.equal(
    (await fetch(record, { headers: { authorization: 'Bearer ' + token.toUpperCase() } })).status,
    401,
  );
  assert.equal((await fetch(action, { method: 'POST' })).status, 401);
  const response = await fetch(list, { headers });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(response.headers.get('content-security-policy'));
  assert.doesNotMatch(await response.text(), /cartId|REDACTED|spans/);
  assert.equal((await fetch(list + '?status=Z', { headers })).status, 400);
  assert.equal((await fetch(list + '?after=invalid', { headers })).status, 400);
  assert.equal((await fetch(list + '/123', { headers })).status, 404);
  assert.equal((await fetch(record, { headers })).status, 200);
  const config = await (await fetch(url + '/config', { headers })).json();
  assert.deepEqual(config.targets, [{ version: 'test' }]);
  assert.equal(
    (
      await fetch(action, {
        headers,
        method: 'POST',
        body: JSON.stringify({ version: '../../file.js' }),
      })
    ).status,
    400,
  );
  const diff = await fetch(action, {
    headers,
    method: 'POST',
    body: JSON.stringify({ version: 'test', module: 'wrong.mjs' }),
  });
  assert.deepEqual((await diff.json()).changes, []);
});

test('MemoryStore preserves the first recording for a duplicate ID like Postgres', async () => {
  const store = new MemoryStore();
  const row = sample();
  await store.put(row);
  await store.put({ ...row, path: '/retry' });
  assert.deepEqual(await store.get(row.id), row);
});

test('a retry does not change search results or the in-memory eviction order', async () => {
  const store = new MemoryStore(2);
  const first = sample(0);
  const second = sample(1);
  const third = sample(2);
  await store.put(first);
  await store.put(second);
  await store.put({ ...first, path: '/retry', service: 'wrong-service' });
  assert.deepEqual(await store.services(), [first.service]);
  assert.deepEqual(await store.list({ limit: 2, search: '/retry' }), []);
  assert.equal((await store.list({ limit: 2 })).length, 2);
  await store.put(third);
  assert.equal(await store.get(first.id), undefined);
  assert.deepEqual(await store.get(second.id), second);
  assert.deepEqual(await store.get(third.id), third);
});
