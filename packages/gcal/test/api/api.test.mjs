import test from 'node:test';
import assert from 'node:assert/strict';
import * as gcal from '../../src/index.mjs';

// The public surface, pinned. A change here is a change users see: bump the
// version to match.
const SNAPSHOT = {
  exports: ['apiVersion', 'create'],
  apiVersion: 1,
  sourceName: 'gcal',
  // With no address the source only polls; with one it also takes pushes.
  pollOnlyMembers: { name: 'string', poll: 'function', degraded: 'function', toEvent: 'function' },
  pushMembers: { name: 'string', poll: 'function', degraded: 'function', toEvent: 'function', parse: 'function', toInputs: 'function' },
};

test('the module exports exactly the pinned names', () => {
  assert.deepEqual(Object.keys(gcal).sort(), SNAPSHOT.exports);
  assert.equal(gcal.apiVersion, SNAPSHOT.apiVersion);
  assert.equal(typeof gcal.create, 'function');
});

const shapeOf = (source) => Object.fromEntries(Object.entries(source).map(([k, v]) => [k, typeof v]));

test('create returns a source with exactly the pinned members', async () => {
  const list = async () => ({ data: { items: [] } });
  const pollOnly = await gcal.create({ client: { events: { list } } });
  assert.equal(pollOnly.name, SNAPSHOT.sourceName);
  assert.deepEqual(shapeOf(pollOnly), SNAPSHOT.pollOnlyMembers);

  const push = await gcal.create({
    address: 'https://example.org/push',
    client: { events: { list, watch: async () => ({ data: {} }) }, channels: { stop: async () => ({}) } },
  });
  assert.equal(push.name, SNAPSHOT.sourceName);
  assert.deepEqual(shapeOf(push), SNAPSHOT.pushMembers);
});

test('create refuses a client without events.list', async () => {
  await assert.rejects(() => gcal.create({ client: {} }), TypeError);
});
