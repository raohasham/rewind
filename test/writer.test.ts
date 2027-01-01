import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BatchWriter } from '../src/writer.js';

test('writer bounds batch size, drains on shutdown and preserves order', async () => {
  const batches: number[][] = [];
  const writer = new BatchWriter(async (rows) => {
    batches.push(rows.flat() as number[]);
  });
  const ids = Array.from({ length: 90 }, (_, i) => i);
  const writes = ids.map((id) => writer.enqueue([id]));
  await writer.close();
  await Promise.all(writes);
  assert.deepEqual(
    batches.map((b) => b.length),
    [32, 32, 26],
  );
  assert.deepEqual(batches.flat(), ids);
  await assert.rejects(writer.enqueue([1]), /closed/);
});

test('writer retries the same IDs after a transient failure and isolates bad rows', async () => {
  let calls = 0;
  const written: string[] = [];
  const writer = new BatchWriter(async (rows) => {
    calls++;
    if (calls === 1) throw Object.assign(new Error(), { code: 'ECONNRESET' });
    if (rows.some((r) => r[0] === 'bad')) throw Object.assign(new Error(), { code: '22P02' });
    written.push(...(rows.flat() as string[]));
  });
  const results = await Promise.allSettled(
    ['first', 'bad', 'last'].map((value) => writer.enqueue([value])),
  );
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected', 'fulfilled'],
  );
  assert.deepEqual(written, ['first', 'last']);
  await writer.close();
});

test('writer rejects excess work and releases queued requests when storage stays down', async () => {
  let calls = 0;
  const writer = new BatchWriter(async () => {
    calls++;
    throw Object.assign(new Error(), { code: 'ECONNREFUSED' });
  });
  const pending = Promise.allSettled(Array.from({ length: 4096 }, (_, i) => writer.enqueue([i])));
  await assert.rejects(writer.enqueue([1]), /at capacity/);
  assert.equal((await pending).filter((r) => r.status === 'rejected').length, 4096);
  assert.equal(calls, 3);
  await assert.rejects(writer.enqueue([1]), /unavailable/);
  await writer.close();
});
