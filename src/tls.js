// TLS session cache. Local session lifetime is measured with the monotonic
// clock since issue; wall `notAfter` fields are kept for protocol fidelity but
// a wall step neither invalidates sessions early nor extends them forever.

export const DEFAULT_MAX_TLS_SESSIONS = 2048;

export class TlsSessionCache {
  constructor({ time, maxSessions = DEFAULT_MAX_TLS_SESSIONS, onExpire = null } = {}) {
    if (!time) throw new TypeError('TlsSessionCache requires a TimeService');
    this.time = time;
    this.maxSessions = maxSessions;
    this.onExpire = onExpire;
    this.sessions = new Map();
    this.metrics = { issued: 0, resumed: 0, resumeRejected: 0, expired: 0, evicted: 0 };
  }

  issue({ sessionId = `tls-${this.metrics.issued + 1}`, ttlMs = 3_600_000 } = {}) {
    if (this.sessions.size >= this.maxSessions) {
      let oldestId = null;
      let oldestIssued = Infinity;
      for (const [id, session] of this.sessions) {
        if (session.state === 'expired' || session.issuedMono < oldestIssued) {
          oldestIssued = session.issuedMono;
          oldestId = id;
        }
      }
      if (oldestId) {
        this.sessions.delete(oldestId);
        this.metrics.evicted += 1;
      }
    }
    const deadline = this.time.deadline(ttlMs);
    const session = {
      sessionId,
      state: 'active',
      issuedMono: deadline.issuedMono,
      expiresMono: deadline.dueMono,
      ttlMs,
      issuedWall: deadline.issuedWall,
      notAfterWall: deadline.issuedWall + ttlMs,
      gen: deadline.gen,
    };
    this.sessions.set(sessionId, session);
    this.metrics.issued += 1;
    return session;
  }

  resume(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.state !== 'active') {
      this.metrics.resumeRejected += 1;
      return { ok: false, reason: 'unknown-or-revoked' };
    }
    const nowMono = this.time.monoNow();
    if (nowMono >= session.expiresMono) {
      this._expire(sessionId);
      this.metrics.resumeRejected += 1;
      return { ok: false, reason: 'expired' };
    }
    this.metrics.resumed += 1;
    return { ok: true, remainingMs: session.expiresMono - nowMono };
  }

  purge() {
    let count = 0;
    const nowMono = this.time.monoNow();
    for (const [id, session] of this.sessions) {
      if (session.state === 'active' && nowMono >= session.expiresMono) {
        this._expire(id);
        count += 1;
      }
    }
    return count;
  }

  _expire(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.state !== 'active') return null;
    session.state = 'expired';
    session.expiredMono = this.time.monoNow();
    this.metrics.expired += 1;
    if (typeof this.onExpire === 'function') this.onExpire(session);
    this.sessions.delete(sessionId);
    return session;
  }

  serialize() {
    return { format: 'tls-sessions/v1', sessions: [...this.sessions.values()].map((s) => ({ ...s })) };
  }

  restore(data, { rebooted = false } = {}) {
    this.sessions.clear();
    if (rebooted) return this; // session cache is cold after a node reboot
    for (const raw of data?.sessions ?? []) {
      const session = { ...raw };
      if (session.state === 'active' && this.time.monoNow() >= session.expiresMono) continue;
      this.sessions.set(session.sessionId, session);
    }
    return this;
  }

  memoryStats() {
    return {
      sessions: this.sessions.size,
      maxSessions: this.maxSessions,
      withinCap: this.sessions.size <= this.maxSessions,
      estimatedBytes: this.sessions.size * 256,
      ...this.metrics,
    };
  }
}
