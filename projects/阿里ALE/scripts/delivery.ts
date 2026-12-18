/**
 * 职责：ALE 项目单题交付组装器与 ai-distill 第 8 步归档钩子。
 * 主要公开入口：
 *   1. `deliverFromWorkbench(input, outputParentDir)`：由 `server/publishing/project-delivery.ts` 在归档达标题目时自动以子进程调用；自动安全同步已验证的 staged `runs/`、`review/` 及同契约复评 `tests/grade.py`，并强制实跑动态反例与全量成功轨迹离线重评；
 *   2. CLI 模式：`bun projects/阿里ALE/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-task-dir <dir>] [--execute]`，直接将出题草稿与材料组装为第 7 节 `tasks/<task_id>/` 目录树并执行 `verify-task.ts`。
 * 副作用边界：仅向指定输出目录写入单题包、`check_records_<task_id>.json` 与诚实状态报告；拒绝任何符号链接；复用 `server/document-generation` 生成真实 OOXML `.docx` 与带活公式的 `.xlsx`；绝不伪造未执行的模型标定或买方接收状态。
 */
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../../shared/workflow-config';
import { buildDocx } from '../../../server/document-generation/docx';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import type { DeliveryInput } from '../../../server/publishing/project-delivery';
import { ALE_FORBIDDEN_FILENAMES, isSafeRelativePath, runAsyncCmd, sha256Hex } from './contracts';
import { resolveAleInputMaterials } from './docx-material';
import {
  ALE_V2_HARBOR_CANARY_GUID,
  buildCleanOrderV2GraderLibPy,
  buildOrderV2TestSh,
  compareAsciiCodepoint,
  ensureOrderV2TaskEvidence,
  auditOrderV2RuntimeEvidence,
  extractExistingCanaryGuid,
  finalizeOrderV2SingleTaskPackage,
  isOrderV2AlePackage,
  normalizeOrderV2EnvironmentDockerfile,
  normalizeOrderV2TaskCard,
  normalizeOrderV2TaskToml,
  normalizeOrderV2TestsDockerfile,
  sanitizeDeliveredGradePy,
  stripOrderV2DeliverablePrefix,
  syncVerifierRuntimeFromEnvironment,
  synthesizeOrderV2TestsDockerfile,
} from './order-v2';
import { verifyTaskDirectory } from './verify-task';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ALE_GRADER_LIB_SRC = join(SCRIPTS_DIR, 'ale_grader_lib.py');
const OFFICE_LINT_SRC = join(SCRIPTS_DIR, 'office_lint.py');

/** Copy explicitly supplied rights documents. Validate only file/schema boundaries, never infer permission. */
export async function writeAleRightsFiles(taskRoot: string, rightsFiles: unknown): Promise<void> {
  if (rightsFiles === undefined) return;
  if (!Array.isArray(rightsFiles)) throw new Error('rights_files 必须为数组');
  const allowed = new Set(['sources.json', 'LICENSE.txt']);
  const seen = new Set<string>();
  const rightsRoot = join(taskRoot, 'rights');
  const existing = await lstat(rightsRoot).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) throw new Error('rights 目录必须为普通目录');
  await mkdir(rightsRoot, {recursive:true,mode:0o700});
  for (const entry of rightsFiles) {
    if (!entry || typeof entry.path !== 'string' || !allowed.has(entry.path) || seen.has(entry.path) || typeof entry.content !== 'string') {
      throw new Error('rights_files 仅接受不重复的 sources.json / LICENSE.txt 与字符串 content');
    }
    seen.add(entry.path);
    if (entry.path === 'sources.json') {
      const parsed = JSON.parse(entry.content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('rights/sources.json 必须为 JSON 对象');
    }
    const target = join(rightsRoot, entry.path);
    if ((await lstat(target).catch(() => null))?.isSymbolicLink()) throw new Error('rights 文件禁止符号链接');
    await writeFile(target, entry.content, {mode:0o600});
    if ((await readFile(target, 'utf8')) !== entry.content) throw new Error('rights 文件写后回读不一致');
  }
}

export interface AleStagedDeliveryBinding {
  task_id: string;
  staged_task_dir: string;
  source_digest?: string;
  has_runs: boolean;
  has_review: boolean;
  has_staged_grade_py: boolean;
  has_trajectories?: boolean;
  has_control_trajectories?: boolean;
  has_evidence?: boolean;
}

export type AleDeliveryInput = DeliveryInput & {
  ale_staged?: AleStagedDeliveryBinding;
};

interface AleReferenceFileSpec {
  path: string;
  kind: 'docx' | 'xlsx' | 'text' | 'json' | 'base64';
  content: string;
  sheets?: {
    name: string;
    columns: string[];
    rows: (string | number | boolean | { formula: string; cached_value: number | null })[][];
  }[];
}

function toWorkbookSheets(rawSheets: NonNullable<AleReferenceFileSpec['sheets']>, noteText?: string): WorkbookSheet[] {
  const sheets: WorkbookSheet[] = rawSheets.map((s) => ({
    name: s.name,
    columns: s.columns,
    rows: s.rows.map((rowArr) => {
      const rec: Record<string, unknown> = {};
      s.columns.forEach((col, i) => {
        rec[col] = rowArr[i] ?? '';
      });
      return rec;
    }),
  }));
  if (noteText && noteText.trim()) {
    sheets.push({
      name: '测算口径与依据说明',
      columns: ['段落序号', '口径与核验说明'],
      rows: noteText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line, idx) => ({ 段落序号: idx + 1, 口径与核验说明: line })),
    });
  }
  return sheets;
}

async function writeArtifactBySpec(baseDir: string, spec: AleReferenceFileSpec): Promise<void> {
  if (!isSafeRelativePath(spec.path)) throw new Error(`参考产物相对路径不安全: ${spec.path}`);
  const target = join(baseDir, spec.path);
  await mkdir(resolve(target, '..'), { recursive: true, mode: 0o700 });
  if (spec.kind === 'base64') {
    const rawB64 = typeof spec.content === 'string' ? spec.content : String((spec as any).content_base64 ?? '');
    await writeFile(target, Buffer.from(rawB64, 'base64'), { mode: 0o600 });
  } else if (spec.kind === 'docx' || spec.path.toLowerCase().endsWith('.docx')) {
    const bytes = await buildDocx(spec.content, { style: 'legal' });
    await writeFile(target, bytes, { mode: 0o600 });
  } else if (spec.kind === 'xlsx' || spec.path.toLowerCase().endsWith('.xlsx')) {
    if (!spec.sheets?.length) throw new Error(`XLSX 参考产物缺少结构化 sheets: ${spec.path}`);
    const bytes = buildXlsx(toWorkbookSheets(spec.sheets, spec.content));
    await writeFile(target, bytes, { mode: 0o600 });
  } else {
    await writeFile(target, spec.content, { mode: 0o600 });
  }
}

export function extractRawTopLevelJsonMember(rawJsonObjectText: string, targetKey: string): string | null {
  const src = String(rawJsonObjectText ?? '');
  const len = src.length;
  let i = 0;
  const skipWs = () => {
    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i += 1;
  };
  const readString = (): string | null => {
    if (src[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < len) {
      const ch = src[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        try {
          return JSON.parse(src.slice(start, i));
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return null;
  };
  const skipValue = (): boolean => {
    skipWs();
    if (i >= len) return false;
    const ch = src[i]!;
    if (ch === '"') return readString() !== null;
    if (ch === '{' || ch === '[') {
      const stack: string[] = [ch === '{' ? '}' : ']'];
      i += 1;
      while (i < len && stack.length > 0) {
        const c = src[i]!;
        if (c === '"') {
          if (readString() === null) return false;
          continue;
        }
        if (c === '{') stack.push('}');
        else if (c === '[') stack.push(']');
        else if (c === stack[stack.length - 1]) stack.pop();
        i += 1;
      }
      return stack.length === 0;
    }
    while (i < len && !',}]\t\r\n '.includes(src[i]!)) i += 1;
    return true;
  };

  skipWs();
  if (src[i] !== '{') return null;
  i += 1;
  while (i < len) {
    skipWs();
    if (src[i] === '}') return null;
    const key = readString();
    if (key === null) return null;
    skipWs();
    if (src[i] !== ':') return null;
    i += 1;
    skipWs();
    const valStart = i;
    if (!skipValue()) return null;
    const valEnd = i;
    if (key === targetKey) {
      const slice = src.slice(valStart, valEnd).trim();
      try {
        JSON.parse(slice);
        return slice;
      } catch {
        return null;
      }
    }
    skipWs();
    if (src[i] === ',') {
      i += 1;
      continue;
    }
    if (src[i] === '}') return null;
    return null;
  }
  return null;
}

export function extractAlePackage(draft: any): { alePkg: any; cleanDerivation: string; rawGroundTruthJson?: string | null } {
  const direct = draft?.rubric?.[0]?.metadata?.ale_package ?? draft?.ale_package;
  const rawApproach = String(draft?.answer_approach ?? '');
  const markerRe = /<<<ALE_PACKAGE_JSON\s*([\s\S]*?)\s*ALE_PACKAGE_JSON>>>/;
  const match = markerRe.exec(rawApproach);
  const rawGroundTruthJson = match?.[1] ? extractRawTopLevelJsonMember(match[1], 'reference_ground_truth') : null;
  if (direct && typeof direct === 'object') {
    return { alePkg: direct, cleanDerivation: rawApproach.replace(markerRe, '').trim(), rawGroundTruthJson };
  }
  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1]);
      return { alePkg: parsed, cleanDerivation: rawApproach.replace(markerRe, '').trim(), rawGroundTruthJson };
    } catch (err) {
      throw new Error(`解析 answer_approach 内 <<<ALE_PACKAGE_JSON>>> 失败: ${(err as Error).message}`);
    }
  }
  throw new Error(
    '题包缺少可执行 ALE 资产（需在 answer_approach 末尾附 <<<ALE_PACKAGE_JSON ... ALE_PACKAGE_JSON>>> 或在 rubric[0].metadata.ale_package 提供）',
  );
}

export function buildAleTaskIdFallback(workflowId: unknown): string {
  return `ALE-${String(workflowId || 'TASK').slice(0, 8).toUpperCase()}`;
}

export function validateAleTaskId(taskId: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(taskId) ||
    taskId.includes('..') ||
    taskId.includes('/') ||
    taskId.includes('\\')
  ) {
    throw new Error(`task_id 格式无效: ${taskId}`);
  }
  return taskId;
}

function normalizeDraftTaskId(rawId: string, fallback: string): string {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return rawId;
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(trimmed)) {
    return trimmed;
  }
  const hash8 = sha256Hex(Buffer.from(trimmed, 'utf8')).slice(0, 8).toUpperCase();
  const asciiPrefix = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+|[._-]+$/g, '')
    .slice(0, 60);
  const candidate = asciiPrefix.length >= 2 ? `${asciiPrefix}-${hash8}` : `${fallback}-${hash8}`;
  return candidate.slice(0, 80);
}

export function resolveAleTaskIdFromDraft(
  draft: any,
  workflowId?: unknown,
  explicitFallback?: string,
): { taskId: string; alePkg: any; cleanDerivation: string; rawGroundTruthJson?: string | null } {
  const { alePkg, cleanDerivation, rawGroundTruthJson } = extractAlePackage(draft);
  const fallback = explicitFallback || buildAleTaskIdFallback(workflowId);
  const rawId = String(
    alePkg?.task_card?.taskId ||
      alePkg?.task_card?.task_id ||
      fallback,
  );
  return {
    taskId: validateAleTaskId(normalizeDraftTaskId(rawId, fallback)),
    alePkg,
    cleanDerivation,
    rawGroundTruthJson,
  };
}

function isIgnoredSystemEntry(name: string): boolean {
  return ALE_FORBIDDEN_FILENAMES.has(name) || name.startsWith('._') || name.endsWith('.pyc') || name.endsWith('.pyo');
}

async function assertNoSymlinksInDirectory(rootDir: string, realRoot: string): Promise<void> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    const rel = relative(realRoot, abs).split('\\').join('/');
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`暂存标定目录包含禁止交付的符号链接: ${rel}`);
    }
    const resolvedEntry = await realpath(abs);
    if (resolvedEntry !== realRoot && !resolvedEntry.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`暂存标定目录路径越界: ${rel}`);
    }
    if (st.isDirectory()) {
      await assertNoSymlinksInDirectory(abs, realRoot);
    } else if (!st.isFile()) {
      throw new Error(`暂存标定目录包含不支持的非常规文件: ${rel}`);
    }
  }
}

async function copySafeRegularTree(
  srcDir: string,
  destDir: string,
  realRoot: string,
  options?: { skipBlankFinalResponse?: boolean },
): Promise<void> {
  await mkdir(destDir, { recursive: true, mode: 0o700 });
  const entries = (await readdir(srcDir, { withFileTypes: true })).sort((a, b) => compareAsciiCodepoint(a.name, b.name));
  for (const entry of entries) {
    if (isIgnoredSystemEntry(entry.name)) continue;
    const srcAbs = join(srcDir, entry.name);
    const destAbs = join(destDir, entry.name);
    const st = await lstat(srcAbs);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝复制符号链接: ${relative(realRoot, srcAbs)}`);
    }
    const actualSrc = await realpath(srcAbs);
    if (!actualSrc.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`拒绝复制越界路径: ${relative(realRoot, srcAbs)}`);
    }
    if (st.isDirectory()) {
      await copySafeRegularTree(srcAbs, destAbs, realRoot, options);
    } else if (st.isFile()) {
      const bytes = await readFile(srcAbs);
      if (options?.skipBlankFinalResponse && entry.name === 'final_response.txt') {
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          if (!text.trim()) continue;
        } catch {
          // 保留非 UTF-8 文件交由后续 verify-task 拦截报告
        }
      }
      const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o600;
      await writeFile(destAbs, bytes, { mode });
      await chmod(destAbs, mode);
    } else {
      throw new Error(`拒绝复制非常规文件: ${relative(realRoot, srcAbs)}`);
    }
  }
}

async function validateAndPrepareStagedDir(stagedTaskDir: string, targetTaskRoot: string): Promise<string> {
  const candidate = resolve(stagedTaskDir);
  const rootStat = await lstat(candidate);
  if (rootStat.isSymbolicLink()) {
    throw new Error('拒绝使用符号链接作为 staged 任务目录');
  }
  if (!rootStat.isDirectory()) {
    throw new Error('staged 任务路径不是有效目录');
  }
  const realStagedDir = await realpath(candidate);
  const resolvedTarget = resolve(targetTaskRoot);
  if (realStagedDir === resolvedTarget || realStagedDir.startsWith(`${resolvedTarget}${sep}`)) {
    throw new Error('staged 任务目录不能指向目标输出目录自身或其子目录');
  }
  await assertNoSymlinksInDirectory(realStagedDir, realStagedDir);
  return realStagedDir;
}

interface SyncedOrderV2MetaSummary {
  run_id: string;
  reward: number;
  timed_out: boolean;
  termination_status: string;
  model: string;
}

async function copySafeOrderV2TrajectoryBucket(
  srcBucketDir: string,
  destBucketDir: string,
  realStagedDir: string,
  label: string,
): Promise<SyncedOrderV2MetaSummary[]> {
  const bucketStat = await lstat(srcBucketDir).catch(() => null);
  if (!bucketStat) return [];
  if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) {
    throw new Error(`staged ${label} 路径不是有效普通目录`);
  }

  const runEntries = (await readdir(srcBucketDir, { withFileTypes: true })).sort((a, b) =>
    compareAsciiCodepoint(a.name, b.name),
  );
  const copied: SyncedOrderV2MetaSummary[] = [];
  for (const runEntry of runEntries) {
    if (isIgnoredSystemEntry(runEntry.name) || runEntry.name.startsWith('.')) continue;
    const runSrc = join(srcBucketDir, runEntry.name);
    const rStat = await lstat(runSrc);
    if (rStat.isSymbolicLink()) {
      throw new Error(`拒绝复制符号链接: ${label}/${runEntry.name}`);
    }
    if (!rStat.isDirectory()) continue;

    // 仅复制已落盘 metadata.json 的完整 Order v2 运行记录，自动跳过并发早停未提交的半成品目录
    const metaPath = join(runSrc, 'metadata.json');
    const hasCommittedMeta = await lstat(metaPath)
      .then((s) => s.isFile() && !s.isSymbolicLink())
      .catch(() => false);
    if (!hasCommittedMeta) continue;

    await mkdir(destBucketDir, { recursive: true, mode: 0o700 });
    await copySafeRegularTree(runSrc, join(destBucketDir, runEntry.name), realStagedDir);
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      copied.push({
        run_id: String(meta?.run_id || runEntry.name),
        reward: Number(meta?.verifier?.reward ?? meta?.reward ?? 0),
        timed_out: Boolean(meta?.timeout ?? meta?.timed_out),
        termination_status: String(meta?.termination_status || ''),
        model: String(meta?.model || ''),
      });
    } catch {
      copied.push({
        run_id: runEntry.name,
        reward: 0,
        timed_out: false,
        termination_status: 'unknown',
        model: '',
      });
    }
  }
  return copied;
}

function normalizeOrderV2RubricSpec(rubricSpec: any, taskId: string): any {
  if (!rubricSpec || typeof rubricSpec !== 'object' || Array.isArray(rubricSpec)) {
    return rubricSpec;
  }
  return {
    ...rubricSpec,
    task_id: taskId,
    scale: {
      min: 0.0,
      max: 1.0,
      normalization: 'weighted_sum',
      pass_threshold: typeof rubricSpec.pass_threshold === 'number' ? rubricSpec.pass_threshold : 1.0,
      ...(rubricSpec.scale && typeof rubricSpec.scale === 'object' ? rubricSpec.scale : {}),
    },
  };
}

async function syncStagedCalibrationAssets(params: {
  realStagedDir: string;
  taskRoot: string;
  taskId: string;
  alePkg: any;
}): Promise<{
  hasRuns: boolean;
  hasReview: boolean;
  syncedGradePy: boolean;
  v2Trajectories: SyncedOrderV2MetaSummary[];
  v2ControlTrajectories: SyncedOrderV2MetaSummary[];
  hasEvidence: boolean;
}> {
  const { realStagedDir, taskRoot, taskId, alePkg } = params;

  const stagedCardPath = join(realStagedDir, 'task_card.json');
  const hasStagedCard = await lstat(stagedCardPath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  if (hasStagedCard) {
    const stagedCard = JSON.parse(await readFile(stagedCardPath, 'utf8'));
    const stagedTaskId = String(stagedCard?.taskId ?? stagedCard?.task_id ?? '');
    if (stagedTaskId !== taskId) {
      throw new Error(`staged 任务目录 task_id(${stagedTaskId}) 与当前草稿(${taskId})不一致`);
    }
  }

  const stagedInstructionPath = join(realStagedDir, 'instruction.md');
  const currentInstructionPath = join(taskRoot, 'instruction.md');
  const hasStagedInstruction = await lstat(stagedInstructionPath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  if (hasStagedInstruction) {
    const stagedInstr = (await readFile(stagedInstructionPath, 'utf8')).replace(/\r\n/g, '\n').trim();
    const currentInstr = (await readFile(currentInstructionPath, 'utf8')).replace(/\r\n/g, '\n').trim();
    if (stagedInstr !== currentInstr) {
      throw new Error('staged 任务目录 instruction.md 与当前草稿不一致，题面修订后旧标定已失效，拒绝同步');
    }
  }

  const stagedRubricPath = join(realStagedDir, 'tests', 'rubric.json');
  const hasStagedRubric = await lstat(stagedRubricPath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  if (hasStagedRubric) {
    const stagedRubric = JSON.parse(await readFile(stagedRubricPath, 'utf8'));
    const expectedNormalizedRubric = isOrderV2AlePackage(alePkg)
      ? normalizeOrderV2RubricSpec(alePkg.rubric_spec, taskId)
      : alePkg.rubric_spec;
    if (
      canonicalJson(stagedRubric) !== canonicalJson(expectedNormalizedRubric) &&
      canonicalJson(stagedRubric) !== canonicalJson(alePkg.rubric_spec)
    ) {
      throw new Error('staged 任务目录 tests/rubric.json 与当前草稿不一致，拒绝同步过期或篡改的标定资产');
    }
  }

  let syncedGradePy = false;
  const stagedGradePath = join(realStagedDir, 'tests', 'grade.py');
  const hasStagedGrade = await lstat(stagedGradePath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  if (hasStagedGrade) {
    const stagedGradeText = new TextDecoder('utf-8', { fatal: true })
      .decode(await readFile(stagedGradePath))
      .replace(/\r\n/g, '\n');
    const rawDraftGrade = String(alePkg.grade_py).replace(/\r\n/g, '\n');
    const canaryGuid =
      extractExistingCanaryGuid(stagedGradeText) ||
      extractExistingCanaryGuid(rawDraftGrade) ||
      (typeof alePkg?.task_card?.canary === 'string' && alePkg.task_card.canary.trim()
        ? alePkg.task_card.canary.trim()
        : ALE_V2_HARBOR_CANARY_GUID);
    const draftGradeText = isOrderV2AlePackage(alePkg)
      ? sanitizeDeliveredGradePy(rawDraftGrade, canaryGuid)
      : rawDraftGrade;
    if (stagedGradeText !== draftGradeText && stagedGradeText !== rawDraftGrade) {
      if (!hasStagedCard || !hasStagedRubric) {
        throw new Error('同步 staged tests/grade.py 前必须同时具备匹配的 task_card.json 与 tests/rubric.json');
      }
      const destGradePath = join(taskRoot, 'tests', 'grade.py');
      const toWrite = isOrderV2AlePackage(alePkg)
        ? sanitizeDeliveredGradePy(stagedGradeText, canaryGuid)
        : stagedGradeText;
      await writeFile(destGradePath, toWrite, { mode: 0o755 });
      await chmod(destGradePath, 0o755);
      syncedGradePy = true;
    }
  }

  let hasRuns = false;
  const stagedRunsDir = join(realStagedDir, 'runs');
  const runsStat = await lstat(stagedRunsDir).catch(() => null);
  if (runsStat) {
    if (runsStat.isSymbolicLink() || !runsStat.isDirectory()) {
      throw new Error('staged runs 路径不是有效普通目录');
    }
    hasRuns = true;
    const destRunsRoot = join(taskRoot, 'runs');
    await mkdir(destRunsRoot, { recursive: true, mode: 0o700 });
    const modelEntries = (await readdir(stagedRunsDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    );
    for (const modelEntry of modelEntries) {
      if (isIgnoredSystemEntry(modelEntry.name)) continue;
      const modelSrc = join(stagedRunsDir, modelEntry.name);
      const modelDest = join(destRunsRoot, modelEntry.name);
      const mStat = await lstat(modelSrc);
      if (mStat.isSymbolicLink()) throw new Error(`拒绝复制符号链接: runs/${modelEntry.name}`);
      if (mStat.isFile()) {
        const bytes = await readFile(modelSrc);
        await writeFile(modelDest, bytes, { mode: 0o600 });
        await chmod(modelDest, 0o600);
        continue;
      }
      if (!mStat.isDirectory()) continue;

      const runEntries = (await readdir(modelSrc, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      );
      for (const runEntry of runEntries) {
        if (isIgnoredSystemEntry(runEntry.name)) continue;
        const runSrc = join(modelSrc, runEntry.name);
        const runDest = join(modelDest, runEntry.name);
        const rStat = await lstat(runSrc);
        if (rStat.isSymbolicLink()) throw new Error(`拒绝复制符号链接: runs/${modelEntry.name}/${runEntry.name}`);
        if (rStat.isFile()) {
          await mkdir(modelDest, { recursive: true, mode: 0o700 });
          const bytes = await readFile(runSrc);
          await writeFile(runDest, bytes, { mode: 0o600 });
          await chmod(runDest, 0o600);
          continue;
        }
        if (!rStat.isDirectory()) continue;

        // 仅复制已落盘 run.json 的完整运行记录，忽略并发早停时未提交的半成品目录
        const hasCommittedRunJson = await lstat(join(runSrc, 'run.json'))
          .then((s) => s.isFile() && !s.isSymbolicLink())
          .catch(() => false);
        if (!hasCommittedRunJson) continue;

        await copySafeRegularTree(runSrc, runDest, realStagedDir, { skipBlankFinalResponse: true });
      }
    }
  }

  let hasReview = false;
  const stagedReviewDir = join(realStagedDir, 'review');
  const reviewStat = await lstat(stagedReviewDir).catch(() => null);
  if (reviewStat) {
    if (reviewStat.isSymbolicLink() || !reviewStat.isDirectory()) {
      throw new Error('staged review 路径不是有效普通目录');
    }
    hasReview = true;
    await copySafeRegularTree(stagedReviewDir, join(taskRoot, 'review'), realStagedDir);
  }

  const v2Trajectories = await copySafeOrderV2TrajectoryBucket(
    join(realStagedDir, 'trajectories'),
    join(taskRoot, 'trajectories'),
    realStagedDir,
    'trajectories',
  );
  const v2ControlTrajectories = await copySafeOrderV2TrajectoryBucket(
    join(realStagedDir, 'control_trajectories'),
    join(taskRoot, 'control_trajectories'),
    realStagedDir,
    'control_trajectories',
  );

  let hasEvidence = false;
  const stagedEvidenceDir = join(realStagedDir, 'evidence');
  const evidenceStat = await lstat(stagedEvidenceDir).catch(() => null);
  if (evidenceStat) {
    if (evidenceStat.isSymbolicLink() || !evidenceStat.isDirectory()) {
      throw new Error('staged evidence 路径不是有效普通目录');
    }
    hasEvidence = true;
    await copySafeRegularTree(stagedEvidenceDir, join(taskRoot, 'evidence'), realStagedDir);
  }

  for (const envSubDir of ['wheels', 'offline_pkgs', 'debs']) {
    const stagedSubDir = join(realStagedDir, 'environment', envSubDir);
    const subStat = await lstat(stagedSubDir).catch(() => null);
    if (subStat) {
      if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
        throw new Error(`staged environment/${envSubDir} 路径不是有效普通目录`);
      }
      await copySafeRegularTree(stagedSubDir, join(taskRoot, 'environment', envSubDir), realStagedDir);
    }
  }

  return { hasRuns, hasReview, syncedGradePy, v2Trajectories, v2ControlTrajectories, hasEvidence };
}

async function listRegularFilesRecursive(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      if (isIgnoredSystemEntry(entry.name)) continue;
      const abs = join(cur, entry.name);
      const st = await lstat(abs);
      if (st.isDirectory()) await walk(abs);
      else if (st.isFile()) found.push(abs);
    }
  };
  await walk(dir);
  return found;
}

async function verifySavedRunArtifactsOffline(
  taskRoot: string,
  isOrderV2: boolean,
  signal?: AbortSignal,
): Promise<{ calIssues: string[]; trajIssues: string[] }> {
  const runsRoot = join(taskRoot, 'runs');
  const runsStat = await lstat(runsRoot).catch(() => null);
  if (!runsStat?.isDirectory()) return { calIssues: [], trajIssues: [] };

  const calIssues: string[] = [];
  const trajIssues: string[] = [];
  const parent = isOrderV2 ? (await import('./order-v2')).getColimaSafeSandboxParent() : tmpdir();
  await mkdir(parent, {recursive:true});
  const tempBase = await mkdtemp(join(parent, 'ale-regrade-audit-'));
  try {
    const sandboxTask = isOrderV2 ? taskRoot : join(tempBase, 'task');
    if (!isOrderV2) {
      await mkdir(sandboxTask, { recursive: true, mode: 0o700 });
      for (const sub of ['task_card.json', 'instruction.md', 'environment', 'tests', 'solution']) {
        if (existsSync(join(taskRoot, sub))) await cp(join(taskRoot, sub), join(sandboxTask, sub), { recursive: true });
      }
    }
    const verifier = isOrderV2
      ? await (await import('./order-v2-calibrate')).prepareOrderV2ArtifactVerifier(taskRoot, tempBase, signal)
      : undefined;
    const regrade = async (artifactsDir: string, outPath: string) => {
      if (verifier) {
        const result = await verifier.grade(artifactsDir);
        return {status:result.code, grade:result.grade};
      }
      const result = await runAsyncCmd('python3', ['-B', join(sandboxTask, 'tests', 'grade.py'),
        '--artifacts-dir', artifactsDir, '--output', outPath], {cwd:sandboxTask, timeoutMs:120000, signal,
        env:{...process.env, PYTHONDONTWRITEBYTECODE:'1'}});
      const grade = await readFile(outPath,'utf8').then(JSON.parse).catch(() => undefined);
      return {status:result.status, grade};
    };

    const modelEntries = (await readdir(runsRoot, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    );
    for (const modelEntry of modelEntries) {
      if (!modelEntry.isDirectory()) continue;
      const modelDir = join(runsRoot, modelEntry.name);
      const runEntries = (await readdir(modelDir, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      );
      for (const runEntry of runEntries) {
        if (!runEntry.isDirectory()) continue;
        const runDir = join(modelDir, runEntry.name);
        const runJsonPath = join(runDir, 'run.json');
        const gradeJsonPath = join(runDir, 'grade.json');
        const [hasRunJson, hasGradeJson] = await Promise.all([
          lstat(runJsonPath)
            .then((s) => s.isFile())
            .catch(() => false),
          lstat(gradeJsonPath)
            .then((s) => s.isFile())
            .catch(() => false),
        ]);
        if (!hasRunJson || !hasGradeJson) continue;

        const runData = JSON.parse(await readFile(runJsonPath, 'utf8'));
        const gradeData = JSON.parse(await readFile(gradeJsonPath, 'utf8'));
        const runId = String(runData.run_id || runEntry.name);
        const artifactsDir = join(runDir, 'artifacts');
        const artStat = await lstat(artifactsDir).catch(() => null);
        const savedArtifactFiles = artStat?.isDirectory() ? await listRegularFilesRecursive(artifactsDir) : [];

        if (gradeData.success === true) {
          if (!artStat?.isDirectory() || savedArtifactFiles.length === 0) {
            trajIssues.push(`成功轨迹 ${modelEntry.name}/${runId} 缺少已保存的 artifacts/ 交付物，无法完成离线产物重评`);
            continue;
          }

          const reviewPath = join(taskRoot, 'review', `${runId}.json`);
          const revStat = await lstat(reviewPath).catch(() => null);
          if (revStat?.isFile()) {
            const rev = JSON.parse(await readFile(reviewPath, 'utf8'));
            if (rev?.artifact_hashes && typeof rev.artifact_hashes === 'object') {
              for (const [relPath, expectedHash] of Object.entries(rev.artifact_hashes as Record<string, unknown>)) {
                if (!isSafeRelativePath(relPath)) {
                  trajIssues.push(`review/${runId}.json 含非法产物相对路径: ${relPath}`);
                  continue;
                }
                const afPath = join(artifactsDir, relPath);
                const afStat = await lstat(afPath).catch(() => null);
                if (!afStat?.isFile() || afStat.isSymbolicLink()) {
                  trajIssues.push(`成功轨迹 ${modelEntry.name}/${runId} 缺少 review 声明的产物: ${relPath}`);
                  continue;
                }
                const actualHash = sha256Hex(await readFile(afPath));
                if (actualHash !== expectedHash) {
                  trajIssues.push(`成功轨迹 ${modelEntry.name}/${runId} 保存产物哈希与 review/${runId}.json 不匹配: ${relPath}`);
                }
              }
            }
          }

          const outPath = join(tempBase, `regrade-${modelEntry.name}-${runId}.json`);
          const {status,grade:regraded} = await regrade(artifactsDir, outPath);
          const expectedScore = typeof gradeData.normalized_score === 'number' ? gradeData.normalized_score : null;
          const actualScore = typeof regraded?.normalized_score === 'number' ? regraded.normalized_score : null;
          if (
            status !== 0 ||
            !regraded ||
            regraded.success !== true ||
            regraded.key_gates_passed !== true ||
            expectedScore === null ||
            actualScore === null ||
            Math.abs(actualScore - expectedScore) > 1e-6
          ) {
            trajIssues.push(
              `成功轨迹 ${modelEntry.name}/${runId} 离线重评分不一致(saved=${expectedScore}/true, regraded=${actualScore}/${regraded?.success}, code=${status})`,
            );
          }
        } else if (savedArtifactFiles.length > 0 && runData.termination_status !== 'infra_error') {
          const outPath = join(tempBase, `regrade-fail-${modelEntry.name}-${runId}.json`);
          const {status,grade:regraded} = await regrade(artifactsDir, outPath);
          if (status === 0 && regraded?.success === true && regraded?.key_gates_passed === true) {
            const msg = `申报失败轨迹 ${modelEntry.name}/${runId} 在当前 grade.py 离线重评中实测通过(score=${regraded.normalized_score})，疑似重评未覆盖全量轮次`;
            if (runData.run_role === 'calibration_8x') calIssues.push(msg);
            else trajIssues.push(msg);
          }
        }
      }
    }
    await verifier?.checkBinding();
  } finally {
    await rm(tempBase, { recursive: true, force: true });
  }
  return { calIssues, trajIssues };
}

export async function materializeAleTaskFromDraft(options: {
  draft: any;
  taskIdFallback: string;
  inputMaterials: { name: string; bytes?: Uint8Array; text?: string }[];
  outputParentDir: string;
  executeDynamic?: boolean;
  stagedTaskDir?: string;
  signal?: AbortSignal;
}) {
  const { draft, inputMaterials, outputParentDir } = options;
  const { taskId, alePkg, cleanDerivation, rawGroundTruthJson } = resolveAleTaskIdFromDraft(
    draft,
    undefined,
    options.taskIdFallback,
  );
  const taskCard = alePkg.task_card;

  const taskRoot = join(resolve(outputParentDir), 'tasks', taskId);
  const realStagedDir = options.stagedTaskDir
    ? await validateAndPrepareStagedDir(options.stagedTaskDir, taskRoot)
    : undefined;

  await rm(taskRoot, { recursive: true, force: true });
  const isOrderV2 = isOrderV2AlePackage(alePkg);

  const instructionText = String(draft.question ?? alePkg.instruction_md ?? '').trim();
  if (!instructionText) throw new Error('instruction.md (question) 正文为空');

  let normEnvDfForV2 = '';
  if (isOrderV2) {
    await mkdir(join(taskRoot, 'environment', 'data'), { recursive: true, mode: 0o700 });
    await mkdir(join(taskRoot, 'tests', 'reference'), { recursive: true, mode: 0o700 });
    await mkdir(join(taskRoot, 'solution', 'reference_output'), { recursive: true, mode: 0o700 });

    await writeFile(join(taskRoot, 'instruction.md'), instructionText.replace(/\r\n/g, '\n') + '\n', { mode: 0o600 });

    const writtenInputNames: string[] = [];
    for (const [idx, mat] of inputMaterials.entries()) {
      const cleanName = basename(mat.name || `material_${idx + 1}.txt`).replace(/[\\/\x00-\x1f]/g, '_');
      writtenInputNames.push(cleanName);
      const dest = join(taskRoot, 'environment', 'data', cleanName);
      if (mat.bytes) {
        await writeFile(dest, mat.bytes, { mode: 0o600 });
      } else if (typeof mat.text === 'string') {
        await writeFile(dest, mat.text, { mode: 0o600 });
      }
    }

    if (Array.isArray(alePkg.environment_files)) {
      const declaredEnvSha = new Map<string, string>();
      for (const item of Array.isArray(taskCard?.inputFiles) ? taskCard.inputFiles : []) {
        if (typeof item?.path === 'string' && typeof item?.sha256 === 'string') {
          const clean = item.path.replace(/^environment\//, '');
          declaredEnvSha.set(clean, item.sha256.toLowerCase());
          declaredEnvSha.set(basename(clean), item.sha256.toLowerCase());
        }
      }
      const frozenIn = alePkg.reference_ground_truth?.frozen_inputs;
      if (frozenIn && typeof frozenIn === 'object' && !Array.isArray(frozenIn)) {
        for (const [k, v] of Object.entries(frozenIn)) {
          const sha = typeof v === 'string' ? v : typeof (v as any)?.sha256 === 'string' ? (v as any).sha256 : null;
          if (sha) {
            const clean = k.replace(/^environment\//, '');
            declaredEnvSha.set(clean, sha.toLowerCase());
            declaredEnvSha.set(basename(clean), sha.toLowerCase());
          }
        }
      }
      for (const envSpec of alePkg.environment_files as AleReferenceFileSpec[]) {
        const cleanEnvRel = String(envSpec.path || '').replace(/^environment\//, '');
        let normalizedContent = envSpec.content;
        if (envSpec.kind !== 'base64' && typeof normalizedContent === 'string') {
          const expectedSha = declaredEnvSha.get(cleanEnvRel) ?? declaredEnvSha.get(basename(cleanEnvRel));
          if (expectedSha && sha256Hex(Buffer.from(normalizedContent, 'utf8')) !== expectedSha) {
            const crlfCandidate = normalizedContent.replace(/\r?\n/g, '\r\n');
            if (sha256Hex(Buffer.from(crlfCandidate, 'utf8')) === expectedSha) {
              normalizedContent = crlfCandidate;
            }
          }
        }
        await writeArtifactBySpec(join(taskRoot, 'environment'), {
          ...envSpec,
          path: cleanEnvRel,
          content: normalizedContent,
        });
        if (cleanEnvRel.startsWith('data/')) {
          const dataSub = cleanEnvRel.slice('data/'.length);
          if (dataSub && !writtenInputNames.includes(dataSub)) {
            writtenInputNames.push(dataSub);
          }
        }
      }
    }

    const envReadmeLines = [
      '# Workspace orientation',
      '',
      'Readonly task inputs are provided under `/workspace/data/`:',
      ...(writtenInputNames.length
        ? writtenInputNames.map((n) => `- \`/workspace/data/${n}\``)
        : ['- Readonly task input files under `/workspace/data/`']),
      '',
      'Write every required deliverable to `/workspace/submission/`.',
      '',
    ];
    await writeFile(join(taskRoot, 'environment', 'README.md'), envReadmeLines.join('\n'), { mode: 0o644 });

    normEnvDfForV2 = normalizeOrderV2EnvironmentDockerfile(alePkg.dockerfile, {
      hasReadme: true,
      hasDataFiles: writtenInputNames.length > 0,
    });
    await writeFile(join(taskRoot, 'environment', 'Dockerfile'), normEnvDfForV2, { mode: 0o644 });

    if (typeof alePkg.requirements_lock === 'string') {
      if (alePkg.requirements_lock.trim().length > 0) {
        await writeFile(
          join(taskRoot, 'environment', 'requirements.lock'),
          alePkg.requirements_lock.replace(/\r\n/g, '\n'),
          { mode: 0o644 },
        );
      }
    } else {
      await writeFile(
        join(taskRoot, 'environment', 'requirements.lock'),
        '# Pinned base image environment (no additional external wheel lock entries)\n',
        { mode: 0o644 },
      );
    }

    const solvePath = join(taskRoot, 'solution', 'solve.sh');
    const solveSh = String(alePkg.solve_sh || '#!/usr/bin/env bash\nset -euo pipefail\n').replace(/\r\n/g, '\n');
    await writeFile(solvePath, solveSh, { mode: 0o755 });
    await chmod(solvePath, 0o755);

    const rawRefSpecs = (alePkg.reference_files ?? []) as AleReferenceFileSpec[];
    let declaredArtifacts: string[] = [];
    if (typeof alePkg.task_toml === 'string') {
      const m = /^\s*artifacts\s*=\s*(\[[\s\S]*?\])/m.exec(alePkg.task_toml);
      if (m?.[1]) {
        try {
          const parsed = JSON.parse(m[1]);
          if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
            declaredArtifacts = parsed.map((x) => stripOrderV2DeliverablePrefix(x));
          }
        } catch {
          // ignore non-JSON TOML array forms
        }
      }
    }
    const rawSpecByStripped = new Map(rawRefSpecs.map((r) => [stripOrderV2DeliverablePrefix(r.path), r]));
    const refSpecs =
      declaredArtifacts.length > 0 && declaredArtifacts.every((p) => rawSpecByStripped.has(p))
        ? rawRefSpecs.filter((r) => declaredArtifacts.includes(stripOrderV2DeliverablePrefix(r.path)))
        : rawRefSpecs;
    for (const refFile of refSpecs) {
      const strippedPath = stripOrderV2DeliverablePrefix(refFile.path);
      await writeArtifactBySpec(join(taskRoot, 'solution', 'reference_output'), {
        ...refFile,
        path: strippedPath,
      });
    }

    const rawGradeStr = String(alePkg.grade_py).replace(/\r\n/g, '\n');
    const canaryGuid =
      extractExistingCanaryGuid(rawGradeStr) ||
      (typeof taskCard?.canary === 'string' && taskCard.canary.trim()
        ? taskCard.canary.trim()
        : ALE_V2_HARBOR_CANARY_GUID);

    const normalizedRubricSpec = normalizeOrderV2RubricSpec(alePkg.rubric_spec, taskId);
    await writeFile(join(taskRoot, 'tests', 'rubric.json'), JSON.stringify(normalizedRubricSpec, null, 2) + '\n', {
      mode: 0o600,
    });
    const graderLibDest = join(taskRoot, 'tests', 'ale_grader_lib.py');
    await writeFile(graderLibDest, await buildCleanOrderV2GraderLibPy(canaryGuid), { mode: 0o644 });
    await chmod(graderLibDest, 0o644);

    const gradePath = join(taskRoot, 'tests', 'grade.py');
    const gradePyText = sanitizeDeliveredGradePy(rawGradeStr, canaryGuid);
    await writeFile(gradePath, gradePyText, { mode: 0o755 });
    await chmod(gradePath, 0o755);

    const testShPath = join(taskRoot, 'tests', 'test.sh');
    const rawTestSh = typeof alePkg.test_sh === 'string' ? alePkg.test_sh : '';
    const testShContent =
      rawTestSh.trim()
        ? rawTestSh
        : buildOrderV2TestSh('grade.py');
    await writeFile(testShPath, testShContent, { mode: 0o755 });
    await chmod(testShPath, 0o755);

    const normToml = normalizeOrderV2TaskToml({
      rawTaskToml: alePkg.task_toml,
      taskId,
      rawTaskCard: taskCard,
      deliverablePaths: refSpecs.map((r) => r.path),
    });
    await writeFile(join(taskRoot, 'task.toml'), normToml, { mode: 0o644 });

    const normCard = await normalizeOrderV2TaskCard({
      rawCard: taskCard,
      taskId,
      title: draft.task_name,
      taskRoot,
    });
    await writeFile(join(taskRoot, 'task_card.json'), `${JSON.stringify(normCard, null, 2)}\n`, { mode: 0o644 });
  } else {
    await mkdir(join(taskRoot, 'environment', 'input'), { recursive: true, mode: 0o700 });
    await mkdir(join(taskRoot, 'environment', 'tools'), { recursive: true, mode: 0o755 });
    await mkdir(join(taskRoot, 'tests', 'reference'), { recursive: true, mode: 0o700 });
    await mkdir(join(taskRoot, 'solution', 'artifacts'), { recursive: true, mode: 0o700 });

    // 1. 写入 task_card.json 与 instruction.md
    await writeFile(join(taskRoot, 'task_card.json'), JSON.stringify(taskCard, null, 2) + '\n', { mode: 0o600 });
    await writeFile(join(taskRoot, 'instruction.md'), instructionText.replace(/\r\n/g, '\n') + '\n', { mode: 0o600 });

    // 2. 写入 environment/（Dockerfile、env.json、requirements.lock、reset.sh、tools/office_lint.py、input/）
    await writeFile(join(taskRoot, 'environment', 'env.json'), JSON.stringify(alePkg.env_spec, null, 2) + '\n', {
      mode: 0o600,
    });
    const officeLintDest = join(taskRoot, 'environment', 'tools', 'office_lint.py');
    await copyFile(OFFICE_LINT_SRC, officeLintDest);
    await chmod(officeLintDest, 0o755);

    if (alePkg.dockerfile) {
      let dfText = String(alePkg.dockerfile).replace(/\r\n/g, '\n').trimEnd() + '\n';
      if (!/\bCOPY\b[^\n]*\btools\b/.test(dfText)) {
        dfText += 'COPY tools/ /workspace/tools/\n';
      }
      await writeFile(join(taskRoot, 'environment', 'Dockerfile'), dfText, { mode: 0o600 });
    }
    if (alePkg.requirements_lock) {
      await writeFile(
        join(taskRoot, 'environment', 'requirements.lock'),
        String(alePkg.requirements_lock).replace(/\r\n/g, '\n'),
        { mode: 0o600 },
      );
    }
    const resetSh = String(alePkg.reset_sh || '#!/usr/bin/env bash\nset -euo pipefail\nrm -rf /workspace/output/*\n').replace(
      /\r\n/g,
      '\n',
    );
    const resetPath = join(taskRoot, 'environment', 'reset.sh');
    await writeFile(resetPath, resetSh, { mode: 0o755 });
    await chmod(resetPath, 0o755);

    for (const [idx, mat] of inputMaterials.entries()) {
      const cleanName = basename(mat.name || `material_${idx + 1}.txt`).replace(/[\\/\x00-\x1f]/g, '_');
      const dest = join(taskRoot, 'environment', 'input', cleanName);
      if (mat.bytes) {
        await writeFile(dest, mat.bytes, { mode: 0o600 });
      } else if (typeof mat.text === 'string') {
        await writeFile(dest, mat.text, { mode: 0o600 });
      }
    }

    // 3. 写入 solution/（solve.sh、artifacts/ 及推导说明）
    const solvePath = join(taskRoot, 'solution', 'solve.sh');
    const solveSh = String(alePkg.solve_sh || '#!/usr/bin/env bash\nset -euo pipefail\n').replace(/\r\n/g, '\n');
    await writeFile(solvePath, solveSh, { mode: 0o755 });
    await chmod(solvePath, 0o755);

    if (cleanDerivation) {
      await writeFile(join(taskRoot, 'solution', 'derivation_notes.md'), cleanDerivation + '\n', { mode: 0o600 });
    }
    for (const refFile of (alePkg.reference_files ?? []) as AleReferenceFileSpec[]) {
      await writeArtifactBySpec(join(taskRoot, 'solution', 'artifacts'), refFile);
    }

    // 4. 写入 tests/（rubric.json、ale_grader_lib.py 公共判分底座库、grade.py）
    await writeFile(join(taskRoot, 'tests', 'rubric.json'), JSON.stringify(alePkg.rubric_spec, null, 2) + '\n', {
      mode: 0o600,
    });
    const graderLibDest = join(taskRoot, 'tests', 'ale_grader_lib.py');
    await copyFile(ALE_GRADER_LIB_SRC, graderLibDest);
    await chmod(graderLibDest, 0o644);
    const gradePath = join(taskRoot, 'tests', 'grade.py');
    await writeFile(gradePath, String(alePkg.grade_py).replace(/\r\n/g, '\n'), { mode: 0o755 });
    await chmod(gradePath, 0o755);
  }

  if (alePkg.reference_ground_truth !== undefined) {
    const gtBody =
      typeof rawGroundTruthJson === 'string' && rawGroundTruthJson.length > 0
        ? rawGroundTruthJson
        : JSON.stringify(alePkg.reference_ground_truth, null, 2);
    await writeFile(
      join(taskRoot, 'tests', 'reference', 'ground_truth.json'),
      gtBody + '\n',
      { mode: 0o600 },
    );
  }

  if (Array.isArray(alePkg.variant_fixtures) && alePkg.variant_fixtures.length) {
    const variantsRoot = join(taskRoot, 'tests', 'reference', 'variants');
    await mkdir(variantsRoot, { recursive: true, mode: 0o700 });
    const manifestEntries: any[] = [];
    for (const vf of alePkg.variant_fixtures) {
      const vfDir = join(variantsRoot, String(vf.id));
      await mkdir(vfDir, { recursive: true, mode: 0o700 });
      for (const fileSpec of (vf.files ?? []) as AleReferenceFileSpec[]) {
        const shouldStrip =
          isOrderV2 &&
          !fileSpec.path.startsWith('input/') &&
          !fileSpec.path.startsWith('data/');
        await writeArtifactBySpec(vfDir, {
          ...fileSpec,
          path: shouldStrip ? stripOrderV2DeliverablePrefix(fileSpec.path) : fileSpec.path,
        });
      }
      const expectTaskFail = vf.expect_task_fail ?? (vf.kind !== 'equivalent_pass');
      const resolvedTargetCriterionId =
        vf.target_criterion_id ?? (vf as any).targetCriterionId ?? (vf as any).criterion_id ?? null;
      manifestEntries.push({
        id: vf.id,
        kind: vf.kind,
        target_criterion_id: resolvedTargetCriterionId,
        expect_task_fail: expectTaskFail,
        expect_pass: vf.expect_pass !== undefined ? Boolean(vf.expect_pass) : !expectTaskFail,
        must_remain_passed_ids: vf.must_remain_passed_ids ?? [],
        description: vf.description ?? '',
      });
    }
    await writeFile(
      join(variantsRoot, 'manifest.json'),
      JSON.stringify({ variants: manifestEntries }, null, 2) + '\n',
      { mode: 0o600 },
    );
  }

  await writeAleRightsFiles(taskRoot, alePkg.rights_files);

  // 4.5 若提供了 staged 任务目录，安全校验并同步 Order v2 trajectories/、control_trajectories/、evidence/ 或 v1 runs/、review/ 及同契约复评后的 tests/grade.py
  let hasRuns = false;
  let v2Trajectories: SyncedOrderV2MetaSummary[] = [];
  let v2ControlTrajectories: SyncedOrderV2MetaSummary[] = [];
  let hasV2Evidence = false;
  if (realStagedDir) {
    const synced = await syncStagedCalibrationAssets({
      realStagedDir,
      taskRoot,
      taskId,
      alePkg,
    });
    hasRuns = synced.hasRuns || synced.hasReview;
    v2Trajectories = synced.v2Trajectories;
    v2ControlTrajectories = synced.v2ControlTrajectories;
    hasV2Evidence = synced.hasEvidence;
  }

  // 4.6 Order v2: 在 environment_files、reference_ground_truth 与 staged wheels/debs/offline_pkgs 全部就位后再同步 tests/runtime 并合成/规范化 tests/Dockerfile
  if (isOrderV2) {
    const verRuntime = await syncVerifierRuntimeFromEnvironment(
      join(taskRoot, 'environment'),
      join(taskRoot, 'tests'),
    );
    if (typeof alePkg.tests_dockerfile === 'string' && alePkg.tests_dockerfile.trim()) {
      const normCustomTestsDf = normalizeOrderV2TestsDockerfile(alePkg.tests_dockerfile, verRuntime);
      await writeFile(join(taskRoot, 'tests', 'Dockerfile'), normCustomTestsDf, { mode: 0o644 });
    } else {
      const synthTestsDf = synthesizeOrderV2TestsDockerfile({
        envDockerfile: normEnvDfForV2,
        ...verRuntime,
      });
      await writeFile(join(taskRoot, 'tests', 'Dockerfile'), synthTestsDf, { mode: 0o644 });
    }
  }

  // 5. 运行 verify-task 及全量成功轨迹保存产物离线重评，生成诚实质检记录与待办报告
  const effectiveExecuteDynamic = Boolean(options.executeDynamic || realStagedDir);
  const summary = await verifyTaskDirectory(taskRoot, {
    executeDynamic: effectiveExecuteDynamic,
    requireRuns: hasRuns,
    signal: options.signal,
  });

  if (effectiveExecuteDynamic && hasRuns) {
    const { calIssues, trajIssues } = await verifySavedRunArtifactsOffline(taskRoot, isOrderV2 || ['task.toml', 'tests/Dockerfile', 'tests/test.sh'].some(file => existsSync(join(taskRoot, file))), options.signal);
    if (calIssues.length > 0) {
      const chk06 = summary.records.find((r) => r.check_id === 'CHK-06-CALIBRATION-8X');
      if (chk06) {
        chk06.observed = chk06.status === 'PASS' ? calIssues.join('; ') : `${chk06.observed}; ${calIssues.join('; ')}`;
        chk06.status = 'FAIL';
      }
      summary.calibration_summary.qualified_band = false;
      summary.all_required_passed = false;
    }
    if (trajIssues.length > 0) {
      const chk07 = summary.records.find((r) => r.check_id === 'CHK-07-CLEAN-TRAJECTORY');
      if (chk07) {
        chk07.observed = chk07.status === 'PASS' ? trajIssues.join('; ') : `${chk07.observed}; ${trajIssues.join('; ')}`;
        chk07.status = 'FAIL';
      }
      summary.all_required_passed = false;
    }
  }

  const checkRecordsPath = join(resolve(outputParentDir), `check_records_${taskId}.json`);
  await writeFile(checkRecordsPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });

  const chk05Passed = summary.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA')?.status === 'PASS';
  const chk06Passed = summary.records.find((r) => r.check_id === 'CHK-06-CALIBRATION-8X')?.status === 'PASS';
  const chk07Passed = summary.records.find((r) => r.check_id === 'CHK-07-CLEAN-TRAJECTORY')?.status === 'PASS';

  const useOrderV2Report =
    (isOrderV2 && !hasRuns) || v2Trajectories.length > 0 || v2ControlTrajectories.length > 0 || hasV2Evidence;
  const v2CalTotal = v2Trajectories.length;
  const v2CalPass = v2Trajectories.filter((m) => m.reward === 1).length;
  const v2CalTimeouts = v2Trajectories.filter((m) => m.timed_out || m.termination_status === 'timeout').length;
  const v2CalQualified = v2CalTotal === 5 && v2CalTimeouts < 3 && v2CalPass >= 1 && v2CalPass <= 3;

  const statusChecklistLines = useOrderV2Report
    ? [
        `- [${effectiveExecuteDynamic && chk05Passed ? 'x' : ' '}] 在目标声明容器/VM 环境执行参考基线、\`no-op\`、等价解与单因子反例动态测试（\`CHK-05-DYNAMIC-QA\`）`,
        `- [${v2CalQualified ? 'x' : ' '}] Order v2 5 路隔离容器标定（\`trajectories/\`）：已完成 ${v2CalTotal}/5 轮独立标定（成功 ${v2CalPass} 轮，超时 ${v2CalTimeouts} 轮，目标 1–3 轮 \`reward=1\`）`,
        '- [ ] 运行 `bun projects/阿里ALE/scripts/batch-package.ts` 汇总 Order v2 批次 `manifest.json`、`checksums.sha256`、5-gram Jaccard 去重报告与 ZIP 交付包，经买方冻结哈希书面确认接收',
      ]
    : [
        `- [${effectiveExecuteDynamic && chk05Passed ? 'x' : ' '}] 在目标声明容器/VM 环境执行参考基线、\`no-op\`、等价解与单因子反例动态测试（\`CHK-05-DYNAMIC-QA\`）`,
        `- [${summary.calibration_summary.qualified_band && chk06Passed ? 'x' : ' '}] 使用 \`GPT-6.1-Sol\` 或 \`Opus-5.5\`（\`reasoning_effort = max\`）干净状态独立执行 8 次标定，验证成功数落在 1–3 次（12.5% / 25% / 37.5%）`,
        `- [${summary.clean_trajectory_summary.present && chk07Passed ? 'x' : ' '}] 采集至少 1 条 \`opus-5\` 或 \`gpt-5.6-sol\` 真实完整成功轨迹，完成 \`review/<run_id>.json\` 防 hack 审计与离线产物重评`,
        '- [ ] 运行 `bun projects/阿里ALE/scripts/batch-package.ts` 汇总批次清单、去重净量、`trajectory_stats.csv` 与 `SHA256SUMS.txt`，经买方冻结哈希书面确认接收',
      ];

  const statusReport = [
    `# ALE 单题交付预备包核验报告：${taskId}`,
    '',
    `- 任务版本：\`${summary.task_version}\`（包指纹：\`${summary.package_hash}\`）`,
    `- 所属领域：\`${summary.domain} / ${summary.sub_domain}\`（任务族：\`${summary.task_family}\`）`,
    `- 输出路径：\`tasks/${taskId}/\``,
    '',
    '## 一、当前质检项结果（按规范第 6 节标准）',
    '',
    '| check_id | 检查范围 | 执行方式 | 状态 | 观察结果 |',
    '| --- | --- | --- | --- | --- |',
    ...summary.records.map(
      (r) => `| \`${r.check_id}\` | ${r.scope} | \`${r.execution_mode}\` | **${r.status}** | ${r.observed.replace(/\|/g, '｜')} |`,
    ),
    '',
    '## 二、正式批次接收前仍须完成的独立步骤（严禁冒充已完成）',
    '',
    ...statusChecklistLines,
    '',
  ].join('\n');
  await writeFile(join(resolve(outputParentDir), `交付状态与待办核验_${taskId}.md`), statusReport, { mode: 0o600 });

  const hardFailed = summary.records.filter(
    (r) => r.status === 'FAIL' || r.status === 'ERROR' || (hasRuns && r.status === 'SKIP'),
  );
  if (hardFailed.length) {
    throw new Error(`ALE 题包质检未通过: ${hardFailed.map((r) => `${r.check_id}(${r.observed})`).join('; ')}`);
  }

  return { task_id: taskId, task_dir: taskRoot, summary };
}

/** 对接 server/publishing/project-delivery.ts 第 8 步归档协议 */
export async function deliverFromWorkbench(input: AleDeliveryInput | any, outputParentDir: string): Promise<void> {
  if (!input || input.acceptance?.decision !== 'accepted') {
    throw new Error('仅已达标题目允许执行归档交付');
  }
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  const { taskId, alePkg: preExtracted } = resolveAleTaskIdFromDraft(input.question, input.workflow_id);
  const declaredInputs: Array<{ path?: string; sha256?: string }> = Array.isArray(preExtracted?.task_card?.inputFiles)
    ? preExtracted.task_card.inputFiles
    : Array.isArray(preExtracted?.task_card?.inputs)
      ? preExtracted.task_card.inputs
      : [];
  const materials = await resolveAleInputMaterials(declaredInputs, attachments);

  let stagedTaskDir: string | undefined;
  if (input.ale_staged !== undefined && input.ale_staged !== null) {
    if (typeof input.ale_staged !== 'object') {
      throw new Error('ale_staged 绑定格式无效');
    }
    if (String(input.ale_staged.task_id ?? '') !== taskId) {
      throw new Error(`ale_staged.task_id(${input.ale_staged.task_id}) 与当前草稿 task_id(${taskId})不一致`);
    }
    if (typeof input.ale_staged.staged_task_dir !== 'string' || !isAbsolute(input.ale_staged.staged_task_dir)) {
      throw new Error('ale_staged.staged_task_dir 必须为已校验绝对路径');
    }
    stagedTaskDir = input.ale_staged.staged_task_dir;
  }

  const resolvedParent = resolve(outputParentDir);
  await mkdir(resolvedParent, { recursive: true, mode: 0o700 });

  if (isOrderV2AlePackage(preExtracted)) {
    const tempStageParent = await mkdtemp(join(tmpdir(), 'ale-v2-deliver-stage-'));
    try {
      const built = await materializeAleTaskFromDraft({
        draft: input.question,
        taskIdFallback: buildAleTaskIdFallback(input.workflow_id),
        inputMaterials: materials,
        outputParentDir: tempStageParent,
        executeDynamic: true,
        stagedTaskDir,
      });

      await copyFile(
        join(tempStageParent, `check_records_${built.task_id}.json`),
        join(resolvedParent, `check_records_${built.task_id}.json`),
      );
      const rawStatusMd = await readFile(join(tempStageParent, `交付状态与待办核验_${built.task_id}.md`), 'utf8');
      await writeFile(
        join(resolvedParent, `交付状态与待办核验_${built.task_id}.md`),
        rawStatusMd.replace(`\`tasks/${built.task_id}/\``, `\`${built.task_id}/\``),
        { mode: 0o600 },
      );

      let frozenSourceDir = built.task_dir;
      if (stagedTaskDir && typeof input.ale_staged?.source_digest === 'string' &&
          input.ale_staged.source_digest === input.source_digest) {
        if (existsSync(join(stagedTaskDir, 'trajectories')) || existsSync(join(stagedTaskDir, 'control_trajectories'))) {
          await ensureOrderV2TaskEvidence({ taskDir: stagedTaskDir, summary: built.summary, onlyTrajectoryDerived: true });
        }
        const stagedRuntime = await auditOrderV2RuntimeEvidence(stagedTaskDir);
        if (!stagedRuntime.passed) throw new Error(`冻结标定题包运行证据不完整: ${stagedRuntime.issues.join(' | ')}`);
        // Same workflow source was checked by archive.ts. Do not regenerate ZIP-based Office inputs or scorer bytes.
        frozenSourceDir = stagedTaskDir;
      }

      const finalized = await finalizeOrderV2SingleTaskPackage({
        sourceTaskDir: frozenSourceDir,
        requireRuntimeEvidence: true,
        outputParentDir: resolvedParent,
        taskId: built.task_id,
        title: String(input.title || input.question?.task_name || built.task_id),
        summary: built.summary,
        createZip: true,
      });

      const zipFilename = `${built.task_id}.zip`;
      const zipAbsPath = finalized.zip_path ?? join(resolvedParent, zipFilename);
      const zipBytes = await readFile(zipAbsPath);
      const zipSha = finalized.zip_sha256 ?? sha256Hex(zipBytes);
      const manifest = {
        schema_version: 'ai_distill.delivery_package.v1',
        workflow_id: String(input.workflow_id ?? ''),
        source_digest: String(input.source_digest ?? ''),
        ...(input.question_version ? { question_version: String(input.question_version) } : {}),
        ...(input.rubric_version ? { rubric_version: String(input.rubric_version) } : {}),
        filename: zipFilename,
        artifact_relative_path: zipFilename,
        sha256: zipSha,
        size_bytes: zipBytes.byteLength,
        content_type: 'application/zip',
        download_label: '下载 ALE 标准交付包 ZIP',
        metadata: {
          task_id: built.task_id,
          task_version: built.summary.task_version,
          package_hash: built.summary.package_hash,
          status: finalized.status,
          run_count: finalized.run_count,
        },
        generated_at: new Date().toISOString(),
      };
      await writeFile(join(resolvedParent, 'delivery-package.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o600,
      });
      return;
    } finally {
      await rm(tempStageParent, { recursive: true, force: true }).catch(() => {});
    }
  }

  const built = await materializeAleTaskFromDraft({
    draft: input.question,
    taskIdFallback: buildAleTaskIdFallback(input.workflow_id),
    inputMaterials: materials,
    outputParentDir,
    executeDynamic: true,
    stagedTaskDir,
  });

  if (existsSync(join(built.task_dir, 'task.toml')) && existsSync(join(built.task_dir, 'environment', 'Dockerfile'))) {
    await ensureOrderV2TaskEvidence({ taskDir: built.task_dir, summary: built.summary });
  }

  // 打包单题标准交付压缩包并写入跨项目统一交付回执 delivery-package.json，供工作台与 CLI 一键下载
  const zipFilename = `delivery_${built.task_id}.zip`;
  const zipAbsPath = join(resolvedParent, zipFilename);
  const pyZipCode = [
    'import os, sys, zipfile',
    'parent, task_id, out_zip = sys.argv[1], sys.argv[2], sys.argv[3]',
    'targets = [f"tasks/{task_id}", f"check_records_{task_id}.json", f"交付状态与待办核验_{task_id}.md"]',
    'forbidden_dirs = {".git", "__MACOSX", "__pycache__", "node_modules", ".venv"}',
    'with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
    '    for rel in targets:',
    '        full = os.path.join(parent, rel)',
    '        if os.path.isfile(full):',
    '            zf.write(full, rel)',
    '        elif os.path.isdir(full):',
    '            for root, dirs, files in os.walk(full):',
    '                dirs[:] = sorted(d for d in dirs if d not in forbidden_dirs and not d.startswith("._"))',
    '                for fn in sorted(files):',
    '                    if fn == ".DS_Store" or fn.startswith("._") or fn.endswith((".pyc", ".pyo")):',
    '                        continue',
    '                    p = os.path.join(root, fn)',
    '                    if not os.path.islink(p):',
    '                        zf.write(p, os.path.relpath(p, parent))',
  ].join('\n');
  const zipProc = await runAsyncCmd('python3', ['-B', '-c', pyZipCode, resolvedParent, built.task_id, zipAbsPath], {
    timeoutMs: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (zipProc.status !== 0) {
    throw new Error(`ALE 标准交付包 ZIP 生成失败: ${(zipProc.stderr || zipProc.stdout).trim()}`);
  }
  {
    const zipBytes = await readFile(zipAbsPath);
    const zipSha = sha256Hex(zipBytes);
    const manifest = {
      schema_version: 'ai_distill.delivery_package.v1',
      workflow_id: String(input.workflow_id ?? ''),
      source_digest: String(input.source_digest ?? ''),
      ...(input.question_version ? { question_version: String(input.question_version) } : {}),
      ...(input.rubric_version ? { rubric_version: String(input.rubric_version) } : {}),
      filename: zipFilename,
      artifact_relative_path: zipFilename,
      sha256: zipSha,
      size_bytes: zipBytes.byteLength,
      content_type: 'application/zip',
      download_label: '下载 ALE 标准交付包 ZIP',
      metadata: {
        task_id: built.task_id,
        task_version: built.summary.task_version,
        package_hash: built.summary.package_hash,
      },
      generated_at: new Date().toISOString(),
    };
    await writeFile(join(resolvedParent, 'delivery-package.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });
  }
}

function readRequiredFlagValue(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  const val = idx >= 0 ? args[idx + 1] : undefined;
  if (!val || val.startsWith('--')) {
    throw new Error(`参数 ${flag} 缺少路径值`);
  }
  return val;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes('--from-draft')) {
    const draftPath = resolve(readRequiredFlagValue(args, '--from-draft'));
    const matDir = resolve(readRequiredFlagValue(args, '--materials-dir'));
    const outDir = resolve(readRequiredFlagValue(args, '--out'));
    const stagedTaskDir = args.includes('--staged-task-dir')
      ? resolve(readRequiredFlagValue(args, '--staged-task-dir'))
      : undefined;
    const executeDynamic = args.includes('--execute') || Boolean(stagedTaskDir);
    const stagedOnly = args.includes('--staged-only');

    const draft = JSON.parse(await readFile(draftPath, 'utf8'));
    const matEntries: { name: string; bytes: Uint8Array }[] = [];
    for (const entry of (await readdir(matDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (entry.name.startsWith('.')) continue;
      const p = join(matDir, entry.name);
      const st = await lstat(p);
      if (st.isFile()) matEntries.push({ name: entry.name, bytes: await readFile(p) });
    }
    await mkdir(outDir, { recursive: true, mode: 0o700 });
    const { alePkg } = extractAlePackage(draft);
    if (isOrderV2AlePackage(alePkg) && !stagedOnly) {
      const tempStage = await mkdtemp(join(tmpdir(), 'ale-cli-stage-'));
      try {
        const res = await materializeAleTaskFromDraft({
          draft,
          taskIdFallback: 'ALE-LOCAL-0001',
          inputMaterials: matEntries,
          outputParentDir: tempStage,
          executeDynamic,
          stagedTaskDir,
        });
        await copyFile(join(tempStage, `check_records_${res.task_id}.json`), join(outDir, `check_records_${res.task_id}.json`));
        const finalized = await finalizeOrderV2SingleTaskPackage({
          sourceTaskDir: res.task_dir,
          outputParentDir: outDir,
          taskId: res.task_id,
          title: String(draft.task_name || res.task_id),
          summary: res.summary,
          createZip: args.includes('--zip'),
        });
        console.log(
          JSON.stringify(
            {
              task_id: res.task_id,
              task_dir: finalized.task_dir,
              zip_path: finalized.zip_path,
              status: finalized.status,
              all_required_passed: res.summary.all_required_passed,
            },
            null,
            2,
          ),
        );
      } finally {
        await rm(tempStage, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      const res = await materializeAleTaskFromDraft({
        draft,
        taskIdFallback: 'ALE-LOCAL-0001',
        inputMaterials: matEntries,
        outputParentDir: outDir,
        executeDynamic,
        stagedTaskDir,
      });
      console.log(JSON.stringify({ task_id: res.task_id, task_dir: res.task_dir, all_required_passed: res.summary.all_required_passed }, null, 2));
    }
  } else {
    const parent = process.env.AI_DISTILL_DELIVERY_PARENT_DIR;
    if (!parent || !isAbsolute(parent)) {
      console.error('用法: bun projects/阿里ALE/scripts/delivery.ts --from-draft <draft.json> --materials-dir <dir> --out <dir> [--staged-task-dir <dir>] [--execute]');
      process.exit(1);
    }
    const stdinText = await Bun.stdin.text();
    await deliverFromWorkbench(JSON.parse(stdinText), parent);
  }
}
