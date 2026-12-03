/**
 * 职责：ALE 出题后第 1 道定制步骤（`ale_verify_gate`，`internal` 通道，0 Agent 槽位）：
 *       在专属沙盒展开 `tasks/<task_id>/`、校验冻结输入 SHA-256、执行 Order v2 容器与离线依赖物理就绪检查，并实跑 B01/B02 及变体进程判分验算（委托共用 `server/project-cage/staged-lifecycle.ts` 管理 `staged/` 生命周期与 `.source-digest.json` 签发）。
 * 主要公开入口：`executeAleVerifyGate(ctx)`、`auditAleRubricGateBalance(rubricSpec)`。
 * 边界：严格遵循“代码只校验确定性外壳与物理事实，严禁越界审内容”，纯本地确定性验证，不调用大模型，严禁访问其他项目目录。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IsolatedRunContext, RecordedSubRun, RepairEvaluationJson } from '../../../server/custom-steps/contract';
import {
  extractDelimitedPackageJson,
  runCagedVerifyGateLifecycle,
} from '../../../server/project-cage/staged-lifecycle';
import { materializeAleTaskFromDraft } from '../scripts/delivery';
import { resolveAleInputMaterials } from '../scripts/docx-material';
import { auditOrderV2DeliveryReadiness } from '../scripts/order-v2';

export function auditAleRubricGateBalance(
  rubricSpec: any,
): { passed: boolean; total: number; key_gates: number; key_gate_weight_ratio?: number; warning_or_error: string | null } {
  const criteria = Array.isArray(rubricSpec?.criteria) ? rubricSpec.criteria : [];
  const total = criteria.length;
  const keyGates = criteria.filter((c: any) => c?.is_key_gate === true).length;
  const totalWeight = criteria.reduce((acc: number, c: any) => acc + (Number(c?.weight) > 0 ? Number(c.weight) : 0), 0);
  const keyGateWeight = criteria.reduce(
    (acc: number, c: any) => acc + (c?.is_key_gate === true && Number(c?.weight) > 0 ? Number(c.weight) : 0),
    0,
  );
  const weightRatio = totalWeight > 0 ? keyGateWeight / totalWeight : 0;

  if (total === 0 || totalWeight <= 0) {
    return {
      passed: false,
      total,
      key_gates: keyGates,
      key_gate_weight_ratio: Number(weightRatio.toFixed(4)),
      warning_or_error: 'rubric.json criteria 为空或有效正权重总和为 0',
    };
  }
  return {
    passed: true,
    total,
    key_gates: keyGates,
    key_gate_weight_ratio: Number(weightRatio.toFixed(4)),
    warning_or_error: null,
  };
}

export async function prepareStagedMaterialsForAleDraft(
  draft: Record<string, unknown>,
  attachments: IsolatedRunContext['attachments'],
): Promise<Array<{ name: string; bytes?: Uint8Array; text?: string }>> {
  const directPkg = (draft as any)?.rubric?.[0]?.metadata?.ale_package ?? (draft as any)?.ale_package;
  const parsedPkg = directPkg ?? extractDelimitedPackageJson<any>(draft.answer_approach, 'ALE_PACKAGE_JSON');
  const declaredInputs: Array<{ path?: string; sha256?: string }> = Array.isArray(parsedPkg?.task_card?.inputFiles)
    ? parsedPkg.task_card.inputFiles
    : Array.isArray(parsedPkg?.task_card?.inputs)
      ? parsedPkg.task_card.inputs
      : [];

  return resolveAleInputMaterials(declaredInputs, attachments);
}

export async function executeAleVerifyGate(ctx: IsolatedRunContext): Promise<Record<string, unknown>> {
  const stagedRoot = join(ctx.project_workflow_dir, 'staged');
  return runCagedVerifyGateLifecycle({
    stagedRoot,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    execute: async (targetStagedRoot) => {
      const inputMaterials = await prepareStagedMaterialsForAleDraft(ctx.question_draft, ctx.attachments);
      const materialized = await materializeAleTaskFromDraft({
        draft: ctx.question_draft,
        taskIdFallback: `ALE-${ctx.workflow_id.slice(0, 8).toUpperCase()}`,
        inputMaterials,
        outputParentDir: targetStagedRoot,
        executeDynamic: true,
        signal: ctx.signal,
      });

      const rubricSpec = JSON.parse(await readFile(join(materialized.task_dir, 'tests/rubric.json'), 'utf8'));
      const gateAudit = auditAleRubricGateBalance(rubricSpec);

      const isOrderV2 = existsSync(join(materialized.task_dir, 'task.toml'));
      const deliveryReadiness = isOrderV2
        ? await auditOrderV2DeliveryReadiness(materialized.task_dir)
        : { passed: true, issues: [] as string[] };

      const failedCheckRecords = materialized.summary.records.filter((r) => r.status === 'FAIL');
      if (!gateAudit.passed || !deliveryReadiness.passed || failedCheckRecords.length > 0) {
        const reasons = [
          ...failedCheckRecords.map((r) => `${r.check_id}: ${r.observed}`),
          ...(gateAudit.warning_or_error ? [gateAudit.warning_or_error] : []),
          ...deliveryReadiness.issues,
        ];
        return {
          passed: false,
          failure_reason: reasons.join(' | '),
          task_id: materialized.task_id,
          staged_task_dir: materialized.task_dir,
          gate_balance: gateAudit,
          delivery_readiness: deliveryReadiness,
          records: materialized.summary.records,
        };
      }

      return {
        passed: true,
        task_id: materialized.task_id,
        staged_task_dir: materialized.task_dir,
        package_hash: materialized.summary.package_hash,
        gate_balance: gateAudit,
        delivery_readiness: deliveryReadiness,
        records: materialized.summary.records,
      };
    },
  });
}

export function buildAleVerifyRepairEvaluation(ctx: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  result?: Record<string, unknown> | null;
  error?: string | null;
}): RepairEvaluationJson | null {
  // 保留原始门禁回执供 Agent 归因，不由检查类别推断返修层或生成出题建议。
  void ctx;
  return null;
}
