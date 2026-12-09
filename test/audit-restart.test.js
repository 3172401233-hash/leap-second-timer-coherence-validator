import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KernelClock, BASE_WALL_MS } from '../src/clock.js';
import { TimeService } from '../src/time-service.js';
import { MemFS, PATHS } from '../src/store.js';
import { AuditLog } from '../src/audit.js';
import { CoherentNode } from '../src/node.js';
import { runRestartProbe, runSeedMatrix } from '../src/simulator.js';

test('audit orders an inverted wall timeline by HLC and sequence', () => {
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const fs = new MemFS();
  const time = new TimeService({ clock });
  const audit = new AuditLog({ fs, time });

  audit.append('lease.acquired', { leaseId: 'RL' }); // wall BASE, HLC p=BASE l=0
  clock.advance(8000);
  clock.stepWall(-10_000, 'legacy-step'); // wall goes BELOW the acquire timestamp
  time.noteStep(clock.samples.samples.at(-1));
  clock.advance(1000);
  audit.append('lease.released', { leaseId: 'RL' }); // raw wall < acquire wall

  const ordered = audit.ordered();
  const kinds = ordered.map((r) => r.kind);
  assert.deepEqual(kinds.filter((k) => k.startsWith('lease.')), ['lease.acquired', 'lease.released']);
  assert.equal(audit.orderingViolations().length, 0);

  const rawWall = audit.wallOrdered();
  const rawKinds = rawWall.map((r) => r.kind).filter((k) => k.startsWith('lease.'));
  assert.notDeepEqual(rawKinds, ['lease.acquired', 'lease.released']); // raw wall inverts
});

test('persisted watermark restores the HLC high-water floor after reload', () => {
  const clock = new KernelClock({ startWallMs: BASE_WALL_MS });
  const fs = new MemFS();
  const node = new CoherentNode({ nodeId: 'wm', clock, fs });
  node.acquireLease({ leaseId: 'L', ttlMs: 10_000 });
  clock.advance(5000);
  clock.stepWall(-9_000, 'step');
  node.noteClockStep(clock.samples.samples.at(-1));
  node.persistCheckpoint();
  const watermark = fs.readJson(PATHS.clockWatermark);

  const reloaded = new CoherentNode({ nodeId: 'wm', clock, fs, retainAudit: true });
  reloaded.time.restoreWatermark(watermark);
  assert.ok(reloaded.time.hlc.physical >= watermark.hlcPhysical);
  // Even if the wall is now far behind, a new event cannot lower HLC physical.
  clock.stepWall(-1_000_000, 'another-backward-step');
  const record = reloaded.audit.append('after-restart', {});
  assert.ok(record.hlc.p >= watermark.hlcPhysical);
});

test('focused process-restart probe keeps the coherent timeline and blocks old replay', () => {
  const probe = runRestartProbe({ reboot: false });
  assert.equal(probe.coherentPass, true, JSON.stringify(probe.coherent));
  assert.equal(probe.coherent.orderingViolations, 0);
  assert.equal(probe.coherent.projectionRl, 'released');
  assert.equal(probe.coherent.rxDuplicateExpiry, 0);
  assert.equal(probe.coherent.rl2ExpiryCount, 1);
  assert.equal(probe.legacyCanary, true);
  assert.equal(probe.legacy.overwriteReproduced, true);
  assert.equal(probe.legacy.duplicateReproduced, true);
});

test('node-reboot probe raises a restart barrier and fences old leases', () => {
  const probe = runRestartProbe({ reboot: true });
  assert.equal(probe.coherentPass, true, JSON.stringify(probe.coherent));
  assert.equal(probe.coherent.rebootBarriered, true);
  assert.equal(probe.coherent.oldFencingTokenRejected, true);
  assert.equal(probe.coherent.newFencingTokenHigher, true);
  assert.equal(probe.coherent.barrierPresent, true);
});

test('seed matrix leaves zero coherent violations and the legacy canary fires', () => {
  const matrix = runSeedMatrix([1, 2, 3, 8, 42, 76346]);
  assert.equal(matrix.coherentAllClean, true, JSON.stringify(matrix.coherentTotals));
  for (const [key, value] of Object.entries(matrix.coherentTotals)) {
    assert.equal(value, 0, `coherent violation ${key}=${value}`);
  }
  assert.ok(matrix.minPeriodicRatio >= 0.999);
  assert.equal(matrix.legacyCanaryReproduces, true);
  assert.ok(matrix.legacyTotals.violationTotal > 0);
});
