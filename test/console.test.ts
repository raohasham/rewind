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
  const second = { ...sample(1), path: '/other/' + first.id };
  const third = sample(2);
  await store.put(first);
  await store.put(second);
  const hits = await store.list({ limit: 2, search: first.id.toUpperCase() });
  assert.deepEqual(
    hits.map((row) => row.id),
    [first.id],
  );
  await store.put({ ...first, path: '/retry', service: 'wrong-service' });
  assert.deepEqual(await store.services(), [first.service]);
  assert.deepEqual(await store.list({ limit: 2, search: '/retry' }), []);
  assert.equal((await store.list({ limit: 2 })).length, 2);
  await store.put(third);
  assert.equal(await store.get(first.id), undefined);
  assert.deepEqual(await store.get(second.id), second);
  assert.deepEqual(await store.get(third.id), third);
});

test('viewer access cannot run builds and audit events exclude secrets and payloads', async (t) => {
  const store = new MemoryStore();
  const viewerToken = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const events: import('../dist/src/console.js').AuditEvent[] = [];
  const row = sample();
  await store.put(row);
  assert.throws(() => createConsole({ store, token, viewerToken: token }), /distinct/);
  const app = createConsole({
    store,
    token,
    viewerToken,
    onAudit: (event) => events.push(event),
    targets: [{ module: 'dist/example/baseline.js', version: 'v1' }],
  });
  const url = await listen(t, app);
  const headers = { authorization: 'Bearer ' + viewerToken, 'content-type': 'application/json' };
  const config = await (await fetch(url + '/api/config', { headers })).json();
  assert.equal(config.role, 'viewer');
  assert.deepEqual(config.targets, []);
  const item = url + '/api/requests/' + row.id;
  assert.equal((await fetch(item, { headers })).status, 200);
  assert.equal(
    (
      await fetch(item + '/replay', {
        method: 'POST',
        headers,
        body: JSON.stringify({ version: 'v1' }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(item + '/replay', {
        method: 'POST',
        headers: { ...headers, authorization: 'Bearer ' + token },
        body: JSON.stringify({ version: 'v1' }),
      })
    ).status,
    200,
  );
  assert.deepEqual(
    events.map((e) => [e.action, e.role, e.status]),
    [
      ['inspect', 'viewer', 200],
      ['denied', 'viewer', 403],
      ['replay', 'operator', 200],
    ],
  );
  for (const secret of [viewerToken, token, row.path])
    assert.equal(JSON.stringify(events).includes(secret), false);
});
test('readiness coalesces probes, reports storage failure and recovers independently of liveness', async (t) => {
  let available = false,
    checks = 0;
  class ProbeStore extends MemoryStore {
    async ready() {
      checks++;
      if (!available) throw Error('private database details');
    }
  }
  const base = await listen(
    t,
    createConsole({ store: new ProbeStore(), token: randomBytes(32).toString('hex') }),
  );
  const results = await Promise.all(
    Array.from({ length: 10 }, () => fetch(base + '/health/ready')),
  );
  assert.ok(results.every((r) => r.status === 503));
  assert.doesNotMatch(await results[0]!.text(), /private/);
  assert.equal(checks, 1);
  assert.equal((await fetch(base + '/health/live')).status, 200);
  available = true;
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await fetch(base + '/health/ready')).status, 200);
});
