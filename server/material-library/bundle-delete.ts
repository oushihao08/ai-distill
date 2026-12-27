/**
 * 职责：deleteLibraryBundle 按 If-Match 永久删除组合包。事务内由 069 清理派生版本及脱敏结果。
 * 清理回执与删除同事务提交，提交后按本机归属回收私有文件和调用检查点。原 ID、版本可重放。
 */
import { lstat, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HTTPException } from 'hono/http-exception';
import type { Pool, PoolClient } from 'pg';
import { localQueue, localQueueEnabled } from '../execution-queue/runtime';
import { assertJobId } from '../execution-queue/store';
import { logEvent } from '../logging';
import { OFFLINE_TASK_KEY } from '../web-agent/offline-transport';
import { jobDirectory } from './execution-shared';

const conflict = (message: string) => new HTTPException(409, { message });

interface CleanupJob {
  id: string;
  execution_target: string;
  executor_id: string | null;
  offline_task: string | null;
  expected_task: string | null;
}

interface BundleJob extends CleanupJob {
  status: string;
  kind: string;
}

interface DeletionReceipt {
  lock_version: string | number;
  deleted_redactions: number;
  pending_jobs: Record<string, CleanupJob>;
}

function localJobSettled(root: string, job: CleanupJob) {
  if (!job.executor_id || !localQueueEnabled()) return true;
  const queue = localQueue(root);
  if (queue.executorId !== job.executor_id) return true;
  const local = queue.get(job.id);
  return !local || (local.kind === 'library' && ['committed', 'failed', 'cancelled', 'stale'].includes(local.state));
}

async function deleteRecords(db: PoolClient, bundleId: string, version: number, root: string): Promise<DeletionReceipt> {
  const bundle = (await db.query(
    `SELECT (SELECT lock_version FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE) AS lock_version,
            to_regprocedure('ai_distill.delete_bundle_contents()') IS NOT NULL
            AND to_regclass('ai_distill.library_bundle_deletions') IS NOT NULL AS can_delete
    `, [bundleId],
  )).rows[0];
  if (!bundle.can_delete) throw conflict('组合材料包永久删除需要迁移 069');
  if (bundle.lock_version == null) {
    // 并发请求等待上一个 DELETE 提交后，下一条语句才能看见同事务登记的回执。
    const receipt = (await db.query<DeletionReceipt>(
      'SELECT lock_version, deleted_redactions, pending_jobs FROM ai_distill.library_bundle_deletions WHERE bundle_id = $1',
      [bundleId],
    )).rows[0];
    if (!receipt) throw new HTTPException(404, { message: '组合材料包不存在' });
    if (Number(receipt.lock_version) !== version) throw conflict('版本与原组合材料包删除回执不一致');
    return receipt;
  }
  if (Number(bundle.lock_version) !== version) throw conflict('组合材料包版本已变化，请刷新');

  // 派发和整理均先锁包。历史组合无派生包，不能沿成员关系查询或清理基础包作业。
  const owned = await db.query(
    'SELECT id FROM ai_distill.library_packages WHERE bundle_id = $1 AND id = $1 FOR UPDATE', [bundleId],
  );
  const jobs = owned.rowCount ? (await db.query<BundleJob>(
    `SELECT j.id, j.status, j.kind, j.execution_target, d.executor_id,
            COALESCE(j.config_snapshot #>> '{settings,redaction,web,task}',j.config_snapshot #>> '{web,task}') AS offline_task,
            CASE WHEN j.kind='redact' THEN 'redact-' || j.revision_id::text
                 WHEN j.kind='prepare' THEN 'prepare-' || red.id::text END AS expected_task
       FROM ai_distill.library_jobs j
       LEFT JOIN ai_distill.library_redactions red ON red.revision_id=j.revision_id
         AND red.package_id=j.package_id AND red.id::text=j.input_snapshot->>'redaction_id'
       LEFT JOIN ai_distill.execution_dispatches d ON d.job_id = j.id AND d.job_kind = 'library'
      WHERE j.package_id = $1 ORDER BY j.id FOR UPDATE OF j`, [bundleId],
  )).rows : [];
  if (jobs.some(job => job.status === 'queued' || job.status === 'running')) {
    throw conflict('组合材料包仍有排队或运行中的处理任务');
  }
  if (jobs.some(job => !localJobSettled(root, job))) {
    throw conflict('组合材料包本机任务尚未结算，请先核实队列状态');
  }
  const references = (await db.query(
    `SELECT EXISTS(SELECT 1 FROM ai_distill.project_library_bundles
                    WHERE bundle_id = $1 AND removed_at IS NULL) AS loaded,
            EXISTS(SELECT 1 FROM ai_distill.question_library_sources WHERE bundle_id = $1) AS frozen`, [bundleId],
  )).rows[0];
  if (references.frozen) throw conflict('已有题目冻结引用该组合材料包，不能永久删除');
  if (references.loaded) throw conflict('组合材料包仍被期次加载，请先从相关期次移除');

  const deletedRedactions = owned.rowCount ? (await db.query(
    'SELECT count(*)::int AS count FROM ai_distill.library_redactions WHERE package_id = $1', [bundleId],
  )).rows[0].count as number : 0;
  const cleanupJobs = jobs.filter(job => job.kind === 'redact' || job.kind === 'prepare');
  const offlineTasks = cleanupJobs.flatMap(job => job.offline_task ? [job.offline_task] : []);
  // 升级前，其他包、出题任务可能误用了同一离线键。将冲突冻结到回执，禁止自动删共享目录。
  const shared = new Set(offlineTasks.length ? (await db.query<{ task: string }>(
    `SELECT COALESCE(config_snapshot #>> '{settings,redaction,web,task}', config_snapshot #>> '{web,task}') AS task
       FROM ai_distill.library_jobs
      WHERE package_id IS DISTINCT FROM $1
        AND COALESCE(config_snapshot #>> '{settings,redaction,web,task}', config_snapshot #>> '{web,task}') = ANY($2::text[])
      UNION
     SELECT config #>> '{web,task}' FROM ai_distill.step_attempts
      WHERE ordinal = 4 AND config #>> '{web,task}' = ANY($2::text[])`,
    [bundleId, offlineTasks],
  )).rows.map(row => row.task) : []);
  const pending: Record<string, CleanupJob> = {};
  for (const { id, execution_target, executor_id, offline_task, expected_task } of cleanupJobs) {
    pending[id] = {
      id, execution_target, executor_id, offline_task,
      expected_task: offline_task && !shared.has(offline_task) ? expected_task : null,
    };
  }
  await db.query(
    `INSERT INTO ai_distill.library_bundle_deletions(bundle_id, lock_version, deleted_redactions, pending_jobs)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [bundleId, version, deletedRedactions, JSON.stringify(pending)],
  );
  // 级联只移除组合与永久账的关联行，project_material_uses 仍然保留。
  await db.query('DELETE FROM ai_distill.project_library_bundles WHERE bundle_id = $1 AND removed_at IS NOT NULL', [bundleId]);
  const deleted = await db.query('DELETE FROM ai_distill.library_bundles WHERE id = $1', [bundleId]);
  if (deleted.rowCount !== 1) throw conflict('组合材料包删除未完成');
  return { lock_version: version, deleted_redactions: deletedRedactions, pending_jobs: pending };
}

async function removePrivateDirectory(directory: string, parents: string[]) {
  try {
    for (const path of [...parents, directory]) {
      if (!(await lstat(path)).isDirectory()) throw new Error('作业目录不是受管的真实目录');
    }
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function cleanupJob(root: string, job: CleanupJob) {
  assertJobId(job.id);
  const target = process.env.MATERIAL_EXECUTION_TARGET === 'server' ? 'server' : 'local';
  if (job.execution_target !== target) return false;
  if (target === 'local' && !job.executor_id) return false;
  if (job.executor_id) {
    if (!localQueueEnabled()) return false;
    const queue = localQueue(root);
    if (queue.executorId !== job.executor_id) return false;
    if (!localJobSettled(root, job)) return false;
    queue.db.query('DELETE FROM calls WHERE job_id = ?').run(job.id);
  }
  const base = resolve(root, 'material-library');
  await removePrivateDirectory(jobDirectory(root, job.id), [base, join(base, 'jobs')]);
  if (job.offline_task) {
    // 仅接受由本包真实版本或其独立化名 ID 生成的任务目录。异常任务键交由人工核对。
    if (job.offline_task !== job.expected_task || !OFFLINE_TASK_KEY.test(job.offline_task)) return false;
    const offline = resolve(root, 'web-offline');
    await removePrivateDirectory(join(offline, job.offline_task), [offline]);
  }
  return true;
}

export async function deleteLibraryBundle(pool: Pool, bundleId: string, expectedVersion: number, storageRoot: string) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new HTTPException(400, { message: '组合材料包版本无效' });
  }
  const db = await pool.connect();
  let removed;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    removed = await deleteRecords(db, bundleId, expectedVersion, storageRoot);
    await db.query('COMMIT');
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollback) {
      throw new AggregateError([error, rollback], '组合材料包删除事务状态未确认');
    }
    if ((error as { code?: string }).code === '23503') throw conflict('组合材料包或其结果仍有引用，不能永久删除');
    throw error;
  } finally {
    db.release();
  }

  // 其他执行器的私有文件和清理失败均按作业 ID 回报，不能把已提交的删除误报成可重试的事务失败。
  const jobs = Object.values(removed.pending_jobs);
  const results = await Promise.allSettled(jobs.map(job => cleanupJob(storageRoot, job)));
  const completed = results.flatMap((result, index) =>
    result.status === 'fulfilled' && result.value ? [jobs[index]!.id] : []);
  let pending = removed.pending_jobs;
  if (completed.length) {
    try {
      // 各执行端只扣除自己已经清完的任务，避免并发重放把其他机器的已清项目写回。
      const updated = await pool.query<Pick<DeletionReceipt, 'pending_jobs'>>(
        `UPDATE ai_distill.library_bundle_deletions SET pending_jobs = pending_jobs - $3::text[]
          WHERE bundle_id = $1 AND lock_version = $2 RETURNING pending_jobs`,
        [bundleId, expectedVersion, completed],
      );
      if (updated.rows[0]) pending = updated.rows[0].pending_jobs;
    } catch {
      logEvent('library_bundle.cleanup_pending', { level: 'warn', reason_code: 'cleanup_receipt_unconfirmed' });
    }
  }
  const ids = Object.keys(pending).sort();
  for (const id of ids) {
    logEvent('library_bundle.cleanup_pending', { level: 'warn', library_job_id: id, reason_code: 'private_cleanup_pending' });
  }
  return { id: bundleId, deleted: true, deleted_redactions: removed.deleted_redactions, cleanup_pending_job_ids: ids };
}
