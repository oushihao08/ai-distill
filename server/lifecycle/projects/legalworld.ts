/**
 * 职责：`LegalWorld` 主项目在生命周期层的专属纯策略注册（身份识别、出题契约与工具要求覆写、
 * `reference_files` Schema 挂载、版本绑定、沙盒前置确定性检查脚本挂载，以及标准任务包下载能力声明）。
 * 主要公开入口：`LEGALWORLD_PROJECT_KEY`、`registerLegalWorldSteps()`，由 `server/lifecycle/steps.ts` 显式装配。
 * 边界：纯同步内存策略，不调用模型、不访问数据库、不编写内容语义审查规则。
 */
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { referenceFilesSchema } from '../../../shared/reference-files';
import { canonicalJson } from '../../../shared/workflow-config';
import { defaultAuthoringPlan } from '../default-authoring-plan';
import type { ProjectKeyRegistry } from '../project-registry';
import type { ProjectIdentity, StepRegistries } from '../step-types';

export const LEGALWORLD_PROJECT_KEY = 'LegalWorld';

function isLegalWorldLabel(raw?: string | null): boolean {
  return (
    raw === LEGALWORLD_PROJECT_KEY ||
    raw?.startsWith(`${LEGALWORLD_PROJECT_KEY} - `) === true ||
    raw?.startsWith(`${LEGALWORLD_PROJECT_KEY}-`) === true
  );
}

function matchesLegalWorld(project: ProjectIdentity): boolean {
  const prefix = project.parent_name ?? project.name?.split(' - ')[0];
  return (
    isLegalWorldLabel(project.parent_name) ||
    isLegalWorldLabel(project.project_name) ||
    isLegalWorldLabel(project.name) ||
    isLegalWorldLabel(prefix) ||
    (Boolean(project.workspace_path) && basename(project.workspace_path!) === LEGALWORLD_PROJECT_KEY)
  );
}

export function registerLegalWorldSteps(
  registry: StepRegistries,
  keys: ProjectKeyRegistry<ProjectIdentity>,
): void {
  keys.register(LEGALWORLD_PROJECT_KEY, matchesLegalWorld);

  // 避免材料整理摘要预选争点或压缩多时点长程工作流立意。
  registry.includePreparationAdvice.register(LEGALWORLD_PROJECT_KEY, () => false);

  registry.authoringPlan.register(LEGALWORLD_PROJECT_KEY, ({ options, base }) => {
    const plan = defaultAuthoringPlan(options, base);
    const schema = structuredClone(base) as Record<string, any>;
    if (schema.properties && typeof schema.properties === 'object') {
      schema.properties.reference_files = referenceFilesSchema;
      if (Array.isArray(schema.required) && !schema.required.includes('reference_files')) {
        schema.required.push('reference_files');
      }
    }
    return {
      ...plan,
      schema,
      project_check_entrypoint: fileURLToPath(
        new URL('../../../projects/LegalWorld/scripts/check-author-draft.ts', import.meta.url),
      ),
      contract_prefix: [
        '【LegalWorld 专属契约】完整执行 projects/LegalWorld/skill/SKILL.md 的三层正交出题流程（Stage 1 探底与层二方向反思 → Stage 2 7 组件建构 → Stage 3 层三独立质检一次直改）。',
        '必须输出完整顶层 result.json 字段（含必填 header、task_name、task_type、question、rubric、answer_approach、reference_answer、reference_files、attachment_ids、answer_requirements），并在 answer_approach 末尾完整嵌附 <<<LEGALWORLD_PACKAGE_JSON ... LEGALWORLD_PACKAGE_JSON>>>（schema_version: "legalworld_litigation.v1"）。',
        '严格区分不可编造的核心案件事实与允许基于原卷派生的仿真环境件（confuser/ambient/templates 与 tools[].mock_fixtures）；workspace_files 大件优先用 attachment_index（1 起）引用冻结材料，.xlsx 须提供结构化 xlsx_sheets（严禁纯文本充当假 Office 文件）；reference_files 须至少声明 1 份核心专家交付实件（建议含跨时点活公式 .xlsx 工作簿，DOCX 仅填 {name, pdf, paragraphs} 整数段号数组禁填 content，XLSX 仅填 {name, pdf, sheets}，且与 deliverables_summary 文件名后缀一致）。',
        '混合事件机制须优先按真实场景使用 external_disruption（突发补正/异动通知）与 decision_branch（策略分岔反馈）；涉算账/利息/天数复算或法院提交/截止期管理的案件，自然配置 python_spreadsheet、court_portal_simulator、calendar_task_manager（涉受控证据配 secure_evidence_viewer），并为启用工具补齐结构化 mock_fixtures。',
        '顶层 rubric 与内层 rubrics.items 的 id 与 max_score 逐条对齐且总和严格等于 100；rubrics.dimensions 必须逐字使用 7 个官方规范全称（指令遵循与任务理解、法律专业性与交付物内容质量、证据分析与跨文件一致性、长期记忆与状态管理、主动规划与交互、工具使用与 Sandbox 执行、文书规范、可读性与可追溯性——严禁截断拆分“工具使用与 Sandbox 执行”或丢维），权重总和严格等于 100；rubrics.critical_failures 须显式声明 scoring_policy（zero_total / cap / flag_only）；evaluation_manifest 必须包含 persistent_memory、full_history_baseline 两种实验条件与全部 7 项官方指标。',
      ].join('\n') + '\n',
      runner_instruction:
        '按 delivery.json 的 project_check_command 参数数组原样执行确定性外壳自检（0 报错后再结束）。顶层 answer_requirements 固定填 {"input_mode":"text","output_mode":"text","tools":[]} 以兼容工作台通用 Schema；真实 3 层 8 类工具规格、权限、失败条件与结构化 mock_fixtures 必须完整写入 LEGALWORLD_PACKAGE_JSON.tools。',
      task_instruction:
        '本题评测中国法诉讼多时点持续工作流（Legal World + Vibrant Workspace + Tool Runtime），允许并要求被测 Agent 在虚拟时间轴上跨时点使用声明的检索/沟通/法律研究/模拟法院门户/Python表格/文档编辑/日程待办/权限证据查看器等工具，持续原地修订工作区文件（如 claim_matrix.xlsx）。严格保持 Agent 可见面（instructions/day_XX.md、workspace/、tools.public_interface）与隐藏组件（blueprint、events、checkpoints、reference、rubrics、evaluation、tools.hidden_rules）物理隔离，零剧透、零后见信息倒灌早期时点。',
    };
  });

  registry.authoringVersion.register(LEGALWORLD_PROJECT_KEY, ({ draft }) => {
    if (draft.reference_files === undefined) return {};
    return JSON.parse(
      canonicalJson({
        reference_answer: draft.reference_answer,
        reference_files: draft.reference_files,
        answer_approach: draft.answer_approach,
      }),
    );
  });

  registry.archiveDownload.register(LEGALWORLD_PROJECT_KEY, () => true);
}
