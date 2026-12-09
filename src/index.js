// Public API for the leap-second timer coherence validator.

export { mulberry32, randInt, pick } from './rng.js';
export {
  BASE_WALL_MS,
  DEFAULT_MAX_CLOCK_SAMPLES,
  CLOCK_SAMPLE_BYTES,
  ClockSampleBuffer,
  KernelClock,
  RealClock,
} from './clock.js';
export { Hlc, compareHlc, compareCoherentRecord } from './hlc.js';
export { TimeService } from './time-service.js';
export {
  DEFAULT_MAX_TIMERS,
  TIMER_ENTRY_BYTES,
  SchedulerCapacityError,
  CoherentScheduler,
  startRealDriver,
} from './scheduler.js';
export { MemFS, PATHS } from './store.js';
export { AuditLog } from './audit.js';
export {
  DEFAULT_MAX_LEASES,
  LEASE_RECORD_BYTES,
  LeaseCapacityError,
  LeaseManager,
} from './leases.js';
export { RetryCoordinator } from './retry.js';
export { TlsSessionCache, DEFAULT_MAX_TLS_SESSIONS } from './tls.js';
export { CoherentNode, LIMITS } from './node.js';
export { LegacyNode, LegacyWallScheduler, LegacyAudit } from './legacy.js';
export {
  DEFAULT_SEEDS,
  TICK_MS,
  RESTART_AT,
  END_AT,
  coherentLeaseProjection,
  runSimulation,
  runSeedMatrix,
  runRestartProbe,
  runMemoryCapProbe,
  runThroughputProbe,
} from './simulator.js';
export { runBenchmark, percentile, P99_REGRESSION_LIMIT } from './bench.js';
