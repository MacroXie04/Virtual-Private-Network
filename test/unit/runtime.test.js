import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { SupervisedSingBoxRuntime } from '../../src/runtime/sing-box/supervised.js';
import { SystemdSingBoxRuntime } from '../../src/runtime/sing-box/systemd.js';
import { validateSingBoxConfig } from '../../src/runtime/sing-box/config-check.js';
import { waitForDataPath } from '../../src/runtime/health/readiness.js';

test('config validation invokes a fixed executable without a shell and sanitizes failure', async () => {
  const calls = [];
  await validateSingBoxConfig('/data/revisions/1/sing-box.json', {
    execFile: async (...args) => calls.push(args),
  });
  assert.deepEqual(calls[0][1], ['check', '-c', '/data/revisions/1/sing-box.json']);

  await assert.rejects(validateSingBoxConfig('/secret/key', {
    execFile: async () => { throw new Error('auth_key=do-not-leak'); },
  }), (error) => {
    assert.equal(error.message.includes('do-not-leak'), false);
    return true;
  });
});

test('readiness retries the routed probe and eventually succeeds', async () => {
  let attempts = 0;
  let time = 0;
  const health = {
    listenPort: 19080,
    username: 'vpn-health',
    password: 'health-password',
    targetHost: '1.1.1.1',
    targetPort: 443,
    websocket: {
      connectHost: '127.0.0.1', connectPort: 8443,
      authority: 'vpn.example.com', path: `/${'A'.repeat(43)}`,
    },
  };
  let websocketAttempts = 0;
  await waitForDataPath(health, {
    websocketProbe: async (options) => {
      websocketAttempts += 1;
      assert.equal(options.path, health.websocket.path);
      assert.equal(options.authority, health.websocket.authority);
    },
    probe: async (options) => {
      attempts += 1;
      assert.equal(options.username, health.username);
      assert.equal(options.password, health.password);
      if (attempts < 3) throw new Error('not ready');
    },
    now: () => time,
    wait: async (milliseconds) => { time += milliseconds; },
    timeoutMs: 1000,
    intervalMs: 10,
  });
  assert.equal(attempts, 3);
  assert.equal(websocketAttempts, 3);
});

test('readiness requires each published exit and keeps all probes within one deadline', async () => {
  const profiles = [
    { username: 'vpn-health', password: 'default-password' },
    { username: 'vpn-health-extra', password: 'extra-password' },
  ];
  const health = {
    listenPort: 19080, profiles, targetHost: 'health.example.net', targetPort: 443,
    websocket: { connectHost: '127.0.0.1', connectPort: 8443, authority: 'vpn.example.com', path: `/${'A'.repeat(43)}` },
  };
  let time = 0;
  const seen = [];
  const options = {
    websocketProbe: async () => {},
    probe: async ({ username, password, timeoutMs }) => {
      seen.push(username);
      assert.equal(password, profiles.find((profile) => profile.username === username).password);
      assert.ok(timeoutMs <= 20);
      if (username === profiles[1].username) throw new Error('second exit is unavailable');
    },
    now: () => time,
    wait: async (ms) => { time += ms; },
    timeoutMs: 20, attemptTimeoutMs: 20, intervalMs: 10,
  };
  await assert.rejects(waitForDataPath(health, options), /data path did not become ready/u);
  assert.equal(time, 20);
  assert.deepEqual([...new Set(seen)], profiles.map((profile) => profile.username));
  await waitForDataPath(health, { ...options, probe: async () => true });
});

test('supervised runtime restarts its exact child', async () => {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (signal) => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, signal));
      return true;
    };
    children.push(child);
    return child;
  };
  const runtime = new SupervisedSingBoxRuntime({
    configPath: '/data/runtime/sing-box.json',
    health: {},
    spawn,
    probe: async () => true,
  });
  await runtime.start();
  await runtime.restart();
  assert.equal(children.length, 2);
  assert.equal(runtime.isRunning(), true);
});

test('supervised runtime treats a signal-terminated child as stopped', async () => {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    children.push(child);
    return child;
  };
  const runtime = new SupervisedSingBoxRuntime({
    configPath: '/data/runtime/sing-box.json',
    health: {},
    spawn,
    probe: async () => true,
  });
  await runtime.start();
  children[0].signalCode = 'SIGKILL';

  assert.equal(runtime.isRunning(), false);
  await assert.rejects(runtime.probe(), /not running/u);
  await runtime.start();
  assert.equal(children.length, 2);
  assert.equal(runtime.isRunning(), true);
});

test('supervised restart never spawns a replacement before the old child exits', async () => {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.signals = [];
    child.kill = (signal) => {
      child.signals.push(signal);
      return true;
    };
    children.push(child);
    return child;
  };
  const runtime = new SupervisedSingBoxRuntime({
    configPath: '/data/runtime/sing-box.json',
    health: {},
    spawn,
    probe: async () => true,
    stopTimeoutMs: 5,
    killTimeoutMs: 100,
  });
  await runtime.start();
  const restarting = runtime.restart();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(children[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(children.length, 1);
  children[0].exitCode = 0;
  children[0].emit('exit', 0, 'SIGKILL');
  await restarting;
  assert.equal(children.length, 2);
});

test('a child that survives SIGKILL still reports its eventual exit', async () => {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    children.push(child);
    return child;
  };
  const unexpected = [];
  const runtime = new SupervisedSingBoxRuntime({
    configPath: '/data/runtime/sing-box.json',
    health: {},
    spawn,
    probe: async () => true,
    onUnexpectedExit: (error) => unexpected.push(error.message),
    stopTimeoutMs: 1,
    killTimeoutMs: 1,
  });
  await runtime.start();
  await assert.rejects(runtime.restart(), /did not exit after SIGKILL/u);
  assert.equal(children.length, 1);
  children[0].exitCode = 137;
  children[0].emit('exit', 137, null);
  assert.deepEqual(unexpected, ['sing-box exited unexpectedly (137)']);
});

test('systemd adapter uses only the fixed unit', async () => {
  const calls = [];
  const runtime = new SystemdSingBoxRuntime({
    unit: 'vpn-gateway-sing-box.service',
    health: {},
    execFile: async (command, args, options) => calls.push({ command, args, options }),
    probe: async () => true,
  });
  await runtime.restart();
  await runtime.probe();
  assert.equal(calls[0].command, '/usr/bin/systemctl');
  assert.deepEqual(calls[0].args, ['--no-ask-password', 'restart', 'vpn-gateway-sing-box.service']);
  assert.equal(calls[0].options.timeout, 45_000);
  assert.deepEqual(calls[1].args, ['is-active', '--quiet', 'vpn-gateway-sing-box.service']);
});

test('readiness fails at once on invalid probe input instead of retrying until the deadline', async () => {
  let attempts = 0;
  let waits = 0;
  await assert.rejects(waitForDataPath({ websocket: {} }, {
    websocketProbe: () => { attempts += 1; throw new TypeError('WebSocket probe must use IPv4 loopback'); },
    wait: async () => { waits += 1; },
    timeoutMs: 60_000,
  }), TypeError);
  assert.equal(attempts, 1);
  assert.equal(waits, 0);
});
