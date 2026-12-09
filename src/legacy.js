// Deliberately unsafe "before the fix" implementation used as the validator
// canary. Every deadline is an absolute WALL timestamp and comparisons use
// `clock.nowWall()` directly; there is no monotonic domain, no HLC ordering and
// no restart high-water barrier. It reproduces the incident symptoms:
//   * a forward step fires timers/leases/TLS early (false expiry),
//   * a backward step pushes wall deadlines beyond the horizon (permanent timers),
//   * restart replay sorts by raw wall and re-arms old records, so the old
//     timeline overwrites the new one and old expiries are delivered again.

import { mulberry32 } from './rng.js';

class LegacyWallHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  peek() {
    return this.items[0] ?? null;
  }
  push(entry) {
    this.items.push(entry);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.items[parent].deadlineWall <= this.items[index].deadlineWall) break;
      [this.items[parent], this.items[index]] = [this.items[index], this.items[parent]];
      index = parent;
    }
  }
  pop() {
    const root = this.items[0] ?? null;
    if (!root) return null;
    const last = this.items.pop();
    if (this.items.length) {
      this.items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.items.length && this.items[left].deadlineWall < this.items[smallest].deadlineWall) smallest = left;
        if (right < this.items.length && this.items[right].deadlineWall < this.items[smallest].deadlineWall) smallest = right;
        if (smallest === index) break;
        [this.items[smallest], this.items[index]] = [this.items[index], this.items[smallest]];
        index = smallest;
      }
    }
    return root;
  }
}

export class LegacyWallScheduler {
  constructor({ clock, name = 'legacy-wall-scheduler' } = {}) {
    this.clock = clock;
    this.name = name;
    this.heap = new LegacyWallHeap();
    this.byId = new Map();
    this.fireLog = [];
    this.metrics = { created: 0, fired: 0, cancelled: 0 };
  }

  get activeCount() {
    return this.heap.size;
  }

  schedule({ id, ttlMs, periodMs = null, intendedMono = null, callback = null }) {
    const nowWall = this.clock.nowWall();
    const delay = periodMs ?? ttlMs ?? 0;
    const entry = {
      id,
      kind: periodMs != null ? 'interval' : 'once',
      periodWall: periodMs,
      deadlineWall: nowWall + delay,
      intendedMono: intendedMono ?? this.clock.nowMono() + delay,
      fireCount: 0,
      callback,
    };
    this.heap.push(entry);
    this.byId.set(id, entry);
    this.metrics.created += 1;
    return id;
  }

  cancel(id) {
    const entry = this.byId.get(id);
    if (!entry) return false;
    // Legacy cancellation is best-effort: mark and drop from the id map; the
    // heap entry is tolerated until it surfaces (small sim workloads).
    entry.cancelled = true;
    this.byId.delete(id);
    this.metrics.cancelled += 1;
    return true;
  }

  tick() {
    const nowWall = this.clock.nowWall();
    const nowMono = this.clock.nowMono();
    const due = [];
    while (this.heap.size > 0 && this.heap.peek().deadlineWall <= nowWall) {
      due.push(this.heap.pop());
    }
    for (const entry of due) {
      if (entry.cancelled) continue;
      entry.fireCount += 1;
      const record = {
        id: entry.id,
        token: `${entry.id}#${entry.fireCount}`,
        occurrence: entry.fireCount,
        deadlineWall: entry.deadlineWall,
        firedWall: nowWall,
        firedMono: nowMono,
        intendedMono: entry.intendedMono,
        earlyMs: nowMono - entry.intendedMono,
      };
      this.fireLog.push(record);
      this.metrics.fired += 1;
      if (entry.callback) entry.callback(record, entry);
      if (entry.kind === 'interval' && entry.periodWall != null) {
        entry.deadlineWall += entry.periodWall;
        this.heap.push(entry);
      } else {
        this.byId.delete(entry.id);
      }
    }
    return due.length;
  }
}

export class LegacyAudit {
  constructor({ clock }) {
    this.clock = clock;
    this.records = [];
    this._seq = 0;
  }

  append(kind, detail = {}) {
    const record = {
      seq: (this._seq += 1),
      kind,
      wallMs: this.clock.nowWall(),
      monoMs: this.clock.nowMono(),
      detail,
    };
    this.records.push(record);
    return record;
  }

  // Legacy restart replay orders everything by raw wall and applies the last
  // write per lease key, which inverts after a backward step.
  leaseProjection() {
    const state = new Map();
    const ordered = [...this.records].sort((a, b) => a.wallMs - b.wallMs || a.seq - b.seq);
    for (const record of ordered) {
      const leaseId = record.detail?.leaseId;
      if (!leaseId) continue;
      if (record.kind === 'lease.acquired') state.set(leaseId, { state: 'active', wallMs: record.wallMs, seq: record.seq });
      if (record.kind === 'lease.released' || record.kind === 'lease.expired') {
        state.set(leaseId, { state: record.kind === 'lease.released' ? 'released' : 'expired', wallMs: record.wallMs, seq: record.seq });
      }
    }
    return state;
  }
}

export class LegacyNode {
  constructor({ clock, seed = 1 }) {
    this.clock = clock;
    this.rng = mulberry32(seed);
    this.scheduler = new LegacyWallScheduler({ clock });
    this.audit = new LegacyAudit({ clock });
    this.leases = new Map();
    this.tls = new Map();
    this.retries = new Map();
    this.leaseEvents = [];
    this.tlsEvents = [];
    this.retryEvents = [];
    this._idSeq = 0;
  }

  acquireLease({ leaseId = `legacy-lease-${++this._idSeq}`, owner = 'legacy-proc', ttlMs = 5000 } = {}) {
    const nowWall = this.clock.nowWall();
    const lease = {
      leaseId,
      owner,
      state: 'active',
      issuedWall: nowWall,
      expiresWall: nowWall + ttlMs,
      intendedExpireMono: this.clock.nowMono() + ttlMs,
      ttlMs,
    };
    this.leases.set(leaseId, lease);
    this.audit.append('lease.acquired', { leaseId, owner, expiresWall: lease.expiresWall });
    this.scheduler.schedule({
      id: `legacy-lease-timer:${leaseId}`,
      ttlMs,
      intendedMono: lease.intendedExpireMono,
      callback: () => this._expireLease(leaseId),
    });
    return lease;
  }

  _expireLease(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease) return;
    lease.state = 'expired';
    lease.expiredWall = this.clock.nowWall();
    lease.expiredMono = this.clock.nowMono();
    const event = {
      leaseId,
      expiredWall: lease.expiredWall,
      expiresWall: lease.expiresWall,
      expiredMono: lease.expiredMono,
      intendedExpireMono: lease.intendedExpireMono,
      earlyMs: lease.expiredMono - lease.intendedExpireMono,
    };
    this.leaseEvents.push(event);
    this.audit.append('lease.expired', { leaseId, expiresWall: lease.expiresWall });
  }

  releaseLease(leaseId) {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== 'active') return false;
    lease.state = 'released';
    this.scheduler.cancel(`legacy-lease-timer:${leaseId}`);
    this.audit.append('lease.released', { leaseId });
    return true;
  }

  issueTls({ sessionId = `legacy-tls-${this.tls.size + 1}`, ttlMs = 5000 } = {}) {
    const session = {
      sessionId,
      state: 'active',
      issuedWall: this.clock.nowWall(),
      notAfterWall: this.clock.nowWall() + ttlMs,
      intendedExpireMono: this.clock.nowMono() + ttlMs,
      ttlMs,
    };
    this.tls.set(sessionId, session);
    this.scheduler.schedule({
      id: `legacy-tls-timer:${sessionId}`,
      ttlMs,
      intendedMono: session.intendedExpireMono,
      callback: () => this._expireTls(sessionId),
    });
    return session;
  }

  _expireTls(sessionId) {
    const session = this.tls.get(sessionId);
    if (!session || session.state !== 'active') return;
    session.state = 'expired';
    this.tlsEvents.push({
      sessionId,
      expiredWall: this.clock.nowWall(),
      notAfterWall: session.notAfterWall,
      expiredMono: this.clock.nowMono(),
      intendedExpireMono: session.intendedExpireMono,
      earlyMs: this.clock.nowMono() - session.intendedExpireMono,
    });
  }

  resumeTls(sessionId) {
    const session = this.tls.get(sessionId);
    if (!session) return { ok: false };
    if (this.clock.nowWall() >= session.notAfterWall) {
      this._expireTls(sessionId);
      return { ok: false, reason: 'wall-expired' };
    }
    return { ok: true };
  }

  startRetry({ opId, budgetMs = 12000, maxAttempts = 4, baseDelayMs = 200, outcomes = null } = {}) {
    const op = {
      opId,
      attempt: 0,
      state: 'scheduled',
      startWall: this.clock.nowWall(),
      deadlineWall: this.clock.nowWall() + budgetMs,
      maxAttempts,
      baseDelayMs,
      outcomes,
      history: [],
    };
    this.retries.set(opId, op);
    this._scheduleRetryAttempt(op, 0, baseDelayMs);
    return op;
  }

  _scheduleRetryAttempt(op, attempt, delayMs) {
    this.scheduler.schedule({
      id: `legacy-retry:${op.opId}:${attempt}`,
      ttlMs: delayMs,
      intendedMono: this.clock.nowMono() + delayMs,
      callback: () => this._fireRetry(op.opId, attempt),
    });
  }

  _fireRetry(opId, attempt) {
    const op = this.retries.get(opId);
    if (!op || op.state === 'succeeded' || op.state === 'failed') return;
    op.attempt = attempt + 1;
    const result = op.outcomes ? op.outcomes[Math.min(op.attempt - 1, op.outcomes.length - 1)] : 'failure';
    op.history.push({ attempt: op.attempt, wallMs: this.clock.nowWall(), result });
    this.retryEvents.push({ opId, attempt: op.attempt, wallMs: this.clock.nowWall(), result });
    if (result === 'success') {
      op.state = 'succeeded';
      return;
    }
    if (op.attempt >= op.maxAttempts) {
      op.state = 'failed';
      return;
    }
    if (this.clock.nowWall() >= op.deadlineWall) {
      op.state = 'budget-exceeded';
      return;
    }
    const backoff = Math.min(4000, op.baseDelayMs * 2 ** Math.min(op.attempt, 10));
    const delay = Math.max(0, Math.min(backoff, op.deadlineWall - this.clock.nowWall()));
    op.state = 'scheduled';
    this._scheduleRetryAttempt(op, op.attempt, delay);
  }

  handleRequest({ requestId = `legacy-req-${this.audit.records.length + 1}`, sessionId = null, leaseId = null } = {}) {
    this.audit.append('request.received', { requestId });
    let tls = null;
    if (sessionId) tls = this.resumeTls(sessionId);
    let leaseAccepted = null;
    if (leaseId) {
      const lease = this.leases.get(leaseId);
      leaseAccepted = Boolean(lease && lease.state === 'active' && this.clock.nowWall() < lease.expiresWall);
      this.audit.append('lease.check', { leaseId, accepted: leaseAccepted });
    }
    const timerId = this.scheduler.schedule({
      id: `legacy-req-timeout:${requestId}`,
      ttlMs: 50,
      callback: () => this.audit.append('request.timeout', { requestId }),
    });
    return { requestId, tls, leaseAccepted, timerId };
  }

  completeRequest(requestId, timerId) {
    this.scheduler.cancel(timerId);
    this.audit.append('request.completed', { requestId });
  }

  // Naive restart recovery: rebuild timers from every persisted lease record
  // without a sequence high-water or restart barrier. Already-expired leases
  // are re-armed and can emit expiry again; wall ordering resurrects old state.
  recoverFromSnapshot(snapshot) {
    for (const raw of snapshot?.leases ?? []) {
      const lease = { ...raw, state: 'active' }; // recovery trusts the old record
      this.leases.set(lease.leaseId, lease);
      const delayWall = Math.max(0, lease.expiresWall - this.clock.nowWall());
      this.scheduler.schedule({
        id: `legacy-lease-timer:${lease.leaseId}`,
        ttlMs: delayWall,
        intendedMono: lease.intendedExpireMono ?? this.clock.nowMono() + delayWall,
        callback: () => this._expireLease(lease.leaseId),
      });
    }
    return this;
  }

  leaseSnapshot() {
    return { leases: [...this.leases.values()].map((lease) => ({ ...lease })) };
  }
}
