/**
 * 职责：ALE 专家出题（`ALE专家出题`）单题交付组装器与第 8 步归档钩子（`scripts/delivery.ts`）。
 * 主要公开入口：
 *   1. `deliverFromWorkbench(input, outputParentDir)`：工作台第 8 步归档子进程入口，展开标准单题目录 `<task_id>/`（含 `平台填报字段卡.md`、`task_submission.json`、`如何验证成功.md`、`评分细则核对表.xlsx`、`输入材料/`、`输入材料.zip`、`参考结果/`、可选 `原始项目文件/` 及隔离存放的 `质检与难度实测回执/` + `质检与难度实测回执/双模型难度对账单.json`），生成 `<task_id>.zip`，并同步生成零内部评测回执的纯净外部填报包 `<task_id>_网页直交包/` + `<task_id>_网页直交包.zip`，最后调用 `writeStandardDeliveryManifest()` 写出 `delivery-package.json` 与 `交付验收报告_<task_id>.md`。
 *   2. `exportCleanWebSubmissionPackage(assembledTaskDir, taskId, outputParentDir)`：剥离内部 `质检与难度实测回执/`、`task_submission.json`、`validation_report.json` 与 `instruction.md`，导出仅含买方网页填报所需字段卡、评分细则、输入材料（含 `.zip`）、参考结果与可选非空原始项目文件的纯净直交包。
 *   3. CLI 模式：`bun projects/ALE专家出题/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-task-dir <dir>]`。
 * 副作用边界：仅向指定目标目录写入受管文件；严格拒绝符号链接；不伪造未执行的阶段一/阶段二评测记录。
 */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { copyRegularFilesRecursive } from '../../../server/agent';
import { writeStandardDeliveryManifest } from '../../../server/project-cage/delivery-receipt';
import type { CagedMaterialAttachmentInput } from '../../../server/project-cage/deterministic-materials';
import type { DeliveryInput } from '../../../server/publishing/project-delivery';
import {
  ALE_EXPERT_FORBIDDEN_FILENAMES,
  computeSettlementBand,
  sha256Hex,
  type AleExpertSettlementBand,
} from './contracts';
import { parseOfficeTool, type OfficeToolVersion } from './office-tool';
import { assembleAndVerifyAleExpertTaskPackage, buildZipFromDirectory } from './verify-package';

export interface AleExpertStagedBinding {
  task_id: string;
  staged_task_dir: string;
  has_runs: boolean;
  verified_sub_run_keys?: string[];
}


export type AleExpertDeliveryInput = DeliveryInput & {
  office_tool_version?: OfficeToolVersion;
  ale_expert_staged?: AleExpertStagedBinding;
};

async function syncVerifiedEvaluationEvidence(
  taskId: string,
  stagedBinding: AleExpertStagedBinding | undefined,
  targetTaskDir: string,
  expectedOfficeTool?: OfficeToolVersion,
): Promise<{
  hasStage1: boolean;
  stage1Verdict: string | null;
  referenceScore100: number | null;
  stage2Runs: Array<{ sub_run_key: string; model: string; solver_effort: string | null; score_100: number }>;
  meanScore: number | null;
  scoreDelta: number | null;
  settlementBand: AleExpertSettlementBand | null;
  platformSettleable: boolean;
  manualReviewTriggers: string[];
}> {
  const stagedTaskDir = stagedBinding?.staged_task_dir;
  const whitelist =
    stagedBinding?.verified_sub_run_keys !== undefined
      ? new Set(stagedBinding.verified_sub_run_keys)
      : null;

  if (
    !stagedTaskDir ||
    !existsSync(join(stagedTaskDir, 'runs')) ||
    (whitelist !== null && whitelist.size === 0)
  ) {
    return {
      hasStage1: false,
      stage1Verdict: null,
      referenceScore100: null,
      stage2Runs: [],
      meanScore: null,
      scoreDelta: null,
      settlementBand: null,
      platformSettleable: false,
      manualReviewTriggers: [],
    };
  }

  if (expectedOfficeTool !== undefined) {
    const metaPath = join(stagedTaskDir, 'task_submission.json');
    const stagedVersion = existsSync(metaPath) ? JSON.parse(await readFile(metaPath, 'utf8')).office_tool_version : undefined;
    if (parseOfficeTool(stagedVersion) !== expectedOfficeTool) throw new Error('交付冻结工具与 staged 题包的 Office 版本不符');
  }
  const srcRunsDir = join(stagedTaskDir, 'runs');
  const receiptRoot = join(targetTaskDir, '质检与难度实测回执');
  const dstRunsDir = join(receiptRoot, 'runs');
  await mkdir(dstRunsDir, { recursive: true, mode: 0o700 });

  let hasStage1 = false;
  const stage1Reports: Array<{ verdict: string; refScore: number | null; angle?: string }> = [];
  const stage2Runs: Array<{ sub_run_key: string; model: string; solver_effort: string | null; score_100: number }> = [];

  for (const ent of (await readdir(srcRunsDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name, 'en'),
  )) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    if (whitelist !== null && !whitelist.has(ent.name)) continue;

    if (expectedOfficeTool === 'v2') {
      const reports = existsSync(join(srcRunsDir, ent.name, 'stage1_report.json')) ? ['stage1_report.json'] : ['grade_report.json', 'run.json'];
      for (const name of reports) {
        const report = JSON.parse(await readFile(join(srcRunsDir, ent.name, name), 'utf8'));
        if (parseOfficeTool(report.office_tool_version) !== 'v2') throw new Error('归档评测回执未绑定 v2 工具');
      }
    }
    const dstSubRunDir = join(dstRunsDir, ent.name);
    await mkdir(dstSubRunDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(join(srcRunsDir, ent.name), dstSubRunDir);

    const s1Path = join(srcRunsDir, ent.name, 'stage1_report.json');
    if (existsSync(s1Path)) {
      try {
        const s1 = JSON.parse(await readFile(s1Path, 'utf8'));
        hasStage1 = true;
        stage1Reports.push({
          verdict: String(s1.deep_review_verdict ?? ''),
          refScore: typeof s1.reference_score_100 === 'number' ? s1.reference_score_100 : null,
          angle: typeof s1.stage1_angle === 'string' ? s1.stage1_angle : undefined,
        });
      } catch {
        // ignore
      }
    }
    const r2Path = join(srcRunsDir, ent.name, 'run.json');
    if (existsSync(r2Path)) {
      try {
        const r2 = JSON.parse(await readFile(r2Path, 'utf8'));
        if (r2?.role === 'stage2_blind_eval' && typeof r2.score_100 === 'number') {
          stage2Runs.push({
            sub_run_key: String(r2.sub_run_key || ent.name),
            model: String(r2.solver_model || 'unknown'),
            solver_effort: typeof r2.solver_effort === 'string' ? r2.solver_effort : null,
            score_100: r2.score_100,
          });
        }
      } catch {
        // ignore
      }
    }
  }

  const stage1Verdict =
    stage1Reports.length === 0
      ? null
      : stage1Reports.every((r) => r.verdict === 'Accept')
        ? 'Accept'
        : 'Revise';
  const refCheckingReports = stage1Reports.filter(
    (r) => !r.angle || r.angle === 'legacy_combined' || r.angle === 'redteam_contract_dynamics',
  );
  const refPool = (refCheckingReports.length > 0 ? refCheckingReports : stage1Reports)
    .map((r) => r.refScore)
    .filter((v): v is number => v !== null);
  const referenceScore100 = refPool.length > 0 ? Math.min(...refPool) : null;

  const scores = stage2Runs.map((r) => r.score_100);
  const meanScore =
    scores.length > 0 ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : null;
  const scoreDelta =
    scores.length >= 2 ? Number((Math.max(...scores) - Math.min(...scores)).toFixed(2)) : null;
  const settlementBand = scores.length >= 2 && meanScore !== null ? computeSettlementBand(meanScore) : null;
  const platformSettleable =
    hasStage1 &&
    stage1Verdict === 'Accept' &&
    Math.round((referenceScore100 ?? 0) * 10) === 1000 &&
    stage2Runs.length >= 2 &&
    meanScore !== null &&
    meanScore < 80.0 - 1e-6;

  const manualReviewTriggers: string[] = [];
  if (scores.length >= 2 && meanScore !== null) {
    if (meanScore < 60.0) {
      manualReviewTriggers.push('0 ≤ x < 60（命中指南 §4.1 与 §2.6 均分人工复核线）');
    } else if (meanScore < 80.0) {
      manualReviewTriggers.push('60 ≤ x < 80（命中指南 §2.6 人工复核线，未命中 §4.1 <60 线）');
    }
    if (scoreDelta !== null && scoreDelta > 45.0 + 1e-6) {
      manualReviewTriggers.push(`两次实测分差 Δ=${scoreDelta.toFixed(1)} > 45（命中指南 §§2.6/4.1 分差复核线）`);
    }
    if (stage2Runs.some((r) => r.score_100 <= 0)) {
      manualReviewTriggers.push('任意一次得分为 0（命中指南 §§2.6/4.1 零分复核线）');
    }
  }

  const statementObj = {
    schema_version: 'ale_expert.difficulty_statement.v1',
    task_id: taskId,
    platform_settleable: platformSettleable,
    manual_review_triggers: manualReviewTriggers,
    stage1_verdict: stage1Verdict,
    reference_score_100: referenceScore100,
    stage2_runs: stage2Runs,
    mean_score_100: meanScore,
    score_delta: scoreDelta,
    settlement_band: settlementBand,
    section_2_6_manual_review_flag: scores.length >= 2 && meanScore !== null ? meanScore < 80 : null,
    section_4_1_manual_review_flag: scores.length >= 2 && meanScore !== null ? meanScore < 60 : null,
    generated_at: new Date().toISOString(),
  };
  await writeFile(
    join(receiptRoot, '双模型难度对账单.json'),
    `${JSON.stringify(statementObj, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  return {
    hasStage1,
    stage1Verdict,
    referenceScore100,
    stage2Runs,
    meanScore,
    scoreDelta,
    settlementBand,
    platformSettleable,
    manualReviewTriggers,
  };
}

export async function exportCleanWebSubmissionPackage(params: {
  assembledTaskDir: string;
  taskId: string;
  outputParentDir: string;
}): Promise<{
  cleanDir: string;
  cleanZipFilename: string;
  cleanZipPath: string;
  cleanZipBytes: number;
  cleanZipSha256: string;
  entryCount: number;
}> {
  const srcRoot = resolve(params.assembledTaskDir);
  const outParent = resolve(params.outputParentDir);
  const cleanDirName = `${params.taskId}_网页直交包`;
  const cleanDir = join(outParent, cleanDirName);
  await rm(cleanDir, { recursive: true, force: true });
  await mkdir(cleanDir, { recursive: true, mode: 0o700 });

  for (const fn of ['平台填报字段卡.md', '如何验证成功.md', '评分细则核对表.xlsx', '输入材料.zip']) {
    const srcFile = join(srcRoot, fn);
    if (!existsSync(srcFile)) {
      throw new Error(`导出纯净网页直交包缺少必需文件: ${srcFile}`);
    }
    await copyFile(srcFile, join(cleanDir, fn));
  }

  for (const dirName of ['输入材料', '参考结果']) {
    const srcDir = join(srcRoot, dirName);
    if (!existsSync(srcDir)) {
      throw new Error(`导出纯净网页直交包缺少必需目录: ${srcDir}`);
    }
    const dstDir = join(cleanDir, dirName);
    await mkdir(dstDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(srcDir, dstDir);
  }

  const starterSrc = join(srcRoot, '原始项目文件');
  if (existsSync(starterSrc)) {
    const starterEntries = (await readdir(starterSrc)).filter(
      (n) => !ALE_EXPERT_FORBIDDEN_FILENAMES.has(n) && !n.startsWith('.'),
    );
    if (starterEntries.length > 0) {
      const starterDst = join(cleanDir, '原始项目文件');
      await mkdir(starterDst, { recursive: true, mode: 0o700 });
      await copyRegularFilesRecursive(starterSrc, starterDst);
    }
  }

  const cleanZipFilename = `${cleanDirName}.zip`;
  const cleanZipPath = join(outParent, cleanZipFilename);
  const zipRes = await buildZipFromDirectory(cleanDir, cleanZipPath, cleanDirName);

  return {
    cleanDir,
    cleanZipFilename,
    cleanZipPath,
    cleanZipBytes: zipRes.zipBytes,
    cleanZipSha256: zipRes.zipSha256,
    entryCount: zipRes.entryCount,
  };
}

function buildAuditReportMd(params: {
  taskId: string;
  taskName: string;
  domainL1: string;
  domainL2: string;
  rubricCount: number;
  zipFilename: string;
  zipBytes: number;
  zipSha256: string;
  cleanWebZipFilename: string;
  cleanWebZipBytes: number;
  cleanWebZipSha256: string;
  evidence: Awaited<ReturnType<typeof syncVerifiedEvaluationEvidence>>;
}): string {
  const { evidence } = params;
  const lines: string[] = [
    `# ALE 专家出题单题交付验收报告：${params.taskName}（${params.taskId}）`,
    '',
    '## 一、交付包身份与哈希回执',
    `- **任务编号**：\`${params.taskId}\``,
    `- **所属领域**：${params.domainL1}-${params.domainL2}`,
    `- **任务名称**：${params.taskName}`,
    `- **原子二元评分项**：${params.rubricCount} 项（总分 100 分）`,
    `- **标准交付压缩包（含质检回执）**：\`${params.zipFilename}\`（${params.zipBytes} bytes，SHA-256: \`${params.zipSha256}\`）`,
    `- **纯净外部网页直交包（零内部回执）**：\`${params.cleanWebZipFilename}\`（${params.cleanWebZipBytes} bytes，SHA-256: \`${params.cleanWebZipSha256}\`）`,
    '',
    '## 二、三阶段平台仿真验收记录',
    `- **阶段一（红黄牌深度审核 + 参考结果 100/100 校验）**：${
      evidence.hasStage1
        ? `结论 \`${evidence.stage1Verdict}\`，参考结果实测得分 **${evidence.referenceScore100 ?? '未知'}/100**`
        : '未绑定阶段一记录（pilot_skip 或离线构建模式）'
    }`,
  ];

  if (evidence.stage2Runs.length === 1) {
    const run = evidence.stage2Runs[0]!;
    lines.push(`- **阶段二（单模摸底）**：模型 \`${run.model} / ${run.solver_effort ?? '档位未记录'}\`，**${run.score_100} / 100 分**，仅用于内部诊断。`);
  } else if (evidence.stage2Runs.length > 1) {
    lines.push('- **阶段二（双异构模型盲测难度标定）**：');
    for (const r of evidence.stage2Runs) {
      lines.push(`  - \`${r.sub_run_key}\`（模型 \`${r.model}\`）：**${r.score_100} / 100 分**`);
    }
    lines.push(
      `  - 双模型均分 $x$：**${evidence.meanScore} 分**（分差 $\\Delta$：**${evidence.scoreDelta ?? 0} 分**；结算分档：\`${evidence.settlementBand}\`；指南 §2.6 <80 复核线：${
        evidence.meanScore !== null && evidence.meanScore < 80 ? '命中人工复核后通过区间' : '未命中'
      }；指南 §4.1 <60 复核线：${
        evidence.meanScore !== null && evidence.meanScore < 60 ? '命中人工复核区间' : '60–79 分档区间'
      }）`,
    );
  } else {
    lines.push('- **阶段二（双异构模型盲测难度标定）**：未绑定盲测记录');
  }

  lines.push('');
  return lines.join('\n');
}

export async function deliverFromWorkbench(
  input: AleExpertDeliveryInput,
  outputParentDir: string,
): Promise<{
  taskId: string;
  taskDir: string;
  zipPath: string;
  zipBytes: number;
  zipSha256: string;
  cleanWebDir: string;
  cleanWebZipPath: string;
  cleanWebZipBytes: number;
  cleanWebZipSha256: string;
}> {
  const resolvedOut = resolve(outputParentDir);
  await mkdir(resolvedOut, { recursive: true, mode: 0o700 });

  const assembled = await assembleAndVerifyAleExpertTaskPackage({
    draft: input.question,
    officeToolVersion: parseOfficeTool(input.office_tool_version),
    attachments: input.attachments,
    outputParentDir: resolvedOut,
    workflowId: input.workflow_id,
    placeUnderTasksSubdir: false,
  });

  const cleanWeb = await exportCleanWebSubmissionPackage({
    assembledTaskDir: assembled.taskDir,
    taskId: assembled.taskId,
    outputParentDir: resolvedOut,
  });

  const evidence = await syncVerifiedEvaluationEvidence(
    assembled.taskId,
    input.ale_expert_staged,
    assembled.taskDir,
    parseOfficeTool(input.office_tool_version),
  );

  const zipFilename = `${assembled.taskId}.zip`;
  const zipPath = join(resolvedOut, zipFilename);
  const zipInfo = await buildZipFromDirectory(assembled.taskDir, zipPath, assembled.taskId);

  const effectiveTier = evidence.platformSettleable ? 'formal_platform_verified' : 'package_verified_only';

  await writeStandardDeliveryManifest(resolvedOut, {
    workflow_id: input.workflow_id,
    source_digest: input.source_digest,
    question_version: input.question_version,
    rubric_version: input.rubric_version,
    artifact_relative_path: zipFilename,
    filename: zipFilename,
    content_type: 'application/zip',
    download_label: '下载 ALE 专家出题交付包 ZIP',
    effective_tier: effectiveTier,
    metadata: {
      task_id: assembled.taskId,
      domain_l1: assembled.pkg.domain_l1,
      domain_l2_code: assembled.pkg.domain_l2_code,
      domain_l2_name: assembled.pkg.domain_l2_name,
      task_name: assembled.pkg.task_name,
      rubric_count: assembled.pkg.rubric_items.length,
      platform_settleable: evidence.platformSettleable,
      manual_review_triggers: evidence.manualReviewTriggers,
      stage1_verdict: evidence.stage1Verdict,
      reference_score_100: evidence.referenceScore100,
      stage2_scores: evidence.stage2Runs,
      mean_score_100: evidence.meanScore,
      score_delta: evidence.scoreDelta,
      settlement_band: evidence.settlementBand,
      zip_entry_count: zipInfo.entryCount,
      clean_web_zip_filename: cleanWeb.cleanZipFilename,
      clean_web_zip_bytes: cleanWeb.cleanZipBytes,
      clean_web_zip_sha256: cleanWeb.cleanZipSha256,
      clean_web_entry_count: cleanWeb.entryCount,
    },
  });

  const reportMd = buildAuditReportMd({
    taskId: assembled.taskId,
    taskName: assembled.pkg.task_name,
    domainL1: assembled.pkg.domain_l1,
    domainL2: `${assembled.pkg.domain_l2_name}（${assembled.pkg.domain_l2_code}）`,
    rubricCount: assembled.pkg.rubric_items.length,
    zipFilename,
    zipBytes: zipInfo.zipBytes,
    zipSha256: zipInfo.zipSha256,
    cleanWebZipFilename: cleanWeb.cleanZipFilename,
    cleanWebZipBytes: cleanWeb.cleanZipBytes,
    cleanWebZipSha256: cleanWeb.cleanZipSha256,
    evidence,
  });
  await writeFile(join(resolvedOut, `交付验收报告_${assembled.taskId}.md`), reportMd, {
    encoding: 'utf8',
    mode: 0o600,
  });

  return {
    taskId: assembled.taskId,
    taskDir: assembled.taskDir,
    zipPath,
    zipBytes: zipInfo.zipBytes,
    zipSha256: zipInfo.zipSha256,
    cleanWebDir: cleanWeb.cleanDir,
    cleanWebZipPath: cleanWeb.cleanZipPath,
    cleanWebZipBytes: cleanWeb.cleanZipBytes,
    cleanWebZipSha256: cleanWeb.cleanZipSha256,
  };
}

async function loadMaterialsFromLocalDir(materialsDir: string): Promise<CagedMaterialAttachmentInput[]> {
  const absDir = resolve(materialsDir);
  const entries = await readdir(absDir, { withFileTypes: true });
  const origFiles: { name: string; sha256: string; content_base64: string }[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!e.isFile() || ALE_EXPERT_FORBIDDEN_FILENAMES.has(e.name) || e.name.startsWith('.')) continue;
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
    const stagedTaskDir = getOpt('--staged-task-dir');
    if (!draftPath || !materialsDir || !outDir) {
      throw new Error(
        'CLI 用法: bun projects/ALE专家出题/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-task-dir <dir>]',
      );
    }
    const stagedMeta = stagedTaskDir && join(resolve(stagedTaskDir), 'task_submission.json');
    const version = parseOfficeTool(stagedMeta && existsSync(stagedMeta)
      ? JSON.parse(await readFile(stagedMeta, 'utf8')).office_tool_version
      : undefined);
    const rawDraft = JSON.parse(await readFile(resolve(draftPath), 'utf8'));
    const attachments = await loadMaterialsFromLocalDir(materialsDir);
    const assembled = await assembleAndVerifyAleExpertTaskPackage({
      draft: rawDraft,
      officeToolVersion: version,
      attachments,
      outputParentDir: resolve(outDir),
      placeUnderTasksSubdir: false,
    });
    const cleanWeb = await exportCleanWebSubmissionPackage({
      assembledTaskDir: assembled.taskDir,
      taskId: assembled.taskId,
      outputParentDir: resolve(outDir),
    });
    if (stagedTaskDir) {
      await syncVerifiedEvaluationEvidence(
        assembled.taskId,
        { task_id: assembled.taskId, staged_task_dir: resolve(stagedTaskDir), has_runs: true },
        assembled.taskDir,
        version,
      );
    }
    const zipPath = join(resolve(outDir), `${assembled.taskId}.zip`);
    const zipInfo = await buildZipFromDirectory(assembled.taskDir, zipPath, assembled.taskId);
    console.log(JSON.stringify({ ...assembled, zipPath, ...zipInfo, cleanWeb }, null, 2));
    return;
  }

  const parentOutDir = process.env.AI_DISTILL_DELIVERY_PARENT_DIR;
  if (!parentOutDir || !isAbsolute(parentOutDir)) {
    throw new Error('缺少有效绝对路径 AI_DISTILL_DELIVERY_PARENT_DIR 环境变量（命令行执行请传 --from-draft）');
  }
  const rawStdin = await readStdinAll();
  if (!rawStdin.trim()) {
    throw new Error('未收到工作台归档输入 JSON');
  }
  const input = JSON.parse(rawStdin) as AleExpertDeliveryInput;
  await deliverFromWorkbench(input, parentOutDir);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[ale-expert-delivery] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
