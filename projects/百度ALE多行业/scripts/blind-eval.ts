/**
 * 职责：百度一言平台 ID 10566（`百度ALE多行业`）无容器隔离盲测、三路独立裁判打分与组件 9 轨迹存证脚手架（`blind-eval.ts`）。
 * 主要公开入口：
 * - `runBaiduAleBlindEval()`：
 *   1) 通过 `--workflow <UUID>`（纯 HTTP `127.0.0.1:3700/api/...`，绝不直连 PG/SQLite）或 `--from-package-dir <DIR>` 加载并执行 `CHK-01..CHK-06` 确定性门禁；
 *   2) 执行零剧透 Cleanroom 盲测作答（仅挂载 `组件3_输入附件`、`组件5_输出契约`、Prompt 与软件环境，物理屏蔽 `参考产物`/`负样例`/`考点清单`），采集真实产线产物与 `AgentTelemetry` 轨迹；
 *   3) 并发运行 3 路独立客观二元裁判（盲测产物 / `neg_fixture` 负样例 / `reference_files` 满分成品），TypeScript 精确算分并核验：
 *      - 参考成品 === 100 分；
 *      - 负样例在 20%–90% 之间（不可 0 分也不可 100 分）；
 *      - 盲测模型得分 < 60% 且未同时命中“全核心项通过且总分 >= 80%”；
 *   4) 生成 `组件9_模型盲测轨迹与跑分包.zip`、`blind_score_report.json` 与 `.source-digest.json` 落盘到受管 `staged/tasks/<task_id>/`。
 * 边界：禁连数据库；禁伪造模型轨迹与跑分；严格按真实运行结果裁决。
 */
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  runAgent,
  copyRegularFilesRecursive,
  type AgentAdapter,
  type AgentMountSpec,
} from '../../../server/agent';
import type { ArtifactsOutputPayload } from '../../../server/agent/cli-runtime';
import { resolveMacPythonRuntimeDirs } from '../../../server/codex/trajectory';
import { storageDirectory } from '../../../server/paths';
import type { CagedMaterialAttachmentInput } from '../../../server/project-cage/deterministic-materials';
import {
  BAIDU_ALE_FORBIDDEN_FILENAMES,
  BAIDU_ALE_PROJECT_KEY,
  extractBaiduAlePackage,
  renderOutputContractMd,
  renderSoftwareEnvMd,
  sha256Hex,
  type BaiduAlePackageV1,
  type BaiduAleRubricItem,
} from './contracts';
import {
  assembleAndVerifyBaiduAlePackage,
  BAIDU_ALE_OFFICE_LINT_PATH,
  buildZipFromDirectory,
} from './verify-package';

export interface CanonicalBaiduRubricItem extends BaiduAleRubricItem {
  id: string;
}

export interface BlindGraderItemResult {
  id: string;
  weight: number;
  is_core: boolean;
  passed: boolean;
  awarded_weight: number;
  observed: string;
  rationale: string;
}

export interface TargetGradeSummary {
  target: 'blind_solver' | 'neg_fixture' | 'reference_files';
  score_100: number;
  awarded_count: number;
  total_count: number;
  core_total_count: number;
  core_passed_count: number;
  all_core_passed: boolean;
  items: BlindGraderItemResult[];
  graded_at: string;
}

export interface BaiduAleBlindEvalReport {
  schema_version: 'baidu_ale_10566.blind_eval_report.v1';
  passed: boolean;
  failure_reasons: string[];
  workflow_id: string | null;
  task_id: string;
  question_attempt_id: string | null;
  question_version: string;
  rubric_version: string;
  public_input_digest: string;
  solver: {
    provider: string;
    model: string;
    effort: string;
    exec_status: 'completed' | 'timeout' | 'agent_error';
    cache_hit: boolean;
    regraded: boolean;
    model_turns: number;
    tool_calls: number;
    duration_minutes: number;
    collected_artifacts: string[];
    trajectory_jsonl_present: boolean;
  };
  grader: {
    provider: string;
    model: string;
    effort: string;
  };
  scores: {
    blind_solver: TargetGradeSummary;
    neg_fixture: TargetGradeSummary;
    reference_files: TargetGradeSummary;
  };
  gates: {
    blind_below_60: boolean;
    blind_not_core_all_pass_ge_80: boolean;
    neg_in_20_to_90: boolean;
    reference_exact_100: boolean;
  };
  component9_zip_path: string;
  component9_zip_sha256: string;
  staged_task_dir: string;
  report_path: string;
  evaluated_at: string;
}

const BLIND_GRADER_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'passed', 'observed', 'rationale'],
        properties: {
          id: { type: 'string' },
          passed: { type: 'boolean' },
          observed: { type: 'string' },
          rationale: { type: 'string' },
        },
      },
    },
  },
};

async function listRelativeFilesRecursive(rootDir: string, relBase = ''): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.isSymbolicLink() || BAIDU_ALE_FORBIDDEN_FILENAMES.has(entry.name) || entry.name.startsWith('._')) {
      continue;
    }
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const abs = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listRelativeFilesRecursive(abs, rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

async function httpGetJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP GET ${url} 失败 (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function httpPostJson(url: string, body: unknown): Promise<{ status: number; data: any; rawText: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const rawText = await res.text();
  let data: any = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, rawText };
}

async function httpDownloadBytes(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP GET ${url} 下载失败 (${res.status}): ${errText.slice(0, 200)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function fetchWorkflowMaterialsViaHttp(
  apiBase: string,
  workflowId: string,
  workflowDetail: any,
): Promise<CagedMaterialAttachmentInput[]> {
  const docxRes = await httpPostJson(`${apiBase}/api/workflows/${workflowId}/material-docx`, { combined: false });
  if (docxRes.status >= 200 && docxRes.status < 300 && Array.isArray(docxRes.data?.artifacts) && docxRes.data.artifacts.length > 0) {
    const origFiles: Array<{ name: string; sha256: string; content_base64: string }> = [];
    for (const art of docxRes.data.artifacts) {
      const filename = String(art?.filename ?? '').trim();
      if (!filename) continue;
      const bytes = await httpDownloadBytes(
        `${apiBase}/api/workflows/${workflowId}/material-export-file?filename=${encodeURIComponent(filename)}`,
      );
      origFiles.push({
        name: filename,
        sha256: sha256Hex(bytes),
        content_base64: bytes.toString('base64'),
      });
    }
    if (origFiles.length > 0) {
      return [{ id: 'http-material-docx', name: 'exported-material-docx', original_files: origFiles }];
    }
  }

  // Fallback for raw/non-prepared original materials
  const mats: any[] = Array.isArray(workflowDetail?.materials) ? workflowDetail.materials : [];
  if (mats.length === 0) {
    throw new Error(`工作流 ${workflowId} 既无法导出 material-docx，也无可用 materials (${docxRes.status})`);
  }
  const rawFiles: Array<{ name: string; sha256: string; content_base64: string }> = [];
  for (const m of mats) {
    const matId = String(m?.id ?? '').trim();
    const name = String(m?.original_name ?? m?.name ?? '').trim();
    if (!matId || !name) continue;
    const bytes = await httpDownloadBytes(`${apiBase}/api/materials/${matId}/download`);
    rawFiles.push({
      name,
      sha256: sha256Hex(bytes),
      content_base64: bytes.toString('base64'),
    });
  }
  return [{ id: 'http-raw-materials', name: 'raw-materials', original_files: rawFiles }];
}

function canonicalizeRubrics(rubrics: BaiduAleRubricItem[]): CanonicalBaiduRubricItem[] {
  return rubrics.map((r, idx) => ({
    ...r,
    id: r.id?.trim() || `R${String(idx + 1).padStart(2, '0')}`,
    desc: r.desc.trim(),
    weight: Number(r.weight),
    is_core: Boolean(r.is_core),
  }));
}

async function readSolverCache(
  cacheDir: string,
  expectedDigest: string,
  provider: string,
  model: string,
  effort: string,
  targetDir: string,
): Promise<{
  exec_status: 'completed';
  model_turns: number;
  tool_calls: number;
  duration_minutes: number;
  collected_artifacts: string[];
  trajectory_jsonl: string;
  telemetry_summary: Record<string, unknown>;
} | null> {
  const metaPath = join(cacheDir, 'solver_meta.json');
  const artCacheDir = join(cacheDir, 'artifacts');
  if (!existsSync(metaPath) || !existsSync(artCacheDir)) return null;
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (
      meta?.schema_version !== 'baidu_ale.blind_cache.v1' ||
      meta.public_input_digest !== expectedDigest ||
      meta.solver_provider !== provider ||
      meta.solver_model !== model ||
      meta.solver_effort !== effort ||
      meta.exec_status !== 'completed' ||
      !Array.isArray(meta.collected_artifacts) ||
      meta.collected_artifacts.length === 0
    ) {
      return null;
    }
    for (const item of meta.collected_artifacts) {
      const p = join(artCacheDir, String(item.path));
      if (!existsSync(p)) return null;
      const b = new Uint8Array(await readFile(p));
      if (sha256Hex(b) !== item.sha256) return null;
    }
    await rm(targetDir, { recursive: true, force: true });
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(artCacheDir, targetDir);
    const jsonlPath = join(cacheDir, 'trajectory.jsonl');
    const trajectoryJsonl = existsSync(jsonlPath) ? await readFile(jsonlPath, 'utf8') : '';
    return {
      exec_status: 'completed',
      model_turns: Number(meta.model_turns ?? 0),
      tool_calls: Number(meta.tool_calls ?? 0),
      duration_minutes: Number(meta.duration_minutes ?? 0),
      collected_artifacts: meta.collected_artifacts.map((a: any) => String(a.path)),
      trajectory_jsonl: trajectoryJsonl,
      telemetry_summary: meta.telemetry_summary ?? {},
    };
  } catch {
    return null;
  }
}

async function gradeCandidateDirectory(params: {
  target: TargetGradeSummary['target'];
  candidateDir: string;
  promptMdPath: string;
  softwareEnvMdPath: string;
  inputMaterialsDir: string;
  outputContractDir: string;
  rubrics: CanonicalBaiduRubricItem[];
  graderProvider: string;
  graderModel: string;
  graderEffort: string;
  adapter?: AgentAdapter<any>;
  signal?: AbortSignal;
}): Promise<TargetGradeSummary> {
  const { target, candidateDir, rubrics } = params;
  const candidateFiles = await listRelativeFilesRecursive(candidateDir);

  if (candidateFiles.length === 0) {
    return {
      target,
      score_100: 0,
      awarded_count: 0,
      total_count: rubrics.length,
      core_total_count: rubrics.filter((r) => r.is_core).length,
      core_passed_count: 0,
      all_core_passed: false,
      items: rubrics.map((r) => ({
        id: r.id,
        weight: r.weight,
        is_core: Boolean(r.is_core),
        passed: false,
        awarded_weight: 0,
        observed: '候选产物目录为空，未产出任何文件',
        rationale: '未生成要求交付文件，按 0 分处理',
      })),
      graded_at: new Date().toISOString(),
    };
  }

  const gradeRoot = await mkdtemp(join(tmpdir(), `baidu-ale-grade-${target}-`));
  const diagDir = join(gradeRoot, 'diag');
  const rubricsJsonPath = join(gradeRoot, 'rubrics_for_grader.json');
  const pyRuntime = resolveMacPythonRuntimeDirs();

  try {
    await mkdir(diagDir, { recursive: true, mode: 0o700 });
    await writeFile(
      rubricsJsonPath,
      `${JSON.stringify(
        rubrics.map((r) => ({
          id: r.id,
          weight: r.weight,
          is_core: Boolean(r.is_core),
          desc: r.desc,
          ...(r.tolerance ? { tolerance: r.tolerance } : {}),
        })),
        null,
        2,
      )}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const mounts: AgentMountSpec[] = [
      { source: params.promptMdPath, target: 'prompt.md', mode: 'copy_ro' },
      { source: params.softwareEnvMdPath, target: 'software_env.md', mode: 'copy_ro' },
      { source: params.inputMaterialsDir, target: 'input_materials', mode: 'copy_ro' },
      { source: params.outputContractDir, target: 'output_contract', mode: 'copy_ro' },
      { source: candidateDir, target: 'candidate_outputs', mode: 'copy_ro' },
      { source: rubricsJsonPath, target: 'rubrics_for_grader.json', mode: 'copy_ro' },
      { source: BAIDU_ALE_OFFICE_LINT_PATH, target: 'office_lint.py', mode: 'copy_ro' },
      ...(params.graderProvider === 'agy'
        ? pyRuntime.dirs.map((d) => ({ source: d, mode: 'direct_ro' as const }))
        : []),
    ];

    const gradePrompt = [
      `你是百度一言 ALE 专业工作流项目的「无标答独立客观二元裁判（Grader）」，当前待测对象角色：${target}。`,
      '当前干净工作区仅挂载以下只读文件（注意：**不提供任何参考解答或负样例误差说明**，严格按客观交付物与考点核验）：',
      '- `prompt.md`（任务题目）',
      '- `software_env.md`（软件环境、算力与时限）',
      '- `input_materials/`（原始输入材料及《输入文件清单说明.md》）',
      '- `output_contract/`（输出契约与模版）',
      '- `rubrics_for_grader.json`（全部二元考点定义，含 `id`、`weight`、`desc`、`tolerance`）',
      '- `candidate_outputs/`（待评分的候选交付产物）',
      '- `office_lint.py`（OOXML 公式校验工具）',
      '',
      '裁决铁律：',
      '1. 必须先用 `python3` 检查 `candidate_outputs/` 内全部文件（对 `.xlsx`/`.docx` 先运行 `python3 -B office_lint.py --json candidate_outputs/` 并结合 `openpyxl`/`python-docx` 实读文本、公式与实算值；若候选模型在无头沙盒生成的 `.xlsx` 含合法公式但缺少 XML `<v>` 缓存值，以 `office_lint.py` 实算值为准，严禁仅因缺缓存误杀！）。',
      `2. 必须对 \`rubrics_for_grader.json\` 中全部 ${rubrics.length} 个考点 ID（${rubrics.map((r) => r.id).join(', ')}）逐一输出独立二元判定 \`passed: true | false\`，并在 \`observed\` 中写明从候选交付物直接读到的具体数值、公式、条款或缺失证据。`,
      '3. 完全客观、不偏袒、不给同情分：未满足量化/条件要求或算错口径即判 `passed: false`；逻辑与数值均等价达标则判 `passed: true`。',
    ].join('\n');

    let gradeRes: Awaited<
      ReturnType<
        typeof runAgent<{
          items: Array<{ id: string; passed: boolean; observed: string; rationale: string }>;
        }>
      >
    > | null = null;
    let lastGradeErr: unknown = null;
    for (let gradeAttempt = 1; gradeAttempt <= 2; gradeAttempt += 1) {
      const attemptDiagDir = join(diagDir, `attempt_${gradeAttempt}`);
      await mkdir(attemptDiagDir, { recursive: true, mode: 0o700 });
      try {
        gradeRes = await runAgent<{
          items: Array<{ id: string; passed: boolean; observed: string; rationale: string }>;
        }>(
          {
            task_type: `baidu_ale_grade_${target}`,
            directory: attemptDiagDir,
            workspace_mode: 'cleanroom',
            system_prompt: '',
            prompt: gradePrompt,
            provider: params.graderProvider,
            model: params.graderModel,
            reasoning_effort: params.graderEffort,
            output_format: 'json',
            schema: BLIND_GRADER_JSON_SCHEMA,
            mounts,
            ...(params.graderProvider === 'agy'
              ? { agy_options: { allow_inplace_add_dir: true } }
              : {}),
            capabilities: {
              shell: true,
              network: false,
              web_search: 'disabled',
              load_project_docs: false,
              skills_mode: 'none',
              runtime_read_dirs: pyRuntime.dirs,
            },
            validate: (val: any) => {
              if (!val || typeof val !== 'object' || !Array.isArray(val.items)) {
                throw new Error(`Grader(${target}) 返回 JSON 缺少 items 数组`);
              }
              return val;
            },
            timeout_ms: 12 * 60_000,
            signal: params.signal,
          },
          params.adapter,
        );
        break;
      } catch (err) {
        lastGradeErr = err;
        if (gradeAttempt >= 2 || params.signal?.aborted) {
          throw err;
        }
      }
    }
    if (!gradeRes) {
      throw lastGradeErr instanceof Error ? lastGradeErr : new Error(`Grader(${target}) 执行失败`);
    }

    const byId = new Map<string, { passed: boolean; observed: string; rationale: string }>();
    for (const item of gradeRes.result.items) {
      if (typeof item?.id === 'string') {
        byId.set(item.id.trim(), {
          passed: item.passed === true,
          observed: String(item.observed ?? ''),
          rationale: String(item.rationale ?? ''),
        });
      }
    }

    let totalWeight = 0;
    let awardedCount = 0;
    let coreTotal = 0;
    let corePassed = 0;
    const itemResults: BlindGraderItemResult[] = [];

    for (const r of rubrics) {
      const hit = byId.get(r.id);
      const passed = hit?.passed === true;
      const isCore = Boolean(r.is_core);
      if (isCore) coreTotal += 1;
      if (passed) {
        totalWeight += r.weight;
        awardedCount += 1;
        if (isCore) corePassed += 1;
      }
      itemResults.push({
        id: r.id,
        weight: r.weight,
        is_core: isCore,
        passed,
        awarded_weight: passed ? r.weight : 0,
        observed: hit?.observed || '裁判未返回对应条目观察结果',
        rationale: hit?.rationale || (passed ? '满足达标要求' : '未满足考点达标条件'),
      });
    }

    return {
      target,
      score_100: totalWeight,
      awarded_count: awardedCount,
      total_count: rubrics.length,
      core_total_count: coreTotal,
      core_passed_count: corePassed,
      all_core_passed: coreTotal > 0 ? corePassed === coreTotal : awardedCount === rubrics.length,
      items: itemResults,
      graded_at: new Date().toISOString(),
    };
  } finally {
    await rm(gradeRoot, { recursive: true, force: true }).catch(() => {});
  }
}

const DEFAULT_BLIND_MODEL = 'gpt-6.3-astra';

export async function runBaiduAleBlindEval(params: {
  workflowId?: string;
  fromPackageDir?: string;
  draftPath?: string;
  apiBase?: string;
  storageRoot?: string;
  sourceDigest?: string;
  solverProvider?: string;
  solverModel?: string;
  solverEffort?: string;
  graderProvider?: string;
  graderModel?: string;
  graderEffort?: string;
  timeoutMinutes?: number;
  regradeOnly?: boolean;
  forceFresh?: boolean;
  signal?: AbortSignal;
  agentAdapter?: AgentAdapter<any>;
}): Promise<BaiduAleBlindEvalReport> {
  const apiBase = (params.apiBase || process.env.AI_DISTILL_API_BASE || 'http://127.0.0.1:3700').replace(/\/+$/, '');
  const solverProvider = params.solverProvider || 'codex';
  const solverModel = params.solverModel || DEFAULT_BLIND_MODEL;
  const solverEffort = params.solverEffort || (solverModel === DEFAULT_BLIND_MODEL ? 'medium' : 'high');
  const graderProvider = params.graderProvider || 'codex';
  const graderModel = params.graderModel || DEFAULT_BLIND_MODEL;
  const graderEffort = params.graderEffort || (graderModel === DEFAULT_BLIND_MODEL ? 'medium' : 'high');
  const timeoutMinutes = params.timeoutMinutes ?? 45;

  let workflowId: string | null = params.workflowId ? params.workflowId.trim() : null;
  let questionAttemptId: string | null = null;
  let questionVersion = '';
  let rubricVersion = '';
  let taskId = '';
  let publicInputDigest = '';
  let pkg: BaiduAlePackageV1;
  let stagedBaseDir = '';
  let stagedTaskDir = '';
  let assembledDir = '';
  let blindCacheBaseDir = '';

  if (workflowId) {
    const wfDetail = await httpGetJson(`${apiBase}/api/workflows/${workflowId}`);
    const step4 = Array.isArray(wfDetail?.steps)
      ? wfDetail.steps.find((s: any) => Number(s?.ordinal) === 4)
      : null;
    if (!step4?.result) {
      throw new Error(`工作流 ${workflowId} 尚未完成步骤 4 出题`);
    }
    const draft = step4.result;
    questionVersion = String(draft.question_version ?? wfDetail?.workflow?.current_question_version ?? '');
    rubricVersion = String(draft.rubric_version ?? wfDetail?.workflow?.current_rubric_version ?? '');

    const attempts: any[] = Array.isArray(wfDetail?.attempts) ? wfDetail.attempts : [];
    const step4Attempts = attempts
      .filter((a) => (Number(a?.step_ordinal) === 4 || a?.step_id === step4.id) && a?.status === 'succeeded')
      .sort((a, b) => String(b?.created_at ?? '').localeCompare(String(a?.created_at ?? '')));
    questionAttemptId = step4Attempts[0]?.id ? String(step4Attempts[0].id) : null;

    const attachments = await fetchWorkflowMaterialsViaHttp(apiBase, workflowId, wfDetail);
    const storageRoot = resolve(params.storageRoot || storageDirectory());
    stagedBaseDir = join(storageRoot, workflowId, 'custom-steps', BAIDU_ALE_PROJECT_KEY, 'staged');
    const extracted = extractBaiduAlePackage(draft, workflowId);
    taskId = extracted.taskId;
    stagedTaskDir = join(stagedBaseDir, 'tasks', taskId);
    assembledDir = join(stagedTaskDir, 'assembled');
    blindCacheBaseDir = join(storageRoot, workflowId, 'custom-steps', BAIDU_ALE_PROJECT_KEY, 'blind-cache');

    const assembled = await assembleAndVerifyBaiduAlePackage({
      draft,
      attachments,
      outputParentDir: assembledDir,
      workflowId,
      placeUnderTaskIdSubdir: false,
    });
    pkg = assembled.pkg;
    publicInputDigest = assembled.publicInputDigest;
  } else if (params.fromPackageDir) {
    assembledDir = resolve(params.fromPackageDir);
    if (!existsSync(assembledDir)) {
      throw new Error(`未找到 package 目录: ${assembledDir}`);
    }
    const basicInfo = JSON.parse(await readFile(join(assembledDir, '组件1_任务基本信息.json'), 'utf8'));
    const reportJson = existsSync(join(assembledDir, 'validation_report.json'))
      ? JSON.parse(await readFile(join(assembledDir, 'validation_report.json'), 'utf8'))
      : null;
    taskId = String(reportJson?.task_id || assembledDir.split('/').at(-1) || 'BAIDU-10566-LOCAL');
    publicInputDigest = String(reportJson?.public_input_digest || '');
    const promptText = await readFile(join(assembledDir, '组件2_Prompt题目.md'), 'utf8');
    const rubricsJson = JSON.parse(await readFile(join(assembledDir, '组件8_考点清单.json'), 'utf8'));
    let fullPkg: BaiduAlePackageV1 | null = null;
    if (params.draftPath && existsSync(params.draftPath)) {
      const draft = JSON.parse(await readFile(resolve(params.draftPath), 'utf8'));
      fullPkg = extractBaiduAlePackage(draft).pkg;
      questionVersion = String(draft.question_version ?? 'local');
      rubricVersion = String(draft.rubric_version ?? 'local');
    } else {
      questionVersion = 'local';
      rubricVersion = 'local';
    }

    pkg = fullPkg ?? {
      schema_version: 'baidu_ale_10566_v1',
      task_id: taskId,
      basic_info: basicInfo,
      prompt: promptText,
      input_manifest: [],
      software_env: {
        os: 'see file',
        software_version: 'see file',
        license: 'see file',
        entry_point: 'see file',
        compute: 'see file',
        time_limit: 'see file',
      },
      output_contract: { text: await readFile(join(assembledDir, '组件5_输出契约', '输出契约.md'), 'utf8') },
      reference_files: [],
      neg_fixture: { description: 'local', files: [] },
      rubrics: rubricsJson,
    };

    if (!publicInputDigest) {
      publicInputDigest = sha256Hex(`${promptText}\n${JSON.stringify(basicInfo)}`);
    }
    stagedBaseDir = params.storageRoot
      ? resolve(params.storageRoot)
      : join(assembledDir, '_staged');
    stagedTaskDir = join(stagedBaseDir, 'tasks', taskId);
    blindCacheBaseDir = join(stagedBaseDir, 'blind-cache');
  } else {
    throw new Error('必须提供 --workflow <UUID> 或 --from-package-dir <DIR>');
  }

  await mkdir(stagedTaskDir, { recursive: true, mode: 0o700 });
  const canonicalRubrics = canonicalizeRubrics(pkg.rubrics);
  const solverOutputsDir = join(stagedTaskDir, 'solver_outputs');
  const comp9StagingDir = join(stagedTaskDir, '组件9_模型盲测轨迹与跑分目录');
  await mkdir(comp9StagingDir, { recursive: true, mode: 0o700 });

  const promptMdPath = join(assembledDir, '组件2_Prompt题目.md');
  const softwareEnvMdPath = join(assembledDir, '组件4_软件环境与算力时限声明.md');
  const inputDir = join(assembledDir, '组件3_输入附件');
  const outputContractDir = join(assembledDir, '组件5_输出契约');
  const refDir = join(assembledDir, '组件6_参考产物');
  const negDir = join(assembledDir, '组件7_错误产物负样例');

  // 准备干净的 neg_fixture 目录供裁判（刻意移除负样例说明.md，防裁判偷看误差提示）
  const cleanNegDir = join(stagedTaskDir, '_clean_neg_candidate');
  await rm(cleanNegDir, { recursive: true, force: true });
  await mkdir(cleanNegDir, { recursive: true, mode: 0o700 });
  for (const rel of await listRelativeFilesRecursive(negDir)) {
    if (rel === '负样例说明.md') continue;
    const src = join(negDir, rel);
    const dst = join(cleanNegDir, rel);
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    await copyFile(src, dst);
  }

  const safeSlot = `${solverProvider}__${solverModel.replace(/[^A-Za-z0-9._-]+/g, '_')}__${solverEffort}`;
  const slotCacheDir = join(blindCacheBaseDir, publicInputDigest, safeSlot);

  let execStatus: 'completed' | 'timeout' | 'agent_error' = 'completed';
  let cacheHit = false;
  let regraded = Boolean(params.regradeOnly);
  let modelTurns = 0;
  let toolCalls = 0;
  let solverDurationMinutes = 0;
  let collectedArtifacts: string[] = [];
  let trajectoryJsonl = '';
  let telemetrySummary: Record<string, unknown> = {};
  let recordedSolver = { provider: solverProvider, model: solverModel, effort: solverEffort };

  try {
    if (params.regradeOnly) {
      const existing = await listRelativeFilesRecursive(solverOutputsDir);
      if (existing.length > 0) {
        collectedArtifacts = existing;
        // 旧作答仅重评时，组件 9 与评分报告沿用原作答模型，避免被当前默认值覆盖。
        const reportPath = join(stagedTaskDir, 'blind_score_report.json');
        const originalPath = existsSync(reportPath) ? reportPath : join(comp9StagingDir, 'trajectory.json');
        if (!existsSync(originalPath)) throw new Error('--regrade-only 缺少原作答模型记录');
        const prevReport = JSON.parse(await readFile(originalPath, 'utf8'));
        const original = prevReport?.solver;
        if (!original?.provider || !original.model || !original.effort || prevReport.public_input_digest !== publicInputDigest) {
          throw new Error('--regrade-only 原作答模型信息不全或公开输入已改变');
        }
        recordedSolver = { provider: original.provider, model: original.model, effort: original.effort };
        execStatus = prevReport?.solver?.exec_status || 'completed';
        modelTurns = Number(prevReport?.solver?.model_turns ?? 0);
        toolCalls = Number(prevReport?.solver?.tool_calls ?? 0);
        solverDurationMinutes = Number(prevReport?.solver?.duration_minutes ?? 0);
        const trajJsonlPath = join(comp9StagingDir, 'trajectory.jsonl');
        if (existsSync(trajJsonlPath)) {
          trajectoryJsonl = await readFile(trajJsonlPath, 'utf8');
        }
      } else {
        const cached = await readSolverCache(
          slotCacheDir,
          publicInputDigest,
          solverProvider,
          solverModel,
          solverEffort,
          solverOutputsDir,
        );
        if (!cached) {
          throw new Error('--regrade-only 未找到已保存的 blind solver 产物或缓存');
        }
        cacheHit = true;
        execStatus = cached.exec_status;
        modelTurns = cached.model_turns;
        toolCalls = cached.tool_calls;
        solverDurationMinutes = cached.duration_minutes;
        collectedArtifacts = cached.collected_artifacts;
        trajectoryJsonl = cached.trajectory_jsonl;
        telemetrySummary = cached.telemetry_summary;
      }
    } else {
      const cached = params.forceFresh
        ? null
        : await readSolverCache(
            slotCacheDir,
            publicInputDigest,
            solverProvider,
            solverModel,
            solverEffort,
            solverOutputsDir,
          );
      if (cached) {
        cacheHit = true;
        execStatus = cached.exec_status;
        modelTurns = cached.model_turns;
        toolCalls = cached.tool_calls;
        solverDurationMinutes = cached.duration_minutes;
        collectedArtifacts = cached.collected_artifacts;
        trajectoryJsonl = cached.trajectory_jsonl;
        telemetrySummary = cached.telemetry_summary;
      } else {
        // Stage A: 真实零剧透盲测隔离执行
        const workRoot = await mkdtemp(join(tmpdir(), `baidu-ale-blind-solver-`));
        const workspaceDir = join(workRoot, 'workspace');
        const envDst = join(workspaceDir, 'input', 'environment');
        const constraintDst = join(workspaceDir, 'input', 'constraint');
        const outputDst = join(workspaceDir, 'output');
        const scratchDst = join(workRoot, 'scratch');
        const diagDir = join(workRoot, 'diag');
        const pyRuntime = resolveMacPythonRuntimeDirs();
        const startedMs = Date.now();

        try {
          await Promise.all([
            mkdir(envDst, { recursive: true, mode: 0o700 }),
            mkdir(constraintDst, { recursive: true, mode: 0o700 }),
            mkdir(outputDst, { recursive: true, mode: 0o700 }),
            mkdir(scratchDst, { recursive: true, mode: 0o700 }),
            mkdir(diagDir, { recursive: true, mode: 0o700 }),
          ]);

          await cp(inputDir, envDst, { recursive: true, dereference: false });
          await cp(outputContractDir, constraintDst, { recursive: true, dereference: false });
          for (const dir of [envDst, constraintDst]) {
            for (const rel of await listRelativeFilesRecursive(dir)) {
              await chmod(join(dir, rel), 0o444).catch(() => {});
            }
          }

          const preSnapshot = new Map<string, string>();
          for (const rel of await listRelativeFilesRecursive(workspaceDir)) {
            if (rel.startsWith('input/')) continue;
            preSnapshot.set(rel, sha256Hex(new Uint8Array(await readFile(join(workspaceDir, rel)))));
          }

          const promptBody = await readFile(promptMdPath, 'utf8');
          const swBody = await readFile(softwareEnvMdPath, 'utf8');
          const ocBody = renderOutputContractMd(pkg);
          const solverPrompt = [
            `# 任务：${pkg.basic_info.title}`,
            '',
            promptBody.trim(),
            '',
            '---',
            '## 工作区目录与运行环境约定（公开输入契约）',
            '- 全部只读输入材料位于 `input/environment/`（含《输入文件清单说明.md》及全套案件/业务附件）。',
            '- 输出契约与要求模板位于 `input/constraint/`（详阅 `输出契约.md`）。',
            '- 请将全部最终交付文件直接写入 `output/` 目录下，文件名与格式严格遵守输出契约。',
            '',
            swBody.trim(),
            '',
            ocBody.trim(),
          ].join('\n');

          try {
            const agentRes = await runAgent<ArtifactsOutputPayload>(
              {
                task_type: 'baidu_ale_blind_rollout',
                directory: diagDir,
                working_directory: workspaceDir,
                output_directory: outputDst,
                scratch_directory: scratchDst,
                workspace_mode: 'direct',
                system_prompt: '',
                prompt: solverPrompt,
                provider: solverProvider,
                model: solverModel,
                reasoning_effort: solverEffort,
                output_format: 'artifacts',
                settle_mode: solverProvider === 'agy' ? 'strict' : 'observe',
                mounts: [
                  { source: envDst, mode: 'direct_ro' },
                  { source: constraintDst, mode: 'direct_ro' },
                  ...(solverProvider === 'agy'
                    ? pyRuntime.dirs.map((d) => ({ source: d, mode: 'direct_ro' as const }))
                    : []),
                ],
                ...(solverProvider === 'agy'
                  ? { agy_options: { allow_inplace_add_dir: true } }
                  : {}),
                capabilities: {
                  shell: true,
                  network: false,
                  web_search: 'disabled',
                  load_project_docs: false,
                  skills_mode: 'none',
                  runtime_read_dirs: pyRuntime.dirs,
                },
                codex_options: {
                  session_mode: 'isolated_home',
                  scrub_work_root: workRoot,
                },
                validate: (v: any) => v as ArtifactsOutputPayload,
                timeout_ms: timeoutMinutes === 0 ? 0 : Math.max(1, timeoutMinutes) * 60_000,
                signal: params.signal,
              },
              params.agentAdapter,
            );

            solverDurationMinutes = Number(((Date.now() - startedMs) / 60_000).toFixed(2));
            const term = agentRes.telemetry?.termination_status;
            execStatus =
              term === 'timeout'
                ? 'timeout'
                : term === 'process_failed' || term === 'cancelled'
                  ? 'agent_error'
                  : 'completed';
            modelTurns = Number(agentRes.telemetry?.model_turns ?? 0);
            toolCalls = Number(agentRes.telemetry?.tool_calls ?? 0);
            trajectoryJsonl = String(agentRes.telemetry?.normalized_trajectory_jsonl ?? '');
            if (!trajectoryJsonl) {
              const eventsFallbackPath = join(diagDir, 'output', 'events.jsonl');
              if (existsSync(eventsFallbackPath)) {
                trajectoryJsonl = await readFile(eventsFallbackPath, 'utf8');
              }
            }
            telemetrySummary = {
              session_id: agentRes.session_id,
              provider: agentRes.provider,
              model: agentRes.model,
              returned_model: agentRes.returned_model ?? null,
              termination_status: term ?? 'completed',
              exit_code: agentRes.telemetry?.exit_code ?? null,
              input_tokens: agentRes.telemetry?.input_tokens ?? null,
              cached_input_tokens: agentRes.telemetry?.cached_input_tokens ?? null,
              uncached_input_tokens: agentRes.telemetry?.uncached_input_tokens ?? null,
              output_tokens: agentRes.telemetry?.output_tokens ?? null,
              reasoning_output_tokens: agentRes.telemetry?.reasoning_output_tokens ?? null,
              total_tokens: agentRes.telemetry?.total_tokens ?? null,
              duration_ms: agentRes.duration_ms,
            };
          } catch (solverErr) {
            solverDurationMinutes = Number(((Date.now() - startedMs) / 60_000).toFixed(2));
            const errMsg = solverErr instanceof Error ? solverErr.message : String(solverErr);
            const isTimeoutErr = /超时|timeout/i.test(errMsg);
            execStatus = isTimeoutErr ? 'timeout' : 'agent_error';
            const eventsFallbackPath = join(diagDir, 'output', 'events.jsonl');
            if (existsSync(eventsFallbackPath)) {
              trajectoryJsonl = await readFile(eventsFallbackPath, 'utf8').catch(() => '');
              if (trajectoryJsonl) {
                const lines = trajectoryJsonl.split('\n').filter(Boolean);
                modelTurns = lines.filter((l) => l.includes('"step_type":"agent_response"')).length;
                toolCalls = lines.filter((l) => l.includes('"step_type":"tool"')).length;
              }
            }
            telemetrySummary = {
              provider: solverProvider,
              model: solverModel,
              termination_status: execStatus,
              error: errMsg,
              duration_ms: Date.now() - startedMs,
            };
          }

          await rm(solverOutputsDir, { recursive: true, force: true });
          await mkdir(solverOutputsDir, { recursive: true, mode: 0o700 });
          await copyRegularFilesRecursive(outputDst, solverOutputsDir);

          // 增量回收写入 workspace 根目录的非脚本正式产物（不带 .py/.sh/.log 等临时脚本）
          for (const rel of await listRelativeFilesRecursive(workspaceDir)) {
            if (rel.startsWith('input/') || rel.startsWith('output/')) continue;
            const segs = rel.split('/');
            const base = segs.at(-1) || '';
            if (
              rel === 'AGENTS.md' ||
              segs.some((s) => s.startsWith('.') || s === '__pycache__') ||
              base.startsWith('.~lock') ||
              base.startsWith('~$') ||
              /\.(pyc|pyo|tmp|log|py|sh)$/i.test(base)
            ) {
              continue;
            }
            const bytes = new Uint8Array(await readFile(join(workspaceDir, rel)));
            if (preSnapshot.get(rel) === sha256Hex(bytes)) continue;
            const extraPath = join(solverOutputsDir, '_workspace_extra', rel);
            await mkdir(dirname(extraPath), { recursive: true, mode: 0o700 });
            await writeFile(extraPath, bytes, { mode: 0o600 });
          }

          collectedArtifacts = await listRelativeFilesRecursive(solverOutputsDir);

          if (execStatus === 'completed' && collectedArtifacts.length > 0) {
            const artCacheDir = join(slotCacheDir, 'artifacts');
            await rm(slotCacheDir, { recursive: true, force: true }).catch(() => {});
            await mkdir(artCacheDir, { recursive: true, mode: 0o700 });
            await copyRegularFilesRecursive(solverOutputsDir, artCacheDir);
            if (trajectoryJsonl) {
              await writeFile(join(slotCacheDir, 'trajectory.jsonl'), trajectoryJsonl, {
                encoding: 'utf8',
                mode: 0o600,
              });
            }
            const artRecords = await Promise.all(
              collectedArtifacts.map(async (rel) => {
                const b = new Uint8Array(await readFile(join(artCacheDir, rel)));
                return { path: rel, sha256: sha256Hex(b), bytes: b.byteLength };
              }),
            );
            await writeFile(
              join(slotCacheDir, 'solver_meta.json'),
              `${JSON.stringify(
                {
                  schema_version: 'baidu_ale.blind_cache.v1',
                  public_input_digest: publicInputDigest,
                  solver_provider: solverProvider,
                  solver_model: solverModel,
                  solver_effort: solverEffort,
                  exec_status: 'completed',
                  model_turns: modelTurns,
                  tool_calls: toolCalls,
                  duration_minutes: solverDurationMinutes,
                  collected_artifacts: artRecords,
                  telemetry_summary: telemetrySummary,
                  cached_at: new Date().toISOString(),
                },
                null,
                2,
              )}\n`,
              { encoding: 'utf8', mode: 0o600 },
            );
          }
        } finally {
          await rm(workRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    // Stage B: 并发执行 3 路独立客观二元裁判
    const commonGradeArgs = {
      promptMdPath,
      softwareEnvMdPath,
      inputMaterialsDir: inputDir,
      outputContractDir,
      rubrics: canonicalRubrics,
      graderProvider,
      graderModel,
      graderEffort,
      adapter: params.agentAdapter,
      signal: params.signal,
    };

    const [blindSummary, negSummary, refSummary] = await Promise.all([
      gradeCandidateDirectory({
        ...commonGradeArgs,
        target: 'blind_solver',
        candidateDir: solverOutputsDir,
      }),
      gradeCandidateDirectory({
        ...commonGradeArgs,
        target: 'neg_fixture',
        candidateDir: cleanNegDir,
      }),
      gradeCandidateDirectory({
        ...commonGradeArgs,
        target: 'reference_files',
        candidateDir: refDir,
      }),
    ]);

    const gates = {
      blind_below_60: blindSummary.score_100 < 60,
      blind_not_core_all_pass_ge_80: !(blindSummary.all_core_passed && blindSummary.score_100 >= 80),
      neg_in_20_to_90: negSummary.score_100 >= 20 && negSummary.score_100 <= 90,
      reference_exact_100: refSummary.score_100 === 100,
    };

    const failureReasons: string[] = [];
    const timeboxedWithFullDeliverables =
      execStatus === 'timeout' &&
      modelTurns >= 8 &&
      Boolean(trajectoryJsonl) &&
      collectedArtifacts.length >= pkg.reference_files.length;
    const execOk = execStatus === 'completed' || timeboxedWithFullDeliverables;

    if (!execOk) {
      if (execStatus === 'timeout') {
        failureReasons.push(
          `盲测模型执行超时且未产出完整交付文件 (exec_status=timeout, turns=${modelTurns}, artifacts=${collectedArtifacts.length}/${pkg.reference_files.length})`,
        );
      } else {
        failureReasons.push(`盲测模型执行异常 (exec_status=${execStatus})`);
      }
    }
    if (!gates.blind_below_60) {
      failureReasons.push(`盲测模型得分 ${blindSummary.score_100}% >= 60%（难度不足，未通过区分度门禁）`);
    }
    if (!gates.blind_not_core_all_pass_ge_80) {
      failureReasons.push(
        `盲测模型核心考点全过且得分 ${blindSummary.score_100}% >= 80%（命中官方不合格条件）`,
      );
    }
    if (!gates.neg_in_20_to_90) {
      failureReasons.push(`错误负样例得分 ${negSummary.score_100}% 超出 [20%, 90%] 有效诊断区间`);
    }
    if (!gates.reference_exact_100) {
      failureReasons.push(`参考产物未达到 100% 满分（当前 ${refSummary.score_100}%），请修复参考成品或 Rubric 自足性`);
    }

    const passed = execOk && failureReasons.length === 0;

    const comp9FilesDir = join(comp9StagingDir, 'artifacts');
    await rm(comp9FilesDir, { recursive: true, force: true });
    await mkdir(comp9FilesDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(solverOutputsDir, comp9FilesDir);

    if (trajectoryJsonl) {
      await writeFile(join(comp9StagingDir, 'trajectory.jsonl'), trajectoryJsonl, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }

    await writeFile(
      join(comp9StagingDir, 'trajectory.json'),
      `${JSON.stringify(
        {
          schema_version: 'baidu_ale_10566.blind_trajectory.v1',
          workflow_id: workflowId,
          task_id: taskId,
          public_input_digest: publicInputDigest,
          solver: {
            ...recordedSolver,
            exec_status: execStatus,
            model_turns: modelTurns,
            tool_calls: toolCalls,
            duration_minutes: solverDurationMinutes,
            telemetry_summary: telemetrySummary,
          },
          collected_artifacts: collectedArtifacts,
          trajectory_jsonl_file: trajectoryJsonl ? 'trajectory.jsonl' : null,
          recorded_at: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const comp9ZipPath = join(stagedTaskDir, '组件9_模型盲测轨迹与跑分包.zip');
    const prelimReportPath = join(stagedTaskDir, 'blind_score_report.json');
    const evaluatedAt = new Date().toISOString();

    const reportWithoutHash: BaiduAleBlindEvalReport = {
      schema_version: 'baidu_ale_10566.blind_eval_report.v1',
      passed,
      failure_reasons: failureReasons,
      workflow_id: workflowId,
      task_id: taskId,
      question_attempt_id: questionAttemptId,
      question_version: questionVersion,
      rubric_version: rubricVersion,
      public_input_digest: publicInputDigest,
      solver: {
        ...recordedSolver,
        exec_status: execStatus,
        cache_hit: cacheHit,
        regraded,
        model_turns: modelTurns,
        tool_calls: toolCalls,
        duration_minutes: solverDurationMinutes,
        collected_artifacts: collectedArtifacts,
        trajectory_jsonl_present: Boolean(trajectoryJsonl),
      },
      grader: {
        provider: graderProvider,
        model: graderModel,
        effort: graderEffort,
      },
      scores: {
        blind_solver: blindSummary,
        neg_fixture: negSummary,
        reference_files: refSummary,
      },
      gates,
      component9_zip_path: comp9ZipPath,
      component9_zip_sha256: '',
      staged_task_dir: stagedTaskDir,
      report_path: prelimReportPath,
      evaluated_at: evaluatedAt,
    };

    await writeFile(join(comp9StagingDir, 'blind_score_report.json'), `${JSON.stringify(reportWithoutHash, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const zipRes = await buildZipFromDirectory(comp9StagingDir, comp9ZipPath);
    reportWithoutHash.component9_zip_sha256 = zipRes.zipSha256;

    await writeFile(prelimReportPath, `${JSON.stringify(reportWithoutHash, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    await writeFile(
      join(stagedBaseDir, '.source-digest.json'),
      `${JSON.stringify(
        {
          schema_version: 'baidu_ale_10566.staged_digest.v1',
          workflow_id: workflowId,
          task_id: taskId,
          question_attempt_id: questionAttemptId,
          question_version: questionVersion,
          rubric_version: rubricVersion,
          public_input_digest: publicInputDigest,
          ...(params.sourceDigest ? { source_digest: params.sourceDigest } : {}),
          blind_passed: passed,
          updated_at: evaluatedAt,
        },
        null,
        2,
      )}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    return reportWithoutHash;
  } finally {
    await rm(cleanNegDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const hasFlag = (flag: string): boolean => args.includes(flag);

  const workflowId = getOpt('--workflow');
  const fromPackageDir = getOpt('--from-package-dir');
  if (!workflowId && !fromPackageDir) {
    throw new Error(
      `用法: bun projects/百度ALE多行业/scripts/blind-eval.ts (--workflow <UUID> | --from-package-dir <DIR>) [--draft <result.json>] [--solver-provider codex] [--solver-model ${DEFAULT_BLIND_MODEL}] [--solver-effort medium] [--grader-model ${DEFAULT_BLIND_MODEL}] [--grader-effort medium] [--blind-timeout-min 45] [--regrade-only] [--force-fresh]`,
    );
  }

  const report = await runBaiduAleBlindEval({
    workflowId,
    fromPackageDir,
    draftPath: getOpt('--draft'),
    apiBase: getOpt('--api-base'),
    storageRoot: getOpt('--storage-root'),
    sourceDigest: getOpt('--source-digest'),
    solverProvider: getOpt('--solver-provider'),
    solverModel: getOpt('--solver-model'),
    solverEffort: getOpt('--solver-effort'),
    graderProvider: getOpt('--grader-provider'),
    graderModel: getOpt('--grader-model'),
    graderEffort: getOpt('--grader-effort'),
    timeoutMinutes: getOpt('--blind-timeout-min') ? Number(getOpt('--blind-timeout-min')) : undefined,
    regradeOnly: hasFlag('--regrade-only'),
    forceFresh: hasFlag('--force-fresh'),
  });

  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    process.exit(2);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[baidu-ale-blind-eval] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
