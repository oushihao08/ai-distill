/**
 * 职责：`ALE专家出题` 主项目在生命周期层的专属纯策略注册（身份识别、一包一题限制、出题指令对齐与标准交付包下载能力声明）。
 * 主要公开入口：`ALE_EXPERT_PROJECT_KEY`、`registerAleExpertSteps()`，由 `server/lifecycle/steps.ts` 显式装配。
 * 边界：纯同步内存策略，不调用模型、不访问数据库、不与 `ALE`（Harbor 容器供应商订单）混淆。
 */
import { basename } from 'node:path';
import { defaultAuthoringPlan } from '../default-authoring-plan';
import type { ProjectKeyRegistry } from '../project-registry';
import type { ProjectIdentity, StepRegistries } from '../step-types';

export const ALE_EXPERT_PROJECT_KEY = 'ALE专家出题';

function matchesAleExpert(project: ProjectIdentity): boolean {
  return (
    project.parent_name === ALE_EXPERT_PROJECT_KEY ||
    project.project_name === ALE_EXPERT_PROJECT_KEY ||
    project.project_name?.startsWith(`${ALE_EXPERT_PROJECT_KEY} - `) === true ||
    (project.parent_name ?? project.name?.split(' - ')[0]) === ALE_EXPERT_PROJECT_KEY ||
    (Boolean(project.workspace_path) && basename(project.workspace_path!) === ALE_EXPERT_PROJECT_KEY)
  );
}

export function registerAleExpertSteps(
  registry: StepRegistries,
  keys: ProjectKeyRegistry<ProjectIdentity>,
): void {
  keys.register(ALE_EXPERT_PROJECT_KEY, matchesAleExpert);

  registry.materialQuestion.register(ALE_EXPERT_PROJECT_KEY, ({ active }) =>
    active ? 'ALE专家出题每个材料包只能对应一道题，请在原题返修' : null,
  );

  registry.authoringPlan.register(ALE_EXPERT_PROJECT_KEY, ({ options, base }) => {
    const plan = defaultAuthoringPlan(options, base);
    return {
      ...plan,
      contract_prefix:
        '【ALE专家出题专属契约】完整阅读指定 Skill（含 references/01..03 与 assets/任务包输出契约与模版.md）。在 answer_approach 末尾必须完整嵌入 <<<ALE_EXPERT_PACKAGE_JSON ... ALE_EXPERT_PACKAGE_JSON>>>，覆盖 13 项平台表单字段、与输入文件 1:1 对齐的中立五要素 input_material_manifest、经 LibreOffice 重算缓存值且通过 skill/assets/office_lint.py --json 校验零公式报错的原生 .xlsx/.docx 二进制 reference_files（严禁无关 README 工作表与静态常数汇总格，清理 docProps 默认生成器标签），以及 >=20 条（推荐 24–28 条）原子、二元、互斥、8 字段齐全且总分精确等于 100 分的 rubric_items（result.json 顶层 rubric 与 rubric_items 必须逐条 1:1 同步 id 与 max_score）。\n',
      runner_instruction:
        'result.json 中的 answer_requirements 仅用于兼容工作台通用 JSON Schema，固定填 {"input_mode":"text","output_mode":"text","tools":[]}；严禁因此将题目降级为纯文字问答题。ALE 平台真实评测环境提供完整办公/专业软件与 Python 环境，题面必须要求被测模型在 output/ 下生成真实专业文件成果。',
      task_instruction:
        '题目须基于给定冻结材料设计多步专业软件实操与跨文书排雷任务：具体要求中 100% 明示交付文件名、工作表/章节结构及任意性计算口径（基准日、单位、舍入规则），但对卷内事实冲突、作废草稿或干扰凭证保持 0% 剧透；中文任务保持纯正中文职场表达，严禁中英混杂。',
    };
  });

  registry.archiveDownload.register(ALE_EXPERT_PROJECT_KEY, () => true);
}
