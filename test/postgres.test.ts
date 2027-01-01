import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { PostgresStore, rewind } from '../dist/src/index.js';
import { replay } from '../dist/src/replay.js';
import { sample } from '../example/seed.js';
import { listen } from './helpers.js';

const dbUrl = process.env.TEST_DATABASE_URL;
test(
  'PostgreSQL recording, replay isolation, search, pagination and retention',
  { skip: !dbUrl },
  async (t) => {
    const schema = 'rewind_test_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString: dbUrl });
    await admin.query('CREATE SCHEMA ' + schema);
    t.after(async () => {
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    const url = new URL(dbUrl!);
    url.searchParams.set('options', '-c search_path=' + schema);
    const store = new PostgresStore(url.href);
    const db = new pg.Pool({ connectionString: url.href });
    t.after(async () => {
      await store.close();
      await db.end();
    });
    await store.migrate();
    await store.migrate();
    await db.query('CREATE TABLE ledger(sku text,secret text)');
    let calls = 0;
    const partner = express();
    partner.post('/pay', (_req, res) => {
      calls++;
      res.status(201).json({ state: 'paid', token: 'never-save' });
    });
    const endpoint = await listen(t, partner);
    const capture = rewind({
      store,
      service: 'billing',
      captureExternalCalls: true,
      captureQueries: true,
      fields: ['sku', 'state', 'endpoint', 'token', 'secret'],
    });
    const app = express().use(express.json()).use(capture);
    app.post('/charge', async (req, res) => {
      const { sku } = req.body;
      const { rows } = await db.query(
        'INSERT INTO ledger(sku,secret) VALUES ($1,$2) RETURNING sku,secret',
        [sku, 'never-save'],
      );
      const response = await fetch(endpoint + '/pay', {
        method: 'POST',
        body: JSON.stringify({ sku: rows[0].sku }),
      });
      res.status(201).json(await response.json());
    });
    const root = await listen(t, app);
    const result = await fetch(root + '/charge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer never-save' },
      body: JSON.stringify({ sku: 'desk', endpoint }),
    });
    assert.equal(result.status, 201);
    await capture.close();
    assert.equal(capture.stats().written, 1);
    const [summary] = await store.list({
      service: 'billing',
      search: 'CHarge',
      status: 2,
      method: 'POST',
      limit: 1,
    });
    assert.ok(summary);
    const row = (await store.get(summary.id))!;
    assert.doesNotMatch(JSON.stringify(row), /never-save/);
    assert.deepEqual(
      row.spans.map((s) => s.kind),
      ['db', 'http'],
    );
    await store.put({ ...row, path: '/retry', service: 'wrong-service' });
    assert.deepEqual(await store.get(row.id), row);
    assert.deepEqual(await store.list({ limit: 1, search: '/retry' }), []);
    const replayed = await replay(row, { version: 'local', module: 'test/fixtures/payment.mjs' });
    assert.deepEqual(replayed.changes, []);
    assert.equal(replayed.unused, 0);
    assert.equal(calls, 1);
    assert.equal((await db.query('SELECT * FROM ledger')).rowCount, 1);
    assert.deepEqual(await store.list({ limit: 10, search: "%' OR true --" }), []);
    assert.equal((await store.list({ limit: 10, search: row.traceId })).length, 1);
    const older = { ...sample(), startedAt: '2020-01-01T00:00:00.000Z' };
    await store.put(older);
    await store.put({ ...older, id: randomUUID(), path: '/refund/' + row.id });
    assert.deepEqual(await store.list({ limit: 10, search: row.id.toUpperCase() }), [summary]);
    const [first] = await store.list({ limit: 1, cursor: summary });
    const [second] = await store.list({ limit: 1, cursor: first });
    assert.notEqual(first!.id, second!.id);
    assert.deepEqual(await store.services(), ['billing', 'storefront-api']);
    await assert.rejects(store.prune(0), RangeError);
    assert.equal(await store.prune(2), 2);
    assert.equal((await store.list({ limit: 10 })).length, 1);
  },
);
