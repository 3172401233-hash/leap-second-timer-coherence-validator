import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEEDS,
  runSimulation,
  runSeedMatrix,
  runMemoryCapProbe,
  runThroughputProbe,
} from '../src/simulator.js';
import { runBenchmark } from '../src/bench.js';

test('every default seed satisfies all coherent SLOs', () => {
  const matrix = runSeedMatrix(DEFAULT_SEEDS);
  assert.equal(matrix.coherentAllClean, true);
  for (const result of matrix.seeds) {
    assert.deepEqual(result.coherent.violations, {
      falseExpirations: 0,
      duplicateTriggers: 0,
      permanentTimers: 0,
      orderingViolations: 0,
      restartOverwrites: 0,
      capViolations: 0,
      retryAnomalies: 0,
      tlsEarly: 0,
      leaseDuplicateExpiry: 0,
    }, `seed ${result.seed} had violations`);
    assert.ok(result.coherent.periodic.ratio >= 0.999);
  }
});

test('seed 42 trace reproduces the described slew+step incident', () => {
  const result = runSimulation(42);
  assert.equal(result.plan.slewStart > 0, true);
  assert.notEqual(result.plan.stepDelta, 0);
  assert.ok(result.narrative.some((line) => line.includes('slew')));
  assert.ok(result.narrative.some((line) => line.includes('step')));
  assert.equal(result.coherent.clean, true);
  // The legacy baseline must show the symptom classes the task describes.
  assert.ok(result.legacy.violationTotal > 0);
});

test('fixed memory caps are enforced for timers, leases and clock samples', () => {
  const probe = runMemoryCapProbe();
  assert.equal(probe.pass, true, JSON.stringify(probe.checks));
});

test('unaffected periodic tasks keep exact fixed-rate throughput during adjustment', () => {
  const probe = runThroughputProbe();
  assert.equal(probe.pass, true);
  assert.equal(probe.perTaskExact, true);
  assert.equal(probe.actualTotal, probe.expectedTotal);
});

test('benchmark reports a P99 regression within the 10% bound (smoke, small sample)', () => {
  const report = runBenchmark({ rounds: 1, pairsPerRound: 4_000, warmupPairs: 500 });
  assert.equal(report.pass, true, `ratio=${report.ratio} rounds=${JSON.stringify(report.roundReports)}`);
  assert.ok(report.scheduler.opsPerSec > 100_000);
});
