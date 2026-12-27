/**
 * 职责：ALE 专家出题（`ALE专家出题`）主项目专属定制步骤唯一注册清单。
 * 主要公开入口：`ALE_EXPERT_PROJECT_KEY`、`ALE_EXPERT_CUSTOM_STEPS`、`registerAleExpertCustomSteps(registry)`。
 * 隔离边界：所有实现均收拢在 `projects/ALE专家出题/` 内部，仅匹配 `project_key === "ALE专家出题"`，与其他任何主项目 100% 物理隔离。
 */
import { defineProjectCustomSteps, type CustomStepRegistry } from '../../../server/custom-steps/registry';
import { ALE_EXPERT_PROJECT_KEY } from '../scripts/contracts';
import {
  buildAleExpertPackageGateRepairEvaluation,
  executeAleExpertPackageGate,
} from './package-gate';
import {
  buildAleExpertEvalRepairEvaluation,
  executeAleExpertEvalSubRun,
  planAleExpertEvalSubRuns,
} from './platform-eval';
import { aleExpertLockedMaterialProjection, runAleExpertPreAuthoringLock } from './pre-authoring-lock';

export { ALE_EXPERT_PROJECT_KEY };

export const ALE_EXPERT_CUSTOM_STEPS = defineProjectCustomSteps(ALE_EXPERT_PROJECT_KEY, [
  {
    step_key: 'ale_expert_pre_authoring_lock',
    name: 'ALE专家出题 输入材料哈希与工具同源锁定',
    description:
      '出题前校验 skill/assets/office_lint.py 与公共核心一致，并锁定挂载进 输入材料/ 的精确文书名与二进制 SHA-256。',
    anchor: { ordinal: 4, placement: 'before', order: 1 },
    mode: 'inline_before_gate',
    lane: 'internal',
    lockedMaterialProjection: aleExpertLockedMaterialProjection,
    runBeforeGate: runAleExpertPreAuthoringLock,
  },
  {
    step_key: 'ale_expert_package_gate',
    name: 'ALE专家出题 13字段、20+二元100分与Office零错门禁',
    description:
      '0 Agent 槽位秒级展开标准提交包，核验 13 项平台字段、>=20 项 8 字段算术和 100 分、输入材料说明 1:1 对齐、输入材料.zip 完整性、二进制 SHA-256 互斥及 office_lint.py 零公式报错。',
    anchor: { ordinal: 4, placement: 'after', order: 1 },
    mode: 'queued_single',
    lane: 'internal',
    blocks_downstream_ordinal: 8,
    allow_explicit_pilot_skip: false,
    executeRun: executeAleExpertPackageGate,
    buildRepairEvaluation: buildAleExpertPackageGateRepairEvaluation,
  },
  {
    step_key: 'ale_expert_platform_eval',
    name: 'ALE专家出题 可选本地预演（默认关闭红黄牌，直跑盲测）',
    section_title: '可选预演：盲测（默认关闭红黄牌深审）',
    description:
      '默认关闭阶段一红黄牌深审与参考 100 分门禁，直接运行盲测（pilot_platform_2slots 单模盲答 gpt-6.1-sol / medium，formal_platform_3slots 双模并发 agy:gemini-4-neon / agy:gemini-4-hydrogen）。仅在显式传 enable_stage1_review:true 或选用 stage1_review_only / formal_platform_redteam_5slots 时启用红黄牌。',
    ui_presets: [
      {
        value: 'pilot_platform_2slots',
        title: '日常摸底 1 槽（默认关闭红黄牌，直接单模盲答 gpt-6.1-sol / medium）',
        default_parallel_slots: 1,
        total_units: 1,
      },
      {
        value: 'formal_platform_3slots',
        title: '双异构盲测 2 槽（默认关闭红黄牌，并发 agy:gemini-4-neon / agy:gemini-4-hydrogen）',
        default_parallel_slots: 2,
        total_units: 2,
      },
      {
        value: 'stage1_review_only',
        title: '显式红黄牌深审 1 槽（仅 Stage1 红黄牌深审 + 参考 100/100，无盲测）',
        default_parallel_slots: 1,
        total_units: 1,
      },
      {
        value: 'formal_platform_redteam_5slots',
        title: '显式加强版三路红队 5 槽（Wave1 三路并行红队 + Wave2 双异构盲测）',
        default_parallel_slots: 5,
        total_units: 5,
      },
    ],
    anchor: { ordinal: 4, placement: 'after', order: 2 },
    mode: 'queued_subruns',
    lane: 'agent',
    max_parallel_subruns: 2,
    allow_explicit_pilot_skip: true,
    planSubRuns: planAleExpertEvalSubRuns,
    executeRun: executeAleExpertEvalSubRun,
    buildRepairEvaluation: buildAleExpertEvalRepairEvaluation,
  },
]);

export function registerAleExpertCustomSteps(registry: CustomStepRegistry): () => void {
  return registry.registerProject(ALE_EXPERT_PROJECT_KEY, ALE_EXPERT_CUSTOM_STEPS);
}
