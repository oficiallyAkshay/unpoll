import test from 'node:test';
import assert from 'node:assert/strict';
import * as constants from '../src/constants.mjs';

test('runtime hosts are full URLs', () => {
  assert.ok(constants.HOSTS.every((h) => h.startsWith('https://')));
});
