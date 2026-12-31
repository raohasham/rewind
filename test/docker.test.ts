import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../dist/src/replay.js';
import { sample } from '../example/seed.js';
const image = process.env.TEST_REPLAY_IMAGE;
test(
  'replays inside a read-only container with no network interface',
  { skip: !image },
  async () => {
    const target = { image, version: 'test', module: 'dist/example/candidate.js' };
    const result = await replay(sample(), target, 30000);
    assert.equal(result.response.status, 402);
    assert.equal(result.unused, 0);
    const row = sample();
    row.spans = [];
    await assert.rejects(replay(row, target, 30000), /Blocked/);
  },
);
