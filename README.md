# Leap Second Timer Coherence Validator

零依赖 Node.js（ESM，Node >= 20）的跨进程时间语义参考实现与确定性校验器。题目描述的事故是：系统校时控制器对一次时间调整采用 slewing（平滑调速率），另一个服务进程却直接 apply 了 step（时钟跳变）；租约、重试截止时间、TLS 会话有效期和持久化审计时间戳取自不同时钟源，调整后一部分定时器提前触发、另一部分永久不再触发，节点重启后旧记录又按旧墙钟顺序覆盖新时间线。

本仓库做两件事：一是给出满足全部约束的一致时间实现；二是把题目里的每条 SLO 变成可复现的断言，在 14 个固定种子的脚本化事故场景里同时驱动正确实现和一个有缺陷的墙钟基线，证明校验能抓到事故、而正确实现零违规。

## 一致时间语义

- 双时钟域：`src/clock.js` 的 `KernelClock` 同时建模 `mono`（等价 `CLOCK_MONOTONIC`，速率恒为 1，slew/step 都不碰）和 `wall`（等价 `CLOCK_REALTIME`，可 slew、可 step、重启可归零）。定时器、租约 TTL、重试退避与总预算、TLS 本地会话寿命全部只保存单调截止 `dueMono`，到期判定只读 mono；墙钟只用于审计时间戳、TLS `notAfter` 和展示。
- 校时账本与时钟世代：slew 记录为连续调整；每次 step 生成一条 `ClockSample` 进入有界样本环，并让 `TimeService.generation` 加一。每个审计事件带 HLC `{p, l}`，`physical` 是只增高水位，墙钟回拨时只递增逻辑计数，相干顺序永不倒流。
- 恰好一次触发：`CoherentScheduler` 用带索引的最小堆，到期条目弹出即移出，投递令牌 `id#occurrence` 去重；租约状态机只允许 `active -> expired/released` 单向迁移，消费方再有状态守卫；间隔任务按固定速率 `due += period` 重排，每个 tick 每个任务最多投递一次，大跨度推进也不产生突发重复。
- 重启不承认旧时间线：checkpoint 把 HLC 高水位、时钟世代、fencing token 高水位、租约/重试/TLS 状态和 JSONL 审计落盘。进程重启（内核 mono 纪元延续）按 mono 绝对截止重新挂表；节点重启（mono 归零）写入 `node.restart-barrier`，旧租约全部置 `barriered`、旧 fencing token 被拒、TLS 缓存冷启动，新 token 从持久化高水位继续。审计一律按 `(hlc.p, hlc.l, seq)` 排序重放，旧世代记录只进历史，不能覆盖屏障之后的当前状态。
- 固定内存上限：活动定时器 `maxTimers=4096`、活动租约 `maxLeases=1024`、时钟样本环 `maxClockSamples=256`、TLS 会话 `maxTlsSessions=2048`；超限拒绝并计数（`trySchedule`/`tryAcquire` 返回 `capacity`），取消或释放立即从堆删除而不是留墓碑，`memoryStats()` 随时可查。
- 性能：热路径是 O(log n) 堆操作加 O(1) 的 Map/HLC。`src/bench.js` 用配对交错采样，在同一循环里背靠背测量静默期与调整期的请求 P99，消除整机竞争对两组样本的差异化影响。

## 目录

- `src/clock.js`：`KernelClock`（slew/step/reboot）、`ClockSampleBuffer` 固定容量环、`RealClock` 真实时钟适配器。
- `src/hlc.js`：HLC 与 `compareCoherentRecord` 相干排序。
- `src/time-service.js`：统一时间面，单调截止、generation、调整账本、水位恢复。
- `src/scheduler.js`：`CoherentScheduler` 有界堆定时器、恰好一次令牌、容量错误。
- `src/leases.js`：`LeaseManager` 单调到期、fencing token、容量上限、重启恢复与重启屏障。
- `src/retry.js`：`RetryCoordinator` 单调退避和总预算，每次尝试独立定时器。
- `src/tls.js`：`TlsSessionCache` 按单调年龄判定会话寿命，带容量淘汰。
- `src/audit.js`、`src/store.js`：JSONL 持久化审计、HLC 排序与投影、`MemFS`。
- `src/node.js`：`CoherentNode` 装配四个子系统、正常请求路径、checkpoint 与 `recover`。
- `src/legacy.js`：故意保留的墙钟基线（绝对墙钟截止、裸 `Date.now()` 比较、无 HLC、重启全量重放），作为校验器 canary。
- `src/simulator.js`：种子事故场景、14 种子矩阵、重启探针（进程/节点两种）、容量探针、吞吐探针。
- `src/bench.js`：真实时钟 P99 配对基准与调度器吞吐。
- `bin/validate.js`：SLO 断言入口；`bin/simulate.js`：单种子时间线；`bin/benchmark.js`：基准 CLI。
- `test/`：32 个 `node:test` 用例，覆盖时钟、堆调度、租约/fencing、重试、TLS、HLC 审计、重启和端到端矩阵。

## 运行

```bash
npm test                 # node --test，32 个用例
npm run validate         # 14 种子矩阵 + 两个重启探针 + 容量/吞吐探针 + P99 基准
npm run validate -- 42   # 同一道全量闸门，并打印 seed 42 的事故时间线
npm run simulate -- 8    # 单种子人类可读时间线（seed 8 是后向 step）
npm run benchmark        # 真实时钟 P99 配对基准，超 10% 才退出非零
bash scripts/run_checks.sh
```

零外部依赖，不需要 `npm install`，不需要 root 或系统时钟权限（调整作用在可注入时钟上）。要求 Node >= 20，本机 Node 24 实测通过。

## 校验的 SLO（当前代码实测）

`npm run validate` 对 14 个固定种子（1..12、42、76346）全部输出 `PASS` 并以退出码 0 结束：

- 错误过期为零：相干栈的租约/定时器/TLS 早于单调截止的次数合计 0。
- 重复触发为零：跨调度纪元的重复令牌、租约重复过期、重试重复尝试合计 0；每个租约到期事件恰好一条。
- 永久定时器为零：所有应在 horizon 前到期的一次性任务和租约都在精确单调时刻触发。
- 审计顺序与重启：HLC 相邻逆序 0，重启后状态投影与管理器一致 0 处覆盖；进程重启探针 `coherentPass=true`（已释放的 `RL` 投影为 `released`，旧 `RX` 不二次过期，跨重启的 `RL2` 恰好过期一次），节点重启探针 `coherentPass=true`（旧租约 `barriered`、旧 fencing token 被拒、新 token 更高、屏障记录存在）。
- 内存固定上限：矩阵峰值约为活动定时器 69/4096、活动租约 21/1024、时钟样本 3/256；容量探针用小上限证明第 65 个定时器、第 33 个租约、第 17 个样本都被拒绝或淘汰，释放后槽位可复用。
- 未受影响任务吞吐：每个种子 16 个固定速率周期任务精确触发 `1265/1265`（含重启后重新注册）；独立吞吐探针 `745/745`，`perTaskExact=true`，ratio=1.0。
- 调整期 P99：配对基准的调整期/静默期 P99 比值实测约 0.90–1.05，闸门阈值 1.10；`npm run benchmark` 退出 0。调度器 schedule+cancel 吞吐约数百万 ops/s（本机实测约 2.3M–5M ops/s，随机器负载波动）。
- 校验器不是空转：同一批种子里的 legacy 墙钟基线累计产生 685 个违规事件，包括早触发 303、永久定时器 6、错误过期 96、重启重放导致的租约重复过期 246、旧时间线覆盖 34、墙钟逆序 8；两个重启探针中 legacy 都稳定把 raw-wall 排序下已释放的 `RL` 投影成 `active`，并把已过期的 `RX` 再投递一次。

## 程序化使用

`src/index.js` 导出全部公共类与探针，评审或外部脚本可以直接驱动：

```js
import {
  CoherentNode, KernelClock, MemFS,
  runSimulation, runSeedMatrix, runRestartProbe,
  runMemoryCapProbe, runThroughputProbe, runBenchmark,
} from './src/index.js';

const matrix = runSeedMatrix();          // 14 seeds，coherentAllClean === true
runRestartProbe();                       // { coherentPass: true, legacyCanary: true }
runMemoryCapProbe();                     // { pass: true, checks: {...} }
runThroughputProbe();                    // { pass: true, ratio: 1 }
runBenchmark({ rounds: 3, pairsPerRound: 40000 }); // pass: ratio <= 1.10

const clock = new KernelClock();
const node = new CoherentNode({ clock, fs: new MemFS() });
node.startMaintenance();
node.acquireLease({ leaseId: 'L1', owner: 'proc-a', ttlMs: 1000 });
clock.stepWall(-5000, 'another-process'); // wall jump does not affect the lease
for (let t = 1; t <= 1000; t += 1) { clock.advance(1); node.scheduler.tick(); }
node.leases.get('L1').state;             // 'expired' exactly once
```

## 仿真阶段

每个种子按确定性随机数脚本化：初始建立 21 个租约（含 4 个续期租约和 1 个调整后释放的长租约）、24 个一次性定时器、16 个周期任务、18 个 TLS 会话、12 个重试操作和持续请求流量；随后控制器在随机时刻启动 slew（速率约 0.8–1.4），slew 窗口内另一进程施加随机方向、1–9 秒量级的 step；驱动到 20 秒做一次重启（相干栈走 checkpoint/recover，legacy 走无屏障重放），24 秒再注入一次 step 验证 HLC 水位，34 秒结束并汇总全部指标。种子 8 是后向 step 的典型样本，`npm run simulate -- 8` 可看到 legacy 出现 6 个永久定时器和 6 处重启覆盖。
