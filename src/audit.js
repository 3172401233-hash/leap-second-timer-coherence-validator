// Persistent append-only audit timeline.
//
// Every record carries the coherent time tuple produced by TimeService
// (`wallMs`, `monoMs`, HLC `{p,l}`, clock `gen`, boot/process ids). Records are
// ordered by `(hlc.p, hlc.l, seq)`, never by raw wall timestamp, which is what
// prevents a backward step or a restart reload from letting old records overwrite
// the new timeline.

import { compareCoherentRecord } from './hlc.js';
import { PATHS } from './store.js';

export class AuditLog {
  constructor({ fs, time, nodeId = 'node', path = PATHS.auditLog, durable = true, retainRecords = true } = {}) {
    if (!fs) throw new TypeError('AuditLog requires a MemFS');
    if (!time) throw new TypeError('AuditLog requires a TimeService');
    this.fs = fs;
    this.time = time;
    this.nodeId = nodeId;
    this.path = path;
    this.durable = durable;
    this.retainRecords = retainRecords;
    this.records = [];
    this.seqHigh = 0;
    this.appended = 0;
    if (this.retainRecords) this._load();
  }

  _load() {
    if (!this.fs.exists(this.path)) return;
    const text = this.fs.readFile(this.path);
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const record = JSON.parse(trimmed);
      this.records.push(record);
      if (Number.isInteger(record.seq) && record.seq > this.seqHigh) {
        this.seqHigh = record.seq;
      }
    }
  }

  append(kind, detail = {}) {
    const timing = this.time.eventTime();
    const record = {
      seq: (this.seqHigh += 1),
      nodeId: this.nodeId,
      kind,
      ...timing,
      detail,
    };
    if (this.retainRecords) this.records.push(record);
    this.appended += 1;
    if (this.durable) {
      this.fs.appendFile(this.path, `${JSON.stringify(record)}\n`);
    }
    return record;
  }

  // Coherent order used for replay and for the ordering invariant.
  ordered() {
    return [...this.records].sort(compareCoherentRecord);
  }

  // The unsafe ordering used by the legacy implementation: raw wall clock.
  wallOrdered() {
    return [...this.records].sort((a, b) => (a.wallMs - b.wallMs) || (a.seq - b.seq));
  }

  fold(fn, initial) {
    let acc = initial;
    for (const record of this.ordered()) {
      acc = fn(acc, record);
    }
    return acc;
  }

  // Count adjacent inversions under the coherent key (must always be zero).
  orderingViolations() {
    const ordered = this.ordered();
    const violations = [];
    for (let i = 1; i < ordered.length; i += 1) {
      if (compareCoherentRecord(ordered[i - 1], ordered[i]) > 0) {
        violations.push({ before: ordered[i - 1].seq, after: ordered[i].seq });
      }
    }
    return violations;
  }

  byKind(kind) {
    return this.records.filter((record) => record.kind === kind);
  }

  last(kind) {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      if (this.records[i].kind === kind) return this.records[i];
    }
    return null;
  }
}
