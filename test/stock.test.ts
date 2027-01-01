import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { rewind, PostgresStore } from '../dist/src/index.js';
import { replay } from '../dist/src/console.js';
import { listen } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;
test(
  'concurrent reservations replay both sold-out and accepted outcomes without repeating writes or dispatches',
  { skip: !url },
  async (t) => {
    const schema = 'stock_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    const config = new URL(url!);
    config.searchParams.set('options', '-c search_path=' + schema);
    const db = new pg.Pool({ connectionString: config.href, max: 4 });
    const store = new PostgresStore(config.href);
    t.after(async () => {
      await db.end();
      await store.close();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    const delivered: string[] = [];
    const partner = await listen(
      t,
      express()
        .use(express.json())
        .post('/dispatch', (req, res) => {
          assert.equal(req.headers.authorization, 'Bearer secret-for-test');
          delivered.push(req.body.requestId);
          res.status(202).end();
        }),
    );
    await store.migrate();
    await db.query(
      'CREATE TABLE stock (sku text PRIMARY KEY, available integer, endpoint text, secret text); CREATE TABLE reservations (id uuid PRIMARY KEY,sku text)',
    );
    await db.query('INSERT INTO stock VALUES ($1,$2,$3,$4)', [
      'sku-a',
      8,
      partner + '/dispatch',
      'secret-for-test',
    ]);
    const capture = rewind({
      store,
      service: 'stock',
      captureQueries: true,
      captureExternalCalls: true,
      fields: ['sku', 'quantity', 'requestId', 'remaining', 'available', 'endpoint', 'state'],
    });
    const { inventory } = await import(new URL('./fixtures/stock.mjs', import.meta.url).href);
    const root = await listen(t, express().use(express.json()).use(capture).use(inventory(db)));
    const statuses = await Promise.all(
      Array.from({ length: 24 }, async () => {
        const requestId = randomUUID();
        const response = await fetch(root + '/reserve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sku: 'sku-a', requestId, quantity: 1 }),
        });
        assert.equal((await response.json()).requestId, requestId);
        return response.status;
      }),
    );
    await capture.close();
    assert.equal(statuses.filter((v) => v === 201).length, 8);
    assert.equal(statuses.filter((v) => v === 409).length, 16);
    assert.equal(capture.stats().written, 24);
    const all = await store.list({ limit: 24 });
    for (const status of [201, 409]) {
      const record = (await store.get(all.find((row) => row.status === status)!.id))!;
      assert.doesNotMatch(JSON.stringify(record), /secret-for-test/);
      assert.equal(record.spans.length, status === 201 ? 3 : 1);
      const result = await replay(record, { version: 'same', module: 'test/fixtures/stock.mjs' });
      assert.deepEqual(result.changes, []);
      assert.equal(result.unused, 0);
    }
    assert.equal(delivered.length, 8);
    assert.equal(new Set(delivered).size, 8);
    assert.equal((await db.query('SELECT * FROM reservations')).rowCount, 8);
    assert.equal((await db.query('SELECT available FROM stock')).rows[0].available, 0);
  },
);
