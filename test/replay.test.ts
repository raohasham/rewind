import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, replay } from '../dist/src/replay.js';
import { sample } from '../example/seed.js';

const target = { version: 'candidate', module: 'dist/example/candidate.js' };
test('runs the original and changed Express handlers and reports structured differences', async () => {
  const row = sample();
  const original = await replay(row, { version: 'baseline', module: 'dist/example/baseline.js' });
  assert.deepEqual(original.changes, []);
  const fixed = await replay(row, target);
  assert.equal(fixed.response.status, 402);
  assert.equal(fixed.unused, 0);
  assert.deepEqual(
    fixed.changes.map((c) => c.path),
    ['/status', '/body/error', '/body/code'],
  );
  assert.equal(row.response.status, 500);
});
test('refuses incomplete captures, missing or changed calls and swallowed network violations', async () => {
  await assert.rejects(replay({ ...sample(), incomplete: true }, target), /incomplete/);
  const row = sample();
  row.spans.splice(1, 1);
  await assert.rejects(replay(row, target), /Blocked/);
  await assert.rejects(
    replay(sample(), { ...target, module: 'test/fixtures/blocked.mjs' }),
    /Blocked/,
  );
});
test('hung builds have a deadline', async () => {
  await assert.rejects(
    replay(sample(), { ...target, module: 'test/fixtures/wait.mjs' }, 400),
    /timed out/,
  );
});
test('comparison escapes JSON pointers, handles missing keys and ignores object key order', () => {
  const a = { status: 200, headers: {}, body: { a: 1, 'k/t~': null, arr: ['a', 1] } };
  const b = { status: 200, headers: {}, body: { arr: ['a', 2], a: 1 } };
  assert.deepEqual(
    compare(a, b).changes.map((c) => c.path),
    ['/body/k~1t~0', '/body/arr/1'],
  );
});

test('CLI compares an exported file offline without database credentials', async (t) => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { writeFile, unlink } = await import('node:fs/promises');
  const { randomUUID } = await import('node:crypto');
  const file = randomUUID() + '.rewind.json';
  await writeFile(file, JSON.stringify(sample()), { mode: 0o600 });
  t.after(() => unlink(file));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['dist/src/cli.js', 'replay', file, 'candidate'],
    { env: { REWIND_TARGETS: JSON.stringify([target]) } },
  );
  assert.equal(JSON.parse(stdout).response.status, 402);
});

test('JSON null and empty bodies compare differently', () => {
  const empty = { status: 200, headers: { 'content-type': 'application/json' }, body: null };
  const literal = { ...empty, jsonNull: true as const };
  assert.deepEqual(compare(empty, literal).changes, [
    { path: '/body', before: undefined, after: null },
  ]);
});

test('replay preserves JSON null through Express and fetch and detects missing input', async (t) => {
  const { default: express } = await import('express');
  const { MemoryStore, rewind } = await import('../dist/src/index.js');
  const { listen } = await import('./helpers.js');
  const endpoint = await listen(
    t,
    express().post('/', (_req, res) => res.json(null)),
  );
  const store = new MemoryStore();
  const capture = rewind({
    store,
    fields: ['endpoint', 'requestNull', 'responseNull'],
    captureExternalCalls: true,
  });
  const { default: handler } = await import(
    new URL('./fixtures/null-body.mjs', import.meta.url).href
  );
  const app = express()
    .use(express.json({ strict: false }))
    .use(capture)
    .use(handler);
  const url = await listen(t, app);
  const response = await fetch(url + '/probe?endpoint=' + encodeURIComponent(endpoint), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'null',
  });
  assert.deepEqual(await response.json(), { requestNull: true, responseNull: true });
  await capture.close();
  const row = (await store.get((await store.list({ limit: 1 }))[0]!.id))!;
  const build = { version: 'baseline', module: 'test/fixtures/null-body.mjs' };
  const result = await replay(row, build);
  assert.deepEqual(result.changes, []);
  assert.equal(result.unused, 0);
  const [span] = row.spans;
  assert.ok(span?.kind === 'http');
  span.input = { body: null };
  await assert.rejects(replay(row, build), /Blocked/);
});

test('legacy HTTP recordings without the JSON null marker still replay as empty streams', async () => {
  const row = sample();
  row.path = '/probe?endpoint=https%3A%2F%2Fexample.invalid%2F';
  row.request = { body: null, headers: {} };
  row.fields = ['endpoint', 'requestNull', 'responseNull'];
  row.spans = [
    {
      kind: 'http',
      method: 'POST',
      url: 'https://example.invalid/',
      offset: 0,
      duration: 1,
      input: { body: null },
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: null },
    },
  ];
  const build = { version: 'legacy', module: 'test/fixtures/null-body.mjs' };
  const empty = await replay(row, build);
  assert.equal(empty.response.status, 502);
  assert.deepEqual(empty.response.body, { responseNull: false });
  const [span] = row.spans;
  assert.ok(span?.kind === 'http');
  span.response.jsonNull = true;
  const literal = await replay(row, build);
  assert.equal(literal.response.status, 200);
  assert.deepEqual(literal.response.body, { requestNull: false, responseNull: true });
});

test('replay accepts an empty 202 dependency response and still rejects text', async (t) => {
  const { default: express } = await import('express');
  const { MemoryStore, rewind } = await import('../dist/src/index.js');
  const { listen } = await import('./helpers.js');
  const endpoint = await listen(
    t,
    express()
      .post('/empty', (_req, res) => res.status(202).end())
      .post('/text', (_req, res) => res.status(202).type('text').send('accepted')),
  );
  const store = new MemoryStore();
  const capture = rewind({
    store,
    fields: ['endpoint', 'status', 'empty'],
    captureExternalCalls: true,
  });
  const { default: handler } = await import(new URL('./fixtures/ack.mjs', import.meta.url).href);
  const url = await listen(t, express().use(capture).use(handler));
  for (const path of ['/empty', '/text']) {
    const response = await fetch(url + '/submit?endpoint=' + encodeURIComponent(endpoint + path), {
      method: 'POST',
    });
    assert.deepEqual(await response.json(), { status: 202, empty: path === '/empty' });
  }
  await capture.close();
  const build = { version: 'baseline', module: 'test/fixtures/ack.mjs' };
  const recording = async (search: string) => {
    const [summary] = await store.list({ limit: 1, search });
    return (await store.get(summary!.id))!;
  };
  const result = await replay(await recording('empty'), build);
  assert.deepEqual(result.changes, []);
  assert.equal(result.unused, 0);
  await assert.rejects(replay(await recording('text'), build), /Blocked/);
});

test('production fails closed without a container and cannot select a mismatched service', async () => {
  const prior = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(replay(sample(), target), /network-isolated/);
    await assert.rejects(replay(sample(), { ...target, service: 'payments' }), /does not match/);
    await assert.rejects(replay(sample(), { ...target, image: '--invalid' }), /Invalid image/);
  } finally {
    if (prior === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prior;
  }
});
