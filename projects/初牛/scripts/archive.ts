/**
 * 职责：初牛（Chuniu）项目第 8 步归档准备入口：委托共用底座 `server/project-cage/archive-helper.ts` 校验题目冻结来源材料装填 `input.attachments`，并经 `realpath` 校验无符号链接越界后绑定暂存实跑记录目录 `input.chuniu_staged`。
 * 主要公开入口：`readConfig()` 返回 null（不占用 Agent 槽位）；`prepare()` 由 `server/publishing/project-delivery.ts` 动态加载调用。
 * 边界：只读验证后的冻结快照与存储目录内受管路径，严格拒绝符号链接越界，不修改业务数据库，不向交付子进程传递数据库或供应商凭证。
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  loadVerifiedArchiveAttachments,
  resolveVerifiedCagedStagedTaskDir,
} from '../../../server/project-cage/archive-helper';
import type { DeliveryInput, ProjectArchiveContext } from '../../../server/publishing/project-delivery';
import { resolveChuniuTaskIdFromDraft, type ChuniuDeliveryInput } from './delivery';

async function resolveValidatedStagedRunsBinding(
  input: ChuniuDeliveryInput,
  workflowId: string,
  storageRoot: string,
): Promise<void> {
  const { taskId } = resolveChuniuTaskIdFromDraft(input.question, workflowId);
  const resolved = await resolveVerifiedCagedStagedTaskDir({
    projectKey: '初牛',
    projectLabel: '初牛',
    workflowId,
    taskId,
    storageRoot,
    currentSourceDigest: input.source_digest,
    allowDirectStagedTaskSubdir: false,
  });
  if (!resolved) return;

  const hasRuns = await lstat(join(resolved.realStagedTaskDir, 'runs'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);

  input.chuniu_staged = {
    task_id: taskId,
    staged_task_dir: resolved.realStagedTaskDir,
    has_runs: hasRuns,
  };
}

export async function readConfig() {
  return null;
}

export async function prepare(input: DeliveryInput, context: ProjectArchiveContext): Promise<void> {
  input.attachments = await loadVerifiedArchiveAttachments(input, context, {
    projectLabel: '初牛',
    requireExplicitRawPassthroughFlag: true,
  });
  await resolveValidatedStagedRunsBinding(input as ChuniuDeliveryInput, context.workflowId, context.storageRoot);
}
