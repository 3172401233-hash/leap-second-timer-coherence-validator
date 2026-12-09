#!/usr/bin/env node
// Human-readable deterministic simulation of one seeded adjustment episode,
// showing the incident timeline and the coherent-vs-legacy outcome.

import { runSimulation } from '../src/simulator.js';

const seed = Number(process.argv[2] ?? 42);
const result = runSimulation(seed);

console.log(`=== leap-second timer coherence simulation (seed ${seed}) ===`);
console.log('');
console.log('Adjustment timeline:');
for (const line of result.narrative) console.log(`  ${line}`);

const c = result.coherent;
console.log('');
console.log('Coherent stack (monotonic deadlines + HLC audit + restart barrier):');
console.log(`  violations:            ${JSON.stringify(c.violations)}`);
console.log(`  clean:                 ${c.clean}`);
console.log(`  timer fire records:    ${c.fires}`);
console.log(`  lease expiry events:   ${c.leaseExpiryCount}`);
console.log(`  tls expiry events:     ${c.tlsExpiryCount}`);
console.log(`  retry ops terminal:    ${c.retryTerminal}/${c.retryTotal}`);
console.log(`  periodic task fires:   ${c.periodic.actual}/${c.periodic.expected} (ratio ${c.periodic.ratio.toFixed(4)})`);
console.log(`  peak active timers:    ${c.peaks.coherentActiveTimers} (cap ${c.memory.timers.maxTimers})`);
console.log(`  peak active leases:    ${c.peaks.coherentActiveLeases} (cap ${c.memory.leases.maxLeases})`);
console.log(`  clock samples held:    ${c.memory.clockSamples.size} (cap ${c.memory.clockSamples.capacity}, evicted ${c.memory.clockSamples.evicted})`);

const l = result.legacy;
console.log('');
console.log('Legacy wall-clock stack (unsafe baseline / canary):');
console.log(`  early timer fires:       ${l.earlyFires}`);
console.log(`  permanent timers:        ${l.permanentTimers}`);
console.log(`  false expirations:       ${l.falseExpirations}`);
console.log(`  duplicate lease expiries:${l.duplicateLeaseExpiry}`);
console.log(`  restart timeline overwrites: ${l.restartOverwrites}`);
console.log(`  raw-wall inversions:     ${l.wallInversions}`);
console.log(`  total violation events: ${l.violationTotal}`);

console.log('');
console.log(c.clean ? 'Result: coherent SLOs satisfied for this seed.' : 'Result: coherent violations present (see above).');
if (!c.clean) process.exitCode = 1;
