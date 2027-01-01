import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { context, trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { MemoryStore, rewind } from '../src/index.js';
import { sqlInfo, safeUrl, snapshot, parseBody, MASK, MAX_BYTES } from '../src/privacy.js';
import { listen } from './helpers.js';

test('redaction is recursive, fail-closed and does not trust the allowlist for sensitive fields', () => {
  const obj = {
    items: [
      { name: 'table', email: 'hide@test.com', api_KEY: 'private', nested: { AccessToken: 'abc' } },
    ],
    unknown: 'guest',
    message: 'Bearer abc',
  };
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        snapshot(obj, ['items', 'name', 'email', 'api_KEY', 'nested', 'AccessToken', 'message'])
          .body,
      ),
    ),
    {
      items: [{ name: 'table', email: MASK, api_KEY: MASK, nested: { AccessToken: MASK } }],
      unknown: MASK,
      message: MASK,
    },
  );
  assert.equal(obj.items[0]!.api_KEY, 'private');
  assert.equal(snapshot('secret', []).body, MASK);
  assert.equal(snapshot({ x: 'x'.repeat(MAX_BYTES) }, ['x']).omitted, 'too large');
  assert.equal(parseBody('not JSON', 'application/json', []).omitted, 'unsupported format');
  assert.equal(snapshot(JSON.parse('{"__proto__":{"boom":1}}'), []).body instanceof Object, false);
});
test('URL and SQL protect credentials, fragments, comments and literals', () => {
  const value = safeUrl(
    'https://me:password@example.com/reset/t%40e.com?page=1&api-key=leak&x=bad#secret',
    ['page', 'api-key'],
    true,
  );
  assert.equal(
    value,
    'https://example.com/reset/[REDACTED]?page=1&api-key=%5BREDACTED%5D&x=%5BREDACTED%5D',
  );
  for (const input of [
    "select 'secret'",
    'select $$secret$$',
    'select 1234',
    'select * from users -- secret',
    'select /*secret*/ * from cards',
    'select * from x;select * from y',
  ]) {
    assert.match(sqlInfo([input]).statement, /OMITTED/);
  }
  assert.equal(
    sqlInfo([{ text: 'SELECT * FROM users WHERE id = $1', values: ['secret'] }]).parameters,
    1,
  );
});

test('concurrent HTTP calls stay with the originating request and OpenTelemetry trace', async (t) => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  t.after(async () => {
    context.disable();
    trace.disable();
    await provider.shutdown();
  });
  const downstream = express();
  downstream.get('/:id', async (req, res) => {
    await new Promise((resolve) => setTimeout(resolve, (Number(req.params.id) % 4) * 3));
    res.status(202).json({ id: req.params.id, password: 'hush' });
  });
  const target = await listen(t, downstream);
  const store = new MemoryStore();
  const capture = rewind({ store, fields: ['id', 'password'], captureExternalCalls: true });
  const app = express().use(express.json()).use(capture);
  app.post('/items', async (req, res) => {
    const result = await fetch(target + '/' + req.body.id + '?token=hush');
    res.setHeader('set-cookie', 'auth=hush');
    res.json(await result.json());
  });
  const url = await listen(t, app);
  const responses = await Promise.all(
    Array.from({ length: 25 }, async (_, n) => {
      const res = await fetch(url + '/items?token=hush', {
        method: 'POST',
        body: JSON.stringify({ id: String(n), password: 'hush' }),
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer hush',
          'x-other': 'hush',
        },
      });
      return res.json();
    }),
  );
  assert.equal(responses[9].password, 'hush');
  await capture.close();
  await provider.forceFlush();
  const rows = await store.list({ limit: 30 });
  assert.equal(rows.length, 25);
  assert.equal(new Set(rows.map((r) => r.traceId)).size, 25);
  for (const { id, traceId } of rows) {
    const record = (await store.get(id))!;
    assert.doesNotMatch(JSON.stringify(record), /hush/);
    assert.deepEqual(record.request.body, record.response.body);
    const [span] = record.spans;
    assert.equal(record.spans.length, 1);
    assert.ok(span?.kind === 'http');
    assert.equal(span.response.status, 202);
    assert.deepEqual(span.response.body, record.response.body);
    const spans = exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
    const parent = spans.find((s) => s.name === 'rewind POST');
    assert.ok(parent);
    assert.equal(
      spans.find((s) => s.name === 'HTTP GET')!.parentSpanContext?.spanId,
      parent.spanContext().spanId,
    );
    assert.doesNotMatch(JSON.stringify(spans.map((s) => s.attributes)), /hush/);
  }
});
test('storage failure, saturation and excluded routes leave responses intact', async (t) => {
  const store = new MemoryStore();
  const gate = Promise.withResolvers<void>();
  store.put = async () => {
    await gate.promise;
    throw new Error('offline');
  };
  const drops: string[] = [];
  const capture = rewind({
    store,
    shouldCapture: (r) => r.path !== '/health',
    maxPending: 1,
    onDrop: (r) => {
      drops.push(r);
      throw new Error('ignored');
    },
  });
  const url = await listen(
    t,
    express()
      .use(capture)
      .use((_req, res) => res.status(201).json({ ok: true })),
  );
  for (const path of ['/health', '/first', '/second'])
    assert.equal((await fetch(url + path)).status, 201);
  assert.deepEqual(capture.stats(), { pending: 1, dropped: 1, written: 0 });
  gate.resolve();
  await capture.close();
  assert.deepEqual(drops, ['capacity', 'storage']);
  assert.equal(capture.stats().pending, 0);
  assert.throws(() => rewind({ store, sampleRate: 2 }), RangeError);
});
test('streamed, oversized and non-JSON response bodies are bounded without returning partial secrets', async (t) => {
  const store = new MemoryStore();
  const capture = rewind({ store, fields: ['ok'] });
  const app = express().use(capture);
  app.get('/split', (_req, res) => {
    res.type('json');
    res.write('{"ok":');
    res.end('true}');
  });
  app.get('/large', (_req, res) => res.json({ ok: 'x'.repeat(MAX_BYTES + 1) }));
  app.get('/text', (_req, res) => res.send('raw secret'));
  const url = await listen(t, app);
  for (const path of ['/split', '/large', '/text']) await (await fetch(url + path)).text();
  await capture.close();
  const get = async (search: string) =>
    (await store.get((await store.list({ search, limit: 1 }))[0]!.id))!.response;
  assert.equal((await get('/text')).omitted, 'unsupported format');
  assert.equal((await get('/large')).omitted, 'too large');
  assert.deepEqual((await get('/split')).body, { ok: true });
});

test('oversized dependency responses are omitted while the app receives every byte', async (t) => {
  const payload = 'v'.repeat(MAX_BYTES + 256);
  const downstream = express().get('/data', (_req, res) => res.json({ payload }));
  const base = await listen(t, downstream);
  const store = new MemoryStore();
  const capture = rewind({ store, captureExternalCalls: true, fields: ['size', 'payload'] });
  const app = express()
    .use(capture)
    .get('/', async (_req, res) => {
      const data = await (await fetch(base + '/data')).json();
      res.json({ size: data.payload.length });
    });
  const url = await listen(t, app);
  assert.deepEqual(await (await fetch(url)).json(), { size: payload.length });
  await capture.close();
  const row = await store.get((await store.list({ limit: 1 }))[0]!.id);
  const span = row!.spans[0]!;
  assert.ok(span.kind === 'http');
  assert.equal(span.response.omitted, 'too large');
  assert.equal(span.response.body, null);
});

test('disabled sampling and throwing capture policies do not interfere with handlers', async (t) => {
  const store = new MemoryStore();
  const never = rewind({ store, sampleRate: 0 });
  const broken = rewind({
    store,
    shouldCapture: () => {
      throw new Error('policy failure');
    },
  });
  const app = express()
    .use(never)
    .use(broken)
    .get('/', (_req, res) => res.sendStatus(204));
  assert.equal((await fetch(await listen(t, app))).status, 204);
  assert.equal(never.stats().written, 0);
  assert.equal(broken.stats().dropped, 1);
  assert.deepEqual(await store.list({ limit: 10 }), []);
});

test('sensitive aliases and embedded credentials are masked even inside allowed values', () => {
  const secret = 'leak-check';
  const data = {
    'access-key': secret,
    ｐａｓｓｗｏｒｄ: secret,
    url: 'https://cdn.example/file?X-Amz-Signature=' + secret,
    message: '{"apiKey":"' + secret + '"}',
    note: '-----BEGIN PRIVATE KEY-----' + secret,
  };
  assert.doesNotMatch(JSON.stringify(snapshot(data, Object.keys(data))), /leak-check/);
  for (const url of [
    '/api-key/' + secret,
    '/reset/' + secret,
    '/v1/user%2540' + secret,
    '/items?url=https%3A%2F%2Fdemo.invalid%3Ftoken%3D' + secret,
  ]) {
    assert.doesNotMatch(safeUrl(url, ['url']), /leak-check/);
  }
});
