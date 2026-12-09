import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KernelClock,
  ClockSampleBuffer,
  BASE_WALL_MS,
} from '../src/clock.js';
import { Hlc, compareHlc } from '../src/hlc.js';
import { TimeService } from '../src/time-service.js';
import { CoherentScheduler, SchedulerCapacityError } from '../src/scheduler.js';

function harness(maxTimers = 1000) {
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const time = new TimeService({ clock });
  const scheduler = new CoherentScheduler({ time, maxTimers });
  return { clock, time, scheduler };
}

function pump(scheduler, clock, toMono) {
  while (clock.nowMono() < toMono) {
    clock.advance(1);
    scheduler.tick();
  }
}

test('clock sample ring stays at fixed capacity and counts evictions', () => {
  const buffer = new ClockSampleBuffer(3);
  for (let i = 0; i < 5; i += 1) buffer.add({ kind: 'sample', i });
  assert.equal(buffer.size, 3);
  assert.equal(buffer.evicted, 2);
  assert.equal(buffer.totalAdded, 5);
  assert.deepEqual(buffer.samples.map((s) => s.i), [2, 3, 4]);
  assert.ok(buffer.byteEstimate() <= 3 * 160);
});

test('slew scales wall rate while mono advances at rate 1', () => {
  const clock = new KernelClock();
  clock.startSlew({ durationMs: 1000, rate: 1.2 });
  clock.advance(1000);
  assert.equal(clock.nowMono(), 1000);
  assert.ok(Math.abs(clock.nowWall() - (BASE_WALL_MS + 1200)) < 1e-6);
  assert.equal(clock.slew, null);
});

test('HLC physical high-water never moves backwards after a wall step', () => {
  const hlc = new Hlc();
  assert.deepEqual(hlc.tick(1_000), { p: 1_000, l: 0 });
  assert.deepEqual(hlc.tick(900), { p: 1_000, l: 1 });
  assert.deepEqual(hlc.tick(950), { p: 1_000, l: 2 });
  assert.ok(compareHlc({ p: 1000, l: 2 }, { p: 1000, l: 1 }) > 0);
  const restored = new Hlc();
  restored.restore({ physical: 5000, logical: 9 });
  restored.tick(10);
  assert.equal(restored.physical, 5000);
  assert.equal(restored.logical, 10);
});

test('monotonic timers do not fire early on a huge forward wall step', () => {
  const { clock, scheduler } = harness();
  let fires = 0;
  scheduler.schedule({ id: 'a', ttlMs: 1000, callback: () => { fires += 1; } });
  pump(scheduler, clock, 500);
  clock.stepWall(100_000, 'rogue-process');
  scheduler.tick();
  assert.equal(fires, 0);
  pump(scheduler, clock, 1000);
  assert.equal(fires, 1);
  assert.equal(scheduler.fireLog.length, 1);
  assert.equal(scheduler.fireLog[0].firedMono, 1000);
});

test('monotonic timers still fire after a huge backward wall step (no permanent timer)', () => {
  const { clock, scheduler } = harness();
  let fires = 0;
  scheduler.schedule({ id: 'b', ttlMs: 1000, callback: () => { fires += 1; } });
  pump(scheduler, clock, 500);
  clock.stepWall(-100_000, 'rogue-process');
  scheduler.tick();
  assert.equal(fires, 0);
  pump(scheduler, clock, 1000);
  assert.equal(fires, 1);
  assert.equal(scheduler.activeCount, 0);
});

test('a once timer delivers exactly one token even if tick is repeated', () => {
  const { clock, scheduler } = harness();
  let calls = 0;
  scheduler.schedule({ id: 'once', ttlMs: 10, callback: () => { calls += 1; } });
  pump(scheduler, clock, 10);
  scheduler.tick();
  scheduler.tick();
  assert.equal(calls, 1);
  assert.equal(scheduler.fireLog.length, 1);
  assert.equal(scheduler.metrics.duplicateTokens, 0);
});

test('interval timers keep fixed-rate cadence with one occurrence per tick', () => {
  const { clock, scheduler } = harness();
  const counts = { n: 0 };
  scheduler.schedule({ id: 'tick', kind: 'interval', periodMs: 100, callback: () => { counts.n += 1; } });
  pump(scheduler, clock, 500);
  assert.equal(counts.n, 5);
  assert.deepEqual(scheduler.fireLog.map((r) => r.occurrence), [1, 2, 3, 4, 5]);
  assert.equal(scheduler.activeCount, 1);
});

test('cancelled timers never fire and cancel removes heap entries immediately', () => {
  const { clock, scheduler } = harness();
  const fired = [];
  scheduler.schedule({ id: 'live', ttlMs: 100, callback: () => fired.push('live') });
  scheduler.schedule({ id: 'dead', ttlMs: 100, callback: () => fired.push('dead') });
  assert.equal(scheduler.activeCount, 2);
  assert.equal(scheduler.cancel('dead'), true);
  assert.equal(scheduler.activeCount, 1);
  pump(scheduler, clock, 100);
  assert.deepEqual(fired, ['live']);
  assert.equal(scheduler.cancel('dead'), false);
});

test('heap orders out-of-order deadlines correctly', () => {
  const { clock, scheduler } = harness();
  const order = [];
  scheduler.schedule({ id: 'late', ttlMs: 300, callback: () => order.push('late') });
  scheduler.schedule({ id: 'early', ttlMs: 100, callback: () => order.push('early') });
  scheduler.schedule({ id: 'mid', ttlMs: 200, callback: () => order.push('mid') });
  pump(scheduler, clock, 300);
  assert.deepEqual(order, ['early', 'mid', 'late']);
});

test('active timer cap rejects overflow and reuses freed slots', () => {
  const { scheduler } = harness(3);
  scheduler.schedule({ id: 't0', ttlMs: 1_000_000 });
  scheduler.schedule({ id: 't1', ttlMs: 1_000_000 });
  scheduler.schedule({ id: 't2', ttlMs: 1_000_000 });
  assert.throws(() => scheduler.schedule({ id: 't3', ttlMs: 1 }), SchedulerCapacityError);
  const overflow = scheduler.trySchedule({ id: 't3', ttlMs: 1 });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, 'capacity');
  assert.equal(scheduler.metrics.rejected, 2);
  scheduler.cancel('t0');
  const reused = scheduler.trySchedule({ id: 't4', ttlMs: 1 });
  assert.equal(reused.ok, true);
  assert.equal(scheduler.activeCount, 3);
  assert.equal(scheduler.memoryStats().withinCap, true);
});

test('reschedule moves a timer to a new monotonic deadline', () => {
  const { clock, scheduler } = harness();
  let calls = 0;
  scheduler.schedule({ id: 'r', ttlMs: 100, callback: () => { calls += 1; } });
  pump(scheduler, clock, 80);
  assert.equal(scheduler.reschedule('r', { ttlMs: 200 }), true);
  pump(scheduler, clock, 100);
  assert.equal(calls, 0);
  pump(scheduler, clock, 280);
  assert.equal(calls, 1);
});
