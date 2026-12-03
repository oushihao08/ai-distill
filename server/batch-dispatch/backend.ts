/**
 * 职责：批次调度业务后端适配器，将清单分项连接到脱敏、整理、出题（支持 `library_v1` 包或 `source_dir` 本地路径直通及 `skill_path` 垂类切换）、多槽位定制步骤事务组（`1 Agent = 1 槽位`）与交付（`mode=archive` 项目笼归档或飞书同步）五个真实入口。
 * 主要公开入口：`businessBackend()`，供 worker 内置 `BatchScheduler` 调用；只有同来源的成功屏障记录才能解锁后继分项。
 */
import type { Pool } from 'pg';
import { HTTPException } from 'hono/http-exception';
import { fileURLToPath } from 'node:url';
import {
  assertBeforePublishCustomStepsReady,
  customStepRegistry,
  enqueueCustomStep,
  listWorkflowCustomSteps
} from '../custom-steps';
import {
  localGroupQueueLimits,
  localQueueLimits,
  withDeferredLocalConfirm,
  withLocalGroupAdmission,
  withLocalQueueRoot
} from '../execution-queue/runtime';
import type { LocalQueue } from '../execution-queue/store';
import { completeProjectPublication } from '../lifecycle/publication';
import { createDirectRawQuestion } from '../material-library/direct-raw-question';
import { createLibraryBundleQuestion, loadLibraryBundle } from '../material-library/bundles';
import { enqueueLibraryJob } from '../material-library/jobs';
import { enqueuePreparation } from '../material-library/preparation';
import { createLibraryQuestion } from '../material-library/questions';
import { loadLibraryPackage, updateLoadedLibraryPackage } from '../material-library/projects';
import { exportCurrentMaterialDocx } from '../materials/redacted-docx-export';
import { enqueueAuthoring } from '../authoring/jobs';
import { readCurrentAuthoringResult } from '../authoring/current-result';
import { syncAuthoredWorkflowToFeishu, syncArchivedWorkflowToFeishu } from '../publishing/feishu';
import { publishWorkflow } from '../publishing/jobs';
import { authorOnlySourceDigest } from '../publishing/tasks';
import { writeArchivedWorkflowWorkbook } from '../reporting/archive-workbook';
import { dependency, channel } from './manifest';
import { readProjectMaterialProcessingMode } from '../material-library/processing-policy';
import { DeliveryReceiptError, type BatchBackend } from './scheduler';
import type { Entry, Result } from './store';
const assets = fileURLToPath(new URL('../../assets/out/', import.meta.url));
const conflict = (message: string) => new HTTPException(409, { message });
export function businessBackend(pool: Pool, q: LocalQueue, agent: number, delivery: number): BatchBackend {
  async function projectWorkflow(id: string, project: string) {
    if (
      !(
        await pool.query(
          'SELECT 1 FROM ai_distill.workflows WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL',
          [id, project]
        )
      ).rowCount
    )
      throw conflict('目标题与清单期次不匹配');
  }
  async function author(e: Entry, parent?: Result) {
    const i = e.task.input;
    let workflow = i.workflow_id;
    let source: Record<string, any> | undefined =
      parent ??
      (i.redaction_id
        ? { redaction_id: i.redaction_id }
        : i.revision_id
          ? { revision_id: i.revision_id, redaction_id: null }
          : undefined);
    if (!workflow) {
      if (i.source_dir) {
        const created = await createDirectRawQuestion(pool, q.root, i.project_id!, {
          request_key: e.token,
          title: i.title!,
          source_dir: i.source_dir,
          ...(i.target_level ? { target_level: i.target_level as 'L2' | 'L3' | 'L4' | 'L5' } : {}),
          ...(i.direction ? { authoring_direction: i.direction } : {}),
          ...(i.skill_path ? { skill_path: i.skill_path } : {}),
          auto_author: false
        });
        workflow = created.id;
      } else if (i.load_bundle_id || i.bundle_link_id) {
        let bundleLinkId = i.bundle_link_id;
        let version = i.link_version!;
        let bundleId = i.load_bundle_id;
        if (i.load_bundle_id) {
          const loaded = await loadLibraryBundle(pool, i.project_id!, i.load_bundle_id);
          bundleLinkId = String(loaded.id);
          version = Number(loaded.lock_version);
        } else {
          const row = (
            await pool.query(
              'SELECT bundle_id FROM ai_distill.project_library_bundles WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
              [bundleLinkId, i.project_id]
            )
          ).rows[0];
          if (!row) throw conflict('本期加载的材料包组合不存在');
          bundleId = String(row.bundle_id);
        }
        workflow = (
          await createLibraryBundleQuestion(pool, q.root, i.project_id!, bundleLinkId!, {
            expected_link_version: version,
            title: i.title,
            request_key: e.token,
            ...(i.target_level ? { target_level: i.target_level } : {}),
            ...(i.direction ? { authoring_direction: i.direction } : {})
          })
        ).id;
        source = bundleId ? { bundle_id: bundleId } : undefined;
      } else {
        const origin = source?.redaction_id
          ? { redaction_id: source.redaction_id }
          : { revision_id: source?.revision_id };
        let version = i.link_version!,
          linkId = i.link_id;
        if (i.load_package_id) {
          if (parent && parent.package_id !== i.load_package_id) throw conflict('待加载的材料包与上游不同');
          const loaded = await loadLibraryPackage(
            pool,
            i.project_id!,
            i.load_package_id,
            origin.redaction_id,
            origin.revision_id,
            i.original_workflow_id
              ? { source_workflow_id: i.original_workflow_id, direction: i.direction! }
              : undefined
          );
          linkId = loaded.id;
          version = Number(loaded.lock_version);
        } else if (parent) {
          const link = (
            await pool.query(
              'SELECT package_id,selected_revision_id,selected_redaction_id,lock_version FROM ai_distill.project_library_packages WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
              [i.link_id, i.project_id]
            )
          ).rows[0];
          if (!link || link.package_id !== parent.package_id) throw conflict('目标加载关系与上游包不同');
          const matches =
            link.selected_redaction_id === (parent.redaction_id ?? null) &&
            link.selected_revision_id === parent.revision_id;
          if (!matches && i.select_source) {
            const updated = await updateLoadedLibraryPackage(pool, i.project_id!, i.link_id!, version, origin);
            version = Number(updated.lock_version);
          } else if (matches && i.select_source && Number(link.lock_version) === version + 1) version++;
        }
        workflow = (
          await createLibraryQuestion(pool, q.root, i.project_id!, linkId!, {
            ...origin,
            expected_link_version: version,
            title: i.title,
            request_key: e.token,
            ...(i.target_level ? { target_level: i.target_level } : {}),
            ...(i.direction ? { authoring_direction: i.direction } : {})
          })
        ).id;
      }
    }
    return enqueueAuthoring(
      pool,
      workflow!,
      {
        model: i.model,
        provider: i.provider,
        reasoning_effort: i.reasoning_effort,
        ...(i.skill_path ? { skill_path: i.skill_path } : {}),
        ...(i.skip_repair_evaluation !== undefined ? { skip_repair_evaluation: i.skip_repair_evaluation } : {}),
        ...(i.no_timeout === true
          ? { timeout_ms: 0 }
          : i.timeout_ms !== undefined
            ? { timeout_ms: i.timeout_ms }
            : {})
      },
      { attempt: e.token, project: i.project_id!, source, skip_existing_success: i.skip_existing_success }
    );
  }
  const customStepWorkingCache = new Map<string, { sig: string; expiresAt: number }>();
  const customStepZeroCommitSince = new Map<string, number>();
  const CUSTOM_STEP_CACHE_MAX = 1024;
  function setBoundedCache<V>(map: Map<string, V>, key: string, value: V) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > CUSTOM_STEP_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function bindTaskChildJobs(batch: string, task: string, jobIds: ReadonlyArray<string>) {
    if (!jobIds.length) return;
    q.db
      .transaction(() => {
        const ins = q.db.query('INSERT OR IGNORE INTO dispatch_task_jobs(batch,task,job) VALUES(?,?,?)');
        for (const jobId of jobIds) ins.run(batch, task, jobId);
      })
      .immediate();
  }

  async function confirmOwnedLocalJobs(jobIds: ReadonlyArray<string>) {
    const pendingJobs = jobIds
      .map((id) => q.get(id))
      .filter((j): j is NonNullable<typeof j> => Boolean(j && j.state === 'pending_registration'));
    if (!pendingJobs.length) return;
    const rows = (
      await pool.query(
        'SELECT job_id, generation FROM ai_distill.execution_dispatches WHERE job_id=ANY($1::uuid[]) AND executor_id=$2',
        [pendingJobs.map((j) => j.id), q.executorId]
      )
    ).rows;
    const ownedGen = new Map<string, number>(rows.map((r: any) => [String(r.job_id), Number(r.generation ?? 0)]));
    const groupLimits = localGroupQueueLimits(q);
    for (const job of pendingJobs) {
      if (ownedGen.get(job.id) === job.generation) {
        q.confirm(job.id, groupLimits[job.lane]);
      }
    }
  }

  const bind = (e: Entry, parent?: Result) =>
    withLocalQueueRoot(q.root, () =>
      withLocalGroupAdmission(async () => {
        const i = e.task.input;
        const model = i.model ? { agent_settings: { model: i.model, reasoning_effort: i.reasoning_effort } } : {};
        const timeoutOpt =
          i.no_timeout === true
            ? { no_timeout: true, execution_timeout_ms: 0 }
            : i.timeout_ms !== undefined
              ? { execution_timeout_ms: i.timeout_ms }
              : {};
        if (e.task.type === 'author') return author(e, parent);
        // 原请求已落库时先恢复其身份，当前版本/模式变化不得把已提交任务误判为新请求失败。
        if (i.require_current_revision || i.expected_material_mode) {
          const replay = (await pool.query('SELECT id FROM ai_distill.library_jobs WHERE package_id=$1 AND revision_id=$2 AND kind=$3 AND request_key=$4', [i.package_id, i.revision_id, e.task.type, e.token])).rows[0];
          if (replay) return { id: String(replay.id), reused: true };
        }
        if (i.require_current_revision) {
          const current = (await pool.query('SELECT current_revision_id FROM ai_distill.library_packages WHERE id=$1 AND deleted_at IS NULL', [i.package_id])).rows[0];
          if (current?.current_revision_id !== i.revision_id) throw conflict('材料当前版本已变化，请重新预览批次');
        }
        if (i.project_id && i.expected_material_mode && await readProjectMaterialProcessingMode(pool, i.project_id) !== i.expected_material_mode)
          throw conflict('期次材料模式已变化，请重新预览批次');
        if (['intake', 'extract', 'redact'].includes(e.task.type))
          return enqueueLibraryJob(
            pool,
            i.package_id!,
            i.revision_id!,
            {
              ...model,
              ...timeoutOpt,
              kind: e.task.type,
              execution_target: 'local',
              request_key: e.token,
              project_id: i.project_id!,
              ...(i.extraction_job_id ? { extraction_job_id: i.extraction_job_id } : {}),
              ...(i.previous_job_id ? { previous_job_id: i.previous_job_id } : {})
            },
            q.root,
            e.token
          );
        const valid = await pool.query('SELECT 1 FROM ai_distill.library_revisions WHERE id=$1 AND package_id=$2', [
          i.revision_id,
          i.package_id
        ]);
        if (!valid.rowCount) throw conflict('整理材料包与版本不匹配');
        return enqueuePreparation(
          pool,
          q.root,
          i.revision_id!,
          {
            ...model,
            ...timeoutOpt,
            project_id: i.project_id!,
            request_key: e.token,
            ...(i.force ? { force: true } : {}),
            ...(parent?.redaction_id || i.redaction_id
              ? { redaction_id: parent?.redaction_id ?? i.redaction_id }
              : { extraction_job_id: i.extraction_job_id })
          },
          e.token
        );
      })
    );
  return {
    capacity: () => ({
      agent,
      waiting: q.capacity('agent', localGroupQueueLimits(q).agent).available,
      delivery,
      internal: localQueueLimits(q).internal,
      api: localQueueLimits(q).api,
      apiWaiting: q.capacity('api', localGroupQueueLimits(q).api).available
    }),
    taskLane: (t) =>
      t.type === 'deliver'
        ? 'delivery'
        : t.type === 'custom_step' && customStepRegistry.getByStepKey(t.input.step_key ?? '')?.lane === 'internal'
          ? 'internal'
          : channel(t),
    queued: (e) => {
      const childRows = q.db
        .query('SELECT j.state, j.cancel_requested FROM dispatch_task_jobs dtj JOIN jobs j ON j.id=dtj.job WHERE dtj.batch=? AND dtj.task=?')
        .all(e.batch, e.id) as { state: string; cancel_requested: number }[];
      if (childRows.length) {
        return childRows.some((r) => !r.cancel_requested && ['queued', 'pending_registration'].includes(r.state));
      }
      return !e.job || ['queued', 'pending_registration'].includes(q.get(e.job)?.state ?? '');
    },
    async start(e, parent) {
      if (e.task.type === 'custom_step') {
        const i = e.task.input;
        const wfId = parent?.workflow_id ?? i.workflow_id;
        if (!wfId) throw conflict('定制步骤未解析到有效题目 ID');
        await projectWorkflow(wfId, i.project_id!);
        if (parent?.author_attempt_id) {
          const latestAuthor = await readCurrentAuthoringResult(pool, wfId);
          if (!latestAuthor || String(latestAuthor.id) !== parent.author_attempt_id) {
            throw conflict('定制步骤启动前出题版本已变更，与上游尝试不一致');
          }
        }
        const stepOptions: Record<string, unknown> = {
          ...(i.options ?? {}),
          ...(i.preset ? { preset: i.preset } : {}),
          ...(i.max_parallel_subruns !== undefined ? { max_parallel_subruns: i.max_parallel_subruns } : {}),
          ...(i.no_timeout === true
            ? { no_timeout: true, timeout_ms: 0 }
            : i.timeout_ms !== undefined
              ? { timeout_ms: i.timeout_ms }
              : {})
        };
        const enq = await withDeferredLocalConfirm(() =>
          enqueueCustomStep(pool, q.root, customStepRegistry, wfId, i.step_key!, stepOptions)
        );
        // 先绑定 dispatch_task_jobs 再执行 q.confirm，确保任何 worker 领取前批次限额与 running_at 触发器均已就绪
        bindTaskChildJobs(e.batch, e.id, enq.enqueued_ids);
        await confirmOwnedLocalJobs(enq.enqueued_ids);
        return {
          id: enq.enqueued_ids[0] ?? `group:${wfId}:${i.step_key}`,
          jobs: enq.enqueued_ids
        };
      }
      const r = await withDeferredLocalConfirm(() => bind(e, parent));
      bindTaskChildJobs(e.batch, e.id, [r.id]);
      await confirmOwnedLocalJobs([r.id]);
      return { id: r.id };
    },
    async check(e) {
      if (e.task.type === 'custom_step') {
        const now = Date.now();
        let childSig: string | null = null;
        let allRunningZeroCommit = false;
        if (e.job && !e.job.startsWith('group:')) {
          const childRows = q.db
            .query(
              `SELECT j.id, j.state, j.cancel_requested, (dc.job IS NOT NULL) AS committed
               FROM dispatch_task_jobs dtj
               JOIN jobs j ON j.id=dtj.job
               LEFT JOIN dispatch_commits dc ON dc.job=j.id
               WHERE dtj.batch=? AND dtj.task=?
               ORDER BY j.id`
            )
            .all(e.batch, e.id) as Array<{ id: string; state: string; cancel_requested: number; committed: number }>;
          if (childRows.length > 0) {
            childSig = childRows.map((r) => `${r.id}:${r.state}:${r.cancel_requested}:${r.committed}`).join('|');
            allRunningZeroCommit = childRows.every(
              (r) =>
                ['pending_registration', 'queued', 'running'].includes(r.state) &&
                r.cancel_requested === 0 &&
                r.committed === 0
            );
            if (allRunningZeroCommit) {
              const firstSeen = customStepZeroCommitSince.get(e.token) ?? now;
              if (!customStepZeroCommitSince.has(e.token)) setBoundedCache(customStepZeroCommitSince, e.token, now);
              if (now - firstSeen < 15_000) {
                return { state: 'working' };
              }
            } else {
              customStepZeroCommitSince.delete(e.token);
            }
            const cached = customStepWorkingCache.get(e.token);
            if (cached && cached.sig === childSig && now < cached.expiresAt) {
              return { state: 'working' };
            }
          }
        }

        const i = e.task.input;
        let upResult: Result | undefined;
        const dep = dependency(e.task);
        if (dep) {
          const upRow = q.db
            .query('SELECT result FROM dispatch_tasks WHERE batch=? AND id=?')
            .get(e.batch, dep) as { result: string | null } | null;
          if (upRow?.result) upResult = JSON.parse(upRow.result) as Result;
        }
        const expectedAuthorAttemptId = upResult?.author_attempt_id;
        let wfId = i.workflow_id;
        if (!wfId && e.job?.startsWith('group:')) {
          wfId = e.job.split(':')[1];
        }
        if (!wfId && upResult?.workflow_id) {
          wfId = upResult.workflow_id;
        }
        if (!wfId && e.job && !e.job.startsWith('group:')) {
          const runRow = (
            await pool.query('SELECT workflow_id FROM ai_distill.custom_step_runs WHERE id=$1', [e.job])
          ).rows[0];
          wfId = runRow?.workflow_id;
        }
        if (!wfId) {
          customStepWorkingCache.delete(e.token);
          customStepZeroCommitSince.delete(e.token);
          return { state: 'unknown', error: '定制步骤关联题目待核实' };
        }

        const currentAuthor = await readCurrentAuthoringResult(pool, wfId);
        const authorRow = currentAuthor && {
          author_attempt_id: currentAuthor.id,
          question_version: currentAuthor.result.question_version,
        };
        if (expectedAuthorAttemptId && authorRow?.author_attempt_id !== expectedAuthorAttemptId) {
          customStepWorkingCache.delete(e.token);
          customStepZeroCommitSince.delete(e.token);
          return { state: 'failed', error: '定制步骤执行期间出题版本已变更' };
        }

        const view = await listWorkflowCustomSteps(pool, customStepRegistry, wfId);
        const stepView = view.steps.find((s) => s.step_key === i.step_key);
        if (!stepView) {
          customStepWorkingCache.delete(e.token);
          customStepZeroCommitSince.delete(e.token);
          return { state: 'failed', error: `未找到定制步骤 ${i.step_key}` };
        }
        if (stepView.status === 'waiting' || stepView.status === 'running') {
          if (childSig !== null) {
            setBoundedCache(customStepWorkingCache, e.token, { sig: childSig, expiresAt: now + 10_000 });
          }
          return { state: 'working' };
        }
        customStepWorkingCache.delete(e.token);
        customStepZeroCommitSince.delete(e.token);
        if (stepView.status === 'succeeded') {
          if (!authorRow?.question_version) return { state: 'failed', error: '定制步骤所属出题版本已失效' };
          return {
            state: 'succeeded',
            result: {
              workflow_id: wfId,
              author_attempt_id: authorRow.author_attempt_id,
              question_version: authorRow.question_version,
              receipt: stepView.summary
            }
          };
        }
        if (['failed', 'cancelled', 'skipped'].includes(stepView.status)) {
          return {
            state: 'failed',
            error: (stepView.error || stepView.progress_label || stepView.status).slice(0, 1000)
          };
        }
        return { state: 'unknown', error: '定制步骤执行状态待核实' };
      }
      const local = e.job ? q.get(e.job) : null;
      if (
        local &&
        ['queued', 'running', 'pending_registration', 'result_pending_commit'].includes(local.state) &&
        !q.db.query('SELECT 1 FROM dispatch_commits WHERE job=?').get(local.id)
      )
        return { state: 'working' };
      const i = e.task.input;
      const row = (
        await (e.task.type === 'author'
          ? pool.query(
              `SELECT a.status,a.result->>'error_code' AS error_code,a.error AS error_message,a.workflow_id,a.id AS author_attempt_id,a.result->>'question_version' AS question_version
    FROM ai_distill.step_attempts a JOIN ai_distill.workflows w ON w.id=a.workflow_id
    WHERE a.id=$1 AND a.ordinal=4 AND w.project_id=$2 AND w.deleted_at IS NULL`,
              [e.job, i.project_id]
            )
          : pool.query(
              `SELECT j.status,j.error_code,j.error_message,j.package_id,j.revision_id,COALESCE(p.extraction_job_id,r.extraction_job_id) AS extraction_job_id,
     COALESCE(p.redaction_id,r.id) AS redaction_id,p.id AS preparation_id FROM ai_distill.library_jobs j
     LEFT JOIN ai_distill.library_redactions r ON r.redaction_job_id=j.id AND r.validation_report->>'usable_for_question'='true'
      AND (j.result_summary->'latest_program_validation'->>'valid') IS DISTINCT FROM 'false'
     LEFT JOIN ai_distill.library_preparations p ON p.job_id=j.id
     WHERE j.id=$1 AND j.kind=$2 AND j.package_id=$3 AND j.revision_id=$4`,
              [e.job, e.task.type, i.package_id, i.revision_id]
            ))
      ).rows[0];
      if (row?.status === 'succeeded') {
        if (e.task.type === 'author' && row.question_version)
          return {
            state: 'succeeded',
            result: {
              workflow_id: row.workflow_id,
              author_attempt_id: row.author_attempt_id,
              question_version: row.question_version
            }
          };
        if (e.task.type === 'intake' || e.task.type === 'extract' || (e.task.type === 'redact' ? row.redaction_id : e.task.type === 'prepare' && row.preparation_id)) {
          const { status, error_code, error_message, ...result } = row;
          return { state: 'succeeded', result: { ...result, ...(e.task.type === 'extract' ? { extraction_job_id: e.job! } : {}) } };
        }
        return { state: 'failed', error: '成功记录缺少匹配的业务产物' };
      }
      if (row && ['failed', 'cancelled', 'skipped'].includes(row.status))
        return {
          state: 'failed',
          error: [row.error_code, row.error_message].filter(Boolean).join(' · ').slice(0, 1000) || row.status
        };
      return { state: 'unknown', error: '执行结果或本机归属待核实' };
    },
    async deliver(e, parent) {
      const i = e.task.input,
        w = parent?.workflow_id ?? i.workflow_id!;
      await projectWorkflow(w, i.project_id!);
      if (i.mode === 'archive') {
        const expectedAttempt = parent?.author_attempt_id ?? i.author_attempt_id;
        const wfMeta = (
          await pool.query(
            `SELECT p.parent_name
             FROM ai_distill.workflows w
             JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL
             WHERE w.id=$1 AND w.deleted_at IS NULL`,
            [w]
          )
        ).rows[0];
        const authorRow = await readCurrentAuthoringResult(pool, w);
        if (!authorRow) throw conflict('题目尚未完成有效出题，不能执行归档交付');
        if (expectedAttempt && authorRow.id !== expectedAttempt)
          throw conflict('归档出题版本与上游或指定尝试不一致');
        await assertBeforePublishCustomStepsReady(
          pool,
          customStepRegistry,
          wfMeta?.parent_name ?? null,
          w,
          authorOnlySourceDigest(authorRow),
          { pilot_skip_optional: Boolean(i.pilot_skip_optional) }
        );
        const pub = await publishWorkflow(pool, w, q.root, undefined, {
          exportsRoot: assets,
          pilotSkipOptional: Boolean(i.pilot_skip_optional),
          signal: AbortSignal.timeout(300_000),
          prepareArtifacts: async () => {
            const docx = await exportCurrentMaterialDocx(pool, w, q.root, assets, undefined, {
              allowPublicationInProgress: true
            });
            const workbook = await writeArchivedWorkflowWorkbook(pool, w, assets, true);
            return {
              material_docx: { archive_path: docx.archive_path, artifact_count: docx.artifacts.length },
              archive_workbook: {
                archive_path: workbook.archive_path,
                sha256: workbook.sha256,
                filename: workbook.filename
              }
            };
          }
        });
        await completeProjectPublication(wfMeta?.parent_name ?? null, {
          pool,
          workflowId: w,
          root: q.root,
          exportsRoot: assets,
          signal: AbortSignal.timeout(300_000)
        });
        return {
          workflow_id: w,
          author_attempt_id: String(authorRow.id),
          receipt: { mode: 'archive', publication_attempt_id: pub.id, reused: pub.reused }
        };
      }
      const attempt = parent?.author_attempt_id ?? i.author_attempt_id!;
      const target = { base_token: i.base_token!, table_id: i.table_id! };
      const r =
        i.mode === 'draft'
          ? await syncAuthoredWorkflowToFeishu(
              pool,
              w,
              q.root,
              assets,
              target,
              undefined,
              i.attachment_format,
              false,
              i.record_id,
              attempt
            )
          : await syncArchivedWorkflowToFeishu(
              pool,
              w,
              q.root,
              assets,
              target,
              false,
              i.attachment_format,
              false,
              attempt
            );
      if (r.status !== 'succeeded' || !('record_id' in r) || !r.record_id) {
        const code = String('reason_code' in r ? r.reason_code : r.status);
        const message = '飞书交付未取得成功回执：' + code;
        const verification = 'verification' in r ? r.verification?.status : undefined;
        const knownFailure =
          verification === 'failed' ||
          [
            'not_applicable',
            'feishu_authoring_version_changed',
            'feishu_current_authoring_required',
            'feishu_current_archive_required'
          ].includes(code);
        throw new DeliveryReceiptError(message, knownFailure ? 'failed' : 'unknown', {
          workflow_id: w,
          author_attempt_id: attempt,
          receipt: { ...target, status: r.status, reason_code: code, verification_status: verification }
        });
      }
      return { workflow_id: w, author_attempt_id: attempt, receipt: r };
    }
  };
}
