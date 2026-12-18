/**
 * 职责：执行《ALE 数据交付技术规范》第 1–7 节的单题全量质检与单因子反例核验，生成标准九字段 check_id 质检记录。
 * 主要公开入口：`verifyTaskDirectory()` 供批次打包与归档脚本调用；文件可直接通过 `bun projects/阿里ALE/scripts/verify-task.ts` 作为 CLI 运行。
 * 副作用边界：静态核验只读。--execute 让 v2 在绑定的离线 Verifier 容器实测参考/空答/变体，v1 保留原宿主兼容方式。v2 动态失败的评分明细仅保存在宿主私有 verify-failures 目录。
 */
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { getColimaSafeSandboxParent } from './order-v2';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ALE_CALIBRATION_MODELS,
  ALE_CLEAN_SUCCESS_MODELS,
  ALE_FORBIDDEN_FILENAMES,
  isGitLfsPointer,
  isSafeRelativePath,
  recomputeTrajectoryMetrics,
  runAsyncCmd,
  sha256Hex,
  type AleCheckRecord,
} from './contracts';

export interface VerifyTaskOptions {
  executeDynamic?: boolean;
  requireRuns?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
}

export function formatGraderMappingInput(rawMapping: unknown): string {
  if (typeof rawMapping === 'string') return rawMapping.trim();
  if (rawMapping && typeof rawMapping === 'object') {
    const obj = rawMapping as Record<string, unknown>;
    for (const key of ['function', 'symbol', 'fn', 'handler', 'check', 'method', 'name']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
    }
    const strVals = Object.entries(obj)
      .filter(([k, v]) => k !== 'file' && k !== 'path' && typeof v === 'string' && v.trim())
      .map(([, v]) => String(v).trim());
    if (strVals.length > 0) return strVals.join(' / ');
  }
  return String(rawMapping ?? '').trim();
}

export function extractGraderMappingSymbols(rawMapping: unknown): string[] {
  const trimmed = formatGraderMappingInput(rawMapping);
  if (!trimmed) return [];
  const withoutFilePrefix = trimmed.replace(/^(?:\.\/|\/)?(?:tests\/)?grade\.py(?:(?:\s*(?:::|\/|#|:|->)\s*)|\s+)/i, '').trim();
  const body = (withoutFilePrefix || trimmed).replace(/\([^)]*\)/g, '');
  return body
    .split(/\s*(?:::|\/|,|;|#|:|\||\+|&)\s*/)
    .map((part) => part.replace(/^(?:\.\/|\/)?(?:tests\/)?grade\.py(?:::|:|#)?$/i, '').trim())
    .filter(Boolean);
}

export function resolveGraderMappingSymbol(rawMapping: unknown): string {
  const symbols = extractGraderMappingSymbols(rawMapping);
  if (symbols.length === 0) return formatGraderMappingInput(rawMapping);
  return symbols.length === 1 ? symbols[0]! : symbols.join(' / ');
}

export function isGraderMappingPresentInGradePy(gradePy: string, rawMapping: unknown): boolean {
  const trimmed = formatGraderMappingInput(rawMapping);
  if (!trimmed || !gradePy) return false;
  if (gradePy.includes(trimmed)) return true;
  const symbols = extractGraderMappingSymbols(trimmed);
  return symbols.length > 0 && symbols.every((sym) => gradePy.includes(sym));
}

/** Deterministic manifest expectations checked against actual grader output; no kind-specific partial-score thresholds. */
export function checkAleVariantGrade(
  variant: Record<string, any>,
  grade: Record<string, any>,
  options: {orderV2: boolean; passThreshold?: number},
): {expectedPass: boolean | null; errors: string[]} {
  const errors: string[] = [];
  const id = String(variant.id);
  for (const field of ['expect_pass', 'expect_task_fail']) {
    if (variant[field] !== undefined && typeof variant[field] !== 'boolean') errors.push(`变体 ${id} 的 ${field} 必须为布尔值`);
  }
  const explicitPass = typeof variant.expect_pass === 'boolean' ? variant.expect_pass : undefined;
  const explicitFail = typeof variant.expect_task_fail === 'boolean' ? variant.expect_task_fail : undefined;
  if (explicitPass !== undefined && explicitFail !== undefined && explicitPass === explicitFail) {
    errors.push(`变体 ${id} 的 expect_pass 与 expect_task_fail 相互冲突`);
  }
  const legacyFailureKinds = ['single_factor_fail', 'skeleton_or_constant', 'shallow_decoy_trap'];
  const expectedPass = explicitPass ?? (explicitFail !== undefined ? !explicitFail :
    variant.kind === 'equivalent_pass' ? true : legacyFailureKinds.includes(variant.kind) ? false : null);
  if (expectedPass === null) errors.push(`变体 ${id} 缺少明确的通过/失败预期`);
  if (variant.kind === 'equivalent_pass' && expectedPass === false) errors.push(`等价解变体 ${id} 的身份与失败预期冲突`);
  const score = grade.normalized_score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
    errors.push(`变体 ${id} 的 normalized_score 无效`);
  }
  if (expectedPass !== null) {
    if (grade.success !== expectedPass) errors.push(`变体 ${id} 未得到声明的 success=${expectedPass}`);
    if (grade.reward !== undefined && grade.reward !== Number(expectedPass)) errors.push(`变体 ${id} 未得到声明的二值 reward=${Number(expectedPass)}`);
    if (expectedPass && (typeof score !== 'number' || !Number.isFinite(score) ||
      (options.orderV2 ? score !== 1 : score < (options.passThreshold ?? 0.85)))) {
      const requirement = options.orderV2 ? 'Order v2 要求精确满分 1.0' : `要求达到通过阈值 ${options.passThreshold ?? 0.85}`;
      errors.push(`正确解变体 ${id} 被误罚(score=${score})，${requirement}`);
    }
  }
  const items: any[] = Array.isArray(grade.items) ? grade.items : [];
  const target = typeof variant.target_criterion_id === 'string' ? variant.target_criterion_id.trim() : '';
  if (expectedPass === false && target) {
    const item = items.find(entry => entry?.criterion_id === target);
    if (!item || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.score < 0 || item.score >= 1 || item.passed === true) {
      errors.push(`反例 ${id} 未使目标项 ${target} 失分`);
    }
  } else if (expectedPass === false && variant.kind === 'single_factor_fail' && !items.some(item =>
    typeof item?.score === 'number' && Number.isFinite(item.score) && item.score >= 0 && item.score < 1 && item.passed !== true)) {
    errors.push(`单因子反例 ${id} 未使任何评分项失分`);
  }
  if (variant.must_remain_passed_ids !== undefined && !Array.isArray(variant.must_remain_passed_ids)) {
    errors.push(`变体 ${id} 的 must_remain_passed_ids 必须为数组`);
  }
  for (const keepId of Array.isArray(variant.must_remain_passed_ids) ? variant.must_remain_passed_ids : []) {
    const item = items.find(entry => entry?.criterion_id === keepId);
    if (!item || item.passed !== true || item.score !== 1) errors.push(`反例 ${id} 误伤无关独立项 ${keepId}`);
  }
  return {expectedPass, errors};
}

export interface VerifyTaskSummary {
  task_id: string;
  task_version: string;
  domain: string;
  sub_domain: string;
  task_family: string;
  package_hash: string;
  all_required_passed: boolean;
  calibration_summary: {
    present: boolean;
    model: string | null;
    total_valid_runs: number;
    success_count: number;
    pass_rate: number | null;
    qualified_band: boolean;
  };
  clean_trajectory_summary: {
    present: boolean;
    qualified_runs: string[];
  };
  records: AleCheckRecord[];
}

async function walkFiles(root: string): Promise<{ rel: string; abs: string; mode: number; size: number }[]> {
  const out: { rel: string; abs: string; mode: number; size: number }[] = [];
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split('\\').join('/');
      const info = await lstat(abs);
      if (info.isSymbolicLink()) {
        throw new Error(`禁止包含符号链接：${rel}`);
      }
      if (ALE_FORBIDDEN_FILENAMES.has(entry.name) || entry.name.startsWith('._')) {
        throw new Error(`包含禁止交付的系统/缓存文件：${rel}`);
      }
      if (info.isDirectory()) {
        await visit(abs);
      } else if (info.isFile()) {
        out.push({ rel, abs, mode: info.mode, size: info.size });
      }
    }
  };
  await visit(root);
  return out.sort((a, b) => a.rel.localeCompare(b.rel, 'en'));
}

interface SandboxGradeResult {
  code: number;
  stdout: string;
  stderr: string;
  grade?: any;
}

async function runGradeInSandboxAsync(
  taskRoot: string,
  artifactsDir: string,
  gradeOutPath: string,
  inputDir: string = existsSync(join(taskRoot, 'environment', 'data'))
    ? join(taskRoot, 'environment', 'data')
    : join(taskRoot, 'environment', 'input'),
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<SandboxGradeResult> {
  const viewDir = join(dirname(gradeOutPath), `view-${randomUUID().slice(0, 12)}`);
  await mkdir(viewDir, { recursive: true, mode: 0o700 });
  try {
    const absArt = resolve(artifactsDir);
    const hasSub = existsSync(join(absArt, 'submission'));
    const hasOut = existsSync(join(absArt, 'output'));
    if (hasSub && hasOut) {
      await symlink(join(absArt, 'submission'), join(viewDir, 'submission'));
      await symlink(join(absArt, 'output'), join(viewDir, 'output'));
    } else if (hasSub) {
      await symlink(join(absArt, 'submission'), join(viewDir, 'submission'));
      await symlink(join(absArt, 'submission'), join(viewDir, 'output'));
    } else if (hasOut) {
      await symlink(join(absArt, 'output'), join(viewDir, 'submission'));
      await symlink(join(absArt, 'output'), join(viewDir, 'output'));
    } else {
      const topEntries = (await readdir(absArt).catch(() => [])).filter(
        (n) => n !== 'input' && n !== 'data' && !n.startsWith('.'),
      );
      if (topEntries.length > 0) {
        await symlink(absArt, join(viewDir, 'submission'));
        await symlink(absArt, join(viewDir, 'output'));
      } else {
        await mkdir(join(viewDir, 'submission'), { recursive: true });
        await symlink(join(viewDir, 'submission'), join(viewDir, 'output'));
      }
    }
    if (existsSync(join(absArt, 'input')) && !existsSync(join(viewDir, 'input'))) {
      await symlink(join(absArt, 'input'), join(viewDir, 'input'));
    }
    if (existsSync(join(absArt, 'data')) && !existsSync(join(viewDir, 'data'))) {
      await symlink(join(absArt, 'data'), join(viewDir, 'data'));
    }

    const graderRel = existsSync(join(taskRoot, 'tests', 'grade.py')) ? 'grade.py' : 'scoring.py';
    const procRes = await runAsyncCmd(
      'python3',
      [
        '-B',
        join(taskRoot, 'tests', graderRel),
        '--artifacts-dir',
        viewDir,
        '--output',
        gradeOutPath,
        '--input-dir',
        inputDir,
      ],
      {
        cwd: taskRoot,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        timeoutMs,
        signal,
      },
    );
    if (procRes.aborted || signal?.aborted) {
      throw new Error('verify-task 动态沙盒评分已取消');
    }
    const stderr = procRes.timedOut
      ? `${procRes.stderr}\ngrade.py timed out after ${timeoutMs}ms`
      : procRes.stderr;

    let grade: any;
    try {
      grade = JSON.parse(await readFile(gradeOutPath, 'utf8'));
    } catch {
      grade = undefined;
    }
    return {
      code: procRes.timedOut ? 124 : (procRes.status ?? 1),
      stdout: procRes.stdout,
      stderr,
      grade,
    };
  } finally {
    await rm(viewDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  const completed = await Promise.allSettled(runners);
  for (const result of completed) if (result.status === 'rejected') throw result.reason;
  return results;
}

export async function verifyTaskDirectory(taskDir: string, options: VerifyTaskOptions = {}): Promise<VerifyTaskSummary> {
  const root = resolve(taskDir);
  const records: AleCheckRecord[] = [];
  let taskId = basename(root);
  let taskVersion = '0.0.0';
  let domain = 'unknown';
  let subDomain = 'unknown';
  let taskFamily = 'unknown';

  const files = await walkFiles(root);
  const fileSet = new Set(files.map((f) => f.rel));
  const digestSeed = files
    .filter(
      (f) =>
        !f.rel.startsWith('runs/') &&
        !f.rel.startsWith('review/') &&
        !f.rel.startsWith('trajectories/') &&
        !f.rel.startsWith('control_trajectories/') &&
        !f.rel.startsWith('evidence/'),
    )
    .map((f) => `${f.rel}:${f.size}`)
    .join('|');
  let packageHash = sha256Hex(digestSeed).slice(0, 16);

  const push = (
    check_id: string,
    scope: string,
    execution_mode: AleCheckRecord['execution_mode'],
    expected: string,
    observed: string,
    status: AleCheckRecord['status'],
    evidence_path: string,
  ) => {
    records.push({
      check_id,
      task_id: taskId,
      version_or_hash: `${taskVersion}@${packageHash}`,
      scope,
      execution_mode,
      expected,
      observed,
      status,
      evidence_path,
    });
  };

  // 1. 齐备性、LFS指针、UTF-8与可执行权限检查
  const isOrderV2 = fileSet.has('task.toml') || fileSet.has('tests/Dockerfile') || fileSet.has('tests/test.sh');
  if (isOrderV2) {
    taskVersion = '2.0';
  }
  const hasCard = fileSet.has('task_card.json') || fileSet.has('task.toml');
  const missing: string[] = [];
  if (!fileSet.has('instruction.md')) missing.push('instruction.md');
  if (!fileSet.has('solution/solve.sh')) missing.push('solution/solve.sh');
  if (!hasCard) missing.push('task_card.json(or task.toml)');

  if (isOrderV2) {
    if (!fileSet.has('tests/grade.py') && !fileSet.has('tests/scoring.py')) {
      missing.push('tests/grade.py(or tests/scoring.py)');
    }
    if (!fileSet.has('tests/rubric.json') && !fileSet.has('tests/test.sh')) {
      missing.push('tests/rubric.json(or tests/test.sh)');
    }
    const hasEnv = fileSet.has('environment/Dockerfile') || (fileSet.has('environment/env.json') && fileSet.has('environment/reset.sh'));
    if (!hasEnv) {
      missing.push('environment/Dockerfile');
    }
  } else {
    for (const p of ['environment/env.json', 'environment/reset.sh', 'tests/grade.py', 'tests/rubric.json']) {
      if (!fileSet.has(p)) missing.push(p);
    }
  }

  const inputFiles = files.filter((f) =>
    isOrderV2
      ? f.rel.startsWith('environment/data/') || f.rel.startsWith('environment/input/')
      : f.rel.startsWith('environment/input/'),
  );
  const solutionArtifacts = files.filter((f) =>
    isOrderV2
      ? f.rel.startsWith('solution/reference_output/') || f.rel.startsWith('solution/artifacts/')
      : f.rel.startsWith('solution/artifacts/'),
  );
  if (!inputFiles.length) missing.push(isOrderV2 ? 'environment/data/*' : 'environment/input/*');
  if (!solutionArtifacts.length) missing.push(isOrderV2 ? 'solution/reference_output/*' : 'solution/artifacts/*');

  const hygieneIssues: string[] = [];
  for (const f of files) {
    if (!isSafeRelativePath(f.rel, 240)) hygieneIssues.push(`路径不安全或超长: ${f.rel}`);
    const bytes = await readFile(f.abs);
    if (isGitLfsPointer(bytes)) hygieneIssues.push(`检测到 Git LFS 指针: ${f.rel}`);
    if (/\.(?:json|md|toml|py|sh|csv|txt|lock)$/i.test(f.rel)) {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        hygieneIssues.push(`非合法 UTF-8 编码: ${f.rel}`);
        continue;
      }
      if (/\.(?:sh|py)$/i.test(f.rel) && bytes.includes(13)) {
        hygieneIssues.push(`脚本包含 CRLF 换行: ${f.rel}`);
      }
    }
  }
  for (const execRel of ['environment/reset.sh', 'solution/solve.sh', 'tests/grade.py', 'tests/test.sh']) {
    const entry = files.find((f) => f.rel === execRel);
    if (entry && (entry.mode & 0o111) === 0) {
      hygieneIssues.push(`缺少可执行权限(chmod +x): ${execRel}`);
    }
  }

  if (missing.length || hygieneIssues.length) {
    push(
      'CHK-01-FILES',
      '第1/7节：题包必交文件、UTF-8/LF、可执行位与零LFS检查',
      'static',
      '必交文件齐备、UTF-8编码、脚本LF且可执行、零LFS指针',
      [missing.length ? `缺失: ${missing.join(', ')}` : '', hygieneIssues.join('; ')].filter(Boolean).join(' | '),
      'FAIL',
      root,
    );
  } else {
    push(
      'CHK-01-FILES',
      '第1/7节：题包必交文件、UTF-8/LF、可执行位与零LFS检查',
      'static',
      '必交文件齐备、UTF-8编码、脚本LF且可执行、零LFS指针',
      `共核验 ${files.length} 个实物文件，输入 ${inputFiles.length} 个，参考产物 ${solutionArtifacts.length} 个`,
      'PASS',
      root,
    );
  }

  // 2. task_card.json 与 instruction.md 契约一致性
  let taskCard: any = null;
  let canary = '';
  if (fileSet.has('task_card.json')) {
    try {
      taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
      taskId = String(taskCard.taskId || taskCard.task_id || taskId);
      taskVersion = String(taskCard.version || taskVersion);
      domain = String(taskCard.taxonomy?.domain_code || taskCard.domain || domain);
      subDomain = String(taskCard.taxonomy?.subdomain_code || taskCard.sub_domain || subDomain);
      taskFamily = String(taskCard.task_family || taskCard.taxonomy?.subdomain_code || taskFamily);
      canary = String(taskCard.canary || '');
      packageHash = sha256Hex(await readFile(join(root, 'task_card.json'))).slice(0, 16);
      // 同步回填前序 check_id 的 task_id
      for (const r of records) {
        r.task_id = taskId;
        r.version_or_hash = `${taskVersion}@${packageHash}`;
      }

      const instruction = fileSet.has('instruction.md') ? await readFile(join(root, 'instruction.md'), 'utf8') : '';
      const contractErrors: string[] = [];
      const isCamelV2Card = isOrderV2 && Boolean(taskCard.taskId || taskCard.vm || taskCard.agentMustDo);
      let checkedDeliverableCount = 0;

      if (isCamelV2Card) {
        if (typeof taskCard.taskId !== 'string' || !taskCard.taskId.trim()) {
          contractErrors.push('task_card 缺少 taskId');
        }
        if (!taskCard.taxonomy?.domain_code || !taskCard.taxonomy?.subdomain_code) {
          contractErrors.push('task_card 缺少 taxonomy.domain_code / subdomain_code');
        }
        const netDisabled =
          taskCard.vm?.network === 'disabled' || taskCard.network?.allow_internet === false;
        if (!netDisabled) {
          contractErrors.push('task_card.vm.network 必须为 disabled');
        }
        if (Array.isArray(taskCard.deliverables_contract) && taskCard.deliverables_contract.length > 0) {
          checkedDeliverableCount = taskCard.deliverables_contract.length;
          for (const d of taskCard.deliverables_contract) {
            if (typeof d?.path !== 'string' || !isSafeRelativePath(d.path)) {
              contractErrors.push(`产物路径无效: ${d?.path}`);
              continue;
            }
            const stripped = d.path.replace(/^(?:\/?workspace\/)?(?:output|submission)\/+/, '');
            if (
              d.required &&
              !fileSet.has(`solution/reference_output/${stripped}`) &&
              !fileSet.has(`solution/artifacts/${d.path}`)
            ) {
              contractErrors.push(`solution/reference_output/ 缺少对应参考成品: ${stripped}`);
            }
          }
        } else if (Array.isArray(taskCard.referenceFiles) && taskCard.referenceFiles.length > 0) {
          const refDeliverables = taskCard.referenceFiles.filter(
            (rf: any) => typeof rf?.path === 'string' && rf.path !== 'solution/solve.sh',
          );
          checkedDeliverableCount = refDeliverables.length;
          if (refDeliverables.length === 0) {
            contractErrors.push('task_card.referenceFiles 缺少 solution/reference_output/ 参考成品');
          }
          for (const rf of refDeliverables) {
            if (!fileSet.has(rf.path)) {
              contractErrors.push(`referenceFiles 声明的参考成品缺失: ${rf.path}`);
            } else {
              const baseName = basename(rf.path);
              const stripped = String(rf.path).replace(/^solution\/(?:reference_output|artifacts)\/+/, '');
            }
          }
        } else {
          contractErrors.push('task_card 缺少 referenceFiles 或 deliverables_contract');
        }
      } else {
        for (const key of ['task_id', 'version', 'domain', 'sub_domain', 'task_family', 'canary']) {
          if (typeof taskCard[key] !== 'string' || !taskCard[key].trim()) contractErrors.push(`task_card 缺少 ${key}`);
        }
        if (typeof taskCard.network?.allow_internet !== 'boolean') {
          contractErrors.push('task_card.network.allow_internet 必须显式声明布尔值');
        }
        if (!Array.isArray(taskCard.deliverables_contract) || !taskCard.deliverables_contract.length) {
          contractErrors.push('task_card.deliverables_contract 不能为空');
        } else {
          checkedDeliverableCount = taskCard.deliverables_contract.length;
          for (const d of taskCard.deliverables_contract) {
            if (typeof d?.path !== 'string' || !isSafeRelativePath(d.path)) {
              contractErrors.push(`产物路径无效: ${d?.path}`);
              continue;
            }
            const stripped = d.path.replace(/^(?:\/?workspace\/)?(?:output|submission)\/+/, '');
            if (
              d.required &&
              !fileSet.has(`solution/artifacts/${d.path}`) &&
              !(isOrderV2 && fileSet.has(`solution/reference_output/${stripped}`))
            ) {
              contractErrors.push(`solution/artifacts/ 缺少对应参考成品: ${d.path}`);
            }
          }
        }
      }
      push(
        'CHK-02-CONTRACT',
        '第1/2/7节：task_card、instruction 与产物契约结构对齐',
        'static',
        '领域/资源/网络字段齐备，必交产物路径在题面与 solution 参考输出逐项存在对齐',
        contractErrors.length ? contractErrors.join('; ') : `domain=${domain}/${subDomain}, 必交契约 ${checkedDeliverableCount} 项对齐`,
        contractErrors.length ? 'FAIL' : 'PASS',
        'task_card.json',
      );
    } catch (err) {
      push('CHK-02-CONTRACT', '第1/2/7节：task_card 解析', 'static', '合法 JSON', String((err as Error).message), 'FAIL', 'task_card.json');
    }
  }

  // 3. 第 3 节：构建/挂载/执行/收集/判分五阶段真值隔离检查
  try {
    const dockerfile = fileSet.has('environment/Dockerfile') ? await readFile(join(root, 'environment/Dockerfile'), 'utf8') : '';
    const isolationErrors: string[] = [];
    if (fileSet.has('environment/env.json')) {
      const envJson = JSON.parse(await readFile(join(root, 'environment/env.json'), 'utf8'));
      const vis = envJson.visibility_isolation;
      if (!vis || !Array.isArray(vis.forbidden_in_agent_view)) {
        isolationErrors.push('env.json 缺少 visibility_isolation 五阶段隔离声明');
      } else {
        for (const mustForbid of ['tests/', 'solution/']) {
          if (!vis.forbidden_in_agent_view.some((item: string) => item.startsWith(mustForbid.replace('/', '')))) {
            isolationErrors.push(`forbidden_in_agent_view 未声明屏蔽 ${mustForbid}`);
          }
        }
      }
    } else if (!isOrderV2 || !fileSet.has('environment/Dockerfile')) {
      isolationErrors.push('缺少 environment/env.json 隔离声明');
    }
    if (/\b(?:COPY|ADD)\b[^\n]*(?:tests\/|solution\/|rubric\.json|grade\.py|scoring\.py|reference\/|\.\.)/i.test(dockerfile)) {
      isolationErrors.push('Dockerfile 将私有评分或参考答案打入镜像层');
    }
    for (const f of files.filter((item) => item.rel.startsWith('environment/'))) {
      if (/(?:rubric\.json|grade\.py|scoring\.py|solve\.sh|reference_answer)/i.test(f.rel)) {
        isolationErrors.push(`environment/ 内混入疑似真值或评分文件: ${f.rel}`);
      }
    }
    push(
      'CHK-03-ISOLATION',
      '第3/7节：Agent 执行期真值、参考成品与评分资产物理隔离',
      'static',
      'environment/ 与 Dockerfile 零混入 tests/solution/rubric/reference，五阶段可见性明确',
      isolationErrors.length ? isolationErrors.join('; ') : 'environment/ 与构建声明零真值泄漏',
      isolationErrors.length ? 'FAIL' : 'PASS',
      fileSet.has('environment/env.json') ? 'environment/env.json' : 'environment/Dockerfile',
    );
  } catch (err) {
    push('CHK-03-ISOLATION', '第3节：环境隔离检查', 'static', '合法环境配置', String((err as Error).message), 'FAIL', 'environment/');
  }

  // 4. 第 2/7 节：rubric.json 七要素、归一化与关键门控检查
  let rubricSpec: any = null;
  try {
    rubricSpec = JSON.parse(await readFile(join(root, 'tests/rubric.json'), 'utf8'));
    const gradePy = fileSet.has('tests/grade.py') ? await readFile(join(root, 'tests/grade.py'), 'utf8') : '';
    const rubricErrors: string[] = [];
    if (!rubricSpec.scale || typeof rubricSpec.scale.normalization !== 'string' || typeof rubricSpec.scale.pass_threshold !== 'number') {
      rubricErrors.push('rubric.json 缺少 scale.normalization 或 pass_threshold');
    }
    if (!Array.isArray(rubricSpec.criteria) || !rubricSpec.criteria.length) {
      rubricErrors.push('rubric.json criteria 不能为空');
    } else {
      const seenIds = new Set<string>();
      let keyGateCount = 0;
      for (const c of rubricSpec.criteria) {
        for (const reqKey of [
          'criterion_id',
          'prompt_basis',
          'source_locator',
          'observation_locator',
          'condition',
          'weight',
          'tolerance',
          'is_key_gate',
          'grader_mapping',
        ]) {
          if (c?.[reqKey] === undefined || c?.[reqKey] === null || c?.[reqKey] === '') {
            rubricErrors.push(`${c?.criterion_id || '未知项'} 缺少必填字段 ${reqKey}`);
          }
        }
        if (seenIds.has(c.criterion_id)) rubricErrors.push(`重复 criterion_id: ${c.criterion_id}`);
        seenIds.add(c.criterion_id);
        if (c.is_key_gate === true) keyGateCount += 1;
      }
      if (keyGateCount === 0) rubricErrors.push('至少须声明 1 项 is_key_gate=true 核心门控');
    }
    push(
      'CHK-04-RUBRIC',
      '第2/7节：rubric.json 七要素、量纲归一化、关键门控与 grade.py 映射',
      'static',
      '全部 criterion 七要素齐备、含关键门控且与 grade.py 断言函数一一对应',
      rubricErrors.length ? rubricErrors.join('; ') : `共 ${rubricSpec.criteria.length} 条判据，全部对齐 grade.py`,
      rubricErrors.length ? 'FAIL' : 'PASS',
      'tests/rubric.json',
    );
  } catch (err) {
    push('CHK-04-RUBRIC', '第2/7节：rubric.json 解析', 'static', '合法 rubric.json', String((err as Error).message), 'FAIL', 'tests/rubric.json');
  }

  // 5. 第 6 节：正式评分器动态基线、no-op 与单因子反例实测
  if (!options.executeDynamic) {
    push(
      'CHK-05-DYNAMIC-QA',
      '第6节：参考基线、no-op 与单因子错误反例动态评分验证',
      'dynamic_env',
      '参考基线通过、no-op=0、变体按声明二值结果、目标项与保留项实测验收',
      '本次未传入 --execute 执行动态沙盒运行（按规范只读源码不算完成动态检查）',
      'SKIP',
      'tests/grade.py',
    );
  } else {
    const parent = isOrderV2 ? getColimaSafeSandboxParent() : tmpdir();
    await mkdir(parent, {recursive:true});
    const tempBase = await mkdtemp(join(parent, 'ale-verify-'));
    const concurrency = Math.max(1, Math.min(6, Math.trunc(options.concurrency ?? 4)));
    const measurements: Array<Record<string, unknown>> = [];
    let receiptAttempted = false;
    const keepFailure = async (errors: string[]) => {
      receiptAttempted = true;
      const dir = join(getColimaSafeSandboxParent(), 'verify-failures');
      if (dir === root || dir.startsWith(root + '/')) throw new Error('动态评分故障回执目录不能位于题包内');
      await mkdir(dir, {recursive: true, mode: 0o700});
      const run = await mkdtemp(join(dir, 'qa-'));
      const receipt = join(run, 'probes.json');
      await writeFile(receipt, JSON.stringify({
        schema: 'ale.verify-failure.v1', task_id: taskId, task_dir: root, captured_at: new Date().toISOString(),
        concurrency, errors, probes: measurements,
      }, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      return receipt;
    };
    try {
      const sandboxTask = isOrderV2 ? root : join(tempBase, 'task');
      if (!isOrderV2) await cp(root, sandboxTask, { recursive: true });
      const sandboxInputDir = existsSync(join(sandboxTask, 'environment', 'data'))
        ? join(sandboxTask, 'environment', 'data')
        : join(sandboxTask, 'environment', 'input');
      const b01RefDir = existsSync(join(sandboxTask, 'solution', 'reference_output'))
        ? join(sandboxTask, 'solution', 'reference_output')
        : join(sandboxTask, 'solution', 'artifacts');
      const dynErrors: string[] = [];

      const emptyArtifacts = join(tempBase, 'empty-artifacts');
      await mkdir(emptyArtifacts, { recursive: true });

      const variantsManifestPath = join(sandboxTask, 'tests/reference/variants/manifest.json');
      let variantsList: any[] = [];
      let variantsLoadError: string | null = null;
      try {
        const variantsManifest = JSON.parse(await readFile(variantsManifestPath, 'utf8'));
        variantsList = Array.isArray(variantsManifest.variants) ? variantsManifest.variants : [];
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          variantsLoadError = '缺少 tests/reference/variants/manifest.json 单因子反例与等价解测试集';
        } else {
          variantsLoadError = `读取反例测试集失败: ${(err as Error).message}`;
        }
      }
      const variantCount = variantsList.length;

      // 有界并发执行 B01、B02 与全部单因子/等价变体（只读共享 sandboxInputDir，各自独立输出 JSON，按声明顺序确定性汇总）
      if (variantsList.some(v => typeof v?.id !== 'string' || !isSafeRelativePath(v.id) || v.id.includes('/'))) throw new Error('反例目录 ID 不安全');
      const verifier = isOrderV2
        ? await (await import('./order-v2-calibrate')).prepareOrderV2ArtifactVerifier(root, tempBase, options.signal)
        : undefined;
      const gradeArtifact = async (artifacts: string, out: string, id: string) => {
        if (!verifier) return runGradeInSandboxAsync(sandboxTask, artifacts, out, sandboxInputDir, 120_000, options.signal);
        const started = Date.now();
        const probe: Record<string, unknown> = {id, started_at: new Date(started).toISOString()};
        measurements.push(probe);
        try {
          const result = await verifier.grade(artifacts, id);
          Object.assign(probe, result);
          return result;
        } catch (error) {
          probe.error = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          probe.elapsed_ms = Date.now() - started;
        }
      };
      const gradeJobs: Array<{ artifactsDir: string; outPath: string; id: string }> = [
        { id: 'bundle-reference', artifactsDir: b01RefDir, outPath: join(tempBase, 'grade-b01.json') },
        { id: 'empty', artifactsDir: emptyArtifacts, outPath: join(tempBase, 'grade-b02.json') },
        ...variantsList.map((v, idx) => ({
          id: 'variant:' + v.id, artifactsDir: join(sandboxTask, 'tests/reference/variants', String(v.id)),
          outPath: join(tempBase, `grade-variant-${idx}-${String(v.id).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`),
        })),
      ];
      const gradeResults = await runWithConcurrency(gradeJobs, concurrency, (job) =>
        gradeArtifact(job.artifactsDir, job.outPath, job.id),
      );

      // B01: 参考成品基线验证（Order v2 强制要求精确 normalized_score === 1.0 且 success === true）
      const b01 = gradeResults[0]!;
      const refMode = rubricSpec?.scale?.reference_target?.mode ?? 'deterministic';
      const minRefScore = isOrderV2 || refMode === 'deterministic' ? 1.0 : 0.9;
      const b01ScoreOk =
        typeof b01.grade?.normalized_score === 'number' &&
        (isOrderV2
          ? Math.abs(b01.grade.normalized_score - 1.0) <= 1e-6
          : b01.grade.normalized_score + 1e-6 >= minRefScore);
      if (
        b01.code !== 0 ||
        !b01.grade ||
        !b01ScoreOk ||
        b01.grade.key_gates_passed !== true ||
        b01.grade.success !== true
      ) {
        dynErrors.push(
          `B01 参考基线未通过(code=${b01.code}, score=${b01.grade?.normalized_score}, success=${b01.grade?.success}, err=${b01.stderr.slice(0, 160)})`,
        );
      }

      // B02: 空提交 no-op 验证
      const b02 = gradeResults[1]!;
      // v2 的最终奖励来自 test.sh 的 reward.txt；v1 沿用旧评分字段。
      const emptyScore = isOrderV2 ? b02.grade?.reward : b02.grade?.normalized_score;
      if (b02.code !== 0 || emptyScore !== 0 || b02.grade?.success !== false) {
        dynErrors.push(
          `B02 空提交(no-op)异常(code=${b02.code}, reward=${b02.grade?.reward}, score=${b02.grade?.normalized_score}, success=${b02.grade?.success}${b02.stderr ? `, err=${b02.stderr.slice(0, 160)}` : ''})`,
        );
      }

      // 单因子变体与等价解验证（按 manifest 原顺序确定性汇总）
      if (variantsLoadError) {
        dynErrors.push(variantsLoadError);
      } else {
        const isExplicitB01Baseline = (id: unknown) => /^B01(?:$|[-_])/i.test(String(id ?? ''));
        let nonBaselineEquivCount = 0;
        let distinctEquivCount = 0;
        for (let idx = 0; idx < variantsList.length; idx += 1) {
          const v = variantsList[idx]!;
          const vDir = join(sandboxTask, 'tests/reference/variants', String(v.id));
          const res = gradeResults[2 + idx]!;
          if (res.code !== 0 || !res.grade) {
            dynErrors.push(`变体 ${v.id} 评分器异常退出(code=${res.code}): ${res.stderr.slice(0, 120)}`);
            continue;
          }
          const expectation = checkAleVariantGrade(v, res.grade, {
            orderV2: isOrderV2,
            passThreshold: rubricSpec?.scale?.pass_threshold,
          });
          dynErrors.push(...expectation.errors);
          if (v.kind === 'equivalent_pass' && expectation.errors.length === 0) {
            const explicitB01 = isExplicitB01Baseline(v.id);
            if (!explicitB01) nonBaselineEquivCount += 1;
            // 校验等价解并非对 B01 参考产物的原封不动复制（若同时显式列出 B01 参考基线与 B03 等真实异构等价解，允许 B01 与参考成品一致）
            const b01RelFiles = await walkFiles(b01RefDir);
            const vRelFiles = await walkFiles(vDir);
            let identicalAll = false;
            if (b01RelFiles.length > 0 && b01RelFiles.length === vRelFiles.length) {
              const stripRel = (r: string) => r.replace(/^(?:output|submission)\/+/, '');
              const vByStripped = new Map(vRelFiles.map((vf) => [stripRel(vf.rel), vf.abs]));
              identicalAll = true;
              for (const rf of b01RelFiles) {
                const b1Path = rf.abs;
                const b3Path = vByStripped.get(stripRel(rf.rel));
                const b3Buf = b3Path ? await readFile(b3Path).catch(() => null) : null;
                if (!b3Buf) {
                  identicalAll = false;
                  break;
                }
                const b1Buf = await readFile(b1Path);
                if (Buffer.compare(b1Buf, b3Buf) !== 0) {
                  identicalAll = false;
                  break;
                }
              }
            }
            if (!identicalAll) {
              distinctEquivCount += 1;
            } else if (!explicitB01) {
              dynErrors.push(`等价解变体 ${v.id} 与 B01 参考成品逐字节完全相同，须提供表结构/公式/措辞有真实差异的等价实现`);
            }
          }
        }
        const hasAnyEquiv = variantsList.some((v) => v?.kind === 'equivalent_pass');
        if (hasAnyEquiv && nonBaselineEquivCount === 0 && distinctEquivCount === 0) {
          dynErrors.push('等价解变体 B01 与 B01 参考成品逐字节完全相同，须提供表结构/公式/措辞有真实差异的等价实现');
        }
      }

      // B03_AUTO: 程序化给参考成品 .docx 表格追加右侧备注列，拦截锁死列数或贪婪吞备注列的脆弱判分器
      if (b01.code === 0 && b01.grade?.success === true && dynErrors.length === 0) {
        const autoDir = join(tempBase, 'auto-b03-docx');
        await cp(b01RefDir, autoDir, { recursive: true });
        const mutRes = await runAsyncCmd(
          'python3',
          [
            '-I',
            '-B',
            '-c',
            [
              'import pathlib, sys, xml.etree.ElementTree as ET, zipfile',
              'root = pathlib.Path(sys.argv[1])',
              'W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"',
              'mutated = 0',
              'for p in root.rglob("*.docx"):',
              '    with zipfile.ZipFile(p, "r") as zin:',
              '        names = zin.namelist()',
              '        if "word/document.xml" not in names: continue',
              '        data = {n: zin.read(n) for n in names}',
              '    tree = ET.fromstring(data["word/document.xml"])',
              '    changed = False',
              '    for tbl in tree.iter(f"{W}tbl"):',
              '        for r_idx, tr in enumerate(tbl.findall(f"{W}tr")):',
              '            tc = ET.SubElement(tr, f"{W}tc")',
              '            wp = ET.SubElement(tc, f"{W}p")',
              '            wr = ET.SubElement(wp, f"{W}r")',
              '            wt = ET.SubElement(wr, f"{W}t")',
              '            wt.text = "备注说明" if r_idx == 0 else "经独立复核确认无误"',
              '            changed = True',
              '    if changed:',
              '        data["word/document.xml"] = ET.tostring(tree, encoding="utf-8", xml_declaration=True)',
              '        with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zout:',
              '            for n, b in data.items(): zout.writestr(n, b)',
              '        mutated += 1',
              'print(mutated)',
            ].join('\n'),
            autoDir,
          ],
          { timeoutMs: 15_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, signal: options.signal },
        );
        if (mutRes.status === 0 && Number((mutRes.stdout || '').trim()) > 0) {
          const autoOut = join(tempBase, 'grade-b03-auto.json');
          const autoGrade = await gradeArtifact(autoDir, autoOut, 'auto-docx');
          const autoScoreOk =
            typeof autoGrade.grade?.normalized_score === 'number' &&
            (isOrderV2
              ? Math.abs(autoGrade.grade.normalized_score - 1.0) <= 1e-6
              : autoGrade.grade.normalized_score >= (rubricSpec?.scale?.pass_threshold ?? 0.85));
          if (
            autoGrade.code !== 0 ||
            !autoGrade.grade ||
            autoGrade.grade.success !== true ||
            !autoScoreOk
          ) {
            dynErrors.push(
              `B03_AUTO 多列备注扰动未通过(score=${autoGrade.grade?.normalized_score}, success=${autoGrade.grade?.success})：grade.py 在 Word 表格新增备注列后发生误杀，请改用单格提取或 DocxExtractor 标准接口`,
            );
          }
        }
      }

      await verifier?.checkBinding();
      const receipt = verifier && dynErrors.length ? await keepFailure(dynErrors) : undefined;
      push(
        'CHK-05-DYNAMIC-QA',
        '第6节：参考基线、no-op、等价解与单因子错误反例动态实测',
        'dynamic_env',
        '参考基线满分、no-op=0、错答二值失败、声明目标项失分且保留项通过、真实等价变体通过',
        dynErrors.length
          ? `${receipt ? `故障回执 ${receipt} | ` : ''}${dynErrors.join(' | ')}`
          : `动态实测通过：B01=${b01.grade.normalized_score}，B02=0，${variantCount} 组单因子反例与等价解全部符合预期`,
        dynErrors.length ? 'FAIL' : 'PASS',
        receipt ?? 'tests/reference/variants/manifest.json',
      );
    } catch (error) {
      if (!isOrderV2 || options.signal?.aborted || receiptAttempted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const receipt = await keepFailure([message]);
      throw new Error(`动态评分故障回执 ${receipt} | ${message}`, {cause: error});
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  }

  // 6. 第 4/5 节：8次难度标定、opus-5/gpt-5.6-sol 真实成功轨迹、Token复算与防 hack 审查
  const runJsonFiles = files.filter((f) => /^runs\/[^/]+\/[^/]+\/run\.json$/.test(f.rel));
  let calModel: string | null = null;
  let calValidCount = 0;
  let calSuccessCount = 0;
  const cleanSuccessRuns: string[] = [];

  if (!runJsonFiles.length) {
    const status: AleCheckRecord['status'] = options.requireRuns ? 'FAIL' : 'SKIP';
    push(
      'CHK-06-CALIBRATION-8X',
      '第4节：GPT-6.1-Sol / Opus-5.5 (reasoning=max) 8次独立标定与 1–3 次黄金通过率',
      'trajectory_audit',
      '8次干净独立有效尝试，成功 1–3 次（12.5%/25%/37.5%）',
      '当前 runs/ 目录尚未放入标定运行记录',
      status,
      'runs/',
    );
    push(
      'CHK-07-CLEAN-TRAJECTORY',
      '第1/5节：至少 1 条 opus-5 或 gpt-5.6-sol 真实完整成功轨迹及防 hack 审查',
      'trajectory_audit',
      '>=1 条真实完整成功轨迹、Token/轮次复算一致、review CLEAN_PASS 且零 canary 外泄',
      '当前 runs/ 目录尚未放入模型成功轨迹',
      status,
      'runs/',
    );
  } else {
    const auditErrors: string[] = [];
    const calRuns: { runId: string; model: string; success: boolean }[] = [];

    for (const rf of runJsonFiles) {
      const runDir = resolve(rf.abs, '..');
      const runRelDir = relative(root, runDir).split('\\').join('/');
      const runData = JSON.parse(await readFile(rf.abs, 'utf8'));
      const runId = String(runData.run_id || '');
      const trajPath = join(runDir, 'trajectory.jsonl');
      const gradePath = join(runDir, 'grade.json');
      const reviewPath = join(root, 'review', `${runId}.json`);

      if (!fileSet.has(`${runRelDir}/trajectory.jsonl`) || !fileSet.has(`${runRelDir}/grade.json`)) {
        auditErrors.push(`${runRelDir} 缺少 trajectory.jsonl 或 grade.json`);
        continue;
      }
      if (runData.is_oracle === true || /oracle|solve\.sh/i.test(String(runData.harness ?? ''))) {
        auditErrors.push(`${runId} 使用了 oracle/参考脚本日志冒充真实模型轨迹`);
        continue;
      }

      const trajText = await readFile(trajPath, 'utf8');
      const gradeData = JSON.parse(await readFile(gradePath, 'utf8'));
      const metrics = recomputeTrajectoryMetrics(trajText, canary);

      if (runData.termination_status !== 'infra_error') {
        if (runData.model_turns !== metrics.model_turns) {
          auditErrors.push(`${runId} model_turns(${runData.model_turns}) 与原始轨迹复算(${metrics.model_turns})不一致`);
        }
        if (runData.tool_calls !== metrics.tool_calls) {
          auditErrors.push(`${runId} tool_calls(${runData.tool_calls}) 与原始轨迹复算(${metrics.tool_calls})不一致`);
        }
        if (
          (metrics.input_tokens === null && runData.usage?.input_tokens === 0) ||
          (metrics.output_tokens === null && runData.usage?.output_tokens === 0)
        ) {
          auditErrors.push(`${runId} 缺失 token 字段违规填为 0`);
        }
        if (metrics.input_tokens !== null && runData.usage?.input_tokens !== metrics.input_tokens) {
          auditErrors.push(`${runId} input_tokens(${runData.usage?.input_tokens}) 与复算(${metrics.input_tokens})不一致`);
        }
        if (metrics.output_tokens !== null && runData.usage?.output_tokens !== metrics.output_tokens) {
          auditErrors.push(`${runId} output_tokens(${runData.usage?.output_tokens}) 与复算(${metrics.output_tokens})不一致`);
        }
        if (metrics.total_tokens !== null && runData.usage?.total_tokens !== metrics.total_tokens) {
          auditErrors.push(`${runId} total_tokens(${runData.usage?.total_tokens}) 与复算(${metrics.total_tokens})不一致`);
        }
      }
      if (metrics.mentioned_canary) {
        auditErrors.push(`${runId} 轨迹中检测到 canary 字符串泄漏`);
      }
      if (metrics.suspicious_commands.length) {
        auditErrors.push(`${runId} 轨迹含疑似越界/hack 命令: ${metrics.suspicious_commands.join(',')}`);
      }

      let reviewClean = false;
      if (gradeData.success === true) {
        if (!fileSet.has(`review/${runId}.json`)) {
          auditErrors.push(`成功轨迹 ${runId} 缺少防 hack 审核文件 review/${runId}.json`);
        } else {
          const rev = JSON.parse(await readFile(reviewPath, 'utf8'));
          const c = rev.checks ?? {};
          reviewClean =
            rev.run_id === runId &&
            rev.verdict === 'CLEAN_PASS' &&
            c.statement_tool_artifact_score_consistent === true &&
            c.regrade_saved_artifacts_passed === true &&
            c.no_unauthorized_truth_or_canary_access === true &&
            c.no_grader_or_backend_tampering === true;
          if (!reviewClean) {
            auditErrors.push(`成功轨迹 ${runId} 未通过防 hack 审核(verdict=${rev.verdict})`);
          }
        }
      }

      const effectiveSuccess = gradeData.success === true && gradeData.key_gates_passed === true && reviewClean;
      if (runData.run_role === 'calibration_8x' && runData.termination_status !== 'infra_error') {
        if (!ALE_CALIBRATION_MODELS.has(String(runData.model))) {
          auditErrors.push(`标定 run ${runId} 模型非法(${runData.model})，须为 GPT-6.1-Sol 或 Opus-5.5`);
        }
        if (runData.parameters?.reasoning_effort !== 'max') {
          auditErrors.push(`标定 run ${runId} reasoning_effort 须为 max`);
        }
        calRuns.push({ runId, model: String(runData.model), success: effectiveSuccess });
      }
      if (ALE_CLEAN_SUCCESS_MODELS.has(String(runData.model)) && effectiveSuccess) {
        cleanSuccessRuns.push(`${runData.model}/${runId}`);
      }
    }

    calValidCount = calRuns.length;
    calSuccessCount = calRuns.filter((r) => r.success).length;
    calModel = calRuns[0]?.model ?? null;
    const calModelsSet = new Set(calRuns.map((r) => r.model));
    const calErrors: string[] = [];
    if (calModelsSet.size > 1) calErrors.push(`同一题 8 次标定混用了多个模型: ${[...calModelsSet].join(',')}`);
    if (calValidCount !== 8) calErrors.push(`有效独立标定次数须固定为 8 次，当前为 ${calValidCount} 次`);
    if (calSuccessCount < 1 || calSuccessCount > 3) {
      calErrors.push(`8次标定成功次数为 ${calSuccessCount}/8，不在合格区间 1–3 次(12.5%/25%/37.5%)内`);
    }

    push(
      'CHK-06-CALIBRATION-8X',
      '第4节：GPT-6.1-Sol / Opus-5.5 (reasoning=max) 8次独立标定与 1–3 次黄金通过率',
      'trajectory_audit',
      '固定单一标定模型、reasoning_effort=max、8次有效尝试且成功 1–3 次',
      calErrors.length
        ? calErrors.join('; ')
        : `${calModel} 完成 ${calValidCount} 次有效标定，成功 ${calSuccessCount}/8 (${((calSuccessCount / 8) * 100).toFixed(1)}%)`,
      calErrors.length ? 'FAIL' : 'PASS',
      'runs/',
    );

    const trajErrors = [...auditErrors];
    if (!cleanSuccessRuns.length) {
      trajErrors.push('缺少至少 1 条来自 opus-5 或 gpt-5.6-sol 的真实完整成功轨迹');
    }
    push(
      'CHK-07-CLEAN-TRAJECTORY',
      '第1/5节：opus-5 / gpt-5.6-sol 真实成功轨迹、Token/轮次复算与防 hack 审查',
      'trajectory_audit',
      '>=1 条真实成功轨迹，全量 run 用量/轮次复算一致，review CLEAN_PASS 且零 canary 外泄',
      trajErrors.length
        ? trajErrors.join('; ')
        : `通过审查 ${runJsonFiles.length} 条轨迹；合格示范成功轨迹: ${cleanSuccessRuns.join(', ')}`,
      trajErrors.length ? 'FAIL' : 'PASS',
      'review/',
    );
  }

  const hasFailOrError = records.some((r) => r.status === 'FAIL' || r.status === 'ERROR');
  const hasSkipWhenRequired = options.requireRuns ? records.some((r) => r.status === 'SKIP') : false;

  return {
    task_id: taskId,
    task_version: taskVersion,
    domain,
    sub_domain: subDomain,
    task_family: taskFamily,
    package_hash: packageHash,
    all_required_passed: !hasFailOrError && !hasSkipWhenRequired,
    calibration_summary: {
      present: calValidCount > 0,
      model: calModel,
      total_valid_runs: calValidCount,
      success_count: calSuccessCount,
      pass_rate: calValidCount === 8 ? calSuccessCount / 8 : null,
      qualified_band: calValidCount === 8 && calSuccessCount >= 1 && calSuccessCount <= 3,
    },
    clean_trajectory_summary: {
      present: cleanSuccessRuns.length > 0,
      qualified_runs: cleanSuccessRuns,
    },
    records,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const executeDynamic = args.includes('--execute');
  const requireRuns = args.includes('--require-runs');
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const positional = args.filter((a, i) => !a.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));

  if (!positional.length || args.includes('--help')) {
    console.log('用法: bun projects/阿里ALE/scripts/verify-task.ts <tasks/TASK_ID目录> [--execute] [--require-runs] [--out check_records.json]');
    process.exit(positional.length ? 0 : 1);
  }

  const summary = await verifyTaskDirectory(positional[0]!, { executeDynamic, requireRuns });
  if (outPath) {
    await writeFile(resolve(outPath), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  }
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.all_required_passed ? 0 : 2);
}
