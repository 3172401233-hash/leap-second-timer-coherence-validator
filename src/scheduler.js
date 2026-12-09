// Monotonic timer scheduler with a fixed active-timer cap and exactly-once
// delivery tokens.
//
// Deadlines are monotonic (`dueMono`), so slewing or stepping the wall clock
// cannot make a timer fire early or never fire. The heap supports O(log n)
// cancellation/reschedule via back-pointers, so cancelled entries are removed
// immediately instead of accumulating as tombstones (the active-timer memory
// stays bounded by `maxTimers`).

export const DEFAULT_MAX_TIMERS = 4096;
export const TIMER_ENTRY_BYTES = 256;

let schedulerEpochSequence = 0;

export class SchedulerCapacityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchedulerCapacityError';
    this.code = 'TIMER_CAPACITY_EXCEEDED';
  }
}

class TimerHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  peek() {
    return this.items[0] ?? null;
  }

  static compare(a, b) {
    if (a.dueMono !== b.dueMono) return a.dueMono - b.dueMono;
    return a.seq - b.seq;
  }

  push(entry) {
    entry.heapIndex = this.items.length;
    this.items.push(entry);
    this._siftUp(entry.heapIndex);
  }

  pop() {
    const root = this.items[0] ?? null;
    if (!root) return null;
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      last.heapIndex = 0;
      this._siftDown(0);
    }
    root.heapIndex = -1;
    return root;
  }

  remove(entry) {
    const index = entry.heapIndex;
    if (!Number.isInteger(index) || index < 0 || this.items[index] !== entry) return false;
    const last = this.items.pop();
    if (index < this.items.length) {
      this.items[index] = last;
      last.heapIndex = index;
      this._siftDown(index);
      this._siftUp(index);
    }
    entry.heapIndex = -1;
    return true;
  }

  _siftUp(index) {
    let current = index;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      if (TimerHeap.compare(this.items[current], this.items[parent]) >= 0) break;
      this._swap(current, parent);
      current = parent;
    }
  }

  _siftDown(index) {
    const length = this.items.length;
    let current = index;
    for (;;) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      if (left < length && TimerHeap.compare(this.items[left], this.items[smallest]) < 0) {
        smallest = left;
      }
      if (right < length && TimerHeap.compare(this.items[right], this.items[smallest]) < 0) {
        smallest = right;
      }
      if (smallest === current) break;
      this._swap(current, smallest);
      current = smallest;
    }
  }

  _swap(a, b) {
    const items = this.items;
    const tmp = items[a];
    items[a] = items[b];
    items[b] = tmp;
    items[a].heapIndex = a;
    items[b].heapIndex = b;
  }
}

export class CoherentScheduler {
  constructor({ time, maxTimers = DEFAULT_MAX_TIMERS, name = 'coherent-scheduler' } = {}) {
    if (!time) throw new TypeError('CoherentScheduler requires a TimeService');
    this.time = time;
    this.maxTimers = maxTimers;
    this.name = name;
    this.epoch = ++schedulerEpochSequence;
    this.heap = new TimerHeap();
    this.byId = new Map();
    this._seq = 0;
    this._idSeq = 0;
    this.fireLog = [];
    this.errors = [];
    this.metrics = {
      created: 0,
      fired: 0,
      cancelled: 0,
      rejected: 0,
      callbackErrors: 0,
      duplicateTokens: 0,
    };
    this._seenTokens = new Set();
    this.onFire = null;
  }

  get activeCount() {
    return this.heap.size;
  }

  // Schedule a once timer (`ttlMs`/`delayMs`) or an interval (`periodMs`).
  schedule(spec = {}) {
    if (this.heap.size >= this.maxTimers) {
      this.metrics.rejected += 1;
      throw new SchedulerCapacityError(
        `scheduler ${this.name} reached maxTimers=${this.maxTimers}`,
      );
    }
    const nowMono = this.time.monoNow();
    const isInterval = spec.kind === 'interval' || spec.periodMs != null;
    const delay = isInterval ? spec.periodMs : (spec.ttlMs ?? spec.delayMs ?? 0);
    if (!Number.isFinite(delay) || delay < 0) {
      throw new RangeError('timer delay must be a non-negative finite number');
    }
    const id = spec.id ?? `timer-${(++this._idSeq).toString(36)}`;
    if (this.byId.has(id)) {
      throw new Error(`duplicate timer id: ${id}`);
    }
    const entry = {
      id,
      name: spec.name ?? id,
      kind: isInterval ? 'interval' : 'once',
      periodMs: isInterval ? spec.periodMs : null,
      dueMono: nowMono + delay,
      createdAtMono: nowMono,
      seq: (this._seq += 1),
      fireCount: 0,
      status: 'pending',
      callback: typeof spec.callback === 'function' ? spec.callback : null,
      heapIndex: -1,
    };
    this.heap.push(entry);
    this.byId.set(id, entry);
    this.metrics.created += 1;
    return id;
  }

  trySchedule(spec) {
    try {
      return { ok: true, id: this.schedule(spec) };
    } catch (error) {
      if (error instanceof SchedulerCapacityError) return { ok: false, reason: 'capacity' };
      throw error;
    }
  }

  cancel(id) {
    const entry = this.byId.get(id);
    if (!entry) return false;
    this.heap.remove(entry);
    this.byId.delete(id);
    entry.status = 'cancelled';
    this.metrics.cancelled += 1;
    return true;
  }

  reschedule(id, { ttlMs } = {}) {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const delay = ttlMs ?? entry.periodMs ?? 0;
    this.heap.remove(entry);
    entry.dueMono = this.time.monoNow() + delay;
    entry.seq = (this._seq += 1);
    entry.status = 'pending';
    this.heap.push(entry);
    return true;
  }

  has(id) {
    return this.byId.has(id);
  }

  // Pump all timers whose monotonic deadline has arrived. Each heap occurrence
  // is popped exactly once; the `id#occurrence` token is checked for duplicates.
  tick(nowMono = this.time.monoNow()) {
    const due = [];
    while (this.heap.size > 0 && this.heap.peek().dueMono <= nowMono) {
      due.push(this.heap.pop());
    }
    for (const entry of due) {
      entry.fireCount += 1;
      const token = `${entry.id}#${entry.fireCount}`;
      if (this._seenTokens.has(token)) {
        this.metrics.duplicateTokens += 1;
      }
      this._seenTokens.add(token);
      const record = {
        epoch: this.epoch,
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        token,
        occurrence: entry.fireCount,
        dueMono: entry.dueMono,
        firedMono: nowMono,
        lateMs: nowMono - entry.dueMono,
      };
      this.fireLog.push(record);
      this.metrics.fired += 1;
      try {
        if (entry.callback) entry.callback(record, entry);
      } catch (error) {
        this.metrics.callbackErrors += 1;
        this.errors.push({ id: entry.id, error: String(error?.stack ?? error) });
      }
      if (entry.kind === 'interval' && entry.periodMs != null) {
        // Fixed-rate cadence anchored to the original deadline; at most one
        // occurrence per tick, so a jump never produces a burst of duplicates.
        entry.dueMono += entry.periodMs;
        entry.status = 'pending';
        this.heap.push(entry);
      } else {
        entry.status = 'fired';
        this.byId.delete(entry.id);
      }
      if (typeof this.onFire === 'function') this.onFire(record, entry);
    }
    return due.length;
  }

  drainFireLog() {
    const records = this.fireLog;
    this.fireLog = [];
    return records;
  }

  memoryStats() {
    return {
      scheduler: this.name,
      activeTimers: this.heap.size,
      maxTimers: this.maxTimers,
      withinCap: this.heap.size <= this.maxTimers,
      estimatedBytes: this.heap.size * TIMER_ENTRY_BYTES,
      ...this.metrics,
      seenTokens: this._seenTokens.size,
    };
  }
}

// Drive a scheduler with the real event loop (used by the throughput smoke
// benchmark). Returns a stop handle.
export function startRealDriver(scheduler, { tickMs = 2 } = {}) {
  const handle = setInterval(() => {
    try {
      scheduler.tick();
    } catch (error) {
      scheduler.errors.push({ id: 'driver', error: String(error) });
    }
  }, tickMs);
  if (typeof handle.unref === 'function') handle.unref();
  return {
    stop() {
      clearInterval(handle);
    },
  };
}
