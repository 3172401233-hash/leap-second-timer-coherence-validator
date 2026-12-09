// Real-clock performance gates.
//
// The SLO is relative: while the adjustment episode is being applied to the
// injectable clock, normal request P99 may grow by at most 10% versus the same
// coherent pipeline in the quiet regime. The measurement pairs the two regimes
// back-to-back in the same process so machine-wide contention affects both
// arms similarly. No root privileges are needed because the clock is an
// injectable adapter around performance.now()/Date.now().

import { RealClock } from './clock.js';
import { TimeService } from './time-service.js';
import { CoherentScheduler } from './scheduler.js';
import { CoherentNode } from './node.js';
import { mulberry32 } from './rng.js';

export const P99_REGRESSION_LIMIT = 1.10;

export function percentile(sortedAscending, p) {
  if (sortedAscending.length === 0) return 0;
  const index = Math.min(sortedAscending.length - 1, Math.max(0, Math.ceil(sortedAscending.length * p) - 1));
  return sortedAscending[index];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Build a warm coherent request pipeline with pre-issued sessions and leases.
function buildPipeline({ adjusting, seed = 20261209 }) {
  const clock = new RealClock();
  const node = new CoherentNode({
    nodeId: `bench-${adjusting ? 'adjust' : 'quiet'}`,
    clock,
    durableAudit: false,
    retainAudit: false,
  });
  const sessionIds = [];
  for (let i = 0; i < 64; i += 1) {
    node.tls.issue({ sessionId: `bench-s${i}`, ttlMs: 1_000_000_000 });
    sessionIds.push(`bench-s${i}`);
  }
  const leaseTokens = new Map();
  for (let i = 0; i < 64; i += 1) {
    const lease = node.acquireLease({ leaseId: `bench-l${i}`, owner: 'bench-proc', ttlMs: 1_000_000_000 });
    leaseTokens.set(`bench-l${i}`, lease.fencingToken);
  }
  const random = mulberry32(seed);
  let adjustmentTick = 0;
  let stepCount = 0;

  function maybeAdjust() {
    if (!adjusting) return;
    adjustmentTick += 1;
    if (adjustmentTick % 256 === 0) {
      clock.applySlewTick(1, 1 + (random() - 0.5) * 0.04);
      node.time.recordSlew({ kind: 'slew-tick', rate: 1.01 });
    }
    if (adjustmentTick % 4096 === 0) {
      const delta = (random() < 0.5 ? -1 : 1) * (1_000 + random() * 6_000);
      const sample = clock.stepWall(delta, 'bench-adjuster');
      node.noteClockStep(sample);
      stepCount += 1;
    }
  }

  function oneRequest(index) {
    maybeAdjust();
    const sessionId = sessionIds[index % sessionIds.length];
    const leaseId = `bench-l${index % 64}`;
    const requestId = `bench-${adjusting ? 'a' : 'q'}-${index}`;
    const start = performance.now();
    const result = node.handleRequest({
      requestId,
      sessionId,
      leaseId,
      fencingToken: leaseTokens.get(leaseId),
      timeoutMs: 50,
    });
    node.completeRequest(requestId, result.timerId);
    return performance.now() - start;
  }

  return { oneRequest, clock, node, getStepCount: () => stepCount };
}

// Paired interleaved measurement: one quiet request and one adjusting request
// are timed back-to-back inside the same loop, so machine contention affects
// both arms within the same time window. Large per-round samples make the P99
// order statistic stable at microsecond-scale latencies.
function measurePaired(quiet, adjusting, { rounds, pairsPerRound, warmupPairs = 5_000 }) {
  for (let i = 0; i < warmupPairs; i += 1) {
    quiet.oneRequest(i);
    adjusting.oneRequest(i);
  }
  const roundReports = [];
  const quietPool = [];
  const adjustPool = [];
  let quietTotalMs = 0;
  let adjustTotalMs = 0;

  for (let round = 0; round < rounds; round += 1) {
    const quietSamples = new Array(pairsPerRound);
    const adjustSamples = new Array(pairsPerRound);
    for (let i = 0; i < pairsPerRound; i += 1) {
      const index = warmupPairs + round * pairsPerRound + i;
      quietSamples[i] = quiet.oneRequest(index);
      adjustSamples[i] = adjusting.oneRequest(index);
    }
    const quietSorted = [...quietSamples].sort((a, b) => a - b);
    const adjustSorted = [...adjustSamples].sort((a, b) => a - b);
    const quietP99 = percentile(quietSorted, 0.99);
    const adjustP99 = percentile(adjustSorted, 0.99);
    roundReports.push({
      round,
      quietP99Ms: Number(quietP99.toFixed(4)),
      adjustingP99Ms: Number(adjustP99.toFixed(4)),
      ratio: Number((adjustP99 / Math.max(quietP99, 1e-9)).toFixed(4)),
    });
    quietPool.push(...quietSamples);
    adjustPool.push(...adjustSamples);
    quietTotalMs += quietSamples.reduce((a, b) => a + b, 0);
    adjustTotalMs += adjustSamples.reduce((a, b) => a + b, 0);
  }

  const quietSortedAll = [...quietPool].sort((a, b) => a - b);
  const adjustSortedAll = [...adjustPool].sort((a, b) => a - b);
  const totalPairs = rounds * pairsPerRound;
  return {
    totalPairs,
    roundReports,
    pooled: {
      quietP50Ms: Number(percentile(quietSortedAll, 0.5).toFixed(4)),
      quietP95Ms: Number(percentile(quietSortedAll, 0.95).toFixed(4)),
      quietP99Ms: Number(percentile(quietSortedAll, 0.99).toFixed(4)),
      adjustP50Ms: Number(percentile(adjustSortedAll, 0.5).toFixed(4)),
      adjustP95Ms: Number(percentile(adjustSortedAll, 0.95).toFixed(4)),
      adjustP99Ms: Number(percentile(adjustSortedAll, 0.99).toFixed(4)),
      quietMeanMs: Number((quietTotalMs / totalPairs).toFixed(4)),
      adjustMeanMs: Number((adjustTotalMs / totalPairs).toFixed(4)),
    },
    medianRoundRatio: median(roundReports.map((r) => r.ratio)),
  };
}

export function runBenchmark({ rounds = 3, pairsPerRound = 100_000, warmupPairs = 5_000 } = {}) {
  const quiet = buildPipeline({ adjusting: false });
  const adjusting = buildPipeline({ adjusting: true });
  const measured = measurePaired(quiet, adjusting, { rounds, pairsPerRound, warmupPairs });
  const ratio = measured.pooled.adjustP99Ms / Math.max(measured.pooled.quietP99Ms, 1e-9);
  const pass = ratio <= P99_REGRESSION_LIMIT && measured.medianRoundRatio <= P99_REGRESSION_LIMIT;

  // Scheduler micro-throughput: schedule + cancel pairs on a fresh scheduler.
  const clock = new RealClock();
  const time = new TimeService({ clock });
  const scheduler = new CoherentScheduler({ time, maxTimers: 200_000, name: 'bench-sched' });
  const pairs = 100_000;
  const start = performance.now();
  for (let i = 0; i < pairs; i += 1) {
    const id = `bench-timer-${i}`;
    scheduler.schedule({ id, ttlMs: 1_000_000 });
    scheduler.cancel(id);
  }
  const elapsedMs = performance.now() - start;

  return {
    limit: P99_REGRESSION_LIMIT,
    rounds,
    pairsPerRound,
    warmupPairs,
    quiet: { p99Ms: measured.pooled.quietP99Ms, p95Ms: measured.pooled.quietP95Ms, p50Ms: measured.pooled.quietP50Ms, meanMs: measured.pooled.quietMeanMs },
    adjusting: { p99Ms: measured.pooled.adjustP99Ms, p95Ms: measured.pooled.adjustP95Ms, p50Ms: measured.pooled.adjustP50Ms, meanMs: measured.pooled.adjustMeanMs, adjustmentSteps: adjusting.getStepCount() },
    ratio: Number(ratio.toFixed(4)),
    medianRoundRatio: Number(measured.medianRoundRatio.toFixed(4)),
    roundReports: measured.roundReports,
    pass,
    scheduler: {
      scheduleCancelPairs: pairs,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((pairs * 2) / (elapsedMs / 1000)),
      activeAfter: scheduler.activeCount,
      rejected: scheduler.metrics.rejected,
    },
    memory: {
      quietTimers: quiet.node.scheduler.activeCount,
      adjustTimers: adjusting.node.scheduler.activeCount,
      clockSamples: adjusting.clock.samples.snapshot(),
    },
  };
}
