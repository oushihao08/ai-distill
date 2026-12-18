/**
 * 职责：定义百度一言标注平台项目 ID `10553`（模板 `tpl_id=23181`）的全 6 组件数据契约、
 * 官方 22 业务领域 × 20 行业精确枚举、确定性物理校验器（零内容语义正则），以及
 * `答复要点核对表.xlsx` / `平台填报核对卡.md` 序列化函数。
 *
 * 关键入口：`extractBaiduLegalKwPackage()`、`validateBaiduLegalKwPackageContract()`、
 * `buildAnswerPointsChecklistXlsx()`、`buildSubmissionCardMarkdown()`。
 * 副作用：无文件读写副作用（纯数据校验与构建）。
 */
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';

export const BAIDU_PLATFORM_PROJECT_ID = '10553';
export const BAIDU_PLATFORM_TEMPLATE_ID = '23181';
export const BAIDU_PACKAGE_SCHEMA_VERSION = 'baidu_legal_kw.v1';
export const BAIDU_SUBMISSION_SCHEMA_VERSION = 'baidu_legal_kw_submission.v1';
export const BAIDU_PACKAGE_START_DELIMITER = '<<<BAIDU_LEGAL_KW_PACKAGE_JSON';
export const BAIDU_PACKAGE_END_DELIMITER = 'BAIDU_LEGAL_KW_PACKAGE_JSON>>>';

export const BAIDU_LEGAL_KW_DOMAINS = [
  '公司与并购',
  '私募股权交易',
  '投资基金组建与监管',
  '资本市场',
  '银行信贷与融资',
  '金融监管与合规',
  '破产与重整',
  '债务重组与不良资产',
  '税务',
  '私人财富、家族信托与家事',
  '劳动雇佣与职业安全',
  '知识产权',
  '争议解决',
  '商事刑事、调查与合规',
  '反垄断与竞争法',
  '国际贸易、海关与国家安全',
  '海事海商',
  '环境、气候与安全生产',
  '项目开发与融资',
  '房地产与建设工程',
  '数据、网安与数字化',
  '移民与跨境用工',
  '其他',
] as const;

export const BAIDU_LEGAL_KW_INDUSTRIES = [
  '能源与公用事业',
  '矿业与金属',
  '交通运输与物流',
  '城市基础设施与市政公用',
  '金融机构',
  '保险',
  '金融科技',
  '医疗健康',
  '生命科学与制药',
  '科技与软件',
  '电信与通信',
  '媒体、娱乐与体育',
  '零售与消费品',
  '休闲、酒店与文旅',
  '房地产',
  '教育',
  '工业与制造业',
  '农业与食品',
  '国防与军工',
  '新兴赛道',
  '其他',
] as const;

export const BAIDU_LEGAL_KW_ANSWER_POINT_TYPES = [
  '答复的核心依据',
  '必须算出/查出',
  '必须覆盖',
  '易犯的错法',
] as const;

export const PLATFORM_CONSTRAINTS = {
  SUMMARY_MAX_CHARS: 20,
  PROMPT_MIN_NON_WS_CHARS: 300,
  ENV_MIN_FILE_COUNT: 10,
  ENV_MAX_FILE_COUNT: 10, // 组件4控件 max_count=10 (包数)
  ENV_MAX_MB: 10240,
  REF_MIN_FILES: 1,
  REF_MAX_FILES: 20,
  REF_MAX_FILE_BYTES: 20 * 1024 * 1024,
  POINTS_MIN: 10,
  POINTS_MAX: 20,
  POINT_WEIGHT_MIN: 1,
  POINT_WEIGHT_MAX: 20,
  POINTS_TOTAL_WEIGHT: 100,
} as const;

export type BaiduLegalKwDomain = (typeof BAIDU_LEGAL_KW_DOMAINS)[number];
export type BaiduLegalKwIndustry = (typeof BAIDU_LEGAL_KW_INDUSTRIES)[number];
export type BaiduLegalKwAnswerPointType = (typeof BAIDU_LEGAL_KW_ANSWER_POINT_TYPES)[number];

export interface BaiduLegalKwMeta {
  domain: string;
  domainOther?: string;
  position: string;
  industry: string;
  industryOther?: string;
  taskType: string;
  summary: string;
}

export interface BaiduLegalKwAnswerPoint {
  type: BaiduLegalKwAnswerPointType | string;
  content: string;
  weight: number;
}

export interface BaiduLegalKwReferenceFileInput {
  filename: string;
  mime_type?: string;
  encoding?: 'base64' | 'utf8';
  content_base64?: string;
  content?: string;
}

export interface BaiduLegalKwSupplementalEnvFileInput {
  relative_path: string;
  encoding?: 'utf8' | 'base64';
  content?: string;
  content_base64?: string;
}

export interface BaiduLegalKwAuthorPackage {
  schema_version?: string;
  meta: BaiduLegalKwMeta;
  prompt: string;
  explanation: string;
  attachment_subdirs?: Record<string, string>;
  supplemental_environment_files?: BaiduLegalKwSupplementalEnvFileInput[];
  reference_files: BaiduLegalKwReferenceFileInput[];
  answer_points: BaiduLegalKwAnswerPoint[];
}

export interface DraftResultPayload {
  task_name?: string;
  task_type?: string;
  header?: Record<string, unknown>;
  question?: string;
  attachment_ids?: string[];
  rubric?: Array<{ id?: string; criterion?: string; max_score?: number }>;
  answer_approach?: string;
  reference_answer?: string;
  answer_requirements?: {
    input_mode?: string;
    output_mode?: string;
    tools?: unknown[];
  };
}

export interface SubmissionFileEntry {
  filename: string;
  relative_path: string;
  sha256: string;
  size_bytes: number;
  mime_type?: string;
}

export interface OfficeLintReportItem {
  file: string;
  type: string;
  size_bytes: number;
  status: string;
  total_formula_errors?: number;
  formula_cells?: number;
  stale_cache_cells?: number;
  paragraph_count?: number;
  table_count?: number;
}

export interface SubmissionManifest {
  schema_version: string;
  platform_project_id: string;
  tpl_id: string;
  task_id: string;
  workflow_id: string;
  meta: BaiduLegalKwMeta;
  prompt: string;
  prompt_non_whitespace_chars: number;
  attachment_manifest_text: string;
  environment_files_dir: string;
  environment_zip_relative_path: string;
  environment_zip_sha256: string;
  environment_zip_size_bytes: number;
  environment_file_count: number;
  environment_files: SubmissionFileEntry[];
  explanation_text: string;
  reference_files_dir: string;
  reference_files: SubmissionFileEntry[];
  answer_points: BaiduLegalKwAnswerPoint[];
  answer_points_count: number;
  answer_points_weight_sum: number;
  checklist_xlsx_relative_path: string;
  office_lint_reports: OfficeLintReportItem[];
  checks_passed: boolean;
  generated_at: string;
}

const DOMAIN_SET = new Set<string>(BAIDU_LEGAL_KW_DOMAINS);
const INDUSTRY_SET = new Set<string>(BAIDU_LEGAL_KW_INDUSTRIES);
const POINT_TYPE_SET = new Set<string>(BAIDU_LEGAL_KW_ANSWER_POINT_TYPES);
const FORBIDDEN_PATH_SEGMENTS = new Set(['.', '..', '.DS_Store', '__MACOSX', 'Thumbs.db']);

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function countNonWhitespaceChars(text: string): number {
  return Array.from(String(text).replace(/\s/g, '')).length;
}

export function countChars(text: string): number {
  return Array.from(String(text)).length;
}

/**
 * 确定性路径安全边界校验：仅允许干净的正斜杠相对路径，拦截 `..`、绝对路径、控制字符和系统垃圾文件。
 */
export function assertSafeRelativePath(rawPath: string, label: string): string {
  if (typeof rawPath !== 'string') {
    throw new Error(`${label} 必须是字符串路径`);
  }
  const normalized = rawPath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!normalized || rawPath.trim().startsWith('/') || /^[A-Za-z]:/.test(rawPath.trim())) {
    throw new Error(`${label} 非法（不允许空路径或绝对路径）: ${rawPath}`);
  }
  if (/[\u0000-\u001f<>:"|?*]/.test(normalized)) {
    throw new Error(`${label} 含非法路径字符: ${rawPath}`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) {
    throw new Error(`${label} 路径不能为空: ${rawPath}`);
  }
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg) || seg.startsWith('.')) {
      throw new Error(`${label} 含禁止目录/隐藏文件名 "${seg}": ${rawPath}`);
    }
  }
  return segments.join('/');
}

export function sanitizeTaskId(raw: string): string {
  const cleaned = String(raw || '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) {
    throw new Error('task_id 不能为空');
  }
  return cleaned;
}

/**
 * 从 `answer_approach` 中提取最后一对 `<<<BAIDU_LEGAL_KW_PACKAGE_JSON ... BAIDU_LEGAL_KW_PACKAGE_JSON>>>` JSON。
 */
export function extractBaiduLegalKwPackage(answerApproach: string): BaiduLegalKwAuthorPackage {
  if (typeof answerApproach !== 'string' || !answerApproach.trim()) {
    throw new Error('answer_approach 为空，无法提取 BAIDU_LEGAL_KW_PACKAGE_JSON');
  }
  const startIdx = answerApproach.lastIndexOf(BAIDU_PACKAGE_START_DELIMITER);
  if (startIdx < 0) {
    throw new Error(`answer_approach 缺少定界起点 ${BAIDU_PACKAGE_START_DELIMITER}`);
  }
  const afterStart = startIdx + BAIDU_PACKAGE_START_DELIMITER.length;
  const endIdx = answerApproach.indexOf(BAIDU_PACKAGE_END_DELIMITER, afterStart);
  if (endIdx < 0) {
    throw new Error(`answer_approach 缺少定界终点 ${BAIDU_PACKAGE_END_DELIMITER}`);
  }
  const jsonText = answerApproach.slice(afterStart, endIdx).trim();
  if (!jsonText) {
    throw new Error('BAIDU_LEGAL_KW_PACKAGE_JSON 定界块内容为空');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`BAIDU_LEGAL_KW_PACKAGE_JSON JSON 解析失败: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('BAIDU_LEGAL_KW_PACKAGE_JSON 必须是 JSON 对象');
  }
  return parsed as BaiduLegalKwAuthorPackage;
}

export function inferMimeTypeFromFilename(filename: string, fallback = 'application/octet-stream'): string {
  switch (extname(filename).toLowerCase()) {
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.pdf':
      return 'application/pdf';
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    default:
      return fallback;
  }
}

export function decodePackageFileBytes(
  file: BaiduLegalKwReferenceFileInput | BaiduLegalKwSupplementalEnvFileInput,
  label: string,
): Buffer {
  if (file.encoding === 'utf8') {
    if (typeof file.content !== 'string') {
      throw new Error(`${label} 声明 encoding=utf8 但缺少 string content`);
    }
    return Buffer.from(file.content, 'utf8');
  }
  if (typeof file.content_base64 === 'string' && file.content_base64.trim()) {
    return Buffer.from(file.content_base64.replace(/\s+/g, ''), 'base64');
  }
  if (typeof file.content === 'string') {
    return Buffer.from(file.content, 'utf8');
  }
  throw new Error(`${label} 缺少 content_base64 或 content`);
}

/**
 * 严格遵循代码职责边界的确定性契约校验：
 * 仅检查平台硬枚举、字符数/条数/权重数学约束、安全路径、参考文件大小与禁zip；
 * 不包含任何语义/文风正则校验。
 */
export function validateBaiduLegalKwPackageContract(
  pkg: BaiduLegalKwAuthorPackage,
  draft?: DraftResultPayload,
): void {
  if (!pkg || typeof pkg !== 'object') {
    throw new Error('题目交付包对象缺失');
  }
  if (!pkg.meta || typeof pkg.meta !== 'object') {
    throw new Error('组件1 meta 缺失');
  }

  const domain = String(pkg.meta.domain ?? '').trim();
  const domainOther = String(pkg.meta.domainOther ?? '').trim();
  const position = String(pkg.meta.position ?? '').trim();
  const industry = String(pkg.meta.industry ?? '').trim();
  const industryOther = String(pkg.meta.industryOther ?? '').trim();
  const taskType = String(pkg.meta.taskType ?? '').trim();
  const summary = String(pkg.meta.summary ?? '').trim();

  if (!DOMAIN_SET.has(domain)) {
    throw new Error(`组件1 domain 不在官方 22+1 精确枚举内: "${domain}"`);
  }
  if (domain === '其他' && !domainOther) {
    throw new Error('组件1 domain="其他" 时必须填写 domainOther');
  }
  if (!position) {
    throw new Error('组件1 position（职位）不能为空');
  }
  if (!INDUSTRY_SET.has(industry)) {
    throw new Error(`组件1 industry 不在官方 20+1 精确枚举内: "${industry}"`);
  }
  if (industry === '其他' && !industryOther) {
    throw new Error('组件1 industry="其他" 时必须填写 industryOther');
  }
  if (!taskType) {
    throw new Error('组件1 taskType（任务类型）不能为空');
  }
  const summaryChars = countChars(summary);
  if (summaryChars < 1 || summaryChars > PLATFORM_CONSTRAINTS.SUMMARY_MAX_CHARS) {
    throw new Error(
      `组件1 summary 必须为 1..${PLATFORM_CONSTRAINTS.SUMMARY_MAX_CHARS} 字符（当前 ${summaryChars} 字符）`,
    );
  }

  const prompt = String(pkg.prompt ?? '');
  const promptNonWs = countNonWhitespaceChars(prompt);
  if (promptNonWs < PLATFORM_CONSTRAINTS.PROMPT_MIN_NON_WS_CHARS) {
    throw new Error(
      `组件2 prompt 去除空白字符后不得少于 ${PLATFORM_CONSTRAINTS.PROMPT_MIN_NON_WS_CHARS} 字（当前 ${promptNonWs} 字）`,
    );
  }

  const explanation = String(pkg.explanation ?? '').trim();
  if (!explanation) {
    throw new Error('组件5 explanation（标准答案文字说明）不能为空');
  }

  if (!Array.isArray(pkg.reference_files)) {
    throw new Error('组件5 reference_files 必须是数组');
  }
  if (
    pkg.reference_files.length < PLATFORM_CONSTRAINTS.REF_MIN_FILES ||
    pkg.reference_files.length > PLATFORM_CONSTRAINTS.REF_MAX_FILES
  ) {
    throw new Error(
      `组件5 reference_files 数量须在 ${PLATFORM_CONSTRAINTS.REF_MIN_FILES}..${PLATFORM_CONSTRAINTS.REF_MAX_FILES} 个之间（当前 ${pkg.reference_files.length}）`,
    );
  }

  const refNamesSeen = new Set<string>();
  for (const [idx, ref] of pkg.reference_files.entries()) {
    const safeName = assertSafeRelativePath(String(ref?.filename ?? ''), `reference_files[${idx}].filename`);
    if (safeName.includes('/')) {
      throw new Error(`组件5 reference_files[${idx}] 须为单文件名而非路径: ${safeName}`);
    }
    if (extname(safeName).toLowerCase() === '.zip') {
      throw new Error(`组件5上传控件禁止 .zip 格式参考文件: ${safeName}`);
    }
    const lower = safeName.toLowerCase();
    if (refNamesSeen.has(lower)) {
      throw new Error(`组件5 reference_files 文件名重复: ${safeName}`);
    }
    refNamesSeen.add(lower);
    const bytes = decodePackageFileBytes(ref, `reference_files[${idx}] (${safeName})`);
    if (bytes.byteLength <= 0 || bytes.byteLength > PLATFORM_CONSTRAINTS.REF_MAX_FILE_BYTES) {
      throw new Error(
        `组件5参考文件 ${safeName} 字节大小须在 1B..20MB 之间（当前 ${bytes.byteLength} bytes）`,
      );
    }
  }

  if (pkg.attachment_subdirs !== undefined) {
    if (!pkg.attachment_subdirs || typeof pkg.attachment_subdirs !== 'object' || Array.isArray(pkg.attachment_subdirs)) {
      throw new Error('attachment_subdirs 必须是文件名到相对子目录名的映射对象');
    }
    for (const [fname, subdir] of Object.entries(pkg.attachment_subdirs)) {
      assertSafeRelativePath(fname, 'attachment_subdirs key');
      if (String(subdir).trim()) {
        assertSafeRelativePath(String(subdir), `attachment_subdirs[${fname}]`);
      }
    }
  }

  if (pkg.supplemental_environment_files !== undefined) {
    if (!Array.isArray(pkg.supplemental_environment_files)) {
      throw new Error('supplemental_environment_files 必须是数组');
    }
    const envNamesSeen = new Set<string>();
    for (const [idx, item] of pkg.supplemental_environment_files.entries()) {
      const rel = assertSafeRelativePath(
        String(item?.relative_path ?? ''),
        `supplemental_environment_files[${idx}].relative_path`,
      );
      if (envNamesSeen.has(rel.toLowerCase())) {
        throw new Error(`supplemental_environment_files 相对路径重复: ${rel}`);
      }
      envNamesSeen.add(rel.toLowerCase());
      const bytes = decodePackageFileBytes(item, `supplemental_environment_files[${idx}] (${rel})`);
      if (bytes.byteLength === 0) {
        throw new Error(`supplemental_environment_files[${idx}] (${rel}) 字节长度不能为 0`);
      }
    }
  }

  if (!Array.isArray(pkg.answer_points)) {
    throw new Error('组件6 answer_points 必须是数组');
  }
  if (
    pkg.answer_points.length < PLATFORM_CONSTRAINTS.POINTS_MIN ||
    pkg.answer_points.length > PLATFORM_CONSTRAINTS.POINTS_MAX
  ) {
    throw new Error(
      `组件6 answer_points 条数须严格满足 ${PLATFORM_CONSTRAINTS.POINTS_MIN}..${PLATFORM_CONSTRAINTS.POINTS_MAX}（当前 ${pkg.answer_points.length} 条）`,
    );
  }

  let hasCoreBasis = false;
  let totalWeight = 0;
  for (const [idx, point] of pkg.answer_points.entries()) {
    const pType = String(point?.type ?? '').trim();
    const pContent = String(point?.content ?? '').trim();
    const weight = point?.weight;
    if (!POINT_TYPE_SET.has(pType)) {
      throw new Error(
        `组件6 answer_points[${idx}].type 非法 "${pType}"，仅允许: ${BAIDU_LEGAL_KW_ANSWER_POINT_TYPES.join(' / ')}`,
      );
    }
    if (!pContent) {
      throw new Error(`组件6 answer_points[${idx}].content 不能为空`);
    }
    if (
      typeof weight !== 'number' ||
      !Number.isInteger(weight) ||
      weight < PLATFORM_CONSTRAINTS.POINT_WEIGHT_MIN ||
      weight > PLATFORM_CONSTRAINTS.POINT_WEIGHT_MAX
    ) {
      throw new Error(
        `组件6 answer_points[${idx}].weight 须为 ${PLATFORM_CONSTRAINTS.POINT_WEIGHT_MIN}..${PLATFORM_CONSTRAINTS.POINT_WEIGHT_MAX} 整数（当前 ${String(weight)}）`,
      );
    }
    if (pType === '答复的核心依据') {
      hasCoreBasis = true;
    }
    totalWeight += weight;
  }

  if (!hasCoreBasis) {
    throw new Error('组件6 answer_points 必须至少包含 1 条非空的 "答复的核心依据"');
  }
  if (totalWeight !== PLATFORM_CONSTRAINTS.POINTS_TOTAL_WEIGHT) {
    throw new Error(
      `组件6 answer_points 权重总和必须严格等于 ${PLATFORM_CONSTRAINTS.POINTS_TOTAL_WEIGHT}（当前合计 ${totalWeight}）`,
    );
  }

  if (draft) {
    if (typeof draft.question === 'string' && draft.question.trim() !== prompt.trim()) {
      throw new Error('草稿顶层 question 与 PACKAGE_JSON prompt 不一致');
    }
    if (typeof draft.reference_answer === 'string' && draft.reference_answer.trim() !== explanation) {
      throw new Error('草稿顶层 reference_answer 与 PACKAGE_JSON explanation 不一致');
    }
    if (Array.isArray(draft.rubric) && draft.rubric.length > 0) {
      if (draft.rubric.length !== pkg.answer_points.length) {
        throw new Error(
          `草稿 rubric 条数（${draft.rubric.length}）与 answer_points 条数（${pkg.answer_points.length}）不一致`,
        );
      }
      const rubricSum = draft.rubric.reduce((acc, item) => acc + Number(item?.max_score ?? 0), 0);
      if (rubricSum !== PLATFORM_CONSTRAINTS.POINTS_TOTAL_WEIGHT) {
        throw new Error(`草稿 rubric max_score 合计（${rubricSum}）必须等于 100`);
      }
    }
  }
}

/**
 * 构建 `答复要点核对表.xlsx`（内置 SUM / COUNTA 实时公式，后续由 `office_lint.py --write-cache` 写实 `<v>` 缓存）。
 */
export function buildAnswerPointsChecklistXlsx(points: ReadonlyArray<BaiduLegalKwAnswerPoint>): Uint8Array {
  const rows: Record<string, unknown>[] = points.map((pt, idx) => ({
    序号: idx + 1,
    要点分类: pt.type,
    要点内容: pt.content,
    整数权重: pt.weight,
    权重占比公式: { formula: `ROUND(D${idx + 2}/$D$${points.length + 2}*100,2)`, cached_value: null },
  }));
  const lastDataRow = points.length + 1;
  rows.push({
    序号: '合计',
    要点分类: { formula: `COUNTA(B2:B${lastDataRow})`, cached_value: null },
    要点内容: {
      formula: `IF(D${lastDataRow + 1}=100,"权重总和=100（合规）","权重总和异常")`,
      cached_value: null,
    },
    整数权重: { formula: `SUM(D2:D${lastDataRow})`, cached_value: null },
    权重占比公式: { formula: `SUM(E2:E${lastDataRow})`, cached_value: null },
  });

  const sheets: WorkbookSheet[] = [
    {
      name: '答复要点权重核对',
      columns: ['序号', '要点分类', '要点内容', '整数权重', '权重占比公式'],
      rows,
      columnWidths: {
        序号: 10,
        要点分类: 20,
        要点内容: 72,
        整数权重: 14,
        权重占比公式: 18,
      },
      rowHeight: 54,
    },
  ];
  return buildXlsx(sheets);
}

/**
 * 生成人工在线/线下对账用的 `平台填报核对卡.md`。
 */
export function buildSubmissionCardMarkdown(manifest: SubmissionManifest): string {
  const lines: string[] = [
    `# 百度一言标注平台（ID ${manifest.platform_project_id} / 模板 ${manifest.tpl_id}）填报核对卡`,
    '',
    `- **交付任务标识**：\`${manifest.task_id}\``,
    `- **工作流 UUID**：\`${manifest.workflow_id}\``,
    `- **生成时间**：\`${manifest.generated_at}\``,
    `- **本地确定性校验**：\`${manifest.checks_passed ? 'PASS' : 'FAIL'}\``,
    '',
    '## 组件 1：题目基本信息（`id: 62`）',
    '',
    '| 字段 | 填报值 |',
    '| --- | --- |',
    `| 业务领域 (\`domain\`) | ${manifest.meta.domain}${manifest.meta.domain === '其他' && manifest.meta.domainOther ? ` (${manifest.meta.domainOther})` : ''} |`,
    `| 职位 (\`position\`) | ${manifest.meta.position} |`,
    `| 所属行业 (\`industry\`) | ${manifest.meta.industry}${manifest.meta.industry === '其他' && manifest.meta.industryOther ? ` (${manifest.meta.industryOther})` : ''} |`,
    `| 任务类型 (\`taskType\`) | ${manifest.meta.taskType} |`,
    `| 一句话概括 (\`summary\`, ${countChars(manifest.meta.summary)}/20字) | ${manifest.meta.summary} |`,
    '',
    `## 组件 2：构建题目 Prompt（\`id: 63\`，非空白 ${manifest.prompt_non_whitespace_chars} 字 >= 300）`,
    '',
    '```text',
    manifest.prompt,
    '```',
    '',
    `## 组件 3 & 4：工作环境清单与压缩包（\`id: 60\` & \`id: 65\`，共 ${manifest.environment_file_count} 个实体文件）`,
    '',
    `- 压缩包路径：\`${manifest.environment_zip_relative_path}\`（\`${manifest.environment_zip_size_bytes}\` bytes，SHA-256: \`${manifest.environment_zip_sha256}\`）`,
    '',
    `## 组件 5：标准答案说明与参考成品（\`id: 61\`，共 ${manifest.reference_files.length} 个独立文件）`,
    '',
    '| 文件名 | 大小 (bytes) | SHA-256（前16位） |',
    '| --- | ---: | --- |',
    ...manifest.reference_files.map(
      (f) => `| \`${f.filename}\` | ${f.size_bytes} | \`${f.sha256.slice(0, 16)}\` |`,
    ),
    '',
    '## 组件 6：答复要点（`id: 64`，' +
      `${manifest.answer_points_count} 条，总权重 ${manifest.answer_points_weight_sum} 分）`,
    '',
    '| 序号 | 分类 | 权重 | 内容摘要 |',
    '| --- | --- | ---: | --- |',
    ...manifest.answer_points.map((pt, i) => {
      const compact = pt.content.replace(/\s+/g, ' ').trim();
      const preview = compact.length > 90 ? `${compact.slice(0, 87)}...` : compact;
      return `| ${i + 1} | ${pt.type} | ${pt.weight} | ${preview.replace(/\|/g, '\\|')} |`;
    }),
    '',
  ];
  return lines.join('\n');
}
