// Cross-process lease coordinator.
//
// Expiry is decided exclusively on the monotonic deadline armed in the shared
// scheduler. A lease transitions active -> expired/released exactly once in the
// state machine, so a clock adjustment or a repeated pump cannot produce
// duplicate expiry. Fencing tokens are monotonic and persisted high-water, so
// stale holders after a restart/reboot are rejected.

import { SchedulerCapacityError } from './scheduler.js';

export const DEFAULT_MAX_LEASES = 1024;
export const LEASE_RECORD_BYTES = 320;

export class LeaseCapacityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LeaseCapacityError';
    this.code = 'LEASE_CAPACITY_EXCEEDED';
  }
}

const timerIdFor = (leaseId) => `lease-timer:${leaseId}`;

export class LeaseManager {
  constructor({ time, scheduler, maxLeases = DEFAULT_MAX_LEASES, onExpire = null } = {}) {
    if (!time || !scheduler) throw new TypeError('LeaseManager requires time and scheduler');
    this.time = time;
    this.scheduler = scheduler;
    this.maxLeases = maxLeases;
    this.onExpire = onExpire;
    this.leases = new Map();
    this.fencingHigh = 0;
    this._idSeq = 0;
    this.metrics = {
      acquired: 0,
      renewed: 0,
      released: 0,
      expired: 0,
      rejected: 0,
      staleTokensRejected: 0,
      recovered: 0,
      barriered: 0,
    };
  }

  activeCount() {
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.state === 'active') count += 1;
    }
    return count;
  }

  acquire({ owner = 'unknown', ttlMs = 30_000, leaseId = null } = {}) {
    if (this.activeCount() >= this.maxLeases) {
      this.metrics.rejected += 1;
      throw new LeaseCapacityError(`lease cap ${this.maxLeases} reached`);
    }
    const id = leaseId ?? `lease-${(++this._idSeq).toString(36)}`;
    if (this.leases.has(id)) throw new Error(`duplicate lease id: ${id}`);
    const deadline = this.time.deadline(ttlMs);
    const fencingToken = (this.fencingHigh += 1);
    const lease = {
      leaseId: id,
      owner,
      fencingToken,
      state: 'active',
      acquiredMono: deadline.issuedMono,
      expiresMono: deadline.dueMono,
      ttlMs,
      issuedWall: deadline.issuedWall,
      gen: deadline.gen,
      renewCount: 0,
      expiredMono: null,
    };
    this.leases.set(id, lease);
    this.scheduler.schedule({
      id: timerIdFor(id),
      name: `lease-expiry:${id}`,
      ttlMs,
      callback: () => this._handleTimerExpiry(id),
    });
    this.metrics.acquired += 1;
    return lease;
  }

  tryAcquire(spec) {
    try {
      return { ok: true, lease: this.acquire(spec) };
    } catch (error) {
      if (error instanceof LeaseCapacityError) return { ok: false, reason: 'capacity' };
      throw error;
    }
  }

  renew(leaseId, { ttlMs } = {}) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') return null;
    if (this.time.monoNow() >= lease.expiresMono) {
      this._expire(leaseId);
      return null;
    }
    const nextTtl = ttlMs ?? lease.ttlMs;
    lease.ttlMs = nextTtl;
    lease.expiresMono = this.time.monoNow() + nextTtl;
    lease.gen = this.time.generation;
    lease.renewCount += 1;
    this.scheduler.reschedule(timerIdFor(leaseId), { ttlMs: nextTtl });
    this.metrics.renewed += 1;
    return lease;
  }

  release(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') return false;
    lease.state = 'released';
    lease.releasedMono = this.time.monoNow();
    this.scheduler.cancel(timerIdFor(leaseId));
    this.metrics.released += 1;
    return true;
  }

  // Fencing check used by request paths: a holder may only act while its token
  // is the current grant and the monotonic lease has not expired.
  validate(leaseId, fencingToken) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') {
      this.metrics.staleTokensRejected += 1;
      return false;
    }
    if (lease.fencingToken !== fencingToken) {
      this.metrics.staleTokensRejected += 1;
      return false;
    }
    if (this.time.monoNow() >= lease.expiresMono) {
      this._expire(leaseId);
      return false;
    }
    return true;
  }

  get(leaseId) {
    return this.leases.get(leaseId) ?? null;
  }

  _handleTimerExpiry(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') return;
    if (this.time.monoNow() < lease.expiresMono) {
      // Defensive re-arm (cannot happen with monotonic heap deadlines, but keeps
      // the state machine closed if a driver ever ticks early).
      this.scheduler.schedule({
        id: timerIdFor(leaseId),
        name: `lease-expiry:${leaseId}`,
        ttlMs: lease.expiresMono - this.time.monoNow(),
        callback: () => this._handleTimerExpiry(leaseId),
      });
      return;
    }
    this._expire(leaseId);
  }

  _expire(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') return null;
    lease.state = 'expired';
    lease.expiredMono = this.time.monoNow();
    lease.expiryToken = `${leaseId}:expiry#1`;
    this.metrics.expired += 1;
    if (typeof this.onExpire === 'function') this.onExpire(lease);
    return lease;
  }

  serialize() {
    return {
      format: 'coherent-leases/v1',
      fencingHigh: this.fencingHigh,
      leases: [...this.leases.values()].map((lease) => ({ ...lease })),
    };
  }

  // Restore persisted leases after a process restart (same kernel monotonic
  // epoch) or a node reboot (monotonic epoch reset -> barrier all old leases).
  restore(data, { rebooted = false } = {}) {
    this.leases.clear();
    this.fencingHigh = Math.max(this.fencingHigh, data?.fencingHigh ?? 0);
    const records = data?.leases ?? [];
    for (const raw of records) {
      const lease = { ...raw };
      this.leases.set(lease.leaseId, lease);
      if (rebooted) {
        lease.state = 'barriered';
        lease.barrieredAtMono = this.time.monoNow();
        this.metrics.barriered += 1;
        continue;
      }
      if (lease.state === 'active') {
        const remaining = Math.max(0, lease.expiresMono - this.time.monoNow());
        this.scheduler.schedule({
          id: timerIdFor(lease.leaseId),
          name: `lease-expiry:${lease.leaseId}`,
          ttlMs: remaining,
          callback: () => this._handleTimerExpiry(lease.leaseId),
        });
        this.metrics.recovered += 1;
      }
    }
    return this;
  }

  memoryStats() {
    return {
      activeLeases: this.activeCount(),
      maxLeases: this.maxLeases,
      totalRecords: this.leases.size,
      withinCap: this.activeCount() <= this.maxLeases,
      estimatedBytes: this.leases.size * LEASE_RECORD_BYTES,
      fencingHigh: this.fencingHigh,
      ...this.metrics,
    };
  }
}
