// Deterministic scenario engine for the leap-second / clock-adjustment incident.
//
// Each seed scripts one adjustment episode: the sync controller runs a slew
// (wall rate change) and mid-window the legacy service applies a direct step
// (forward or backward, compressed magnitude). The same episode is driven
// through the coherent stack (monotonic deadlines + HLC audit + restart
// barrier) and the legacy wall-clock stack. The coherent metrics must be zero
// violations on every seed; the legacy stack is the canary proving the scenario
// can actually reproduce the incident classes.

import { mulberry32, randInt } from './rng.js';
import { KernelClock, BASE_WALL_MS, ClockSampleBuffer } from './clock.js';
import { TimeService } from './time-service.js';
import { CoherentScheduler } from './scheduler.js';
import { MemFS } from './store.js';
import { CoherentNode } from './node.js';
import { LeaseManager } from './leases.js';
import { LegacyNode } from './legacy.js';

export const DEFAULT_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 42, 76346];
export const TICK_MS = 1;
export const RESTART_AT = 20_000;
export const END_AT = 34_000;

const LEASE_COUNT = 20;
const ONESHOT_COUNT = 24;
const PERIODIC_COUNT = 16;
const TLS_COUNT = 18;
const RETRY_COUNT = 12;
const RENEW_IDS = new Set(['L01', 'L07', 'L13', 'L19']);
const RELEASE_LEASE_ID = 'LR';

function leaseTtl(index) {
  if (RENEW_IDS.has(`L${String(index).padStart(2, '0')}`)) return 20_000;
  return 1_200 + ((index * 733) % 11_000);
}

function oneshotDelay(index) {
  return 800 + ((index * 619) % 14_000);
}

function periodicPeriod(index) {
  return 200 + ((index * 137) % 800);
}

function tlsTtl(index) {
  return 1_500 + ((index * 811) % 12_000);
}

// Fold coherent audit lifecycle records into a lease-state projection.
export function coherentLeaseProjection(audit) {
  const projection = new Map();
  for (const record of audit.ordered()) {
    const leaseId = record.detail?.leaseId;
    if (!leaseId) continue;
    if (record.kind === 'lease.acquired') projection.set(leaseId, 'active');
    if (record.kind === 'lease.released') projection.set(leaseId, 'released');
    if (record.kind === 'lease.expired') projection.set(leaseId, 'expired');
  }
  return projection;
}

function emptyCoherentViolations() {
  return {
    falseExpirations: 0,
    duplicateTriggers: 0,
    permanentTimers: 0,
    orderingViolations: 0,
    restartOverwrites: 0,
    capViolations: 0,
    retryAnomalies: 0,
    tlsEarly: 0,
    leaseDuplicateExpiry: 0,
  };
}

// Run one seeded episode. Returns metrics for both stacks plus a narrative trace.
export function runSimulation(seed = 42) {
  const random = mulberry32(seed);
  const narrative = [];
  const log = (line) => narrative.push(line);

  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const fs = new MemFS();
  const node = new CoherentNode({ nodeId: `coherent-${seed}`, clock, fs });
  node.startMaintenance();
  const legacy = new LegacyNode({ clock, seed: seed + 1000 });

  const coherentFires = [];
  node.scheduler.onFire = (record) => coherentFires.push(record);

  // --- scripted adjustment plan -------------------------------------------------
  const slewStart = randInt(random, 3_000, 4_500);
  const slewDuration = randInt(random, 5_000, 9_000);
  const slewRate = 1 + (random() < 0.5 ? -1 : 1) * (0.08 + random() * 0.18); // compressed slew
  const stepAt = slewStart + randInt(random, 800, Math.max(900, slewDuration - 800));
  const stepSign = random() < 0.5 ? -1 : 1;
  const stepDelta = stepSign * randInt(random, 1_000, 9_000);
  const postStepAt = RESTART_AT + 4_000;
  const postStepDelta = (random() < 0.5 ? -1 : 1) * randInt(random, 500, 2_000);
  const releaseAt = stepAt + 1_200;

  log(`seed=${seed} episode: slew@${slewStart}ms rate=${slewRate.toFixed(3)} duration=${slewDuration}ms; step@${stepAt}ms delta=${stepDelta}ms`);

  // --- workload ----------------------------------------------------------------
  const leaseExpect = new Map();
  for (let i = 0; i < LEASE_COUNT; i += 1) {
    const id = `L${String(i).padStart(2, '0')}`;
    const ttl = leaseTtl(i);
    const owner = `proc-${i % 4}`;
    node.acquireLease({ leaseId: id, owner, ttlMs: ttl });
    legacy.acquireLease({ leaseId: id, owner, ttlMs: ttl });
    leaseExpect.set(id, { ttl, expectedExpireMono: ttl, owner });
  }
  // Dedicated lease released after the adjustment while still active: its raw
  // wall timestamp can invert against the acquire, but HLC order must keep
  // acquire -> release.
  node.acquireLease({ leaseId: RELEASE_LEASE_ID, owner: 'proc-release', ttlMs: 30_000 });
  legacy.acquireLease({ leaseId: RELEASE_LEASE_ID, owner: 'proc-release', ttlMs: 30_000 });
  leaseExpect.set(RELEASE_LEASE_ID, { ttl: 30_000, expectedExpireMono: 30_000, owner: 'proc-release' });

  const oneshotFires = new Array(ONESHOT_COUNT).fill(0);
  for (let i = 0; i < ONESHOT_COUNT; i += 1) {
    const delay = oneshotDelay(i);
    node.scheduler.schedule({
      id: `T${String(i).padStart(2, '0')}`,
      name: `oneshot-${i}`,
      ttlMs: delay,
      callback: () => { oneshotFires[i] += 1; },
    });
    legacy.scheduler.schedule({ id: `T${String(i).padStart(2, '0')}`, ttlMs: delay, intendedMono: delay });
  }

  const periodicCounters = new Array(PERIODIC_COUNT).fill(0);
  const periodicPeriods = [];
  for (let i = 0; i < PERIODIC_COUNT; i += 1) {
    const period = periodicPeriod(i);
    periodicPeriods.push(period);
    const id = `M${String(i).padStart(2, '0')}`;
    node.scheduler.schedule({
      id,
      name: `unaffected-${i}`,
      kind: 'interval',
      periodMs: period,
      callback: () => { periodicCounters[i] += 1; },
    });
    legacy.scheduler.schedule({ id, kind: 'interval', periodMs: period });
  }

  for (let i = 0; i < TLS_COUNT; i += 1) {
    const ttl = tlsTtl(i);
    node.tls.issue({ sessionId: `S${String(i).padStart(2, '0')}`, ttlMs: ttl });
    legacy.issueTls({ sessionId: `S${String(i).padStart(2, '0')}`, ttlMs: ttl });
  }

  const retryScript = [];
  for (let i = 0; i < RETRY_COUNT; i += 1) {
    const maxAttempts = 3 + (i % 3);
    const budget = 6_000 + ((i * 997) % 12_000);
    const baseDelay = 150 + ((i * 97) % 500);
    const succeedAt = 1 + (i % maxAttempts);
    const outcomes = Array.from({ length: maxAttempts }, (_, attempt) => (attempt + 1 >= succeedAt ? 'success' : 'failure'));
    retryScript.push({ maxAttempts, budget, baseDelay });
    node.retries.start(`R${String(i).padStart(2, '0')}`, { maxAttempts, budgetMs: budget, baseDelayMs: baseDelay, outcomes });
    legacy.startRetry({ opId: `R${String(i).padStart(2, '0')}`, budgetMs: budget, maxAttempts, baseDelayMs: baseDelay, outcomes });
  }

  // --- driver loop --------------------------------------------------------------
  const peaks = { coherentActiveTimers: 0, coherentActiveLeases: 0, samples: 0 };
  let coherent = node;
  let legacyCurrent = legacy;
  let restarted = false;
  let legacyRestartedNode = null;
  const legacyEventsBeforeRestart = [];
  const legacyFireLogBeforeRestart = [];
  let legacyProjectionAtRestart = null;

  for (let t = 1; t <= END_AT; t += TICK_MS) {
    clock.advance(TICK_MS);

    if (t === slewStart) {
      clock.startSlew({ durationMs: slewDuration, rate: slewRate, source: 'time-sync-controller' });
      coherent.noteClockSlew(clock.samples.samples.at(-1));
      log(`t=${t}ms controller starts slew rate=${slewRate.toFixed(3)}`);
    }
    if (t === stepAt) {
      const sample = clock.stepWall(stepDelta, 'legacy-service');
      coherent.noteClockStep(sample);
      log(`t=${t}ms legacy service applies step ${stepDelta > 0 ? '+' : ''}${stepDelta}ms (wall=${clock.wallMs}) gen=${coherent.time.generation}`);
    }
    if (t === 2_000) {
      for (const id of RENEW_IDS) {
        const renewed = coherent.renewLease(id, { ttlMs: 8_000 });
        if (renewed) leaseExpect.get(id).expectedExpireMono = 2_000 + 8_000;
      }
    }
    if (t === releaseAt) {
      coherent.releaseLease(RELEASE_LEASE_ID);
      legacyCurrent.releaseLease(RELEASE_LEASE_ID);
      log(`t=${t}ms lease ${RELEASE_LEASE_ID} released after adjustment`);
    }

    coherent.scheduler.tick();
    legacyCurrent.scheduler.tick();

    if (t % 20 === 0) {
      const requestId = `s${seed}-r${t}`;
      const sessionId = `S${String((t / 20) % TLS_COUNT).padStart(2, '0')}`;
      const leaseId = `L${String((t / 20) % LEASE_COUNT).padStart(2, '0')}`;
      const lease = coherent.leases.get(leaseId);
      const token = lease?.fencingToken ?? null;
      const result = coherent.handleRequest({ requestId, sessionId, leaseId, fencingToken: token });
      coherent.completeRequest(requestId, result.timerId);
      const legacyResult = legacyCurrent.handleRequest({ requestId: `l-${requestId}`, sessionId, leaseId });
      legacyCurrent.completeRequest(`l-${requestId}`, legacyResult.timerId);
    }

    peaks.coherentActiveTimers = Math.max(peaks.coherentActiveTimers, coherent.scheduler.activeCount);
    peaks.coherentActiveLeases = Math.max(peaks.coherentActiveLeases, coherent.leases.activeCount());
    peaks.samples = Math.max(peaks.samples, clock.samples.size);

    if (t === RESTART_AT && !restarted) {
      restarted = true;
      coherent.persistCheckpoint();
      legacyEventsBeforeRestart.push(...legacyCurrent.leaseEvents);
      legacyFireLogBeforeRestart.push(...legacyCurrent.scheduler.fireLog);
      legacyProjectionAtRestart = legacyCurrent.audit.leaseProjection();
      const recovered = CoherentNode.recover({ clock, fs, nodeId: `coherent-${seed}`, processEpoch: 2 });
      recovered.scheduler.onFire = (record) => coherentFires.push(record);
      coherent = recovered;
      // Re-register the unaffected periodic tasks on the fresh scheduler so
      // throughput is measured across the restart boundary too.
      for (let i = 0; i < PERIODIC_COUNT; i += 1) {
        const id = `M${String(i).padStart(2, '0')}`;
        coherent.scheduler.schedule({
          id,
          name: `unaffected-${i}`,
          kind: 'interval',
          periodMs: periodicPeriods[i],
          callback: () => { periodicCounters[i] += 1; },
        });
      }
      const legacyRecovered = new LegacyNode({ clock, seed: seed + 2000 });
      legacyRecovered.audit.records = [...legacyCurrent.audit.records];
      legacyRecovered.recoverFromSnapshot(legacyCurrent.leaseSnapshot());
      legacyRestartedNode = legacyRecovered;
      legacyCurrent = legacyRecovered;
      log(`t=${t}ms restart: coherent recovered from watermark/HLC barrier; legacy replayed ${legacyRecovered.leases.size} old lease records`);
    }

    if (t === postStepAt) {
      const sample = clock.stepWall(postStepDelta, 'post-restart-service');
      coherent.noteClockStep(sample);
      log(`t=${t}ms post-restart step ${postStepDelta > 0 ? '+' : ''}${postStepDelta}ms`);
    }
  }

  // --- coherent evaluation ------------------------------------------------------
  const violations = emptyCoherentViolations();
  const firesById = new Map();
  for (const record of coherentFires) {
    if (!firesById.has(record.id)) firesById.set(record.id, []);
    firesById.get(record.id).push(record);
  }
  const seenTokens = new Set();
  for (const record of coherentFires) {
    // Tokens are unique within one scheduler epoch; after a restart the new
    // scheduler is a fresh epoch and re-registered tasks are new generations.
    const key = `${record.epoch}:${record.token}`;
    if (seenTokens.has(key)) violations.duplicateTriggers += 1;
    seenTokens.add(key);
  }

  for (let i = 0; i < ONESHOT_COUNT; i += 1) {
    const id = `T${String(i).padStart(2, '0')}`;
    const fires = firesById.get(id) ?? [];
    if (fires.length !== 1) {
      violations.permanentTimers += oneshotFires[i] === 0 ? 1 : 0;
      violations.duplicateTriggers += Math.max(0, fires.length - 1);
    } else if (Math.abs(fires[0].firedMono - oneshotDelay(i)) > TICK_MS + 1) {
      violations.falseExpirations += 1;
    }
    if (oneshotFires[i] !== 1) violations.permanentTimers += 1;
  }

  const leaseExpiryEvents = coherent.audit.byKind('lease.expired');
  const expiryByLease = new Map();
  for (const event of leaseExpiryEvents) {
    const id = event.detail.leaseId;
    if (!expiryByLease.has(id)) expiryByLease.set(id, []);
    expiryByLease.get(id).push(event);
    if (event.detail.expiredMono < event.detail.expiresMono - TICK_MS) {
      violations.falseExpirations += 1;
    }
  }
  for (const [id, events] of expiryByLease) {
    if (events.length > 1) violations.leaseDuplicateExpiry += events.length - 1;
    if (events.length > 1) violations.duplicateTriggers += events.length - 1;
  }
  for (const [id, expect] of leaseExpect) {
    const lease = coherent.leases.get(id);
    const events = expiryByLease.get(id) ?? [];
    if (id === RELEASE_LEASE_ID) {
      if (events.length !== 0) violations.duplicateTriggers += events.length;
      continue;
    }
    const shouldExpireByEnd = expect.expectedExpireMono <= END_AT;
    if (shouldExpireByEnd && events.length === 0 && lease?.state !== 'expired') {
      violations.permanentTimers += 1;
    }
  }

  const tlsExpiryEvents = coherent.audit.byKind('tls.expired');
  for (const event of tlsExpiryEvents) {
    if (event.detail.expiredMono < event.detail.expiresMono - 1) violations.tlsEarly += 1;
    if (event.detail.expiredMono - event.detail.expiresMono > 150) violations.falseExpirations += 1;
  }

  for (const op of coherent.retries.ops.values()) {
    if (op.state === 'scheduled' || op.state === 'running') violations.retryAnomalies += 1;
  }
  violations.retryAnomalies += coherent.retries.metrics.duplicateAttempts;

  violations.orderingViolations += coherent.audit.orderingViolations().length;
  const projection = coherentLeaseProjection(coherent.audit);
  for (const [id, lease] of coherent.leases.leases) {
    const projected = projection.get(id) ?? null;
    const managerState = lease.state === 'barriered' ? 'active' : lease.state;
    if (projected !== managerState && !(managerState === 'released' && projected === null)) {
      // Terminal states must match the ordered replay; active leases restored
      // from snapshot are also present in the audit projection via acquire.
      if (managerState === 'active' && projected !== 'active') violations.restartOverwrites += 1;
      if (managerState === 'expired' && projected !== 'expired') violations.restartOverwrites += 1;
      if (managerState === 'released' && projected !== 'released') violations.restartOverwrites += 1;
    }
  }

  const stats = coherent.memoryStats();
  if (!stats.timers.withinCap || !stats.leases.withinCap || !stats.clockSamples || stats.clockSamples.size > clock.samples.capacity || !stats.tls.withinCap) {
    violations.capViolations += 1;
  }

  const periodicExpected = periodicPeriods.reduce((sum, p) => sum + Math.floor(RESTART_AT / p) + Math.floor((END_AT - RESTART_AT) / p), 0);
  const periodicActual = periodicCounters.reduce((a, b) => a + b, 0);
  const periodicRatio = periodicActual / periodicExpected;

  // --- legacy evaluation (canary) --------------------------------------------
  const allLegacyEvents = [...legacyEventsBeforeRestart, ...(legacyRestartedNode?.leaseEvents ?? [])];
  const legacyMetrics = {
    earlyFires: 0,
    permanentTimers: 0,
    falseExpirations: 0,
    duplicateLeaseExpiry: 0,
    restartOverwrites: 0,
    wallInversions: 0,
  };
  const legacyFireRecords = [...legacyFireLogBeforeRestart, ...legacyCurrent.scheduler.fireLog];
  for (const record of legacyFireRecords) {
    if (record.firedMono < record.intendedMono - 5) legacyMetrics.earlyFires += 1;
  }
  for (const event of allLegacyEvents) {
    if (event.earlyMs < -5) legacyMetrics.falseExpirations += 1;
  }
  const legacyLeaseEventCount = new Map();
  for (const event of allLegacyEvents) {
    legacyLeaseEventCount.set(event.leaseId, (legacyLeaseEventCount.get(event.leaseId) ?? 0) + 1);
  }
  for (const count of legacyLeaseEventCount.values()) {
    if (count > 1) legacyMetrics.duplicateLeaseExpiry += count - 1;
  }
  // Legacy oneshot timers that never fired by the horizon.
  const legacyFiredIds = new Set(legacyFireRecords.map((r) => r.id));
  for (let i = 0; i < ONESHOT_COUNT; i += 1) {
    const id = `T${String(i).padStart(2, '0')}`;
    if (!legacyFiredIds.has(id)) legacyMetrics.permanentTimers += 1;
  }
  // Raw-wall projection vs the coherent truth.
  const legacyProjection = legacyProjectionAtRestart ?? legacyCurrent.audit.leaseProjection();
  const truthProjection = coherentLeaseProjection(coherent.audit);
  for (const [id, truth] of truthProjection) {
    const legacyState = legacyProjection.get(id)?.state ?? null;
    if (legacyState === 'active' && (truth === 'expired' || truth === 'released')) {
      legacyMetrics.restartOverwrites += 1;
    }
  }
  const legacyPreRestartRecords = legacy.audit.records;
  for (let i = 1; i < legacyPreRestartRecords.length; i += 1) {
    const a = legacyPreRestartRecords[i - 1];
    const b = legacyPreRestartRecords[i];
    if (b.wallMs < a.wallMs) legacyMetrics.wallInversions += 1;
  }
  const legacyViolationTotal =
    legacyMetrics.earlyFires + legacyMetrics.permanentTimers + legacyMetrics.falseExpirations +
    legacyMetrics.duplicateLeaseExpiry + legacyMetrics.restartOverwrites;

  const coherentClean = Object.values(violations).every((value) => value === 0);

  return {
    seed,
    narrative,
    plan: { slewStart, slewDuration, slewRate, stepAt, stepDelta, postStepAt, postStepDelta },
    coherent: {
      violations,
      clean: coherentClean,
      requests: node.requestCount,
      periodic: { expected: periodicExpected, actual: periodicActual, ratio: periodicRatio, counters: [...periodicCounters] },
      leaseExpiryCount: leaseExpiryEvents.length,
      tlsExpiryCount: tlsExpiryEvents.length,
      retryTerminal: [...coherent.retries.ops.values()].filter((op) => ['succeeded', 'failed', 'budget-exceeded'].includes(op.state)).length,
      retryTotal: coherent.retries.ops.size,
      fires: coherentFires.length,
      peaks,
      memory: stats,
      auditRecords: coherent.audit.records.length,
    },
    legacy: { ...legacyMetrics, violationTotal: legacyViolationTotal, auditRecords: legacyCurrent.audit.records.length },
  };
}

// Aggregate the matrix used by bin/validate.js and the tests.
export function runSeedMatrix(seeds = DEFAULT_SEEDS) {
  const results = seeds.map((seed) => runSimulation(seed));
  const sumViolations = emptyCoherentViolations();
  const legacyTotals = { earlyFires: 0, permanentTimers: 0, falseExpirations: 0, duplicateLeaseExpiry: 0, restartOverwrites: 0, wallInversions: 0, violationTotal: 0 };
  let minPeriodicRatio = 1;
  for (const result of results) {
    for (const key of Object.keys(sumViolations)) sumViolations[key] += result.coherent.violations[key] ?? 0;
    for (const key of Object.keys(legacyTotals)) legacyTotals[key] += result.legacy[key] ?? 0;
    minPeriodicRatio = Math.min(minPeriodicRatio, result.coherent.periodic.ratio);
  }
  return {
    seeds: results,
    coherentTotals: sumViolations,
    coherentAllClean: results.every((r) => r.coherent.clean),
    legacyTotals,
    legacyCanaryReproduces: legacyTotals.violationTotal > 0,
    minPeriodicRatio,
  };
}

// Deterministic focused restart probe: a backward step inverts raw wall order;
// the coherent HLC/watermark/barrier path must keep the correct timeline while
// the legacy replay resurrects the old lease and redelivers its expiry.
export function runRestartProbe({ reboot = false } = {}) {
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const fs = new MemFS();
  const node = new CoherentNode({ nodeId: 'restart-probe', clock, fs });
  node.startMaintenance();
  const legacy = new LegacyNode({ clock, seed: 7 });

  node.acquireLease({ leaseId: 'RL', owner: 'proc-a', ttlMs: 10_000 });
  node.acquireLease({ leaseId: 'RL2', owner: 'proc-b', ttlMs: 30_000 });
  node.acquireLease({ leaseId: 'RX', owner: 'proc-c', ttlMs: 3_000 });
  legacy.acquireLease({ leaseId: 'RL', ttlMs: 10_000 });
  legacy.acquireLease({ leaseId: 'RL2', ttlMs: 30_000 });
  legacy.acquireLease({ leaseId: 'RX', ttlMs: 3_000 });
  const rl2Token = node.leases.get('RL2').fencingToken;

  // Drive the shared clock and BOTH stacks' schedulers together so the two
  // implementations observe exactly the same adjustment episode.
  const pumpBoth = (to) => {
    for (let t = clock.monoMs + 1; t <= to; t += 1) {
      clock.advance(1);
      node.scheduler.tick();
      legacy.scheduler.tick();
    }
  };

  pumpBoth(8_000); // RX (ttl 3000) expires here in both stacks

  const sample = clock.stepWall(-10_000, 'legacy-service');
  node.noteClockStep(sample);

  pumpBoth(9_000);
  node.releaseLease('RL');
  legacy.releaseLease('RL');
  pumpBoth(9_500);
  node.persistCheckpoint();

  let recovered;
  let legacyRecovered;
  if (reboot) {
    clock.reboot({ wallMs: BASE_WALL_MS + 9_500 });
    recovered = CoherentNode.recover({ clock, fs, nodeId: 'restart-probe', rebooted: true });
    legacyRecovered = new LegacyNode({ clock, seed: 8 });
    legacyRecovered.audit.records = [...legacy.audit.records];
    legacyRecovered.recoverFromSnapshot(legacy.leaseSnapshot());
  } else {
    recovered = CoherentNode.recover({ clock, fs, nodeId: 'restart-probe', processEpoch: 2 });
    legacyRecovered = new LegacyNode({ clock, seed: 8 });
    legacyRecovered.audit.records = [...legacy.audit.records];
    legacyRecovered.recoverFromSnapshot(legacy.leaseSnapshot());
  }

  const endAt = reboot ? 6_000 : 31_000;
  for (let t = clock.monoMs + 1; t <= endAt; t += 1) {
    if (!reboot) clock.advance(1);
    else clock.advance(1); // reboot mono starts at 0; advance the new epoch
    recovered.scheduler.tick();
    legacyRecovered.scheduler.tick();
  }

  const ordered = recovered.audit.ordered();
  const acquiredRl = ordered.find((r) => r.kind === 'lease.acquired' && r.detail.leaseId === 'RL');
  const releasedRl = ordered.find((r) => r.kind === 'lease.released' && r.detail.leaseId === 'RL');
  const projection = coherentLeaseProjection(recovered.audit);
  const rxEevents = recovered.audit.byKind('lease.expired').filter((e) => e.detail.leaseId === 'RX');
  const rl2Events = recovered.audit.byKind('lease.expired').filter((e) => e.detail.leaseId === 'RL2');
  const barrier = recovered.audit.byKind('node.restart-barrier').at(-1);

  // The reload-time overwrite is judged from the old timeline records themselves
  // (the pre-restart audit), before post-restart re-emitted events.
  const legacyProjection = legacy.audit.leaseProjection();
  const legacyRxEvents = [...legacy.leaseEvents, ...legacyRecovered.leaseEvents].filter((e) => e.leaseId === 'RX');
  const legacyRlState = legacyProjection.get('RL')?.state ?? null;

  const coherentChecks = {
    orderingViolations: recovered.audit.orderingViolations().length,
    acquireBeforeRelease: Boolean(acquiredRl && releasedRl && compareSeq(acquiredRl, releasedRl, ordered)),
    projectionRl: projection.get('RL') ?? null,
    rxDuplicateExpiry: rxEevents.length - 1,
    rl2ExpiryCount: rl2Events.length,
    barrierPresent: Boolean(barrier),
    rebootBarriered: reboot ? recovered.leases.get('RL2')?.state === 'barriered' : true,
    oldFencingTokenRejected: reboot ? recovered.leases.validate('RL2', rl2Token) === false : true,
    newFencingTokenHigher: reboot ? recovered.acquireLease({ leaseId: 'RN', ttlMs: 1000 }).fencingToken > rl2Token : true,
  };
  const coherentPass =
    coherentChecks.orderingViolations === 0 &&
    coherentChecks.acquireBeforeRelease &&
    coherentChecks.projectionRl === 'released' &&
    coherentChecks.rxDuplicateExpiry === 0 &&
    (reboot ? coherentChecks.rebootBarriered && coherentChecks.oldFencingTokenRejected && coherentChecks.newFencingTokenHigher : rl2Events.length === 1) &&
    coherentChecks.barrierPresent;

  const legacyChecks = {
    rawWallRlState: legacyRlState,
    rxExpiryDeliveries: legacyRxEvents.length,
    overwriteReproduced: legacyRlState === 'active',
    duplicateReproduced: legacyRxEvents.length >= 2,
  };

  return { reboot, coherent: coherentChecks, coherentPass, legacy: legacyChecks, legacyCanary: legacyChecks.overwriteReproduced || legacyChecks.duplicateReproduced };
}

function compareSeq(a, b, ordered) {
  return ordered.indexOf(a) < ordered.indexOf(b);
}

// Fixed-cap enforcement probe for timers, leases and clock samples.
export function runMemoryCapProbe() {
  const clock = new KernelClock({ sampleCapacity: 16 });
  const time = new TimeService({ clock });
  const timerScheduler = new CoherentScheduler({ time, maxTimers: 64, name: 'cap-timers' });
  for (let i = 0; i < 64; i += 1) timerScheduler.schedule({ id: `ct${i}`, ttlMs: 1_000_000 });
  const timerOverflow = timerScheduler.trySchedule({ id: 'ct-over', ttlMs: 1_000_000 });
  const timerCapHeld = timerScheduler.activeCount === 64 && timerOverflow.ok === false && timerOverflow.reason === 'capacity';
  timerScheduler.cancel('ct0');
  const afterCancel = timerScheduler.trySchedule({ id: 'ct-new', ttlMs: 1_000_000 });
  const timerReuseOk = timerScheduler.activeCount === 64 && afterCancel.ok === true;

  const leaseScheduler = new CoherentScheduler({ time, maxTimers: 1_000, name: 'cap-leases' });
  const leases = new LeaseManager({ time, scheduler: leaseScheduler, maxLeases: 32 });
  for (let i = 0; i < 32; i += 1) leases.acquire({ leaseId: `cl${i}`, ttlMs: 1_000_000 });
  const leaseOverflow = leases.tryAcquire({ leaseId: 'cl-over', ttlMs: 1_000_000 });
  const leaseCapHeld = leases.activeCount() === 32 && leaseOverflow.ok === false && leaseOverflow.reason === 'capacity';
  leases.release('cl0');
  const leaseReuse = leases.tryAcquire({ leaseId: 'cl-new', ttlMs: 1_000_000 });
  const leaseReuseOk = leases.activeCount() === 32 && leaseReuse.ok === true;

  const samples = new ClockSampleBuffer(16);
  for (let i = 0; i < 40; i += 1) samples.add({ kind: 'sample', index: i });
  const sampleCapHeld = samples.size === 16 && samples.evicted === 24 && samples.totalAdded === 40;

  const checks = {
    timerCapHeld,
    timerReuseOk,
    leaseCapHeld,
    leaseReuseOk,
    sampleCapHeld,
    schedulerWithinCap: timerScheduler.memoryStats().withinCap && leaseScheduler.memoryStats().withinCap,
  };
  return { pass: Object.values(checks).every(Boolean), checks };
}

// Deterministic throughput probe for unaffected periodic tasks during an
// adjustment episode. Fixed-rate monotonic intervals must fire exactly the
// expected number of times even while the wall clock is slewed and stepped.
export function runThroughputProbe({ horizonMs = 20_000, count = PERIODIC_COUNT, seed = 11 } = {}) {
  const random = mulberry32(seed);
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const time = new TimeService({ clock });
  const scheduler = new CoherentScheduler({ time, maxTimers: 4096, name: 'throughput' });
  const counters = new Array(count).fill(0);
  const periods = [];
  for (let i = 0; i < count; i += 1) {
    const period = 200 + ((i * 137) % 800);
    periods.push(period);
    scheduler.schedule({
      id: `M${i}`,
      kind: 'interval',
      periodMs: period,
      callback: () => { counters[i] += 1; },
    });
  }
  const slewStart = 3_000;
  const slewDuration = 6_000;
  const stepAt = 6_000;
  const stepDelta = (random() < 0.5 ? -1 : 1) * 5_000;
  for (let t = 1; t <= horizonMs; t += 1) {
    clock.advance(1);
    if (t === slewStart) clock.startSlew({ durationMs: slewDuration, rate: 1.15 });
    if (t === stepAt) clock.stepWall(stepDelta, 'throughput-adjuster');
    scheduler.tick();
  }
  const expected = periods.map((p) => Math.floor(horizonMs / p));
  const expectedTotal = expected.reduce((a, b) => a + b, 0);
  const actualTotal = counters.reduce((a, b) => a + b, 0);
  const perTaskExact = counters.every((value, i) => value === expected[i]);
  const ratio = actualTotal / expectedTotal;
  return {
    horizonMs,
    count,
    expectedTotal,
    actualTotal,
    ratio,
    perTaskExact,
    counters,
    expected,
    pass: perTaskExact && ratio >= 0.999,
  };
}
