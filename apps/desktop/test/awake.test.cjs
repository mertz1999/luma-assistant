const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AutomaticWake } = require('../src/awake.cjs');

const settled = () => new Promise(resolve => setImmediate(resolve));
function fixture(readActivity) {
  const assertions = new Map(), started = [], stopped = [], scheduled = [];
  const power = {
    start(type) { const id = started.length; started.push(type); assertions.set(id, type); return id; },
    stop(id) { stopped.push(id); return assertions.delete(id); },
    isStarted(id) { return assertions.has(id); },
  };
  const wake = new AutomaticWake({ powerSaveBlocker: power, readActivity,
    schedule(callback, delay) { const timer = { callback, delay, cancelled: false }; scheduled.push(timer); return timer; },
    cancel(timer) { timer.cancelled = true; },
  });
  async function poll() {
    const timer = scheduled.shift();
    assert.ok(timer && !timer.cancelled);
    timer.callback();
    await settled();
  }
  return { wake, power, started, stopped, scheduled, poll };
}

test('one or more chats share a blocker until the last chat and task finish', async () => {
  const activity = { activeRuns: 2, activeTasks: 0 };
  const f = fixture(async () => activity);
  f.wake.start();
  await settled();
  assert.deepEqual(f.started, ['prevent-app-suspension']);
  activity.activeRuns = 1;
  await f.poll();
  assert.equal(f.wake.isActive(), true);
  activity.activeRuns = 0; activity.activeTasks = 1;
  await f.poll();
  assert.equal(f.wake.isActive(), true, 'task work is protected after its chat finishes');
  activity.activeTasks = 0;
  await f.poll();
  assert.equal(f.wake.isActive(), false);
  assert.equal(f.started.length, 1);
  assert.deepEqual(f.stopped, [0]);
  f.wake.stop();
});

test('new local work reacquires protection after the engine was idle', async () => {
  const activity = { activeRuns: 0, activeTasks: 0 };
  const f = fixture(async () => activity);
  f.wake.start();
  await settled();
  assert.equal(f.wake.isActive(), false);
  activity.activeTasks = 1;
  await f.poll();
  assert.equal(f.wake.isActive(), true);
  activity.activeTasks = 0;
  await f.poll();
  assert.equal(f.wake.isActive(), false);
  f.wake.stop();
});

test('missing or invalid activity keeps the Mac awake until confirmed idle', async () => {
  let result = { activeRuns: 1, activeTasks: 0 };
  const f = fixture(async () => { if (result instanceof Error) throw result; return result; });
  f.wake.start(); await settled();
  for (const invalid of [new Error('engine timeout'), null, {}, {activeRuns:-1,activeTasks:0}, {activeRuns:NaN,activeTasks:0}]) {
    result = invalid;
    await f.poll();
    assert.equal(f.wake.isActive(), true);
  }
  result = { activeRuns: 0, activeTasks: 0 };
  await f.poll();
  assert.equal(f.wake.isActive(), false);
  result = new Error('new activity unknown');
  await f.poll();
  assert.equal(f.wake.isActive(), true);
  f.wake.stop();
});

test('automatic protection never releases the separate Keep screen on blocker', async () => {
  const f = fixture(async () => ({activeRuns:0,activeTasks:0}));
  const manual = f.power.start('prevent-display-sleep');
  f.wake.start(); await settled();
  assert.equal(f.wake.isActive(), false);
  assert.equal(f.power.isStarted(manual), true);
  f.wake.stop();
  assert.equal(f.power.isStarted(manual), true);
  assert.deepEqual(f.stopped, [1]);
});

test('stopping an engine releases its blocker and ignores late responses', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  f.wake.start();
  assert.equal(f.wake.isActive(), true);
  f.wake.stop();
  assert.equal(f.wake.isActive(), false);
  resolve({activeRuns:3,activeTasks:1}); await settled();
  assert.equal(f.wake.isActive(), false);
  assert.equal(f.scheduled.length, 0);
});

test('an old engine response cannot clear the replacement engine protection', async () => {
  const resolve = [];
  const f = fixture(() => new Promise(done => resolve.push(done)));
  f.wake.start(); f.wake.start();
  resolve[0]({activeRuns:0,activeTasks:0}); await settled();
  assert.equal(f.wake.isActive(), true);
  assert.equal(f.scheduled.length, 0);
  resolve[1]({activeRuns:1,activeTasks:0}); await settled();
  assert.equal(f.wake.isActive(), true);
  assert.equal(f.scheduled.length, 1);
  f.wake.stop();
});

test('slow health checks never overlap and cancelled timers cannot restart polling', async () => {
  let resolve, calls = 0;
  const f = fixture(() => { calls++; return new Promise(done => { resolve = done; }); });
  f.wake.start(); await settled();
  assert.equal(calls, 1);
  assert.equal(f.scheduled.length, 0);
  resolve({activeRuns:0,activeTasks:0}); await settled();
  const timer = f.scheduled[0];
  assert.equal(timer.delay, 2000);
  f.wake.stop();
  assert.equal(timer.cancelled, true);
  timer.callback(); await settled();
  assert.equal(calls, 1);
});

test('a cancelled old timer cannot hide the replacement engine timer', async () => {
  const f = fixture(async () => ({activeRuns:1,activeTasks:0}));
  f.wake.start(); await settled();
  const old = f.scheduled[0];
  f.wake.start(); await settled();
  const replacement = f.scheduled[1];
  old.callback();
  f.wake.stop();
  assert.equal(replacement.cancelled, true);
});
