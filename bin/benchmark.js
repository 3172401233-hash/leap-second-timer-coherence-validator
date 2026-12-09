#!/usr/bin/env node
// Real-clock benchmark: P99 regression of the coherent request path while a
// slew/step adjustment is applied, plus scheduler schedule/cancel throughput.

import { runBenchmark } from '../src/bench.js';

const rounds = Number(process.env.BENCH_ROUNDS ?? 3);
const pairsPerRound = Number(process.env.BENCH_PAIRS ?? 100_000);
const report = runBenchmark({ rounds, pairsPerRound, warmupPairs: 5_000 });

console.log(JSON.stringify(report, null, 2));
console.log('');
console.log(
  `P99 quiet=${report.quiet.p99Ms}ms adjusting=${report.adjusting.p99Ms}ms ` +
  `ratio=${report.ratio} (limit ${report.limit}) -> ${report.pass ? 'PASS' : 'FAIL'}`,
);
console.log(`scheduler schedule+cancel throughput: ${report.scheduler.opsPerSec.toLocaleString()} ops/s`);

if (!report.pass) process.exitCode = 1;
