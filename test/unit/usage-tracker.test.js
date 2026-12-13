import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { USAGE_SCHEMA_VERSION, UsageTracker } from '../../src/control/authority/usage.js';

async function scratch(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vpn-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'usage.json');
}

const counter = (user, direction, value) => ({ name: `user>>>${user}>>>traffic>>>${direction}`, value });

test('usage folds counter deltas, detects restarts and persists per-user totals', async (t) => {
  const file = await scratch(t);
  let counters = [];
  const clock = { at: '2026-09-11T00:00:00.000Z' };
  const tracker = new UsageTracker({ path: file, query: async () => counters, now: () => new Date(clock.at) });
  assert.equal(await tracker.load(), false);
  assert.equal(await tracker.sample(), false);
  await assert.rejects(stat(file), (error) => error.code === 'ENOENT');

  counters = [counter('alice', 'uplink', 100), counter('alice', 'downlink', 40), { name: 'inbound>>>vless-in>>>traffic>>>uplink', value: 999 }];
  assert.equal(await tracker.sample(), true);
  assert.deepEqual(tracker.forUser('alice'), { uplinkBytes: 100, downlinkBytes: 40, updatedAt: clock.at });
  assert.equal(tracker.forUser('bob'), null);

  clock.at = '2026-09-11T00:00:30.000Z';
  counters = [counter('alice', 'uplink', 150), counter('alice', 'downlink', 40), counter('alice@0123456789abcdef', 'downlink', 10)];
  assert.equal(await tracker.sample(), true);
  assert.deepEqual(tracker.forUser('alice'), { uplinkBytes: 150, downlinkBytes: 50, updatedAt: clock.at });

  // A restart the controller knows about: counters begin again from zero.
  await tracker.markRestarted();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).counters, {});
  counters = [counter('alice', 'uplink', 20), counter('alice', 'downlink', 5)];
  await tracker.sample();
  assert.deepEqual(tracker.forUser('alice'), { uplinkBytes: 170, downlinkBytes: 55, updatedAt: clock.at });

  // A restart the controller did not observe: a lower value is a fresh counter.
  counters = [counter('alice', 'uplink', 5)];
  await tracker.sample();
  assert.equal(tracker.forUser('alice').uplinkBytes, 175);
  counters = [counter('alice', 'uplink', 5), counter('alice', 'downlink', 3)];
  await tracker.sample();
  assert.equal(tracker.forUser('alice').downlinkBytes, 58);

  const persisted = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(persisted.schemaVersion, USAGE_SCHEMA_VERSION);
  assert.deepEqual(persisted.users.alice, { uplinkBytes: 175, downlinkBytes: 58, updatedAt: clock.at });
  assert.deepEqual(persisted.counters, { 'user>>>alice>>>traffic>>>uplink': 5, 'user>>>alice>>>traffic>>>downlink': 3 });
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // A new controller continues from the stored counters instead of double counting.
  const reloaded = new UsageTracker({ path: file, query: async () => counters, now: () => new Date(clock.at) });
  assert.equal(await reloaded.load(), true);
  counters = [counter('alice', 'uplink', 9), counter('alice', 'downlink', 3)];
  assert.equal(await reloaded.sample(), true);
  assert.deepEqual(reloaded.forUser('alice'), { uplinkBytes: 179, downlinkBytes: 58, updatedAt: clock.at });
});

test('usage sampling is serialized and a failed query leaves totals untouched', async (t) => {
  const file = await scratch(t);
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const tracker = new UsageTracker({
    path: file,
    query: async () => {
      calls += 1;
      if (calls === 1) { order.push('slow-start'); await gate; order.push('slow-end'); return [counter('alice', 'uplink', 10)]; }
      if (calls === 2) { order.push('fast'); return [counter('alice', 'uplink', 30)]; }
      throw new Error('stats unavailable');
    },
  });
  const first = tracker.sample();
  const second = tracker.sample();
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(order, ['slow-start', 'slow-end', 'fast']);
  assert.equal(tracker.forUser('alice').uplinkBytes, 30);
  await assert.rejects(tracker.sample(), /stats unavailable/u);
  assert.equal(tracker.forUser('alice').uplinkBytes, 30);
});

test('usage tracker rejects corrupt files and invalid construction', async (t) => {
  const file = await scratch(t);
  await writeFile(file, '{"schemaVersion":1,"users":{"alice":{"uplinkBytes":-1}},"counters":{}}\n', { mode: 0o600 });
  await assert.rejects(new UsageTracker({ path: file, query: async () => [] }).load(), /invalid usage record/u);
  await writeFile(file, '{"schemaVersion":2,"users":{},"counters":{}}\n', { mode: 0o600 });
  await assert.rejects(new UsageTracker({ path: file, query: async () => [] }).load(), /unsupported usage file/u);
  assert.throws(() => new UsageTracker({ path: 'relative.json' }), TypeError);
  assert.throws(() => new UsageTracker({ path: file, query: 'nope' }), TypeError);
});

test('an unreadable usage file is preserved instead of being overwritten by empty totals', async (t) => {
  const file = await scratch(t);
  const history = '{"schemaVersion":1,"users":{"alice":{"uplinkBytes":7,"downlinkBytes":9,"updatedAt":"2026-01-01T00:00:00.000Z"}},"counters":{}}\n';
  // Valid content with a mode a careless restore might leave behind.
  await writeFile(file, history, { mode: 0o644 });
  await chmod(file, 0o644);
  const clock = () => new Date('2026-09-11T01:02:03.456Z');
  const tracker = new UsageTracker({ path: file, query: async () => [counter('bob', 'uplink', 5)], now: clock });
  await assert.rejects(tracker.load());
  const directory = path.dirname(file);
  assert.deepEqual((await readdir(directory)).sort(), ['usage.json.rejected-20260911T010203456Z']);
  assert.equal(await readFile(path.join(directory, 'usage.json.rejected-20260911T010203456Z'), 'utf8'), history);

  assert.equal(await tracker.sample(), true);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).users), ['bob']);
  assert.equal(await readFile(path.join(directory, 'usage.json.rejected-20260911T010203456Z'), 'utf8'), history);
});

test('usage persistence stops when an unreadable file cannot be moved aside', { skip: process.getuid?.() === 0 }, async (t) => {
  const file = await scratch(t);
  const directory = path.dirname(file);
  const history = '{"schemaVersion":2,"users":{},"counters":{}}\n';
  await writeFile(file, history, { mode: 0o600 });
  await chmod(directory, 0o500);
  t.after(() => chmod(directory, 0o700).catch(() => {}));
  const tracker = new UsageTracker({ path: file, query: async () => [counter('bob', 'uplink', 5)] });
  await assert.rejects(tracker.load(), /unsupported usage file/u);
  await chmod(directory, 0o700);
  assert.equal(await tracker.sample(), true);
  assert.equal(await readFile(file, 'utf8'), history);
  assert.deepEqual(await readdir(directory), ['usage.json']);
});

test('usage forgets users that left state and never writes an unloadable history', async (t) => {
  const file = await scratch(t);
  let known = new Set(['alice', 'bob']);
  let counters = [counter('alice', 'uplink', 10), counter('bob', 'uplink', 20)];
  const tracker = new UsageTracker({ path: file, query: async () => counters, knownUsers: async () => known });
  await tracker.sample();
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).users).sort(), ['alice', 'bob']);
  known = new Set(['alice']);
  counters = [counter('alice', 'uplink', 10)];
  await tracker.sample();
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).users), ['alice']);
  assert.equal(tracker.forUser('bob'), null);

  // A failing lookup prunes nothing.
  const lenient = new UsageTracker({ path: file, query: async () => [], knownUsers: async () => { throw new Error('state unavailable'); } });
  await lenient.load();
  assert.equal(await lenient.prune(), false);
  assert.ok(lenient.forUser('alice'));

  const huge = new UsageTracker({ path: file, query: async () => [] });
  await huge.load();
  for (let index = 0; index < 40_000; index += 1) {
    huge.users.set(`user-${index}-${'x'.repeat(40)}`, { uplinkBytes: 1, downlinkBytes: 1, updatedAt: '2026-01-01T00:00:00.000Z' });
  }
  const before = await readFile(file, 'utf8');
  await assert.rejects(huge.persist(), /exceeds its size limit/u);
  assert.equal(await readFile(file, 'utf8'), before);
});
