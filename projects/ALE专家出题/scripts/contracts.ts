/**
 * 职责：ALE 专家出题（`ALE专家出题`）项目笼的数据契约、15×88 官方领域目录、确定性外壳校验器、公开输入指纹计算器及单源同源渲染器。
 * 主要公开入口：
 * - `ALE_EXPERT_DOMAIN_CATALOG` & `ALE_EXPERT_L2_PERSONA_CATALOG`：100% 逐字对齐官方指南 §1.2.2–1.2.3 全部 15 个一级领域与 88 个二级子方向（「子方向」列 + 「职业画像」列）。
 * - `extractAleExpertPackage()` / `resolveAleExpertTaskIdFromDraft()`：从出题草稿提取 `<<<ALE_EXPERT_PACKAGE_JSON>>>` 并归一化安全 `task_id`。
 * - `validateAleExpertPackageShell()`：100% 确定性结构与算术外壳校验（13 项必填字段非空、官方一级领域+二级代码+二级子方向名精确命中、`>=20` 项 8 字段非空、分值精确加总 `100`、安全相对路径），零启发式语义/字数/词频拦截。
 * - `computePublicInputDigest()`：计算盲测模型可见全部公开输入（完整公开 `instruction.md` + 《输入材料说明.txt》 + 输入材料 SHA-256 + 原始项目文件 SHA-256）的唯一摘要，驱动 `blind-cache` 安全复用。
 * - `computeSettlementBand()`：按指南 §2.6 五档结算区间计算分档标签。
 * - `renderInputMaterialReadmeTxt()` / `renderHowToVerifySuccessMd()` / `buildRubricChecklistXlsx()` / `renderPlatformFieldCardMd()` / `renderPublicSolverInstructionMd()`：单源同源渲染器。
 * 边界：纯内存确定性转换与校验，不调用模型，不读写业务数据库。
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import { extractDelimitedPackageJson } from '../../../server/project-cage/staged-lifecycle';
import { canonicalJson } from '../../../shared/workflow-config';

export const ALE_EXPERT_PROJECT_KEY = 'ALE专家出题';
export const ALE_EXPERT_PACKAGE_TAG = 'ALE_EXPERT_PACKAGE_JSON';

export const ALE_EXPERT_FORBIDDEN_FILENAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  '__MACOSX',
]);

export const ALE_EXPERT_SOFTWARE_LICENSE_ENUM = [
  '免费/开源',
  '商业软件',
  '内部/专有软件',
] as const;

export const ALE_EXPERT_OS_ENUM = [
  'Windows',
  'Linux',
  'MacOS',
] as const;

export type AleExpertSoftwareLicense = (typeof ALE_EXPERT_SOFTWARE_LICENSE_ENUM)[number];
export type AleExpertOs = (typeof ALE_EXPERT_OS_ENUM)[number];
export type AleExpertSettlementBand =
  | '0-40'
  | '40-50'
  | '50-60'
  | '60-70'
  | '70-80'
  | '>=80_rejected';

export function computeSettlementBand(meanScore: number): AleExpertSettlementBand {
  if (meanScore >= 80) return '>=80_rejected';
  if (meanScore >= 70) return '70-80';
  if (meanScore >= 60) return '60-70';
  if (meanScore >= 50) return '50-60';
  if (meanScore >= 40) return '40-50';
  return '0-40';
}

/**
 * 官方指南 §1.2.2 一级领域名称 × §1.2.3「子方向」列原文精确映射表
 * （6+8+7+7+6+6+5+5+5+5+6+6+6+5+5 = 88 个二级子方向）
 */
export const ALE_EXPERT_DOMAIN_CATALOG: Record<string, Readonly<Record<string, string>>> = {
  法律: {
    'LEG-01': '诉讼支持与电子取证',
    'LEG-02': '诉讼支持与电子取证',
    'LEG-03': '法律研究与合规',
    'LEG-04': '法律研究与合规',
    'LEG-05': '合同与交易',
    'LEG-06': '知识产权',
  },
  金融: {
    'FIN-01': '证券研究与财务分析',
    'FIN-02': '企业财务与经营分析',
    'FIN-03': '量化与交易',
    'FIN-04': '衍生品与金融工程',
    'FIN-05': '风险与精算',
    'FIN-06': '信用与市场风险',
    'FIN-07': '会计审计与税务',
    'FIN-08': '合规与反洗钱',
  },
  OpenRSI: {
    'RSI-01': 'AI4AI 训练轨迹与监督微调',
    'RSI-02': '基于执行反馈的强化学习',
    'RSI-03': '多轮代码搜索与经验复用',
    'RSI-04': '自动化科研判断',
    'RSI-05': '真实研发任务构建',
    'RSI-06': '模型评测与结果归因',
    'RSI-07': '沙箱执行与算力调度',
  },
  Health: {
    'HEA-01': '医学影像与诊断',
    'HEA-02': '病理与数字切片',
    'HEA-03': '医学物理与放疗',
    'HEA-04': '临床统计与临床研究',
    'HEA-05': '临床数据管理',
    'HEA-06': '公共卫生与流行病学',
    'HEA-07': '医疗运营与信息',
  },
  Biology: {
    'BIO-01': '基因组与序列分析',
    'BIO-02': '临床遗传与变异解读',
    'BIO-03': '细胞与影像生物学',
    'BIO-04': '分子与结构生物学',
    'BIO-05': '微生物与宏基因组',
    'BIO-06': '分子生物学实验',
  },
  Chemistry: {
    'CHE-01': '计算与量子化学',
    'CHE-02': '药物化学与化学信息学',
    'CHE-03': '分析化学',
    'CHE-04': '有机与合成化学',
    'CHE-05': '化工过程',
    'CHE-06': '材料与高分子',
  },
  Robotics: {
    'ROB-01': '运动规划与控制',
    'ROB-02': '仿真与系统测试',
    'ROB-03': '嵌入式与电机控制',
    'ROB-04': '机械与结构',
    'ROB-05': '自动驾驶与感知',
  },
  Game: {
    'GAM-01': '关卡与玩法设计',
    'GAM-02': '技术美术与动画',
    'GAM-03': '游戏程序',
    'GAM-04': '数值与经济系统',
    'GAM-05': 'QA与本地化',
  },
  Physics: {
    'PHY-01': '计算与理论物理',
    'PHY-02': '实验物理与数据获取',
    'PHY-03': '光学与光电子',
    'PHY-04': '凝聚态与材料表征',
    'PHY-05': '量子信息与量子计算',
  },
  Media: {
    'MED-01': '影视后期与合成',
    'MED-02': '视频剪辑与内容',
    'MED-03': '3D 与动画',
    'MED-04': '平面与视觉设计',
    'MED-05': '图形与交互媒体',
  },
  芯片: {
    'CHIP-01': '数字前端设计',
    'CHIP-02': '数字前端验证',
    'CHIP-03': '数字后端实现',
    'CHIP-04': '模拟与混合信号',
    'CHIP-05': 'FPGA 与系统实现',
    'CHIP-06': '工艺与测试',
  },
  'Electronic Engineering': {
    'EE-01': '硬件电路与PCB',
    'EE-02': '信号/电源完整性与EMC',
    'EE-03': '电源与电力电子',
    'EE-04': '嵌入式系统',
    'EE-05': '测试与测量',
    'EE-06': '电力系统与强电',
  },
  Life: {
    'LIFE-01': '组学与多组学分析',
    'LIFE-02': '药物药理与DMPK',
    'LIFE-03': '制剂与制药工艺（CMC）',
    'LIFE-04': '农业与遗传育种',
    'LIFE-05': '生态与环境生物',
    'LIFE-06': '生物统计与真实世界研究',
  },
  Math: {
    'MTH-01': '应用数学与数值计算',
    'MTH-02': '运筹与优化',
    'MTH-03': '统计与数据分析',
    'MTH-04': '形式化与定理证明',
    'MTH-05': '数学建模与题库（备选）',
  },
  'Earth Science': {
    'EAS-01': '气候与大气',
    'EAS-02': '水文与水资源',
    'EAS-03': '地质与地球物理',
    'EAS-04': '环境监测与评价',
    'EAS-05': '地理信息与测绘',
  },
};

/** 官方指南 §1.2.3「职业画像」列原文映射表（供区分同子方向下不同编号如 LEG-01/02、LEG-03/04） */
export const ALE_EXPERT_L2_PERSONA_CATALOG: Readonly<Record<string, string>> = {
  'LEG-01': '律所/会计师事务所诉讼支持专员',
  'LEG-02': '电子数据取证师/司法鉴定人',
  'LEG-03': '执业律师（商事/争议解决方向）',
  'LEG-04': '数据合规/隐私保护专员',
  'LEG-05': '交易律师/合同管理（并购与投融资）',
  'LEG-06': '专利代理师/专利工程师',
  'FIN-01': '行业研究员/证券分析师',
  'FIN-02': '财务分析/FP&A经理',
  'FIN-03': '量化研究员/量化交易员',
  'FIN-04': '金融工程/衍生品定价工程师',
  'FIN-05': '精算师（寿险/财险方向）',
  'FIN-06': '信用风险/市场风险分析师',
  'FIN-07': '审计经理（事务所）',
  'FIN-08': 'AML/合规调查分析师',
  'RSI-01': '大模型后训练工程师、代码智能体训练数据研究员',
  'RSI-02': '大模型强化学习研究员、分布式训练工程师',
  'RSI-03': 'AutoML 研究员、代码智能体算法工程师',
  'RSI-04': '自动化科研研究员、研究策略或实验决策研究员',
  'RSI-05': '机器学习工程师、应用研究员、基准任务开发者',
  'RSI-06': '模型评测研究员、基准工程师',
  'RSI-07': '机器学习平台工程师、容器与 GPU 调度工程师',
  'HEA-01': '放射科/超声科医师（主治及以上）',
  'HEA-02': '病理医师/病理技术师',
  'HEA-03': '医学物理师/放疗计划师',
  'HEA-04': '生物统计师/临床统计研究员',
  'HEA-05': '临床数据管理员（DM）/CRA',
  'HEA-06': '流行病学研究人员/疾控公卫医师',
  'HEA-07': '医院信息科/护理管理岗',
  'BIO-01': '生物信息分析工程师',
  'BIO-02': '医学遗传/变异解读工程师',
  'BIO-03': '细胞生物学图像分析研究员',
  'BIO-04': '结构生物学/计算生物学家',
  'BIO-05': '微生物组/宏基因组分析研究员',
  'BIO-06': '分子生物学实验研究员',
  'CHE-01': '计算化学研究员',
  'CHE-02': '药物化学/化学信息学科学家',
  'CHE-03': '分析方法开发工程师（色谱/质谱）',
  'CHE-04': '有机合成化学家',
  'CHE-05': '化工工艺/过程系统工程师',
  'CHE-06': '材料研发工程师（高分子/无机）',
  'ROB-01': '机器人算法工程师',
  'ROB-02': '机器人仿真/系统测试工程师',
  'ROB-03': '机器人嵌入式/电机控制工程师',
  'ROB-04': '机器人机械设计工程师',
  'ROB-05': '自动驾驶/感知标定工程师',
  'GAM-01': '关卡/玩法策划',
  'GAM-02': '技术美术（TA）/绑定动画师',
  'GAM-03': '游戏客户端/引擎程序员',
  'GAM-04': '数值策划',
  'GAM-05': '游戏QA工程师/本地化编辑',
  'PHY-01': '计算物理/理论研究者',
  'PHY-02': '实验物理数据分析师/博士后',
  'PHY-03': '光学工程师/激光工程师',
  'PHY-04': '材料表征/测试工程师',
  'PHY-05': '量子算法/量子纠错研究工程师',
  'MED-01': '合成师/调色师',
  'MED-02': '剪辑师/视频内容制作',
  'MED-03': '3D 动画师/角色绑定师',
  'MED-04': '平面/品牌视觉设计师',
  'MED-05': 'UI/交互视觉设计师',
  'CHIP-01': 'RTL 设计工程师',
  'CHIP-02': '验证工程师（DV）',
  'CHIP-03': '后端/物理设计工程师',
  'CHIP-04': '模拟IC 设计工程师',
  'CHIP-05': 'FPGA 开发工程师',
  'CHIP-06': '工艺整合（PIE）/DFT 测试工程师',
  'EE-01': '硬件工程师（数字/模拟）',
  'EE-02': 'SI/PI/EMC工程师',
  'EE-03': '电源设计工程师',
  'EE-04': '嵌入式软件工程师',
  'EE-05': '电子测试工程师',
  'EE-06': '电力系统/电气工程师',
  'LIFE-01': '转录组/单细胞/蛋白组学分析研究员',
  'LIFE-02': '药理/DMPK研究员',
  'LIFE-03': '制剂工艺/CMC工程师',
  'LIFE-04': '作物遗传育种/农业科研人员',
  'LIFE-05': '生态调查/环境生物研究员',
  'LIFE-06': '生物统计师/真实世界研究（RWE）研究员',
  'MTH-01': '应用数学/数值分析研究员或工程师',
  'MTH-02': '运筹优化工程师',
  'MTH-03': '统计师/统计程序员',
  'MTH-04': '形式化数学/定理证明工程师',
  'MTH-05': '数学竞赛教练',
  'EAS-01': '气候/大气科学研究员',
  'EAS-02': '水文模型/水资源工程师',
  'EAS-03': '地球物理资料解释工程师',
  'EAS-04': '环境监测/环评工程师',
  'EAS-05': 'GIS/测绘工程师',
};

/** 兼容 §1.2.3 全部章节双语标题与中英文简称，统一归一为 §1.1/§1.2.2 标准一级领域名 */
const DOMAIN_L1_ALIASES: Record<string, string> = {
  '法律（Legal）': '法律',
  '法律(Legal)': '法律',
  法律合规: '法律',
  Legal: '法律',
  '金融（Finance）': '金融',
  '金融(Finance)': '金融',
  Finance: '金融',
  'OpenRSI（开源递归自我改进）': 'OpenRSI',
  'OpenRSI(开源递归自我改进)': 'OpenRSI',
  开源递归自我改进: 'OpenRSI',
  'Health（健康与医学）': 'Health',
  'Health(健康与医学)': 'Health',
  健康与医学: 'Health',
  'Biology（生物）': 'Biology',
  'Biology(生物)': 'Biology',
  生物: 'Biology',
  'Chemistry（化学）': 'Chemistry',
  'Chemistry(化学)': 'Chemistry',
  化学: 'Chemistry',
  'Robotics（机器人）': 'Robotics',
  'Robotics(机器人)': 'Robotics',
  机器人: 'Robotics',
  'Game（游戏）': 'Game',
  'Game(游戏)': 'Game',
  游戏: 'Game',
  'Physics（物理）': 'Physics',
  'Physics(物理)': 'Physics',
  物理: 'Physics',
  'Media（媒体）': 'Media',
  'Media(媒体)': 'Media',
  媒体: 'Media',
  '芯片（半导体/IC）': '芯片',
  '芯片(半导体/IC)': '芯片',
  '芯片（IC）': '芯片',
  '芯片(IC)': '芯片',
  IC: '芯片',
  'Electronic Engineering（电子工程）': 'Electronic Engineering',
  'Electronic Engineering(电子工程)': 'Electronic Engineering',
  电子工程: 'Electronic Engineering',
  'Life（生命科学）': 'Life',
  'Life(生命科学)': 'Life',
  生命科学: 'Life',
  'Math（数学）': 'Math',
  'Math(数学)': 'Math',
  数学: 'Math',
  'Earth Science（地球科学）': 'Earth Science',
  'Earth Science(地球科学)': 'Earth Science',
  地球科学: 'Earth Science',
};

export function resolveCanonicalDomainL1(rawL1: unknown): string | null {
  const trimmed = String(rawL1 ?? '').trim();
  if (!trimmed) return null;
  if (ALE_EXPERT_DOMAIN_CATALOG[trimmed]) return trimmed;
  return DOMAIN_L1_ALIASES[trimmed] ?? null;
}

export interface AleExpertInputManifestItem {
  index: number;
  filename: string;
  sha256?: string;
  content_summary: string;
  business_usage: string;
  source_and_redaction_note: string;
}

export interface AleExpertBinaryFileSpec {
  path: string;
  sha256?: string;
  content_base64: string;
}

export interface AleExpertRubricItem {
  id: string;
  score: number;
  target_and_points: string;
  pass_criteria: string;
  professional_rationale: string;
  source_location: string;
  numeric_and_tolerance: string;
  acceptable_alternatives: string;
  failure_candidates: string;
}

export interface AleExpertPackageV1 {
  schema_version: 'ale_expert_v1';
  task_id: string;
  domain_l1: string;
  domain_l2_code: string;
  domain_l2_name: string;
  software_version: string;
  software_license: AleExpertSoftwareLicense;
  os: AleExpertOs;
  task_name: string;
  estimated_duration: string;
  task_overview: string;
  detailed_requirements: string;
  hidden_difficulties: string[];
  input_material_manifest: AleExpertInputManifestItem[];
  starter_project_files: AleExpertBinaryFileSpec[];
  reference_files: AleExpertBinaryFileSpec[];
  rubric_items: AleExpertRubricItem[];
}

export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

export function isSafeRelativePath(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel.includes('\\') || /[\x00-\x1f\x7f]/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

export function stripLeadingOutputDir(relPath: string): string {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (clean.startsWith('output/') && clean.length > 'output/'.length) {
    return clean.slice('output/'.length);
  }
  return clean;
}

export function stripLeadingStarterDir(relPath: string): string {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (clean.startsWith('原始项目文件/') && clean.length > '原始项目文件/'.length) {
    return clean.slice('原始项目文件/'.length);
  }
  return stripLeadingOutputDir(clean);
}

export function normalizeSolverOutputPath(relPath: string): string {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  return clean.startsWith('output/') ? clean : `output/${clean}`;
}

export function buildAleExpertTaskIdFallback(workflowId?: unknown): string {
  const suffix = String(workflowId || 'TASK')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 8)
    .toUpperCase();
  return `ALE-EXP-${suffix || '00000001'}`;
}

export function normalizeSafeTaskId(rawId: unknown, fallback: string): string {
  const trimmed = String(rawId ?? '').trim();
  if (
    trimmed &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(trimmed) &&
    !trimmed.includes('..') &&
    !trimmed.includes('/') &&
    !trimmed.includes('\\')
  ) {
    return trimmed;
  }
  if (!trimmed) return fallback;
  const hash8 = sha256Hex(trimmed).slice(0, 8).toUpperCase();
  const ascii = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+|[._-]+$/g, '')
    .slice(0, 56);
  return ascii.length >= 2 ? `${ascii}-${hash8}` : `${fallback}-${hash8}`;
}

export function extractAleExpertPackage(draft: any): {
  pkg: AleExpertPackageV1;
  cleanDerivation: string;
} {
  const direct =
    draft?.ale_expert_package ??
    draft?.rubric?.[0]?.metadata?.ale_expert_package;
  const rawApproach = String(draft?.answer_approach ?? '');
  const extracted = extractDelimitedPackageJson<AleExpertPackageV1>(
    rawApproach,
    ALE_EXPERT_PACKAGE_TAG,
  );
  const markerRe = new RegExp(`<<<${ALE_EXPERT_PACKAGE_TAG}[\\s\\S]*?${ALE_EXPERT_PACKAGE_TAG}>>>`);
  const cleanDerivation = rawApproach.replace(markerRe, '').trim();

  const candidate = direct && typeof direct === 'object' ? (direct as AleExpertPackageV1) : extracted;
  if (!candidate || typeof candidate !== 'object') {
    throw new Error(
      `题包缺少 <<<${ALE_EXPERT_PACKAGE_TAG} ... ${ALE_EXPERT_PACKAGE_TAG}>>> 结构化载荷（请按 assets/任务包输出契约与模版.md 在 answer_approach 末尾附完整 JSON）`,
    );
  }
  const canonicalL1 = resolveCanonicalDomainL1(candidate.domain_l1);
  return {
    pkg: canonicalL1 ? { ...candidate, domain_l1: canonicalL1 } : candidate,
    cleanDerivation,
  };
}

export function resolveAleExpertTaskIdFromDraft(
  draft: any,
  workflowId?: unknown,
): { taskId: string; pkg: AleExpertPackageV1; cleanDerivation: string } {
  const { pkg, cleanDerivation } = extractAleExpertPackage(draft);
  const fallback = buildAleExpertTaskIdFallback(workflowId);
  const taskId = normalizeSafeTaskId(pkg.task_id, fallback);
  return { taskId, pkg: { ...pkg, task_id: taskId }, cleanDerivation };
}

/** 比较草稿和项目包的分项身份与分值；正式门禁和作者本地诊断共用。 */
export function compareTopRubric(rawRubric: unknown, pkg: AleExpertPackageV1) {
  const topRubric = Array.isArray(rawRubric) ? rawRubric : [];
  const topSumTenths = topRubric.reduce(
    (acc: number, r: any) => acc + Math.round(Number(r?.max_score ?? 0) * 10),
    0,
  );
  const itemsExactSync =
    topRubric.length === pkg.rubric_items.length &&
    topRubric.every(
      (r: any, idx: number) =>
        String(r?.id ?? '').trim() === pkg.rubric_items[idx]?.id.trim() &&
        Math.round(Number(r?.max_score ?? NaN) * 10) ===
          Math.round(Number(pkg.rubric_items[idx]?.score ?? NaN) * 10),
    );
  return { consistent: itemsExactSync && topSumTenths === 1000, count: topRubric.length, total: topSumTenths / 10 };
}

export interface ShellValidationResult {
  passed: boolean;
  issues: string[];
  rubric_count: number;
  total_score: number;
}

/**
 * 100% 确定性结构与算术外壳检查（严守最高禁令：零正则文风检查、零字数拦截、零词频启发式）。
 */
export function validateAleExpertPackageShell(pkg: unknown): ShellValidationResult {
  const issues: string[] = [];
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { passed: false, issues: ['ale_expert_package 必须为 JSON 对象'], rubric_count: 0, total_score: 0 };
  }
  const obj = pkg as Record<string, any>;

  const nonEmptyStringFields: Array<[string, string]> = [
    ['domain_l1', '一级领域(domain_l1)'],
    ['domain_l2_code', '二级方向代码(domain_l2_code)'],
    ['domain_l2_name', '二级方向名称(domain_l2_name)'],
    ['software_version', '软件及版本(software_version)'],
    ['software_license', '软件许可(software_license)'],
    ['os', '操作系统(os)'],
    ['task_name', '任务名称(task_name)'],
    ['estimated_duration', '预计完成时间(estimated_duration)'],
    ['task_overview', '任务说明(task_overview)'],
    ['detailed_requirements', '具体要求(detailed_requirements)'],
  ];

  for (const [key, label] of nonEmptyStringFields) {
    if (typeof obj[key] !== 'string' || !obj[key].trim()) {
      issues.push(`必填字段缺失或为空: ${label}`);
    }
  }

  const canonicalL1 = resolveCanonicalDomainL1(obj.domain_l1);
  const l2Code = String(obj.domain_l2_code ?? '').trim();
  const l2Name = String(obj.domain_l2_name ?? '').trim();
  if (!canonicalL1) {
    issues.push(`domain_l1 未命中官方 15 个一级领域枚举: ${String(obj.domain_l1 ?? '<空>')}`);
  } else {
    const l1Map = ALE_EXPERT_DOMAIN_CATALOG[canonicalL1]!;
    const expectedL2Name = l1Map[l2Code];
    if (!expectedL2Name) {
      issues.push(`domain_l2_code 未命中「${canonicalL1}」下的官方二级方向代码: ${l2Code || '<空>'}`);
    } else if (l2Name !== expectedL2Name) {
      issues.push(
        `domain_l2_name 与官方指南 §1.2.3「${l2Code}」子方向标准名称不一致（预期: "${expectedL2Name}"，当前: "${l2Name}"）`,
      );
    }
  }

  if (
    typeof obj.software_license === 'string' &&
    !(ALE_EXPERT_SOFTWARE_LICENSE_ENUM as readonly string[]).includes(obj.software_license.trim())
  ) {
    issues.push(
      `software_license 必须为 ${ALE_EXPERT_SOFTWARE_LICENSE_ENUM.join(' / ')} 之一（当前: ${obj.software_license}）`,
    );
  }

  if (
    typeof obj.os === 'string' &&
    !(ALE_EXPERT_OS_ENUM as readonly string[]).includes(obj.os.trim())
  ) {
    issues.push(
      `os 必须为 ${ALE_EXPERT_OS_ENUM.join(' / ')} 之一（当前: ${obj.os}）`,
    );
  }

  if (!Array.isArray(obj.hidden_difficulties) || obj.hidden_difficulties.length === 0) {
    issues.push('hidden_difficulties（隐藏难点与考点）必须为非空字符串数组');
  } else if (obj.hidden_difficulties.some((x: unknown) => typeof x !== 'string' || !x.trim())) {
    issues.push('hidden_difficulties 存在空条目');
  }

  if (!Array.isArray(obj.input_material_manifest) || obj.input_material_manifest.length === 0) {
    issues.push('input_material_manifest（输入材料说明清单）必须为非空数组');
  } else {
    const seenManifestNames = new Set<string>();
    obj.input_material_manifest.forEach((item: any, idx: number) => {
      const fn = typeof item?.filename === 'string' ? item.filename.trim() : '';
      if (!fn || !isSafeRelativePath(fn) || fn.includes('/')) {
        issues.push(`input_material_manifest[${idx}].filename 非法或含子目录分隔符: ${fn || '<空>'}`);
      } else if (seenManifestNames.has(fn)) {
        issues.push(`input_material_manifest 存在重复文件名: ${fn}`);
      } else {
        seenManifestNames.add(fn);
      }
      for (const reqKey of ['content_summary', 'business_usage', 'source_and_redaction_note'] as const) {
        if (typeof item?.[reqKey] !== 'string' || !item[reqKey].trim()) {
          issues.push(`input_material_manifest[${idx}].${reqKey} 不能为空`);
        }
      }
    });
  }

  if (obj.starter_project_files !== undefined && !Array.isArray(obj.starter_project_files)) {
    issues.push('starter_project_files 若提供必须为数组');
  }
  const starterList: any[] = Array.isArray(obj.starter_project_files) ? obj.starter_project_files : [];
  const seenStarterPaths = new Set<string>();
  for (const [idx, sf] of starterList.entries()) {
    const p = typeof sf?.path === 'string' ? sf.path.trim() : '';
    const strippedStarter = stripLeadingStarterDir(p);
    if (!isSafeRelativePath(p) || !isSafeRelativePath(strippedStarter)) {
      issues.push(`starter_project_files[${idx}].path 路径不安全: ${p}`);
    } else if (seenStarterPaths.has(strippedStarter)) {
      issues.push(`starter_project_files 存在重复初始文件: ${strippedStarter}`);
    } else {
      seenStarterPaths.add(strippedStarter);
    }
    if (typeof sf?.content_base64 !== 'string' || !sf.content_base64.trim()) {
      issues.push(`starter_project_files[${idx}].content_base64 不能为空`);
    }
  }

  if (!Array.isArray(obj.reference_files) || obj.reference_files.length === 0) {
    issues.push('reference_files（参考结果二进制成品）必须为非空数组');
  } else {
    const seenRefPaths = new Set<string>();
    obj.reference_files.forEach((rf: any, idx: number) => {
      const p = typeof rf?.path === 'string' ? rf.path.trim() : '';
      if (!isSafeRelativePath(p)) {
        issues.push(`reference_files[${idx}].path 路径不安全: ${p}`);
      } else {
        const stripped = stripLeadingOutputDir(p);
        if (!isSafeRelativePath(stripped)) {
          issues.push(`reference_files[${idx}] 归一化交付路径不安全: ${p}`);
        } else if (seenRefPaths.has(stripped)) {
          issues.push(`reference_files 存在重复交付文件: ${stripped}`);
        } else {
          seenRefPaths.add(stripped);
        }
      }
      if (typeof rf?.content_base64 !== 'string' || !rf.content_base64.trim()) {
        issues.push(`reference_files[${idx}].content_base64 不能为空`);
      }
    });
  }

  const rubricItems: any[] = Array.isArray(obj.rubric_items) ? obj.rubric_items : [];
  if (rubricItems.length < 20) {
    issues.push(`rubric_items 条目数为 ${rubricItems.length}，低于官方最低 20 项硬门槛`);
  }

  const seenRubricIds = new Set<string>();
  let scaledScoreTenths = 0;
  const requiredRubricFields: Array<[keyof AleExpertRubricItem, string]> = [
    ['id', '编号(id)'],
    ['target_and_points', '核心判分对象及分值(target_and_points)'],
    ['pass_criteria', '达标标准(pass_criteria)'],
    ['professional_rationale', '专业判断说明(professional_rationale)'],
    ['source_location', '依据来源与位置(source_location)'],
    ['numeric_and_tolerance', '数字与容差(numeric_and_tolerance)'],
    ['acceptable_alternatives', '合理替代或判定边界(acceptable_alternatives)'],
    ['failure_candidates', '核心失败候选及原因(failure_candidates)'],
  ];

  rubricItems.forEach((item: any, idx: number) => {
    for (const [rk, rLabel] of requiredRubricFields) {
      if (typeof item?.[rk] !== 'string' || !String(item[rk]).trim()) {
        issues.push(`rubric_items[${idx}] 缺少必填字段 ${rLabel}`);
      }
    }
    const rid = typeof item?.id === 'string' ? item.id.trim() : '';
    if (rid) {
      if (seenRubricIds.has(rid)) {
        issues.push(`rubric_items 存在重复编号: ${rid}`);
      }
      seenRubricIds.add(rid);
    }
    const sc = Number(item?.score);
    if (!Number.isFinite(sc) || sc <= 0) {
      issues.push(`rubric_items[${idx}] (${rid || idx}) score 必须为正数（当前: ${item?.score}）`);
    } else {
      const tenths = Math.round(sc * 10);
      if (Math.abs(sc * 10 - tenths) > 1e-6) {
        issues.push(`rubric_items[${idx}] (${rid || idx}) score 最小粒度仅支持 0.5 或整数（当前: ${sc}）`);
      }
      scaledScoreTenths += tenths;
    }
  });

  const totalScore = Number((scaledScoreTenths / 10).toFixed(1));
  if (rubricItems.length > 0 && scaledScoreTenths !== 1000) {
    issues.push(`rubric_items 总分为 ${totalScore} 分，必须精确等于 100 分`);
  }

  return {
    passed: issues.length === 0,
    issues,
    rubric_count: rubricItems.length,
    total_score: totalScore,
  };
}

export function computePublicInputDigest(params: {
  publicInstructionText: string;
  inputReadmeText: string;
  inputFiles: ReadonlyArray<{ name: string; sha256: string }>;
  starterFiles: ReadonlyArray<{ path: string; sha256: string }>;
}): string {
  return sha256Hex(
    canonicalJson({
      schema: 'ale_expert_public_input_v2',
      instruction_sha256: sha256Hex(params.publicInstructionText.replace(/\r\n/g, '\n').trim()),
      input_readme_sha256: sha256Hex(params.inputReadmeText.replace(/\r\n/g, '\n').trim()),
      input_files: [...params.inputFiles]
        .map((f) => ({ name: f.name, sha256: f.sha256 }))
        .sort((a, b) => a.name.localeCompare(b.name, 'en')),
      starter_files: [...params.starterFiles]
        .map((f) => ({ path: f.path, sha256: f.sha256 }))
        .sort((a, b) => a.path.localeCompare(b.path, 'en')),
    }),
  );
}

/** 同源生成《输入材料说明.txt》（五要素中立说明，零剧透） */
export function renderInputMaterialReadmeTxt(
  manifest: ReadonlyArray<AleExpertInputManifestItem>,
): string {
  const sorted = [...manifest].sort((a, b) => a.index - b.index);
  const lines: string[] = [
    '输入材料说明',
    '========================================',
    `本目录共包含 ${sorted.length} 份业务背景材料，各文件内容概述、业务用途及来源脱敏说明如下：`,
    '',
  ];
  for (const [i, item] of sorted.entries()) {
    const seq = Number.isInteger(item.index) && item.index > 0 ? item.index : i + 1;
    lines.push(`${seq}. 文件名：${item.filename.trim()}`);
    lines.push(`   内容概述：${item.content_summary.trim()}`);
    lines.push(`   业务用途：${item.business_usage.trim()}`);
    lines.push(`   数据真实来源与脱敏说明：${item.source_and_redaction_note.trim()}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** 同源生成《如何验证成功.md》（完整 8 字段原子二元 100 分评分细则） */
export function renderHowToVerifySuccessMd(pkg: AleExpertPackageV1): string {
  const totalScore = pkg.rubric_items.reduce((acc, it) => acc + Number(it.score), 0);
  const lines: string[] = [
    `# 如何验证成功：${pkg.task_name.trim()}`,
    '',
    '## 一、评分总则',
    '',
    `- **所属领域**：${pkg.domain_l1}-${pkg.domain_l2_name}（${pkg.domain_l2_code}）`,
    `- **评分项数量**：共 ${pkg.rubric_items.length} 项`,
    `- **满分总分**：${Number(totalScore.toFixed(1))} 分`,
    '- **计分原则**：逐项二元独立计分（满足某项「达标标准」或符合「合理替代或判定边界」即得该项满分，未满足得 0 分，不设部分分；各评分项彼此独立互斥，不重复扣分）。',
    '',
    '## 二、逐项评分细则',
    '',
  ];

  for (const item of pkg.rubric_items) {
    lines.push(`### ${item.id.trim()}（${item.score} 分）`);
    lines.push(`- **1. 编号**：${item.id.trim()}`);
    lines.push(`- **2. 核心判分对象及分值**：${item.target_and_points.trim()}`);
    lines.push(`- **3. 达标标准**：${item.pass_criteria.trim()}`);
    lines.push(`- **4. 专业判断说明**：${item.professional_rationale.trim()}`);
    lines.push(`- **5. 依据来源与位置**：${item.source_location.trim()}`);
    lines.push(`- **6. 数字与容差**：${item.numeric_and_tolerance.trim()}`);
    lines.push(`- **7. 合理替代或判定边界**：${item.acceptable_alternatives.trim()}`);
    lines.push(`- **8. 核心失败候选及原因**：${item.failure_candidates.trim()}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** 同源生成《评分细则核对表.xlsx》（仅供平台导入辅助与本地质检核对，绝不混入参考结果目录） */
export function buildRubricChecklistXlsx(pkg: AleExpertPackageV1): Uint8Array {
  const rubricSheet: WorkbookSheet = {
    name: '评分细则8要素表',
    columns: [
      '编号',
      '分值',
      '核心判分对象及分值',
      '达标标准',
      '专业判断说明',
      '依据来源与位置',
      '数字与容差',
      '合理替代或判定边界',
      '核心失败候选及原因',
    ],
    rows: pkg.rubric_items.map((it) => ({
      编号: it.id.trim(),
      分值: Number(it.score),
      核心判分对象及分值: it.target_and_points.trim(),
      达标标准: it.pass_criteria.trim(),
      专业判断说明: it.professional_rationale.trim(),
      依据来源与位置: it.source_location.trim(),
      数字与容差: it.numeric_and_tolerance.trim(),
      合理替代或判定边界: it.acceptable_alternatives.trim(),
      核心失败候选及原因: it.failure_candidates.trim(),
    })),
  };

  const metaSheet: WorkbookSheet = {
    name: '任务填报元数据',
    columns: ['平台填报项', '内容'],
    rows: [
      { 平台填报项: '任务编号', 内容: pkg.task_id },
      { 平台填报项: '01 所属领域', 内容: `${pkg.domain_l1}-${pkg.domain_l2_name}` },
      { 平台填报项: '二级方向编号与职业画像', 内容: `${pkg.domain_l2_code}（${ALE_EXPERT_L2_PERSONA_CATALOG[pkg.domain_l2_code] ?? ''}）` },
      { 平台填报项: '02-1 软件及版本', 内容: pkg.software_version.trim() },
      { 平台填报项: '02-2 软件许可', 内容: pkg.software_license.trim() },
      { 平台填报项: '02-3 操作系统', 内容: pkg.os.trim() },
      { 平台填报项: '05 任务名称', 内容: pkg.task_name.trim() },
      { 平台填报项: '07 预计完成时间', 内容: pkg.estimated_duration.trim() },
      { 平台填报项: '评分项总数', 内容: pkg.rubric_items.length },
      { 平台填报项: '评分总分', 内容: 100 },
    ],
  };

  return buildXlsx([rubricSheet, metaSheet]);
}

/** 同源生成《平台填报字段卡.md》（完整覆盖 9 大序号展开的 13 项平台表单字段） */
export function renderPlatformFieldCardMd(pkg: AleExpertPackageV1): string {
  const isLegalDomain = String(pkg.domain_l1 ?? '').trim() === '法律';
  const refList = pkg.reference_files
    .map((f, i) =>
      isLegalDomain
        ? `${i + 1}. 参考结果/${stripLeadingOutputDir(f.path)}`
        : `${i + 1}. \`参考结果/${stripLeadingOutputDir(f.path)}\`（作业输出路径：\`${normalizeSolverOutputPath(f.path)}\`）`,
    )
    .join('\n');
  const starterList =
    pkg.starter_project_files?.length > 0
      ? pkg.starter_project_files
          .map((f, i) =>
            isLegalDomain
              ? `${i + 1}. 原始项目文件/${stripLeadingStarterDir(f.path)}`
              : `${i + 1}. \`原始项目文件/${stripLeadingStarterDir(f.path)}\``,
          )
          .join('\n')
      : '无（本题无预置半成品模板，从输入材料全新构建）';

  return [
    `# 平台填报内容：${pkg.task_name.trim()}`,
    '',
    '## 01. 所属领域',
    `- **平台填报标准值**：${pkg.domain_l1}-${pkg.domain_l2_name}`,
    `- **二级方向与对应岗位**：${pkg.domain_l2_code}（${ALE_EXPERT_L2_PERSONA_CATALOG[pkg.domain_l2_code] ?? pkg.domain_l2_name}）`,
    '',
    '## 02. 软件环境要求',
    `- **02-1 软件及版本**：${pkg.software_version.trim()}`,
    `- **02-2 软件许可**：${pkg.software_license.trim()}`,
    `- **02-3 操作系统**：${pkg.os.trim()}`,
    '',
    '## 03. 任务说明',
    pkg.task_overview.trim(),
    '',
    '## 04. 隐藏难点与考点',
    ...pkg.hidden_difficulties.map((hd, idx) => `${idx + 1}. ${hd.trim()}`),
    '',
    '## 05. 任务名称',
    pkg.task_name.trim(),
    '',
    '## 06. 具体要求',
    pkg.detailed_requirements.trim(),
    '',
    '## 07. 预计完成时间',
    pkg.estimated_duration.trim(),
    '',
    '## 08. 附件与结果文件',
    '### 08-1. 输入材料',
    isLegalDomain
      ? '- 上传同目录压缩包 输入材料.zip（对应文件夹 输入材料/，内含业务材料及《输入材料说明.txt》）。'
      : '- 上传同目录压缩包 `输入材料.zip`（对应文件夹 `输入材料/`，内含业务材料及《输入材料说明.txt》）。',
    '',
    '### 08-2. 参考结果',
    refList,
    '',
    '### 08-3. 原始项目文件（选填）',
    starterList,
    '',
    '## 09. 如何验证成功？',
    isLegalDomain
      ? `- 共 ${pkg.rubric_items.length} 条评分细则，总分 100 分；详见同目录 如何验证成功.md 与 评分细则核对表.xlsx。`
      : `- 共 ${pkg.rubric_items.length} 条评分细则，总分 100 分；详见同目录 \`如何验证成功.md\` 与 \`评分细则核对表.xlsx\`。`,
    '',
  ].join('\n');
}

/** 生成盲测模型唯一可见的公开任务指令 `instruction.md`（绝对物理隔离隐藏难点、标答与评分细则） */
export function renderPublicSolverInstructionMd(pkg: AleExpertPackageV1): string {
  const expectedOutputs = pkg.reference_files
    .map((f) => normalizeSolverOutputPath(f.path))
    .join('、');
  const lines: string[] = [
    `# ${pkg.task_name.trim()}`,
    '',
    '## 运行环境与材料位置说明',
    `- 可用软件与运行环境：${pkg.software_version.trim()}（操作系统：${pkg.os.trim()}）`,
    '- 输入材料目录：当前工作区只读目录 `输入材料/`（内含全部业务材料及《输入材料说明.txt》）',
  ];
  if (pkg.starter_project_files?.length > 0) {
    lines.push('- 原始项目文件目录：当前工作区只读目录 `原始项目文件/`');
  }
  lines.push(
    '- 交付成果输出目录：请将全部最终交付文件保存在当前工作区可写目录 `output/` 下对应文件名路径中（临时计算脚本请置于系统临时目录 `$TMPDIR`，不要混入 `output/`）。',
    `- 必交成果文件清单（请按以下精确文件名保存至 output/ 目录）：${expectedOutputs}`,
    '',
    '## 任务说明',
    '',
    pkg.task_overview.trim(),
    '',
    '## 具体要求',
    '',
    pkg.detailed_requirements.trim(),
    '',
  );
  return lines.join('\n');
}

const PY_FILE_STDIO_SHIM = `
import runpy, sys, traceback
out_p, err_p, mode, target = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
sys.argv = [target if mode == "file" else "-c", *sys.argv[5:]]
out_f = open(out_p, "w", encoding="utf-8")
err_f = open(err_p, "w", encoding="utf-8")
sys.stdout, sys.stderr = out_f, err_f
code = 0
try:
    if mode == "code":
        exec(compile(target, "<string>", "exec"), {"__name__": "__main__"})
    else:
        runpy.run_path(target, run_name="__main__")
except SystemExit as exc:
    if isinstance(exc.code, int):
        code = exc.code
    elif exc.code is not None:
        print(exc.code, file=err_f)
        code = 1
except BaseException:
    traceback.print_exc(file=err_f)
    code = 1
finally:
    out_f.flush()
    err_f.flush()
    out_f.close()
    err_f.close()
raise SystemExit(code)
`;

export async function runSubprocessCmd(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const tag = randomUUID();
  const outPath = join(tmpdir(), `ale-subproc-${tag}.out`);
  const errPath = join(tmpdir(), `ale-subproc-${tag}.err`);

  let spawnArgs: string[] = [...args];
  let useUserlandFiles = false;
  if (cmd === 'python3' || cmd.endsWith('/python3')) {
    let idx = 0;
    const pyFlags: string[] = [];
    while (idx < args.length && args[idx] === '-B') {
      pyFlags.push('-B');
      idx++;
    }
    if (args[idx] === '-c' && typeof args[idx + 1] === 'string') {
      spawnArgs = [...pyFlags, '-c', PY_FILE_STDIO_SHIM, outPath, errPath, 'code', args[idx + 1]!, ...args.slice(idx + 2)];
      useUserlandFiles = true;
    } else if (typeof args[idx] === 'string' && !args[idx]!.startsWith('-')) {
      spawnArgs = [...pyFlags, '-c', PY_FILE_STDIO_SHIM, outPath, errPath, 'file', args[idx]!, ...args.slice(idx + 1)];
      useUserlandFiles = true;
    }
  }

  const outFd = useUserlandFiles ? 'ignore' : openSync(outPath, 'w', 0o600);
  const errFd = useUserlandFiles ? 'ignore' : openSync(errPath, 'w', 0o600);
  let fdsClosed = useUserlandFiles;
  const closeFds = () => {
    if (fdsClosed) return;
    fdsClosed = true;
    if (typeof outFd === 'number') try { closeSync(outFd); } catch { /* ignore */ }
    if (typeof errFd === 'number') try { closeSync(errFd); } catch { /* ignore */ }
  };
  try {
    return await new Promise((resolveRun, rejectRun) => {
      const child = spawn(cmd, spawnArgs, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['ignore', outFd, errFd],
      });
      closeFds();
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, timeoutMs);
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectRun(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let stdout = '';
        let stderr = '';
        try { stdout = readFileSync(outPath, 'utf8'); } catch { /* ignore */ }
        try { stderr = readFileSync(errPath, 'utf8'); } catch { /* ignore */ }
        resolveRun({ status: code, stdout, stderr, timedOut });
      });
    });
  } finally {
    closeFds();
    try { unlinkSync(outPath); } catch { /* ignore */ }
    try { unlinkSync(errPath); } catch { /* ignore */ }
  }
}
