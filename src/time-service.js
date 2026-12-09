// Single coherent time surface used by every cross-process subsystem.
//
// Rule 1: deadlines/durations use the monotonic domain (`monoNow`), which a
// slew or step of the wall clock cannot perturb.
// Rule 2: wall timestamps are only for external representation (audit, TLS
// notAfter, logs) and are tagged with a clock generation and an HLC value.
// Rule 3: every discontinuity (step) bumps `generation` and is appended to the
// adjustment ledger; slews are recorded but do not start a new generation
// because they are continuous.

import { Hlc } from './hlc.js';

export class TimeService {
  constructor({
    clock,
    nodeId = 'node',
    generation = 1,
    bootId = null,
    hlcPhysical = 0,
    hlcLogical = 0,
    processEpoch = 1,
  } = {}) {
    if (!clock) throw new TypeError('TimeService requires a clock');
    this.clock = clock;
    this.nodeId = nodeId;
    this.generation = generation;
    this.bootId = bootId ?? clock.bootId ?? 'boot-1';
    this.processEpoch = processEpoch;
    this.hlc = new Hlc({ physical: hlcPhysical, logical: hlcLogical });
    this.ledger = [];
  }

  monoNow() {
    return this.clock.nowMono();
  }

  wallNow() {
    return this.clock.nowWall();
  }

  // Attach coherent ordering metadata to an event happening now.
  eventTime() {
    const wallMs = this.wallNow();
    return {
      wallMs,
      monoMs: this.monoNow(),
      hlc: this.hlc.tick(wallMs),
      gen: this.generation,
      bootId: this.bootId,
      processEpoch: this.processEpoch,
      nodeId: this.nodeId,
    };
  }

  recordSlew(sample) {
    const entry = {
      kind: 'slew',
      atMono: this.monoNow(),
      atWall: this.wallNow(),
      gen: this.generation,
      ...(sample ?? {}),
    };
    this.ledger.push(entry);
    return entry;
  }

  // A wall step is a new clock regime: bump generation and absorb the jump
  // into the HLC high-water mark.
  noteStep(sample) {
    this.generation += 1;
    const wallMs = this.wallNow();
    this.hlc.tick(wallMs);
    const entry = {
      kind: 'step',
      atMono: this.monoNow(),
      atWall: wallMs,
      gen: this.generation,
      ...(sample ?? {}),
    };
    this.ledger.push(entry);
    return entry;
  }

  // Build a monotonic deadline. Consumers MUST schedule/expire against
  // `dueMono`; the wall fields are observability only.
  deadline(ttlMs) {
    const nowMono = this.monoNow();
    return {
      dueMono: nowMono + ttlMs,
      ttlMs,
      issuedMono: nowMono,
      issuedWall: this.wallNow(),
      gen: this.generation,
    };
  }

  remainingMs(deadline, nowMono = this.monoNow()) {
    return deadline.dueMono - nowMono;
  }

  isDue(deadline, nowMono = this.monoNow()) {
    return nowMono >= deadline.dueMono;
  }

  watermark() {
    return {
      nodeId: this.nodeId,
      bootId: this.bootId,
      processEpoch: this.processEpoch,
      gen: this.generation,
      hlcPhysical: this.hlc.physical,
      hlcLogical: this.hlc.logical,
      monoNow: this.monoNow(),
      wallNow: this.wallNow(),
    };
  }

  restoreWatermark(watermark = {}) {
    if (Number.isInteger(watermark.gen) && watermark.gen >= 1) {
      this.generation = Math.max(this.generation, watermark.gen);
    }
    if (watermark.bootId) this.bootId = watermark.bootId;
    if (Number.isInteger(watermark.processEpoch)) {
      this.processEpoch = Math.max(this.processEpoch, watermark.processEpoch);
    }
    this.hlc.restore({
      physical: watermark.hlcPhysical ?? 0,
      logical: watermark.hlcLogical ?? 0,
    });
    return this.watermark();
  }
}
