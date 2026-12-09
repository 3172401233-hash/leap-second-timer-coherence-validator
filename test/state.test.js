import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KernelClock, BASE_WALL_MS } from '../src/clock.js';
import { TimeService } from '../src/time-service.js';
import { CoherentScheduler } from '../src/scheduler.js';
import { LeaseManager } from '../src/leases.js';
import { RetryCoordinator } from '../src/retry.js';
import { TlsSessionCache } from '../src/tls.js';

function env(maxTimers = 10_000) {
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const time = new TimeService({ clock });
  const scheduler = new CoherentScheduler({ time, maxTimers });
  const pump = (to) => {
    while (clock.nowMono() < to) {
      clock.advance(1);
      scheduler.tick();
    }
  };
  return { clock, time, scheduler, pump };
}

test('lease expires exactly once at its monotonic deadline', () => {
  const { clock, scheduler, pump } = env();
  const expirations = [];
  const leases = new LeaseManager({ time: new TimeService({ clock }), scheduler, onExpire: (l) => expirations.push(l.leaseId) });
  leases.acquire({ leaseId: 'L1', ttlMs: 1000 });
  pump(1000);
  assert.equal(leases.get('L1').state, 'expired');
  assert.deepEqual(expirations, ['L1']);
  scheduler.tick();
  scheduler.tick();
  assert.deepEqual(expirations, ['L1']);
});

test('released lease never expires and its timer is removed', () => {
  const { clock, scheduler, pump } = env();
  const leases = new LeaseManager({ time: new TimeService({ clock }), scheduler });
  leases.acquire({ leaseId: 'L1', ttlMs: 1000 });
  assert.equal(leases.release('L1'), true);
  assert.equal(scheduler.activeCount, 0);
  pump(2000);
  assert.equal(leases.get('L1').state, 'released');
});

test('lease renewal extends the monotonic deadline', () => {
  const { clock, scheduler, pump } = env();
  const time = new TimeService({ clock });
  const leases = new LeaseManager({ time, scheduler });
  leases.acquire({ leaseId: 'L1', ttlMs: 1000 });
  pump(800);
  const renewed = leases.renew('L1', { ttlMs: 2000 });
  assert.equal(renewed.expiresMono, 2800);
  pump(1000);
  assert.equal(leases.get('L1').state, 'active');
  pump(2800);
  assert.equal(leases.get('L1').state, 'expired');
});

test('lease cap rejects overflow and counts rejections', () => {
  const { clock, scheduler } = env();
  const leases = new LeaseManager({ time: new TimeService({ clock }), scheduler, maxLeases: 2 });
  leases.acquire({ leaseId: 'A', ttlMs: 10_000 });
  leases.acquire({ leaseId: 'B', ttlMs: 10_000 });
  const overflow = leases.tryAcquire({ leaseId: 'C', ttlMs: 10_000 });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, 'capacity');
  assert.equal(leases.activeCount(), 2);
  assert.equal(leases.metrics.rejected, 1);
  leases.release('A');
  const reused = leases.tryAcquire({ leaseId: 'D', ttlMs: 10_000 });
  assert.equal(reused.ok, true);
  assert.equal(leases.activeCount(), 2);
});

test('fencing tokens are monotonic and stale tokens are rejected', () => {
  const { clock, scheduler } = env();
  const time = new TimeService({ clock });
  const leases = new LeaseManager({ time, scheduler });
  const first = leases.acquire({ leaseId: 'L', ttlMs: 10_000 });
  assert.equal(first.fencingToken, 1);
  assert.equal(leases.validate('L', 1), true);
  assert.equal(leases.validate('L', 999), false);
  assert.equal(leases.metrics.staleTokensRejected, 1);
});

test('process-restart recovery re-arms active leases on the continuing mono epoch', () => {
  const clock = new KernelClock();
  const time = new TimeService({ clock });
  const oldScheduler = new CoherentScheduler({ time });
  const oldLeases = new LeaseManager({ time, scheduler: oldScheduler });
  oldLeases.acquire({ leaseId: 'L', ttlMs: 10_000 });
  const snapshot = oldLeases.serialize();
  clock.advance(5000);
  const newScheduler = new CoherentScheduler({ time });
  const newLeases = new LeaseManager({ time, scheduler: newScheduler });
  newLeases.restore(snapshot);
  assert.equal(newScheduler.activeCount, 1);
  while (clock.nowMono() < 10_000) {
    clock.advance(1);
    newScheduler.tick();
  }
  assert.equal(newLeases.get('L').state, 'expired');
});

test('node-reboot recovery barriers every old lease', () => {
  const clock = new KernelClock();
  const time = new TimeService({ clock });
  const scheduler = new CoherentScheduler({ time });
  const leases = new LeaseManager({ time, scheduler });
  leases.acquire({ leaseId: 'L', ttlMs: 10_000 });
  const snapshot = leases.serialize();
  clock.reboot({ wallMs: BASE_WALL_MS + 1 });
  const recovered = new LeaseManager({ time, scheduler: new CoherentScheduler({ time }) });
  recovered.restore(snapshot, { rebooted: true });
  assert.equal(recovered.get('L').state, 'barriered');
  assert.equal(recovered.activeCount(), 0);
  assert.equal(recovered.validate('L', 1), false);
  const next = recovered.acquire({ leaseId: 'L2', ttlMs: 1000 });
  assert.ok(next.fencingToken > 1);
});

test('retry coordinator succeeds on a scripted attempt and never duplicates', () => {
  const { clock, scheduler, pump } = env();
  const retries = new RetryCoordinator({
    time: new TimeService({ clock }),
    scheduler,
    maxAttempts: 5,
    baseDelayMs: 100,
    outcomes: ['failure', 'success'],
  });
  retries.start('R');
  pump(2_000);
  const op = retries.ops.get('R');
  assert.equal(op.state, 'succeeded');
  assert.equal(op.attempt, 2);
  assert.equal(retries.metrics.duplicateAttempts, 0);
});

test('retry budget terminates without a burst under a forward wall step', () => {
  const { clock, scheduler, pump } = env();
  const time = new TimeService({ clock });
  const retries = new RetryCoordinator({
    time,
    scheduler,
    maxAttempts: 10,
    baseDelayMs: 100,
    maxDelayMs: 4_000,
    budgetMs: 300,
    outcomes: ['failure'],
  });
  retries.start('R');
  pump(50);
  clock.stepWall(50_000, 'step-during-retry');
  pump(2_000);
  const op = retries.ops.get('R');
  assert.ok(['failed', 'budget-exceeded'].includes(op.state));
  assert.ok(op.attempt <= 10);
  assert.equal(retries.metrics.duplicateAttempts, 0);
  assert.deepEqual(retries.collectStuck(clock.nowMono()), []);
});

test('tls sessions expire on monotonic age regardless of wall jumps', () => {
  const { clock, scheduler, pump } = env();
  const time = new TimeService({ clock });
  const expired = [];
  const tls = new TlsSessionCache({ time, onExpire: (s) => expired.push(s.sessionId) });
  tls.issue({ sessionId: 'S1', ttlMs: 1000 });
  pump(100);
  clock.stepWall(999_999, 'forward-step');
  assert.equal(tls.resume('S1').ok, true); // mono age is only 100ms
  pump(1000);
  tls.purge();
  assert.deepEqual(expired, ['S1']);

  tls.issue({ sessionId: 'S2', ttlMs: 1000 });
  pump(2_100);
  clock.stepWall(-999_999, 'backward-step');
  const result = tls.resume('S2');
  assert.equal(result.ok, false); // already past monotonic lifetime
});

test('tls cache enforces its fixed session cap', () => {
  const { clock } = env();
  const tls = new TlsSessionCache({ time: new TimeService({ clock }), maxSessions: 3 });
  for (let i = 0; i < 5; i += 1) tls.issue({ sessionId: `S${i}`, ttlMs: 1_000_000 });
  assert.ok(tls.sessions.size <= 3);
  assert.equal(tls.memoryStats().withinCap, true);
  assert.ok(tls.metrics.evicted >= 2);
});
