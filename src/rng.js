// Deterministic PRNG so every seed reproduces the same adjustment episode.

export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function randInt(random, minInclusive, maxInclusive) {
  return minInclusive + Math.floor(random() * (maxInclusive - minInclusive + 1));
}

export function pick(random, items) {
  return items[Math.floor(random() * items.length)];
}
