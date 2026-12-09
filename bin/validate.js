#!/usr/bin/env node
// SLO validation entry point. Runs the seeded matrix, restart/cap/throughput
// probes and the real-clock P99 benchmark, then asserts every acceptance bound
// from the task. Exits non-zero if any check fails.
//
// Usage:
//   node bin/validate.js          # full matrix + all probes + benchmark
//   node bin/validate.js 42      # same gate, plus the seed-42 timeline trace

import {
  DEFAULT_SEEDS,
  runSeedMatrix,
  runRestartProbe,
  runMemoryCapProbe,
  runThroughputProbe,
} from '../src/simulator.js';
import { runBenchmark, P99_REGRESSION_LIMIT } from '../src/bench.js';

const verboseSeed = Number.isFinite(Number(process.argv[2])) ? Number(process.argv[2]) : null;

const startedAt = Date.now();
console.log('leap-second-timer-coherence-validator — SLO gate');
console.log(`seeds: ${DEFAULT_SEEDS.join(', ')}${verboseSeed != null ? `; verbose seed=${verboseSeed}` : ''}`);
console.log('');

const matrix = runSeedMatrix(DEFAULT_SEEDS);
const restartProcess = runRestartProbe({ reboot: false });
const restartReboot = runRestartProbe({ reboot: true });
const capProbe = runMemoryCapProbe();
const throughput = runThroughputProbe();
const bench = runBenchmark({ rounds: 3, pairsPerRound: 40_000, warmupPairs: 3_000 });

const totals = matrix.coherentTotals;
const checks = [
  {
    name: 'zero-false-expirations',
    pass: totals.falseExpirations === 0 && totals.tlsEarly === 0,
    actual: { leaseOrTimerEarly: totals.falseExpirations, tlsEarly: totals.tlsEarly },
    required: '0',
  },
  {
    name: 'zero-duplicate-triggers',
    pass: totals.duplicateTriggers === 0 && totals.leaseDuplicateExpiry === 0,
    actual: { duplicateTokens: totals.duplicateTriggers, leaseDuplicateExpiry: totals.leaseDuplicateExpiry },
    required: '0',
  },
  {
    name: 'no-permanent-timers',
    pass: totals.permanentTimers === 0,
    actual: totals.permanentTimers,
    required: '0',
  },
  {
    name: 'retry-deadline-coherence',
    pass: totals.retryAnomalies === 0,
    actual: totals.retryAnomalies,
    required: '0 stuck/duplicate/budget anomalies',
  },
  {
    name: 'audit-ordering-across-adjustment',
    pass: totals.orderingViolations === 0,
    actual: totals.orderingViolations,
    required: '0 adjacent HLC inversions',
  },
  {
    name: 'restart-does-not-replay-old-timeline',
    pass: totals.restartOverwrites === 0 && restartProcess.coherentPass && restartReboot.coherentPass,
    actual: {
      matrixProjectionMismatches: totals.restartOverwrites,
      processRestart: restartProcess.coherentPass,
      nodeRebootBarrier: restartReboot.coherentPass,
    },
    required: '0 overwrites; both restart probes pass',
  },
  {
    name: 'fixed-memory-caps',
    pass: totals.capViolations === 0 && capProbe.pass,
    actual: { matrixCapViolations: totals.capViolations, capProbe: capProbe.checks },
    required: 'timers<=maxTimers, leases<=maxLeases, samples<=capacity',
  },
  {
    name: 'unaffected-task-throughput',
    pass: matrix.minPeriodicRatio >= 0.999 && throughput.pass,
    actual: { matrixMinRatio: Number(matrix.minPeriodicRatio.toFixed(4)), probe: `${throughput.actualTotal}/${throughput.expectedTotal}` },
    required: '>=0.999 of expected fixed-rate fires',
  },
  {
    name: 'request-p99-regression-during-adjustment (<=10%)',
    pass: bench.pass,
    actual: { quietP99Ms: bench.quiet.p99Ms, adjustingP99Ms: bench.adjusting.p99Ms, ratio: bench.ratio, medianRoundRatio: bench.medianRoundRatio },
    required: `ratio <= ${P99_REGRESSION_LIMIT}`,
  },
  {
    name: 'validator-canary-legacy-bug-reproduced',
    pass: matrix.legacyCanaryReproduces && restartProcess.legacyCanary && restartReboot.legacyCanary,
    actual: { matrixLegacyViolations: matrix.legacyTotals.violationTotal, processProbe: restartProcess.legacy, rebootProbe: restartReboot.legacy },
    required: 'legacy wall-clock stack exhibits the incident (checks are not vacuous)',
  },
];

for (const check of checks) {
  const actual = typeof check.actual === 'object' ? JSON.stringify(check.actual) : JSON.stringify(check.actual);
  console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.name}: ${actual} (required ${check.required})`);
}

console.log('');
console.log('Per-seed coherent result (all must be clean):');
for (const result of matrix.seeds) {
  const v = result.coherent.violations;
  console.log(
    `  seed ${String(result.seed).padStart(5)} ${result.coherent.clean ? 'OK  ' : 'BAD '} ` +
    `fires=${String(result.coherent.fires).padStart(4)} periodic=${result.coherent.periodic.actual}/${result.coherent.periodic.expected} ` +
    `legacyViolations=${result.legacy.violationTotal}`,
  );
  if (verboseSeed === result.seed) {
    console.log('  --- timeline trace ---');
    for (const line of result.narrative) console.log(`    ${line}`);
    console.log(`    coherent violations: ${JSON.stringify(v)}`);
    console.log(`    legacy metrics: ${JSON.stringify(result.legacy)}`);
  }
}

if (verboseSeed != null && !matrix.seeds.some((r) => r.seed === verboseSeed)) {
  const { runSimulation } = await import('../src/simulator.js');
  const result = runSimulation(verboseSeed);
  console.log(`\nTimeline trace for ad-hoc seed ${verboseSeed}:`);
  for (const line of result.narrative) console.log(`  ${line}`);
  console.log(`coherent violations: ${JSON.stringify(result.coherent.violations)}`);
}

console.log('');
console.log(
  `benchmark: quiet P99=${bench.quiet.p99Ms}ms adjusting P99=${bench.adjusting.p99Ms}ms ` +
  `ratio=${bench.ratio} limit=${P99_REGRESSION_LIMIT}; scheduler ${bench.scheduler.opsPerSec.toLocaleString()} op/s`,
);
console.log(`elapsed ${((Date.now() - startedAt) / 1000).toFixed(2)}s`);

if (checks.some((check) => !check.pass)) {
  console.error('\nVALIDATION FAILED');
  process.exitCode = 1;
} else {
  console.log('\nALL SLO CHECKS PASSED');
}
