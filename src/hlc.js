// Hybrid Logical Clock with a monotonic physical high-water mark.
//
// A backward wall step must never move coherent ordering backwards: `physical`
// only ever increases (or stays equal while `logical` advances). The persisted
// high-water mark is restored on restart, so old records from an earlier clock
// regime cannot sort after (and overwrite) the new timeline.

export class Hlc {
  constructor({ physical = 0, logical = 0 } = {}) {
    this.physical = physical;
    this.logical = logical;
  }

  // Local event: combine current wall time with the last HLC value.
  tick(wallMs) {
    if (wallMs > this.physical) {
      this.physical = wallMs;
      this.logical = 0;
    } else {
      this.logical += 1;
    }
    return this.value();
  }

  // Merge a HLC observed on another process / reloaded from disk.
  observe(wallMs, remote) {
    const remotePhysical = remote?.physical ?? 0;
    const remoteLogical = remote?.logical ?? 0;
    const physical = Math.max(wallMs, this.physical, remotePhysical);
    if (physical === this.physical && physical === remotePhysical) {
      this.logical = Math.max(this.logical, remoteLogical) + 1;
    } else if (physical === this.physical) {
      this.logical += 1;
    } else if (physical === remotePhysical) {
      this.logical = remoteLogical + 1;
    } else {
      this.logical = 0;
    }
    this.physical = physical;
    return this.value();
  }

  restore({ physical = 0, logical = 0 } = {}) {
    this.physical = Math.max(this.physical, physical);
    this.logical = logical;
    return this.value();
  }

  value() {
    return { p: this.physical, l: this.logical };
  }
}

export function compareHlc(a, b) {
  const ap = a?.p ?? 0;
  const bp = b?.p ?? 0;
  if (ap !== bp) return ap - bp;
  return (a?.l ?? 0) - (b?.l ?? 0);
}

// Total coherent order for persisted audit records. `seq` breaks ties for
// records that share an identical HLC (same physical and logical counter).
export function compareCoherentRecord(a, b) {
  const byHlc = compareHlc(a?.hlc, b?.hlc);
  if (byHlc !== 0) return byHlc;
  return (a?.seq ?? 0) - (b?.seq ?? 0);
}
