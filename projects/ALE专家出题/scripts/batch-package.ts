/**
 * 职责：ALE 专家出题（`ALE专家出题`）整批（`<=5` 题）交付打包与批次红线审计器（`scripts/batch-package.ts`）。
 * 主要公开入口：
 *   1. `buildAleExpertBatchPackage()`：接收 `1..5` 个已展开的单题目录，强制执行官方 §1.2 / §2.1 / §3 红牌第 3–7 条与 §4.3 批次物理/算术门禁：
 *      - 单批题目数 `1 <= N <= 5`（§1.2 / §2.1 / §3 红牌第 4 条）；
 *      - 全批属于同一一级领域（`domain_l1` 完全一致，§3 红牌第 3 条）；
 *      - 同批各题 `domain_l2_code` 与 `task_name` 互不重复（对标 §3 红牌第 5 条最严口径，除非显式传 `allowDuplicateL2: true`）；
 *      - 每题默认必须通过阶段一（`Accept` + 参考结果 `100/100`）与阶段二异构双模型盲测（`>=2` 路、`S_i > 0`、`Δ <= 45`、默认本地高档内控 `x < 60`，官方极限 `x < 80`）（除非显式传 `allowUnverified: true` 或 `allowManualReviewAnomalies: true`）；
 *      - 跨题输入材料文件 SHA-256 重合率 `< 50%`，跨题参考结果文件 SHA-256 重合数 `=== 0`；
 *      - 同源分组（若声明 `source_group`）频次 `<= 2`（§3 红牌第 7 条正文最严口径）；
 *      生成 `专家批次总览表.xlsx`、`manifest.json`、`checksums.sha256` 及 `ale_expert_batch_<batch_id>.zip`。
 *   2. CLI 模式：
 *      - `bun projects/ALE专家出题/scripts/batch-package.ts --project <PROJECT_UUID> [--batch-id <ID>] --out <OUT_DIR> [--allow-stage1-yellow-waiver] [--allow-unverified] [--allow-duplicate-l2]`
 *      - `bun projects/ALE专家出题/scripts/batch-package.ts --task-dirs <dir1,dir2,...> [--batch-id <ID>] --out <OUT_DIR> [--allow-stage1-yellow-waiver] [--allow-unverified] [--allow-duplicate-l2]`
 * 副作用边界：目标输出目录已存在非空内容时拒绝覆盖；不直连数据库，通过本机 HTTP API 查询已归档题目交付目录。
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyRegularFilesRecursive } from '../../../server/agent';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import {
  ALE_EXPERT_FORBIDDEN_FILENAMES,
  computeSettlementBand,
  resolveCanonicalDomainL1,
  sha256Hex,
} from './contracts';
import { buildZipFromDirectory } from './verify-package';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, '../../..');

export interface AleExpertBatchTaskEntry {
  taskDir: string;
  workflowId?: string;
  sourceGroup?: string;
}

export interface AleExpertBatchPackageResult {
  batch_id: string;
  domain_l1: string;
  task_count: number;
  output_dir: string;
  zip_path: string;
  zip_bytes: number;
  zip_sha256: string;
  tasks: Array<{
    task_id: string;
    task_name: string;
    domain_l2_code: string;
    domain_l2_name: string;
    rubric_count: number;
    stage1_verdict: string | null;
    reference_score_100: number | null;
    stage2_mean_score: number | null;
    stage2_delta: number | null;
    settlement_band: string | null;
  }>;
}

async function collectAllFilesWithSha(
  rootDir: string,
  excludeRel = new Set<string>(),
): Promise<Array<{ path: string; bytes: number; sha256: string }>> {
  const out: Array<{ path: string; bytes: number; sha256: string }> = [];
  const walk = async (cur: string): Promise<void> => {
    for (const ent of await readdir(cur, { withFileTypes: true })) {
      if (ALE_EXPERT_FORBIDDEN_FILENAMES.has(ent.name) || ent.name.startsWith('._')) continue;
      const abs = join(cur, ent.name);
      const rel = relative(rootDir, abs).split('\\').join('/');
      if (excludeRel.has(rel)) continue;
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`批次交付目录内禁止包含符号链接: ${rel}`);
      }
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        const buf = new Uint8Array(await readFile(abs));
        out.push({ path: rel, bytes: buf.byteLength, sha256: sha256Hex(buf) });
      }
    }
  };
  await walk(rootDir);
  return out.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

export async function buildAleExpertBatchPackage(params: {
  batchId: string;
  outputDir: string;
  tasks: ReadonlyArray<AleExpertBatchTaskEntry>;
  allowUnverified?: boolean;
  allowStage1YellowWaiver?: boolean;
  allowDuplicateL2?: boolean;
  allowManualReviewAnomalies?: boolean;
  maxMeanScore?: number;
  maxDelta?: number;
}): Promise<AleExpertBatchPackageResult> {
  const { tasks } = params;
  if (tasks.length < 1 || tasks.length > 5) {
    throw new Error(
      `ALE专家出题单批提交数量必须为 1–5 题（当前传入 ${tasks.length} 题，违反指南 §1.2 / §2.1 / §3 红牌第 4 条上限）`,
    );
  }

  const outDir = resolve(params.outputDir);
  if (existsSync(outDir)) {
    const existing = await readdir(outDir);
    if (existing.length > 0) {
      throw new Error(`目标批次输出目录已存在且非空，拒绝覆盖: ${outDir}`);
    }
  }

  const maxMean = Math.min(80.0, Math.max(1.0, params.maxMeanScore ?? 60.0));
  const maxDelta = params.maxDelta ?? 45.0;

  const parsedTasks: Array<{
    entry: AleExpertBatchTaskEntry;
    submission: any;
    canonicalL1: string;
    inputShaSet: Set<string>;
    refShaSet: Set<string>;
    stage1Verdict: string | null;
    refScore100: number | null;
    stage2Scores: Array<{ model: string; score: number }>;
  }> = [];

  const seenTaskIds = new Set<string>();
  const seenTaskNames = new Set<string>();
  const seenL2Codes = new Set<string>();
  const sourceGroupCounts = new Map<string, number>();

  for (const entry of tasks) {
    const absTaskDir = resolve(entry.taskDir);
    const taskSubPath = join(absTaskDir, 'task_submission.json');
    if (!existsSync(taskSubPath)) {
      throw new Error(`单题目录缺少 task_submission.json: ${entry.taskDir}`);
    }
    const submission = JSON.parse(await readFile(taskSubPath, 'utf8'));
    const taskId = String(submission.task_id || '').trim();
    if (!taskId) throw new Error(`task_submission.json 缺少 task_id: ${entry.taskDir}`);
    if (seenTaskIds.has(taskId)) {
      throw new Error(`批次内存在重复 task_id: ${taskId}`);
    }
    seenTaskIds.add(taskId);

    const taskName = String(submission.task_name || '').trim();
    if (taskName) {
      if (seenTaskNames.has(taskName)) {
        throw new Error(`批次内存在重复任务名称（task_name）: ${taskName}`);
      }
      seenTaskNames.add(taskName);
    }

    const l2Code = String(submission.domain_l2_code || '').trim();
    if (!params.allowDuplicateL2 && l2Code) {
      if (seenL2Codes.has(l2Code)) {
        throw new Error(
          `批次内存在重复二级子方向编号 ${l2Code}（违反指南 §3 红牌第 5 条同类任务上限 1 题最严口径；确需豁免请传 --allow-duplicate-l2）`,
        );
      }
      seenL2Codes.add(l2Code);
    }

    if (entry.sourceGroup?.trim()) {
      const sg = entry.sourceGroup.trim();
      const nextCount = (sourceGroupCounts.get(sg) ?? 0) + 1;
      if (nextCount > 2) {
        throw new Error(`同源材料分组「${sg}」在单批中出现 ${nextCount} 次，违反指南 §3 红牌第 7 条（上限 2 题）`);
      }
      sourceGroupCounts.set(sg, nextCount);
    }

    const canonicalL1 =
      resolveCanonicalDomainL1(submission.domain_l1) || String(submission.domain_l1 || '').trim();

    const inputShaSet = new Set<string>(
      Array.isArray(submission.input_files) ? submission.input_files.map((f: any) => String(f.sha256)) : [],
    );
    const refShaSet = new Set<string>(
      Array.isArray(submission.reference_files) ? submission.reference_files.map((f: any) => String(f.sha256)) : [],
    );

    let stage1Verdict: string | null = null;
    let refScore100: number | null = null;
    let redCardCount = 0;
    const stage2Scores: Array<{ model: string; score: number }> = [];

    const diffStmtPath = join(absTaskDir, '质检与难度实测回执', '双模型难度对账单.json');
    if (existsSync(diffStmtPath)) {
      try {
        const stmt = JSON.parse(await readFile(diffStmtPath, 'utf8'));
        stage1Verdict = typeof stmt.stage1_verdict === 'string' ? stmt.stage1_verdict : null;
        refScore100 = typeof stmt.reference_score_100 === 'number' ? stmt.reference_score_100 : null;
        if (Array.isArray(stmt.stage2_runs)) {
          for (const r of stmt.stage2_runs) {
            if (typeof r?.score_100 === 'number') {
              stage2Scores.push({ model: String(r.model || r.sub_run_key || 'unknown'), score: r.score_100 });
            }
          }
        }
      } catch {
        // fallback to scanning runs directory
      }
    }

    const candidateRunsDirs = [
      join(absTaskDir, '质检与难度实测回执', 'runs'),
      join(absTaskDir, '本地质检存证', 'runs'),
      join(absTaskDir, 'runs'),
    ];
    const runsRoot = candidateRunsDirs.find((d) => existsSync(d)) ?? null;
    if (runsRoot) {
      const stage1Reports: Array<{ verdict: string; refScore: number | null; angle?: string }> = [];
      for (const d of (await readdir(runsRoot, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      )) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const s1p = join(runsRoot, d.name, 'stage1_report.json');
        if (existsSync(s1p)) {
          try {
            const s1 = JSON.parse(await readFile(s1p, 'utf8'));
            stage1Reports.push({
              verdict: String(s1.deep_review_verdict ?? ''),
              refScore: typeof s1.reference_score_100 === 'number' ? s1.reference_score_100 : null,
              angle: typeof s1.stage1_angle === 'string' ? s1.stage1_angle : undefined,
            });
            if (Array.isArray(s1.red_card_hits)) {
              redCardCount += s1.red_card_hits.length;
            }
          } catch {
            // ignore
          }
        }
        if (stage2Scores.length === 0) {
          const r2p = join(runsRoot, d.name, 'run.json');
          if (existsSync(r2p)) {
            try {
              const r2 = JSON.parse(await readFile(r2p, 'utf8'));
              if (r2?.role === 'stage2_blind_eval' && typeof r2.score_100 === 'number') {
                stage2Scores.push({ model: String(r2.solver_model || d.name), score: r2.score_100 });
              }
            } catch {
              // ignore
            }
          }
        }
      }
      if (stage1Verdict === null && stage1Reports.length > 0) {
        stage1Verdict = stage1Reports.every((r) => r.verdict === 'Accept') ? 'Accept' : 'Revise';
        const refChecking = stage1Reports.filter(
          (r) => !r.angle || r.angle === 'legacy_combined' || r.angle === 'redteam_contract_dynamics',
        );
        const refVals = (refChecking.length > 0 ? refChecking : stage1Reports)
          .map((r) => r.refScore)
          .filter((v): v is number => v !== null);
        refScore100 = refVals.length > 0 ? Math.min(...refVals) : null;
      }
    }

    if (!params.allowUnverified) {
      const stage1Missing = stage1Verdict === null;
      const stage1PassedStrict = stage1Verdict === 'Accept' && Math.round((refScore100 ?? 0) * 10) === 1000 && redCardCount === 0;
      const stage1YellowWaived = params.allowStage1YellowWaiver === true && !stage1Missing && redCardCount === 0;
      if (stage1Missing || (!stage1PassedStrict && !stage1YellowWaived)) {
        throw new Error(
          `题目 ${taskId} 未通过阶段一深审与参考结果 100 分核验（verdict=${stage1Verdict ?? '缺失'}, red=${redCardCount}, ref=${refScore100 ?? '缺失'}；仅调试打包请传 --allow-unverified）`,
        );
      }
      if (stage2Scores.length < 2) {
        throw new Error(
          `题目 ${taskId} 阶段二异构双模型盲测记录不足 2 路（当前 ${stage2Scores.length} 路；仅调试打包请传 --allow-unverified）`,
        );
      }
      if (!params.allowManualReviewAnomalies && stage2Scores.some((s) => s.score <= 0)) {
        throw new Error(`题目 ${taskId} 存在阶段二盲测 0 分记录，默认拦截（经核实确无缺陷可传 --allow-manual-review-anomalies）`);
      }
      const vals = stage2Scores.map((s) => s.score);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const delta = Math.max(...vals) - Math.min(...vals);
      if (!params.allowManualReviewAnomalies && delta > maxDelta + 1e-6) {
        throw new Error(`题目 ${taskId} 阶段二双模型分差 ${delta.toFixed(1)} > ${maxDelta}，默认拦截（经核实确无缺陷可传 --allow-manual-review-anomalies）`);
      }
      if (mean >= 80.0 - 1e-6) {
        throw new Error(`题目 ${taskId} 阶段二双模型均分 ${mean.toFixed(2)} >= 80 分（触碰官方不结算死线），严禁打入正式批次包`);
      }
      if (mean >= maxMean - 1e-6) {
        throw new Error(`题目 ${taskId} 阶段二双模型均分 ${mean.toFixed(2)} >= 本地安全上限 ${maxMean} 分，禁止打入正式批次包`);
      }
    }

    parsedTasks.push({
      entry,
      submission,
      canonicalL1,
      inputShaSet,
      refShaSet,
      stage1Verdict,
      refScore100,
      stage2Scores,
    });
  }

  // 核查同一一级领域
  const domainsL1 = [...new Set(parsedTasks.map((t) => t.canonicalL1))];
  if (domainsL1.length !== 1 || !domainsL1[0]) {
    throw new Error(`单批提交必须属于同一一级领域（当前检测到: [${domainsL1.join(', ')}]）`);
  }
  const batchDomainL1 = domainsL1[0]!;

  // 核查两两输入材料 SHA-256 重合率 < 50% 及参考结果 SHA-256 零重合
  for (let i = 0; i < parsedTasks.length; i++) {
    for (let j = i + 1; j < parsedTasks.length; j++) {
      const ti = parsedTasks[i]!;
      const tj = parsedTasks[j]!;
      let sharedInputs = 0;
      for (const sha of ti.inputShaSet) {
        if (tj.inputShaSet.has(sha)) sharedInputs += 1;
      }
      const minInputCount = Math.min(ti.inputShaSet.size, tj.inputShaSet.size);
      const overlapRatio = minInputCount > 0 ? sharedInputs / minInputCount : 0;
      if (overlapRatio >= 0.5) {
        throw new Error(
          `题目 ${ti.submission.task_id} 与 ${tj.submission.task_id} 输入材料 SHA-256 重合率为 ${(overlapRatio * 100).toFixed(1)}%（>= 50%），违反跨题独立性红线`,
        );
      }

      for (const rSha of ti.refShaSet) {
        if (tj.refShaSet.has(rSha)) {
          throw new Error(
            `题目 ${ti.submission.task_id} 与 ${tj.submission.task_id} 存在完全相同的参考结果二进制文件（SHA-256: ${rSha}）`,
          );
        }
      }
    }
  }

  const safeBatchId = params.batchId.replace(/[^A-Za-z0-9._-]+/g, '_');
  const batchStagingDir = join(outDir, `ale_expert_batch_${safeBatchId}`);
  const tasksOutRoot = join(batchStagingDir, 'tasks');
  await mkdir(tasksOutRoot, { recursive: true, mode: 0o700 });

  const summaryRows: AleExpertBatchPackageResult['tasks'] = [];
  for (const pt of parsedTasks) {
    const tid = String(pt.submission.task_id);
    const dstTaskDir = join(tasksOutRoot, tid);
    await mkdir(dstTaskDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(resolve(pt.entry.taskDir), dstTaskDir);

    const scores = pt.stage2Scores.map((s) => s.score);
    const mean = scores.length > 0 ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : null;
    const delta = scores.length >= 2 ? Number((Math.max(...scores) - Math.min(...scores)).toFixed(2)) : null;
    const band = mean !== null ? computeSettlementBand(mean) : null;
    summaryRows.push({
      task_id: tid,
      task_name: String(pt.submission.task_name || ''),
      domain_l2_code: String(pt.submission.domain_l2_code || ''),
      domain_l2_name: String(pt.submission.domain_l2_name || ''),
      rubric_count: Number(pt.submission.rubric_count ?? 0),
      stage1_verdict: pt.stage1Verdict,
      reference_score_100: pt.refScore100,
      stage2_mean_score: mean,
      stage2_delta: delta,
      settlement_band: band,
    });
  }

  const overviewSheet: WorkbookSheet = {
    name: '专家批次总览',
    columns: [
      '序号',
      '任务编号',
      '一级领域',
      '二级方向代码',
      '二级方向名称',
      '任务名称',
      '评分项数',
      '阶段一审核结论',
      '参考结果得分',
      '阶段二双模型均分',
      '阶段二分差',
      '结算分档',
      '指南§2.6复核标记(<80)',
      '指南§4.1复核标记(<60)',
    ],
    rows: summaryRows.map((r, idx) => ({
      序号: idx + 1,
      任务编号: r.task_id,
      一级领域: batchDomainL1,
      二级方向代码: r.domain_l2_code,
      二级方向名称: r.domain_l2_name,
      任务名称: r.task_name,
      评分项数: r.rubric_count,
      阶段一审核结论: r.stage1_verdict ?? '未执行',
      参考结果得分: r.reference_score_100 ?? '',
      阶段二双模型均分: r.stage2_mean_score ?? '',
      阶段二分差: r.stage2_delta ?? '',
      结算分档: r.settlement_band ?? '未知',
      '指南§2.6复核标记(<80)':
        r.stage2_mean_score === null ? '未知' : r.stage2_mean_score < 80 ? '人工复核后通过' : '超上限不结算',
      '指南§4.1复核标记(<60)':
        r.stage2_mean_score === null
          ? '未知'
          : r.stage2_mean_score < 60
            ? '触发人工复核'
            : r.stage2_mean_score < 80
              ? '60-79分档'
              : '超上限不结算',
    })),
  };
  await writeFile(join(batchStagingDir, '专家批次总览表.xlsx'), buildXlsx([overviewSheet]), { mode: 0o600 });

  const preManifestFiles = await collectAllFilesWithSha(
    batchStagingDir,
    new Set(['manifest.json', 'checksums.sha256']),
  );

  const manifestObj = {
    schema_version: 'ale_expert.batch_manifest.v1',
    batch_id: safeBatchId,
    domain_l1: batchDomainL1,
    task_count: summaryRows.length,
    tasks: summaryRows,
    file_count: preManifestFiles.length,
    files: preManifestFiles,
    generated_at: new Date().toISOString(),
  };
  await writeFile(join(batchStagingDir, 'manifest.json'), `${JSON.stringify(manifestObj, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const allFilesForSums = await collectAllFilesWithSha(batchStagingDir, new Set(['checksums.sha256']));
  const checksumLines = allFilesForSums.map((f) => `${f.sha256}  ${f.path}`).join('\n');
  await writeFile(join(batchStagingDir, 'checksums.sha256'), `${checksumLines}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const zipFilename = `ale_expert_batch_${safeBatchId}.zip`;
  const zipPath = join(outDir, zipFilename);
  const zipRes = await buildZipFromDirectory(batchStagingDir, zipPath, `ale_expert_batch_${safeBatchId}`);

  return {
    batch_id: safeBatchId,
    domain_l1: batchDomainL1,
    task_count: summaryRows.length,
    output_dir: batchStagingDir,
    zip_path: zipPath,
    zip_bytes: zipRes.zipBytes,
    zip_sha256: zipRes.zipSha256,
    tasks: summaryRows,
  };
}

async function resolveProjectArchivedTasksViaApi(
  apiUrl: string,
  projectId: string,
): Promise<AleExpertBatchTaskEntry[]> {
  const base = apiUrl.replace(/\/+$/, '');
  const qRes = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/questions?page=1&limit=200`);
  if (!qRes.ok) {
    throw new Error(`查询项目题目列表失败 (HTTP ${qRes.status})`);
  }
  const qData = (await qRes.json()) as Record<string, any>;
  const rows: any[] = Array.isArray(qData.workflows) ? qData.workflows : Array.isArray(qData.items) ? qData.items : [];
  const archivedRows = rows.filter((r) => r?.publication_status === 'succeeded');
  if (archivedRows.length === 0) {
    throw new Error(`项目 ${projectId} 下暂无已完成第 8 步归档的题目`);
  }

  const assetRoot = await realpath(resolve(REPO_ROOT, 'assets', 'out'));
  const entries: AleExpertBatchTaskEntry[] = [];

  for (const row of archivedRows) {
    const wfId = String(row.id);
    const metaRes = await fetch(`${base}/api/workflows/${encodeURIComponent(wfId)}/delivery-package/meta`);
    if (!metaRes.ok) {
      throw new Error(`查询题目 ${wfId} 交付包元数据失败 (HTTP ${metaRes.status})`);
    }
    const meta = (await metaRes.json()) as Record<string, any>;
    const archiveRel = typeof meta.archive_path === 'string' ? meta.archive_path : '';
    const taskId = typeof meta.metadata?.task_id === 'string' ? meta.metadata.task_id : '';
    if (!archiveRel || !taskId) {
      throw new Error(`题目 ${wfId} 缺少有效 archive_path 或 metadata.task_id`);
    }
    const taskDir = join(assetRoot, archiveRel, taskId);
    if (!existsSync(join(taskDir, 'task_submission.json'))) {
      throw new Error(`归档单题目录不存在或缺少 task_submission.json: ${taskDir}`);
    }
    entries.push({
      taskDir,
      workflowId: wfId,
    });
  }
  return entries;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const projectId = getOpt('--project');
  const taskDirsCsv = getOpt('--task-dirs');
  const outDir = getOpt('--out');
  const allowUnverified = args.includes('--allow-unverified');
  const allowStage1YellowWaiver = args.includes('--allow-stage1-yellow-waiver');
  const allowDuplicateL2 = args.includes('--allow-duplicate-l2');
  const allowManualReviewAnomalies = args.includes('--allow-manual-review-anomalies');
  const maxMeanOpt = getOpt('--max-mean-score');
  const maxMeanScore = maxMeanOpt !== undefined ? Number(maxMeanOpt) : undefined;
  const apiUrl = getOpt('--api-url') || process.env.AI_DISTILL_API_URL || 'http://127.0.0.1:3700';
  const batchId =
    getOpt('--batch-id') ||
    (projectId ? projectId.slice(0, 8) : basename(resolve(outDir || 'batch')));

  if (!outDir || (!projectId && !taskDirsCsv)) {
    throw new Error(
      '用法: bun projects/ALE专家出题/scripts/batch-package.ts (--project <UUID> | --task-dirs <dir1,dir2,...>) [--batch-id <ID>] --out <OUT_DIR> [--max-mean-score <N>] [--allow-stage1-yellow-waiver] [--allow-manual-review-anomalies] [--allow-unverified] [--allow-duplicate-l2]',
    );
  }

  const taskEntries: AleExpertBatchTaskEntry[] = taskDirsCsv
    ? taskDirsCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((d) => ({ taskDir: resolve(d) }))
    : await resolveProjectArchivedTasksViaApi(apiUrl, projectId!);

  const result = await buildAleExpertBatchPackage({
    batchId,
    outputDir: resolve(outDir),
    tasks: taskEntries,
    allowUnverified,
    allowStage1YellowWaiver,
    allowDuplicateL2,
    allowManualReviewAnomalies,
    ...(maxMeanScore !== undefined && Number.isFinite(maxMeanScore) ? { maxMeanScore } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[ale-expert-batch-package] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
