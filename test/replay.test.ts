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
