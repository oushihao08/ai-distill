/**
 * 职责：ALE 主项目专属定制步骤唯一注册清单。
 * 主要公开入口：`ALE_CUSTOM_STEPS`、`registerAleCustomSteps(registry)`。
 * 隔离边界：所有实现均封装于 `projects/ALE/` 内部目录，仅服务 `project_key === "ALE"`，不影响豆包、Work 等其他任何项目。
 */
import { defineProjectCustomSteps, type CustomStepRegistry } from '../../../server/custom-steps/registry';
import {
  buildAleCalibrationRepairEvaluation,
  executeAleCalibrationSubRun,
  planAleCalibrationSubRuns,
} from './calibrate-8plus1';
import { runAlePreAuthoringLock } from './pre-authoring-lock';
import { buildAleVerifyRepairEvaluation, executeAleVerifyGate } from './verify-gate';

export const ALE_PROJECT_KEY = 'ALE';

export const ALE_CUSTOM_STEPS = defineProjectCustomSteps(ALE_PROJECT_KEY, [
  {
    step_key: 'ale_pre_authoring_lock',
    name: 'ALE 出题前输入哈希锁定',
    description: '出题派发前自动校验材料非空并锁定挂载进 environment/input/ 的精确文件名与 SHA-256。',
    anchor: { ordinal: 4, placement: 'before', order: 1 },
    mode: 'inline_before_gate',
    lane: 'internal',
    runBeforeGate: runAlePreAuthoringLock,
  },
  {
    step_key: 'ale_verify_gate',
    name: 'ALE 题包构建与反例硬筛',
    description: '0 模型槽位秒级展开题包，校验门控分层并实跑参考基线、空提交与 9 类单因子错误反例，未通过时自动输出结构化返修评价 JSON。',
    anchor: { ordinal: 4, placement: 'after', order: 1 },
    mode: 'queued_single',
    lane: 'internal',
    blocks_downstream_ordinal: 8,
    allow_explicit_pilot_skip: false,
    executeRun: executeAleVerifyGate,
    buildRepairEvaluation: buildAleVerifyRepairEvaluation,
  },
  {
    step_key: 'ale_calibrate_8plus1',
    name: 'ALE 事务式难度标定与对照采集（默认 5+1 = 6 槽并发，支持 5 槽 / 3+1）',
    section_title: '项目专属质检、5+1 / 3+1 事务标定与返修诊断',
    description:
      '每个 Agent 子任务固定占 1 个并发槽位，默认 5+1 单波原子入队 6 个槽位并在全员屏障收齐后统一裁决；统一启用 Order v2 --network none 容器隔离执行与 server/agent/runAgent() 调度，超上限/超时熔断/必败时立即早停撤单并输出结构化返修评价 JSON。',
    ui_presets: [
      {
        value: 'formal_5plus1',
        title: '正式 5+1 标定（Order v2 默认：5x gpt-6.1-sol + 1x gpt-5.6-sol = 6 槽并发，过 1–3/5 + 对照）',
        default_parallel_slots: 6,
        total_units: 6,
      },
      {
        value: 'formal_5',
        title: '正式 5 路纯标定（Order v2 标准：5x gpt-6.1-sol xhigh = 5 槽并发，过 1–3/5）',
        default_parallel_slots: 5,
        total_units: 5,
      },
      {
        value: 'sample_3plus1',
        title: '快速 3+1 抽测（3 标定 + 1 对照 = 4 槽并发，过 1–2/3 + 对照）',
        default_parallel_slots: 4,
        total_units: 4,
      },
      {
        value: 'sample_3',
        title: '3 轮快速抽测（3 槽并发，通过 1–2 次达标）',
        default_parallel_slots: 3,
        total_units: 3,
      },
    ],
    anchor: { ordinal: 4, placement: 'after', order: 2 },
    mode: 'queued_subruns',
    lane: 'agent',
    max_parallel_subruns: 12,
    blocks_downstream_ordinal: 8,
    allow_explicit_pilot_skip: true,
    planSubRuns: planAleCalibrationSubRuns,
    executeRun: executeAleCalibrationSubRun,
    buildRepairEvaluation: buildAleCalibrationRepairEvaluation,
  },
]);

export function registerAleCustomSteps(registry: CustomStepRegistry): () => void {
  return registry.registerProject(ALE_PROJECT_KEY, ALE_CUSTOM_STEPS);
}
