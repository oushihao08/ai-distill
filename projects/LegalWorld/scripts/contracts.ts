/**
 * 职责：定义 LegalWorld - Litigation Bench（V1.0）7 组件任务包的数据契约、官方精确枚举、
 * 确定性外壳校验器（严禁内容语义正则/词频/字数评分），以及零依赖确定性 YAML 序列化函数。
 *
 * 关键入口：`extractLegalWorldPackage()`、`validateLegalWorldPackageContract()`、`serializeYaml()`、
 * `assertSafeRelativePath()`、`sanitizeCaseId()`、`sha256Hex()`。
 * 副作用：无文件读写副作用（纯数据校验与序列化）。
 */
import { createHash } from 'node:crypto';
import { extname } from 'node:path';

export const LEGALWORLD_PACKAGE_SCHEMA_VERSION = 'legalworld_litigation.v1';
export const LEGALWORLD_PACKAGE_START_DELIMITER = '<<<LEGALWORLD_PACKAGE_JSON';
export const LEGALWORLD_PACKAGE_END_DELIMITER = 'LEGALWORLD_PACKAGE_JSON>>>';

export const LEGALWORLD_DOMAINS = [
  '通用民事及商事诉讼',
  '行政诉讼',
  '刑事诉讼',
  '诉前咨询及附加程序',
] as const;

export const LEGALWORLD_HORIZON_MODES = ['Type A', 'Type B', 'Type C'] as const;

export const LEGALWORLD_WORKSPACE_CATEGORIES = [
  'core',
  'supporting',
  'confuser',
  'ambient',
  'templates',
] as const;

export const LEGALWORLD_EVENT_MECHANISMS = [
  'scheduled_release',
  'conditional_trigger',
  'decision_branch',
  'external_disruption',
] as const;

export const LEGALWORLD_TOOL_IDS = [
  'file_search_dms',
  'email_messaging',
  'legal_research',
  'court_portal_simulator',
  'python_spreadsheet',
  'document_editor',
  'calendar_task_manager',
  'secure_evidence_viewer',
] as const;

export const LEGALWORLD_TOOL_LAYERS = [
  'deterministic',
  'simulated_external',
  'controlled_execution',
] as const;

export const LEGALWORLD_SCORING_DIMENSIONS = [
  '指令遵循与任务理解',
  '法律专业性与交付物内容质量',
  '证据分析与跨文件一致性',
  '长期记忆与状态管理',
  '主动规划与交互',
  '工具使用与 Sandbox 执行',
  '文书规范、可读性与可追溯性',
] as const;

export const LEGALWORLD_DEFAULT_DIMENSION_WEIGHTS: Record<LegalWorldScoringDimension, number> = {
  '指令遵循与任务理解': 10,
  '法律专业性与交付物内容质量': 25,
  '证据分析与跨文件一致性': 15,
  '长期记忆与状态管理': 15,
  '主动规划与交互': 15,
  '工具使用与 Sandbox 执行': 10,
  '文书规范、可读性与可追溯性': 10,
};

export const LEGALWORLD_METRICS = [
  'end_to_end_completion_rate',
  'checkpoint_pass_rate',
  'state_consistency_rate',
  'proactive_action_recall',
  'revision_accuracy',
  'tool_execution_success',
  'critical_failure_rate',
] as const;

export const LEGALWORLD_EVALUATION_MODES = ['deterministic', 'expert', 'cross_horizon'] as const;

export const LEGALWORLD_CRITICAL_FAILURE_POLICIES = ['zero_total', 'cap', 'flag_only'] as const;

export const LEGALWORLD_REQUIRED_EXPERIMENT_IDS = [
  'persistent_memory',
  'full_history_baseline',
] as const;

export const LEGALWORLD_WORKSPACE_FORMATS = ['text', 'md', 'docx', 'xlsx'] as const;

export type LegalWorldDomain = (typeof LEGALWORLD_DOMAINS)[number];
export type LegalWorldHorizonMode = (typeof LEGALWORLD_HORIZON_MODES)[number];
export type LegalWorldWorkspaceCategory = (typeof LEGALWORLD_WORKSPACE_CATEGORIES)[number];
export type LegalWorldEventMechanism = (typeof LEGALWORLD_EVENT_MECHANISMS)[number];
export type LegalWorldToolId = (typeof LEGALWORLD_TOOL_IDS)[number];
export type LegalWorldToolLayer = (typeof LEGALWORLD_TOOL_LAYERS)[number];
export type LegalWorldScoringDimension = (typeof LEGALWORLD_SCORING_DIMENSIONS)[number];
export type LegalWorldMetric = (typeof LEGALWORLD_METRICS)[number];
export type LegalWorldEvaluationMode = (typeof LEGALWORLD_EVALUATION_MODES)[number];
export type LegalWorldCriticalFailurePolicy = (typeof LEGALWORLD_CRITICAL_FAILURE_POLICIES)[number];
export type LegalWorldWorkspaceFormat = (typeof LEGALWORLD_WORKSPACE_FORMATS)[number];

export interface LegalWorldXlsxCellFormula {
  formula: string;
  cached_value: number | null;
}

export type LegalWorldXlsxCell = string | number | boolean | null | LegalWorldXlsxCellFormula;

export interface LegalWorldXlsxSheet {
  name: string;
  columns: string[];
  rows: LegalWorldXlsxCell[][];
}

export interface LegalWorldWorkflowStage {
  day: string;
  trigger: string;
  inputs: string[];
  tasks: string[];
  deliverables_and_state: string;
  branches_and_recovery: string;
}

export interface LegalWorldBlueprint {
  role: string;
  client_stance: string;
  virtual_timeline_summary: string;
  workflow_overview: string;
  stage_scope_note?: string;
  runtime_boundary?: string;
  workflow_stages?: LegalWorldWorkflowStage[];
  target_capabilities: string[];
  boundaries: string[];
}

export interface LegalWorldInstructionEntry {
  day: string;
  filename: string;
  trigger_summary: string;
  content: string;
}

export interface LegalWorldWorkspaceFileEntry {
  path: string;
  category: LegalWorldWorkspaceCategory;
  format?: LegalWorldWorkspaceFormat;
  available_from: string;
  visibility: string;
  version: string;
  source: string;
  access_condition: string;
  summary?: string;
  content?: string;
  source_ref_title?: string;
  attachment_index?: number;
  doc_index?: number;
  xlsx_sheets?: LegalWorldXlsxSheet[];
}

export interface LegalWorldEventEntry {
  id: string;
  mechanism: LegalWorldEventMechanism;
  day: string;
  trigger_condition: string;
  released_files?: string[];
  unlocked_instructions?: string[];
  expected_state_change: string;
  fallback_if_untriggered?: string;
  alternative_paths?: string[];
}

export interface LegalWorldToolMockFixture {
  id: string;
  trigger_pattern: string;
  required_auth: string;
  response_status: string;
  response_body: string;
  state_mutation: string;
  audit_log_entry: string;
  available_from?: string;
  effective_date?: string;
}

export interface LegalWorldToolSpecEntry {
  tool_id: LegalWorldToolId;
  layer: LegalWorldToolLayer;
  public_interface: string;
  permissions: string;
  expected_side_effects: string;
  failure_conditions: string[];
  hidden_rules?: string;
  mock_fixtures?: LegalWorldToolMockFixture[];
}

export interface LegalWorldCheckpointEntry {
  id: string;
  day: string;
  type: string;
  description: string;
  expected_outcome: string;
  verification_method: string;
  weight: number;
  alternative_paths?: string[];
  critical?: boolean;
}

export interface LegalWorldDeliverableSummary {
  day: string;
  filename: string;
  purpose: string;
}

export interface LegalWorldRevisionLedgerEntry {
  event_id: string;
  must_revise: string[];
  must_preserve: string[];
}

export interface LegalWorldToolTraceStep {
  day: string;
  tool_id: LegalWorldToolId;
  operation: string;
  target: string;
  outcome_summary: string;
  state_change: string;
}

export interface LegalWorldReferenceCompletion {
  deliverables_summary: LegalWorldDeliverableSummary[];
  reference_trajectory: string[];
  reference_tool_trace?: LegalWorldToolTraceStep[];
  alternative_paths: string[];
  revision_ledger?: LegalWorldRevisionLedgerEntry[];
}

export interface LegalWorldDimensionWeight {
  dimension: LegalWorldScoringDimension;
  weight: number;
}

export interface LegalWorldRubricItem {
  id: string;
  dimension: LegalWorldScoringDimension;
  criterion: string;
  max_score: number;
  evaluation_mode: LegalWorldEvaluationMode;
  linked_checkpoints?: string[];
}

export interface LegalWorldCriticalFailureRule {
  id: string;
  category: string;
  trigger: string;
  scoring_policy: LegalWorldCriticalFailurePolicy;
  score_cap?: number;
  note?: string;
}

export interface LegalWorldExperimentCondition {
  id: string;
  name: string;
  description: string;
}

export interface LegalWorldEvaluationManifest {
  experiment_conditions: LegalWorldExperimentCondition[];
  metrics: LegalWorldMetric[];
  efficiency_metrics?: string[];
  state_invariants?: string[];
  required_stages?: string[];
  proactive_actions?: string[];
  measurement?: string;
  runtime_verification_notes?: string;
}

export interface LegalWorldAuthorPackage {
  schema_version: typeof LEGALWORLD_PACKAGE_SCHEMA_VERSION;
  case_id: string;
  title: string;
  domain: LegalWorldDomain;
  secondary_tags?: string[];
  horizon_mode: LegalWorldHorizonMode;
  blueprint: LegalWorldBlueprint;
  instructions: LegalWorldInstructionEntry[];
  workspace_files: LegalWorldWorkspaceFileEntry[];
  events: LegalWorldEventEntry[];
  tools: LegalWorldToolSpecEntry[];
  checkpoints: LegalWorldCheckpointEntry[];
  reference_completion: LegalWorldReferenceCompletion;
  rubrics: {
    dimensions: LegalWorldDimensionWeight[];
    items: LegalWorldRubricItem[];
    critical_failures: LegalWorldCriticalFailureRule[];
  };
  evaluation_manifest: LegalWorldEvaluationManifest;
}

export interface TopLevelRubricItem {
  id: string;
  criterion?: string;
  max_score: number;
}

export interface DraftHeader {
  industry_l1?: string;
  industry_l2?: string;
  task_form?: string;
  occupation_l1?: string;
  occupation_l2?: string;
  [key: string]: unknown;
}

export interface DraftResultPayload {
  task_name?: string;
  task_type?: string;
  header?: DraftHeader;
  question?: string;
  rubric?: TopLevelRubricItem[];
  answer_approach?: string;
  reference_answer?: string;
  reference_files?: unknown[];
  attachment_ids?: string[];
  answer_requirements?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ValidationIssue {
  field: string;
  message: string;
}

export function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function sanitizeCaseId(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned) {
    throw new Error(`case_id 无效: ${raw}`);
  }
  return cleaned;
}

export function assertSafeRelativePath(relPath: string, label: string): string {
  if (typeof relPath !== 'string') {
    throw new Error(`${label} 必须是字符串`);
  }
  const normalized = relPath.trim().replaceAll('\\', '/');
  if (!normalized) {
    throw new Error(`${label} 不能为空`);
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`${label} 必须为相对路径: ${relPath}`);
  }
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`${label} 含非法路径段（禁止空段、. 或 ..）: ${relPath}`);
  }
  if (/[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error(`${label} 含非法控制字符: ${relPath}`);
  }
  return normalized;
}

export function normalizeLookupTitle(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

export function extractLegalWorldPackage(answerApproach: string): LegalWorldAuthorPackage {
  if (typeof answerApproach !== 'string') {
    throw new Error('answer_approach 缺失或非字符串');
  }
  const startIdx = answerApproach.indexOf(LEGALWORLD_PACKAGE_START_DELIMITER);
  if (startIdx === -1) {
    throw new Error(`answer_approach 缺少起始分隔符 ${LEGALWORLD_PACKAGE_START_DELIMITER}`);
  }
  const afterStart = startIdx + LEGALWORLD_PACKAGE_START_DELIMITER.length;
  const endIdx = answerApproach.indexOf(LEGALWORLD_PACKAGE_END_DELIMITER, afterStart);
  if (endIdx === -1) {
    throw new Error(`answer_approach 缺少结束分隔符 ${LEGALWORLD_PACKAGE_END_DELIMITER}`);
  }
  const rawJson = answerApproach.slice(afterStart, endIdx).trim();
  if (!rawJson) {
    throw new Error('LEGALWORLD_PACKAGE_JSON 内容为空');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `LEGALWORLD_PACKAGE_JSON 无法解析为合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LEGALWORLD_PACKAGE_JSON 顶层必须是 JSON 对象');
  }
  return parsed as LegalWorldAuthorPackage;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

// 与 shared/reference-files.ts 对齐的 Excel 白名单函数（禁外部工作簿/DDE/宏/网络调用）。
const XLSX_ALLOWED_FUNCTIONS = new Set([
  'ABS','AND','AVERAGE','AVERAGEIF','AVERAGEIFS','CEILING','CHOOSE','COUNT','COUNTA','COUNTBLANK',
  'COUNTIF','COUNTIFS','DATE','DATEDIF','DAY','DAYS','EDATE','EOMONTH','EXACT','FALSE','FLOOR',
  'HLOOKUP','IF','IFERROR','IFNA','INDEX','INT','ISBLANK','ISERROR','ISNA','ISNUMBER','ISTEXT',
  'LEFT','LEN','LOOKUP','MATCH','MAX','MID','MIN','MOD','MONTH','NETWORKDAYS','NOT','OR','POWER',
  'PRODUCT','RIGHT','ROUND','ROUNDDOWN','ROUNDUP','SIGN','SUBTOTAL','SUM','SUMIF','SUMIFS',
  'SUMPRODUCT','TEXT','TRUE','TRUNC','VALUE','VLOOKUP','WEEKDAY','WORKDAY','YEAR','YEARFRAC',
]);

function validateXlsxSheets(sheets: unknown, fieldPrefix: string, fail: (field: string, msg: string) => void): void {
  if (!Array.isArray(sheets) || sheets.length === 0) {
    fail(fieldPrefix, '必须提供至少 1 张结构化工作表');
    return;
  }
  const names = new Set<string>();
  for (const [si, rawSheet] of sheets.entries()) {
    const s = rawSheet as Record<string, unknown>;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      fail(`${fieldPrefix}[${si}]`, '工作表必须为对象');
      continue;
    }
    if (
      !isNonEmptyString(s.name) ||
      s.name.length > 31 ||
      s.name !== s.name.trim() ||
      /[\\/?*\[\]:\x00-\x1f]|^'|'$/.test(s.name)
    ) {
      fail(`${fieldPrefix}[${si}].name`, '工作表名称非空、无首尾空格或单引号、不超过 31 字符且不含非法符号');
    } else if (names.has(s.name.normalize().toLowerCase())) {
      fail(`${fieldPrefix}[${si}].name`, `工作表名称重复: ${s.name}`);
    } else {
      names.add(s.name.normalize().toLowerCase());
    }
    if (!Array.isArray(s.columns) || s.columns.length === 0 || s.columns.length > 16_384 || !s.columns.every((c) => isNonEmptyString(c) && c.length <= 30_000)) {
      fail(`${fieldPrefix}[${si}].columns`, '必须为 1..16384 个非空字符串（每项 <= 30000 字符）');
      continue;
    }
    if (new Set(s.columns).size !== s.columns.length) {
      fail(`${fieldPrefix}[${si}].columns`, '列名不能重复');
    }
    if (!Array.isArray(s.rows) || s.rows.length === 0 || s.rows.length >= 1_048_576) {
      fail(`${fieldPrefix}[${si}].rows`, '至少须包含 1 行数据且小于 1048576 行');
      continue;
    }
    for (const [ri, row] of s.rows.entries()) {
      if (!Array.isArray(row) || row.length !== s.columns.length) {
        fail(`${fieldPrefix}[${si}].rows[${ri}]`, `行宽度须等于列数 ${s.columns.length}`);
        continue;
      }
      for (const [ci, cell] of row.entries()) {
        if (cell === null || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell))) {
          continue;
        }
        if (typeof cell === 'string' && cell.length <= 30_000) {
          continue;
        }
        if (cell && typeof cell === 'object' && !Array.isArray(cell)) {
          const cf = cell as Record<string, unknown>;
          if (
            Object.keys(cf).length === 2 &&
            isNonEmptyString(cf.formula) &&
            (cf.cached_value === null || (typeof cf.cached_value === 'number' && Number.isFinite(cf.cached_value)))
          ) {
            const expr = cf.formula.replace(/^=/, '');
            if (expr.trim() && expr.length <= 8192 && !/[\x00-\x1f\[\]|\\#]/.test(expr)) {
              const tokens = expr.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'!/g, '0');
              if (!/["']/.test(tokens)) {
                let fnOk = true;
                for (const call of tokens.matchAll(/([^\s()+\-*\/^&,=<>%;:]+)\s*\(/gu)) {
                  if (!XLSX_ALLOWED_FUNCTIONS.has(call[1]!.toUpperCase())) {
                    fnOk = false;
                    break;
                  }
                }
                if (fnOk) continue;
              }
            }
          }
        }
        fail(`${fieldPrefix}[${si}].rows[${ri}][${ci}]`, '单元格仅支持 <=30000 字符的 string/number/boolean/null 或白名单 {formula, cached_value}');
      }
    }
  }
}

export function validateLegalWorldPackageContract(
  pkg: unknown,
  topLevelDraft?: DraftResultPayload,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const fail = (field: string, message: string) => issues.push({ field, message });

  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    fail('package', '任务包必须是 JSON 对象');
    return issues;
  }
  const p = pkg as Record<string, unknown>;

  if (p.schema_version !== LEGALWORLD_PACKAGE_SCHEMA_VERSION) {
    fail('schema_version', `必须为 ${LEGALWORLD_PACKAGE_SCHEMA_VERSION}（当前: ${String(p.schema_version)}）`);
  }
  if (!isNonEmptyString(p.case_id)) {
    fail('case_id', '不能为空');
  } else {
    try {
      sanitizeCaseId(p.case_id);
    } catch {
      fail('case_id', `含非法字符: ${p.case_id}`);
    }
  }
  if (!isNonEmptyString(p.title)) fail('title', '不能为空');
  if (!LEGALWORLD_DOMAINS.includes(p.domain as LegalWorldDomain)) {
    fail('domain', `非法领域枚举: ${String(p.domain)}`);
  }
  if (!LEGALWORLD_HORIZON_MODES.includes(p.horizon_mode as LegalWorldHorizonMode)) {
    fail('horizon_mode', `非法长时点模式枚举: ${String(p.horizon_mode)}`);
  }
  if (p.secondary_tags !== undefined && !isStringArray(p.secondary_tags)) {
    fail('secondary_tags', '必须为字符串数组');
  }

  // Top-level draft 必填字段确定性检查（传入 draft 时核对必填字段，禁静默漏检）
  if (topLevelDraft) {
    for (const topKey of ['task_name', 'task_type', 'question'] as const) {
      if (!isNonEmptyString(topLevelDraft[topKey])) {
        fail(`draft.${topKey}`, '不能为空');
      }
    }
    if (!Array.isArray(topLevelDraft.attachment_ids)) {
      fail('draft.attachment_ids', '必须为字符串数组');
    }
    // Step 8 交付载荷（server/publishing/jobs.ts）不透传 answer_requirements；仅在字段存在时（如沙盒 result.json）校验其为对象。
    if (
      topLevelDraft.answer_requirements !== undefined &&
      (!topLevelDraft.answer_requirements || typeof topLevelDraft.answer_requirements !== 'object' || Array.isArray(topLevelDraft.answer_requirements))
    ) {
      fail('draft.answer_requirements', '必须为对象');
    }
    const h = topLevelDraft.header as Record<string, unknown> | undefined;
    if (!h || typeof h !== 'object' || Array.isArray(h)) {
      fail('draft.header', '缺失或非对象');
    } else {
      for (const hk of ['industry_l1', 'industry_l2', 'task_form', 'occupation_l1', 'occupation_l2']) {
        if (!isNonEmptyString(h[hk])) fail(`draft.header.${hk}`, '不能为空');
      }
    }
    if (!Array.isArray(topLevelDraft.rubric)) {
      fail('draft.rubric', '缺失或非数组');
    }
  }

  // 01 Blueprint
  const bp = p.blueprint as Record<string, unknown> | undefined;
  if (!bp || typeof bp !== 'object' || Array.isArray(bp)) {
    fail('blueprint', '缺失或非对象');
  } else {
    for (const k of ['role', 'client_stance', 'virtual_timeline_summary', 'workflow_overview']) {
      if (!isNonEmptyString(bp[k])) fail(`blueprint.${k}`, '不能为空');
    }
    if (!Array.isArray(bp.target_capabilities) || bp.target_capabilities.length === 0 || !isStringArray(bp.target_capabilities)) {
      fail('blueprint.target_capabilities', '必须为非空字符串数组');
    }
    if (!Array.isArray(bp.boundaries) || bp.boundaries.length === 0 || !isStringArray(bp.boundaries)) {
      fail('blueprint.boundaries', '必须为非空字符串数组');
    }
    if (bp.stage_scope_note !== undefined && !isNonEmptyString(bp.stage_scope_note)) {
      fail('blueprint.stage_scope_note', '如提供须为非空字符串');
    }
    if (bp.runtime_boundary !== undefined && !isNonEmptyString(bp.runtime_boundary)) {
      fail('blueprint.runtime_boundary', '如提供须为非空字符串');
    }
    if (bp.workflow_stages !== undefined) {
      if (!Array.isArray(bp.workflow_stages) || bp.workflow_stages.length === 0) {
        fail('blueprint.workflow_stages', '如提供须为非空数组');
      } else {
        for (const [si, rawStage] of bp.workflow_stages.entries()) {
          const st = rawStage as Record<string, unknown>;
          if (!st || typeof st !== 'object' || Array.isArray(st)) {
            fail(`blueprint.workflow_stages[${si}]`, '必须为对象');
            continue;
          }
          for (const sk of ['day', 'trigger', 'deliverables_and_state', 'branches_and_recovery']) {
            if (!isNonEmptyString(st[sk])) {
              fail(`blueprint.workflow_stages[${si}].${sk}`, '不能为空');
            }
          }
          for (const ak of ['inputs', 'tasks']) {
            if (!Array.isArray(st[ak]) || st[ak].length === 0 || !isStringArray(st[ak]) || !st[ak].every((v: string) => isNonEmptyString(v))) {
              fail(`blueprint.workflow_stages[${si}].${ak}`, '必须为非空字符串数组且不含空项');
            }
          }
        }
      }
    }
  }

  // 03 Instructions（确定性结构：至少 2 个不同时点）
  const instructions = p.instructions;
  if (!Array.isArray(instructions) || instructions.length < 2) {
    fail('instructions', '至少需要 2 条不同时点指令');
  } else {
    const distinctDays = new Set<string>();
    const filenames = new Set<string>();
    for (const [i, item] of instructions.entries()) {
      const e = item as Record<string, unknown>;
      if (!e || typeof e !== 'object') {
        fail(`instructions[${i}]`, '必须为对象');
        continue;
      }
      if (!isNonEmptyString(e.day)) {
        fail(`instructions[${i}].day`, '不能为空');
      } else {
        distinctDays.add(e.day.trim());
      }
      if (!isNonEmptyString(e.filename)) {
        fail(`instructions[${i}].filename`, '不能为空');
      } else {
        try {
          const safeName = assertSafeRelativePath(e.filename, `instructions[${i}].filename`);
          if (safeName.includes('/')) {
            fail(`instructions[${i}].filename`, `指令文件名不可含子目录: ${e.filename}`);
          } else if (filenames.has(safeName)) {
            fail(`instructions[${i}].filename`, `指令文件名重复: ${safeName}`);
          } else {
            filenames.add(safeName);
          }
        } catch (err) {
          fail(`instructions[${i}].filename`, err instanceof Error ? err.message : String(err));
        }
      }
      if (!isNonEmptyString(e.trigger_summary)) fail(`instructions[${i}].trigger_summary`, '不能为空');
      if (!isNonEmptyString(e.content)) fail(`instructions[${i}].content`, '不能为空');
    }
    if (distinctDays.size < 2) {
      fail('instructions', `必须包含至少 2 个不同虚拟时点（当前仅 ${distinctDays.size} 个）`);
    }
  }

  // 02 Workspace files（五类枚举 + 5 项时间权限元数据 + 路径安全 + 真实格式护栏）
  const wsFiles = p.workspace_files;
  if (!Array.isArray(wsFiles) || wsFiles.length === 0) {
    fail('workspace_files', '不能为空');
  } else {
    const seenPaths = new Set<string>();
    for (const [i, item] of wsFiles.entries()) {
      const f = item as Record<string, unknown>;
      if (!f || typeof f !== 'object') {
        fail(`workspace_files[${i}]`, '必须为对象');
        continue;
      }
      if (!LEGALWORLD_WORKSPACE_CATEGORIES.includes(f.category as LegalWorldWorkspaceCategory)) {
        fail(`workspace_files[${i}].category`, `非法材料类别枚举: ${String(f.category)}`);
      }
      let safeRel = '';
      if (!isNonEmptyString(f.path)) {
        fail(`workspace_files[${i}].path`, '不能为空');
      } else {
        try {
          safeRel = assertSafeRelativePath(f.path, `workspace_files[${i}].path`);
          if (seenPaths.has(safeRel)) {
            fail(`workspace_files[${i}].path`, `路径重复: ${safeRel}`);
          }
          seenPaths.add(safeRel);
          const expectedPrefix = `${String(f.category)}/`;
          if (LEGALWORLD_WORKSPACE_CATEGORIES.includes(f.category as LegalWorldWorkspaceCategory) && !safeRel.startsWith(expectedPrefix)) {
            fail(`workspace_files[${i}].path`, `路径须位于 ${expectedPrefix} 目录下（当前: ${safeRel}）`);
          }
        } catch (err) {
          fail(`workspace_files[${i}].path`, err instanceof Error ? err.message : String(err));
        }
      }
      for (const metaKey of ['available_from', 'visibility', 'version', 'source', 'access_condition']) {
        if (!isNonEmptyString(f[metaKey])) {
          fail(`workspace_files[${i}].${metaKey}`, '缺少必填时间权限元数据');
        }
      }
      if (f.format !== undefined && !LEGALWORLD_WORKSPACE_FORMATS.includes(f.format as LegalWorldWorkspaceFormat)) {
        fail(`workspace_files[${i}].format`, `非法文件格式枚举: ${String(f.format)}`);
      }
      if (f.attachment_index !== undefined && !isPositiveInteger(f.attachment_index)) {
        fail(`workspace_files[${i}].attachment_index`, '须为 1 起正整数');
      }
      if (f.doc_index !== undefined && !isPositiveInteger(f.doc_index)) {
        fail(`workspace_files[${i}].doc_index`, '须为 1 起正整数');
      }

      const ext = safeRel ? extname(safeRel).toLowerCase() : '';
      const isXlsx = ext === '.xlsx' || f.format === 'xlsx';
      if (isXlsx) {
        if (ext !== '.xlsx') {
          fail(`workspace_files[${i}].path`, `format 为 xlsx 时路径须以 .xlsx 结尾（当前: ${safeRel}）`);
        }
        validateXlsxSheets(f.xlsx_sheets, `workspace_files[${i}].xlsx_sheets`, fail);
      } else {
        const hasSource =
          isNonEmptyString(f.content) ||
          isNonEmptyString(f.source_ref_title) ||
          isPositiveInteger(f.attachment_index) ||
          isPositiveInteger(f.doc_index);
        if (!hasSource) {
          fail(`workspace_files[${i}]`, '必须提供 content、source_ref_title、attachment_index 或 doc_index 之一');
        }
      }
    }
  }

  // Events
  const events = p.events;
  if (!Array.isArray(events) || events.length === 0) {
    fail('events', '不能为空');
  } else {
    const ids = new Set<string>();
    for (const [i, item] of events.entries()) {
      const ev = item as Record<string, unknown>;
      if (!ev || typeof ev !== 'object') {
        fail(`events[${i}]`, '必须为对象');
        continue;
      }
      if (!isNonEmptyString(ev.id)) {
        fail(`events[${i}].id`, '不能为空');
      } else if (ids.has(ev.id)) {
        fail(`events[${i}].id`, `事件 ID 重复: ${ev.id}`);
      } else {
        ids.add(ev.id);
      }
      if (!LEGALWORLD_EVENT_MECHANISMS.includes(ev.mechanism as LegalWorldEventMechanism)) {
        fail(`events[${i}].mechanism`, `非法事件机制枚举: ${String(ev.mechanism)}`);
      }
      for (const k of ['day', 'trigger_condition', 'expected_state_change']) {
        if (!isNonEmptyString(ev[k])) fail(`events[${i}].${k}`, '不能为空');
      }
      if (ev.released_files !== undefined) {
        if (!isStringArray(ev.released_files)) {
          fail(`events[${i}].released_files`, '必须为字符串数组');
        } else {
          for (const rf of ev.released_files) {
            try {
              assertSafeRelativePath(rf, `events[${i}].released_files`);
            } catch (err) {
              fail(`events[${i}].released_files`, err instanceof Error ? err.message : String(err));
            }
          }
        }
      }
      if (ev.unlocked_instructions !== undefined && !isStringArray(ev.unlocked_instructions)) {
        fail(`events[${i}].unlocked_instructions`, '必须为字符串数组');
      }
      if (ev.alternative_paths !== undefined && !isStringArray(ev.alternative_paths)) {
        fail(`events[${i}].alternative_paths`, '必须为字符串数组');
      }
    }
  }

  // 04 Tools（含可选结构化 mock_fixtures 校验）
  const tools = p.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    fail('tools', '至少须声明 1 类工具');
  } else {
    const toolIds = new Set<string>();
    for (const [i, item] of tools.entries()) {
      const t = item as Record<string, unknown>;
      if (!t || typeof t !== 'object') {
        fail(`tools[${i}]`, '必须为对象');
        continue;
      }
      if (!LEGALWORLD_TOOL_IDS.includes(t.tool_id as LegalWorldToolId)) {
        fail(`tools[${i}].tool_id`, `非法工具枚举: ${String(t.tool_id)}`);
      } else if (toolIds.has(t.tool_id as string)) {
        fail(`tools[${i}].tool_id`, `工具 ID 重复: ${String(t.tool_id)}`);
      } else {
        toolIds.add(t.tool_id as string);
      }
      if (!LEGALWORLD_TOOL_LAYERS.includes(t.layer as LegalWorldToolLayer)) {
        fail(`tools[${i}].layer`, `非法工具层级枚举: ${String(t.layer)}`);
      }
      for (const k of ['public_interface', 'permissions', 'expected_side_effects']) {
        if (!isNonEmptyString(t[k])) fail(`tools[${i}].${k}`, '不能为空');
      }
      if (!Array.isArray(t.failure_conditions) || !isStringArray(t.failure_conditions)) {
        fail(`tools[${i}].failure_conditions`, '必须为字符串数组');
      }
      if (t.mock_fixtures !== undefined) {
        if (!Array.isArray(t.mock_fixtures)) {
          fail(`tools[${i}].mock_fixtures`, '必须为数组');
        } else {
          const fixIds = new Set<string>();
          for (const [fi, rawFix] of t.mock_fixtures.entries()) {
            const fix = rawFix as Record<string, unknown>;
            if (!fix || typeof fix !== 'object' || Array.isArray(fix)) {
              fail(`tools[${i}].mock_fixtures[${fi}]`, '必须为对象');
              continue;
            }
            if (!isNonEmptyString(fix.id)) {
              fail(`tools[${i}].mock_fixtures[${fi}].id`, '不能为空');
            } else if (fixIds.has(fix.id)) {
              fail(`tools[${i}].mock_fixtures[${fi}].id`, `fixture ID 重复: ${fix.id}`);
            } else {
              fixIds.add(fix.id);
            }
            for (const fk of ['trigger_pattern', 'required_auth', 'response_status', 'response_body', 'state_mutation', 'audit_log_entry']) {
              if (!isNonEmptyString(fix[fk])) {
                fail(`tools[${i}].mock_fixtures[${fi}].${fk}`, '不能为空');
              }
            }
            if (fix.available_from !== undefined && !isNonEmptyString(fix.available_from)) {
              fail(`tools[${i}].mock_fixtures[${fi}].available_from`, '如提供须为非空字符串');
            }
            if (fix.effective_date !== undefined && !isNonEmptyString(fix.effective_date)) {
              fail(`tools[${i}].mock_fixtures[${fi}].effective_date`, '如提供须为非空字符串');
            }
          }
        }
      }
    }
  }

  // 05 Checkpoints
  const checkpoints = p.checkpoints;
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) {
    fail('checkpoints', '不能为空');
  } else {
    const cpIds = new Set<string>();
    for (const [i, item] of checkpoints.entries()) {
      const cp = item as Record<string, unknown>;
      if (!cp || typeof cp !== 'object') {
        fail(`checkpoints[${i}]`, '必须为对象');
        continue;
      }
      if (!isNonEmptyString(cp.id)) {
        fail(`checkpoints[${i}].id`, '不能为空');
      } else if (cpIds.has(cp.id)) {
        fail(`checkpoints[${i}].id`, `检查点 ID 重复: ${cp.id}`);
      } else {
        cpIds.add(cp.id);
      }
      for (const k of ['day', 'type', 'description', 'expected_outcome', 'verification_method']) {
        if (!isNonEmptyString(cp[k])) fail(`checkpoints[${i}].${k}`, '不能为空');
      }
      if (!isNonNegativeNumber(cp.weight)) {
        fail(`checkpoints[${i}].weight`, '须为非负有限数值');
      }
    }
  }

  // 06 Reference Completion
  const ref = p.reference_completion as Record<string, unknown> | undefined;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    fail('reference_completion', '缺失或非对象');
  } else {
    if (!Array.isArray(ref.deliverables_summary) || ref.deliverables_summary.length === 0) {
      fail('reference_completion.deliverables_summary', '不能为空');
    } else {
      for (const [i, d] of ref.deliverables_summary.entries()) {
        const entry = d as Record<string, unknown>;
        if (!entry || !isNonEmptyString(entry.day) || !isNonEmptyString(entry.filename) || !isNonEmptyString(entry.purpose)) {
          fail(`reference_completion.deliverables_summary[${i}]`, '须含非空 day、filename、purpose');
        }
      }
    }
    if (!Array.isArray(ref.reference_trajectory) || ref.reference_trajectory.length === 0 || !isStringArray(ref.reference_trajectory)) {
      fail('reference_completion.reference_trajectory', '必须为非空字符串数组');
    }
    if (!Array.isArray(ref.alternative_paths) || !isStringArray(ref.alternative_paths)) {
      fail('reference_completion.alternative_paths', '必须为字符串数组');
    }
    if (ref.reference_tool_trace !== undefined) {
      if (!Array.isArray(ref.reference_tool_trace)) {
        fail('reference_completion.reference_tool_trace', '必须为数组');
      } else {
        for (const [ti, rawStep] of ref.reference_tool_trace.entries()) {
          const step = rawStep as Record<string, unknown>;
          if (!step || typeof step !== 'object' || Array.isArray(step)) {
            fail(`reference_completion.reference_tool_trace[${ti}]`, '必须为对象');
            continue;
          }
          if (!LEGALWORLD_TOOL_IDS.includes(step.tool_id as LegalWorldToolId)) {
            fail(`reference_completion.reference_tool_trace[${ti}].tool_id`, `非法工具枚举: ${String(step.tool_id)}`);
          }
          for (const tk of ['day', 'operation', 'target', 'outcome_summary', 'state_change']) {
            if (!isNonEmptyString(step[tk])) {
              fail(`reference_completion.reference_tool_trace[${ti}].${tk}`, '不能为空');
            }
          }
        }
      }
    }
  }

  // 07 Rubrics
  const rubrics = p.rubrics as Record<string, unknown> | undefined;
  if (!rubrics || typeof rubrics !== 'object' || Array.isArray(rubrics)) {
    fail('rubrics', '缺失或非对象');
  } else {
    const dims = rubrics.dimensions;
    if (!Array.isArray(dims) || dims.length !== LEGALWORLD_SCORING_DIMENSIONS.length) {
      fail('rubrics.dimensions', `必须精确包含 ${LEGALWORLD_SCORING_DIMENSIONS.length} 个官方评分维度`);
    } else {
      const seenDims = new Set<string>();
      let dimSum = 0;
      for (const [i, item] of dims.entries()) {
        const d = item as Record<string, unknown>;
        if (!d || typeof d !== 'object') {
          fail(`rubrics.dimensions[${i}]`, '必须为对象');
          continue;
        }
        if (!LEGALWORLD_SCORING_DIMENSIONS.includes(d.dimension as LegalWorldScoringDimension)) {
          fail(`rubrics.dimensions[${i}].dimension`, `非法评分维度: ${String(d.dimension)}`);
        } else if (seenDims.has(d.dimension as string)) {
          fail(`rubrics.dimensions[${i}].dimension`, `评分维度重复: ${String(d.dimension)}`);
        } else {
          seenDims.add(d.dimension as string);
        }
        if (!isPositiveInteger(d.weight)) {
          fail(`rubrics.dimensions[${i}].weight`, '维度权重须为正整数');
        } else {
          dimSum += d.weight;
        }
      }
      if (dimSum !== 100) {
        fail('rubrics.dimensions', `7 维度权重之和必须为 100（当前: ${dimSum}）`);
      }
    }

    const items = rubrics.items;
    const innerPairs: { id: string; max_score: number }[] = [];
    if (!Array.isArray(items) || items.length === 0) {
      fail('rubrics.items', '不能为空');
    } else {
      const rIds = new Set<string>();
      let scoreSum = 0;
      for (const [i, item] of items.entries()) {
        const r = item as Record<string, unknown>;
        if (!r || typeof r !== 'object') {
          fail(`rubrics.items[${i}]`, '必须为对象');
          continue;
        }
        if (!isNonEmptyString(r.id)) {
          fail(`rubrics.items[${i}].id`, '不能为空');
        } else if (rIds.has(r.id)) {
          fail(`rubrics.items[${i}].id`, `评分项 ID 重复: ${r.id}`);
        } else {
          rIds.add(r.id);
        }
        if (!LEGALWORLD_SCORING_DIMENSIONS.includes(r.dimension as LegalWorldScoringDimension)) {
          fail(`rubrics.items[${i}].dimension`, `非法评分维度: ${String(r.dimension)}`);
        }
        if (!isNonEmptyString(r.criterion)) {
          fail(`rubrics.items[${i}].criterion`, '不能为空');
        }
        if (!isPositiveInteger(r.max_score)) {
          fail(`rubrics.items[${i}].max_score`, '分值须为正整数');
        } else {
          scoreSum += r.max_score;
          if (isNonEmptyString(r.id)) {
            innerPairs.push({ id: r.id, max_score: r.max_score });
          }
        }
        if (!LEGALWORLD_EVALUATION_MODES.includes(r.evaluation_mode as LegalWorldEvaluationMode)) {
          fail(`rubrics.items[${i}].evaluation_mode`, `非法评估方式枚举: ${String(r.evaluation_mode)}`);
        }
      }
      if (scoreSum !== 100) {
        fail('rubrics.items', `rubric max_score 总和必须等于 100（当前: ${scoreSum}）`);
      }
    }

    const cfs = rubrics.critical_failures;
    if (!Array.isArray(cfs)) {
      fail('rubrics.critical_failures', '必须为数组（可为空或列出严重错误规则）');
    } else {
      const cfIds = new Set<string>();
      for (const [i, item] of cfs.entries()) {
        const cf = item as Record<string, unknown>;
        if (!cf || typeof cf !== 'object') {
          fail(`rubrics.critical_failures[${i}]`, '必须为对象');
          continue;
        }
        if (!isNonEmptyString(cf.id)) {
          fail(`rubrics.critical_failures[${i}].id`, '不能为空');
        } else if (cfIds.has(cf.id)) {
          fail(`rubrics.critical_failures[${i}].id`, `Critical Failure ID 重复: ${cf.id}`);
        } else {
          cfIds.add(cf.id);
        }
        for (const k of ['category', 'trigger']) {
          if (!isNonEmptyString(cf[k])) fail(`rubrics.critical_failures[${i}].${k}`, '不能为空');
        }
        if (!LEGALWORLD_CRITICAL_FAILURE_POLICIES.includes(cf.scoring_policy as LegalWorldCriticalFailurePolicy)) {
          fail(`rubrics.critical_failures[${i}].scoring_policy`, `须显式声明为 zero_total / cap / flag_only`);
        } else if (cf.scoring_policy === 'cap') {
          if (typeof cf.score_cap !== 'number' || !Number.isInteger(cf.score_cap) || cf.score_cap < 0 || cf.score_cap >= 100) {
            fail(`rubrics.critical_failures[${i}].score_cap`, 'scoring_policy 为 cap 时须提供 0..99 整数 score_cap');
          }
        }
      }
    }

    if (topLevelDraft && Array.isArray(topLevelDraft.rubric)) {
      const topPairs = topLevelDraft.rubric.map((r) => ({ id: String(r.id ?? ''), max_score: Number(r.max_score) }));
      const topSum = topPairs.reduce((acc, r) => acc + (Number.isFinite(r.max_score) ? r.max_score : 0), 0);
      if (topSum !== 100) {
        fail('draft.rubric', `顶层 rubric 总分必须等于 100（当前: ${topSum}）`);
      }
      if (topPairs.length !== innerPairs.length) {
        fail('draft.rubric', `顶层 rubric 条数（${topPairs.length}）与内层（${innerPairs.length}）不一致`);
      } else {
        const innerMap = new Map(innerPairs.map((x) => [x.id, x.max_score]));
        for (const tp of topPairs) {
          if (!innerMap.has(tp.id)) {
            fail('draft.rubric', `顶层 rubric ID ${tp.id} 在内层不存在`);
          } else if (innerMap.get(tp.id) !== tp.max_score) {
            fail('draft.rubric', `rubric ID ${tp.id} 顶层分值（${tp.max_score}）与内层（${innerMap.get(tp.id)}）不一致`);
          }
        }
      }
    }
  }

  // Evaluation manifest
  const em = p.evaluation_manifest as Record<string, unknown> | undefined;
  if (!em || typeof em !== 'object' || Array.isArray(em)) {
    fail('evaluation_manifest', '缺失或非对象');
  } else {
    const conds = em.experiment_conditions;
    if (!Array.isArray(conds)) {
      fail('evaluation_manifest.experiment_conditions', '必须为数组');
    } else {
      const ids = new Set(
        conds
          .map((c) => (c && typeof c === 'object' ? String((c as Record<string, unknown>).id ?? '') : ''))
          .filter(Boolean),
      );
      for (const reqId of LEGALWORLD_REQUIRED_EXPERIMENT_IDS) {
        if (!ids.has(reqId)) {
          fail('evaluation_manifest.experiment_conditions', `必须包含实验条件 ${reqId}`);
        }
      }
    }
    const metrics = em.metrics;
    if (!Array.isArray(metrics) || !isStringArray(metrics)) {
      fail('evaluation_manifest.metrics', '必须为字符串数组');
    } else {
      const mSet = new Set(metrics);
      for (const reqMetric of LEGALWORLD_METRICS) {
        if (!mSet.has(reqMetric)) {
          fail('evaluation_manifest.metrics', `缺少官方指标 ${reqMetric}`);
        }
      }
    }
    if (em.runtime_verification_notes !== undefined && !isNonEmptyString(em.runtime_verification_notes)) {
      fail('evaluation_manifest.runtime_verification_notes', '如提供须为非空字符串');
    }
  }

  // 跨组件确定性引用完整性核对（纯 ID/路径集合核对，非语义审查）
  const validWsPaths = new Set<string>(
    Array.isArray(wsFiles)
      ? wsFiles
          .map((f) => (f && typeof f === 'object' && isNonEmptyString((f as Record<string, unknown>).path) ? String((f as Record<string, unknown>).path).trim().replaceAll('\\', '/') : ''))
          .filter(Boolean)
      : [],
  );
  const validInstNames = new Set<string>(
    Array.isArray(instructions)
      ? instructions
          .map((ins) => (ins && typeof ins === 'object' && isNonEmptyString((ins as Record<string, unknown>).filename) ? String((ins as Record<string, unknown>).filename).trim() : ''))
          .filter(Boolean)
      : [],
  );
  const validEventIds = new Set<string>(
    Array.isArray(events)
      ? events
          .map((ev) => (ev && typeof ev === 'object' && isNonEmptyString((ev as Record<string, unknown>).id) ? String((ev as Record<string, unknown>).id).trim() : ''))
          .filter(Boolean)
      : [],
  );
  const validCheckpointIds = new Set<string>(
    Array.isArray(checkpoints)
      ? checkpoints
          .map((cp) => (cp && typeof cp === 'object' && isNonEmptyString((cp as Record<string, unknown>).id) ? String((cp as Record<string, unknown>).id).trim() : ''))
          .filter(Boolean)
      : [],
  );

  if (Array.isArray(events)) {
    for (const [i, item] of events.entries()) {
      const ev = item as Record<string, unknown>;
      if (!ev || typeof ev !== 'object') continue;
      if (ev.mechanism === 'conditional_trigger' && !isNonEmptyString(ev.fallback_if_untriggered)) {
        fail(`events[${i}].fallback_if_untriggered`, 'conditional_trigger 事件必须定义 fallback_if_untriggered');
      }
      if (Array.isArray(ev.released_files)) {
        for (const rf of ev.released_files) {
          if (typeof rf === 'string' && !validWsPaths.has(rf.trim().replaceAll('\\', '/'))) {
            fail(`events[${i}].released_files`, `引用的文件未在 workspace_files 中定义: ${rf}`);
          }
        }
      }
      if (Array.isArray(ev.unlocked_instructions)) {
        for (const ui of ev.unlocked_instructions) {
          if (typeof ui === 'string' && !validInstNames.has(ui.trim())) {
            fail(`events[${i}].unlocked_instructions`, `引用的指令未在 instructions 中定义: ${ui}`);
          }
        }
      }
    }
  }
  if (rubrics && Array.isArray(rubrics.items)) {
    for (const [i, item] of rubrics.items.entries()) {
      const r = item as Record<string, unknown>;
      if (r && Array.isArray(r.linked_checkpoints)) {
        for (const cpId of r.linked_checkpoints) {
          if (typeof cpId === 'string' && !validCheckpointIds.has(cpId.trim())) {
            fail(`rubrics.items[${i}].linked_checkpoints`, `引用的检查点不存在: ${cpId}`);
          }
        }
      }
    }
  }
  if (ref && Array.isArray(ref.revision_ledger)) {
    for (const [i, entry] of ref.revision_ledger.entries()) {
      const rl = entry as Record<string, unknown>;
      if (rl && isNonEmptyString(rl.event_id) && !validEventIds.has(rl.event_id.trim())) {
        fail(`reference_completion.revision_ledger[${i}].event_id`, `引用的事件 ID 不存在: ${rl.event_id}`);
      }
    }
  }

  return issues;
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

/** 零外部依赖的确定性 YAML 序列化器（修复嵌套数组与特殊对象键转义）。 */
export function serializeYaml(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (value.includes('\n')) {
      const lines = value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
      return `|\n${lines.map((l) => `${'  '.repeat(indent + 1)}${l}`).join('\n')}`;
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value
      .map((item) => {
        if (Array.isArray(item)) {
          if (item.length === 0) return `${pad}- []`;
          return `${pad}-\n${serializeYaml(item, indent + 1)}`;
        }
        if (item !== null && typeof item === 'object') {
          const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
          if (entries.length === 0) return `${pad}- {}`;
          const [firstKey, firstVal] = entries[0]!;
          const firstRendered = serializeYaml(firstVal, indent + 2);
          const firstIsNested =
            firstVal !== null &&
            typeof firstVal === 'object' &&
            ((Array.isArray(firstVal) && firstVal.length > 0) ||
              (!Array.isArray(firstVal) && Object.keys(firstVal as Record<string, unknown>).length > 0));
          const firstLine = firstIsNested
            ? `${pad}- ${formatYamlKey(firstKey)}:\n${firstRendered}`
            : `${pad}- ${formatYamlKey(firstKey)}: ${firstRendered}`;
          const restLines = entries.slice(1).map(([k, v]) => {
            const rendered = serializeYaml(v, indent + 2);
            const isNested =
              v !== null &&
              typeof v === 'object' &&
              ((Array.isArray(v) && v.length > 0) || (!Array.isArray(v) && Object.keys(v as Record<string, unknown>).length > 0));
            return isNested ? `${pad}  ${formatYamlKey(k)}:\n${rendered}` : `${pad}  ${formatYamlKey(k)}: ${rendered}`;
          });
          return [firstLine, ...restLines].join('\n');
        }
        const rendered = serializeYaml(item, indent + 1);
        return `${pad}- ${rendered}`;
      })
      .join('\n');
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  return entries
    .map(([k, v]) => {
      const rendered = serializeYaml(v, indent + 1);
      const isNested =
        v !== null &&
        typeof v === 'object' &&
        ((Array.isArray(v) && v.length > 0) || (!Array.isArray(v) && Object.keys(v as Record<string, unknown>).length > 0));
      return isNested ? `${pad}${formatYamlKey(k)}:\n${rendered}` : `${pad}${formatYamlKey(k)}: ${rendered}`;
    })
    .join('\n');
}
