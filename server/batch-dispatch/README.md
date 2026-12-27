# 本机批次调度

工作台、CLI 和零记忆 Agent 共用本机 HTTP API（`/api/dispatch-batches`）。服务在 SQLite 持久化保存启动时的有向无环图（DAG）清单与后续状态，关闭网页或结束 AI 会话后，后台 Worker 继续自动按空槽跨阶段补位。注意区分本模块的持久化调度命令 `dispatch` 与仅维护本地静态切片文件的 `cli/batches.ts`（`batch create/show/skip`）。

## 零记忆 `<30s` 一键流水线标准 SOP（推荐 Agent 首选）

无需手工拼接 JSON 清单，直接使用 `dispatch pipeline` 自动读取项目定制步骤与各题实时状态、跳过已归档与已过门禁项、锁死单波满槽并发（如 ALE 默认 `formal_5`=5 槽［兼容显式 `--preset formal_5plus1`=6 槽］、初牛默认 `formal_3models`=3 槽）并提交持久化 DAG：

```sh
# 1) 启动流式流水线（现有题默认 --from post-author 绝不重出题；新建题支持 --source-dirs / --packages / --count / --bundles）
bun run ai-distill dispatch pipeline --project <UUID> --all --json

# 2) 巡检摘要或有界等待至终态（支持最长 24h，默认 6h；超时返回退出码 3 不取消后台批次）
bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

# 3) 终态后执行买方标准整批封包
bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs
bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
```

### 故障恢复三路决策表

| 场景 | 命令 | 行为与保护边界 |
| --- | --- | --- |
| 仅修补判分脚本 `grade.py` / `checks.py`（题面与输入未变） | `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json` | 自动跳过 `verify_gate` 保护已存轨迹与补丁，传 `options:{regrade_only:true}` 秒级重评（0 模型调用）并衔接 `deliver(archive)` |
| 环境/超时偶发失败或抽测升正式（题包未变） | `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json` | 仅对失败或 `sampling_qualified` 题目注入 `options:{reset_failed:true}` 单波重跑；未启动与已通过项不重跑 |
| 题面/参考解/难度立意需修改 | 修订方向后跑 `step dispatch author_question`（或 `dispatch pipeline --from auto`） | 产生新步骤 4 版本，自动使下游旧定制步骤失效并重跑完整链路 |

## 自定义清单契约（底层通用格式）

一份清单可包含五类不同的分项。每项需要本批唯一的 `id`、`type` 和 `input.project_id`。依赖用分项 ID 指向上游，同一材料结果可供多个分项使用。已有合格的上游结果可直接填业务 ID 单独启动。默认估时是脱敏 16、整理 6、出题 17、定制步骤/标定 25、交付 1 分钟，各项可覆盖 `expected_minutes` 与 `weight`（默认 1）。

| type | 输入及实际办理 |
| --- | --- |
| redact | 指定 package_id、revision_id、extraction_job_id。复用同来源的有效脱敏结果；明确重做时填 previous_job_id，受原业务续作规则约束。 |
| prepare [暂时废弃] | **当前已暂时废弃（全环境默认关闭 `require_prepared=false`），仅保留兼容历史清单。** 指定 package_id、revision_id，从 redaction_from、redaction_id、extraction_job_id 中选一个。force 可要求重新整理。 |
| author | 已有题填 workflow_id，按题目冻结来源出题。新建题支持两种来源：① **数据库材料包**：填 load_package_id 或 link_id + link_version 及 title，用 material_from 指向脱敏/整理，或直接指定 redaction_id / 原文 revision_id（跨期复用填 original_workflow_id 和新 direction；select_source 可按锁版本切换至上游新来源）；② **指定本地目录直通**：填 `source_dir`（仓库相对路径或本机绝对路径）及 `title`，免云端 OCR 秒级冻结原件建题。可选填 `skill_path` 指定多垂类 `skills/<名>` 或单目录 `skill`。 |
| custom_step | 指定 step_key，从 workflow_id、author_from、step_from 中选一个唯一来源；可选 preset（如 ALE 默认 `formal_5`=5 槽，兼容显式 `formal_5plus1`=6 槽、`sample_3plus1`=4 槽、`sample_3`=3 槽；初牛默认 `formal_3models`=3 槽）、max_parallel_subruns（1..12，**必须不少于该 preset 总槽位数以保证单波全并发齐发，严禁把 `formal_5` / `formal_5plus1` / `formal_3models` 压成 `2`/`3` 拆波等待**）与 options。子任务映射写入本机 `dispatch_task_jobs` 表：每个运行中 Agent 子任务固定占 1 个批次并发槽位（如 `formal_5` 占 5 槽、`formal_5plus1` 占 6 槽、`formal_3models` 占 3 槽），全组事务屏障达成 `succeeded` 才向后继传递题目与出题版本，早停或失败自动将下游标记为 `blocked`。 |
| deliver | 支持三类模式：① `mode=archive`：执行本机第 8 步项目笼归档（校验定制步骤门禁、运行 `scripts/archive.ts` + `scripts/delivery.ts` 生成 `delivery-package.json` 及归档工作簿；可选 `pilot_skip_optional: true` 豁免试归档，接 `author_from`、`step_from` 或 `workflow_id`）；② `mode=draft`：飞书草稿同步（接 `author_from`/`step_from` 或 `workflow_id`+`author_attempt_id`，必填 `base_token`、`table_id`）；③ `mode=archived`：已归档题补传飞书（必填 `workflow_id`、`author_attempt_id`、`base_token`、`table_id`）。 |

材料分项可指定 `model` 与 `reasoning_effort`；出题还可指定 `provider`（`codex` / `agy`）及 `skip_repair_evaluation: true`（跳过旧版返修诊断注入）。`redact`、`prepare`、`author` 与 `custom_step` 均支持可选 `timeout_ms`（`1000..2147483647` 毫秒，或 `0`/`null` 表示不超时）及 `no_timeout: true`；省略时按相应业务配置解析。批次使用本机 Agent 执行脱敏、整理与出题，交付占独立并发。字段全集及值约束见 [manifest.ts](manifest.ts)。

以下为结构示例。运行前须替换成业务系统中的真实 ID 和已授权目的地。

```json
{
  "version": 1,
  "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "limits": {"agent": 14, "waiting": 14, "delivery": 1},
  "tasks": [
    {"id":"m01-r","type":"redact","owner":"负责人甲","input":{"project_id":"11111111-1111-4111-8111-111111111111","package_id":"22222222-2222-4222-8222-222222222222","revision_id":"33333333-3333-4333-8333-333333333333","extraction_job_id":"44444444-4444-4444-8444-444444444444"}},
    {"id":"m01-p","type":"prepare","owner":"负责人甲","input":{"project_id":"11111111-1111-4111-8111-111111111111","package_id":"22222222-2222-4222-8222-222222222222","revision_id":"33333333-3333-4333-8333-333333333333","redaction_from":"m01-r"}},
    {"id":"q01-a","type":"author","owner":"负责人甲","input":{"project_id":"11111111-1111-4111-8111-111111111111","load_package_id":"22222222-2222-4222-8222-222222222222","material_from":"m01-p","title":"本包出题方向"}},
    {"id":"q01-d","type":"deliver","owner":"负责人甲","input":{"project_id":"11111111-1111-4111-8111-111111111111","author_from":"q01-a","mode":"draft","base_token":"examplebase000001","table_id":"tblExample01"}}
  ]
}
```

## 启动、查看和停止

工作台在“任务监控 → 批次调度”支持导入 JSON、预览、启动、查人和任务状态、停止续派。CLI 的 preview/start 接受 `--file` 或 `--url`，URL 由客户端在每次命令执行时读取一次。要求预览与启动字节一致时使用同一本地文件。两种入口均调用下表 API。

| 本机路由（前缀 /api/dispatch-batches） | 作用 |
| --- | --- |
| POST /preview、POST 根路径 | 校验字段、引用和现有业务归属；后者持久化完整清单。同 ID 同清单重放返回现状，内容有变返回冲突。 |
| GET 根路径、GET /:id | 本机批次列表、逐项状态。详情包括 owner、type、depends_on、job_id、request_id、时间、result 与 error。 |
| GET /:id?summary=1 或 ?state=failed | 按状态和阶段汇总（counts、by_stage），或查指定状态的明细。 |
| GET /:id/events?after=N | 读取指定游标以后的任务和执行队列事件，每次最多 500 条。保存 next 下次续读。当前业务结果以详情为准。 |
| PUT /:id/limits、POST /:id/stop | 活动批次替换容量配置；停止续派后，已派发的任务继续收尾。 |

```sh
bun run ai-distill dispatch preview --file scope.json
bun run ai-distill dispatch start --file scope.json [--wait --timeout 6h]
bun run ai-distill dispatch wait --batch <批次UUID> --timeout 6h
bun run ai-distill dispatch show --batch <批次UUID> --summary
bun run ai-distill dispatch show --batch <批次UUID> --state blocked
bun run ai-distill dispatch events --batch <批次UUID> --after 0
bun run ai-distill dispatch stop --batch <批次UUID>
```

`waiting_dependency` 表示等待指定上游，`ready` 可派发，`queued` 已入队，`running` 已被执行器领取。业务提交或本机队列结束后，调度器按这次业务 ID 读取匹配产物，再记 `succeeded` 并开放后继。交付需要飞书回执。可确定失败记 `failed`；回执无法确认记 `unknown`；上游失败或待核的后继记 `blocked`，其他分支继续。排查时用任务 ID 读详情、按 job_id 查原业务记录。外部交付中断后需要核对原目标，不会自动再发一次。终态批次分别为 succeeded、incomplete、stopped。

## 调度与持久化

- 本机 local 模式、未限定工作流的 all/local Worker 内运行。API 进程接收清单，已有 Worker 领取及提交事务后唤醒调度器，入队通知唤醒空闲消费者。1 秒一次的本机检查用来发现新批次和恢复漏掉的通知。
- Agent 槽与本机其他业务共享。批次有效运行上限为本批上限与 Worker 配置两者的较小值，省略则跟随 Worker。等待上限默认同批次运行上限，同时受系统队列剩余空间约束。运行中调低上限可让在途任务收尾，领取新项时按新上限执行。独立交付池的进程上限由 BATCH_DELIVERY_CONCURRENCY 设置，默认 4（清单 `limits.delivery` 未指定时默认 4）。
- 对每个阶段汇总剩余任务的“权重 × 预计剩余分钟”。按阶段工作量占比乘有效槽位，再减已占名额，优先补缺口最大的可运行阶段；同阶段优先较高权重和较早就绪的任务。只有上游产物已核实的分项才可参与。材料不足或只剩串行依赖时，空闲槽位属于正常情况。
- [store.ts](store.ts) 在本机 runtime/queue.sqlite3 保存清单、请求标识、事件、限制及回执。[scheduler.ts](scheduler.ts) 处理状态转换和补位；[worker.ts](worker.ts) 接入现有 Worker；[backend.ts](backend.ts) 复用业务入口和业务库版本核对；[routes.ts](routes.ts) 对外提供统一读写入口。单机只选一个调度者，业务任务继续使用既有领取与租约。
- [scheduler.test.ts](scheduler.test.ts) 使用独立 SQLite 和合成业务检查状态、容量、接续与恢复；[postgres.test.ts](postgres.test.ts) 使用专用临时 PostgreSQL、HTTP、CLI 和业务事务核验来源。隔离集成使用合成模型结果与交付回执；生产模型耗时和真实飞书送达须凭实际批次记录确认。

## 工作台批处理扩展

清单新增 intake/extract。材料四类任务的 `project_id` 可省略，author/custom_step/deliver 仍必填。intake 使用 internal；extract 的 `extraction_lane` 为 api/internal，由材料预览按文件格式冻结，省略兼容为 api。调度 API 与 internal 使用各自容量，不占 Agent 槽。

材料可设置 `require_current_revision:true`，有期次时可固定 `expected_material_mode: original|aliases`。首次派发前复核，原请求已落库则优先恢复原任务。`author.skip_existing_success:true` 在工作流行锁内复核并复用当前有效出题成功尝试，适用于工作台普通批量出题；显式重出仍走既有入口。

界面只读预览后提交同 ID 同清单，断连先按原 ID 回读。监控 `/monitor?batch=<UUID>` 展示阶段、逐项状态、错误、任务 ID。停止续派不终止已运行任务。
