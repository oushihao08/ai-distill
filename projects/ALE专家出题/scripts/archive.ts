/**
 * 职责：ALE 专家出题（`ALE专家出题`）第 8 步归档准备入口（`scripts/archive.ts`）：
 *       委托共用底座 `server/project-cage/archive-helper.ts` 校验题目冻结来源材料装填 `input.attachments`，经 `realpath` 与零符号链接审计后绑定当前版本已通过的 `staged/tasks/<task_id>` 评测存证目录，并从 `ai_distill.custom_step_runs` 提取当前 `source_digest` 下最新有效 `verified_sub_run_keys` 白名单以隔离历史试跑目录。
 * 主要公开入口：`readConfig()` 返回 `null`（不额外占 Agent 槽位）；`prepare()` 由 `server/publishing/project-delivery.ts` 动态加载调用。
 * 边界：只读验证冻结快照、数据库当前版本评测键与存储根内受管目录，严禁符号链接越界，不写数据库，不向交付子进程传递任何凭证。
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import {
  loadVerifiedArchiveAttachments,
  resolveVerifiedCagedStagedTaskDir,
} from '../../../server/project-cage/archive-helper';
import type { DeliveryInput, ProjectArchiveContext } from '../../../server/publishing/project-delivery';
import { ALE_EXPERT_PROJECT_KEY, resolveAleExpertTaskIdFromDraft } from './contracts';
import { officeToolFromFrozenFiles } from './office-tool';
import type { AleExpertDeliveryInput } from './delivery';

async function loadVerifiedPlatformEvalSubRunKeys(
  pool: Pick<Pool, 'query'> | undefined,
  workflowId: string,
  sourceDigest: string,
): Promise<string[] | undefined> {
  if (!pool || !sourceDigest) return undefined;
  try {
    const res = await pool.query<{ sub_run_key: string; status: string }>(
      `SELECT DISTINCT ON (sub_run_key) sub_run_key, status
       FROM ai_distill.custom_step_runs
       WHERE workflow_id = $1 AND source_digest = $2 AND step_key = 'ale_expert_platform_eval'
       ORDER BY sub_run_key, started_at DESC NULLS LAST, id DESC`,
      [workflowId, sourceDigest],
    );
    return res.rows
      .filter((r) => r.status === 'succeeded' && typeof r.sub_run_key === 'string' && r.sub_run_key.trim().length > 0)
      .map((r) => r.sub_run_key.trim())
      .sort((a, b) => a.localeCompare(b, 'en'));
  } catch {
    return undefined;
  }
}

async function resolveValidatedStagedBinding(
  input: AleExpertDeliveryInput,
  context: ProjectArchiveContext,
): Promise<void> {
  const { taskId } = resolveAleExpertTaskIdFromDraft(input.question, context.workflowId);
  const resolved = await resolveVerifiedCagedStagedTaskDir({
    projectKey: ALE_EXPERT_PROJECT_KEY,
    projectLabel: ALE_EXPERT_PROJECT_KEY,
    workflowId: context.workflowId,
    taskId,
    storageRoot: context.storageRoot,
    currentSourceDigest: input.source_digest,
    allowDirectStagedTaskSubdir: false,
  });
  if (!resolved) return;

  const hasRuns = await lstat(join(resolved.realStagedTaskDir, 'runs'))
    .then((s) => s.isDirectory() && !s.isSymbolicLink())
    .catch(() => false);

  const verifiedSubRunKeys = hasRuns
    ? await loadVerifiedPlatformEvalSubRunKeys(context.pool, context.workflowId, input.source_digest)
    : undefined;

  input.ale_expert_staged = {
    task_id: taskId,
    staged_task_dir: resolved.realStagedTaskDir,
    has_runs: hasRuns,
    ...(verifiedSubRunKeys !== undefined ? { verified_sub_run_keys: verifiedSubRunKeys } : {}),
  };
}

export async function readConfig() {
  return null;
}


export async function prepare(input: DeliveryInput, context: ProjectArchiveContext): Promise<void> {
  (input as AleExpertDeliveryInput).office_tool_version = officeToolFromFrozenFiles(context.frozen?.project_prompt?.files);
  input.attachments = await loadVerifiedArchiveAttachments(input, context, {
    projectLabel: ALE_EXPERT_PROJECT_KEY,
    requireExplicitRawPassthroughFlag: false,
  });
  await resolveValidatedStagedBinding(input as AleExpertDeliveryInput, context);
}
