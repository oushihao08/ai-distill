<!-- 文件职责：说明跨项目事务式多子运行组（Transactional Run-Group）模块的职责、双模式契约、槽位规则与接入边界。 -->
# 事务式多子运行组协调器（`server/run-group`）

面向后端与各业务项目（如 `ALE`、`初牛` 及后续多模型评测变体项目）维护者。本目录提供**跨项目共用的事务式多子运行组状态机、全员完赛屏障（Barrier）、早停原子撤单、零模型耗时重评（`regrade_only`）与失分热点诊断引擎**，使新增 `5+1`、`3+1`、`formal_5` 或 `4 个异构模型作答+独立评分` 等项目时无需重复手写数百行状态机。

## 文件与公开入口

| 文件 | 主要公开入口与职责 |
| --- | --- |
| `contract.ts` | 纯类型契约：`CalibrationControlTopology`（`K+M` 标定+对照）、`ModelPanelTopology`（异构多模型作答/独立评分矩阵）、`NormalizedUnitObservation`、`CustomStepPresetOption`、`DefineRunGroupStepOptions` |
| `coordinator.ts` | `planTransactionalRunGroup()`、`defineRunGroupCustomStep()`、`buildRunGroupRepairEvaluation()`、`defaultExtractObservation()`、`deriveDeterministicGroupId()` |
| `index.ts` | 模块公共导出门面 |
| `run-group.test.ts` | 验证 `5+1`（6 槽）、`3+1`（4 槽）、`4 模型作答+裁判`（4 槽）屏障收束、早停撤单、`regrade_only` 与同值全灭告警 |

## 核心不变量与槽位规则

1. **严格 1 Agent = 1 槽位**：
   - 每个子运行固定拆分为 `LocalQueue` 中 1 个独立单槽任务（`kind = 'custom_step'`），由 `AgentConcurrencyGate` 按 1 个运行中 Agent 占 1 个槽位严格门禁。
   - 跑 `5+1` 即原子展开为 **6 个单槽子任务**（`cal_run_01..05` + `demo_run_01`）；跑 `3+1` 展开为 **4 个单槽子任务**；跑 `4 个不同模型作答+评分` 展开为 **4 个单槽子任务**。
2. **整组单波原子入队与解耦缓冲（严禁拆波挤牙膏）**：
   - 调用方派发多槽运行组时，必须按预设总单元数单波全量入队（`max_parallel_subruns >= total_units`，如 `formal_5plus1` 一次齐发 6 槽、`formal_3models` 一次齐发 3 槽），**严禁拆成“先跑 3 个再跑 2 个”浪费双倍墙钟时间**。
   - 整组子任务经 `registerLocalGroupJobs()` 进入本机独立队列组缓冲池，即使机器 `AGENT_CONCURRENCY` 小于组大小（如 `AGENT_CONCURRENCY = 2` 时运行 `5+1`），6 个子任务仍一次原子入队并按每次 2 槽自动顺序消费完，不会截断丢单或卡死。
3. **事务屏障（All-Complete Barrier）与早停撤单（Early-Abort）**：
   - 同一事务组绑定确定性 `group_id` 与上游出题 `source_digest`。未收齐组内全部必需子运行前保持运行/等待态，不提前结算放行下游。
   - 一旦命中任一早停红线（基础设施/防 Hack 异常、超时数达熔断阈值如 `>=3` 判 `unmeasured`、通过数超出上限、剩余轮次全过仍无法达标、或异构模型面板中单槽突破分数红线），立即返回 `early_stop_failed` 并原子取消同组全部待领/在途子任务，释放槽位。
4. **零成本离线重评与防误杀诊断**：
   - 仅修改判分器未改题面时，传入 `regrade_only: true` 即可针对已落盘轨迹生成 `__regrade` 子任务秒级重评，零模型 Token 消耗。
   - `buildRunGroupRepairEvaluation()` 自动扫描评分细项，当 `>=3` 条独立轨迹在同一判据产出完全一致的非空观察值却全部失分时，自动输出【同值全灭告警】并推荐 `grader_only_regrade`。
