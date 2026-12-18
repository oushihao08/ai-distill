<!-- 文件职责：说明通用项目定制步骤隔离插槽（Custom Steps）的契约、沙盒隔离、队列调度与跨项目零干扰边界。 -->
# 项目定制步骤底座（`server/custom-steps`）

面向后端维护者。本目录只提供**与具体项目无关的定制步骤注册表、沙盒目录守卫、单槽位子运行编排器、下游门控与 HTTP 路由**；任何项目独有的质检、反例或难度标定业务代码必须放在各自项目的 `projects/<Project>/custom-steps/` 目录内，禁止写在本目录。

## 文件与职责

`computeAuthoringSourceDigest` 由定制步骤、归档和交付包下载共用。题目带 `reference_files` 时绑定标答文本和文件结构，旧题沿用原摘要。摘要参与版本对账，文件数据仅供私有交付。

| 文件 | 主要公开入口与职责 |
| --- | --- |
| `contract.ts` | 纯类型与常量契约：`CustomStepDefinition`、`CustomStepPresetOption`、`SubRunDecision`、`WorkflowCustomStepView`、`MAX_ALLOWED_PARALLEL_SUBRUNS = 12` |
| `registry.ts` | `CustomStepRegistry`、`defineProjectCustomSteps()`：校验步骤锚点、顺序冲突与并发上限；对未注册项目 `O(1)` 内存返回空列表 |
| `jobs.ts` | `prepareCagedDirectories()`（`realpath` 逃逸拦截）、`runBeforeAnchorGates()`、`invalidateDownstreamCustomSteps()`、`assertBeforePublishCustomStepsReady()`、`listWorkflowCustomSteps()`、`enqueueCustomStep()`、`cancelCustomStep()`、`runNextCustomStep()` |
| `routes.ts` | `registerCustomStepRoutes()`：挂载 `/api/projects/:id/custom-steps`（项目级定制步骤元数据与预设发现）及 `/api/workflows/:id/custom-steps`（查询、触发、结构化 JSON 返修评价保存与取消）接口 |
| `index.ts` | 唯一显式装配入口：将各项目 `projects/<Project>/custom-steps` 注册进 `customStepRegistry` |

## 隔离与安全边界

1. **老项目 100% 零干扰**：`ai_distill.steps`（`ordinal 1..10`）与 `step_attempts` 保持原样不变；定制步骤独立持久化于可选迁移 `065_project_custom_steps.sql` 创建的 `ai_distill.custom_step_runs`。未注册定制步骤的项目（如 `豆包高经济价值`、`Work法律全场景`）在出题、查询和归档时均在内存层短路返回，零额外 SQL 查询、零摘要变化、前端组件零渲染。
2. **文件沙盒关笼**：每次运行仅向处理器注入经 `realpath` 核验的 `.storage/<workflow_id>/custom-steps/<project_key>/<step_key>/<run_id>/` 目录。
3. **1 Agent = 1 槽位与单波全量原子入队（严禁拆波串行）**：多路标定/模型面板步骤（`mode: 'queued_subruns'`，可由 [`server/run-group/`](../run-group/README.md) 声明式构建）拆分为每次仅占 1 个并发槽位的独立子任务（如 ALE `formal_5` = **5 槽单波齐发**、`sample_3` = **3 槽单波齐发**、ALE专家出题日常 `pilot_platform_2slots` 为深审后单模盲答，正式 `formal_platform_3slots` 为深审后双模齐发、初牛 `formal_3models` = **3 槽单波齐发**，最高 12 槽），经 `registerLocalGroupJobs()` 整组一次原子入队并由 `AgentConcurrencyGate` 严格按单槽消费；**严禁人为将 `max_parallel_subruns` 设得小于预设总槽位拆成多波等待**。触发早停时自动取消组内其余排队/在途子任务；`regrade_only=true` 保留原始完成轨迹并仅秒级重跑判分器。前端 `WorkflowCustomSteps.vue` 直接读取步骤声明的 `section_title` 与 `ui_presets` 动态渲染，不写项目硬编码分支。
