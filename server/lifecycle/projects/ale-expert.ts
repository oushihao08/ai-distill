/**
 * 职责：`ALE专家出题` 主项目在生命周期层的专属纯策略注册（身份识别、一包一题限制、出题指令对齐与标准交付包下载能力声明）。
 * 主要公开入口：`ALE_EXPERT_PROJECT_KEY`、`registerAleExpertSteps()`，由 `server/lifecycle/steps.ts` 显式装配。
 * 边界：纯同步内存策略，不调用模型、不访问数据库、不与 `ALE`（Harbor 容器供应商订单）混淆。
 */
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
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

  // 先由材料层确定获准文书，作者再从原卷和委托独立立意。整理建议会预选争点与交付物。
  registry.includePreparationAdvice.register(ALE_EXPERT_PROJECT_KEY, () => false);

  registry.authoringPlan.register(ALE_EXPERT_PROJECT_KEY, ({ options, base }) => {
    const plan = defaultAuthoringPlan(options, base);
    return {
      ...plan,
      project_check_entrypoint: fileURLToPath(new URL('../../../projects/ALE专家出题/scripts/check-author-draft.ts', import.meta.url)),
      contract_prefix: [
        '【ALE专家出题专属契约】完整阅读当前挂载的行业 Skill 及其引用的核验与输出契约。',
        '法律题从公开交办、原卷与适用规则先推导可验收条件和合理分支，再制作内部候选稿。按实际用途分件，只有动态核算需要时才设工作簿。核查能改变建议的反例及其在文书、计算和评分的传导。自动候选稿不得作为专家亲自制作的证明。',
        '其他垂类按各行业 Skill 制作多份原生成品，包括活公式核算工作簿、正式文书或报告和必要的领域数据或工程文件。纯扁平数据矩阵不存为零公式工作簿。',
        '在 answer_approach 末尾完整嵌入 <<<ALE_EXPERT_PACKAGE_JSON ... ALE_EXPERT_PACKAGE_JSON>>>。按官方方向目录和实际环境填写本地 13 项字段（任务名称 8–15 字），输入清单 input_material_manifest 与锁定文件一一对应，保持中立。reference_files 必须包含完整二进制成果。用 office_lint.py 核验办公文件，工作簿须有真实公式、有效缓存、零公式错误，移除无关说明表。',
        'rubric_items 至少 20 条，官方推荐 25 条以上，法律题按独立判断覆盖需求定项，其他垂类沿用 28–45 条的项目指导范围并按对应 Skill 细化。单事实、二元、互斥、八字段齐全，数字或替代不适用时分别填“不涉及”或“无”。总分精确 100，顶层 rubric 的 id、max_score 与内层逐条同步。',
      ].join('\n') + '\n',
      runner_instruction:
        '按 delivery.json 的 project_check_command 参数数组原样执行，核对 result.json 封装和分值。answer_requirements 固定填 {"input_mode":"text","output_mode":"text","tools":[]} 以兼容通用 Schema。作答仍须生成真实专业文件，本地 output/ 路径由执行说明注入，法律交办正文直接使用文件名。',
      task_instruction:
        '依据冻结材料设计多步专业实操。任务说明和具体要求写明交付对象、文件名、必要结构、保密范围、适用时点、单位精度、舍入规则及无法从材料独立推知的必要约定。不能仅在评分或标答中新增硬条件。给足离线作答依据，保留由作答者识别的证据冲突、适用规则与计算结果。私有表名、异常位置、改参试值不提示。按功能验收等价成果，按单一根因避免重复扣分。使用任务语种的规范专业表达，保留必要的专业符号和标准编号。',
    };
  });

  registry.archiveDownload.register(ALE_EXPERT_PROJECT_KEY, () => true);
}
