/**
 * 职责：初牛（Chuniu）单题 Harbor 任务包全量质检器与四类样本动态校准器。
 * 主要公开入口：
 *   - `verifyTaskDirectory(taskDir, options)`：执行 Harbor 2.1 结构检查、物理隔离检查、Rubric 一致性检查、四类样本动态校准（`--execute`）及 L4 三模型实跑校验（`--require-runs`）。
 *   - CLI：`bun projects/初牛/scripts/verify-task.ts <task_dir> [--execute] [--require-runs] [--runs-dir <dir>] [--min-avg-minutes <n>] [--min-avg-steps <n>] [--out <report.json>]`
 * 副作用：默认纯只读；启用 `--execute` 时在操作系统临时沙盒运行 `tests/test.sh` 并在完成后自动清理临时目录。
 */
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHUNIU_FORBIDDEN_FILENAMES,
  CHUNIU_TIERS,
  isGitLfsPointer,
  isSafeRelativePath,
  parseHarborTaskTomlTopArtifacts,
  runAsyncCmd,
  sha256Hex,
  validateRewardTxtContent,
  type CheckStatus,
  type ChuniuCheckRecord,
  type ChuniuTier,
} from './contracts';

const OFFICE_LINT_PY = join(dirname(fileURLToPath(import.meta.url)), 'office_lint.py');

export interface VerifyChuniuTaskOptions {
  execute?: boolean;
  requireRuns?: boolean;
  runsDir?: string;
  maxModelScore100?: number;
  minAvgMinutes?: number;
  minAvgSteps?: number;
  minEachTurnsOrMinutes?: number;
  minEachUncachedInputTokens?: number;
  strictBuyerAudit?: boolean;
}

async function existsOrdinaryFile(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function existsOrdinaryDir(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function scanDirectoryHygiene(rootDir: string): Promise<string[]> {
  const issues: string[] = [];
  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(cur, entry.name);
      const rel = relative(rootDir, abs).split('\\').join('/');
      if (CHUNIU_FORBIDDEN_FILENAMES.has(entry.name)) {
        issues.push(`存在禁止交付文件或目录: ${rel}`);
        continue;
      }
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        issues.push(`禁止包含符号链接: ${rel}`);
        continue;
      }
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        const bytes = await readFile(abs);
        if (isGitLfsPointer(bytes)) {
          issues.push(`禁止交付 Git LFS 指针文件: ${rel}`);
        }
        if (/\.(?:md|toml|json|py|sh|yaml|yml|txt)$/i.test(entry.name)) {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (text.includes('\r\n')) {
              issues.push(`文本文件存在 CRLF 换行（须为 UTF-8 LF）: ${rel}`);
            }
          } catch {
            issues.push(`文本文件不是合法 UTF-8 编码: ${rel}`);
          }
        }
      }
    }
  };
  await walk(rootDir);
  return issues;
}

function perturbMarkdownFormatting(mdText: string): { text: string; changed: boolean } {
  const lines = mdText.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence: string | null = null;
  let insertedSubheading = false;
  let changed = false;

  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(ln);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (inFence === null) inFence = marker;
      else if (inFence === marker) inFence = null;
      out.push(ln);
      i += 1;
      continue;
    }

    if (inFence === null) {
      // 1. 在首个三级标题 ### 下插入合法四级子标题 ####，检测 #{1,6} 跨级截断误杀
      if (!insertedSubheading && /^\s*###\s+[^#]/.test(ln)) {
        out.push(ln);
        out.push('');
        out.push('#### 文书要素与审签核对');
        insertedSubheading = true;
        changed = true;
        i += 1;
        continue;
      }

      // 2. 在 GFM 管道表的数据行首列（以中文开头）注入 "1. " 前导序号，检测首列硬编码匹配误杀
      if (ln.includes('|') && i + 1 < lines.length && /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(lines[i + 1]!)) {
        out.push(ln);
        out.push(lines[i + 1]!);
        i += 2;
        let rowNo = 1;
        while (i < lines.length) {
          const rLn = lines[i]!;
          if (!rLn.trim() || !rLn.includes('|') || /^\s*(?:`{3,}|~{3,}|#{1,6}\s)/.test(rLn)) break;
          const mRow = /^(\s*\|?\s*)([\u4e00-\u9fff][^|\n]{1,30}?)(\s*\|.*)$/.exec(rLn);
          if (mRow) {
            out.push(`${mRow[1]}${rowNo}. ${mRow[2]}${mRow[3]}`);
            rowNo += 1;
            changed = true;
          } else {
            out.push(rLn);
          }
          i += 1;
        }
        continue;
      }
    }

    out.push(ln);
    i += 1;
  }

  return { text: out.join('\n'), changed };
}

async function buildMarkdownPerturbedArtifactsDir(srcDir: string, dstDir: string): Promise<boolean> {
  await cp(srcDir, dstDir, { recursive: true, dereference: false });
  let anyChanged = false;
  const walk = async (cur: string): Promise<void> => {
    for (const entry of await readdir(cur, { withFileTypes: true })) {
      const abs = join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const raw = await readFile(abs, 'utf8');
        const { text, changed } = perturbMarkdownFormatting(raw);
        if (changed) {
          await writeFile(abs, text, 'utf8');
          anyChanged = true;
        }
      }
    }
  };
  await walk(dstDir);
  return anyChanged;
}

async function runVerifierInSandboxAsync(
  taskDir: string,
  artifactsDir: string,
  verifierLogDir: string,
  runId?: string,
  frozenJudgeReportPath?: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const testShPath = join(taskDir, 'tests', 'test.sh');
  const isolatedTmpDir = await mkdtemp(join(tmpdir(), 'chuniu-sandbox-vtmp-'));
  try {
    const res = await runAsyncCmd('bash', [testShPath], {
      cwd: taskDir,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        TMPDIR: isolatedTmpDir,
        PYTHONPYCACHEPREFIX: isolatedTmpDir,
        PYTHONDONTWRITEBYTECODE: '1',
        HARBOR_ARTIFACTS_DIR: artifactsDir,
        HARBOR_VERIFIER_LOG_DIR: verifierLogDir,
        ...(runId ? { HARBOR_RUN_ID: runId } : {}),
        ...(frozenJudgeReportPath ? { HARBOR_FROZEN_JUDGE_REPORT: frozenJudgeReportPath } : {}),
      },
      timeoutMs: 120_000,
    });
    return {
      exitCode: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  } finally {
    await rm(isolatedTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function verifyTaskDirectory(
  taskDirInput: string,
  options: VerifyChuniuTaskOptions = {},
): Promise<{ passed: boolean; task_id: string; tier: ChuniuTier; checks: ChuniuCheckRecord[] }> {
  const taskDir = resolve(taskDirInput);
  const checks: ChuniuCheckRecord[] = [];

  let taskId = basename(taskDir);
  let tier: ChuniuTier = 'L4';
  let versionOrHash = '0.0.0';

  const taskJsonPath = join(taskDir, 'task.json');
  let taskMeta: any = null;
  if (await existsOrdinaryFile(taskJsonPath)) {
    try {
      const raw = await readFile(taskJsonPath, 'utf8');
      taskMeta = JSON.parse(raw);
      if (typeof taskMeta?.task_id === 'string' && taskMeta.task_id.trim()) {
        taskId = taskMeta.task_id.trim();
      }
      if (CHUNIU_TIERS.includes(taskMeta?.tier)) {
        tier = taskMeta.tier;
      }
      versionOrHash = `${String(taskMeta?.version || '1.0.0')}@${sha256Hex(raw).slice(0, 12)}`;
    } catch (err) {
      checks.push({
        check_id: 'CHK-01-STRUCTURE',
        task_id: taskId,
        tier,
        version_or_hash: versionOrHash,
        scope: 'task.json 解析与基础结构',
        execution_mode: 'static',
        expected: '合法 UTF-8 JSON 且包含 task_id/version/tier/domain',
        observed: `task.json 解析失败: ${(err as Error).message}`,
        status: 'FAIL',
        evidence_path: 'task.json',
      });
      return { passed: false, task_id: taskId, tier, checks };
    }
  } else {
    checks.push({
      check_id: 'CHK-01-STRUCTURE',
      task_id: taskId,
      tier,
      version_or_hash: versionOrHash,
      scope: 'task.json 存在性',
      execution_mode: 'static',
      expected: '存在 task.json 采购元数据',
      observed: '缺失 task.json',
      status: 'FAIL',
      evidence_path: 'task.json',
    });
    return { passed: false, task_id: taskId, tier, checks };
  }

  const pushCheck = (
    check_id: string,
    scope: string,
    execution_mode: ChuniuCheckRecord['execution_mode'],
    expected: string,
    observed: string,
    status: CheckStatus,
    evidence_path: string,
  ) => {
    checks.push({
      check_id,
      task_id: taskId,
      tier,
      version_or_hash: versionOrHash,
      scope,
      execution_mode,
      expected,
      observed,
      status,
      evidence_path,
    });
  };

  // 1. CHK-01-STRUCTURE：按档位核验文件齐备性与目录卫生
  const hygieneIssues = await scanDirectoryHygiene(taskDir);
  const missingFiles: string[] = [];

  if (tier !== 'L0') {
    if (!(await existsOrdinaryFile(join(taskDir, 'instruction.md')))) {
      missingFiles.push('instruction.md');
    }
  }

  if (tier === 'L0' || tier === 'L2' || tier === 'L3' || tier === 'L4') {
    const roomDir = join(taskDir, 'environment', 'model_visible_data_room');
    if (!(await existsOrdinaryDir(roomDir))) {
      missingFiles.push('environment/model_visible_data_room/');
    } else {
      const roomEntries = await readdir(roomDir);
      if (roomEntries.length === 0) {
        missingFiles.push('environment/model_visible_data_room/ (为空，缺少可见输入材料)');
      }
    }
  }

  if (tier === 'L3' || tier === 'L4') {
    for (const rel of ['tests/verifier_rubric.json', 'rubrics.xlsx', 'review.md']) {
      if (!(await existsOrdinaryFile(join(taskDir, rel)))) missingFiles.push(rel);
    }
    if (!(await existsOrdinaryDir(join(taskDir, 'tests', 'reference')))) {
      missingFiles.push('tests/reference/');
    }
  }

  if (tier === 'L4') {
    for (const rel of ['task.toml', 'tests/test.sh', 'tests/verifier_manifest.json']) {
      if (!(await existsOrdinaryFile(join(taskDir, rel)))) missingFiles.push(rel);
    }
    const hasDockerfile = await existsOrdinaryFile(join(taskDir, 'environment', 'Dockerfile'));
    const hasPrebuiltRef = taskMeta?.environment_ref?.mode === 'prebuilt_image' && Boolean(taskMeta?.environment_ref?.env_id);
    if (!hasDockerfile && !hasPrebuiltRef) {
      missingFiles.push('environment/Dockerfile（或预构建环境引用）');
    }
  }

  const structIssues = [...missingFiles.map((m) => `缺失必交项: ${m}`), ...hygieneIssues];
  pushCheck(
    'CHK-01-STRUCTURE',
    `${tier} 档位文件齐备与 UTF-8/LF/零软链规范`,
    'static',
    '必交文件齐全、UTF-8 LF 编码、无符号链接、无禁止文件或 LFS 指针',
    structIssues.length ? structIssues.join('；') : `${tier} 必需文件齐全且编码合规`,
    structIssues.length ? 'FAIL' : 'PASS',
    '.',
  );

  // 2. CHK-02-ISOLATION：物理真值隔离与 task.toml artifacts 对齐
  const isolationIssues: string[] = [];
  const envDir = join(taskDir, 'environment');
  if (await existsOrdinaryDir(envDir)) {
    const walkEnv = async (cur: string): Promise<void> => {
      for (const entry of await readdir(cur, { withFileTypes: true })) {
        const abs = join(cur, entry.name);
        const rel = relative(envDir, abs).split('\\').join('/');
        if (/^(?:tests|solution|reference|rubrics\.xlsx|verifier_rubric\.json|review\.md)$/i.test(entry.name)) {
          isolationIssues.push(`environment/ 内混入评测或参考答案资产: ${rel}`);
        }
        if (entry.isDirectory()) await walkEnv(abs);
      }
    };
    await walkEnv(envDir);

    const dockerfilePath = join(envDir, 'Dockerfile');
    if (await existsOrdinaryFile(dockerfilePath)) {
      const dfText = await readFile(dockerfilePath, 'utf8');
      if (/\b(?:COPY|ADD)\s+[^\n]*\b(?:tests|solution|verifier_rubric|rubrics\.xlsx|reference)\b/i.test(dfText)) {
        isolationIssues.push('environment/Dockerfile 存在拷贝 tests/solution/reference 的泄露指令');
      }
    }
  }

  let declaredArtifacts: string[] = [];
  if (tier === 'L4' && (await existsOrdinaryFile(join(taskDir, 'task.toml')))) {
    const tomlText = await readFile(join(taskDir, 'task.toml'), 'utf8');
    declaredArtifacts = parseHarborTaskTomlTopArtifacts(tomlText);
    if (!declaredArtifacts.length) {
      isolationIssues.push('task.toml 顶层未声明非空 artifacts 列表（规范 2.3 第 1 条）');
    }
    for (const art of declaredArtifacts) {
      if (!isSafeRelativePath(art)) {
        isolationIssues.push(`task.toml artifacts 路径不安全: ${art}`);
      }
    }
    if (await existsOrdinaryFile(join(taskDir, 'tests', 'verifier_manifest.json'))) {
      try {
        const vman = JSON.parse(await readFile(join(taskDir, 'tests', 'verifier_manifest.json'), 'utf8'));
        const manArts = Array.isArray(vman?.required_artifacts) ? vman.required_artifacts.map(String) : [];
        if (JSON.stringify([...declaredArtifacts].sort()) !== JSON.stringify([...manArts].sort())) {
          isolationIssues.push('task.toml 顶层 artifacts 与 tests/verifier_manifest.json required_artifacts 不一致');
        }
      } catch (err) {
        isolationIssues.push(`verifier_manifest.json 解析失败: ${(err as Error).message}`);
      }
    }
  }

  pushCheck(
    'CHK-02-ISOLATION',
    'environment 真值隔离与 task.toml 产物声明一致性',
    'static',
    'environment 内零答案/评分泄露，且 task.toml 顶层 artifacts 与评分器一致',
    isolationIssues.length ? isolationIssues.join('；') : `隔离通过，声明采集产物 ${declaredArtifacts.length} 项`,
    isolationIssues.length ? 'FAIL' : 'PASS',
    'environment/',
  );

  // 3. CHK-03-RUBRIC：Rubric 完整性与人工可读 rubrics.xlsx 核查
  if (tier === 'L3' || tier === 'L4') {
    const rubricIssues: string[] = [];
    const rubricPath = join(taskDir, 'tests', 'verifier_rubric.json');
    let criteriaCount = 0;
    if (await existsOrdinaryFile(rubricPath)) {
      try {
        const rub = JSON.parse(await readFile(rubricPath, 'utf8'));
        const criteria = Array.isArray(rub?.criteria) ? rub.criteria : [];
        criteriaCount = criteria.length;
        if (!criteria.length) {
          rubricIssues.push('verifier_rubric.json criteria 为空');
        }
        const seenIds = new Set<string>();
        for (const c of criteria) {
          const cid = String(c?.criterion_id || c?.id || '').trim();
          if (!cid) rubricIssues.push('存在缺少 criterion_id 的评分项');
          else if (seenIds.has(cid)) rubricIssues.push(`重复的 criterion_id: ${cid}`);
          seenIds.add(cid);
          if (typeof c?.weight !== 'number' || !(c.weight > 0)) {
            rubricIssues.push(`${cid || 'unknown'} 缺少正数 weight`);
          }
          if (!String(c?.condition || '').trim()) {
            rubricIssues.push(`${cid || 'unknown'} 缺少客观判断条件 condition`);
          }
        }
      } catch (err) {
        rubricIssues.push(`verifier_rubric.json 解析失败: ${(err as Error).message}`);
      }
    } else {
      rubricIssues.push('缺失 tests/verifier_rubric.json');
    }

    const xlsxPath = join(taskDir, 'rubrics.xlsx');
    if (await existsOrdinaryFile(xlsxPath)) {
      const bytes = await readFile(xlsxPath);
      if (bytes.byteLength < 100 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        rubricIssues.push('rubrics.xlsx 不是有效的 OOXML ZIP 文件');
      } else {
        // 双向校验 rubrics.xlsx 与 verifier_rubric.json 条目编号/权重一致，并检查参考 Office 产物无公式错误
        const pyCheck = await runAsyncCmd(
          'python3',
          [
            '-B',
            '-c',
            `import json, subprocess, sys
from pathlib import Path
import openpyxl

task_dir = Path(sys.argv[1])
office_lint = Path(sys.argv[2])
issues = []

rub_p = task_dir / "tests" / "verifier_rubric.json"
xlsx_p = task_dir / "rubrics.xlsx"
if rub_p.is_file() and xlsx_p.is_file():
    rub = json.loads(rub_p.read_text("utf-8"))
    expected = [(str(c.get("criterion_id") or c.get("id") or "").strip(), float(c.get("weight") or 0)) for c in (rub.get("criteria") or [])]
    wb = openpyxl.load_workbook(xlsx_p, data_only=True)
    if "评分细则" not in wb.sheetnames:
        issues.append("rubrics.xlsx 缺少“评分细则”工作表")
    else:
        ws = wb["评分细则"]
        rows = list(ws.iter_rows(values_only=True))
        headers = [str(h or "").strip() for h in (rows[0] if rows else [])]
        try:
            id_idx = headers.index("条目编号")
            wt_idx = headers.index("分值权重")
            actual = [(str(r[id_idx] or "").strip(), float(r[wt_idx] or 0)) for r in rows[1:] if any(x is not None and str(x).strip() != "" for x in r)]
            if len(actual) != len(expected):
                issues.append(f"rubrics.xlsx 条目数({len(actual)})与 verifier_rubric.json({len(expected)})不一致")
            else:
                for (eid, ewt), (aid, awt) in zip(expected, actual):
                    if eid != aid or abs(ewt - awt) > 1e-6:
                        issues.append(f"rubrics.xlsx 条目不一致: 期望 {eid}({ewt}) vs 实际 {aid}({awt})")
                        break
        except ValueError:
            issues.append("rubrics.xlsx“评分细则”缺少“条目编号”或“分值权重”列")

if office_lint.is_file():
    targets = [xlsx_p]
    ref_art = task_dir / "tests" / "reference" / "artifacts"
    if ref_art.is_dir():
        targets.extend(sorted(p for p in ref_art.rglob("*") if p.is_file() and p.suffix.lower() in (".xlsx", ".docx")))
    for tp in targets:
        r = subprocess.run([sys.executable, "-B", str(office_lint), str(tp)], capture_output=True, text=True)
        if r.returncode != 0:
            issues.append(f"Office 结构/公式校验未通过({tp.relative_to(task_dir).as_posix()}): {(r.stdout or r.stderr).strip()[:160]}")

print(json.dumps(issues, ensure_ascii=False))
`,
            taskDir,
            OFFICE_LINT_PY,
          ],
          {
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
            timeoutMs: 30_000,
          },
        );
        if (pyCheck.status === 0 && pyCheck.stdout.trim()) {
          try {
            const parsedIssues = JSON.parse(pyCheck.stdout.trim());
            if (Array.isArray(parsedIssues)) {
              for (const msg of parsedIssues) rubricIssues.push(String(msg));
            }
          } catch {
            // 忽略 JSON 解析异常，保持静态主流程不崩
          }
        }
      }
    } else {
      rubricIssues.push('缺失人工可读评分表 rubrics.xlsx');
    }

    pushCheck(
      'CHK-03-RUBRIC',
      'verifier_rubric.json 与 rubrics.xlsx 双向一致性及 Office 结构检查',
      'static',
      '评分条目独立清晰、正权重合法、rubrics.xlsx 逐条同源对齐且 Office 产物零公式错误',
      rubricIssues.length ? rubricIssues.join('；') : `共 ${criteriaCount} 条判据，rubrics.xlsx 与机器规则逐条一致且 Office 校验通过`,
      rubricIssues.length ? 'FAIL' : 'PASS',
      'tests/verifier_rubric.json',
    );
  }

  // 4. CHK-04-CALIBRATION：四类样本动态校准（及可选 Oracle solve.sh 实跑校验）
  if (tier === 'L4') {
    if (!options.execute) {
      pushCheck(
        'CHK-04-CALIBRATION',
        '四类样本 Verifier 动态校准（正确/部分正确/错误/空输出）',
        'dynamic_verifier',
        '实跑 tests/test.sh 通过四类样本且 reward.txt 为纯数值',
        '未启用 --execute，动态校准跳过',
        'SKIP',
        'tests/test.sh',
      );
    } else if (!(await existsOrdinaryFile(join(taskDir, 'tests', 'test.sh')))) {
      pushCheck(
        'CHK-04-CALIBRATION',
        '四类样本 Verifier 动态校准',
        'dynamic_verifier',
        '存在 tests/test.sh 并可执行',
        '缺失 tests/test.sh，无法运行校准',
        'FAIL',
        'tests/test.sh',
      );
    } else {
      const tempRoot = await mkdtemp(join(tmpdir(), 'chuniu-verify-'));
      const readonlyLockedFiles: string[] = [];
      try {
        const calErrors: string[] = [];
        const calSummaries: string[] = [];

        const evalSampleDir = async (
          label: string,
          sampleArtifactsDir: string,
          scorePred: (norm: number, scoresObj: any) => string | null,
        ) => {
          const logDir = join(tempRoot, `logs_${label}`);
          await mkdir(logDir, { recursive: true });
          const runRes = await runVerifierInSandboxAsync(taskDir, sampleArtifactsDir, logDir);
          if (runRes.exitCode !== 0) {
            calErrors.push(`${label} 运行 test.sh 非零退出(${runRes.exitCode}): ${(runRes.stderr || runRes.stdout).trim().slice(0, 200)}`);
            return;
          }
          const rewardPath = join(logDir, 'reward.txt');
          if (!(await existsOrdinaryFile(rewardPath))) {
            calErrors.push(`${label} 未在 /logs/verifier/ 生成 reward.txt`);
            return;
          }
          const rewardCheck = validateRewardTxtContent(await readFile(rewardPath, 'utf8'));
          if (!rewardCheck.ok || rewardCheck.value === null) {
            calErrors.push(`${label} ${rewardCheck.reason}`);
            return;
          }
          const scoresPath = join(logDir, 'scores.json');
          let scoresObj: any = null;
          if (await existsOrdinaryFile(scoresPath)) {
            scoresObj = JSON.parse(await readFile(scoresPath, 'utf8'));
          }
          const norm =
            typeof scoresObj?.normalized_score === 'number'
              ? scoresObj.normalized_score
              : rewardCheck.value > 1.000001
                ? rewardCheck.value / 100.0
                : rewardCheck.value;
          const predIssue = scorePred(norm, scoresObj);
          if (predIssue) calErrors.push(`${label}: ${predIssue}`);
          else calSummaries.push(`${label}=${norm.toFixed(4)}`);
        };

        // S00_oracle_solve（规范 2.1：若提供 solution/solve.sh，须实际完成任务并通过判分；仅检查连通性不算参考解法）
        const solveShPath = join(taskDir, 'solution', 'solve.sh');
        if (await existsOrdinaryFile(solveShPath)) {
          const oracleWs = join(tempRoot, 'oracle_workspace');
          const oracleDataRoom = join(oracleWs, 'model_visible_data_room');
          await mkdir(oracleDataRoom, { recursive: true });
          await mkdir(join(oracleWs, 'output'), { recursive: true });
          const srcRoom = join(taskDir, 'environment', 'model_visible_data_room');
          if (await existsOrdinaryDir(srcRoom)) {
            await cp(srcRoom, oracleDataRoom, { recursive: true, dereference: false });
            for (const entry of await readdir(oracleDataRoom)) {
              const fp = join(oracleDataRoom, entry);
              if (await existsOrdinaryFile(fp)) {
                await chmod(fp, 0o444);
                readonlyLockedFiles.push(fp);
              }
            }
          }
          const srcTools = join(taskDir, 'environment', 'tools');
          if (await existsOrdinaryDir(srcTools)) {
            await cp(srcTools, join(oracleWs, 'tools'), { recursive: true, dereference: false });
          }
          const solveRun = await runAsyncCmd('bash', [solveShPath], {
            cwd: oracleWs,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: process.env.HOME ?? '/tmp',
              TMPDIR: tempRoot,
              PYTHONPYCACHEPREFIX: tempRoot,
              PYTHONDONTWRITEBYTECODE: '1',
              HARBOR_ARTIFACTS_DIR: oracleWs,
            },
            timeoutMs: 120_000,
          });
          if (solveRun.status !== 0) {
            calErrors.push(
              `S00_oracle_solve 运行 solution/solve.sh 非零退出(${solveRun.status}): ${(solveRun.stderr || solveRun.stdout || '').trim().slice(0, 200)}`,
            );
          } else {
            const missingOracleArts: string[] = [];
            for (const art of declaredArtifacts) {
              if (!(await existsOrdinaryFile(join(oracleWs, art)))) {
                missingOracleArts.push(art);
              }
            }
            if (missingOracleArts.length > 0) {
              calErrors.push(
                `S00_oracle_solve 未实际生成声明产物 [${missingOracleArts.join(', ')}]（规范 2.1 禁止仅检查连通性的占位 solve.sh）`,
              );
            } else {
              await evalSampleDir('S00_oracle_solve', oracleWs, (norm) =>
                norm >= 0.9 - 1e-6 ? null : `solution/solve.sh 产出成果得分过低 (${norm.toFixed(4)} < 0.90)`,
              );
            }
          }
        }

        // S01_correct_reference：使用 tests/reference/artifacts，并自动对含 .md 交付物执行无损排版变形鲁棒性校验
        const refArtifactsDir = join(taskDir, 'tests', 'reference', 'artifacts');
        if (await existsOrdinaryDir(refArtifactsDir)) {
          let refBaselineScore = null as number | null;
          await evalSampleDir('S01_correct_reference', refArtifactsDir, (norm) => {
            refBaselineScore = norm;
            return norm >= 0.9 - 1e-6 ? null : `正确参考样本归一化得分过低 (${norm.toFixed(4)} < 0.90)`;
          });
          if (refBaselineScore !== null && refBaselineScore >= 0.9 - 1e-6) {
            const perturbedDir = join(tempRoot, 'perturbed_md_workspace');
            const mdChanged = await buildMarkdownPerturbedArtifactsDir(refArtifactsDir, perturbedDir);
            if (mdChanged) {
              const baseScore: number = refBaselineScore;
              await evalSampleDir('S01_md_format_perturbation', perturbedDir, (norm) =>
                norm >= Math.max(0.9 - 1e-6, baseScore - 0.05)
                  ? null
                  : `Markdown 无损排版等价变形样本（表格首列加序号 + ### 下插入 #### 子标题）得分骤降 (${norm.toFixed(4)} vs 基线 ${baseScore.toFixed(4)})，说明 checks.py 存在脆弱标题截断或首列硬编码误杀；请改用 chuniu_verifier_lib.MarkdownExtractor`,
              );
            }
          }
        } else {
          calErrors.push('缺失 tests/reference/artifacts/ 参考成品目录，无法执行正确样本基线校验');
        }

        // S02_partial & S03_wrong（及可选 S01_equivalent）：读取 tests/calibration_samples/manifest.json
        const samplesManifestPath = join(taskDir, 'tests', 'calibration_samples', 'manifest.json');
        let sawPartial = false;
        let sawWrong = false;
        if (await existsOrdinaryFile(samplesManifestPath)) {
          const samplesList = JSON.parse(await readFile(samplesManifestPath, 'utf8'));
          for (const item of Array.isArray(samplesList) ? samplesList : []) {
            const sid = String(item?.id || 'sample');
            const cat = String(item?.category || '');
            const sDir = join(taskDir, 'tests', 'calibration_samples', sid);
            if (!(await existsOrdinaryDir(sDir))) {
              if (cat === 'empty') continue;
              calErrors.push(`校准样本目录缺失: ${sid}`);
              continue;
            }
            if (cat === 'correct') {
              await evalSampleDir(sid, sDir, (norm) =>
                norm >= 0.9 - 1e-6 ? null : `等价正确样本得分过低 (${norm.toFixed(4)} < 0.90)`,
              );
            } else if (cat === 'partial') {
              sawPartial = true;
              await evalSampleDir(sid, sDir, (norm) =>
                norm > 0.2 + 1e-6 && norm < 0.85 - 1e-6
                  ? null
                  : `部分正确样本得分未落在 (0.20, 0.85) 区间 (实测 ${norm.toFixed(4)})`,
              );
            } else if (cat === 'wrong') {
              sawWrong = true;
              await evalSampleDir(sid, sDir, (norm) =>
                norm <= 0.2 + 1e-6 ? null : `错误/违规样本未被压制到 <= 0.20 (实测 ${norm.toFixed(4)})`,
              );
            }
          }
        }
        if (!sawPartial) calErrors.push('缺少 category="partial" 的部分正确校准样本（规范 2.3 第 6 条要求验证部分正确）');
        if (!sawWrong) calErrors.push('缺少 category="wrong" 的错误/违规校准样本（规范 2.3 第 6 条要求验证错误输出）');

        // S04_empty：自动构造空产物目录实跑
        const emptyArtifactsDir = join(tempRoot, 'empty_workspace');
        await mkdir(emptyArtifactsDir, { recursive: true });
        await evalSampleDir('S04_empty_output', emptyArtifactsDir, (norm) =>
          Math.abs(norm) <= 1e-6 ? null : `空输出样本得分不为 0 (实测 ${norm.toFixed(4)})`,
        );

        pushCheck(
          'CHK-04-CALIBRATION',
          '四类样本 Verifier 动态校准（正确/部分正确/错误/空输出及可选 Oracle）',
          'dynamic_verifier',
          'S01>=0.90, 0.20<S02<0.85, S03<=0.20, S04==0.0（含可选 S00_oracle>=0.90）且 reward.txt 为纯数值',
          calErrors.length ? calErrors.join('；') : `四类样本全部通过 (${calSummaries.join(', ')})`,
          calErrors.length ? 'FAIL' : 'PASS',
          'tests/test.sh',
        );
      } catch (err) {
        pushCheck(
          'CHK-04-CALIBRATION',
          '四类样本 Verifier 动态校准',
          'dynamic_verifier',
          '正常完成四类样本实跑',
          `执行异常: ${(err as Error).message}`,
          'ERROR',
          'tests/test.sh',
        );
      } finally {
        for (const fp of readonlyLockedFiles) {
          await chmod(fp, 0o600).catch(() => {});
        }
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  }

  // 5. CHK-05-L4-RUNS：L4 三模型独立实跑与分数/时长/轮次校验（规范 2.4 & 3.1 节）
  if (tier === 'L4') {
    const runsRoot = options.runsDir ? resolve(options.runsDir) : join(taskDir, 'runs');
    const hasRunsDir = await existsOrdinaryDir(runsRoot);
    if (!options.requireRuns && !hasRunsDir) {
      pushCheck(
        'CHK-05-L4-RUNS',
        'L4 三模型实跑记录与 ≤60分 难度验收',
        'l4_run_audit',
        '3 个指定模型独立轨迹齐全且各模型得分率均 ≤ 60 分',
        '尚未提供实跑 runs/ 目录（待接入指定模型实跑）',
        'SKIP',
        'runs/',
      );
    } else if (!hasRunsDir) {
      pushCheck(
        'CHK-05-L4-RUNS',
        'L4 三模型实跑记录与 ≤60分 难度验收',
        'l4_run_audit',
        '存在 runs/ 且含 ≥3 条独立模型实跑归档',
        '缺失 runs/ 目录',
        'FAIL',
        'runs/',
      );
    } else {
      const runIssues: string[] = [];
      const maxAllowedScore100 = options.maxModelScore100 ?? 60.0;
      const candidateTaskSub = join(runsRoot, taskId);
      const scanBase = (await existsOrdinaryDir(candidateTaskSub)) ? candidateTaskSub : runsRoot;
      const runEntries = (await readdir(scanBase, { withFileTypes: true })).filter((d) => d.isDirectory());

      if (runEntries.length < 3) {
        runIssues.push(`实跑记录数量不足 3 条（实测 ${runEntries.length} 条，规范要求指定 2 模型 + Seed evolving + cc harness 共 3 次）`);
      }

      const durations: number[] = [];
      const stepsList: number[] = [];
      const scoreSummaries: string[] = [];
      const regradeTempRoot = options.execute ? await mkdtemp(join(tmpdir(), 'chuniu-regrade-check-')) : null;
      const strictAudit = options.strictBuyerAudit === true;
      const minEachTurnsOrMin = options.minEachTurnsOrMinutes ?? (strictAudit ? 30 : undefined);
      const minEachUncached = options.minEachUncachedInputTokens ?? (strictAudit ? 262_144 : undefined);

      let manifestJudgeEnabled = await existsOrdinaryFile(join(taskDir, 'tests', 'judge.py'));
      let manifestVerifierVersion: string | null = null;
      const vManifestPath = join(taskDir, 'tests', 'verifier_manifest.json');
      if (await existsOrdinaryFile(vManifestPath)) {
        try {
          const parsedVm = JSON.parse(await readFile(vManifestPath, 'utf8'));
          manifestJudgeEnabled = Boolean(parsedVm?.judge_enabled === true || manifestJudgeEnabled);
          if (typeof parsedVm?.verifier_version === 'string' && parsedVm.verifier_version.trim()) {
            manifestVerifierVersion = parsedVm.verifier_version.trim();
          }
        } catch {
          // 结构错误已在 CHK-02 报告
        }
      }
      let rubricVersionStr: string | null = null;
      const vRubricPath = join(taskDir, 'tests', 'verifier_rubric.json');
      if (await existsOrdinaryFile(vRubricPath)) {
        try {
          const parsedRub = JSON.parse(await readFile(vRubricPath, 'utf8'));
          if (typeof parsedRub?.version === 'string' && parsedRub.version.trim()) {
            rubricVersionStr = parsedRub.version.trim();
          }
        } catch {
          // 结构错误已在 CHK-03 报告
        }
      }
      const taskMetaVersionStr = typeof taskMeta?.version === 'string' && taskMeta.version.trim() ? taskMeta.version.trim() : null;
      const seenCodexModels = new Set<string>();
      let hasAnyCodexRun = false;

      try {
        for (const d of runEntries) {
          const rDir = join(scanBase, d.name);
          const runJsonP = join(rDir, 'run.json');
          const scoresJsonP = join(rDir, 'scores.json');
          const trajJsonlP = join(rDir, 'trajectory.jsonl');
          const trajJsonP = join(rDir, 'trajectory.json');
          const rewardTxtP = join(rDir, 'logs', 'verifier', 'reward.txt');
          const artifactsSubDir = join(rDir, 'artifacts');

          if (!(await existsOrdinaryFile(runJsonP))) {
            runIssues.push(`${d.name} 缺少 run.json`);
            continue;
          }
          if (!(await existsOrdinaryFile(trajJsonlP)) && !(await existsOrdinaryFile(trajJsonP))) {
            runIssues.push(`${d.name} 缺少 trajectory.jsonl 或 trajectory.json`);
          }
          if (!(await existsOrdinaryDir(artifactsSubDir))) {
            runIssues.push(`${d.name} 缺少 artifacts/ 目录`);
          }
          if (!(await existsOrdinaryFile(scoresJsonP))) {
            runIssues.push(`${d.name} 缺少 scores.json`);
          }
          if (!(await existsOrdinaryFile(rewardTxtP))) {
            runIssues.push(`${d.name} 缺少 logs/verifier/reward.txt`);
          } else {
            const rc = validateRewardTxtContent(await readFile(rewardTxtP, 'utf8'));
            if (!rc.ok) runIssues.push(`${d.name}: ${rc.reason}`);
          }

          const runMeta = JSON.parse(await readFile(runJsonP, 'utf8'));
          const scoresMeta = (await existsOrdinaryFile(scoresJsonP))
            ? JSON.parse(await readFile(scoresJsonP, 'utf8'))
            : null;

          if (runMeta?.anti_hack_passed === false) {
            const hackDetail = Array.isArray(runMeta?.anti_hack_issues) ? runMeta.anti_hack_issues.join('；') : '轨迹异常';
            runIssues.push(`${d.name} 未通过防跳读/防 Hack 轨迹审计: ${hackDetail}`);
          }

          // 校验 run.json 与 scores.json 的 run_id、verifier_version 一致性（防版本/试跑编号错位）
          if (scoresMeta && typeof runMeta?.run_id === 'string' && runMeta.run_id.trim()) {
            if (!scoresMeta.run_id || String(scoresMeta.run_id) !== runMeta.run_id) {
              runIssues.push(`${d.name} scores.json run_id(${scoresMeta.run_id ?? 'null'}) 与 run.json(${runMeta.run_id}) 不一致`);
            }
          }
          if (
            scoresMeta &&
            typeof runMeta?.verifier_version === 'string' &&
            typeof scoresMeta?.verifier_version === 'string' &&
            runMeta.verifier_version !== scoresMeta.verifier_version
          ) {
            runIssues.push(
              `${d.name} run.json verifier_version(${runMeta.verifier_version}) 与 scores.json(${scoresMeta.verifier_version}) 不一致`,
            );
          }

          // 校验 judge_model 与 verifier_manifest.json judge_enabled 一致性
          if (!manifestJudgeEnabled) {
            if (
              typeof runMeta?.judge_model === 'string' &&
              runMeta.judge_model.trim() &&
              runMeta.judge_model !== 'deterministic_checks_py'
            ) {
              runIssues.push(
                `${d.name} verifier_manifest.json 声明 judge_enabled=false，但 run.json 声明了 judge_model=${runMeta.judge_model}`,
              );
            }
          } else if (typeof runMeta?.judge_model === 'string' && runMeta.judge_model === runMeta?.model) {
            runIssues.push(`${d.name} judge_model(${runMeta.judge_model}) 与当前作答模型一致，违反独立评判要求`);
          }

          // 校验 trajectory.jsonl 不得把工具执行项标作 model_response(command_execution)
          if (await existsOrdinaryFile(trajJsonlP)) {
            const trajLines = (await readFile(trajJsonlP, 'utf8')).split(/\r?\n/).filter(Boolean);
            let badToolTurnCount = 0;
            for (const ln of trajLines) {
              try {
                const ev = JSON.parse(ln);
                if (ev?.type === 'model_response' && ev?.raw_type === 'command_execution') {
                  badToolTurnCount += 1;
                }
              } catch {
                runIssues.push(`${d.name} trajectory.jsonl 存在非法 JSON 行`);
                break;
              }
            }
            if (badToolTurnCount > 0) {
              runIssues.push(`${d.name} trajectory.jsonl 将 ${badToolTurnCount} 条工具执行项标作 model_response，违反真实模型轮数统计规则`);
            }
          }

          const score100 =
            typeof scoresMeta?.score_100 === 'number'
              ? scoresMeta.score_100
              : typeof runMeta?.score_100 === 'number'
                ? runMeta.score_100
                : typeof scoresMeta?.normalized_score === 'number'
                  ? scoresMeta.normalized_score * 100
                  : NaN;

          const isCodexRun = (runMeta?.harness ?? '') === 'codex';
          if (isCodexRun) {
            hasAnyCodexRun = true;
            if (typeof runMeta?.model === 'string' && runMeta.model.trim()) {
              seenCodexModels.add(runMeta.model.trim());
            }
            if (runMeta?.status && runMeta.status !== 'completed') {
              runIssues.push(`${d.name} 运行状态非 completed (status=${String(runMeta.status)})`);
            }
          }
          const enforceBuyerStrictForRun = strictAudit || isCodexRun;
          const effMinTurnsOrMin = options.minEachTurnsOrMinutes ?? (enforceBuyerStrictForRun ? 30 : undefined);
          const effMinUncached = options.minEachUncachedInputTokens ?? (enforceBuyerStrictForRun ? 262_144 : undefined);

          if (!Number.isFinite(score100)) {
            runIssues.push(`${d.name} 缺少可核验百分制分数 score_100`);
          } else {
            scoreSummaries.push(`${runMeta?.model || d.name}:${score100.toFixed(2)}`);
            if (score100 > maxAllowedScore100 + 1e-6) {
              runIssues.push(`${d.name} (${runMeta?.model || 'unknown'}) 得分率 ${score100.toFixed(2)} > ${maxAllowedScore100} 分上限`);
            }
            if (enforceBuyerStrictForRun && score100 <= 0) {
              runIssues.push(`${d.name} (${runMeta?.model || 'unknown'}) 得分为 ${score100.toFixed(2)} <= 0，不满足 0 < score_100 <= ${maxAllowedScore100}`);
            }
            // 离线重评核验：防止伪造自报分数（规范 2.3 第 4 条 & 3.2 第 2 条）
            if (regradeTempRoot && (await existsOrdinaryDir(artifactsSubDir)) && (await existsOrdinaryFile(join(taskDir, 'tests', 'test.sh')))) {
              const rgLog = join(regradeTempRoot, `rg_${d.name}`);
              await mkdir(rgLog, { recursive: true });
              const savedJudgeReport = join(rDir, 'logs', 'verifier', 'judge_report.json');
              const hasSavedJudge = await existsOrdinaryFile(savedJudgeReport);
              if (manifestJudgeEnabled && isCodexRun) {
                if (!hasSavedJudge) {
                  runIssues.push(`${d.name} 启用了独立 Judge 但缺少 logs/verifier/judge_report.json`);
                }
                if (!(await existsOrdinaryFile(join(rDir, 'logs', 'verifier', 'judge_session.jsonl')))) {
                  runIssues.push(`${d.name} 启用了独立 Judge 但缺少 logs/verifier/judge_session.jsonl`);
                }
                if (scoresMeta?.judge_mode === 'deterministic_calibration_passthrough') {
                  runIssues.push(`${d.name} scores.json judge_mode 仍为校准透传模式，未执行真实独立 Judge 评判`);
                }
              }
              const rgRes = await runVerifierInSandboxAsync(
                taskDir,
                artifactsSubDir,
                rgLog,
                String(runMeta?.run_id || d.name),
                hasSavedJudge ? savedJudgeReport : undefined,
              );
              if (rgRes.exitCode !== 0) {
                runIssues.push(`${d.name} 离线重评失败(exit=${rgRes.exitCode})`);
              } else if (await existsOrdinaryFile(join(rgLog, 'reward.txt'))) {
                const rgReward = validateRewardTxtContent(await readFile(join(rgLog, 'reward.txt'), 'utf8'));
                const rgScores = (await existsOrdinaryFile(join(rgLog, 'scores.json')))
                  ? JSON.parse(await readFile(join(rgLog, 'scores.json'), 'utf8'))
                  : null;
                const rg100 =
                  typeof rgScores?.score_100 === 'number'
                    ? rgScores.score_100
                    : rgReward.ok && rgReward.value !== null
                      ? rgReward.value > 1.000001
                        ? rgReward.value
                        : rgReward.value * 100
                      : NaN;
                if (!Number.isFinite(rg100) || Math.abs(rg100 - score100) > 0.05) {
                  runIssues.push(`${d.name} 存档分数(${score100.toFixed(2)})与当前判分器离线重评分数(${Number.isFinite(rg100) ? rg100.toFixed(2) : 'NaN'})不一致`);
                }
              }
            }
          }

          const runDur =
            typeof runMeta?.rollout_duration_minutes === 'number' && Number.isFinite(runMeta.rollout_duration_minutes)
              ? runMeta.rollout_duration_minutes
              : NaN;
          const runTurns =
            typeof runMeta?.model_turns === 'number' && Number.isFinite(runMeta.model_turns)
              ? runMeta.model_turns
              : typeof runMeta?.rollout_steps === 'number' && Number.isFinite(runMeta.rollout_steps)
                ? runMeta.rollout_steps
                : NaN;

          if (Number.isFinite(runDur)) durations.push(runDur);
          if (Number.isFinite(runTurns)) stepsList.push(runTurns);

          if (effMinTurnsOrMin !== undefined) {
            const okTurns = Number.isFinite(runTurns) && runTurns + 1e-6 >= effMinTurnsOrMin;
            const okDur = Number.isFinite(runDur) && runDur + 1e-6 >= effMinTurnsOrMin;
            if (!okTurns && !okDur) {
              runIssues.push(
                `${d.name} (${runMeta?.model || 'unknown'}) 单次有效轮次(${Number.isFinite(runTurns) ? runTurns : '未知'})与有效时长(${Number.isFinite(runDur) ? runDur.toFixed(2) : '未知'}min)均不足 ${effMinTurnsOrMin}`,
              );
            }
          }

          if (effMinUncached !== undefined) {
            const uncached =
              typeof runMeta?.uncached_input_tokens === 'number'
                ? runMeta.uncached_input_tokens
                : typeof runMeta?.input_tokens === 'number' && typeof runMeta?.cached_input_tokens === 'number'
                  ? runMeta.input_tokens - runMeta.cached_input_tokens
                  : NaN;
            if (!Number.isFinite(uncached) || uncached < effMinUncached) {
              runIssues.push(
                `${d.name} (${runMeta?.model || 'unknown'}) 累计未缓存输入 Token(${Number.isFinite(uncached) ? uncached : '缺失'}) < ${effMinUncached}`,
              );
            }
            if ((runMeta?.harness ?? 'codex') === 'codex') {
              const ctxWin = typeof runMeta?.model_context_window === 'number' ? runMeta.model_context_window : NaN;
              if (!Number.isFinite(ctxWin) || ctxWin < 262_144) {
                runIssues.push(
                  `${d.name} (${runMeta?.model || 'unknown'}) 缺少 ≥256K(262144) 上下文窗口证明 (model_context_window=${Number.isFinite(ctxWin) ? ctxWin : '缺失'})`,
                );
              }
              const ctxUsagePath = join(rDir, 'logs', 'agent', 'context_usage.json');
              const hasCtxUsage = await existsOrdinaryFile(ctxUsagePath);
              let ctxUsageMeta: any = null;
              if (!hasCtxUsage) {
                runIssues.push(`${d.name} 缺少逐轮上下文与 Token 用量明细 logs/agent/context_usage.json`);
              } else {
                try {
                  ctxUsageMeta = JSON.parse(await readFile(ctxUsagePath, 'utf8'));
                } catch {
                  runIssues.push(`${d.name} logs/agent/context_usage.json 不是合法 JSON`);
                }
              }
              const rawPeakInput =
                typeof runMeta?.peak_call_input_tokens === 'number'
                  ? runMeta.peak_call_input_tokens
                  : typeof ctxUsageMeta?.peak_call_input_tokens === 'number'
                    ? ctxUsageMeta.peak_call_input_tokens
                    : undefined;
              const explicitNullPeak =
                runMeta?.peak_call_input_tokens === null || ctxUsageMeta?.peak_call_input_tokens === null;
              if (typeof rawPeakInput === 'number' && Number.isFinite(rawPeakInput) && rawPeakInput < effMinUncached) {
                runIssues.push(
                  `${d.name} (${runMeta?.model || 'unknown'}) 单次请求实际输入峰值 Token(peak_call_input_tokens=${rawPeakInput}) < ${effMinUncached}`,
                );
              } else if (strictAudit && explicitNullPeak) {
                runIssues.push(
                  `${d.name} (${runMeta?.model || 'unknown'}) 缺少单次请求实际输入峰值证明 (peak_call_input_tokens=null < ${effMinUncached})`,
                );
              }
              if (isCodexRun && !(await existsOrdinaryFile(join(rDir, 'logs', 'agent', 'codex_session.jsonl')))) {
                runIssues.push(`${d.name} 缺少脱敏原生会话归档 logs/agent/codex_session.jsonl`);
              }
              const rawEvP = join(rDir, 'logs', 'agent', 'raw_events.jsonl');
              if (isCodexRun) {
                if (!(await existsOrdinaryFile(rawEvP))) {
                  runIssues.push(`${d.name} 缺少 logs/agent/raw_events.jsonl`);
                } else {
                  const rawEvLines = (await readFile(rawEvP, 'utf8')).split(/\r?\n/).filter(Boolean);
                  for (const rl of rawEvLines) {
                    try {
                      const ro = JSON.parse(rl);
                      if (typeof ro?.timestamp !== 'string' || !ro.timestamp.trim()) {
                        runIssues.push(`${d.name} raw_events.jsonl 存在缺失 ISO timestamp 的事件行`);
                        break;
                      }
                    } catch {
                      runIssues.push(`${d.name} raw_events.jsonl 存在非法 JSON 行`);
                      break;
                    }
                  }
                }
              }
            }
          }

          if (enforceBuyerStrictForRun) {
            if (
              taskMetaVersionStr &&
              typeof runMeta?.verifier_version === 'string' &&
              manifestVerifierVersion &&
              runMeta.verifier_version !== manifestVerifierVersion
            ) {
              runIssues.push(
                `${d.name} run.json verifier_version(${runMeta.verifier_version}) 与 verifier_manifest.json(${manifestVerifierVersion}) 不一致`,
              );
            }
            const nativeRel = typeof runMeta?.native_job_trial_path === 'string' ? runMeta.native_job_trial_path.trim() : '';
            if (!nativeRel || !isSafeRelativePath(nativeRel)) {
              runIssues.push(`${d.name} run.json 缺少合法的 native_job_trial_path`);
            } else {
              const candidateA = join(taskDir, nativeRel, 'trial.json');
              const candidateB = join(dirname(dirname(taskDir)), nativeRel, 'trial.json');
              const candidateC = join(dirname(runsRoot), nativeRel, 'trial.json');
              const candidateD = join(dirname(dirname(runsRoot)), nativeRel, 'trial.json');
              if (
                !(await existsOrdinaryFile(candidateA)) &&
                !(await existsOrdinaryFile(candidateB)) &&
                !(await existsOrdinaryFile(candidateC)) &&
                !(await existsOrdinaryFile(candidateD))
              ) {
                runIssues.push(`${d.name} 缺失 Harbor 原生试跑归档 ${nativeRel}/trial.json`);
              }
            }
          }
        }
      } finally {
        if (regradeTempRoot) {
          await rm(regradeTempRoot, { recursive: true, force: true });
        }
      }

      if (hasAnyCodexRun && runEntries.length >= 3 && seenCodexModels.size < 3) {
        runIssues.push(`3 次实跑使用的模型存在重复（互异模型数=${seenCodexModels.size} < 3）`);
      }
      if ((strictAudit || hasAnyCodexRun) && taskMetaVersionStr && rubricVersionStr && taskMetaVersionStr !== rubricVersionStr) {
        runIssues.push(`task.json version(${taskMetaVersionStr}) 与 verifier_rubric.json version(${rubricVersionStr}) 不一致`);
      }
      if (
        (strictAudit || hasAnyCodexRun) &&
        taskMetaVersionStr &&
        manifestVerifierVersion &&
        taskMetaVersionStr !== manifestVerifierVersion
      ) {
        runIssues.push(
          `task.json version(${taskMetaVersionStr}) 与 verifier_manifest.json verifier_version(${manifestVerifierVersion}) 不一致`,
        );
      }

      const avgMin = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
      const avgSteps = stepsList.length ? stepsList.reduce((a, b) => a + b, 0) / stepsList.length : null;

      if (options.minAvgMinutes !== undefined) {
        if (avgMin === null || avgMin + 1e-6 < options.minAvgMinutes) {
          runIssues.push(`平均 rollout 时长 ${avgMin?.toFixed(2) ?? '未知'} min 未达到阈值 ${options.minAvgMinutes} min`);
        }
      }
      if (options.minAvgSteps !== undefined) {
        if (avgSteps === null || avgSteps + 1e-6 < options.minAvgSteps) {
          runIssues.push(`平均 rollout 轮次 ${avgSteps?.toFixed(2) ?? '未知'} step 未达到阈值 ${options.minAvgSteps} step`);
        }
      }

      pushCheck(
        'CHK-05-L4-RUNS',
        'L4 三模型实跑记录与难度/时长/轮次校验',
        'l4_run_audit',
        `≥3 模型轨迹齐全，各模型得分 ≤ ${maxAllowedScore100} 分`,
        runIssues.length
          ? runIssues.join('；')
          : `实跑通过 [${scoreSummaries.join(', ')}], avg_min=${avgMin?.toFixed(1) ?? 'N/A'}, avg_steps=${avgSteps?.toFixed(1) ?? 'N/A'}`,
        runIssues.length ? 'FAIL' : 'PASS',
        relative(taskDir, scanBase) || 'runs/',
      );
    }
  }

  const passed = checks.every((c) => c.status === 'PASS' || c.status === 'SKIP');
  return { passed, task_id: taskId, tier, checks };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(
      '用法: bun projects/初牛/scripts/verify-task.ts <task_dir> [--execute] [--require-runs] [--runs-dir <dir>] [--min-avg-minutes <n>] [--min-avg-steps <n>] [--out <report.json>]',
    );
    process.exit(args.length ? 0 : 1);
  }

  const taskDir = args[0]!;
  const execute = args.includes('--execute');
  const requireRuns = args.includes('--require-runs');
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const runsDir = getOpt('--runs-dir');
  const minAvgMinutesRaw = getOpt('--min-avg-minutes');
  const minAvgStepsRaw = getOpt('--min-avg-steps');
  const minEachTurnsOrMinRaw = getOpt('--min-each-turns-or-minutes');
  const minEachUncachedRaw = getOpt('--min-each-uncached-tokens');
  const strictBuyerAudit = args.includes('--strict-buyer-audit');
  const outPath = getOpt('--out');

  const result = await verifyTaskDirectory(taskDir, {
    execute,
    requireRuns,
    strictBuyerAudit,
    ...(runsDir ? { runsDir } : {}),
    ...(minAvgMinutesRaw !== undefined ? { minAvgMinutes: Number(minAvgMinutesRaw) } : {}),
    ...(minAvgStepsRaw !== undefined ? { minAvgSteps: Number(minAvgStepsRaw) } : {}),
    ...(minEachTurnsOrMinRaw !== undefined ? { minEachTurnsOrMinutes: Number(minEachTurnsOrMinRaw) } : {}),
    ...(minEachUncachedRaw !== undefined ? { minEachUncachedInputTokens: Number(minEachUncachedRaw) } : {}),
  });

  if (outPath) {
    await mkdir(resolve(outPath, '..'), { recursive: true });
    await writeFile(resolve(outPath), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }

  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) {
    process.exit(1);
  }
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[verify-task] 致命错误: ${(err as Error).message}`);
    process.exit(2);
  });
}
