/**
 * 职责：`ALE专家出题` 主项目在生命周期层的专属纯策略注册（身份识别、一包一题限制、出题指令对齐与标准交付包下载能力声明）。
 * 主要公开入口：`ALE_EXPERT_PROJECT_KEY`、`registerAleExpertSteps()`，由 `server/lifecycle/steps.ts` 显式装配。
 * 边界：纯同步内存策略，不调用模型、不访问数据库、不与 `ALE`（Harbor 容器供应商订单）混淆。
 */
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refineAleExpertDraftBeforeSeal } from '../../../projects/ALE专家出题/scripts/pre-seal-refiner';
import { defaultAuthoringPlan } from '../default-authoring-plan';
import type { ProjectKeyRegistry } from '../project-registry';
import type { ProjectIdentity, StepRegistries } from '../step-types';

export const ALE_EXPERT_PROJECT_KEY = 'ALE专家出题';

function isAleExpertLabel(raw?: string | null): boolean {
  return (
    raw === ALE_EXPERT_PROJECT_KEY ||
    raw?.startsWith(`${ALE_EXPERT_PROJECT_KEY} - `) === true ||
    raw?.startsWith(`${ALE_EXPERT_PROJECT_KEY}-`) === true
  );
}

function matchesAleExpert(project: ProjectIdentity): boolean {
  const prefix = project.parent_name ?? project.name?.split(' - ')[0];
  return (
    isAleExpertLabel(project.parent_name) ||
    isAleExpertLabel(project.project_name) ||
    isAleExpertLabel(project.name) ||
    isAleExpertLabel(prefix) ||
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
      project_check_entrypoint: fileURLToPath(new URL('../../../projects/ALE专家出题/scripts/check-author-draft.ts', import.meta.url)),
      post_draft_refine: (ctx) => refineAleExpertDraftBeforeSeal(ctx),
      contract_prefix:
        '【ALE专家出题专属契约】完整阅读当前挂载的行业专属 Skill（如 skills/legal/、skills/life_health/ 或 skills/manufacturing/ 下的 SKILL.md、references/00..04 与 assets/任务包输出契约与模版.md）。按真实业务/临床/工程接收主体与子方向异构拓扑制作多份独立原生成品（全量活公式 .xlsx 核算工作簿 + 正式 .docx 文书/报告 + 必要领域原生数据/工程文件如 .csv/.tsv/.vcf/.bed/.pdb/.step/.lp/.py，统一输出至 output/ 且纯扁平数据矩阵不存为 0 公式 .xlsx），在 answer_approach 末尾必须完整嵌入 <<<ALE_EXPERT_PACKAGE_JSON ... ALE_EXPERT_PACKAGE_JSON>>>，覆盖精确命中官方 15×88 目录与本机真实复现环境的 13 项平台表单字段（05 任务名称凝练 8–15 字）、与输入文件 1:1 对齐的中立五要素 input_material_manifest、经 python3 -B <skill_dir>/assets/office_lint.py --write-cache --scrub-docprops --json 写实公式 <v> 缓存并擦除生成器标签且零公式报错的二进制 reference_files（严禁无关 README 工作表、严禁静态常数差额格），以及 24–28 条（底线 >=20 条）单事实原子、二元、互斥、8 字段齐全（第 6/7 字段不涉数值或确无替代时精确填中文“不涉及”/“无”，严禁填 N/A）且总分精确等于 100 分的 rubric_items（result.json 顶层 rubric 与 rubric_items 必须逐条 1:1 同步 id 与 max_score）。\n',
      runner_instruction:
        '按本次交付说明 delivery.json 中的 project_check_command 参数数组原样执行，脚本核对与该次交付绑定的 result.json 的封装字段、题包细则和顶层分值。result.json 中的 answer_requirements 仅用于兼容工作台通用 JSON Schema，固定填 {"input_mode":"text","output_mode":"text","tools":[]}；严禁因此将题目降级为纯文字问答题。ALE 平台真实评测环境提供完整办公/专业软件与 Python 环境，题面必须要求被测模型在 output/ 下生成真实专业文件成果。',
      task_instruction:
        '题目须基于给定冻结材料设计多步专业软件实操与跨文件数据排雷任务：具体要求中 100% 明示 output/ 下必交中性文件名、自洽内外保密边界、公开计算约定/商业计费假设（基准时点、多流派公式选型、差额/比值方向、单位与舍入规则）及离线无法推知的查表参数，但严守公开题面四不泄底边界——不罗列内部工作簿多张 Sheet 固定蓝图（评分按功能内容兼容自主分表）、不把 --perturb 动态改参测试输入值写入公开题面（测试值仅入私有 rubric_items）、不点破卷内事实冲突/查询批次数/异常年度/同页子文书坐标、不喂给本应由作答者判定的具体法条救济专条；中文任务保持纯正中文专业表达（允许法定标准编号、国际医学/科学/工程符号与计量单位，严禁混杂 Pass/Fail、null、N/A、vs 等普通英文散词）。',
    };
  });

  registry.archiveDownload.register(ALE_EXPERT_PROJECT_KEY, () => true);
}
