// The HTTP client and the Express server use separate processes and event loops.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import express from 'express';
import pg from 'pg';
import { PostgresStore, rewind } from '../dist/src/index.js';

const count = Number(process.env.REQUESTS ?? 10000);
const concurrency = Number(process.env.CONCURRENCY ?? 50);
const maxPending = Number(process.env.MAX_PENDING ?? 1024);
const rate = Number(process.env.SAMPLE_RATE ?? 1);
const database = process.env.TEST_DATABASE_URL;
assert(database, 'Set TEST_DATABASE_URL to a disposable test database');
assert(Number.isSafeInteger(count) && count >= concurrency && count <= 1_000_000);
assert(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 4096);
assert(Number.isSafeInteger(maxPending) && maxPending > 0 && maxPending <= 16384);
assert(rate > 0 && rate <= 1);
const payload = JSON.stringify({ sku: 'chair', quantity: 3, password: 'load-secret' });
const round = (n) => Math.round(n * 100) / 100;

async function serve() {
  const mode = process.argv[2];
  const store = new PostgresStore(database);
  await store.ready();
  const app = express().use(express.json());
  const drops = { capacity: 0, capture: 0, storage: 0 };
  const recorder =
    mode === 'baseline'
      ? undefined
      : rewind({
          store,
          fields: ['sku', 'quantity', 'available'],
          captureQueries: true,
          captureExternalCalls: true,
          service: 'load',
          sampleRate: rate,
          maxPending,
          onDrop: (r) => drops[r]++,
        });
  if (recorder) app.use(recorder);
  let inflight = 0,
    peakInFlight = 0;
  app.post('/stock', async (req, res) => {
    peakInFlight = Math.max(++inflight, peakInFlight);
    await sleep(5);
    inflight--;
    res.json({ available: req.body.quantity < 5, sku: req.body.sku });
  });
  const server = app.listen({ port: 0, host: '127.0.0.1', backlog: 4096 });
  await once(server, 'listening');
  process.send(server.address().port);
  process.on('disconnect', () => process.exit());
  process.on('message', async (cmd) => {
    await recorder?.flush();
    if (cmd === 'reset') {
      for (const key in drops) drops[key] = 0;
      peakInFlight = 0;
      process.send({ written: recorder?.stats().written ?? 0 });
    } else {
      server.close();
      server.closeAllConnections();
      await recorder?.close();
      await store.close();
      process.send(
        {
          peakMiB: round(process.resourceUsage().maxRSS / 1024),
          peakInFlight,
          written: recorder?.stats().written ?? 0,
          drops,
        },
        () => process.exit(),
      );
    }
  });
}

async function measure(mode, url) {
  const child = fork(new URL(import.meta.url), [mode], {
    env: { ...process.env, TEST_DATABASE_URL: url },
  });
  const agent = new Agent({
    keepAlive: true,
    maxSockets: concurrency,
    maxFreeSockets: concurrency,
  });
  try {
    const messages = [];
    let waiter;
    child.on('message', (m) => {
      if (waiter) {
        waiter.resolve(m);
        waiter = undefined;
      } else messages.push(m);
    });
    child.on('exit', () => waiter?.reject(new Error('load server exited')));
    function receive() {
      if (messages.length) return Promise.resolve(messages.shift());
      waiter = Promise.withResolvers();
      return waiter.promise;
    }
    const port = await receive();
    const call = () =>
      new Promise((resolve, reject) => {
        const start = performance.now();
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/stock',
            method: 'POST',
            agent,
            headers: { 'content-type': 'application/json', authorization: 'Bearer load-secret' },
          },
          (res) => {
            let data = '';
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('error', reject);
            res.on('end', () => {
              if (res.statusCode !== 200 || data !== '{"available":true,"sku":"chair"}')
                reject(new Error('incorrect application response'));
              else resolve(performance.now() - start);
            });
          },
        );
        req.setTimeout(30000, () => req.destroy(new Error('load request timed out')));
        req.on('error', reject);
        req.end(payload);
      });
    async function drive(number) {
      const samples = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (next++ < number) samples.push(await call());
        }),
      );
      return samples;
    }
    await drive(Math.max(500, concurrency));
    child.send('reset');
    const warm = await receive();
    const start = performance.now();
    const times = await drive(count);
    const elapsed = performance.now() - start;
    child.send('finish');
    const summary = await receive();
    const drainMs = round(performance.now() - start - elapsed);
    times.sort((a, b) => a - b);
    const percentile = (p) => round(times[Math.ceil(p * times.length) - 1]);
    const written = summary.written - warm.written;
    assert.equal(summary.drops.storage + summary.drops.capture, 0);
    if (mode === 'capture' && rate === 1) assert.equal(written + summary.drops.capacity, count);
    return {
      mode,
      requests: times.length,
      rps: Math.round((count * 1000) / elapsed),
      p50ms: percentile(0.5),
      p95ms: percentile(0.95),
      p99ms: percentile(0.99),
      ...summary,
      written,
      warmupWritten: warm.written,
      drainMs,
    };
  } finally {
    agent.destroy();
    if (child.connected) child.disconnect();
  }
}

async function main() {
  const schema = 'load_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: database });
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(database);
  url.searchParams.set('options', '-c search_path=' + schema);
  const store = new PostgresStore(url.href);
  try {
    await store.migrate();
    const results = [];
    for (const mode of ['baseline', 'capture']) results.push(await measure(mode, url.href));
    const {
      rows: [totals],
    } = await admin.query(
      `SELECT count(*)::int AS rows, count(*) FILTER(WHERE recording::text LIKE '%load-secret%')::int AS leaks FROM ${schema}.rewind_recordings`,
    );
    assert.equal(totals.leaks, 0);
    assert.equal(totals.rows, results[1].written + results[1].warmupWritten);
    console.log(
      JSON.stringify({ node: process.version, concurrency, maxPending, rate, results }, null, 2),
    );
    if (process.env.REQUIRE_ALL === '1')
      assert.equal(results[1].drops.capacity, 0, 'capacity drops');
  } finally {
    await store.close();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
}
if (process.send) await serve();
else await main();
