// A coherent node: one TimeService, one monotonic scheduler, and the four
// subsystems named in the incident (leases, retry deadlines, TLS sessions,
// persistent audit). Also owns the checkpoint/recovery boundary that makes a
// restart unable to replay the old timeline as current state.

import { KernelClock } from './clock.js';
import { TimeService } from './time-service.js';
import { CoherentScheduler, DEFAULT_MAX_TIMERS } from './scheduler.js';
import { AuditLog } from './audit.js';
import { MemFS, PATHS } from './store.js';
import { LeaseManager, DEFAULT_MAX_LEASES } from './leases.js';
import { RetryCoordinator } from './retry.js';
import { TlsSessionCache, DEFAULT_MAX_TLS_SESSIONS } from './tls.js';

export const LIMITS = Object.freeze({
  maxTimers: DEFAULT_MAX_TIMERS,
  maxLeases: DEFAULT_MAX_LEASES,
  maxClockSamples: 256,
  maxTlsSessions: DEFAULT_MAX_TLS_SESSIONS,
});

let nodeSequence = 0;

export class CoherentNode {
  constructor({
    nodeId = `node-${(nodeSequence += 1)}`,
    clock = null,
    fs = null,
    limits = LIMITS,
    durableAudit = true,
    retainAudit = true,
    processEpoch = 1,
  } = {}) {
    this.nodeId = nodeId;
    this.limits = limits;
    this.clock = clock ?? new KernelClock({ sampleCapacity: limits.maxClockSamples });
    this.fs = fs ?? new MemFS();
    this.durableAudit = durableAudit;
    this.processEpoch = processEpoch;
    this.time = new TimeService({
      clock: this.clock,
      nodeId,
      processEpoch,
      bootId: this.clock.bootId,
    });
    this.scheduler = new CoherentScheduler({ time: this.time, maxTimers: limits.maxTimers });
    this.audit = new AuditLog({
      fs: this.fs,
      time: this.time,
      nodeId,
      durable: durableAudit,
      retainRecords: retainAudit,
      path: PATHS.auditLog,
    });
    this.leases = new LeaseManager({
      time: this.time,
      scheduler: this.scheduler,
      maxLeases: limits.maxLeases,
      onExpire: (lease) => {
        this.audit.append('lease.expired', {
          leaseId: lease.leaseId,
          owner: lease.owner,
          fencingToken: lease.fencingToken,
          expiredMono: lease.expiredMono,
          expiresMono: lease.expiresMono,
          gen: lease.gen,
        });
      },
    });
    this.retries = new RetryCoordinator({ time: this.time, scheduler: this.scheduler });
    this.tls = new TlsSessionCache({
      time: this.time,
      maxSessions: limits.maxTlsSessions,
      onExpire: (session) => {
        this.audit.append('tls.expired', {
          sessionId: session.sessionId,
          issuedMono: session.issuedMono,
          expiresMono: session.expiresMono,
          expiredMono: session.expiredMono,
        });
      },
    });
    this.maintenanceStarted = false;
    this.requestCount = 0;
  }

  startMaintenance() {
    if (this.maintenanceStarted) return;
    this.maintenanceStarted = true;
    this.scheduler.schedule({
      id: 'maint:tls-purge',
      name: 'maint:tls-purge',
      kind: 'interval',
      periodMs: 100,
      callback: () => this.tls.purge(),
    });
    this.scheduler.schedule({
      id: 'maint:watermark',
      name: 'maint:watermark',
      kind: 'interval',
      periodMs: 500,
      callback: () => this.persistCheckpoint(),
    });
  }

  // One normal request through the coherent path: audit + TLS resume + lease
  // fencing check + a monotonic request-deadline timer that is cancelled on
  // completion. The adjustment episode does not change any of these results.
  handleRequest({ requestId = `req-${this.requestCount + 1}`, sessionId = null, leaseId = null, fencingToken = null, timeoutMs = 50 } = {}) {
    this.requestCount += 1;
    const started = this.audit.append('request.received', { requestId });
    const result = { requestId, auditSeq: started.seq, tls: null, lease: null, timerId: null, completed: false };

    if (sessionId) {
      result.tls = this.tls.resume(sessionId);
      this.audit.append('tls.resume', { sessionId, ok: result.tls.ok, reason: result.tls.reason ?? null });
    }
    if (leaseId) {
      result.lease = this.leases.validate(leaseId, fencingToken);
      this.audit.append('lease.check', { leaseId, accepted: result.lease });
    }
    const timer = this.scheduler.trySchedule({
      id: `req-timeout:${requestId}`,
      name: `request-timeout:${requestId}`,
      ttlMs: timeoutMs,
      callback: (record) => {
        this.audit.append('request.timeout', { requestId, token: record.token });
      },
    });
    result.timerId = timer.ok ? timer.id : null;
    return result;
  }

  completeRequest(requestId, timerId) {
    if (timerId) this.scheduler.cancel(timerId);
    this.audit.append('request.completed', { requestId });
  }

  releaseLease(leaseId) {
    const lease = this.leases.get(leaseId);
    const ok = this.leases.release(leaseId);
    if (ok) {
      this.audit.append('lease.released', {
        leaseId,
        owner: lease?.owner ?? null,
        fencingToken: lease?.fencingToken ?? null,
        releasedMono: this.time.monoNow(),
      });
    }
    return ok;
  }

  acquireLease(spec) {
    const lease = this.leases.acquire(spec);
    this.audit.append('lease.acquired', {
      leaseId: lease.leaseId,
      owner: lease.owner,
      fencingToken: lease.fencingToken,
      ttlMs: lease.ttlMs,
      expiresMono: lease.expiresMono,
      gen: lease.gen,
    });
    return lease;
  }

  renewLease(leaseId, options) {
    const lease = this.leases.renew(leaseId, options);
    if (lease) {
      this.audit.append('lease.renewed', {
        leaseId,
        fencingToken: lease.fencingToken,
        renewCount: lease.renewCount,
        expiresMono: lease.expiresMono,
        ttlMs: lease.ttlMs,
      });
    }
    return lease;
  }

  noteClockStep(sample) {
    const entry = this.time.noteStep(sample);
    this.audit.append('clock.step', {
      deltaMs: entry.deltaMs ?? sample?.deltaMs ?? null,
      source: entry.source ?? sample?.source ?? 'unknown',
      gen: entry.gen,
    });
    return entry;
  }

  noteClockSlew(sample) {
    const entry = this.time.recordSlew(sample);
    this.audit.append('clock.slew', {
      rate: entry.rate ?? sample?.rate ?? null,
      durationMs: entry.durationMs ?? sample?.durationMs ?? null,
      source: entry.source ?? sample?.source ?? 'unknown',
    });
    return entry;
  }

  persistCheckpoint() {
    this.fs.writeFile(PATHS.clockWatermark, JSON.stringify(this.time.watermark(), null, 0));
    this.fs.writeFile(PATHS.leases, JSON.stringify(this.leases.serialize()));
    this.fs.writeFile(PATHS.retry, JSON.stringify(this.retries.serialize()));
    this.fs.writeFile(PATHS.tls, JSON.stringify(this.tls.serialize()));
    this.fs.writeFile(
      PATHS.nodeState,
      JSON.stringify({ nodeId: this.nodeId, processEpoch: this.processEpoch, requestCount: this.requestCount }),
    );
    return this.time.watermark();
  }

  // Build a replacement node from the same disk + clock after a process restart
  // (`rebooted=false`, monotonic epoch survives) or a node reboot
  // (`rebooted=true`, monotonic epoch reset -> restart barrier).
  static recover({ clock, fs, nodeId = 'node', rebooted = false, limits = LIMITS, processEpoch = null } = {}) {
    const watermark = fs.readJson(PATHS.clockWatermark, null);
    const epoch = processEpoch ?? (watermark?.processEpoch ?? 1) + 1;
    const node = new CoherentNode({ nodeId, clock, fs, limits, processEpoch: epoch });
    if (watermark) node.time.restoreWatermark(watermark);
    else if (node.audit.records.length > 0) {
      const last = node.audit.ordered().at(-1);
      if (last?.hlc) node.time.hlc.restore(last.hlc);
      if (Number.isInteger(last?.gen)) node.time.generation = Math.max(node.time.generation, last.gen);
    }
    node.audit.append('node.restart-barrier', {
      rebooted,
      bootId: clock.bootId,
      processEpoch: node.processEpoch,
      gen: node.time.generation,
      hlcPhysical: node.time.hlc.physical,
    });
    node.leases.restore(fs.readJson(PATHS.leases, { leases: [] }), { rebooted });
    node.retries.restore(fs.readJson(PATHS.retry, { ops: [] }));
    node.tls.restore(fs.readJson(PATHS.tls, { sessions: [] }), { rebooted });
    node.startMaintenance();
    node.persistCheckpoint();
    return node;
  }

  memoryStats() {
    return {
      timers: this.scheduler.memoryStats(),
      leases: this.leases.memoryStats(),
      clockSamples: this.clock.samples.snapshot(),
      tls: this.tls.memoryStats(),
      fsBytes: this.fs.totalBytes(),
    };
  }
}
