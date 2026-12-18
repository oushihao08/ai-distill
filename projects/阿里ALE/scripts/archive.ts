/**
 * 职责：ALE 项目第 8 步归档准备入口：委托共用底座 `server/project-cage/archive-helper.ts` 校验题目冻结来源材料（支持共享材料库原文/脱敏及旧目录模式）装填 `input.attachments`，并安全定位当前工作流经 `realpath` 校验无越界的 staged 标定任务目录写入 `input.ale_staged`。
 * 主要公开入口：`readConfig()` 返回 null（不占用 Agent 槽位）；`prepare()` 由 `server/publishing/project-delivery.ts` 动态加载调用。
 * 边界：只读取本题已验证的冻结快照与沙盒内标定产物路径，严格拒绝任何符号链接越界，不修改业务数据库，绝不向交付子进程传递数据库或供应商凭证。
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  loadVerifiedArchiveAttachments,
  resolveVerifiedCagedStagedTaskDir,
} from '../../../server/project-cage/archive-helper';
import type { DeliveryInput, ProjectArchiveContext } from '../../../server/publishing/project-delivery';
import { resolveAleTaskIdFromDraft, type AleDeliveryInput } from './delivery';

async function hasCommittedMetadataSubdirs(dirPath: string): Promise<boolean> {
  const st = await lstat(dirPath).catch(() => null);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const metaStat = await lstat(join(dirPath, entry.name, 'metadata.json')).catch(() => null);
    if (metaStat && metaStat.isFile() && !metaStat.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

async function resolveValidatedStagedTaskBinding(
  input: AleDeliveryInput,
  workflowId: string,
  storageRoot: string,
): Promise<void> {
  const { taskId, alePkg } = resolveAleTaskIdFromDraft(input.question, workflowId);
  const resolved = await resolveVerifiedCagedStagedTaskDir({
    projectKey: 'ALE',
    projectLabel: 'ALE',
    workflowId,
    taskId,
    storageRoot,
    currentSourceDigest: input.source_digest,
    allowDirectStagedTaskSubdir: true,
  });
  if (!resolved) return;

  const { realStagedTaskDir, verifiedSourceDigest } = resolved;
  const hasRuns = await lstat(join(realStagedTaskDir, 'runs'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);
  const hasReview = await lstat(join(realStagedTaskDir, 'review'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);
  const hasTrajectories = await hasCommittedMetadataSubdirs(join(realStagedTaskDir, 'trajectories'));
  const hasControlTrajectories = await lstat(join(realStagedTaskDir, 'control_trajectories'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);
  const hasEvidence = await lstat(join(realStagedTaskDir, 'evidence'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);

  let hasUpdatedGradePy = false;
  const stagedGradePath = join(realStagedTaskDir, 'tests', 'grade.py');
  const gradeExists = await lstat(stagedGradePath)
    .then((s) => s.isFile() && !s.isSymbolicLink())
    .catch(() => false);
  if (gradeExists) {
    const stagedGradeText = new TextDecoder('utf-8', { fatal: true })
      .decode(await readFile(stagedGradePath))
      .replace(/\r\n/g, '\n');
    const draftGradeText = String(alePkg?.grade_py ?? '').replace(/\r\n/g, '\n');
    hasUpdatedGradePy = stagedGradeText !== draftGradeText;
  }

  if (hasRuns || hasReview || hasUpdatedGradePy || hasTrajectories || hasControlTrajectories || hasEvidence) {
    input.ale_staged = {
      task_id: taskId,
      staged_task_dir: realStagedTaskDir,
      source_digest: verifiedSourceDigest,
      has_runs: hasRuns,
      has_review: hasReview,
      has_staged_grade_py: hasUpdatedGradePy,
      has_trajectories: hasTrajectories,
      has_control_trajectories: hasControlTrajectories,
      has_evidence: hasEvidence,
    };
  }
}

export async function readConfig() {
  return null;
}

export async function prepare(input: DeliveryInput, context: ProjectArchiveContext): Promise<void> {
  input.attachments = await loadVerifiedArchiveAttachments(input, context, {
    projectLabel: 'ALE',
    requireExplicitRawPassthroughFlag: false,
  });
  await resolveValidatedStagedTaskBinding(input as AleDeliveryInput, context.workflowId, context.storageRoot);
}
