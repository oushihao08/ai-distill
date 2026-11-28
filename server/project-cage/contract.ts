/**
 * 职责：定义多项目笼子隔离架构（Project Cage）的轻量基础约束契约与工厂类。
 * 设计原则（能力与灵活优先，仅做边界基础约束）：
 * 1. 项目内部完全自由：出题结构、沙盒容器（Docker/CLI）、判分语言（Python/R/GLPK）、标定拓扑（5+1 / 3+1 / 4模型）均封装在 `projects/<ProjectKey>/` 笼子内自主决定，公共底座绝不干预。
 * 2. 只约束三个对公插座：
 *    - 插座 A（Skill）：同时支持单目录 `skill/SKILL.md` 与多垂类目录 `skills/<垂类>/SKILL.md`，可通过 `skill_path` 参数动态切换；
 *    - 插座 B（材料与多槽跑测）：出题同时支持数据库材料包（`library_v1`）与指定本地路径（`source_dir`）；多子任务固定遵守 `1 Agent = 1 槽位`；
 *    - 插座 C（统一交付出口）：项目 `scripts/delivery.ts` 落盘标准回执 `delivery-package.json` 后，自动接入全局唯一下载路由 `/api/workflows/:id/delivery-package` 与工作台按钮，无需修改任何公共路由或前端代码。
 */
import type { CustomStepDefinition } from '../custom-steps/contract';
import { defineProjectCustomSteps, type CustomStepRegistry } from '../custom-steps/registry';

export type ProjectSkillLayout = 'single' | 'multi_vertical' | 'hybrid';
export type ProjectMaterialSourceKind = 'library_package' | 'direct_path';

/** 标准单题归档交付包回执文件名称（写入 `assets/out/附件库/<主项目>/<期数>/<题目>/delivery-package.json`）。 */
export const DELIVERY_PACKAGE_MANIFEST_FILENAME = 'delivery-package.json';

export interface StandardDeliveryPackageManifest {
  schema_version: 'ai_distill.delivery_package.v1';
  workflow_id: string;
  source_digest: string;
  question_version?: string;
  rubric_version?: string;
  /** 下载时呈现给用户或 CLI 的文件名（如 `delivery_ALE-001.zip`）。 */
  filename: string;
  /** 相对于本题归档目录的安全相对路径（禁止 `..` 与绝对路径）。 */
  artifact_relative_path: string;
  sha256: string;
  size_bytes: number;
  content_type?: string;
  /** 工作台按钮文案（如 `下载标准交付包 ZIP`）。 */
  download_label?: string;
  /** 可选交付等级标识（如 `L3` / `L4` / `OrderV2`）。 */
  effective_tier?: string;
  /** 允许各项目自由挂载任意扩展元数据，不做字段限制。 */
  metadata?: Record<string, unknown>;
  generated_at: string;
}

export interface ProjectCageSpec {
  /** 主项目唯一标识（对应 `projects/<project_key>/` 目录名及数据库 `parent_name`）。 */
  project_key: string;
  /** 项目简述（供 Agent 与维护者快速识别业务形态）。 */
  summary?: string;
  /** Skill 组织形态：单 `skill/`、多垂类 `skills/*` 或两者并存 `hybrid`（默认 `hybrid`）。 */
  skill_layout?: ProjectSkillLayout;
  /** 允许的出题材料输入方式（默认同时开启数据库材料包与本地指定路径）。 */
  supported_material_inputs?: ReadonlyArray<ProjectMaterialSourceKind>;
  /** 可选项目专属定制步骤列表（自动注入 `project_key`）。 */
  custom_steps?: ReadonlyArray<Omit<CustomStepDefinition, 'project_key'>>;
  /** 交付出口配置（仅声明界面展示与基础回执约定，不限制 `scripts/delivery.ts` 内部打包逻辑）。 */
  delivery?: {
    download_label?: string;
    supports_feishu_sync?: boolean;
  };
}

/**
 * 轻量项目笼子封装类：提供统一的定制步骤构建与注册入口，同时保留最大灵活性。
 * 既有项目直接用 `defineProjectCustomSteps` 同样 100% 兼容，不强制迁移。
 */
export class ProjectCage {
  readonly projectKey: string;
  readonly skillLayout: ProjectSkillLayout;
  readonly supportedMaterialInputs: ReadonlyArray<ProjectMaterialSourceKind>;
  readonly customSteps: CustomStepDefinition[];
  readonly deliveryDownloadLabel: string;
  readonly supportsFeishuSync: boolean;

  constructor(readonly spec: ProjectCageSpec) {
    const cleanKey = spec.project_key.trim();
    if (!cleanKey || cleanKey === '.' || cleanKey === '..' || /[/\\\x00-\x1f]/.test(cleanKey)) {
      throw new Error('ProjectCage project_key 无效（禁止斜杠、.. 或控制字符）');
    }
    this.projectKey = cleanKey;
    this.skillLayout = spec.skill_layout ?? 'hybrid';
    this.supportedMaterialInputs = spec.supported_material_inputs ?? ['library_package', 'direct_path'];
    this.customSteps = spec.custom_steps?.length ? defineProjectCustomSteps(cleanKey, spec.custom_steps) : [];
    this.deliveryDownloadLabel = spec.delivery?.download_label?.trim() || '下载标准交付包 ZIP';
    this.supportsFeishuSync = Boolean(spec.delivery?.supports_feishu_sync);
  }

  /** 将本项目笼子内的定制步骤挂载到全局注册表（无定制步骤时为空操作）。 */
  registerCustomSteps(registry: CustomStepRegistry): () => void {
    if (!this.customSteps.length) return () => {};
    return registry.registerProject(this.projectKey, this.customSteps);
  }
}

export function defineProjectCage(spec: ProjectCageSpec): ProjectCage {
  return new ProjectCage(spec);
}
