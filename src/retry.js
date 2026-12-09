// Retry deadlines with a monotonic overall budget and monotonic backoff timers.
// A wall step cannot turn the remaining budget negative in a way that bursts
// retries or stops the schedule: every attempt has a unique timer id and the
// coordinator transitions state before scheduling the next attempt.

export class RetryCoordinator {
  constructor({
    time,
    scheduler,
    maxAttempts = 5,
    baseDelayMs = 200,
    maxDelayMs = 4_000,
    budgetMs = 12_000,
    execute = null,
    outcomes = null,
  } = {}) {
    if (!time || !scheduler) throw new TypeError('RetryCoordinator requires time and scheduler');
    this.time = time;
    this.scheduler = scheduler;
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.budgetMs = budgetMs;
    this.execute = execute; // async-ish hook: (op, attempt) => 'success' | 'failure'
    this.outcomes = outcomes ?? null; // deterministic script for the simulator/tests
    this.ops = new Map();
    this.metrics = {
      started: 0,
      attemptFires: 0,
      succeeded: 0,
      failed: 0,
      budgetExceeded: 0,
      duplicateAttempts: 0,
      stuck: 0,
    };
  }

  start(opId, options = {}) {
    if (this.ops.has(opId)) throw new Error(`duplicate retry op: ${opId}`);
    const nowMono = this.time.monoNow();
    const op = {
      opId,
      attempt: 0,
      state: 'scheduled', // scheduled | running | succeeded | failed | budget-exceeded
      startMono: nowMono,
      deadlineMono: nowMono + (options.budgetMs ?? this.budgetMs),
      maxAttempts: options.maxAttempts ?? this.maxAttempts,
      baseDelayMs: options.baseDelayMs ?? this.baseDelayMs,
      maxDelayMs: options.maxDelayMs ?? this.maxDelayMs,
      outcomes: options.outcomes ?? this.outcomes, // deterministic script
      history: [],
      timerIds: [],
    };
    this.ops.set(opId, op);
    this.metrics.started += 1;
    this._scheduleAttempt(op, 0);
    return op;
  }

  _backoffMs(op, attempt) {
    const exponential = op.baseDelayMs * 2 ** Math.min(attempt, 10);
    return Math.min(op.maxDelayMs, exponential);
  }

  _scheduleAttempt(op, delayMs) {
    const attempt = op.attempt;
    const timerId = `retry:${op.opId}:${attempt}`;
    op.timerIds.push(timerId);
    this.scheduler.schedule({
      id: timerId,
      name: `retry-attempt:${op.opId}#${attempt}`,
      ttlMs: delayMs,
      callback: () => this._fireAttempt(op.opId, attempt),
    });
  }

  _fireAttempt(opId, expectedAttempt) {
    const op = this.ops.get(opId);
    if (!op) return;
    // Guard against any duplicate delivery of the same attempt token.
    const expected = op.attempt;
    if (expectedAttempt !== expected || op.state === 'succeeded' || op.state === 'failed' || op.state === 'budget-exceeded') {
      this.metrics.duplicateAttempts += 1;
      return;
    }
    op.attempt += 1;
    this.metrics.attemptFires += 1;
    op.state = 'running';
    const nowMono = this.time.monoNow();

    let result;
    if (typeof this.execute === 'function') {
      result = this.execute(op, op.attempt);
    } else if (Array.isArray(op.outcomes)) {
      result = op.outcomes[Math.min(op.attempt - 1, op.outcomes.length - 1)];
    } else {
      result = 'failure';
    }
    op.history.push({ attempt: op.attempt, atMono: nowMono, result });

    if (result === 'success') {
      op.state = 'succeeded';
      op.finishedMono = nowMono;
      this.metrics.succeeded += 1;
      return;
    }

    if (op.attempt >= op.maxAttempts) {
      op.state = 'failed';
      op.finishedMono = nowMono;
      this.metrics.failed += 1;
      return;
    }
    if (nowMono >= op.deadlineMono) {
      op.state = 'budget-exceeded';
      op.finishedMono = nowMono;
      this.metrics.budgetExceeded += 1;
      return;
    }
    const delay = Math.min(this._backoffMs(op, op.attempt), op.deadlineMono - nowMono);
    op.state = 'scheduled';
    this._scheduleAttempt(op, Math.max(0, delay));
  }

  // At the end of a horizon, every op must be terminal; a pending one is a
  // "permanent/stuck" retry (the wall-backward failure mode).
  collectStuck(nowMono = this.time.monoNow()) {
    const stuck = [];
    for (const op of this.ops.values()) {
      if (op.state === 'scheduled' || op.state === 'running') {
        stuck.push({ opId: op.opId, state: op.state, attempt: op.attempt, nowMono });
        this.metrics.stuck += 1;
      }
    }
    return stuck;
  }

  serialize() {
    return {
      format: 'retry/v1',
      ops: [...this.ops.values()].map((op) => ({
        opId: op.opId,
        attempt: op.attempt,
        state: op.state === 'running' ? 'scheduled' : op.state,
        startMono: op.startMono,
        deadlineMono: op.deadlineMono,
        maxAttempts: op.maxAttempts,
        baseDelayMs: op.baseDelayMs,
        maxDelayMs: op.maxDelayMs,
        outcomes: op.outcomes,
        history: op.history,
      })),
    };
  }

  restore(data) {
    this.ops.clear();
    for (const raw of data?.ops ?? []) {
      const op = { ...raw, timerIds: [] };
      this.ops.set(op.opId, op);
      if (op.state === 'scheduled') {
        // Re-arm the next attempt with whatever monotonic budget remains.
        const remaining = Math.max(0, op.deadlineMono - this.time.monoNow());
        const delay = Math.min(this._backoffMs(op, op.attempt), remaining);
        this._scheduleAttempt(op, delay);
      }
    }
    return this;
  }
}
