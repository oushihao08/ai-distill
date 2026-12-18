/**
 * 职责：ALE 专家出题（`ALE专家出题`）出题后第 1 道定制步骤（`ale_expert_package_gate`，`internal` 通道，0 Agent 槽位）：
 *       委托共用 `runCagedVerifyGateLifecycle()` 在 `staged/tasks/<task_id>/` 展开标准单题提交包，确定性校验 13 项平台字段、`>=20` 项 100 分算术和、`输入材料/` 与《输入材料说明.txt》 `1:1` 对齐、`输入材料.zip` 无损解压、跨目录二进制 SHA-256 互斥及 `office_lint.py` 零公式报错。
 * 主要公开入口：`executeAleExpertPackageGate()`、`buildAleExpertPackageGateRepairEvaluation()`。
 * 边界：100% 本地确定性校验，0 模型调用，零启发式内容语义/字数拦截。
 */
import { join } from 'node:path';
import type {
  IsolatedRunContext,
  RecordedSubRun,
  RepairEvaluationJson,
} from '../../../server/custom-steps/contract';
import { runCagedVerifyGateLifecycle } from '../../../server/project-cage/staged-lifecycle';
import { officeToolFromFrozenFiles } from '../scripts/office-tool';
import { assembleAndVerifyAleExpertTaskPackage } from '../scripts/verify-package';

export async function executeAleExpertPackageGate(
  ctx: IsolatedRunContext,
): Promise<Record<string, unknown>> {
  const stagedRoot = join(ctx.project_workflow_dir, 'staged');
  const officeToolVersion = officeToolFromFrozenFiles(ctx.authoring_skill_files);
  return runCagedVerifyGateLifecycle({
    stagedRoot,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    execute: async (targetStagedRoot) => {
      const assembled = await assembleAndVerifyAleExpertTaskPackage({
        draft: ctx.question_draft,
        officeToolVersion,
        attachments: ctx.attachments,
        outputParentDir: targetStagedRoot,
        workflowId: ctx.workflow_id,
        placeUnderTasksSubdir: true,
      });

      return {
        passed: true,
        ...(officeToolVersion === 'v2' ? { office_tool_version: officeToolVersion } : {}),
        task_id: assembled.taskId,
        public_input_digest: assembled.publicInputDigest,
        domain_l1: assembled.pkg.domain_l1,
        domain_l2_code: assembled.pkg.domain_l2_code,
        rubric_count: assembled.pkg.rubric_items.length,
        rubric_total_score: 100,
        staged_task_dir: assembled.taskDir,
        checks: assembled.checks,
      };
    },
  });
}

export function buildAleExpertPackageGateRepairEvaluation(ctx: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  result?: Record<string, unknown> | null;
  error?: string | null;
}): RepairEvaluationJson | null {
  const res = ctx.result ?? ctx.sub_runs[0]?.result ?? null;
  const errText = String(ctx.error ?? ctx.sub_runs[0]?.error ?? '').trim();
  const checks = Array.isArray(res?.checks) ? (res.checks as Array<Record<string, unknown>>) : [];
  const failedChecks = checks.filter((c) => c.status === 'FAIL');

  if (!errText && failedChecks.length === 0) return null;

  return {
    schema_version: 'custom_repair_eval_v1',
    verdict: 'verify_gate_blocked',
    recommended_scope: 'incremental_question_patch',
    failed_criteria_hotspots: failedChecks.map((c) => ({
      criterion_id: String(c.check_id ?? 'CHK_PACKAGE_GATE'),
      fail_rate: 1,
      observed_samples: [c.observed ?? errText],
    })),
    action_items: [
      `修复 ALE专家出题 题包物理/算术外壳报错：${(errText || failedChecks.map((c) => `${c.check_id}:${c.observed}`).join('；')).slice(0, 500)}`,
      '确保 <<<ALE_EXPERT_PACKAGE_JSON>>> 完整包含 13 项必填字段、>=20 项 8 字段评分项且分值精确加总为 100、input_material_manifest 与输入材料 1:1 对齐、参考结果经 office_lint.py 检查零公式错误且包含真实 Excel 公式。',
    ],
    generated_at: new Date().toISOString(),
    updated_by: 'auto_diagnostic',
  };
}
