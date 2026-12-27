import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reach } from '../src/client/format.ts';

test('the first view fits the data that exists', () => {
  const M = 60e6, now = 1e9 * M, at = (...minutes: number[]) => reach(minutes.map((m) => now - m * M), now, [15, 60, 360, 1440, 4320, 10080], 4320);
  assert.equal(at(3), 15); assert.equal(at(3, 40), 60); assert.equal(at(2000), 4320); assert.equal(at(9000), 4320); assert.equal(at(), 4320);
});
