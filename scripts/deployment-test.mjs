// Disposable project, private credentials, random loopback ports. Never uses the live stack.
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import express from 'express';
import pg from 'pg';
import { PostgresStore, rewind } from '../dist/src/index.js';

const run = promisify(execFile);
const project = 'rewind-smoke-' + randomBytes(8).toString('hex');
// With a port of 0 Docker assigns a new port on restart. Keep the SDK endpoint stable.
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const dbPort = String(socket.address().port);
await new Promise((resolve) => socket.close(resolve));
const env = {
  ...process.env,
  REWIND_DB_PORT: dbPort,
  REWIND_PORT: '0',
  REWIND_IMAGE: 'rewind-console:local',
};
for (const key of [
  'ADMIN_PASSWORD',
  'WRITER_PASSWORD',
  'READER_PASSWORD',
  'RETENTION_PASSWORD',
  'REWIND_TOKEN',
  'REWIND_VIEWER_TOKEN',
])
  env[key] = randomBytes(32).toString('hex');
const compose = async (...args) => {
  const { stdout } = await run(
    'docker',
    ['compose', '--project-name', project, '--file', 'compose.deploy.yaml', ...args],
    { env, timeout: 180000 },
  );
  return stdout.trim();
};
async function address(service, port) {
  const dest = await compose('port', service, port);
  assert.match(dest, /^127\.0\.0\.1:\d+$/);
  return dest;
}
async function check() {
  await compose('up', '--wait', '--wait-timeout', '120', '--no-build');
  const base = 'http://' + (await address('console', '3000'));
  const host = await address('db', '5432');
  const reader = 'postgres://rewind_reader:' + env.READER_PASSWORD + '@' + host + '/rewind';
  const writer = 'postgres://rewind_writer:' + env.WRITER_PASSWORD + '@' + host + '/rewind';
  const writable = new PostgresStore(writer);
  const read = new pg.Client({ connectionString: reader });
  await read.connect();
  try {
    await assert.rejects(read.query('DELETE FROM rewind_recordings WHERE false'), {
      code: '42501',
    });
    await assert.rejects(writable.list({ limit: 1 }), { code: '42501' });
  } finally {
    await read.end();
  }
  const capture = rewind({ store: writable, fields: ['sku', 'quantity'], service: 'deploy-check' });
  const app = express().use(express.json()).use(capture);
  app.post('/orders', (req, res) => res.status(201).json(req.body));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async () => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sku: 'desk', quantity: 2, password: 'private-test' }),
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).password, 'private-test');
    await capture.flush();
  };
  const api = async (path) => {
    const response = await fetch(base + '/api/' + path, {
      headers: { authorization: 'Bearer ' + env.REWIND_VIEWER_TOKEN },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    assert.equal((await fetch(base + '/api/config')).status, 401);
    assert.equal((await api('config')).role, 'viewer');
    await post();
    assert.equal(capture.stats().written, 1);
    const first = (await api('requests')).rows[0];
    const record = await api('requests/' + first.id);
    assert.doesNotMatch(JSON.stringify(record), /private-test/);
    console.log('Viewer, writer and reader permissions and persisted redaction verified');
    await compose('stop', 'db');
    await delay(1200);
    assert.equal((await fetch(base + '/health/ready')).status, 503);
    assert.equal((await fetch(base + '/health/live')).status, 200);
    await post();
    assert.equal(capture.stats().dropped, 1);
    console.log(
      'Recording database offline. Application returned 201, readiness 503, liveness 200',
    );
    await compose('start', 'db');
    for (let i = 0; i < 30; i++) {
      await delay(1100);
      if ((await fetch(base + '/health/ready')).ok) break;
    }
    assert.equal((await fetch(base + '/health/ready')).status, 200);
    assert.equal(await address('db', '5432'), host);
    await delay(1600);
    await post();
    assert.equal(capture.stats().written, 2);
    assert.equal((await api('requests')).rows.length, 2);
    assert.deepEqual(await api('requests/' + first.id), record);
    await compose('run', '--rm', '--no-deps', 'prune');
    assert.equal((await api('requests')).rows.length, 2);
    console.log('Recovery, persistence across restart and retention role verified');
  } finally {
    server.close();
    server.closeAllConnections();
    await capture.close();
    await writable.close();
  }
}
try {
  await check();
} finally {
  await compose('down', '--volumes', '--remove-orphans');
}
