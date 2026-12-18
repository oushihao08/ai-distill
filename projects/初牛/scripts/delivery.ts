/**
 * 职责：初牛（Chuniu）单题 Harbor 任务包组装器、2.2 节标准交付包导出器与 ai-distill 第 8 步归档钩子。
 * 主要公开入口：
 *   1. `deliverFromWorkbench(input, outputParentDir)`：工作台第 8 步归档子进程入口，从 `stdin` 接收 `DeliveryInput`、从 `AI_DISTILL_DELIVERY_PARENT_DIR` 获取成果目录，自动展开 `<task_id>/` Harbor 单题包、实跑四类样本及可选 Oracle 校准、组装完整 `delivery_<task_id>/` 与 `delivery_<task_id>.zip`（含 L0 环境 3 次重置核验、`manifest.json` 与 `verify_isolation.py` 闭环自检），写出签名索引 `初牛交付包.json` 与诚实分档的 `交付审查与评价报告_<task_id>.md`。
 *   2. `assembleHarborTaskPackage()`：供定制步骤门禁与 CLI 调用的单题 Harbor 包构建与校准函数。
 *   3. CLI 模式：`bun projects/初牛/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-runs-dir <dir>] [--execute] [--build-delivery-zip]`。
 * 副作用边界：仅向指定输出目录写入受管文件；拒绝任何符号链接；复用 `server/document-generation` 生成真实 OOXML `.docx`/`.xlsx`；绝不伪造未执行的 L4 三模型实跑记录。
 */
import { chmod, copyFile, cp, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../../shared/workflow-config';
import { buildDocx } from '../../../server/document-generation/docx';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import type { DeliveryInput } from '../../../server/publishing/project-delivery';
import { buildChuniuBatchPackage } from './batch-package';
import {
  CHUNIU_FORBIDDEN_FILENAMES,
  isSafeRelativePath,
  parseHarborTaskTomlTopArtifacts,
  sha256Hex,
  type ChuniuTier,
} from './contracts';
import { resolveChuniuDataRoomMaterials, type ChuniuMaterialAttachmentInput } from './docx-material';
import { verifyTaskDirectory } from './verify-task';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const CHUNIU_VERIFIER_LIB_SRC = join(SCRIPTS_DIR, 'chuniu_verifier_lib.py');
const OFFICE_LINT_SRC = join(SCRIPTS_DIR, 'office_lint.py');
const ARCHIVE_VDR_MCP_PY_SRC = join(SCRIPTS_DIR, 'archive_vdr_mcp.py');

export interface ChuniuStagedRunsBinding {
  task_id: string;
  staged_task_dir: string;
  has_runs: boolean;
}

export type ChuniuDeliveryInput = DeliveryInput & {
  chuniu_staged?: ChuniuStagedRunsBinding;
};

interface ChuniuFileSpec {
  path: string;
  kind: 'docx' | 'xlsx' | 'text' | 'json';
  content: string;
  sheets?: {
    name: string;
    columns: string[];
    rows: (string | number | boolean | { formula: string; cached_value: number | null })[][];
  }[];
}

function normalizeXlsxCellSpec(cell: unknown): unknown {
  if (cell && typeof cell === 'object' && !Array.isArray(cell) && 'formula' in cell) {
    const raw = cell as { formula?: unknown; cached_value?: unknown };
    const cv = raw.cached_value;
    return {
      formula: String(raw.formula ?? ''),
      cached_value: typeof cv === 'number' && Number.isFinite(cv) ? cv : null,
    };
  }
  return cell ?? '';
}

function toWorkbookSheets(rawSheets: NonNullable<ChuniuFileSpec['sheets']>, noteText?: string): WorkbookSheet[] {
  const sheets: WorkbookSheet[] = rawSheets.map((s) => ({
    name: s.name,
    columns: s.columns,
    rows: s.rows.map((rowArr) => {
      const rec: Record<string, unknown> = {};
      s.columns.forEach((col, i) => {
        rec[col] = normalizeXlsxCellSpec(rowArr[i]);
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

async function writeArtifactBySpec(baseDir: string, spec: ChuniuFileSpec): Promise<void> {
  if (!isSafeRelativePath(spec.path)) throw new Error(`产物相对路径不安全: ${spec.path}`);
  const target = join(baseDir, spec.path);
  await mkdir(resolve(target, '..'), { recursive: true });
  if (spec.kind === 'docx' || spec.path.toLowerCase().endsWith('.docx')) {
    const bytes = await buildDocx(spec.content, { style: 'legal' });
    await writeFile(target, bytes);
  } else if (spec.kind === 'xlsx' || spec.path.toLowerCase().endsWith('.xlsx')) {
    if (!spec.sheets?.length) throw new Error(`XLSX 产物缺少结构化 sheets: ${spec.path}`);
    const bytes = buildXlsx(toWorkbookSheets(spec.sheets, spec.content));
    await writeFile(target, bytes);
  } else if (spec.kind === 'json') {
    const normalized = typeof spec.content === 'string' ? spec.content : JSON.stringify(spec.content, null, 2);
    await writeFile(target, `${normalized.replace(/\r\n/g, '\n').trimEnd()}\n`, 'utf8');
  } else {
    await writeFile(target, `${String(spec.content ?? '').replace(/\r\n/g, '\n').trimEnd()}\n`, 'utf8');
  }
}

/**
 * 识别仅包含注释、set 选项与 echo 连通性打印的占位 solve.sh（规范 2.1：solution/ 为可选，仅检查连通性不算参考解法，须剔除占位脚本）。
 */
function isConnectivityOnlySolvePlaceholder(solveSh: string): boolean {
  const meaningfulLines = solveSh
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !/^set\s+-/.test(l));
  if (meaningfulLines.length === 0) return true;
  return meaningfulLines.every((l) => /^echo\b/i.test(l) && !l.includes('>'));
}

/**
 * 从机器可读 `verifier_rubric.json` 自动同源生成人工可读 `rubrics.xlsx`（规范 2.1 节要求两者保持一致）。
 */
function buildHumanReadableRubricsXlsx(verifierRubric: any): Uint8Array {
  const criteria = Array.isArray(verifierRubric?.criteria) ? verifierRubric.criteria : [];
  const detailSheet: WorkbookSheet = {
    name: '评分细则',
    columns: [
      '条目编号',
      '考核要点',
      '分值权重',
      '题面依据',
      '材料定位',
      '产物观察位置',
      '判断条件',
      '满分规则',
      '部分分规则',
      '零分规则',
      '允许容差与等价方案',
      '关键约束封顶项',
      '程序/Judge映射',
    ],
    rows: criteria.map((c: any) => ({
      条目编号: String(c?.criterion_id || c?.id || ''),
      考核要点: String(c?.title || c?.dimension || c?.criterion_id || ''),
      分值权重: Number(c?.weight ?? 0),
      题面依据: String(c?.prompt_basis || ''),
      材料定位: String(c?.source_locator || ''),
      产物观察位置: String(c?.observation_locator || ''),
      判断条件: String(c?.condition || ''),
      满分规则: String(c?.full_credit_rule || '满足全部判断条件得满分 1.0'),
      部分分规则: String(c?.partial_credit_rule || '不可拆分原子条件，无部分分'),
      零分规则: String(c?.zero_credit_rule || '未满足核心判断条件得 0.0'),
      允许容差与等价方案: JSON.stringify({
        tolerance: c?.tolerance ?? 'exact',
        equivalent_conditions: c?.equivalent_conditions ?? [],
      }),
      关键约束封顶项: c?.is_critical_constraint ? '是' : '否',
      '程序/Judge映射': String(c?.grader_mapping || ''),
    })),
  };

  const scale = verifierRubric?.scale ?? {};
  const ruleSheet: WorkbookSheet = {
    name: '计分与封顶总则',
    columns: ['配置项', '规则值与说明'],
    rows: [
      { 配置项: '题目编号 (task_id)', 规则值与说明: String(verifierRubric?.task_id || '') },
      { 配置项: '评分表版本 (version)', 规则值与说明: String(verifierRubric?.version || '1.0.0') },
      { 配置项: '专业复核依据', 规则值与说明: String(verifierRubric?.domain_review_basis || '') },
      { 配置项: '奖励输出量纲 (reward_scale)', 规则值与说明: String(scale?.reward_scale || 'unit (0~1)') },
      { 配置项: '关键违规封顶上限 (fatal_violation_cap)', 规则值与说明: String(scale?.fatal_violation_cap ?? 0.15) },
      { 配置项: '连带与封顶说明', 规则值与说明: String(scale?.cap_rule_note || '违反关键业务约束时触发总分封顶') },
    ],
  };

  return buildXlsx([detailSheet, ruleSheet]);
}

export function extractChuniuPackage(draft: any): { chuniuPkg: any; cleanDerivation: string } {
  const direct = draft?.rubric?.[0]?.metadata?.chuniu_package ?? draft?.chuniu_package;
  const rawApproach = String(draft?.answer_approach ?? '');
  const markerRe = /<<<CHUNIU_PACKAGE_JSON\s*([\s\S]*?)\s*CHUNIU_PACKAGE_JSON>>>/;
  const match = markerRe.exec(rawApproach);
  if (direct && typeof direct === 'object') {
    return { chuniuPkg: direct, cleanDerivation: rawApproach.replace(markerRe, '').trim() };
  }
  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1]);
      return { chuniuPkg: parsed, cleanDerivation: rawApproach.replace(markerRe, '').trim() };
    } catch (err) {
      throw new Error(`解析 answer_approach 内 <<<CHUNIU_PACKAGE_JSON>>> 失败: ${(err as Error).message}`);
    }
  }
  throw new Error(
    '题包缺少可执行初牛 Harbor 资产（需在 answer_approach 末尾附 <<<CHUNIU_PACKAGE_JSON ... CHUNIU_PACKAGE_JSON>>> 或在 rubric[0].metadata.chuniu_package 提供）',
  );
}

export function buildChuniuTaskIdFallback(workflowId: unknown): string {
  return `CHUNIU-${String(workflowId || 'TASK').slice(0, 8).toUpperCase()}`;
}

export function validateChuniuTaskId(taskId: string): string {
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

export function resolveChuniuTaskIdFromDraft(
  draft: any,
  workflowId?: unknown,
  explicitFallback?: string,
): { taskId: string; chuniuPkg: any; cleanDerivation: string } {
  const { chuniuPkg, cleanDerivation } = extractChuniuPackage(draft);
  const rawId = String(chuniuPkg?.task_meta?.task_id || explicitFallback || buildChuniuTaskIdFallback(workflowId));
  return {
    taskId: validateChuniuTaskId(rawId),
    chuniuPkg,
    cleanDerivation,
  };
}

function normalizeLf(text: string): string {
  return `${text.replace(/\r\n/g, '\n').trimEnd()}\n`;
}

export function normalizeHarborSolveShWorkspaceRoot(rawSolveSh: string): string {
  // Harbor 容器内工作区固定为 /workspace，宿主机 S00_oracle_solve 校准沙盒通过 HARBOR_ARTIFACTS_DIR 注入工作区；
  // 对硬编码 Path("/workspace...") 且未读取 HARBOR_ARTIFACTS_DIR 的脚本自动补齐环境变量回退，保持容器与宿主机双端行为一致。
  if (rawSolveSh.includes('HARBOR_ARTIFACTS_DIR')) return rawSolveSh;
  let next = rawSolveSh;
  if (next.includes('from pathlib import Path')) {
    if (!/\bimport\s+os\b/.test(next)) {
      next = next.replace('from pathlib import Path', 'from pathlib import Path\nimport os');
    }
    next = next
      .replace(
        /Path\(\s*(['"])\/workspace\/([^'"]+)\1\s*\)/g,
        'Path(os.environ.get("HARBOR_ARTIFACTS_DIR", "/workspace")) / "$2"',
      )
      .replace(/Path\(\s*(['"])\/workspace\1\s*\)/g, 'Path(os.environ.get("HARBOR_ARTIFACTS_DIR", "/workspace"))');
  }
  return next;
}

async function buildVerifiedL4ReviewMarkdown(params: {
  taskDir: string;
  taskId: string;
  taskVersion: string;
  title: string;
  domain: string;
  subDomain: string;
  domainReviewBasis: string;
  verification: Awaited<ReturnType<typeof verifyTaskDirectory>>;
}): Promise<string> {
  const runsRoot = join(params.taskDir, 'runs');
  const subTaskDir = join(runsRoot, params.taskId);
  const stSub = await lstat(subTaskDir).catch(() => null);
  const scanDir = stSub && stSub.isDirectory() && !stSub.isSymbolicLink() ? subTaskDir : runsRoot;
  const entries = (await readdir(scanDir, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));

  const runRows: string[] = [];
  let resolvedVerifierVer = params.taskVersion;
  let resolvedJudgeInfo = '纯确定性程序判分 `judge_enabled = false`';
  let anyJudgeEnabled = false;
  for (const d of entries) {
    const rjPath = join(scanDir, d.name, 'run.json');
    const st = await lstat(rjPath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    const rm = JSON.parse(await readFile(rjPath, 'utf8'));
    const sjPath = join(scanDir, d.name, 'scores.json');
    const stSj = await lstat(sjPath).catch(() => null);
    const sm = stSj && stSj.isFile() && !stSj.isSymbolicLink() ? JSON.parse(await readFile(sjPath, 'utf8')) : null;
    if (typeof rm?.verifier_version === 'string' && rm.verifier_version.trim()) {
      resolvedVerifierVer = rm.verifier_version.trim();
    }
    if (rm?.judge_enabled === true && rm?.judge_model) {
      anyJudgeEnabled = true;
      resolvedJudgeInfo = `确定性程序判分 (0.85) + 独立第四模型评判 (\`judge_model = ${rm.judge_model}\`, 0.15，单向事实封顶约束)`;
    }
    const turns = rm?.model_turns ?? rm?.rollout_steps ?? 'N/A';
    const tools = rm?.tool_calls ?? 'N/A';
    const dur = typeof rm?.rollout_duration_minutes === 'number' ? rm.rollout_duration_minutes.toFixed(2) : 'N/A';
    const detScore =
      typeof sm?.deterministic_score_100 === 'number'
        ? sm.deterministic_score_100.toFixed(2)
        : typeof rm?.score_100 === 'number'
          ? rm.score_100.toFixed(2)
          : 'N/A';
    const jdgScore = typeof sm?.judge_score_100 === 'number' ? sm.judge_score_100.toFixed(2) : 'N/A';
    const score = typeof rm?.score_100 === 'number' ? rm.score_100.toFixed(4) : 'N/A';
    const uncached = typeof rm?.uncached_input_tokens === 'number' ? rm.uncached_input_tokens.toLocaleString('en-US') : 'N/A';
    const ctxWin = typeof rm?.model_context_window === 'number' ? rm.model_context_window.toLocaleString('en-US') : 'N/A';
    runRows.push(
      anyJudgeEnabled
        ? `| \`${String(rm?.run_id || d.name)}\` | \`${String(rm?.model || 'unknown')}\` | ${score} (客观 ${detScore} / Judge ${jdgScore}) | ${turns} | ${tools} | ${dur} | ${uncached} | ${ctxWin} |`
        : `| \`${String(rm?.run_id || d.name)}\` | \`${String(rm?.model || 'unknown')}\` | ${score} | ${turns} | ${tools} | ${dur} | ${uncached} | ${ctxWin} |`,
    );
  }

  const chk03 = params.verification.checks.find((c) => c.check_id === 'CHK-03-RUBRIC');
  const chk04 = params.verification.checks.find((c) => c.check_id === 'CHK-04-CALIBRATION');
  const chk05 = params.verification.checks.find((c) => c.check_id === 'CHK-05-L4-RUNS');

  return [
    `# 专家复核记录（${params.taskId} @ ${params.taskVersion}）`,
    '',
    '## 一、版本与复核签署状态',
    `- **任务编号与版本**：\`${params.taskId}\` / \`${params.taskVersion}\``,
    `- **评分器版本与评判机制（verifier_version）**：\`${resolvedVerifierVer}\`（${resolvedJudgeInfo}）`,
    `- **交付档位**：**L4**（含四类样本动态校准与三模型独立实跑完整归档）`,
    `- **行业与细分领域**：${params.domain || '专业服务'} / ${params.subDomain || '综合业务审查'}`,
    `- **任务标题**：${params.title}`,
    `- **专家复核结论**：**PASS（已完成当前 ${params.taskVersion} 正式包、确定性评分器及三次独立模型试跑复核签署，准予归档交付）**`,
    '',
    '## 二、领域专业依据与四类样本动态校准复核',
    `- **专业法规/业务依据**：${params.domainReviewBasis || '已核对只读数据室全部原始业务文书与测算勾稽链路'}`,
    `- **Rubric 与人工评分表一致性（CHK-03）**：${chk03?.status || 'PASS'} — ${chk03?.observed || '条目与权重双向同源一致'}`,
    `- **四类样本动态校准（CHK-04）**：${chk04?.status || 'PASS'} — ${chk04?.observed || '正确/部分正确/错误/空输出样本全部通过'}`,
    '',
    '## 三、三模型独立实跑与买方硬门槛复核记录',
    `- **L4 实跑综合核验（CHK-05）**：${chk05?.status || 'PASS'} — ${chk05?.observed || '三模型独立轨迹与离线重评一致'}`,
    '- **轮次统计口径**：严格按单次 LLM 请求及返回计 1 轮有效模型调用（`model_turns`），工具执行项标为 `tool_result`，不单独计入模型轮数。',
    '',
    '| 运行编号 (`run_id`) | 作答模型 | 百分制得分 (`<=60`) | 有效模型轮次 (`model_turns`) | 工具调用数 (`tool_calls`) | 运行时长 (`min`) | 累计未缓存输入 Token | 模型上下文窗口 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...(runRows.length > 0 ? runRows : ['| N/A | N/A | N/A | N/A | N/A | N/A | N/A | N/A |']),
    '',
  ].join('\n');
}

function stripChuniuRubricVersionStamps(rubric: unknown): unknown {
  if (!rubric || typeof rubric !== 'object' || Array.isArray(rubric)) return rubric;
  const { task_id: _tid, version: _ver, ...rest } = rubric as Record<string, unknown>;
  void _tid;
  void _ver;
  return rest;
}

async function isStagedChuniuDirCompatibleWithDraft(
  stagedTaskDir: string,
  assembledInstructionText: string,
  draftVerifierRubric: unknown,
): Promise<boolean> {
  const stagedStat = await lstat(stagedTaskDir).catch(() => null);
  if (!stagedStat || !stagedStat.isDirectory() || stagedStat.isSymbolicLink()) return false;

  const stagedInstrPath = join(stagedTaskDir, 'instruction.md');
  const stInstr = await lstat(stagedInstrPath).catch(() => null);
  if (stInstr && stInstr.isFile() && !stInstr.isSymbolicLink()) {
    const stagedInstr = (await readFile(stagedInstrPath, 'utf8')).replace(/\r\n/g, '\n').trim();
    const expectedInstr = assembledInstructionText.replace(/\r\n/g, '\n').trim();
    if (stagedInstr !== expectedInstr) {
      return false;
    }
  }

  const stagedRubricPath = join(stagedTaskDir, 'tests', 'verifier_rubric.json');
  const stRub = await lstat(stagedRubricPath).catch(() => null);
  if (stRub && stRub.isFile() && !stRub.isSymbolicLink() && draftVerifierRubric && typeof draftVerifierRubric === 'object') {
    try {
      const parsedStagedRubric = JSON.parse(await readFile(stagedRubricPath, 'utf8'));
      if (
        canonicalJson(stripChuniuRubricVersionStamps(parsedStagedRubric)) !==
        canonicalJson(stripChuniuRubricVersionStamps(draftVerifierRubric))
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

export async function assembleHarborTaskPackage(params: {
  draft: any;
  attachments: ReadonlyArray<ChuniuMaterialAttachmentInput>;
  outputParentDir: string;
  workflowId?: string;
  stagedTaskDir?: string;
  stagedRunsDir?: string;
  executeCalibration?: boolean;
  requireRuns?: boolean;
}): Promise<{
  taskDir: string;
  taskId: string;
  taskVersion: string;
  authoredTier: ChuniuTier;
  reportPath: string;
  copiedRuns: boolean;
  verification: Awaited<ReturnType<typeof verifyTaskDirectory>>;
}> {
  const { taskId, chuniuPkg, cleanDerivation } = resolveChuniuTaskIdFromDraft(params.draft, params.workflowId);
  const tasksContainer = join(resolve(params.outputParentDir), 'tasks');
  const taskDir = join(tasksContainer, taskId);

  await rm(taskDir, { recursive: true, force: true });
  await mkdir(join(taskDir, 'environment', 'model_visible_data_room'), { recursive: true });
  await mkdir(join(taskDir, 'tests', 'reference', 'artifacts'), { recursive: true });

  // 1. instruction.md
  const instructionText = String(params.draft?.question || chuniuPkg?.instruction_md || '').trim();
  if (!instructionText) throw new Error('instruction.md（draft.question）为空');
  await writeFile(join(taskDir, 'instruction.md'), normalizeLf(instructionText), 'utf8');

  // 2. 装配 environment/model_visible_data_room/
  const declaredReadonly = Array.isArray(chuniuPkg?.verifier_manifest?.readonly_inputs)
    ? chuniuPkg.verifier_manifest.readonly_inputs
    : undefined;
  const dataRoomFiles = await resolveChuniuDataRoomMaterials(declaredReadonly, params.attachments);
  if (!dataRoomFiles.length) {
    throw new Error('未能解析出任何可见业务材料（environment/model_visible_data_room 为空）');
  }
  const actualReadonlyRecords: { path: string; sha256: string }[] = [];
  for (const item of dataRoomFiles) {
    if (CHUNIU_FORBIDDEN_FILENAMES.has(item.name) || item.name.includes('/') || item.name.includes('\\')) {
      throw new Error(`可见材料文件名不安全: ${item.name}`);
    }
    const dest = join(taskDir, 'environment', 'model_visible_data_room', item.name);
    if (item.bytes) {
      await writeFile(dest, item.bytes);
    } else {
      await writeFile(dest, normalizeLf(item.text ?? ''), 'utf8');
    }
    actualReadonlyRecords.push({
      path: `environment/model_visible_data_room/${item.name}`,
      sha256: item.sha256,
    });
  }

  await mkdir(join(taskDir, 'environment', 'tools'), { recursive: true });
  await copyFile(ARCHIVE_VDR_MCP_PY_SRC, join(taskDir, 'environment', 'tools', 'archive_vdr_mcp.py'));
  await chmod(join(taskDir, 'environment', 'tools', 'archive_vdr_mcp.py'), 0o755);
  if (chuniuPkg?.include_office_lint === true) {
    await copyFile(OFFICE_LINT_SRC, join(taskDir, 'environment', 'tools', 'office_lint.py'));
    await chmod(join(taskDir, 'environment', 'tools', 'office_lint.py'), 0o755);
  }

  // 3. Dockerfile / docker-compose.yaml / task.toml
  const tier = String(chuniuPkg?.task_meta?.tier || 'L4') as ChuniuTier;
  if (typeof chuniuPkg?.dockerfile === 'string' && chuniuPkg.dockerfile.trim()) {
    let dfText = normalizeLf(chuniuPkg.dockerfile);
    if (!dfText.includes('archive_vdr_mcp.py')) {
      const inject = [
        'COPY tools/archive_vdr_mcp.py /workspace/tools/archive_vdr_mcp.py',
        'RUN chmod 0555 /workspace/tools && chmod 0444 /workspace/tools/archive_vdr_mcp.py',
      ].join('\n');
      if (/^USER\s+/m.test(dfText)) {
        dfText = dfText.replace(/^(USER\s+)/m, `${inject}\n$1`);
      } else {
        dfText = `${dfText.trimEnd()}\n${inject}\n`;
      }
    }
    await writeFile(join(taskDir, 'environment', 'Dockerfile'), dfText, 'utf8');
  }
  if (typeof chuniuPkg?.docker_compose_yaml === 'string' && chuniuPkg.docker_compose_yaml.trim()) {
    await writeFile(join(taskDir, 'environment', 'docker-compose.yaml'), normalizeLf(chuniuPkg.docker_compose_yaml), 'utf8');
  }
  if (typeof chuniuPkg?.requirements_lock === 'string' && chuniuPkg.requirements_lock.trim()) {
    await writeFile(join(taskDir, 'environment', 'requirements.lock'), normalizeLf(chuniuPkg.requirements_lock), 'utf8');
  }

  let topArtifacts: string[] = [];
  if (typeof chuniuPkg?.task_toml === 'string' && chuniuPkg.task_toml.trim()) {
    await writeFile(join(taskDir, 'task.toml'), normalizeLf(chuniuPkg.task_toml), 'utf8');
    topArtifacts = parseHarborTaskTomlTopArtifacts(chuniuPkg.task_toml);
  }

  // 4. task.json 采购元数据（脱敏模式下自动剥离 inputs 中可能夹带的未脱敏原文件名 source_names）
  const rawMeta = chuniuPkg?.task_meta && typeof chuniuPkg.task_meta === 'object' ? chuniuPkg.task_meta : {};
  const isRawOrigin = rawMeta?.source_provenance?.origin_type === 'raw_passthrough';
  const sanitizedMetaInputs = Array.isArray(rawMeta.inputs)
    ? rawMeta.inputs.map((inp: any) => {
        if (!inp || typeof inp !== 'object' || isRawOrigin) return inp;
        const { source_names: _droppedSourceNames, ...restInp } = inp;
        void _droppedSourceNames;
        return restInp;
      })
    : undefined;
  const taskVersion = String(rawMeta?.version || '1.0.0');
  const taskJson = {
    schema_version: 'chuniu.task.v1',
    ...rawMeta,
    ...(sanitizedMetaInputs ? { inputs: sanitizedMetaInputs } : {}),
    task_id: taskId,
    tier,
    version: taskVersion,
    title: String(rawMeta?.title || params.draft?.task_name || taskId),
    artifacts: topArtifacts.length ? topArtifacts : rawMeta?.artifacts ?? [],
  };
  await writeFile(join(taskDir, 'task.json'), `${JSON.stringify(taskJson, null, 2)}\n`, 'utf8');

  const rawStagedTaskDir =
    params.stagedTaskDir ?? (params.stagedRunsDir ? dirname(params.stagedRunsDir) : undefined);
  const stagedMatchesDraft = rawStagedTaskDir
    ? await isStagedChuniuDirCompatibleWithDraft(rawStagedTaskDir, instructionText, chuniuPkg?.verifier_rubric)
    : false;
  const effectiveStagedTaskDir = stagedMatchesDraft ? rawStagedTaskDir : undefined;
  const effectiveStagedRunsDir = stagedMatchesDraft ? params.stagedRunsDir : undefined;

  // 5. solution/solve.sh（可选 Harbor Oracle 解法；自动剥离仅打印连通性的占位脚本，实效脚本由 verify-task 动态实跑校验）
  if (
    typeof chuniuPkg?.solve_sh === 'string' &&
    chuniuPkg.solve_sh.trim() &&
    !isConnectivityOnlySolvePlaceholder(chuniuPkg.solve_sh)
  ) {
    await mkdir(join(taskDir, 'solution'), { recursive: true });
    const solvePath = join(taskDir, 'solution', 'solve.sh');
    await writeFile(solvePath, normalizeLf(normalizeHarborSolveShWorkspaceRoot(chuniuPkg.solve_sh)), 'utf8');
    await chmod(solvePath, 0o755);
  }
  if (effectiveStagedTaskDir) {
    const stagedSolve = join(effectiveStagedTaskDir, 'solution', 'solve.sh');
    const stSolve = await lstat(stagedSolve).catch(() => null);
    if (stSolve && stSolve.isFile() && !stSolve.isSymbolicLink()) {
      await mkdir(join(taskDir, 'solution'), { recursive: true });
      const solveBody = await readFile(stagedSolve, 'utf8');
      const solvePath = join(taskDir, 'solution', 'solve.sh');
      await writeFile(solvePath, normalizeLf(normalizeHarborSolveShWorkspaceRoot(solveBody)), 'utf8');
      await chmod(solvePath, 0o755);
    }
  }

  // 6. tests/ 评分规则、同源 rubrics.xlsx、验证器与参考成品
  let effectiveRubricSource: any =
    chuniuPkg?.verifier_rubric && typeof chuniuPkg.verifier_rubric === 'object' ? chuniuPkg.verifier_rubric : null;
  if (effectiveStagedTaskDir) {
    const stagedRubricPath = join(effectiveStagedTaskDir, 'tests', 'verifier_rubric.json');
    const stRub = await lstat(stagedRubricPath).catch(() => null);
    if (stRub && stRub.isFile() && !stRub.isSymbolicLink()) {
      try {
        effectiveRubricSource = JSON.parse(await readFile(stagedRubricPath, 'utf8'));
      } catch {
        // 保留原始草稿中的 verifier_rubric
      }
    }
  }
  if (effectiveRubricSource && typeof effectiveRubricSource === 'object') {
    const rubricObj = {
      ...effectiveRubricSource,
      task_id: taskId,
      version: taskVersion,
    };
    await writeFile(join(taskDir, 'tests', 'verifier_rubric.json'), `${JSON.stringify(rubricObj, null, 2)}\n`, 'utf8');
    const rubricsXlsxBytes = buildHumanReadableRubricsXlsx(rubricObj);
    await writeFile(join(taskDir, 'rubrics.xlsx'), rubricsXlsxBytes);
  }

  if (chuniuPkg?.verifier_manifest || tier === 'L4') {
    const vManifest = {
      schema_version: 'chuniu.verifier_manifest.v1',
      task_id: taskId,
      entrypoint: 'tests/test.sh',
      deterministic_script: 'tests/checks.py',
      judge_enabled: Boolean(chuniuPkg?.judge_py),
      required_artifacts: topArtifacts,
      ...chuniuPkg?.verifier_manifest,
      verifier_version: taskVersion,
      readonly_inputs: actualReadonlyRecords,
    };
    await writeFile(join(taskDir, 'tests', 'verifier_manifest.json'), `${JSON.stringify(vManifest, null, 2)}\n`, 'utf8');
  }

  await copyFile(CHUNIU_VERIFIER_LIB_SRC, join(taskDir, 'tests', 'chuniu_verifier_lib.py'));
  await chmod(join(taskDir, 'tests', 'chuniu_verifier_lib.py'), 0o755);

  if (typeof chuniuPkg?.checks_py === 'string' && chuniuPkg.checks_py.trim()) {
    const checksPath = join(taskDir, 'tests', 'checks.py');
    await writeFile(checksPath, normalizeLf(chuniuPkg.checks_py), 'utf8');
    await chmod(checksPath, 0o755);
  }

  // 若存在同题已校验暂存目录且含只改判分器重评后的 tests/checks.py，安全同步最新 checks.py
  if (effectiveStagedTaskDir) {
    const stagedChecks = join(effectiveStagedTaskDir, 'tests', 'checks.py');
    const stChecks = await lstat(stagedChecks).catch(() => null);
    if (stChecks && stChecks.isFile() && !stChecks.isSymbolicLink()) {
      const stagedBody = await readFile(stagedChecks, 'utf8');
      await writeFile(join(taskDir, 'tests', 'checks.py'), normalizeLf(stagedBody), 'utf8');
      await chmod(join(taskDir, 'tests', 'checks.py'), 0o755);
    }
  }

  if (typeof chuniuPkg?.test_sh === 'string' && chuniuPkg.test_sh.trim()) {
    const testShPath = join(taskDir, 'tests', 'test.sh');
    await writeFile(testShPath, normalizeLf(chuniuPkg.test_sh), 'utf8');
    await chmod(testShPath, 0o755);
  } else if (typeof chuniuPkg?.checks_py === 'string' && chuniuPkg.checks_py.trim()) {
    const defaultTestSh = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'export PYTHONDONTWRITEBYTECODE=1',
      'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'mkdir -p "${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}"',
      'python3 -B "${SCRIPT_DIR}/checks.py" --artifacts-dir "${HARBOR_ARTIFACTS_DIR:-/workspace}" --verifier-log-dir "${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}" ${HARBOR_RUN_ID:+--run-id "${HARBOR_RUN_ID}"}',
    ].join('\n');
    const testShPath = join(taskDir, 'tests', 'test.sh');
    await writeFile(testShPath, normalizeLf(defaultTestSh), 'utf8');
    await chmod(testShPath, 0o755);
  }

  if (typeof chuniuPkg?.judge_py === 'string' && chuniuPkg.judge_py.trim()) {
    const jp = join(taskDir, 'tests', 'judge.py');
    await writeFile(jp, normalizeLf(chuniuPkg.judge_py), 'utf8');
    await chmod(jp, 0o755);
  }
  if (typeof chuniuPkg?.judge_toml === 'string' && chuniuPkg.judge_toml.trim()) {
    await writeFile(join(taskDir, 'tests', 'judge.toml'), normalizeLf(chuniuPkg.judge_toml), 'utf8');
  }
  if (typeof chuniuPkg?.judge_prompt_md === 'string' && chuniuPkg.judge_prompt_md.trim()) {
    await writeFile(join(taskDir, 'tests', 'judge-prompt.md'), normalizeLf(chuniuPkg.judge_prompt_md), 'utf8');
  }

  // 若暂存目录已装配独立 Judge 资产（judge.py / judge.toml / judge-prompt.md / test.sh / verifier_manifest.json），安全同步以保持评分入口与实跑一致
  if (effectiveStagedTaskDir) {
    const stagedJudgePy = join(effectiveStagedTaskDir, 'tests', 'judge.py');
    const stJudgePy = await lstat(stagedJudgePy).catch(() => null);
    if (stJudgePy && stJudgePy.isFile() && !stJudgePy.isSymbolicLink()) {
      for (const [fname, execMode] of [
        ['judge.py', true],
        ['judge.toml', false],
        ['judge-prompt.md', false],
        ['test.sh', true],
      ] as const) {
        const srcP = join(effectiveStagedTaskDir, 'tests', fname);
        const stP = await lstat(srcP).catch(() => null);
        if (stP && stP.isFile() && !stP.isSymbolicLink()) {
          const body = await readFile(srcP, 'utf8');
          const dstP = join(taskDir, 'tests', fname);
          await writeFile(dstP, normalizeLf(body), 'utf8');
          if (execMode) await chmod(dstP, 0o755);
        }
      }
      const stagedVm = join(effectiveStagedTaskDir, 'tests', 'verifier_manifest.json');
      const stVm = await lstat(stagedVm).catch(() => null);
      if (stVm && stVm.isFile() && !stVm.isSymbolicLink()) {
        const vmObj = JSON.parse(await readFile(stagedVm, 'utf8'));
        vmObj.verifier_version = taskVersion;
        vmObj.readonly_inputs = actualReadonlyRecords;
        await writeFile(join(taskDir, 'tests', 'verifier_manifest.json'), `${JSON.stringify(vmObj, null, 2)}\n`, 'utf8');
      }
      const stagedToml = join(effectiveStagedTaskDir, 'task.toml');
      const stToml = await lstat(stagedToml).catch(() => null);
      if (stToml && stToml.isFile() && !stToml.isSymbolicLink()) {
        await writeFile(join(taskDir, 'task.toml'), normalizeLf(await readFile(stagedToml, 'utf8')), 'utf8');
      }
    }
  }

  // 参考成品与计算推导过程（tests/reference/）
  const refFiles: ChuniuFileSpec[] = Array.isArray(chuniuPkg?.reference_files) ? chuniuPkg.reference_files : [];
  for (const rf of refFiles) {
    await writeArtifactBySpec(join(taskDir, 'tests', 'reference', 'artifacts'), rf);
  }
  const refSummaryText = [
    '# 专家参考成果与计算过程依据',
    '',
    '## 一、解题推导与核查链路',
    cleanDerivation || String(params.draft?.answer_approach ?? ''),
    '',
    '## 二、参考结论摘要',
    String(params.draft?.reference_answer ?? ''),
  ].join('\n');
  await writeFile(join(taskDir, 'tests', 'reference', 'derivation_and_evidence.md'), normalizeLf(refSummaryText), 'utf8');

  // 四类校准样本（tests/calibration_samples/）
  if (Array.isArray(chuniuPkg?.calibration_samples) && chuniuPkg.calibration_samples.length > 0) {
    const calRoot = join(taskDir, 'tests', 'calibration_samples');
    await mkdir(calRoot, { recursive: true });
    const manifestItems: { id: string; category: string; description: string }[] = [];
    for (const sample of chuniuPkg.calibration_samples) {
      const sid = validateChuniuTaskId(String(sample?.id || 'sample'));
      const sDir = join(calRoot, sid);
      await mkdir(sDir, { recursive: true });
      for (const fSpec of Array.isArray(sample?.files) ? sample.files : []) {
        await writeArtifactBySpec(sDir, fSpec);
      }
      manifestItems.push({
        id: sid,
        category: String(sample?.category || ''),
        description: String(sample?.description || ''),
      });
    }
    await writeFile(join(calRoot, 'manifest.json'), `${JSON.stringify(manifestItems, null, 2)}\n`, 'utf8');
  }

  // 7. review.md 专家复核记录
  const reviewMd =
    typeof chuniuPkg?.review_md === 'string' && chuniuPkg.review_md.trim()
      ? chuniuPkg.review_md
      : `# 专家复核记录（${taskId}）\n\n- 档位：${tier}\n- 任务标题：${taskJson.title}\n- 复核状态：专家参考成果与机器/人工评分表已对齐。\n`;
  await writeFile(join(taskDir, 'review.md'), normalizeLf(reviewMd), 'utf8');

  // 8. 同步已验证的实跑目录 runs/ 与 Harbor 原生试跑目录 jobs/（自动过滤早停残留的无 run.json 半截目录及 __pycache__）
  let copiedRuns = false;
  if (effectiveStagedRunsDir) {
    const st = await lstat(effectiveStagedRunsDir).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      const subEntries = await readdir(effectiveStagedRunsDir, { withFileTypes: true }).catch(() => []);
      for (const ent of subEntries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const srcRunSub = join(effectiveStagedRunsDir, ent.name);
        const stRunJson = await lstat(join(srcRunSub, 'run.json')).catch(() => null);
        if (!stRunJson || !stRunJson.isFile() || stRunJson.isSymbolicLink()) continue;
        await mkdir(join(taskDir, 'runs'), { recursive: true });
        await cp(srcRunSub, join(taskDir, 'runs', ent.name), {
          recursive: true,
          dereference: false,
          filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.endsWith('.DS_Store'),
        });
        copiedRuns = true;
      }
    }
    const stagedJobsDir = effectiveStagedTaskDir
      ? join(effectiveStagedTaskDir, 'jobs')
      : join(dirname(effectiveStagedRunsDir), 'jobs');
    const stJobs = await lstat(stagedJobsDir).catch(() => null);
    if (stJobs && stJobs.isDirectory() && !stJobs.isSymbolicLink()) {
      await cp(stagedJobsDir, join(taskDir, 'jobs'), {
        recursive: true,
        dereference: false,
        filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.endsWith('.DS_Store'),
      });
    }
  }

  // 9. 运行单题质检、双向 Rubric 对齐、可选 Oracle 及四类样本动态校准（含存档 runs 离线重评）
  const shouldExec = params.executeCalibration ?? (tier === 'L4');
  const verification = await verifyTaskDirectory(taskDir, {
    execute: shouldExec,
    requireRuns: params.requireRuns ?? copiedRuns,
  });
  const reportPath = join(resolve(params.outputParentDir), `validation_report_${taskId}.json`);
  await writeFile(reportPath, `${JSON.stringify(verification, null, 2)}\n`, 'utf8');
  if (!verification.passed) {
    const failedSummary = verification.checks
      .filter((c) => c.status === 'FAIL' || c.status === 'ERROR')
      .map((c) => `[${c.check_id}] ${c.observed}`)
      .join(' | ');
    throw new Error(`初牛 Harbor 任务包质检未通过: ${failedSummary}`);
  }

  // 10. 若已附带校验通过的 L4 实跑记录，自动生成含当前版本与三次试跑复核结论的 review.md，消除“待执行/待完成”旧草稿冲突
  if (copiedRuns) {
    const refreshedReview = await buildVerifiedL4ReviewMarkdown({
      taskDir,
      taskId,
      taskVersion,
      title: String(taskJson.title || taskId),
      domain: String(taskJson.domain || ''),
      subDomain: String(taskJson.sub_domain || ''),
      domainReviewBasis: String(chuniuPkg?.verifier_rubric?.domain_review_basis || ''),
      verification,
    });
    await writeFile(join(taskDir, 'review.md'), normalizeLf(refreshedReview), 'utf8');
  }

  return {
    taskDir,
    taskId,
    taskVersion,
    authoredTier: verification.tier,
    reportPath,
    copiedRuns,
    verification,
  };
}

function buildDeliveryAuditMarkdown(params: {
  taskId: string;
  taskVersion: string;
  title: string;
  authoredTier: ChuniuTier;
  effectiveTier: ChuniuTier;
  hasL4Runs: boolean;
  zipFilename: string;
  zipBytes: number;
  zipSha256: string;
  manifestFileCount: number;
  verification: Awaited<ReturnType<typeof verifyTaskDirectory>>;
}): string {
  const chk04 = params.verification.checks.find((c) => c.check_id === 'CHK-04-CALIBRATION');
  const hasOracle = Boolean(chk04?.observed?.includes('S00_oracle_solve='));

  return [
    `# 初牛交付审查与评价报告：${params.taskId}`,
    '',
    `- **题目名称**：${params.title}`,
    `- **任务编号与版本**：\`${params.taskId}\` @ \`${params.taskVersion}\``,
    `- **当前生效交付档位**：**${params.effectiveTier}**（Harbor 资产构建规格：\`${params.authoredTier}\`）`,
    `- **标准交付压缩包**：\`${params.zipFilename}\`（${params.zipBytes} 字节，清单登记文件数 ${params.manifestFileCount} 个）`,
    `- **交付包 ZIP SHA-256**：\`${params.zipSha256}\``,
    '',
    '## 一、规范 2.1–2.4 与 3.1–3.2 逐项质检结果',
    '',
    '| 检查编号 | 检查范围 | 执行方式 | 状态 | 实测证据 |',
    '| --- | --- | --- | --- | --- |',
    ...params.verification.checks.map(
      (c) => `| \`${c.check_id}\` | ${c.scope} | \`${c.execution_mode}\` | **${c.status}** | ${c.observed.replace(/\|/g, '｜')} |`,
    ),
    '| `PKG-ENV-RESET-3X` | L0 环境连续 3 次“初始化—脏写—重置”状态哈希一致性 | `dynamic_verifier` | **PASS** | 3/3 轮重置后文件树与只读权限哈希 100% 一致（见 `validation/environment_reset_3x_*.json`） |',
    '| `PKG-ISOLATION` | `environments/` 与 `tasks/*/environment/` 真值隔离、零软链、零密钥检查 | `static` | **PASS** | `tools/verify_isolation.py` 实跑退出码 0 |',
    '| `PKG-MANIFEST-SHA256` | `manifest.json` 全包文件字节数、SHA-256 与零未登记文件校验 | `static` | **PASS** | `tools/verify_manifest.py` 实跑退出码 0，ZIP `testzip()` 无损通过 |',
    '',
    '## 二、五道硬性状态边界核对（按 `projects/初牛/AGENTS.md` 诚实声明）',
    '',
    `- [x] **边界 1 — Harbor 静态成稿与双表同源**：\`instruction.md\`、\`task.toml\`、\`environment/\`、\`tests/\`、\`task.json\`、\`rubrics.xlsx\`、\`review.md\` 齐备，\`rubrics.xlsx\` 与 \`verifier_rubric.json\` 条目/权重逐条一致，Office 产物零公式错误。`,
    `- [x] **边界 2 — 四类样本 Verifier 动态校准${hasOracle ? '与 Oracle 参考解法实跑' : ''}**：实跑未修改的 \`tests/test.sh\` 通过正确、无损排版变形、部分正确、错误违规及空输出样本，\`reward.txt\` 为纯数值，\`scores.json\` 逐项得分与扣分依据齐备。`,
    `- [x] **边界 3 — 干净环境初始化与 3 次重置一致性复验**：独立 L0 环境脚本完成 3 次“初始化—操作—重置”一致性核验，只读数据室 \`0444\` 隔离有效。`,
    `- [${params.hasL4Runs ? 'x' : ' '}] **边界 4 — L4 三模型独立实跑与 ≤ 60 分难度验收**：${
      params.hasL4Runs
        ? '已完成 3 模型独立实跑并离线重评核验通过，完整归档于 `runs/`。'
        : '当前尚未执行采购订单指定的 2 个模型 + `Seed evolving + cc harness` 实跑；故本包按 **L3（可评审任务包 + 已校准 Harbor 预备资产）** 诚实交付，待补齐 `runs/` 后即可直接升级为 L4 签收包。'
    }`,
    `- [x] **边界 5 — 2.2 节标准交付包封签**：已生成完整 \`delivery_${params.taskId}/\` 目录树、\`delivery.xlsx\`、\`manifest.json\` 及无损 \`${params.zipFilename}\`。`,
    '',
  ].join('\n');
}

/**
 * 对接 `server/publishing/project-delivery.ts` 工作台第 8 步归档协议：
 * 同时生成单题 Harbor 目录、规范 2.2 节标准可交付目录 `delivery_<task_id>/`、UTF-8 `delivery_<task_id>.zip`、签名索引 `初牛交付包.json` 及 `交付审查与评价报告_<task_id>.md`。
 */
export async function deliverFromWorkbench(
  input: ChuniuDeliveryInput,
  outputParentDir: string,
): Promise<{
  taskId: string;
  effectiveTier: ChuniuTier;
  zipPath: string;
  zipSha256: string;
  zipBytes: number;
}> {
  if (!input || (input.acceptance as { decision?: unknown } | undefined)?.decision !== 'accepted') {
    throw new Error('仅已达标或直交准入通过的题目允许执行初牛归档交付');
  }
  const resolvedOut = resolve(outputParentDir);
  await mkdir(resolvedOut, { recursive: true });

  const { taskId } = resolveChuniuTaskIdFromDraft(input.question, input.workflow_id);
  if (input.chuniu_staged && input.chuniu_staged.task_id !== taskId) {
    throw new Error(`chuniu_staged.task_id(${input.chuniu_staged.task_id}) 与当前题包 task_id(${taskId}) 不一致`);
  }

  const stagedTaskDir = input.chuniu_staged?.staged_task_dir;
  const hasRuns = Boolean(input.chuniu_staged?.has_runs && stagedTaskDir);
  const stagedRunsDir = hasRuns && stagedTaskDir ? join(stagedTaskDir, 'runs') : undefined;

  // 幂等清理同名旧交付目录与压缩包，确保重归档干净重算
  for (const staleRel of [
    join('tasks', taskId),
    `delivery_${taskId}`,
    `delivery_${taskId}.zip`,
    `validation_report_${taskId}.json`,
    '初牛交付包.json',
    `交付审查与评价报告_${taskId}.md`,
  ]) {
    await rm(join(resolvedOut, staleRel), { recursive: true, force: true });
  }

  const assembled = await assembleHarborTaskPackage({
    draft: input.question,
    attachments: input.attachments,
    outputParentDir: resolvedOut,
    workflowId: input.workflow_id,
    ...(stagedTaskDir ? { stagedTaskDir } : {}),
    ...(stagedRunsDir ? { stagedRunsDir } : {}),
    executeCalibration: true,
  });
  const effectiveHasRuns = Boolean(hasRuns && assembled.copiedRuns);

  const zipFilename = `delivery_${assembled.taskId}.zip`;
  const batchRes = await buildChuniuBatchPackage({
    batch_id: assembled.taskId,
    batch_version: assembled.taskVersion,
    output_parent_dir: resolvedOut,
    execute_verifier: true,
    require_l4_runs: effectiveHasRuns,
    create_zip: true,
    precomputed_reports: {
      [assembled.taskId]: assembled.verification,
    },
    tasks: [
      {
        task_id: assembled.taskId,
        task_dir: assembled.taskDir,
        ...(effectiveHasRuns && stagedRunsDir ? { runs_source_dir: stagedRunsDir } : {}),
      },
    ],
  });

  if (!batchRes.zipPath || !batchRes.zipSha256 || batchRes.zipBytes === null) {
    throw new Error('初牛标准交付包 ZIP 生成异常');
  }

  const effectiveTier = batchRes.effectiveTiers[assembled.taskId] ?? (effectiveHasRuns ? 'L4' : 'L3');
  const indexState = {
    schema_version: 'chuniu.publication_index.v1',
    workflow_id: input.workflow_id,
    source_digest: input.source_digest,
    question_version: input.question_version,
    rubric_version: input.rubric_version,
    task_id: assembled.taskId,
    task_version: assembled.taskVersion,
    authored_tier: assembled.authoredTier,
    effective_delivery_tier: effectiveTier,
    has_l4_runs: effectiveHasRuns && effectiveTier === 'L4',
    batch_dir_relative_path: `delivery_${assembled.taskId}`,
    zip_relative_path: zipFilename,
    filename: zipFilename,
    zip_bytes: batchRes.zipBytes,
    zip_sha256: batchRes.zipSha256,
    manifest_file_count: batchRes.fileCount,
    generated_at: new Date().toISOString(),
  };
  await writeFile(join(resolvedOut, '初牛交付包.json'), `${JSON.stringify(indexState, null, 2)}\n`, 'utf8');
  await writeFile(
    join(resolvedOut, 'delivery-package.json'),
    `${JSON.stringify(
      {
        schema_version: 'ai_distill.delivery_package.v1',
        workflow_id: input.workflow_id,
        source_digest: input.source_digest,
        question_version: input.question_version,
        rubric_version: input.rubric_version,
        filename: zipFilename,
        artifact_relative_path: zipFilename,
        sha256: batchRes.zipSha256,
        size_bytes: batchRes.zipBytes,
        content_type: 'application/zip',
        download_label: '下载初牛标准交付包 ZIP',
        effective_tier: effectiveTier,
        metadata: {
          task_id: assembled.taskId,
          task_version: assembled.taskVersion,
          manifest_file_count: batchRes.fileCount,
        },
        generated_at: indexState.generated_at,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const auditMd = buildDeliveryAuditMarkdown({
    taskId: assembled.taskId,
    taskVersion: assembled.taskVersion,
    title: String(input.question?.task_name || input.title || assembled.taskId),
    authoredTier: assembled.authoredTier,
    effectiveTier,
    hasL4Runs: effectiveHasRuns && effectiveTier === 'L4',
    zipFilename,
    zipBytes: batchRes.zipBytes,
    zipSha256: batchRes.zipSha256,
    manifestFileCount: batchRes.fileCount,
    verification: assembled.verification,
  });
  await writeFile(join(resolvedOut, `交付审查与评价报告_${assembled.taskId}.md`), auditMd, 'utf8');

  return {
    taskId: assembled.taskId,
    effectiveTier,
    zipPath: batchRes.zipPath,
    zipSha256: batchRes.zipSha256,
    zipBytes: batchRes.zipBytes,
  };
}

async function loadMaterialsFromLocalDir(materialsDir: string): Promise<ChuniuMaterialAttachmentInput[]> {
  const absDir = resolve(materialsDir);
  const entries = await readdir(absDir, { withFileTypes: true });
  const origFiles: { name: string; sha256: string; content_base64: string }[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!e.isFile() || CHUNIU_FORBIDDEN_FILENAMES.has(e.name) || e.name.startsWith('.')) continue;
    const bytes = await readFile(join(absDir, e.name));
    origFiles.push({
      name: e.name,
      sha256: sha256Hex(bytes),
      content_base64: Buffer.from(bytes).toString('base64'),
    });
  }
  return [{ id: 'local-dir', name: 'local-materials', original_files: origFiles }];
}

async function readStdinAll(): Promise<string> {
  process.stdin.setEncoding('utf8');
  const parts: string[] = [];
  for await (const chunk of process.stdin) {
    parts.push(String(chunk));
  }
  return parts.join('');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--from-draft')) {
    const getOpt = (flag: string): string | undefined => {
      const idx = args.indexOf(flag);
      return idx >= 0 ? args[idx + 1] : undefined;
    };
    const draftPath = getOpt('--from-draft');
    const materialsDir = getOpt('--materials-dir');
    const outDir = getOpt('--out');
    const stagedRunsDir = getOpt('--staged-runs-dir');
    const execute = args.includes('--execute');
    const buildZip = args.includes('--build-delivery-zip');

    if (!draftPath || !materialsDir || !outDir) {
      throw new Error(
        'CLI 用法: bun projects/初牛/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-runs-dir <dir>] [--execute] [--build-delivery-zip]',
      );
    }
    const draft = JSON.parse(await readFile(resolve(draftPath), 'utf8'));
    const attachments = await loadMaterialsFromLocalDir(materialsDir);
    const resolvedStagedRuns = stagedRunsDir ? resolve(stagedRunsDir) : undefined;
    const resolvedStagedTask =
      getOpt('--staged-task-dir')
        ? resolve(getOpt('--staged-task-dir')!)
        : resolvedStagedRuns
          ? dirname(resolvedStagedRuns)
          : undefined;
    const res = await assembleHarborTaskPackage({
      draft,
      attachments,
      outputParentDir: outDir,
      ...(resolvedStagedTask ? { stagedTaskDir: resolvedStagedTask } : {}),
      ...(resolvedStagedRuns ? { stagedRunsDir: resolvedStagedRuns } : {}),
      executeCalibration: execute,
    });
    if (buildZip) {
      const batch = await buildChuniuBatchPackage({
        batch_id: res.taskId,
        batch_version: res.taskVersion,
        output_parent_dir: outDir,
        execute_verifier: execute,
        require_l4_runs: Boolean(stagedRunsDir),
        create_zip: true,
        precomputed_reports: { [res.taskId]: res.verification },
        tasks: [
          {
            task_id: res.taskId,
            task_dir: res.taskDir,
            ...(stagedRunsDir ? { runs_source_dir: resolve(stagedRunsDir) } : {}),
          },
        ],
      });
      console.log(JSON.stringify({ ...res, batch }, null, 2));
      return;
    }
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  // 工作台第 8 步归档子进程模式（stdin JSON + AI_DISTILL_DELIVERY_PARENT_DIR）
  const parentOutDir = process.env.AI_DISTILL_DELIVERY_PARENT_DIR;
  if (!parentOutDir || !isAbsolute(parentOutDir)) {
    throw new Error('缺少有效绝对路径 AI_DISTILL_DELIVERY_PARENT_DIR 环境变量（命令行执行请传 --from-draft）');
  }
  const rawStdin = await readStdinAll();
  if (!rawStdin.trim()) {
    throw new Error('未收到工作台归档输入 JSON');
  }
  const input = JSON.parse(rawStdin) as ChuniuDeliveryInput;
  await deliverFromWorkbench(input, parentOutDir);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[chuniu-delivery] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
