/**
 * 职责：初牛（Chuniu）主项目专属定制步骤唯一注册清单。
 * 主要公开入口：`CHUNIU_PROJECT_KEY`、`CHUNIU_CUSTOM_STEPS`、`registerChuniuCustomSteps(registry)`。
 * 隔离边界：所有实现均封装于 `projects/初牛/` 内部目录，仅服务 `project_key === "初牛"`，对豆包、Work、ALE 等其他项目零影响。
 */
import { defineProjectCustomSteps, type CustomStepRegistry } from '../../../server/custom-steps/registry';
import { runChuniuPreAuthoringLock } from './pre-authoring-lock';
import {
  buildChuniuRolloutRepairEvaluation,
  executeChuniuRolloutSubRun,
  planChuniuRolloutSubRuns,
} from './rollout-3models';
import { buildChuniuVerifyRepairEvaluation, executeChuniuVerifyGate } from './verify-gate';

export const CHUNIU_PROJECT_KEY = '初牛';

export const CHUNIU_CUSTOM_STEPS = defineProjectCustomSteps(CHUNIU_PROJECT_KEY, [
  {
    step_key: 'chuniu_pre_authoring_lock',
    name: '初牛出题前材料室与底座双副本锁定',
    description: '出题派发前强制校验 chuniu_verifier_lib.py 双副本指纹一致、材料非空，并锁定装配进 environment/model_visible_data_room/ 的精确文件名与二进制 SHA-256。',
    anchor: { ordinal: 4, placement: 'before', order: 1 },
    mode: 'inline_before_gate',
    lane: 'internal',
    runBeforeGate: runChuniuPreAuthoringLock,
  },
  {
    step_key: 'chuniu_harbor_verify_gate',
    name: 'Harbor 组装、防剧透审计与四类样本硬筛',
    description:
      '0 Agent 槽位秒级展开 Harbor 单题包并生成同源 rubrics.xlsx，审计部分分覆盖、防剧透宽表与键名括号，实跑正确（含排版变形）/部分正确/错误/空输出样本及可选 Oracle 解法，未通过时自动输出分级返修 JSON。',
    anchor: { ordinal: 4, placement: 'after', order: 1 },
    mode: 'queued_single',
    lane: 'internal',
    blocks_downstream_ordinal: 8,
    allow_explicit_pilot_skip: false,
    executeRun: executeChuniuVerifyGate,
    buildRepairEvaluation: buildChuniuVerifyRepairEvaluation,
  },
  {
    step_key: 'chuniu_l4_rollout_3models',
    name: '本机 Codex L4 多模型隔离实跑与难度标定',
    section_title: '项目专属 Harbor 校准、多模型事务实跑与返修诊断',
    description:
      '基于本机 Codex 内核级 distill_role 全盘禁读沙盒，每个模型固定占 1 个槽位；支持正式 L4 三模型 3 槽并发、双模型 2 槽抽测与单模型摸底，任一模型 > 60 分立即早停撤单，支持 0 成本秒级重评。',
    ui_presets: [
      {
        value: 'formal_3models',
        title: '正式 L4 本机 Codex 3+1 实跑（gpt-6.2-sol / gpt-6.3-astra medium / gpt-6-sol 作答 + gpt-5.6-sol 独立 Judge，均 ≤ 60 分）',
        default_parallel_slots: 3,
        total_units: 3,
      },
      {
        value: 'sample_2models',
        title: '双模型快速抽测（本机 Codex 2 槽并发）',
        default_parallel_slots: 2,
        total_units: 2,
      },
      {
        value: 'pilot_1model',
        title: '单模型快速摸底（本机 Codex 1 槽抽测）',
        default_parallel_slots: 1,
        total_units: 1,
      },
    ],
    anchor: { ordinal: 4, placement: 'after', order: 2 },
    mode: 'queued_subruns',
    lane: 'agent',
    max_parallel_subruns: 4,
    blocks_downstream_ordinal: 8,
    allow_explicit_pilot_skip: true,
    planSubRuns: planChuniuRolloutSubRuns,
    executeRun: executeChuniuRolloutSubRun,
    buildRepairEvaluation: buildChuniuRolloutRepairEvaluation,
  },
]);

export function registerChuniuCustomSteps(registry: CustomStepRegistry): () => void {
  return registry.registerProject(CHUNIU_PROJECT_KEY, CHUNIU_CUSTOM_STEPS);
}
