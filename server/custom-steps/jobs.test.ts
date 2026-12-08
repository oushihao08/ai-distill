/**
 * 被测对象：`server/custom-steps/jobs.ts` 及与 `LocalQueue`、`inputDigest`、归档门控的协同。
 * 验证边界：
 * 1. 沙盒目录符号链接越界拦截；
 * 2. 豆包/Work 的出题 `inputDigest` 100% 字节级零变化，归档/重出题零额外 SQL 查询；
 * 3. 单槽位子运行滑窗节流（并发窗口=2 时绝不一次占满全部槽位）、早停自动撤单与归档门控拦截。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inputDigest } from '../authoring/jobs';
import { localQueue, withLocalExecution, withLocalQueueRoot } from '../execution-queue/runtime';
import { MAX_ALLOWED_PARALLEL_SUBRUNS, type CustomStepDefinition } from './contract';
import {
  assertBeforePublishCustomStepsReady,
  computeAuthoringSourceDigest,
  enqueueCustomStep,
  invalidateDownstreamCustomSteps,
  prepareCagedDirectories,
  readLatestCustomRepairEvaluation,
  resolveParallelCap,
  runNextCustomStep,
  saveCustomStepRepairEvaluation,
} from './jobs';
import { CustomStepRegistry, defineProjectCustomSteps } from './registry';
import { registerCustomStepRoutes } from './routes';

interface FakeCustomRunRow {
  id: string;
  workflow_id: string;
  project_id: string;
  project_key: string;
  step_key: string;
  anchor_ordinal: number;
  placement: string;
  step_order: number;
  sub_run_key: string;
  lane: 'internal' | 'agent' | 'api';
  execution_target: string;
  status: string;
  source_digest: string;
  input: Record<string, unknown>;
  config: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  started_at: Date;
  heartbeat_at: Date | null;
  finished_at: Date | null;
}

function createFakeCustomStepPool(seed: {
  workflowId: string;
  projectId: string;
  parentName: string;
  authorAttempt: { id: string; status: string; input: Record<string, unknown>; result: Record<string, unknown> };
}) {
  const runs: FakeCustomRunRow[] = [];
  const dispatches = new Map<string, { executor_id: string; generation: number; kind: string }>();

  const query = async (rawSql: any, params: any[] = []) => {
    const sql = typeof rawSql === 'string' ? rawSql : String(rawSql.text ?? '');

    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/i.test(sql.trim())) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("to_regclass('ai_distill.custom_step_runs')")) {
      return { rows: [{ available: true }], rowCount: 1 };
    }
    if (
      sql.includes('FROM ai_distill.workflows w') &&
      sql.includes('JOIN ai_distill.projects p') &&
      !sql.includes('FROM ai_distill.custom_step_runs')
    ) {
      if (params[0] !== seed.workflowId) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: seed.workflowId,
            project_id: seed.projectId,
            project_name: `${seed.parentName} - 第一期`,
            parent_name: seed.parentName,
            material_backend: 'legacy',
            has_library_snapshot: false,
            archived_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM ai_distill.workflows') && sql.includes('FOR UPDATE NOWAIT')) {
      return params[0] === seed.workflowId ? { rows: [{ id: seed.workflowId }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM ai_distill.steps') && sql.includes('ordinal=8')) {
      return { rows: [{ status: 'waiting' }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.step_attempts') && sql.includes('ordinal=4')) {
      return { rows: [seed.authorAttempt], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.steps') && sql.includes('ordinal=4')) {
      return { rows: [{ status: 'succeeded' }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.question_library_sources')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM ai_distill.step_attempts') && sql.includes('ordinal=9')) {
      return { rows: [{ id: '11111111-1111-4111-8111-111111111111', input: { materials: [{ original_name: '附件1.txt' }] } }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.materials')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM ai_distill.artifacts')) {
      const content = '测试输入材料正文';
      return {
        rows: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            kind: 'redacted_markdown',
            attempt_id: '11111111-1111-4111-8111-111111111111',
            sha256: createHash('sha256').update(content).digest('hex'),
            content,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('INSERT INTO ai_distill.execution_dispatches')) {
      const [jobId, kind, executorId] = params;
      if (!dispatches.has(jobId)) dispatches.set(jobId, { executor_id: executorId, generation: 0, kind });
      return { rows: [{ executor_id: dispatches.get(jobId)!.executor_id }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO ai_distill.custom_step_runs')) {
      const [
        id,
        workflowId,
        projectId,
        projectKey,
        stepKey,
        anchorOrdinal,
        placement,
        stepOrder,
        subRunKey,
        lane,
        sourceDigest,
        inputJson,
        configJson,
      ] = params;
      runs.push({
        id,
        workflow_id: workflowId,
        project_id: projectId,
        project_key: projectKey,
        step_key: stepKey,
        anchor_ordinal: anchorOrdinal,
        placement,
        step_order: stepOrder,
        sub_run_key: subRunKey,
        lane,
        execution_target: 'local',
        status: 'waiting',
        source_digest: sourceDigest,
        input: JSON.parse(inputJson),
        config: JSON.parse(configJson),
        result: null,
        error: null,
        started_at: new Date(),
        heartbeat_at: null,
        finished_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.custom_step_runs r') && sql.includes('FOR UPDATE OF r SKIP LOCKED')) {
      const idMatch = sql.match(/r\.id='([0-9a-f-]+)'::uuid/i);
      const targetId = idMatch?.[1];
      const found = runs.find((r) => r.id === targetId && (r.status === 'waiting' || r.status === 'running'));
      if (!found) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            ...found,
            project_name: `${seed.parentName} - 第一期`,
            parent_name: seed.parentName,
            workspace_path: null,
            material_root: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (
      (sql.includes('SELECT id, step_key, sub_run_key, status') ||
        sql.includes('SELECT id, sub_run_key, status')) &&
      sql.includes('FROM ai_distill.custom_step_runs')
    ) {
      const [wfId, arg2, arg3] = params;
      let filtered = runs.filter((r) => r.workflow_id === wfId);
      if (sql.includes('step_key = $2 AND source_digest = $3')) {
        filtered = filtered.filter((r) => r.step_key === arg2 && r.source_digest === arg3);
      } else {
        filtered = filtered.filter((r) => r.source_digest === arg2);
        if (Array.isArray(arg3)) filtered = filtered.filter((r) => arg3.includes(r.step_key));
        else if (typeof arg3 === 'string') filtered = filtered.filter((r) => r.step_key === arg3);
      }
      return { rows: filtered, rowCount: filtered.length };
    }
    if ((sql.includes("SET status = 'running'") || sql.includes("SET status='running'")) && sql.includes('ai_distill.custom_step_runs')) {
      const found = runs.find((r) => r.id === params[0]);
      if (found) {
        found.status = 'running';
        found.heartbeat_at = new Date();
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('SET status = $2, result = $3, error = $4') && sql.includes('ai_distill.custom_step_runs')) {
      const [id, status, resultJson, errText, repairJson] = params;
      const found = runs.find((r) => r.id === id) as any;
      if (found) {
        found.status = status;
        found.result = typeof resultJson === 'string' ? JSON.parse(resultJson) : null;
        found.error = errText ?? null;
        if (typeof repairJson === 'string') found.repair_evaluation = JSON.parse(repairJson);
        found.finished_at = new Date();
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('SET repair_evaluation = $2::jsonb') && sql.includes('ai_distill.custom_step_runs')) {
      const [id, repairJson] = params;
      const found = runs.find((r) => r.id === id) as any;
      if (found && typeof repairJson === 'string') found.repair_evaluation = JSON.parse(repairJson);
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('SELECT id') && sql.includes('FROM ai_distill.custom_step_runs') && sql.includes('LIMIT 1')) {
      const [wfId, stepKey, sourceDigest] = params;
      const found = [...runs]
        .reverse()
        .find((r) => r.workflow_id === wfId && r.step_key === stepKey && (!sourceDigest || r.source_digest === sourceDigest));
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT step_key, repair_evaluation') && sql.includes('FROM ai_distill.custom_step_runs')) {
      const [wfId, sourceDigest] = params;
      const found = [...runs]
        .reverse()
        .find((r: any) => r.workflow_id === wfId && r.source_digest === sourceDigest && r.repair_evaluation);
      return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("SET status = 'skipped'") && sql.includes('WHERE workflow_id = $1 AND step_key = $2 AND source_digest = $3')) {
      const [wfId, stepKey, digest, suffix] = params;
      const onlyRegrade = sql.includes("LIKE '%\\_\\_regrade'");
      let updated = 0;
      for (const r of runs) {
        if (r.workflow_id === wfId && r.step_key === stepKey && r.source_digest === digest) {
          if (onlyRegrade && !r.sub_run_key.endsWith('__regrade')) continue;
          r.status = 'skipped';
          r.error = `${r.error ?? ''}${suffix ?? ''}`;
          updated++;
        }
      }
      return { rows: [], rowCount: updated };
    }
    if (sql.includes("SET status = 'cancelled'") && sql.includes('RETURNING id')) {
      const [wfId, stepKey, digest, reason, excludeId] = params;
      const hasDigestFilter = sql.includes('source_digest');
      const cancelledIds: { id: string }[] = [];
      for (const r of runs) {
        const statusOk = sql.includes("'running'")
          ? r.status === 'waiting' || r.status === 'running'
          : r.status === 'waiting';
        if (
          r.workflow_id === wfId &&
          r.step_key === stepKey &&
          (!hasDigestFilter || r.source_digest === digest) &&
          statusOk &&
          r.id !== excludeId
        ) {
          r.status = 'cancelled';
          r.error = typeof reason === 'string' ? reason : '已取消';
          r.finished_at = new Date();
          cancelledIds.push({ id: r.id });
        }
      }
      return { rows: cancelledIds, rowCount: cancelledIds.length };
    }
    if ((sql.includes("SET status = 'skipped'") || sql.includes("SET status='skipped'")) && sql.includes('WHERE id=$1')) {
      const found = runs.find((r) => r.id === params[0]);
      if (found) {
        found.status = 'skipped';
        found.finished_at = new Date();
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes("SET status = 'skipped'") && sql.includes('anchor_ordinal >=')) {
      const [wfId, fromOrdinal] = params;
      const skippedIds: { id: string }[] = [];
      for (const r of runs) {
        if (
          r.workflow_id === wfId &&
          r.anchor_ordinal >= fromOrdinal &&
          (r.status === 'waiting' || r.status === 'running')
        ) {
          r.status = 'skipped';
          r.finished_at = new Date();
          skippedIds.push({ id: r.id });
        }
      }
      return { rows: skippedIds, rowCount: skippedIds.length };
    }
    if (sql.includes('UPDATE ai_distill.custom_step_runs AS j SET')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT job_id FROM ai_distill.execution_dispatches')) {
      const ids: string[] = params[0] ?? [];
      return { rows: ids.filter((id) => dispatches.has(id)).map((job_id) => ({ job_id })), rowCount: ids.length };
    }
    return { rows: [], rowCount: 0 };
  };

  const client = {
    query,
    release: () => {},
  };

  return {
    pool: {
      query,
      connect: async () => client,
    } as any,
    runs,
  };
}

describe('Custom Steps 沙盒、单槽位滑窗队列与零干扰回归 (T3)', () => {
  let prevQueueMode: string | undefined;
  let tempRoot: string;

  beforeEach(() => {
    prevQueueMode = process.env.EXECUTION_QUEUE_MODE;
    process.env.EXECUTION_QUEUE_MODE = 'local';
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'custom-steps-test-')));
  });

  afterEach(() => {
    if (prevQueueMode === undefined) delete process.env.EXECUTION_QUEUE_MODE;
    else process.env.EXECUTION_QUEUE_MODE = prevQueueMode;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('沙盒目录守卫：正常创建隔离目录，拦截非法段与符号链接越界', async () => {
    const wfId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const { sandboxDir } = await prepareCagedDirectories(tempRoot, wfId, 'ALE', 'ale_verify_gate', runId);
    expect(sandboxDir.startsWith(tempRoot)).toBe(true);

    await expect(prepareCagedDirectories(tempRoot, wfId, '../escape', 'step', runId)).rejects.toThrow(/非法沙盒路径段/);

    // 构造符号链接逃逸尝试
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'outside-escape-')));
    try {
      const wf2 = crypto.randomUUID();
      const parentDir = join(tempRoot, wf2, 'custom-steps');
      mkdirSync(parentDir, { recursive: true });
      symlinkSync(outside, join(parentDir, 'ALE'));
      await expect(prepareCagedDirectories(tempRoot, wf2, 'ALE', 'ale_verify_gate', runId)).rejects.toThrow(/符号链接越界/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('老项目零影响：豆包与 Work 的 inputDigest 字节级完全不变，门控与失效函数 0 次 SQL 查询', async () => {
    const baseFrozen = {
      title: '测试合同审查',
      project_name: '豆包高经济价值 - 第八期',
      materials: [{ id: 'm1', sha256: '1'.repeat(64) }],
      project_prompt: {
        workspace_path: '/tmp/ws',
        skill_path: '/tmp/ws/skill',
        source_digest: '2'.repeat(64),
        files: [{ path: 'SKILL.md', sha256: '3'.repeat(64), size_bytes: 120 }],
      },
    };
    const digestWithoutCustom = inputDigest(baseFrozen);
    const digestWithUndefinedCustom = inputDigest({ ...baseFrozen, custom_before_gates: undefined });
    expect(digestWithUndefinedCustom).toBe(digestWithoutCustom);

    const reg = new CustomStepRegistry();
    reg.registerProject(
      'ALE',
      defineProjectCustomSteps('ALE', [
        {
          step_key: 'ale_gate',
          name: 'ALE门禁',
          description: 'desc',
          anchor: { ordinal: 4, placement: 'after', order: 1 },
          mode: 'queued_single',
          lane: 'internal',
          blocks_downstream_ordinal: 8,
          executeRun: async () => ({ ok: true }),
        },
      ]),
    );

    const throwingDb = {
      query: async () => {
        throw new Error('老项目绝不应触发任何 custom_step_runs 查询');
      },
    };

    for (const project of ['豆包高经济价值', 'Work法律全场景', '豆包高经济价值 - 第八期', 'Work法律全场景 - 第二期']) {
      await expect(
        assertBeforePublishCustomStepsReady(throwingDb, reg, project, crypto.randomUUID(), 'dig'),
      ).resolves.toBeUndefined();
      await expect(
        invalidateDownstreamCustomSteps(throwingDb, tempRoot, reg, project, crypto.randomUUID(), 4),
      ).resolves.toBeUndefined();
    }
  });

  test('单槽位滑窗队列 + 早停自动撤单 + 归档门控与重出题失效全链路', async () => {
    const workflowId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const authorAttempt = {
      id: crypto.randomUUID(),
      status: 'succeeded',
      input: { digest: 'in-1' },
      result: {
        question: '请核算工程变更总价',
        question_version: 'qv-1',
        rubric: [{ id: 'C01' }],
        rubric_version: 'rv-1',
        attachment_ids: [],
      },
    };
    const digest = computeAuthoringSourceDigest(authorAttempt);
    const fake = createFakeCustomStepPool({
      workflowId,
      projectId,
      parentName: 'ALE',
      authorAttempt,
    });

    const reg = new CustomStepRegistry();
    reg.registerProject(
      'ALE',
      defineProjectCustomSteps('ALE', [
        {
          step_key: 'ale_verify_mock',
          name: 'ALE 反例硬筛',
          description: '0 槽硬筛',
          anchor: { ordinal: 4, placement: 'after', order: 1 },
          mode: 'queued_single',
          lane: 'internal',
          blocks_downstream_ordinal: 8,
          executeRun: async () => ({ verified: true }),
        },
        {
          step_key: 'ale_cal_mock',
          name: 'ALE 抽测标定',
          description: '单槽子运行标定',
          anchor: { ordinal: 4, placement: 'after', order: 2 },
          mode: 'queued_subruns',
          lane: 'agent',
          max_parallel_subruns: 2,
          blocks_downstream_ordinal: 8,
          allow_explicit_pilot_skip: true,
          planSubRuns: ({ sub_runs }) => {
            const keys = ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04'];
            const passes = sub_runs.filter((r) => r.status === 'succeeded' && r.result?.run_success === true).length;
            if (passes > 2) {
              return {
                action: 'early_stop_failed',
                progress_label: '通过过多早停',
                reason: '3连过超过上限2，自动早停',
                cancel_waiting_sub_runs: true,
              };
            }
            const existingSet = new Set(sub_runs.map((r) => r.sub_run_key));
            const missing = keys.filter((k) => !existingSet.has(k)).map((sub_run_key) => ({ sub_run_key }));
            if (missing.length > 0) {
              return { action: 'enqueue', progress_label: `进度 ${sub_runs.length}/4`, next_sub_runs: missing };
            }
            if (sub_runs.some((r) => r.status === 'waiting' || r.status === 'running')) {
              return { action: 'wait', progress_label: '等待运行结束' };
            }
            return { action: 'succeeded', progress_label: '完成', summary: { passes } };
          },
          // 模拟前 3 次全过 -> 第 3 次结算后应自动早停并撤掉第 4 次排队！
          executeRun: async () => ({ run_success: true, weighted_score: 0.95 }),
        },
      ]),
    );

    const q = localQueue(tempRoot);

    // 1. 未跑前置步骤前，归档被拦截（409），且不能跳过第 1 步直接跑第 2 步
    await expect(assertBeforePublishCustomStepsReady(fake.pool, reg, 'ALE', workflowId, digest)).rejects.toThrow(/ALE 反例硬筛/);
    await expect(
      withLocalQueueRoot(tempRoot, () => enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_cal_mock')),
    ).rejects.toThrow(/须先通过前置定制步骤：ALE 反例硬筛/);

    // 2. 派发并执行第 1 步（internal 通道）
    const step1 = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_verify_mock'),
    );
    expect(step1.enqueued_ids).toHaveLength(1);
    q.confirm(step1.enqueued_ids[0]!, 4);
    const job1 = q.claim('internal');
    expect(job1?.id).toBe(step1.enqueued_ids[0]);
    await withLocalExecution(q, job1!, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(job1!.id, job1!.lease!, 'committed');

    // 此时若显式开启 pilot_skip_optional，可放行试包；默认严格模式仍拦截未完成标定
    await expect(assertBeforePublishCustomStepsReady(fake.pool, reg, 'ALE', workflowId, digest)).rejects.toThrow(/ALE 抽测标定/);
    await expect(
      assertBeforePublishCustomStepsReady(fake.pool, reg, 'ALE', workflowId, digest, { pilot_skip_optional: true }),
    ).resolves.toBeUndefined();

    // 3. 派发第 2 步（总共 4 轮，但 max_parallel_subruns=2 -> 初始只允许入队 2 个单槽位任务！）
    const step2 = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_cal_mock'),
    );
    expect(step2.enqueued_ids).toHaveLength(2);
    expect(fake.runs.filter((r) => r.step_key === 'ale_cal_mock').map((r) => r.sub_run_key)).toEqual([
      'cal_run_01',
      'cal_run_02',
    ]);

    // 确认并顺序消费 cal_run_01 -> 结算后自动补位入队 cal_run_03（保持滑窗 <= 2）
    for (const id of step2.enqueued_ids) q.confirm(id, 4);
    const subJob1 = q.claim('agent')!;
    await withLocalExecution(q, subJob1, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(subJob1.id, subJob1.lease!, 'committed');

    const run3Row = fake.runs.find((r) => r.sub_run_key === 'cal_run_03');
    expect(run3Row).toBeDefined();
    q.confirm(run3Row!.id, 4);

    // 消费 cal_run_02 -> 自动补位入队 cal_run_04
    const subJob2 = q.claim('agent')!;
    await withLocalExecution(q, subJob2, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(subJob2.id, subJob2.lease!, 'committed');

    const run4Row = fake.runs.find((r) => r.sub_run_key === 'cal_run_04');
    expect(run4Row?.status).toBe('waiting');
    q.confirm(run4Row!.id, 4);

    // 消费 cal_run_03（第 3 次通过 > 上限 2）-> 触发早停，自动将排队中的 cal_run_04 取消！
    const subJob3 = q.claim('agent')!;
    await withLocalExecution(q, subJob3, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(subJob3.id, subJob3.lease!, 'committed');

    expect(run4Row?.status).toBe('cancelled');
    expect(q.get(run4Row!.id)?.cancel_requested).toBe(1);

    // 4. 验证上游重新出题时，invalidateDownstreamCustomSteps 自动清理残余状态
    fake.runs.push({
      ...run4Row!,
      id: crypto.randomUUID(),
      sub_run_key: 'cal_run_99',
      status: 'waiting',
    });
    await invalidateDownstreamCustomSteps(fake.pool, tempRoot, reg, 'ALE', workflowId, 4);
    expect(fake.runs.find((r) => r.sub_run_key === 'cal_run_99')?.status).toBe('skipped');
  });

  test('resolveParallelCap 与 formal_8plus1 11 路同发：不截断为 8 且严格受 MAX_ALLOWED_PARALLEL_SUBRUNS=12 约束', async () => {
    const baseDef: CustomStepDefinition = {
      project_key: 'ALE',
      step_key: 'ale_calibrate_8plus1',
      name: 'ALE 8+1 标定',
      description: 'desc',
      anchor: { ordinal: 4, placement: 'after', order: 2 },
      mode: 'queued_subruns',
      lane: 'agent',
      max_parallel_subruns: 12,
      planSubRuns: () => ({ action: 'wait', progress_label: 'wait' }),
      executeRun: async () => ({ run_success: false }),
    };

    expect(resolveParallelCap(baseDef, { preset: 'formal_8plus1' })).toBe(12);
    expect(resolveParallelCap({ ...baseDef, max_parallel_subruns: undefined }, { preset: 'formal_8plus1' })).toBe(12);
    expect(resolveParallelCap({ ...baseDef, max_parallel_subruns: 11 }, { preset: 'formal_8plus1' })).toBe(11);
    expect(resolveParallelCap(baseDef, { preset: 'formal_8plus1', max_parallel_subruns: 11 })).toBe(11);
    expect(resolveParallelCap(baseDef, { preset: 'formal_8plus1', max_parallel_subruns: 99 })).toBe(
      MAX_ALLOWED_PARALLEL_SUBRUNS,
    );
    expect(resolveParallelCap(baseDef, { preset: 'sample_5' })).toBe(5);
    expect(resolveParallelCap(baseDef, { preset: 'sample_3' })).toBe(3);

    // 未传 preset 时优先取 ui_presets[0].default_parallel_slots；未声明 ui_presets 时回退至 max_parallel_subruns ?? 8
    const defWithUiPresets: CustomStepDefinition = {
      ...baseDef,
      max_parallel_subruns: 12,
      ui_presets: [
        { value: 'formal_5', title: '正式 5 路', default_parallel_slots: 5, total_units: 5 },
        { value: 'formal_5plus1', title: '正式 5+1', default_parallel_slots: 6, total_units: 6 },
      ],
    };
    expect(resolveParallelCap(defWithUiPresets)).toBe(5);
    expect(resolveParallelCap(defWithUiPresets, {})).toBe(5);
    expect(resolveParallelCap(defWithUiPresets, { preset: '   ' })).toBe(5);
    expect(resolveParallelCap(defWithUiPresets, { preset: 'formal_5plus1' })).toBe(6);
    expect(resolveParallelCap(defWithUiPresets, { max_parallel_subruns: 8 })).toBe(8);
    expect(resolveParallelCap({ ...baseDef, ui_presets: [], max_parallel_subruns: undefined })).toBe(8);
    expect(resolveParallelCap({ ...baseDef, ui_presets: undefined, max_parallel_subruns: 10 })).toBe(10);

    // 端到端验证：formal_8plus1 首轮规划 8 路标定 + 3 路示范 = 11 路时一次全量入队，不被截断为 8
    const prevAgentConc = process.env.AGENT_CONCURRENCY;
    process.env.AGENT_CONCURRENCY = '12';
    try {
      const workflowId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      const authorAttempt = {
        id: crypto.randomUUID(),
        status: 'succeeded',
        input: { digest: 'in-8p3' },
        result: {
          question: '请核算 8+3 并发题',
          question_version: 'qv-8p3',
          rubric: [{ id: 'C01' }],
          rubric_version: 'rv-8p3',
          attachment_ids: [],
        },
      };
      const fake = createFakeCustomStepPool({
        workflowId,
        projectId,
        parentName: 'ALE',
        authorAttempt,
      });

      const elevenKeys = [
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
        'cal_run_06',
        'cal_run_07',
        'cal_run_08',
        'demo_run_01',
        'demo_run_02',
        'demo_run_03',
      ];
      const reg = new CustomStepRegistry();
      reg.registerProject(
        'ALE',
        defineProjectCustomSteps('ALE', [
          {
            ...baseDef,
            planSubRuns: ({ sub_runs }) => {
              const seen = new Set(sub_runs.map((r) => r.sub_run_key));
              const next = elevenKeys.filter((k) => !seen.has(k)).map((sub_run_key) => ({ sub_run_key }));
              return next.length
                ? { action: 'enqueue', progress_label: '首轮 8+3 并发', next_sub_runs: next }
                : { action: 'wait', progress_label: '等待中' };
            },
          },
        ]),
      );

      const enqueued = await withLocalQueueRoot(tempRoot, () =>
        enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_calibrate_8plus1', { preset: 'formal_8plus1' }),
      );
      expect(enqueued.enqueued_ids).toHaveLength(11);
      expect(fake.runs.map((r) => r.sub_run_key)).toEqual(elevenKeys);

      // 不带 preset 直接调用 enqueueCustomStep 时，默认并发窗口严格跟随 ui_presets[0].default_parallel_slots = 5（而非 max_parallel_subruns = 12）
      const wfDefaultCap = crypto.randomUUID();
      const fakeDefaultCap = createFakeCustomStepPool({
        workflowId: wfDefaultCap,
        projectId,
        parentName: 'ALE',
        authorAttempt,
      });
      const regDefaultCap = new CustomStepRegistry();
      regDefaultCap.registerProject(
        'ALE',
        defineProjectCustomSteps('ALE', [
          {
            ...defWithUiPresets,
            planSubRuns: ({ sub_runs }) => {
              const seen = new Set(sub_runs.map((r) => r.sub_run_key));
              const next = elevenKeys.slice(0, 6).filter((k) => !seen.has(k)).map((sub_run_key) => ({ sub_run_key }));
              return next.length
                ? { action: 'enqueue', progress_label: '默认首项预设 5 槽', next_sub_runs: next }
                : { action: 'wait', progress_label: '等待中' };
            },
          },
        ]),
      );
      const defaultEnq = await withLocalQueueRoot(tempRoot, () =>
        enqueueCustomStep(fakeDefaultCap.pool, tempRoot, regDefaultCap, wfDefaultCap, 'ale_calibrate_8plus1'),
      );
      expect(defaultEnq.enqueued_ids).toHaveLength(5);
      expect(fakeDefaultCap.runs.map((r) => r.sub_run_key)).toEqual(elevenKeys.slice(0, 5));
    } finally {
      if (prevAgentConc === undefined) delete process.env.AGENT_CONCURRENCY;
      else process.env.AGENT_CONCURRENCY = prevAgentConc;
    }
  });

  test('低并发机器（AGENT_CONCURRENCY=2）下 5+1（6 槽）原子全量入队不丢单、严格 1 Agent = 1 槽位消费且支持 regrade_only 保留原轨迹', async () => {
    const prevAgentConc = process.env.AGENT_CONCURRENCY;
    process.env.AGENT_CONCURRENCY = '2';
    try {
      const workflowId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      const authorAttempt = {
        id: crypto.randomUUID(),
        status: 'succeeded',
        input: { digest: 'in-5p1' },
        result: {
          question: '请核算 5+1 标定题',
          question_version: 'qv-5p1',
          rubric: [{ id: 'C01' }],
          rubric_version: 'rv-5p1',
          attachment_ids: [],
        },
      };
      const fake = createFakeCustomStepPool({
        workflowId,
        projectId,
        parentName: 'ALE',
        authorAttempt,
      });

      const sixKeys = ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05', 'demo_run_01'];
      const reg = new CustomStepRegistry();
      reg.registerProject(
        'ALE',
        defineProjectCustomSteps('ALE', [
          {
            step_key: 'ale_5p1_mock',
            name: 'ALE 5+1 事务标定',
            description: '5+1=6 槽',
            ui_presets: [{ value: 'formal_5plus1', title: '5+1 标定', default_parallel_slots: 6, total_units: 6 }],
            anchor: { ordinal: 4, placement: 'after', order: 1 },
            mode: 'queued_subruns',
            lane: 'agent',
            max_parallel_subruns: 6,
            planSubRuns: ({ sub_runs, options }) => {
              if (options?.regrade_only === true) {
                const baseDone = sub_runs.filter((r) => !r.sub_run_key.endsWith('__regrade') && r.status === 'succeeded');
                const regrades = sub_runs.filter((r) => r.sub_run_key.endsWith('__regrade'));
                if (!baseDone.length) return { action: 'failed', reason: '原轨迹缺失', progress_label: '失败' };
                const seen = new Set(regrades.map((r) => r.sub_run_key));
                const missing = baseDone
                  .filter((b) => !seen.has(`${b.sub_run_key}__regrade`))
                  .map((b) => ({ sub_run_key: `${b.sub_run_key}__regrade` }));
                return missing.length
                  ? { action: 'enqueue', next_sub_runs: missing, progress_label: '离线重评中' }
                  : { action: 'succeeded', progress_label: '重评通过', summary: { regraded: regrades.length } };
              }
              const active = sub_runs.filter((r) => !r.sub_run_key.endsWith('__regrade'));
              const seen = new Set(active.map((r) => r.sub_run_key));
              const next = sixKeys.filter((k) => !seen.has(k)).map((sub_run_key) => ({ sub_run_key }));
              if (next.length) return { action: 'enqueue', next_sub_runs: next, progress_label: '5+1 排队中' };
              if (active.some((r) => r.status === 'waiting' || r.status === 'running')) {
                return { action: 'wait', progress_label: '等待 6 槽收齐' };
              }
              return { action: 'succeeded', progress_label: '5+1 达标', summary: { total: 6 } };
            },
            executeRun: async ({ sub_run_key }) => ({
              passed: true,
              run_success: sub_run_key === 'cal_run_01' || sub_run_key === 'cal_run_02' || sub_run_key === 'demo_run_01',
            }),
          },
        ]),
      );

      const q = localQueue(tempRoot);
      // 模拟普通出题已占满 AGENT_CONCURRENCY=2 的常规等待池
      const busyAuthors = [crypto.randomUUID(), crypto.randomUUID()];
      q.reserveIntents(
        busyAuthors.map((id) => ({ id, kind: 'step' as const, lane: 'agent' as const, route: 'authoring' })),
        { agent: 2 },
      );

      // 即便常规池已满（2/2），5+1 事务组仍原子入队全部 6 个子任务，绝不截断为 1 个或活锁
      const enq = await withLocalQueueRoot(tempRoot, () =>
        enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_5p1_mock', { preset: 'formal_5plus1' }),
      );
      expect(enq.enqueued_ids).toHaveLength(6);
      expect(fake.runs.map((r) => r.sub_run_key)).toEqual(sixKeys);

      for (const id of enq.enqueued_ids) expect(q.get(id)?.state).toBe('queued');
      for (const id of enq.enqueued_ids) {
        const claimed = q.claim('agent', [id])!;
        expect(claimed.id).toBe(id);
        await withLocalExecution(q, claimed, () =>
          runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
        );
        q.finish(claimed.id, claimed.lease!, 'committed');
      }

      // 验证 regrade_only=true 不会把 6 条已完成原轨迹误标为 skipped，而是生成 6 条 __regrade 子任务
      const regradeEnq = await withLocalQueueRoot(tempRoot, () =>
        enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_5p1_mock', {
          preset: 'formal_5plus1',
          regrade_only: true,
        }),
      );
      expect(regradeEnq.enqueued_ids).toHaveLength(6);
      expect(fake.runs.filter((r) => !r.sub_run_key.endsWith('__regrade') && r.status === 'succeeded')).toHaveLength(6);
    } finally {
      if (prevAgentConc === undefined) delete process.env.AGENT_CONCURRENCY;
      else process.env.AGENT_CONCURRENCY = prevAgentConc;
    }
  });

  test('verify_gate 幂等保护、直连 API 即时 confirm、无后缀 regrade_only、reset_failed 护栏、repair_evaluation 版本隔离、抽测门禁与同期同名目录消歧', async () => {
    const workflowId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const authorAttempt = {
      id: crypto.randomUUID(),
      status: 'succeeded',
      input: { digest: 'in-v1' },
      result: {
        question: '请核算供应链碳排成本 v1',
        question_version: 'qv-1',
        rubric: [{ id: 'C01' }],
        rubric_version: 'rv-1',
        attachment_ids: [],
      },
    };
    const fake = createFakeCustomStepPool({
      workflowId,
      projectId,
      parentName: 'ALE',
      authorAttempt,
    });

    let allowPass = false;
    let samplingMode = false;
    const reg = new CustomStepRegistry();
    reg.registerProject(
      'ALE',
      defineProjectCustomSteps('ALE', [
        {
          step_key: 'ale_verify_idem',
          name: 'ALE 硬筛幂等测试',
          description: '0 槽硬筛',
          anchor: { ordinal: 4, placement: 'after', order: 1 },
          mode: 'queued_single',
          lane: 'internal',
          blocks_downstream_ordinal: 8,
          executeRun: async () => ({ passed: true }),
        },
        {
          step_key: 'ale_cal_plain_keys',
          name: 'ALE 无后缀标定',
          description: '直接复用 cal_run_01..03 的标定步骤',
          section_title: '专属质检',
          ui_presets: [{ value: 'sample_3', title: '3路抽测', default_parallel_slots: 3, total_units: 3 }],
          anchor: { ordinal: 4, placement: 'after', order: 2 },
          mode: 'queued_subruns',
          lane: 'agent',
          max_parallel_subruns: 3,
          blocks_downstream_ordinal: 8,
          allow_explicit_pilot_skip: true,
          planSubRuns: ({ sub_runs }) => {
            const active = sub_runs.filter((r) => r.status !== 'skipped');
            const keys = ['cal_run_01', 'cal_run_02', 'cal_run_03'];
            const seen = new Set(active.map((r) => r.sub_run_key));
            const missing = keys.filter((k) => !seen.has(k)).map((sub_run_key) => ({ sub_run_key }));
            if (missing.length > 0) return { action: 'enqueue', next_sub_runs: missing, progress_label: '标定入队' };
            if (active.some((r) => r.status === 'waiting' || r.status === 'running')) {
              return { action: 'wait', progress_label: '运行中' };
            }
            const passes = active.filter((r) => r.result?.run_success === true).length;
            if (passes >= 1) {
              return {
                action: 'succeeded',
                progress_label: '通过',
                summary: {
                  passes,
                  qualification_status: samplingMode ? 'sampling_qualified' : 'formal_qualified',
                },
              };
            }
            return { action: 'failed', reason: '0/3 未达标', progress_label: '失败' };
          },
          executeRun: async () => ({ passed: true, run_success: allowPass }),
        },
      ]),
    );

    const q = localQueue(tempRoot);

    // 1. 直连 API 派发 verify_gate 后无需等 5s 对账，SQLite 立即处于 queued 状态；成功后再次调用幂等短路返回
    const gateEnq = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_verify_idem'),
    );
    expect(gateEnq.enqueued_ids).toHaveLength(1);
    expect(q.get(gateEnq.enqueued_ids[0]!)?.state).toBe('queued');
    const gateClaim = q.claim('internal')!;
    await withLocalExecution(q, gateClaim, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(gateClaim.id, gateClaim.lease!, 'committed');

    const gateIdem = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_verify_idem'),
    );
    expect(gateIdem).toEqual({ enqueued_ids: [], status: 'succeeded', progress_label: '检查通过' });

    // 2. 跑 3 路失败后，单传 regrade_only=true（不传 reset_failed）不抛 409，自动归档旧行并入队离线重评
    const cal1 = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_cal_plain_keys'),
    );
    expect(cal1.enqueued_ids).toHaveLength(3);
    for (const id of cal1.enqueued_ids) {
      expect(q.get(id)?.state).toBe('queued');
      const lease = q.claim('agent', [id])!;
      await withLocalExecution(q, lease, () =>
        runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
      );
      q.finish(lease.id, lease.lease!, 'committed');
    }

    // 保存 v1 的 repair_evaluation
    await saveCustomStepRepairEvaluation(fake.pool, reg, workflowId, 'ale_cal_plain_keys', {
      verdict: 'needs_grader_patch',
      recommended_scope: 'grader_only_regrade',
      failed_criteria_hotspots: [],
      action_items: ['放宽浮点误差至 1e-4'],
    });
    expect((await readLatestCustomRepairEvaluation(fake.pool, reg, 'ALE', workflowId))?.action_items).toEqual([
      '放宽浮点误差至 1e-4',
    ]);

    allowPass = true;
    samplingMode = true;
    const regrade = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_cal_plain_keys', { regrade_only: true }),
    );
    expect(regrade.enqueued_ids).toHaveLength(3);
    for (const id of regrade.enqueued_ids) {
      const lease = q.claim('agent', [id])!;
      await withLocalExecution(q, lease, () =>
        runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
      );
      q.finish(lease.id, lease.lease!, 'committed');
    }

    // 3. reset_failed=true 在已 succeeded 时（无 force=true）绝不误清空已通过记录
    const safeReset = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_cal_plain_keys', { reset_failed: true }),
    );
    expect(safeReset.status).toBe('succeeded');
    expect(safeReset.enqueued_ids).toEqual([]);

    // 4. sampling_qualified 在正式归档时被拦截，仅 pilot_skip_optional=true 放行
    const v1Digest = computeAuthoringSourceDigest(authorAttempt);
    await expect(assertBeforePublishCustomStepsReady(fake.pool, reg, 'ALE', workflowId, v1Digest)).rejects.toThrow(
      /当前仅完成抽测档位/,
    );
    await expect(
      assertBeforePublishCustomStepsReady(fake.pool, reg, 'ALE', workflowId, v1Digest, { pilot_skip_optional: true }),
    ).resolves.toBeUndefined();

    // 5. 当题目升级到 v2 后，readLatestCustomRepairEvaluation 不再泄漏 v1 的旧 repair_evaluation
    authorAttempt.id = crypto.randomUUID();
    authorAttempt.result.question_version = 'qv-2';
    expect(await readLatestCustomRepairEvaluation(fake.pool, reg, 'ALE', workflowId)).toBeUndefined();

    // 6. 验证 GET /api/projects/:id/custom-steps 路由元数据
    const { Hono } = await import('hono');
    const app = new Hono();
    const routePool = {
      ...fake.pool,
      query: async (sql: string, params: any[]) => {
        if (sql.includes('FROM ai_distill.projects WHERE id = $1')) {
          return { rows: [{ id: projectId, name: 'ALE - 第一期', parent_name: 'ALE' }], rowCount: 1 };
        }
        return fake.pool.query(sql, params);
      },
    } as any;
    registerCustomStepRoutes(app, routePool, tempRoot, reg);
    const res = await app.request(`/api/projects/${projectId}/custom-steps`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.project_key).toBe('ALE');
    expect(body.steps).toHaveLength(2);
    expect(body.steps[1].ui_presets[0].value).toBe('sample_3');

    // 7. 验证同期同名工作流导出目录消歧：首题保留原名，碰撞后题追加 [8位ID]，唯一题名零变化
    const { resolveWorkflowExportQuestionLabel } = await import('../materials/redacted-docx-export');
    const wfFirst = '11111111-aaaa-4111-8111-111111111111';
    const wfSecond = '22222222-bbbb-4222-8222-222222222222';
    const wfUnique = '33333333-cccc-4333-8333-333333333333';
    const mockWfDb = {
      query: async () => ({
        rows: [
          { id: wfFirst, title: '同名题目', source_key: null },
          { id: wfSecond, title: '同名题目', source_key: null },
          { id: wfUnique, title: '独立题目', source_key: null },
        ],
      }),
    };
    expect(
      await resolveWorkflowExportQuestionLabel(mockWfDb, {
        id: wfFirst,
        project_id: projectId,
        phase_name: '第一期',
        source_key: null,
        title: '同名题目',
      }),
    ).toBe('同名题目');
    expect(
      await resolveWorkflowExportQuestionLabel(mockWfDb, {
        id: wfSecond,
        project_id: projectId,
        phase_name: '第一期',
        source_key: null,
        title: '同名题目',
      }),
    ).toBe('同名题目 [22222222]');
    expect(
      await resolveWorkflowExportQuestionLabel(mockWfDb, {
        id: wfUnique,
        project_id: projectId,
        phase_name: '第一期',
        source_key: null,
        title: '独立题目',
      }),
    ).toBe('独立题目');
  });

  test('2nd-wave 续派防丢单（队列满载仍保底入队 + bind 先于 confirm + deriveStepSummary=waiting）、reset_failed 清理 staged 旧运行及软删防漂移', async () => {
    const workflowId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    let step4Status = 'succeeded';
    const authorAttempt = {
      id: crypto.randomUUID(),
      status: 'succeeded',
      input: { digest: 'in-wave2' },
      result: {
        question: '请核算两波续派题',
        question_version: 'qv-wave2',
        rubric: [{ id: 'C01' }],
        rubric_version: 'rv-wave2',
        attachment_ids: [],
      },
    };
    const baseFake = createFakeCustomStepPool({
      workflowId,
      projectId,
      parentName: 'ALE',
      authorAttempt,
    });
    const origQuery = baseFake.pool.query;
    const customQuery = async (sql: any, params: any[] = []) => {
      const s = typeof sql === 'string' ? sql : String(sql.text ?? '');
      if (s.includes('FROM ai_distill.steps s') && s.includes('JOIN ai_distill.step_attempts a')) {
        return { rows: step4Status === 'succeeded' ? [authorAttempt] : [], rowCount: step4Status === 'succeeded' ? 1 : 0 };
      }
      if (s.includes('FROM ai_distill.steps') && s.includes('ordinal=4')) {
        return { rows: [{ status: step4Status }], rowCount: 1 };
      }
      if (s.includes('FROM ai_distill.steps s') && s.includes('LEFT JOIN LATERAL')) {
        return {
          rows: [{ ...authorAttempt, step_status: step4Status }],
          rowCount: 1,
        };
      }
      return origQuery(sql, params);
    };
    const pool = {
      query: customQuery,
      connect: async () => ({ query: customQuery, release: () => {} }),
    } as any;

    const reg = new CustomStepRegistry();
    reg.registerProject(
      'ALE',
      defineProjectCustomSteps('ALE', [
        {
          step_key: 'ale_two_wave_mock',
          name: 'ALE 两波续派验证',
          description: '第 1 波结束后必须派生 demo_run_02',
          anchor: { ordinal: 4, placement: 'after', order: 1 },
          mode: 'queued_subruns',
          lane: 'agent',
          max_parallel_subruns: 2,
          planSubRuns: ({ sub_runs }) => {
            const active = sub_runs.filter((r) => r.status !== 'skipped');
            const seen = new Set(active.map((r) => r.sub_run_key));
            if (!seen.has('demo_run_01')) {
              return { action: 'enqueue', next_sub_runs: [{ sub_run_key: 'demo_run_01' }], progress_label: '第 1 波' };
            }
            const first = active.find((r) => r.sub_run_key === 'demo_run_01');
            if (first && (first.status === 'waiting' || first.status === 'running')) {
              return { action: 'wait', progress_label: '等待第 1 波' };
            }
            if (!seen.has('demo_run_02')) {
              return { action: 'enqueue', next_sub_runs: [{ sub_run_key: 'demo_run_02' }], progress_label: '第 2 波补跑' };
            }
            const second = active.find((r) => r.sub_run_key === 'demo_run_02');
            if (second && (second.status === 'waiting' || second.status === 'running')) {
              return { action: 'wait', progress_label: '等待第 2 波' };
            }
            return second?.result?.run_success
              ? { action: 'succeeded', progress_label: '两波通过', summary: { wave: 2 } }
              : { action: 'failed', reason: '第 2 波未过', progress_label: '失败' };
          },
          executeRun: async ({ sub_run_key }) => ({
            passed: true,
            run_success: sub_run_key === 'demo_run_02',
          }),
        },
      ]),
    );

    const { listWorkflowCustomSteps } = await import('./jobs');
    const { localGroupQueueLimits } = await import('../execution-queue/runtime');
    const { BatchStore } = await import('../batch-dispatch/store');
    const { validateManifest } = await import('../batch-dispatch/manifest');
    const q = localQueue(tempRoot);
    const bs = new BatchStore(q.db);
    const batchId = crypto.randomUUID();
    bs.start(
      validateManifest({
        version: 1,
        id: batchId,
        limits: { agent: 2, waiting: 4, delivery: 1 },
        tasks: [{ id: 'cal1', type: 'custom_step', input: { project_id: projectId, workflow_id: workflowId, step_key: 'ale_two_wave_mock' } }],
      }),
    );

    // 1) 启动第 1 波 demo_run_01 并绑定 dispatch_task_jobs
    const wave1 = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(pool, tempRoot, reg, workflowId, 'ale_two_wave_mock'),
    );
    expect(wave1.enqueued_ids).toHaveLength(1);
    bs.bindJobs(batchId, 'cal1', wave1.enqueued_ids);

    // 2) 将本机 groupQueueLimits 全部塞满（available = 0），验证第 1 波最后活跃子任务完结时绝不丢弃 demo_run_02！
    const groupCap = localGroupQueueLimits(q).agent;
    const fillerCount = q.capacity('agent', groupCap).available;
    const fillers = Array.from({ length: fillerCount }, () => crypto.randomUUID());
    q.reserveIntents(
      fillers.map((id) => ({ id, kind: 'custom_step' as const, lane: 'agent' as const, route: 'custom_step' })),
      { agent: groupCap },
    );
    for (const fid of fillers) q.confirm(fid, groupCap);
    expect(q.capacity('agent', groupCap).available).toBe(0);

    // 监控 spawnedIds 的 dispatch_task_jobs 绑定顺序严格先于 q.confirm
    let childBoundBeforeConfirm = false;
    const origConfirm = q.confirm.bind(q);
    q.confirm = ((id: string, limit?: number) => {
      if (id !== wave1.enqueued_ids[0]) {
        const link = q.db.query('SELECT 1 FROM dispatch_task_jobs WHERE batch=? AND task=? AND job=?').get(batchId, 'cal1', id);
        childBoundBeforeConfirm = Boolean(link);
      }
      return origConfirm(id, limit);
    }) as typeof q.confirm;

    const lease1 = q.claim('agent', [wave1.enqueued_ids[0]!])!;
    // 领取后队列减少 1 个 queued，再补 1 个 filler 确保在 runNextCustomStep 结算瞬间 queueAvailable === 0！
    const extraFiller = crypto.randomUUID();
    q.reserveIntents([{ id: extraFiller, kind: 'custom_step', lane: 'agent', route: 'custom_step' }], { agent: groupCap });
    q.confirm(extraFiller, groupCap);
    expect(q.capacity('agent', groupCap).available).toBe(0);

    await withLocalExecution(q, lease1, () =>
      runNextCustomStep(pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(lease1.id, lease1.lease!, 'committed');
    q.confirm = origConfirm;

    const wave2Row = baseFake.runs.find((r) => r.sub_run_key === 'demo_run_02');
    expect(wave2Row).toBeDefined();
    expect(childBoundBeforeConfirm).toBe(true);
    expect(q.get(wave2Row!.id)?.state).toBe('queued');

    // 验证 deriveStepSummary：即便模拟 wave2 尚未入库的纯已完结第 1 波快照（action === 'enqueue'），状态也是 waiting 而非 not_started
    const onlyWave1 = baseFake.runs.filter((r) => r.sub_run_key === 'demo_run_01');
    const savedRuns = [...baseFake.runs];
    baseFake.runs.splice(0, baseFake.runs.length, ...onlyWave1);
    const midView = await listWorkflowCustomSteps(pool, reg, workflowId);
    expect(midView.steps[0]?.status).toBe('waiting');
    baseFake.runs.splice(0, baseFake.runs.length, ...savedRuns);

    // 清理 fillers
    for (const fid of [...fillers, extraFiller]) q.cancel(fid);

    // 3) 验证 steps[4].status 变为 waiting（如 PATCH /authoring-direction 重置）时，runNextCustomStep 自动跳过旧定制步骤
    step4Status = 'waiting';
    const lease2 = q.claim('agent', [wave2Row!.id])!;
    await withLocalExecution(q, lease2, () =>
      runNextCustomStep(pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(lease2.id, lease2.lease!, 'stale');
    expect(wave2Row?.status).toBe('skipped');
    step4Status = 'succeeded';

    // 4) 验证 reset_failed=true 自动清理 staged/tasks/<id>/{runs,jobs,trajectories,control_trajectories,evidence} 并保留 task.json/instruction.md/tests/
    const stagedTaskDir = join(tempRoot, workflowId, 'custom-steps', 'ALE', 'staged', 'tasks', 'TASK-001');
    for (const sub of ['runs/pilot_codex_01', 'jobs/j1', 'trajectories/t1', 'control_trajectories/ct1', 'evidence/e1', 'tests']) {
      mkdirSync(join(stagedTaskDir, sub), { recursive: true });
    }
    const { writeFileSync, existsSync } = await import('node:fs');
    writeFileSync(join(stagedTaskDir, 'task.json'), '{"id":"TASK-001"}');
    writeFileSync(join(stagedTaskDir, 'instruction.md'), '# 题面');
    writeFileSync(join(stagedTaskDir, 'tests', 'grade.py'), 'print(1)');
    writeFileSync(join(stagedTaskDir, 'runs', 'pilot_codex_01', 'result.json'), '{}');

    // 将 demo_run_02 置为 failed 以模拟失败后 reset_failed 重跑
    wave2Row!.status = 'failed';
    const resetEnq = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(pool, tempRoot, reg, workflowId, 'ale_two_wave_mock', { reset_failed: true }),
    );
    expect(resetEnq.enqueued_ids).toHaveLength(1);
    for (const removedSub of ['runs', 'jobs', 'trajectories', 'control_trajectories', 'evidence']) {
      expect(existsSync(join(stagedTaskDir, removedSub))).toBe(false);
    }
    expect(existsSync(join(stagedTaskDir, 'task.json'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, 'instruction.md'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, 'tests', 'grade.py'))).toBe(true);

    // 5) 验证 resolveWorkflowExportQuestionLabel 查询不含 deleted_at IS NULL，软删首题不引发后题导出目录漂移
    const { resolveWorkflowExportQuestionLabel } = await import('../materials/redacted-docx-export');
    const capturedSqls: string[] = [];
    const wfDeletedFirst = '11111111-1111-4111-8111-aaaaaaaaaaaa';
    const wfActiveSecond = '22222222-2222-4222-8222-bbbbbbbbbbbb';
    const softDeleteDb = {
      query: async (sql: string) => {
        capturedSqls.push(sql);
        return {
          rows: [
            { id: wfDeletedFirst, title: '碰撞标题', source_key: null },
            { id: wfActiveSecond, title: '碰撞标题', source_key: null },
          ],
        };
      },
    };
    const secondLabel = await resolveWorkflowExportQuestionLabel(softDeleteDb, {
      id: wfActiveSecond,
      project_id: projectId,
      phase_name: '第一期',
      source_key: null,
      title: '碰撞标题',
    });
    expect(capturedSqls[0]).not.toContain('deleted_at');
    expect(secondLabel).toBe('碰撞标题 [22222222]');
  });

  test('P1-1 & P1-4 回归：跨进程 group_epoch 生成/续派继承/重置隔离 + 半截取消态无后缀 regrade_only 全量重评不漏槽', async () => {
    const workflowId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const authorAttempt = {
      id: crypto.randomUUID(),
      status: 'succeeded',
      input: { digest: 'in-p1-epoch-regrade' },
      result: {
        question: '请核算跨期套保净敞口',
        question_version: 'qv-p1',
        rubric: [{ id: 'C01' }],
        rubric_version: 'rv-p1',
        attachment_ids: [],
      },
    };
    const fake = createFakeCustomStepPool({
      workflowId,
      projectId,
      parentName: 'ALE',
      authorAttempt,
    });

    let graderFixed = false;
    const regradedKeysSeen: string[] = [];
    const fiveKeys = ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05'];

    const reg = new CustomStepRegistry();
    reg.registerProject(
      'ALE',
      defineProjectCustomSteps('ALE', [
        {
          step_key: 'ale_p1_half_cancel',
          name: 'ALE 半截取消重评与 Epoch 验证',
          description: '验证无 __regrade 后缀步骤在半截取消态执行 regrade_only 全量重评',
          ui_presets: [{ value: 'formal_5', title: '5路标定', default_parallel_slots: 5, total_units: 5 }],
          anchor: { ordinal: 4, placement: 'after', order: 1 },
          mode: 'queued_subruns',
          lane: 'agent',
          max_parallel_subruns: 6,
          planSubRuns: ({ sub_runs, options }) => {
            const relevant = sub_runs.filter((r) => r.status !== 'skipped' && r.status !== 'cancelled');
            const calRuns = relevant.filter((r) => r.sub_run_key.startsWith('cal_run_'));
            const demoRuns = relevant.filter((r) => r.sub_run_key.startsWith('demo_run_'));
            const seenCal = new Set(calRuns.map((r) => r.sub_run_key));
            const missingCal = fiveKeys.filter((k) => !seenCal.has(k)).map((sub_run_key) => ({ sub_run_key }));
            if (missingCal.length > 0) {
              return { action: 'enqueue', next_sub_runs: missingCal, progress_label: '标定入队' };
            }
            if (calRuns.some((r) => r.status === 'waiting' || r.status === 'running')) {
              return { action: 'wait', progress_label: '标定运行中' };
            }
            if (options?.with_two_wave_demo === true) {
              const demoPasses = demoRuns.filter((r) => r.status === 'succeeded' && r.result?.run_success === true).length;
              if (demoPasses === 0 && demoRuns.length < 2) {
                if (demoRuns.some((r) => r.status === 'waiting' || r.status === 'running')) {
                  return { action: 'wait', progress_label: '等待示范波次' };
                }
                const nextDemoKey = `demo_run_0${demoRuns.length + 1}`;
                return { action: 'enqueue', next_sub_runs: [{ sub_run_key: nextDemoKey }], progress_label: '补发示范波次' };
              }
            }
            const passes = calRuns.filter((r) => r.status === 'succeeded' && r.result?.run_success === true).length;
            if (passes >= 1 && passes <= 3) {
              return { action: 'succeeded', progress_label: '正式达标', summary: { passes } };
            }
            return { action: 'failed', reason: `${passes}/5 未达标`, progress_label: '未达标' };
          },
          executeRun: async ({ sub_run_key, run_config }) => {
            if (run_config.regrade_only === true) {
              regradedKeysSeen.push(sub_run_key);
            }
            if (sub_run_key === 'demo_run_01') {
              return { passed: true, run_success: false };
            }
            if (sub_run_key === 'demo_run_02') {
              return { passed: true, run_success: true };
            }
            const isPassSlot = sub_run_key === 'cal_run_01' || sub_run_key === 'cal_run_02';
            return {
              passed: true,
              run_success: graderFixed && isPassSlot,
            };
          },
        },
      ]),
    );

    const { cancelCustomStep } = await import('./jobs');
    const q = localQueue(tempRoot);

    // 1. 首次入队：自动生成唯一 group_epoch，同批 5 个槽位共享同一 epoch
    const enq1 = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_p1_half_cancel', { preset: 'formal_5' }),
    );
    expect(enq1.enqueued_ids).toHaveLength(5);
    const wave1Rows = fake.runs.filter((r) => enq1.enqueued_ids.includes(r.id));
    const epoch1 = String(wave1Rows[0]?.config?.group_epoch ?? '');
    expect(epoch1.length).toBeGreaterThan(10);
    expect(new Set(wave1Rows.map((r) => r.config?.group_epoch))).toEqual(new Set([epoch1]));

    // 仅消费前 2 个槽位（cal_run_01、cal_run_02，因 graderFixed=false 得 run_success=false），随后手动取消剩余 3 个槽位！
    for (const id of enq1.enqueued_ids.slice(0, 2)) {
      const lease = q.claim('agent', [id])!;
      await withLocalExecution(q, lease, () =>
        runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
      );
      q.finish(lease.id, lease.lease!, 'committed');
    }
    const cancelled = await cancelCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_p1_half_cancel');
    expect(cancelled.cancelled_ids).toHaveLength(3);
    expect(fake.runs.filter((r) => r.status === 'succeeded')).toHaveLength(2);
    expect(fake.runs.filter((r) => r.status === 'cancelled')).toHaveLength(3);

    // 2. 修复判分器后在半截取消态执行 regrade_only=true：
    //    绝不能只补发 cal_run_03..05 而漏评已有旧分数的 cal_run_01..02！必须归档旧半截记录并全量入队全部 5 路重评，且换发全新 group_epoch！
    graderFixed = true;
    const regradeEnq = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_p1_half_cancel', {
        preset: 'formal_5',
        regrade_only: true,
        with_two_wave_demo: true,
      }),
    );
    expect(regradeEnq.enqueued_ids).toHaveLength(5);
    expect(wave1Rows.every((r) => r.status === 'skipped')).toBe(true);

    const regradeRows = fake.runs.filter((r) => regradeEnq.enqueued_ids.includes(r.id));
    expect(regradeRows.map((r) => r.sub_run_key)).toEqual(fiveKeys);
    const epoch2 = String(regradeRows[0]?.config?.group_epoch ?? '');
    expect(epoch2.length).toBeGreaterThan(10);
    expect(epoch2).not.toBe(epoch1);
    expect(new Set(regradeRows.map((r) => r.config?.group_epoch))).toEqual(new Set([epoch2]));

    // 消费全部 5 路重评 -> 自动补发 demo_run_01 -> demo_run_01 失败再补发第 2 波 demo_run_02，全部严格继承同一个 epoch2！
    for (const id of regradeEnq.enqueued_ids) {
      const lease = q.claim('agent', [id])!;
      await withLocalExecution(q, lease, () =>
        runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
      );
      q.finish(lease.id, lease.lease!, 'committed');
    }
    expect(regradedKeysSeen).toEqual(fiveKeys);

    const demo1 = fake.runs.find((r) => r.sub_run_key === 'demo_run_01' && r.status === 'waiting');
    expect(demo1).toBeDefined();
    expect(demo1?.config?.group_epoch).toBe(epoch2);
    const leaseDemo1 = q.claim('agent', [demo1!.id])!;
    await withLocalExecution(q, leaseDemo1, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(leaseDemo1.id, leaseDemo1.lease!, 'committed');

    const demo2 = fake.runs.find((r) => r.sub_run_key === 'demo_run_02' && r.status === 'waiting');
    expect(demo2).toBeDefined();
    expect(demo2?.config?.group_epoch).toBe(epoch2);

    // 3. 显式传入 group_epoch 时保留调用方指定值，且 reset_failed+force 生成独立新 epoch
    const leaseDemo2 = q.claim('agent', [demo2!.id])!;
    await withLocalExecution(q, leaseDemo2, () =>
      runNextCustomStep(fake.pool, tempRoot, reg, new AbortController().signal),
    );
    q.finish(leaseDemo2.id, leaseDemo2.lease!, 'committed');

    const explicitEpochEnq = await withLocalQueueRoot(tempRoot, () =>
      enqueueCustomStep(fake.pool, tempRoot, reg, workflowId, 'ale_p1_half_cancel', {
        preset: 'formal_5',
        reset_failed: true,
        force: true,
        group_epoch: 'explicit-caller-epoch-99',
      }),
    );
    expect(explicitEpochEnq.enqueued_ids).toHaveLength(5);
    const explicitRows = fake.runs.filter((r) => explicitEpochEnq.enqueued_ids.includes(r.id));
    expect(new Set(explicitRows.map((r) => r.config?.group_epoch))).toEqual(new Set(['explicit-caller-epoch-99']));
  });
});

test('取消子运行的状态投影保持 cancelled，不能由空队列投影为 waiting', async () => {
  const {deriveStepSummary} = await import('./jobs');
  const {planAleCalibrationSubRuns} = await import('../../projects/阿里ALE/custom-steps/calibrate-8plus1');
  const def = {mode:'queued_subruns', project_key:'ALE', planSubRuns:planAleCalibrationSubRuns} as CustomStepDefinition;
  const runs: any[] = [1,2,3,4,5].map(index => ({id:String(index),sub_run_key:`cal_run_0${index}`,status:'cancelled',config:{preset:'formal_5',complete_all_subruns:true},result:null,error:'用户手动取消定制步骤'}));
  expect(deriveStepSummary(def,'wf','digest',runs).status).toBe('cancelled');
  runs[0] = {...runs[0],status:'succeeded',result:{run_success:false,normalized_score:0}};
  expect(deriveStepSummary(def,'wf','digest',runs).status).toBe('cancelled');
  const generic = {...def, planSubRuns:() => ({action:'enqueue',next_sub_runs:[],progress_label:'queue'})} as CustomStepDefinition;
  expect(deriveStepSummary(generic,'wf','digest',runs).status).toBe('cancelled');
});
