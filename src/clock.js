// Clock model and bounded clock-sample memory.
//
// Two clock domains are modelled explicitly:
//   * mono  - CLOCK_MONOTONIC equivalent: advances at rate 1, never stepped by
//             wall-clock adjustments. All durations/deadlines are measured on it.
//   * wall  - CLOCK_REALTIME equivalent: can be slewed (rate change) by the time
//             controller and stepped (instant jump) by another process.
//
// `ClockSampleBuffer` is the fixed-capacity ring required by the memory SLO:
// adding more samples than the cap evicts the oldest one and counts evictions,
// so the retained memory can never grow without bound.

export const BASE_WALL_MS = 1_735_689_600_000; // 2025-01-01T00:00:00Z
export const DEFAULT_MAX_CLOCK_SAMPLES = 256;
export const CLOCK_SAMPLE_BYTES = 160;

export class ClockSampleBuffer {
  constructor(capacity = DEFAULT_MAX_CLOCK_SAMPLES) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('clock sample capacity must be a positive integer');
    }
    this.capacity = capacity;
    this.samples = [];
    this.evicted = 0;
    this.totalAdded = 0;
    this._seq = 0;
  }

  add(sample) {
    const record = { seq: ++this._seq, ...sample };
    this.samples.push(record);
    this.totalAdded += 1;
    if (this.samples.length > this.capacity) {
      this.samples.shift();
      this.evicted += 1;
    }
    return record;
  }

  get size() {
    return this.samples.length;
  }

  byteEstimate() {
    return this.samples.length * CLOCK_SAMPLE_BYTES;
  }

  snapshot() {
    return {
      capacity: this.capacity,
      size: this.samples.length,
      evicted: this.evicted,
      totalAdded: this.totalAdded,
      estimatedBytes: this.byteEstimate(),
    };
  }

  clear() {
    this.samples.length = 0;
    this.evicted = 0;
  }
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export class KernelClock {
  constructor({
    startWallMs = BASE_WALL_MS,
    startMonoMs = 0,
    sampleCapacity = DEFAULT_MAX_CLOCK_SAMPLES,
    samples = null,
    bootId = 'boot-1',
  } = {}) {
    this.monoMs = startMonoMs;
    this.wallMs = startWallMs;
    this.bootId = bootId;
    this.bootCount = 1;
    this.samples = samples ?? new ClockSampleBuffer(sampleCapacity);
    this.slew = null; // { rate, remainingMs, startedAtMono, intendedOffsetMs }
    this.stepCount = 0;
  }

  nowMono() {
    return this.monoMs;
  }

  nowWall() {
    return this.wallMs;
  }

  // Advance the simulated node timeline by `deltaMs` true (monotonic) ms.
  // A pending slew scales the wall clock rate for its remaining window.
  advance(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new RangeError('advance delta must be a non-negative finite number');
    }
    let remaining = deltaMs;
    this.monoMs += deltaMs;
    if (this.slew) {
      const slew = this.slew;
      const slewedPart = Math.min(remaining, slew.remainingMs);
      this.wallMs += slewedPart * slew.rate;
      slew.remainingMs -= slewedPart;
      remaining -= slewedPart;
      if (slew.remainingMs <= 1e-9) {
        this.slew = null;
      }
    }
    this.wallMs += remaining;
    return { monoMs: this.monoMs, wallMs: this.wallMs };
  }

  // The time-sync controller corrects an offset by slewing: the wall rate is
  // nudged so the error is spread over `durationMs` instead of jumped.
  startSlew({ durationMs, offsetMs = 0, rate = null, source = 'time-sync-controller' } = {}) {
    if (!(durationMs > 0)) throw new RangeError('slew duration must be positive');
    const resolvedRate = rate ?? clamp(1 + offsetMs / durationMs, 0.5, 1.5);
    this.slew = {
      rate: resolvedRate,
      remainingMs: durationMs,
      durationMs,
      startedAtMono: this.monoMs,
      intendedOffsetMs: offsetMs,
      source,
    };
    return this.samples.add({
      kind: 'slew-start',
      atMono: this.monoMs,
      atWall: this.wallMs,
      rate: resolvedRate,
      durationMs,
      offsetMs,
      source,
    });
  }

  finishSlew() {
    const slew = this.slew;
    this.slew = null;
    if (slew) {
      this.samples.add({
        kind: 'slew-end',
        atMono: this.monoMs,
        atWall: this.wallMs,
        source: slew.source,
      });
    }
    return slew;
  }

  // Another process applies a direct step (settimeofday / clock_settime).
  stepWall(deltaMs, source = 'legacy-service') {
    if (!Number.isFinite(deltaMs) || deltaMs === 0) {
      throw new RangeError('step delta must be a non-zero finite number');
    }
    const fromWall = this.wallMs;
    this.wallMs += deltaMs;
    this.stepCount += 1;
    return this.samples.add({
      kind: 'step',
      atMono: this.monoMs,
      atWall: this.wallMs,
      fromWall,
      toWall: this.wallMs,
      deltaMs,
      source,
    });
  }

  // Full node reboot: the monotonic epoch restarts at zero (CLOCK_MONOTONIC is
  // per-boot) and wall may be re-synchronised. Persisted mono deadlines from the
  // previous boot are therefore not comparable anymore.
  reboot({ wallMs = null, bootId = null } = {}) {
    this.monoMs = 0;
    this.wallMs = wallMs ?? this.wallMs;
    this.slew = null;
    this.bootCount += 1;
    this.bootId = bootId ?? `boot-${this.bootCount}`;
    return { bootId: this.bootId, monoMs: this.monoMs, wallMs: this.wallMs };
  }

  discontinuities() {
    return this.samples.samples.filter((sample) => sample.kind === 'step');
  }
}

// Real clock adapter for the latency benchmark. Mono is the high-resolution
// monotonic clock; wall is the real wall clock plus an injectable offset model
// so the benchmark can exercise the adjustment path without root privileges.
export class RealClock {
  constructor() {
    this._wallOffsetMs = 0;
    this._slewRate = 1;
    this._slewRemainingMs = 0;
    this.samples = new ClockSampleBuffer(DEFAULT_MAX_CLOCK_SAMPLES);
    this.stepCount = 0;
  }

  nowMono() {
    return performance.now();
  }

  nowWall() {
    return Date.now() + this._wallOffsetMs;
  }

  get wallOffsetMs() {
    return this._wallOffsetMs;
  }

  // Called between measured requests to progress a compressed slew.
  applySlewTick(dtMs, rate) {
    this._slewRate = rate;
    this._slewRemainingMs = Math.max(0, this._slewRemainingMs - dtMs);
    this._wallOffsetMs += dtMs * (rate - 1);
  }

  startSlew({ durationMs, rate = 1.02 } = {}) {
    this._slewRate = rate;
    this._slewRemainingMs = durationMs;
    this.samples.add({ kind: 'slew-start', atMono: this.nowMono(), rate, durationMs });
  }

  stepWall(deltaMs, source = 'bench-adjuster') {
    this._wallOffsetMs += deltaMs;
    this.stepCount += 1;
    return this.samples.add({
      kind: 'step',
      atMono: this.nowMono(),
      atWall: this.nowWall(),
      deltaMs,
      source,
    });
  }
}
