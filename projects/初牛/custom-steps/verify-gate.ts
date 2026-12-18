/**
 * 职责：初牛（Chuniu）出题后第 1 道定制步骤（`chuniu_harbor_verify_gate`，`internal` 通道，0 Agent 槽位）：
 *       在专属沙盒 `staged/tasks/<task_id>/` 展开 Harbor 单题包并生成同源 `rubrics.xlsx`，校验 rubric 结构，并实跑正确（含排版变形）/部分正确/错误/空输出样本及可选 Oracle（委托共用 `server/project-cage/staged-lifecycle.ts` 管理 `staged/` 生命周期与 `.source-digest.json` 签发）。
 * 主要公开入口：`auditChuniuRubricAndVerifier()`、`executeChuniuVerifyGate()`、`buildChuniuVerifyRepairEvaluation()`。
 * 边界：纯本地确定性验证，0 模型调用，严禁跨项目引用。
 */
import { existsSync } from 'node:fs';
import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IsolatedRunContext, RecordedSubRun, RepairEvaluationJson } from '../../../server/custom-steps/contract';
import { runCagedVerifyGateLifecycle } from '../../../server/project-cage/staged-lifecycle';
import { assembleHarborTaskPackage, extractChuniuPackage } from '../scripts/delivery';

const CHUNIU_JUDGE_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'chuniu_judge.py');

export function auditChuniuRubricAndVerifier(
  verifierRubric: any,
  checksPySource?: string,
  options?: {
    allow_all_binary?: boolean;
    allow_all_critical_caps?: boolean;
    allow_wide_schema?: boolean;
    instruction_text?: string;
  },
): {
  passed: boolean;
  issues: string[];
  total_criteria: number;
  partial_credit_count: number;
  critical_weight_ratio: number;
} {
  const issues: string[] = [];
  const criteria = Array.isArray(verifierRubric?.criteria) ? verifierRubric.criteria : [];
  const total = criteria.length;

  if (total === 0) {
    issues.push('verifier_rubric.json criteria 为空，至少需要 3 条可独立判断的评分项');
    return { passed: false, issues, total_criteria: 0, partial_credit_count: 0, critical_weight_ratio: 0 };
  }

  let partialCount = 0;
  let totalWeight = 0;
  let criticalWeight = 0;

  for (const c of criteria) {
    const wt = Number(c?.weight) > 0 ? Number(c.weight) : 0;
    totalWeight += wt;
    const partialRule = String(c?.partial_credit_rule ?? '').trim();
    const isBinaryOnly =
      !partialRule ||
      /^(?:无|无部分分|不可拆分|二值|binary|none|n\/a)/i.test(partialRule);
    if (!isBinaryOnly) {
      partialCount += 1;
    }
    if (c?.is_critical_constraint === true) {
      criticalWeight += wt;
    }
  }

  const criticalWeightRatio = totalWeight > 0 ? Number((criticalWeight / totalWeight).toFixed(4)) : 0;

  // 按全局最高禁令：不再用代码（正则/计数/比例）审查题面、rubric 或 checks.py 内容；只保留 criteria 非空的结构检查。
  void options;
  void checksPySource;

  return {
    passed: issues.length === 0,
    issues,
    total_criteria: total,
    partial_credit_count: partialCount,
    critical_weight_ratio: criticalWeightRatio,
  };
}

export async function executeChuniuVerifyGate(ctx: IsolatedRunContext): Promise<Record<string, unknown>> {
  const stagedRoot = join(ctx.project_workflow_dir, 'staged');
  return runCagedVerifyGateLifecycle({
    stagedRoot,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    execute: async (targetStagedRoot) => {
      const { chuniuPkg } = extractChuniuPackage(ctx.question_draft);
      const instructionText = String((ctx.question_draft as any)?.question ?? chuniuPkg?.instruction_md ?? '');
      const rubricAudit = auditChuniuRubricAndVerifier(chuniuPkg?.verifier_rubric, chuniuPkg?.checks_py, {
        allow_all_binary: Boolean(ctx.run_config?.allow_all_binary),
        allow_all_critical_caps: Boolean(ctx.run_config?.allow_all_critical_caps),
        allow_wide_schema: Boolean(ctx.run_config?.allow_wide_schema),
        instruction_text: instructionText,
      });

      if (!rubricAudit.passed) {
        throw new Error(rubricAudit.issues.join(' | '));
      }

      const assembled = await assembleHarborTaskPackage({
        draft: ctx.question_draft,
        attachments: ctx.attachments,
        outputParentDir: targetStagedRoot,
        workflowId: ctx.workflow_id,
        executeCalibration: true,
      });

      const validationReport = JSON.parse(await readFile(assembled.reportPath, 'utf8'));
      // L4 任务自动内置装配独立第四模型 Judge（gpt-5.6-sol，支持单向事实封顶防虚高与校准模式透传），无需人工往 staged 塞文件
      if (
        validationReport.tier === 'L4' &&
        ctx.run_config?.disable_auto_judge !== true &&
        existsSync(CHUNIU_JUDGE_SRC) &&
        !existsSync(join(assembled.taskDir, 'tests', 'judge.py'))
      ) {
        const testsDir = join(assembled.taskDir, 'tests');
        await copyFile(CHUNIU_JUDGE_SRC, join(testsDir, 'judge.py'));
        await chmod(join(testsDir, 'judge.py'), 0o755);
        await writeFile(
          join(testsDir, 'judge.toml'),
          ['model = "gpt-5.6-sol"', 'reasoning_effort = "high"', 'deterministic_weight = 0.85', 'judge_weight = 0.15', 'timeout_seconds = 600', ''].join('\n'),
          'utf8',
        );
        await writeFile(
          join(testsDir, 'judge-prompt.md'),
          [
            `# 独立第四模型评分指令（${assembled.taskId} @ ${assembled.taskVersion}）`,
            '',
            '请对照挂载目录中的题面要求（`instruction.md`）、逐条评分规则（`verifier_rubric.json`）、标准参考成品与推导底稿（`reference_ground_truth/`）以及确定性事实核查结果（`deterministic_factual_audit.json`），对候选交付物（`candidate_artifacts/`）逐条进行独立证据评判。',
            '',
            '<scoring_rules>',
            '1. 独立证据核查：逐项核对 `candidate_artifacts/` 的专业论证深度、卷宗证据定位、跨表逻辑一致性与风险应对可行性，在 `score_ratio` 中如实给出你独立评判的定性达成比例（程序侧 `judge.py` 会在汇总时自动结合 `deterministic_factual_audit.json` 执行客观事实上限归并，请勿直接照抄 `factual_score_ratio` 作为你的原始定性分）。',
            '2. 关键风险封顶核对：核对审签结论及放行前置条件是否在关键证据闭合后方予推进；若在权属、债权人保护或偿债核心证据未闭合时给出无条件放行结论，按封顶规则处理。',
            '3. 输出格式：严格按调用方 JSON Schema 输出每条 `criterion_id` 的 `score_ratio`（`0.0`–`1.0`）与具体证据核对依据 `rationale`。',
            '</scoring_rules>',
            '',
          ].join('\n'),
          'utf8',
        );
        const chainedTestSh = [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'export PYTHONDONTWRITEBYTECODE=1',
          'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          'ART_DIR="${HARBOR_ARTIFACTS_DIR:-/workspace}"',
          'LOG_DIR="${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}"',
          'mkdir -p "${LOG_DIR}"',
          'python3 -B "${SCRIPT_DIR}/checks.py" --artifacts-dir "${ART_DIR}" --verifier-log-dir "${LOG_DIR}" ${HARBOR_RUN_ID:+--run-id "${HARBOR_RUN_ID}"}',
          'python3 -B "${SCRIPT_DIR}/judge.py" --artifacts-dir "${ART_DIR}" --verifier-log-dir "${LOG_DIR}" ${HARBOR_RUN_ID:+--run-id "${HARBOR_RUN_ID}"}',
          '',
        ].join('\n');
        await writeFile(join(testsDir, 'test.sh'), chainedTestSh, 'utf8');
        await chmod(join(testsDir, 'test.sh'), 0o755);

        const vmPath = join(testsDir, 'verifier_manifest.json');
        if (existsSync(vmPath)) {
          const vmObj = JSON.parse(await readFile(vmPath, 'utf8'));
          vmObj.verifier_version = assembled.taskVersion;
          vmObj.judge_enabled = true;
          vmObj.judge_script = 'tests/judge.py';
          vmObj.judge_config = 'tests/judge.toml';
          vmObj.judge_prompt = 'tests/judge-prompt.md';
          vmObj.judge_model = 'gpt-5.6-sol';
          vmObj.judge_weights = { deterministic: 0.85, judge: 0.15 };
          if (vmObj.aggregation_rule && typeof vmObj.aggregation_rule === 'object') {
            vmObj.aggregation_rule = {
              ...vmObj.aggregation_rule,
              formula: 'min(det_score, 0.85 * det_score + 0.15 * factual_capped_judge_score)',
              outputs: {
                ...(vmObj.aggregation_rule.outputs ?? {}),
                judge_report_json: '/logs/verifier/judge_report.json',
                judge_session_jsonl: '/logs/verifier/judge_session.jsonl',
              },
            };
          }
          await writeFile(vmPath, `${JSON.stringify(vmObj, null, 2)}\n`, 'utf8');
        }

        const taskTomlPath = join(assembled.taskDir, 'task.toml');
        if (existsSync(taskTomlPath)) {
          const rawToml = await readFile(taskTomlPath, 'utf8');
          const patchedToml = rawToml.replace(
            /(\[verifier\][\s\S]*?timeout_sec\s*=\s*)([0-9.]+)/,
            (_m: string, prefix: string, valStr: string) => {
              const cur = Number(valStr);
              return Number.isFinite(cur) && cur < 600 ? `${prefix}600.0` : `${prefix}${valStr}`;
            },
          );
          if (patchedToml !== rawToml) {
            await writeFile(taskTomlPath, patchedToml, 'utf8');
          }
        }
      }

      return {
        passed: true,
        task_id: assembled.taskId,
        tier: validationReport.tier,
        staged_task_dir: assembled.taskDir,
        rubric_audit: rubricAudit,
        checks: validationReport.checks,
      };
    },
  });
}

export function buildChuniuVerifyRepairEvaluation(ctx: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  result?: Record<string, unknown> | null;
  error?: string | null;
}): RepairEvaluationJson | null {
  const res = ctx.result ?? ctx.sub_runs[0]?.result ?? null;
  const errText = String(ctx.error ?? ctx.sub_runs[0]?.error ?? '').trim();
  const checks = Array.isArray(res?.checks) ? (res.checks as Array<Record<string, unknown>>) : [];
  const failedChecks = checks.filter((c) => c.status === 'FAIL' || c.status === 'ERROR');

  if (!errText && !failedChecks.length) return null;

  const hotspots = failedChecks.map((c) => ({
    criterion_id: String(c.check_id ?? 'CHK_VERIFY'),
    fail_rate: 1,
    observed_samples: [c.observed ?? errText ?? '未通过'],
  }));

  const isPromptIssue = errText.includes('instruction.md');

  const isGraderOnlyIssue =
    !isPromptIssue &&
    (errText.includes('CHK-04-CALIBRATION') ||
      errText.includes('S01_md_format_perturbation') ||
      errText.includes('reward.txt') ||
      errText.includes('checks.py') ||
      errText.includes('评分器'));

  return {
    schema_version: 'custom_repair_eval_v1',
    verdict: isGraderOnlyIssue ? 'needs_grader_patch' : 'verify_gate_blocked',
    recommended_scope: isGraderOnlyIssue ? 'grader_only_regrade' : 'incremental_question_patch',
    failed_criteria_hotspots: hotspots,
    action_items: [
      `修复 Harbor 四类样本与结构门禁报错：${(errText || failedChecks.map((c) => `${c.check_id}:${c.observed}`).join('；')).slice(0, 500)}`,
      '确保 task.toml 顶层 artifacts、instruction.md、reference_files 与 checks.py 四处路径完全一致，且 S01>=0.90（含 S01_md_format_perturbation）、0.20<S02<0.85、S03<=0.20、S04==0.0。',
    ],
    generated_at: new Date().toISOString(),
    updated_by: 'auto_diagnostic',
  };
}
