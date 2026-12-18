/**
 * 被测对象：`projects/ALE/custom-steps/`（前置输入哈希锁、Rubric 防误杀与防剧透/M10 门控、灵活 3/5/8+3 并发标定编排器）。
 * 验证边界：各档位（sample_3 / sample_5 / formal_8plus1 / custom）的 8+3 同发、两波回退、早停撤单、示范先过等待标定完结及首波全败自动补发第二波。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_ALLOWED_PARALLEL_SUBRUNS,
  validateRepairEvaluationJson,
  type RecordedSubRun,
} from '../../../server/custom-steps/contract';
import { prepare as prepareAleArchive } from '../scripts/archive';
import { sha256Hex } from '../scripts/contracts';
import { deliverFromWorkbench } from '../scripts/delivery';
import { verifyTaskDirectory } from '../scripts/verify-task';
import {
  buildAleCalibrationRepairEvaluation,
  ensureOrderV2ContainerSmoke,
  ensureOrderV2ImageTag,
  executeAleCalibrationSubRun,
  getAleCalibrationTrackerStatsForTest,
  planAleCalibrationSubRuns,
  pruneStaleAleCalibrationGroups,
  resolveAleCalibrationPolicy,
  triggerInFlightAleCalibrationAbort,
} from './calibrate-8plus1';
import { ALE_CUSTOM_STEPS } from './index';
import { runAlePreAuthoringLock } from './pre-authoring-lock';
import {
  auditAleRubricGateBalance,
  buildAleVerifyRepairEvaluation,
  executeAleVerifyGate,
} from './verify-gate';

function mockSubRun(
  subRunKey: string,
  status: RecordedSubRun['status'],
  runSuccess?: boolean,
  config: Record<string, unknown> = {},
): RecordedSubRun {
  return {
    id: crypto.randomUUID(),
    sub_run_key: subRunKey,
    status,
    config,
    result:
      runSuccess === undefined
        ? null
        : {
            run_success: runSuccess,
            normalized_score: runSuccess ? 1.0 : 0.68,
            weighted_score: runSuccess ? 0.92 : 0.68,
            all_key_gates_passed: runSuccess,
          },
    error: status === 'failed' ? 'boom' : null,
    started_at: new Date().toISOString(),
    finished_at: status === 'waiting' || status === 'running' ? null : new Date().toISOString(),
  };
}

describe('ALE 定制步骤单元验证 (T2)', () => {
  test('ale_pre_authoring_lock：锁定 environment/data/附件N.docx 与确定性 SHA-256（兼容仅哈希摘要输入与正文/分册输入），拒绝空材料', async () => {
    await expect(
      runAlePreAuthoringLock({
        project_id: 'p1',
        project_key: 'ALE',
        workflow_id: 'wf1',
        materials: [],
      }),
    ).rejects.toThrow(/未绑定任何有效来源材料/);

    const sha = 'a'.repeat(64);
    const outSummaryOnly = await runAlePreAuthoringLock({
      project_id: 'p1',
      project_key: 'ALE',
      workflow_id: 'wf1',
      materials: [{ id: 'raw-1', sha256: 'b'.repeat(64) }],
      model_materials: [{ id: 'mod-1', sha256: sha }],
    });
    expect(outSummaryOnly?.frozen_metadata).toMatchObject({
      locked_environment_inputs: [
        {
          index: 1,
          authoring_attachment_name: '附件1.docx',
          environment_input_path: 'environment/data/附件1.docx',
          material_id: 'mod-1',
          format: 'docx',
          source_sha256: sha,
          sha256: sha,
        },
      ],
    });

    const outWithText1 = await runAlePreAuthoringLock({
      project_id: 'p1',
      project_key: 'ALE',
      workflow_id: 'wf1',
      materials: [{ id: 'mod-2', sha256: sha, text: '# 案卷正文\n\n|项目|金额|\n|---|---|\n|本金|1000|\n' }],
    });
    const outWithText2 = await runAlePreAuthoringLock({
      project_id: 'p1',
      project_key: 'ALE',
      workflow_id: 'wf1',
      materials: [{ id: 'mod-2', sha256: sha, text: '# 案卷正文\n\n|项目|金额|\n|---|---|\n|本金|1000|\n' }],
    });
    const locked1 = (outWithText1?.frozen_metadata as any).locked_environment_inputs[0];
    const locked2 = (outWithText2?.frozen_metadata as any).locked_environment_inputs[0];
    expect(locked1.sha256).not.toBe(sha);
    expect(locked1.sha256).toBe(locked2.sha256);
    expect(locked1.source_sha256).toBe(sha);
    expect(locked1.bytes).toBeGreaterThan(1000);

    // 提取、脱敏、整理模式（prepared_documents 含标题）：自动按整理标题锁定 001-<整理标题>.docx
    const outPrepared = await runAlePreAuthoringLock({
      project_id: 'p1',
      project_key: 'ALE',
      workflow_id: 'wf-prep',
      materials: [
        {
          id: 'mod-prep',
          sha256: sha,
          text: '全卷合并正文',
          prepared_documents: [
            { id: 'doc-001', title: '执行申请书', text: '申请执行标的额 1,200 万元。' },
            { id: 'doc-002', title: '财产查询反馈汇总表', text: '查封不动产两处、冻结银行账户三个。' },
          ],
        },
      ],
    });
    const prepMeta = outPrepared?.frozen_metadata as any;
    expect(prepMeta.input_mode).toBe('prepared_docx');
    expect(prepMeta.prepared_document_count).toBe(2);
    expect(prepMeta.locked_environment_inputs.map((i: any) => i.environment_input_path)).toEqual([
      'environment/data/001-执行申请书.docx',
      'environment/data/002-财产查询反馈汇总表.docx',
    ]);
    expect(prepMeta.locked_environment_inputs.map((i: any) => i.authoring_raw_path)).toEqual([
      'input/raw/001-执行申请书.docx',
      'input/raw/002-财产查询反馈汇总表.docx',
    ]);
  });

  test('auditAleRubricGateBalance：仅校验 criteria 非空与正权重总和 > 0，不设启发式 is_key_gate 比例拦截', () => {
    const emptyBad = auditAleRubricGateBalance({ pass_threshold: 1.0, criteria: [] });
    expect(emptyBad.passed).toBe(false);
    expect(emptyBad.warning_or_error).toContain('为空');

    const zeroWeightBad = auditAleRubricGateBalance({
      pass_threshold: 1.0,
      criteria: [{ id: 'C01', weight: 0, is_key_gate: true }],
    });
    expect(zeroWeightBad.passed).toBe(false);

    const allKeyGates = Array.from({ length: 8 }, (_, idx) => ({
      id: `C0${idx + 1}`,
      weight: 0.125,
      is_key_gate: true,
    }));
    const allKeyGatesOk = auditAleRubricGateBalance({ pass_threshold: 1.0, criteria: allKeyGates });
    expect(allKeyGatesOk.passed).toBe(true);
    expect(allKeyGatesOk.key_gates).toBe(8);
    expect(allKeyGatesOk.key_gate_weight_ratio).toBe(1);

    const balancedCriteria = [
      { id: 'C01', weight: 0.25, is_key_gate: true },
      { id: 'C02', weight: 0.25, is_key_gate: true },
      { id: 'C03', weight: 0.2, is_key_gate: true },
      { id: 'C04', weight: 0.3, is_key_gate: false },
    ];
    const good = auditAleRubricGateBalance({ pass_threshold: 1.0, criteria: balancedCriteria });
    expect(good.passed).toBe(true);
    expect(good.key_gates).toBe(3);
    expect(good.total).toBe(4);
    expect(good.key_gate_weight_ratio).toBe(0.7);
  });

  test('sample_3 / sample_5 抽测档位：demo_required=0 自动不发 demo_run，超上限或必败时早停撤单', () => {
    const policy = resolveAleCalibrationPolicy({ preset: 'sample_3' });
    expect(policy).toMatchObject({
      preset: 'sample_3',
      calibration_runs: 3,
      min_pass: 1,
      max_pass: 2,
      demo_required: 0,
      concurrent_demo_with_calibration: false,
    });

    const policy5 = resolveAleCalibrationPolicy({ preset: 'sample_5' });
    expect(policy5).toMatchObject({
      preset: 'sample_5',
      calibration_runs: 5,
      min_pass: 1,
      max_pass: 2,
      demo_required: 0,
      concurrent_demo_with_calibration: false,
    });

    // 初始规划 3 个单槽位子任务，绝不夹带 demo_run
    const init = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf1',
      source_digest: 'dig1',
      sub_runs: [],
      options: { preset: 'sample_3' },
    });
    expect(init.action).toBe('enqueue');
    if (init.action === 'enqueue') {
      expect(init.next_sub_runs.map((item) => item.sub_run_key)).toEqual(['cal_run_01', 'cal_run_02', 'cal_run_03']);
    }

    // 3 轮全过 -> 超过上限 2 -> early_stop_failed
    const tooEasy = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf1',
      source_digest: 'dig1',
      options: { preset: 'sample_3' },
      sub_runs: [
        mockSubRun('cal_run_01', 'succeeded', true, { preset: 'sample_3' }),
        mockSubRun('cal_run_02', 'succeeded', true, { preset: 'sample_3' }),
        mockSubRun('cal_run_03', 'succeeded', true, { preset: 'sample_3' }),
      ],
    });
    expect(tooEasy.action).toBe('early_stop_failed');
    if (tooEasy.action === 'early_stop_failed') {
      expect(tooEasy.cancel_waiting_sub_runs).toBe(true);
    }

    // 3 轮过 1 轮（33.3%）-> 直接 succeeded，不触发 demo_run
    const goldilocks = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf1',
      source_digest: 'dig1',
      options: { preset: 'sample_3' },
      sub_runs: [
        mockSubRun('cal_run_01', 'succeeded', true, { preset: 'sample_3' }),
        mockSubRun('cal_run_02', 'succeeded', false, { preset: 'sample_3' }),
        mockSubRun('cal_run_03', 'succeeded', false, { preset: 'sample_3' }),
      ],
    });
    expect(goldilocks.action).toBe('succeeded');
  });

  test('默认策略切换为 Order v2 formal_5（5 槽单波同发），显式保留 formal_5plus1（6 槽），移除旧版 formal_8plus1 并阻断非 Order v2 题包', async () => {
    const calStepDef = ALE_CUSTOM_STEPS.find((s) => s.step_key === 'ale_calibrate_8plus1');
    expect(calStepDef).toBeDefined();
    expect(calStepDef!.max_parallel_subruns).toBeLessThanOrEqual(MAX_ALLOWED_PARALLEL_SUBRUNS);
    expect(calStepDef!.ui_presets?.some((p) => p.value === 'formal_8plus1')).toBe(false);
    expect(calStepDef!.ui_presets?.[0]?.value).toBe('formal_5');
    expect(calStepDef!.ui_presets?.[0]?.default_parallel_slots).toBe(5);
    expect(calStepDef!.ui_presets?.[1]?.value).toBe('sample_3');
    expect(calStepDef!.ui_presets?.[1]?.default_parallel_slots).toBe(3);

    const defaultPolicy = resolveAleCalibrationPolicy();
    expect(defaultPolicy).toMatchObject({
      preset: 'formal_5',
      calibration_runs: 5,
      min_pass: 1,
      max_pass: 3,
      demo_required: 0,
      calibration_model: 'gpt-6.3-astra',
      reasoning_effort: 'medium',
      concurrent_demo_with_calibration: false,
      is_formal_5: true,
      strict_reward_one: true,
    });
    expect(resolveAleCalibrationPolicy({ preset: 'sample_3' })).toMatchObject({
      calibration_model: 'gpt-6.3-astra',
      reasoning_effort: 'medium',
    });
    expect(resolveAleCalibrationPolicy({ calibration_model: 'gpt-6.1-sol' })).toMatchObject({
      calibration_model: 'gpt-6.1-sol',
      reasoning_effort: 'high',
      strict_reward_one: true,
    });
    expect(resolveAleCalibrationPolicy({ reasoning_effort: 'xhigh' })).toMatchObject({
      preset: 'formal_5',
      reasoning_effort: 'xhigh',
      is_formal_5: true,
    });
    // 旧版 formal_8plus1 / formal_5plus1 / sample_3plus1 字符串自动归一化至默认 formal_5 / sample_3
    expect(resolveAleCalibrationPolicy({ preset: 'formal_8plus1' }).preset).toBe('formal_5');
    expect(resolveAleCalibrationPolicy({ preset: 'formal_5plus1' }).preset).toBe('formal_5');
    expect(resolveAleCalibrationPolicy({ preset: 'sample_3plus1' }).preset).toBe('sample_3');

    // 默认首轮直接同发 cal_run_01..05 共 5 路（不含 demo_run）
    const initDefault5 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5',
      source_digest: 'dig-5',
      sub_runs: [],
      options: {},
    });
    expect(initDefault5.action).toBe('enqueue');
    if (initDefault5.action === 'enqueue') {
      expect(initDefault5.next_sub_runs).toHaveLength(5);
      expect(initDefault5.next_sub_runs.map((item) => item.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
      ]);
      expect(initDefault5.next_sub_runs[0]?.input).toMatchObject({
        phase: 'calibration',
        run_index: 1,
        model: 'gpt-6.3-astra',
        reasoning_effort: 'medium',
      });
    }

    // 显式传 enable_legacy_control_run=true 时仍兼容旧版 5+1 单测闭环
    const initConcurrent = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5p1',
      source_digest: 'dig-5p1',
      sub_runs: [],
      options: { preset: 'formal_5plus1', enable_legacy_control_run: true },
    });
    expect(initConcurrent.action).toBe('enqueue');
    if (initConcurrent.action === 'enqueue') {
      expect(initConcurrent.next_sub_runs).toHaveLength(6);
      expect(initConcurrent.next_sub_runs.map((item) => item.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
        'demo_run_01',
      ]);
      expect(initConcurrent.next_sub_runs[5]?.input).toMatchObject({
        phase: 'clean_trajectory',
        run_index: 1,
        model: 'gpt-5.6-sol',
      });
    }

    // 显式传 concurrent_demo_with_calibration=false + enable_legacy_control_run=true：支持两波模式
    const twoWaveOpts = { preset: 'formal_5plus1', enable_legacy_control_run: true, concurrent_demo_with_calibration: false };
    expect(resolveAleCalibrationPolicy(twoWaveOpts).concurrent_demo_with_calibration).toBe(false);

    const initTwoWave = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-2wave',
      source_digest: 'dig-2wave',
      sub_runs: [],
      options: twoWaveOpts,
    });
    expect(initTwoWave.action).toBe('enqueue');
    if (initTwoWave.action === 'enqueue') {
      expect(initTwoWave.next_sub_runs.map((item) => item.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
      ]);
    }

    const passedCalRuns = Array.from({ length: 5 }, (_, idx) =>
      mockSubRun(`cal_run_0${idx + 1}`, 'succeeded', idx < 2, twoWaveOpts),
    );
    const wave2Demo = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-2wave',
      source_digest: 'dig-2wave',
      sub_runs: passedCalRuns,
      options: twoWaveOpts,
    });
    expect(wave2Demo.action).toBe('enqueue');
    if (wave2Demo.action === 'enqueue') {
      expect(wave2Demo.next_sub_runs.map((item) => item.sub_run_key)).toEqual(['demo_run_01']);
    }

    // 验证非 Order v2 旧版目录直接阻断，不再回退已删除的 scripts/calibrate.ts
    const legacyTmp = await mkdtemp(join(tmpdir(), 'ale-v1-retired-'));
    try {
      await mkdir(join(legacyTmp, 'staged', 'tasks', 'LEGACY-001'), { recursive: true });
      await expect(
        executeAleCalibrationSubRun({
          project_key: 'ALE',
          workflow_id: 'wf-legacy',
          source_digest: 'dig-legacy',
          sub_run_key: 'cal_run_01',
          project_workflow_dir: legacyTmp,
          run_config: {},
          run_input: {},
          question_draft: {} as any,
          attachments: [],
        } as any),
      ).rejects.toThrow(/旧版 v1 本机标定已下线/);
    } finally {
      await rm(legacyTmp, { recursive: true, force: true });
    }
  });

  test('formal_5plus1 早停与故障撤单闭环：基建失败、4 连过超上限、必败无望或 0/5 未过线均撤掉排队 cal_run 与 demo_run', () => {
    // 1. 基建故障（如 CLI 异常）-> 立即 early_stop_failed 且 cancel_waiting_sub_runs=true
    const infraCrash = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-err',
      source_digest: 'dig-err',
      options: { preset: 'formal_5plus1' },
      sub_runs: [
        mockSubRun('cal_run_01', 'failed', undefined, { preset: 'formal_5plus1' }),
        mockSubRun('cal_run_02', 'waiting', undefined, { preset: 'formal_5plus1' }),
        mockSubRun('demo_run_01', 'waiting', undefined, { preset: 'formal_5plus1' }),
      ],
    });
    expect(infraCrash.action).toBe('early_stop_failed');
    if (infraCrash.action === 'early_stop_failed') {
      expect(infraCrash.cancel_waiting_sub_runs).toBe(true);
      expect(infraCrash.repair_evaluation).toBeUndefined();
    }

    // 2. 4 连过超上限 (max_pass=3) -> 立即熔断并取消排队中的第 5 轮与 demo_run_01
    const tooEasyEarlyStop = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf2',
      source_digest: 'dig2',
      options: { preset: 'formal_5plus1' },
      sub_runs: [
        mockSubRun('cal_run_01', 'succeeded', true, { preset: 'formal_5plus1' }),
        mockSubRun('cal_run_02', 'succeeded', true, { preset: 'formal_5plus1' }),
        mockSubRun('cal_run_03', 'succeeded', true, { preset: 'formal_5plus1' }),
        mockSubRun('cal_run_04', 'succeeded', true, { preset: 'formal_5plus1' }),
        mockSubRun('cal_run_05', 'waiting', undefined, { preset: 'formal_5plus1' }),
        mockSubRun('demo_run_01', 'waiting', undefined, { preset: 'formal_5plus1' }),
      ],
    });
    expect(tooEasyEarlyStop.action).toBe('early_stop_failed');
    if (tooEasyEarlyStop.action === 'early_stop_failed') {
      expect(tooEasyEarlyStop.cancel_waiting_sub_runs).toBe(true);
    }

    // 3. 显式开启 early_stop_impossible 且剩余轮次全对亦无望达到 min_pass=2 -> 提前止损撤单
    const impossibleOpts = { preset: 'formal_5plus1', min_pass: 2, early_stop_impossible: true };
    const impossibleStop = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-imp',
      source_digest: 'dig-imp',
      options: impossibleOpts,
      sub_runs: [
        ...Array.from({ length: 4 }, (_, idx) => mockSubRun(`cal_run_0${idx + 1}`, 'succeeded', false, impossibleOpts)),
        mockSubRun('cal_run_05', 'waiting', undefined, impossibleOpts),
        mockSubRun('demo_run_01', 'waiting', undefined, impossibleOpts),
      ],
    });
    expect(impossibleStop.action).toBe('early_stop_failed');
    if (impossibleStop.action === 'early_stop_failed') {
      expect(impossibleStop.cancel_waiting_sub_runs).toBe(true);
    }

    // 4. 5 轮全部跑完但 0/5 未过线 -> 立即 early_stop_failed 并撤掉剩余 demo_run
    const zeroOfFive = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-zero',
      source_digest: 'dig-zero',
      options: { preset: 'formal_5plus1' },
      sub_runs: [
        ...Array.from({ length: 5 }, (_, idx) =>
          mockSubRun(`cal_run_0${idx + 1}`, 'succeeded', false, { preset: 'formal_5plus1' }),
        ),
        mockSubRun('demo_run_01', 'waiting', undefined, { preset: 'formal_5plus1' }),
      ],
    });
    expect(zeroOfFive.action).toBe('early_stop_failed');
    if (zeroOfFive.action === 'early_stop_failed') {
      expect(zeroOfFive.cancel_waiting_sub_runs).toBe(true);
    }
  });

  test('formal_5plus1 并发顺序与补发闭环（显式 enable_legacy_control_run）：demo_run 先过须等 5 轮标定完结才判成功；首波 demo 失败自动补发直至耗尽', () => {
    const opts = { preset: 'formal_5plus1', enable_legacy_control_run: true };

    // 1. demo_run_01 已提前成功，但标定仅完成 3/5（2 路仍在 running）：绝不提前判 succeeded，返回 wait 且不再补发新 demo_run
    const demoDoneFirst = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-order',
      source_digest: 'dig-order',
      options: opts,
      sub_runs: [
        mockSubRun('cal_run_01', 'succeeded', true, opts),
        mockSubRun('cal_run_02', 'succeeded', false, opts),
        mockSubRun('cal_run_03', 'succeeded', true, opts),
        mockSubRun('cal_run_04', 'running', undefined, opts),
        mockSubRun('cal_run_05', 'running', undefined, opts),
        mockSubRun('demo_run_01', 'succeeded', true, opts),
      ],
    });
    expect(demoDoneFirst.action).toBe('wait');

    // 一旦剩余标定完成且落在 [1, 3]（2/5），立即判定 succeeded 并取消排队中的多余 demo_run
    const calRunsQualified = Array.from({ length: 5 }, (_, idx) =>
      mockSubRun(`cal_run_0${idx + 1}`, 'succeeded', idx < 2, opts),
    );
    const allQualified = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-order',
      source_digest: 'dig-order',
      options: opts,
      sub_runs: [
        ...calRunsQualified,
        mockSubRun('demo_run_01', 'succeeded', true, opts),
        mockSubRun('demo_run_02', 'waiting', undefined, opts),
      ],
    });
    expect(allQualified.action).toBe('succeeded');
    if (allQualified.action === 'succeeded') {
      expect(allQualified.cancel_waiting_sub_runs).toBe(true);
      expect(allQualified.summary).toMatchObject({
        mode: 'formal_5plus1',
        calibration_pass_count: 2,
        demo_pass_count: 1,
        qualification_status: 'formal_qualified',
      });
    }

    // 2. 5 轮标定已过线（2/5），demo_run_01 仍在跑 -> 返回 wait 等待当前波跑完
    const wave1StillRunning = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-wave',
      source_digest: 'dig-wave',
      options: opts,
      sub_runs: [...calRunsQualified, mockSubRun('demo_run_01', 'running', undefined, opts)],
    });
    expect(wave1StillRunning.action).toBe('wait');

    // 3. 首波 demo_run_01 未通过 -> 自动补发 demo_run_02
    const enqueueWave2 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-wave',
      source_digest: 'dig-wave',
      options: opts,
      sub_runs: [...calRunsQualified, mockSubRun('demo_run_01', 'succeeded', false, opts)],
    });
    expect(enqueueWave2.action).toBe('enqueue');
    if (enqueueWave2.action === 'enqueue') {
      expect(enqueueWave2.next_sub_runs.map((e) => e.sub_run_key)).toEqual(['demo_run_02']);
    }

    // 4. 若 3 次尝试（demo_max_attempts=3）全部失败 -> 返回 failed 并附带诊断评价
    const allDemoFailed = [1, 2, 3].map((k) => mockSubRun(`demo_run_0${k}`, 'succeeded', false, opts));
    const exhausted = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-wave',
      source_digest: 'dig-wave',
      options: opts,
      sub_runs: [...calRunsQualified, ...allDemoFailed],
    });
    expect(exhausted.action).toBe('failed');
    if (exhausted.action === 'failed') {
      expect(exhausted.reason).toMatch(/尝试 3 次仅成功 0 条/);
      expect(exhausted.repair_evaluation).toBeUndefined();
    }
  });

  test('结构化返修评价 JSON（repair_evaluation）：强制 JSON 对象校验，保留原始失分观测而不自动推荐返修范围', () => {
    expect(() => validateRepairEvaluationJson('纯文本返修建议' as any)).toThrow(/必须是 JSON 对象/);
    expect(() => validateRepairEvaluationJson(['数组'] as any)).toThrow(/必须是 JSON 对象/);

    const failedRuns: RecordedSubRun[] = ['cal_run_01', 'cal_run_02', 'cal_run_03'].map((k) => ({
      id: crypto.randomUUID(),
      sub_run_key: k,
      status: 'succeeded',
      config: { preset: 'sample_3' },
      result: {
        run_success: false,
        normalized_score: 0.48,
        failed_items: [
          { criterion_id: 'C06_RESP', observed: ['M1', 'M2'] },
          ...(k === 'cal_run_01' ? [{ criterion_id: 'C03_C', observed: ['C_D'] }] : []),
        ],
      },
      error: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    }));

    const evalJson = buildAleCalibrationRepairEvaluation({ sub_runs: failedRuns });
    expect(evalJson).toBeNull();
    expect(failedRuns[0].result?.failed_items).toHaveLength(2);
  });

  test('verify-task CHK-05-DYNAMIC-QA：显式透传 --input-dir，漏声明 --input-dir 的 grade.py 在门禁即刻拦截', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-verify-input-dir-'));
    try {
      const taskDir = join(tmp, 'FIN-CLI-001');
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution', 'artifacts', 'output'), { recursive: true });
      await mkdir(join(taskDir, 'tests', 'reference', 'variants'), { recursive: true });

      await writeFile(join(taskDir, 'environment', 'input', '附件1.txt'), '原始测试材料\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'artifacts', 'output', 'result.txt'), 'OK\n', 'utf8');
      await writeFile(
        join(taskDir, 'instruction.md'),
        '请根据 `/workspace/input/附件1.txt` 输出 `/workspace/output/result.txt`。\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify(
          {
            schema_version: 'ale.task_card.v1',
            task_id: 'FIN-CLI-001',
            version: '1.0.0',
            domain: 'business_finance',
            sub_domain: 'audit',
            task_family: 'reconciliation',
            canary: 'ALE-CANARY-FIN-CLI-001-12345678',
            network: { allow_internet: false },
            deliverables_contract: [{ path: 'output/result.txt', format: 'txt', required: true }],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'environment', 'env.json'),
        JSON.stringify(
          {
            environment_id: 'env-test',
            visibility_isolation: { forbidden_in_agent_view: ['tests/', 'solution/'] },
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(join(taskDir, 'environment', 'reset.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await chmod(join(taskDir, 'environment', 'reset.sh'), 0o755);
      await chmod(join(taskDir, 'solution', 'solve.sh'), 0o755);

      await writeFile(
        join(taskDir, 'tests', 'rubric.json'),
        JSON.stringify(
          {
            task_id: 'FIN-CLI-001',
            scale: { normalization: 'weighted_mean', pass_threshold: 0.85, reference_target: { mode: 'deterministic' } },
            criteria: [
              {
                criterion_id: 'C01_check',
                prompt_basis: 'instruction.md',
                source_locator: '附件1.txt',
                observation_locator: 'output/result.txt',
                condition: 'check_c01',
                weight: 1,
                tolerance: 'exact',
                is_key_gate: true,
                grader_mapping: 'check_c01',
              },
            ],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'tests', 'reference', 'variants', 'manifest.json'),
        JSON.stringify({ variants: [] }, null, 2) + '\n',
        'utf8',
      );

      // 1. 漏声明 --input-dir 的 grade.py -> CHK-05-DYNAMIC-QA 立即拦截失败
      const gradeMissingInputDir = [
        '#!/usr/bin/env python3',
        'import argparse, json',
        'from pathlib import Path',
        'def check_c01(): return True',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'args = p.parse_args()',
        'has_out = (Path(args.artifacts_dir) / "output" / "result.txt").is_file()',
        'Path(args.output).write_text(json.dumps({"normalized_score": 1.0 if has_out else 0.0, "key_gates_passed": has_out, "success": has_out, "items": []}))',
        '',
      ].join('\n');
      const gradePath = join(taskDir, 'tests', 'grade.py');
      await writeFile(gradePath, gradeMissingInputDir, 'utf8');
      await chmod(gradePath, 0o755);

      const failRes = await verifyTaskDirectory(taskDir, { executeDynamic: true });
      const dynFail = failRes.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(dynFail?.status).toBe('FAIL');
      expect(dynFail?.observed).toContain('--input-dir');
      expect(failRes.all_required_passed).toBe(false);

      // 2. 正确声明 --input-dir 的 grade.py -> 收到真实 environment/input 目录且 CHK-05-DYNAMIC-QA 通过
      const gradeWithInputDir = [
        '#!/usr/bin/env python3',
        'import argparse, json',
        'from pathlib import Path',
        'def check_c01(): return True',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'p.add_argument("--input-dir", required=True)',
        'args = p.parse_args()',
        'in_ok = (Path(args.input_dir) / "附件1.txt").is_file()',
        'has_out = in_ok and (Path(args.artifacts_dir) / "output" / "result.txt").is_file()',
        'Path(args.output).write_text(json.dumps({"normalized_score": 1.0 if has_out else 0.0, "key_gates_passed": has_out, "success": has_out, "items": []}))',
        '',
      ].join('\n');
      await writeFile(gradePath, gradeWithInputDir, 'utf8');
      await chmod(gradePath, 0o755);

      const passRes = await verifyTaskDirectory(taskDir, { executeDynamic: true });
      const dynPass = passRes.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(dynPass?.status).toBe('PASS');
      expect(passRes.all_required_passed).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('默认 Order v2 标定超时对齐买方 vm.timeout 60 分钟且同值失分不产生自动归因', () => {
    const defPolicy = resolveAleCalibrationPolicy({});
    expect(defPolicy.timeout_minutes).toBe(60);
    expect(resolveAleCalibrationPolicy({ preset: 'sample_3' }).timeout_minutes).toBe(60);

    const mkSameWrong = (k: string): RecordedSubRun => ({
      id: crypto.randomUUID(),
      sub_run_key: k,
      status: 'succeeded',
      config: {},
      result: {
        run_success: false,
        weighted_score: 0.4,
        all_key_gates_passed: false,
        failed_items: [{ criterion_id: 'C01_spill', passed: false, observed: 190005.7 }],
      },
      error: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    });
    const diag = buildAleCalibrationRepairEvaluation({
      sub_runs: [mkSameWrong('cal_run_01'), mkSameWrong('cal_run_02'), mkSameWrong('cal_run_03')],
      policy: defPolicy,
    });
    expect(diag).toBeNull();
  });

  test('formal_5（5 槽默认）、formal_5plus1（6 槽）与 sample_3plus1（4 槽）：严格 1 Agent = 1 槽位并发规划、>=3 超时判 unmeasured 与 ui_presets 声明完整', () => {
    const calStepDef = ALE_CUSTOM_STEPS.find((s) => s.step_key === 'ale_calibrate_8plus1')!;
    expect(calStepDef.ui_presets?.[0]).toMatchObject({
      value: 'formal_5',
      default_parallel_slots: 5,
      total_units: 5,
    });
    expect(calStepDef.ui_presets?.[1]).toMatchObject({
      value: 'sample_3',
      default_parallel_slots: 3,
      total_units: 3,
    });

    const p5p1 = resolveAleCalibrationPolicy({ preset: 'formal_5plus1', enable_legacy_control_run: true });
    expect(p5p1).toMatchObject({
      preset: 'formal_5plus1',
      calibration_runs: 5,
      min_pass: 1,
      max_pass: 3,
      demo_required: 1,
      demo_parallel: 1,
      demo_max_attempts: 3,
      concurrent_demo_with_calibration: true,
      calibration_model: 'gpt-6.3-astra',
      reasoning_effort: 'medium',
      timeout_minutes: 60,
      is_formal_5plus1: true,
      strict_reward_one: true,
    });

    const wave5p1 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5p1',
      source_digest: 'dig-5p1',
      options: { preset: 'formal_5plus1', enable_legacy_control_run: true },
      sub_runs: [],
    });
    expect(wave5p1.action).toBe('enqueue');
    if (wave5p1.action === 'enqueue') {
      expect(wave5p1.next_sub_runs).toHaveLength(6);
      expect(wave5p1.next_sub_runs.map((r) => r.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
        'demo_run_01',
      ]);
    }

    // >=3 轮超时判 unmeasured 立即早停
    const mkTimeout = (k: string): RecordedSubRun => ({
      id: crypto.randomUUID(),
      sub_run_key: k,
      status: 'succeeded',
      config: { preset: 'formal_5plus1' },
      result: { run_success: false, normalized_score: 0, termination_status: 'timeout' },
      error: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    });
    const unmeasured = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5p1',
      source_digest: 'dig-5p1',
      options: { preset: 'formal_5plus1' },
      sub_runs: [mkTimeout('cal_run_01'), mkTimeout('cal_run_02'), mkTimeout('cal_run_03')],
    });
    expect(unmeasured.action).toBe('early_stop_failed');
    if (unmeasured.action === 'early_stop_failed') {
      expect(unmeasured.summary?.unmeasured).toBe(true);
    }

    // sample_3plus1 默认自动归一为纯 sample_3（3 槽标定，不发 demo_run）
    const wave3Normalized = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-3-norm',
      source_digest: 'dig-3-norm',
      options: { preset: 'sample_3plus1' },
      sub_runs: [],
    });
    expect(wave3Normalized.action).toBe('enqueue');
    if (wave3Normalized.action === 'enqueue') {
      expect(wave3Normalized.next_sub_runs).toHaveLength(3);
      expect(wave3Normalized.next_sub_runs.map((r) => r.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
      ]);
    }

    // 显式 enable_legacy_control_run=true 时仍兼容旧版 4 槽测试
    const wave3p1 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-3p1',
      source_digest: 'dig-3p1',
      options: { preset: 'sample_3plus1', enable_legacy_control_run: true },
      sub_runs: [],
    });
    expect(wave3p1.action).toBe('enqueue');
    if (wave3p1.action === 'enqueue') {
      expect(wave3p1.next_sub_runs).toHaveLength(4);
      expect(wave3p1.next_sub_runs.map((r) => r.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'demo_run_01',
      ]);
    }
  });

  test('staged/.source-digest.json 防串版、Order v2 第8步同步与兼容环境禁止正式重评', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-staged-archive-'));
    try {
      const inputText = '原始对账本金 500 万元，扣除折让 80 万元，核定净额 420 万元。\n';
      const inputSha = sha256Hex(Buffer.from(inputText, 'utf8'));

      const makeOrderV2Draft = (taskId: string, expectedNet: number, extraNote = '') => {
        const gradePy = [
          '#!/usr/bin/env python3',
          'import argparse, json',
          'from pathlib import Path',
          'def check_c01(): return True',
          'def check_c02(): return True',
          'p = argparse.ArgumentParser()',
          'p.add_argument("--artifacts-dir", required=True)',
          'p.add_argument("--output", required=True)',
          'p.add_argument("--input-dir", required=False, default="")',
          'args = p.parse_args()',
          'ans_file = Path(args.artifacts_dir) / "output" / "net.txt"',
          'if not ans_file.is_file():',
          '    Path(args.output).write_text(json.dumps({"normalized_score": 0.0, "reward": 0, "key_gates_passed": False, "success": False, "items": [{"criterion_id": "C01", "score": 0.0, "passed": False, "observed": "missing"}, {"criterion_id": "C02", "score": 0.0, "passed": False, "observed": "missing"}]}))',
          '    raise SystemExit(0)',
          'val = ans_file.read_text("utf-8").strip()',
          `c1_ok = (val == "${expectedNet}")`,
          'c2_ok = ("CONFIRMED" in val) or c1_ok',
          'score = (0.7 if c1_ok else 0.0) + (0.3 if c2_ok else 0.0)',
          'ok = c1_ok and abs(score - 1.0) <= 1e-6',
          'Path(args.output).write_text(json.dumps({"normalized_score": score, "reward": 1 if ok else 0, "key_gates_passed": c1_ok, "success": ok, "items": [{"criterion_id": "C01", "score": 1.0 if c1_ok else 0.0, "passed": c1_ok, "observed": val}, {"criterion_id": "C02", "score": 1.0 if c2_ok else 0.0, "passed": c2_ok, "observed": val}]}))',
          '',
        ].join('\n');

        const alePackage = {
          task_card: {
            task_id: taskId,
            version: '1.0.0',
            domain: 'business_finance',
            sub_domain: 'audit',
            task_family: 'reconciliation',
            canary: `ALE-CANARY-${taskId}-99887766`,
            network: { allow_internet: false },
            inputs: [{ path: 'environment/input/附件1.txt', sha256: inputSha, required: true }],
            deliverables_contract: [{ path: 'output/net.txt', format: 'txt', required: true }],
          },
          task_toml: `[metadata]\ntask_id = "${taskId}"\nversion = "1.0.0"\nowner = "ale"\ndata_pipeline = "ale-v2"\ntags = ["finance"]\n\n[agent]\ntimeout_sec = 5400\n`,
          dockerfile: 'FROM ubuntu:22.04\nUSER root\nWORKDIR /workspace\nCOPY input/ /workspace/input/\nUSER user\n',
          requirements_lock: 'openpyxl==3.1.5\n',
          test_sh: '#!/usr/bin/env bash\nset -euo pipefail\npython3 -B "$(dirname "$0")/grade.py" --artifacts-dir "${1:-/workspace}" --output "${2:-/tmp/out.json}" --input-dir "${3:-/workspace/input}"\n',
          instruction_md: `请根据 \`/workspace/input/附件1.txt\` 核定应付净额并写入 \`/workspace/output/net.txt\`。${extraNote}`,
          env_spec: {
            environment_id: 'env-v2',
            visibility_isolation: { forbidden_in_agent_view: ['tests/', 'solution/'] },
          },
          reset_sh: '#!/usr/bin/env bash\nexit 0\n',
          solve_sh: '#!/usr/bin/env bash\nexit 0\n',
          rubric_spec: {
            task_id: taskId,
            scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
            criteria: [
              {
                criterion_id: 'C01',
                prompt_basis: 'instruction.md',
                source_locator: '附件1.txt',
                observation_locator: 'output/net.txt',
                condition: 'check_c01',
                weight: 0.7,
                tolerance: 'exact',
                is_key_gate: true,
                grader_mapping: 'check_c01',
              },
              {
                criterion_id: 'C02',
                prompt_basis: 'instruction.md',
                source_locator: '附件1.txt',
                observation_locator: 'output/net.txt',
                condition: 'check_c02',
                weight: 0.3,
                tolerance: 'exact',
                is_key_gate: false,
                grader_mapping: 'check_c02',
              },
            ],
          },
          grade_py: gradePy,
          reference_files: [{ path: 'output/net.txt', kind: 'text' as const, content: `${expectedNet}\n` }],
          variant_fixtures: [
            {
              id: 'M10_shallow_decoy_trap',
              kind: 'shallow_decoy_trap',
              expect_task_fail: true,
              files: [{ path: 'output/net.txt', kind: 'text' as const, content: '500 CONFIRMED\n' }],
            },
          ],
        };

        return {
          question_version: 'qv1',
          rubric_version: 'rv1',
          task_name: 'Order v2 对账测试',
          task_type: 'ale_task',
          question: alePackage.instruction_md,
          attachment_ids: ['11111111-1111-4111-8111-111111111111'],
          rubric: [{ id: 'R1', points: 100, description: 'ALE v2', metadata: { ale_package: alePackage } }],
          answer_approach: '扣除折让',
          reference_answer: String(expectedNet),
        };
      };

      const storageRoot = join(tmp, 'storage');
      const wfId = 'wf-v2-sync';
      const wfDir = join(storageRoot, wfId, 'custom-steps', 'ALE');
      const att = [{ id: '11111111-1111-4111-8111-111111111111', name: '附件1.txt', sha256: inputSha, text: inputText }];

      const draftV1 = makeOrderV2Draft('FIN-V2-001', 420);
      const gateV1 = await executeAleVerifyGate({
        project_key: 'ALE',
        project_id: 'p-ale',
        workflow_id: wfId,
        step_key: 'ale_verify_gate',
        sub_run_key: 'main',
        source_digest: 'digest-v1',
        sandbox_dir: join(tmp, 'sb-1'),
        project_workflow_dir: wfDir,
        question_draft: draftV1 as any,
        attachments: att as any,
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(gateV1.passed).toBe(true);
      const stampV1 = JSON.parse(await readFile(join(wfDir, 'staged', '.source-digest.json'), 'utf8'));
      expect(stampV1.source_digest).toBe('digest-v1');
      expect(stampV1.task_id).toBe('FIN-V2-001');

      // 构造 5 条 Order v2 trajectories（其中 cal_run_03 为超时但留下了 420 产物！外加 1 个未提交无 metadata.json 的半截目录）+ 1 条 control_trajectories + evidence
      const stagedTaskDir = String(gateV1.staged_task_dir);
      for (let i = 1; i <= 5; i += 1) {
        const rid = `cal_run_0${i}`;
        const rDir = join(stagedTaskDir, 'trajectories', rid);
        await mkdir(join(rDir, 'artifacts', 'output'), { recursive: true });
        const isPass = i === 1;
        const isTimeoutWithOutput = i === 3;
        await writeFile(
          join(rDir, 'artifacts', 'output', 'net.txt'),
          isPass || isTimeoutWithOutput ? '420\n' : '500\n',
          'utf8',
        );
        await writeFile(join(rDir, 'messages.json'), '[]\n', 'utf8');
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify(
            {
              schema_version: 'ale.order_v2.metadata.v1',
              task_id: 'FIN-V2-001',
              task_version: '1.0.0',
              run_id: rid,
              run_index: i,
              model: 'gpt-6.3-astra',
              reasoning_effort: 'medium',
              harness: 'Codex',
              timed_out: isTimeoutWithOutput,
              termination_status: isTimeoutWithOutput ? 'timeout' : 'completed',
              reward: isPass ? 1 : 0,
              raw_score: isPass ? 1.0 : 0.0,
              success: isPass,
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );
      }
      // 未提交的并发早停残留目录（无 metadata.json）应被自动跳过
      await mkdir(join(stagedTaskDir, 'trajectories', 'cal_run_aborted_partial'), { recursive: true });
      await writeFile(join(stagedTaskDir, 'trajectories', 'cal_run_aborted_partial', 'raw.log'), 'partial\n', 'utf8');

      const ctrlDir = join(stagedTaskDir, 'control_trajectories', 'demo_run_01');
      await mkdir(join(ctrlDir, 'artifacts', 'output'), { recursive: true });
      await writeFile(join(ctrlDir, 'artifacts', 'output', 'net.txt'), '420\n', 'utf8');
      await writeFile(join(ctrlDir, 'messages.json'), '[]\n', 'utf8');
      await writeFile(
        join(ctrlDir, 'metadata.json'),
        JSON.stringify({ run_id: 'demo_run_01', model: 'gpt-5.6-sol', timed_out: false, termination_status: 'completed', reward: 1, raw_score: 1.0, success: true }, null, 2) + '\n',
        'utf8',
      );
      await mkdir(join(stagedTaskDir, 'evidence'), { recursive: true });
      await writeFile(join(stagedTaskDir, 'evidence', 'calibration.json'), '{"total_runs":5,"success_count":1}\n', 'utf8');

      // 1) 验证 regrade_only 绝不将已超时运行（cal_run_03，即使写出了正确 420 产物）洗白成通过！
      const regradeTimedOut = executeAleCalibrationSubRun({
        project_key: 'ALE',
        project_id: 'p-ale',
        workflow_id: wfId,
        step_key: 'ale_calibrate_8plus1',
        sub_run_key: 'cal_run_03',
        source_digest: 'digest-v1',
        sandbox_dir: join(tmp, 'sb-regrade'),
        project_workflow_dir: wfDir,
        question_draft: draftV1 as any,
        attachments: att as any,
        run_config: { preset: 'formal_5plus1', regrade_only: true },
        run_input: { regrade_only: true },
        signal: new AbortController().signal,
      });
      await expect(regradeTimedOut).rejects.toThrow(/固定摘要基础镜像/);

      // 2) 验证 archive.ts 在 source_digest 匹配时绑定 Order v2 staged，且 deliverFromWorkbench 完整同步 trajectories / control_trajectories / evidence 入包与 ZIP
      const mockPool = {
        query: async () => ({
          rows: [{ id: '11111111-1111-4111-8111-111111111111', storage_path: null, sha256: inputSha, content: inputText }],
        }),
      } as any;
      const deliveryInputV1: any = {
        version: 1,
        project_id: 'p-ale',
        workflow_id: wfId,
        title: 'Order v2 对账测试',
        source_digest: 'digest-v1',
        delivery_digest: 'deliv-v1',
        question_version: 'qv1',
        rubric_version: 'rv1',
        question: draftV1,
        acceptance: { decision: 'accepted' },
        attachments: [],
      };
      await prepareAleArchive(deliveryInputV1, {
        pool: mockPool,
        workflowId: wfId,
        storageRoot,
        frozen: { material_origin: { kind: 'legacy' }, materials: [{ id: '11111111-1111-4111-8111-111111111111', sha256: inputSha }] },
      });
      expect(deliveryInputV1.ale_staged?.has_trajectories).toBe(true);
      expect(deliveryInputV1.ale_staged?.has_control_trajectories).toBe(true);
      expect(deliveryInputV1.ale_staged?.has_evidence).toBe(true);

      const archiveOutV1 = join(tmp, 'out-v1');
      await mkdir(archiveOutV1, { recursive: true });
      // 旧夹具没有真实运行绑定，不能仅凭静态 evidence 文件发布正式包。
      await expect(deliverFromWorkbench(deliveryInputV1, archiveOutV1)).rejects.toThrow(/缺少当前冻结题包\/评分器\/镜像绑定的真实回执/);
      expect(existsSync(join(archiveOutV1, 'FIN-V2-001', 'trajectories', 'cal_run_aborted_partial'))).toBe(false);
      expect(existsSync(join(archiveOutV1, 'FIN-V2-001', 'control_trajectories'))).toBe(false);
      expect(existsSync(join(archiveOutV1, 'FIN-V2-001.zip'))).toBe(false);
      expect(existsSync(join(archiveOutV1, 'delivery-package.json'))).toBe(false);

      // 3) 验证重出题（digest-v2）后 archive.ts 自动忽略旧版 v1 staged，不发生跨版本污染
      const draftV2 = makeOrderV2Draft('FIN-V2-001', 410, '（修订版 v2）');
      const deliveryInputV2: any = {
        ...deliveryInputV1,
        source_digest: 'digest-v2',
        question: draftV2,
        attachments: [],
      };
      delete deliveryInputV2.ale_staged;
      await prepareAleArchive(deliveryInputV2, {
        pool: mockPool,
        workflowId: wfId,
        storageRoot,
        frozen: { material_origin: { kind: 'legacy' }, materials: [{ id: '11111111-1111-4111-8111-111111111111', sha256: inputSha }] },
      });
      expect(deliveryInputV2.ale_staged).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('verify_gate 接入 auditOrderV2DeliveryReadiness：拦截 Dockerfile 缺 USER user 或空 requirements.lock 并清理 staged 目录', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-readiness-gate-'));
    try {
      const inputText = '原始应付对账单净额 420 万元。\n';
      const inputSha = sha256Hex(Buffer.from(inputText, 'utf8'));
      const wfDir = join(tmp, 'wf-bad-readiness', 'custom-steps', 'ALE');

      const gradePy = [
        '#!/usr/bin/env python3',
        'import argparse, json',
        'from pathlib import Path',
        'def check_c01(): return True',
        'def check_c02(): return True',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'p.add_argument("--input-dir", required=False, default="")',
        'args = p.parse_args()',
        'ans_file = Path(args.artifacts_dir) / "output" / "net.txt"',
        'val = ans_file.read_text("utf-8").strip() if ans_file.is_file() else ""',
        'ok = (val == "420")',
        'Path(args.output).write_text(json.dumps({"normalized_score": 1.0 if ok else 0.0, "reward": 1 if ok else 0, "key_gates_passed": ok, "success": ok, "items": [{"criterion_id": "C01", "score": 1.0 if ok else 0.0, "passed": ok, "observed": val}, {"criterion_id": "C02", "score": 1.0 if ok else 0.0, "passed": ok, "observed": val}]}))',
        '',
      ].join('\n');

      const badAlePkg = {
        task_card: {
          task_id: 'FIN-V2-BAD-DOCKER',
          version: '1.0.0',
          domain: 'business_finance',
          sub_domain: 'audit',
          task_family: 'reconciliation',
          canary: 'ALE-CANARY-FIN-V2-BAD-DOCKER-11223344',
          network: { allow_internet: false },
          inputs: [{ path: 'environment/input/附件1.txt', sha256: inputSha, required: true }],
          deliverables_contract: [{ path: 'output/net.txt', format: 'txt', required: true }],
        },
        task_toml:
          '[metadata]\ntask_id = "FIN-V2-BAD-DOCKER"\nversion = "1.0.0"\nowner = "ale"\ndata_pipeline = "ale-v2"\ntags = ["finance"]\n\n[agent]\ntimeout_sec = 5400\n',
        // 故意缺失 USER user 且 requirements.lock 为空，触发 auditOrderV2DeliveryReadiness 拦截
        dockerfile: 'FROM ubuntu:22.04\nUSER root\nWORKDIR /workspace\nCOPY input/ /workspace/input/\n',
        requirements_lock: '',
        test_sh:
          '#!/usr/bin/env bash\nset -euo pipefail\npython3 -B "$(dirname "$0")/grade.py" --artifacts-dir "${1:-/workspace}" --output "${2:-/tmp/out.json}" --input-dir "${3:-/workspace/input}"\n',
        instruction_md: '请根据 `/workspace/input/附件1.txt` 核定应付净额并写入 `/workspace/output/net.txt`。',
        env_spec: {
          environment_id: 'env-v2',
          visibility_isolation: { forbidden_in_agent_view: ['tests/', 'solution/'] },
        },
        reset_sh: '#!/usr/bin/env bash\nexit 0\n',
        solve_sh: '#!/usr/bin/env bash\nexit 0\n',
        rubric_spec: {
          task_id: 'FIN-V2-BAD-DOCKER',
          scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
          criteria: [
            {
              criterion_id: 'C01',
              prompt_basis: 'instruction.md',
              source_locator: '附件1.txt',
              observation_locator: 'output/net.txt',
              condition: 'check_c01',
              weight: 0.7,
              tolerance: 'exact',
              is_key_gate: true,
              grader_mapping: 'check_c01',
            },
            {
              criterion_id: 'C02',
              prompt_basis: 'instruction.md',
              source_locator: '附件1.txt',
              observation_locator: 'output/net.txt',
              condition: 'check_c02',
              weight: 0.3,
              tolerance: 'exact',
              is_key_gate: false,
              grader_mapping: 'check_c02',
            },
          ],
        },
        grade_py: gradePy,
        reference_files: [{ path: 'output/net.txt', kind: 'text' as const, content: '420\n' }],
        variant_fixtures: [
          {
            id: 'M10_shallow_decoy_trap',
            kind: 'shallow_decoy_trap',
            expect_task_fail: true,
            files: [{ path: 'output/net.txt', kind: 'text' as const, content: '500\n' }],
          },
        ],
      };

      const badDraft = {
        question_version: 'qv1',
        rubric_version: 'rv1',
        task_name: 'Order v2 就绪拦截测试',
        task_type: 'ale_task',
        question: badAlePkg.instruction_md,
        attachment_ids: ['11111111-1111-4111-8111-111111111111'],
        rubric: [{ id: 'R1', points: 100, description: 'ALE v2', metadata: { ale_package: badAlePkg } }],
        answer_approach: '核对净额',
        reference_answer: '420',
      };

      const gateRes = await executeAleVerifyGate({
        project_key: 'ALE',
        project_id: 'p-ale',
        workflow_id: 'wf-bad-readiness',
        step_key: 'ale_verify_gate',
        sub_run_key: 'main',
        source_digest: 'digest-bad',
        sandbox_dir: join(tmp, 'sb-bad'),
        project_workflow_dir: wfDir,
        question_draft: badDraft as any,
        attachments: [{ id: '11111111-1111-4111-8111-111111111111', name: '附件1.txt', sha256: inputSha, text: inputText }] as any,
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });

      expect(gateRes.passed).toBe(false);
      expect(String(gateRes.failure_reason)).toContain('USER user');
      expect(String(gateRes.failure_reason)).toContain('requirements.lock');
      expect(existsSync(join(wfDir, 'staged'))).toBe(false);

      const repair = buildAleVerifyRepairEvaluation({ sub_runs: [], result: gateRes });
      expect(repair).toBeNull();
      expect(String(gateRes.failure_reason)).toContain('USER user');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('买方 5 项定量门控对账（planAleCalibrationSubRuns）：逐项拦截工具数/Token/专业软件均值/覆盖率/满分全覆盖不足，兼容无遥测 mock', () => {
    const mkTelemetryRun = (
      idx: number,
      pass: boolean,
      overrides: {
        tool_calls?: number;
        total_tokens?: number;
        prof_calls?: number;
        declared_prof?: string[];
        breakdown?: Record<string, number>;
      } = {},
    ): RecordedSubRun => ({
      id: crypto.randomUUID(),
      sub_run_key: `cal_run_0${idx}`,
      status: 'succeeded',
      config: { preset: 'formal_5' },
      result: {
        run_success: pass,
        reward: pass ? 1 : 0,
        normalized_score: pass ? 1.0 : 0.4,
        termination_status: 'completed',
        tool_calls: overrides.tool_calls ?? 14,
        total_tokens: overrides.total_tokens ?? 140_000,
        professional_software_calls: overrides.prof_calls ?? 6,
        declared_prof_software: overrides.declared_prof ?? ['R / Bioconductor flowCore', 'LibreOffice'],
        professional_software_breakdown: overrides.breakdown ?? {
          'R / Bioconductor flowCore': 4,
          LibreOffice: 2,
        },
      },
      error: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    });

    // 1. 全部 5 项满足 -> succeeded
    const allGood = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-ok',
      source_digest: 'dig-bm-ok',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) => mkTelemetryRun(i, i <= 2)),
    });
    expect(allGood.action).toBe('succeeded');

    // 2. avg_tool_calls < 10 -> 拦截
    const lowTools = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-tools',
      source_digest: 'dig-bm-tools',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) => mkTelemetryRun(i, i <= 2, { tool_calls: 7 })),
    });
    expect(lowTools.action).toBe('early_stop_failed');
    if (lowTools.action === 'early_stop_failed') {
      expect(lowTools.reason).toContain('avg_tool_calls=7 < 10');
      expect(lowTools.repair_evaluation).toBeUndefined();
    }

    // 3. avg_trajectory_tokens < 128000 -> 拦截
    const lowTokens = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-tok',
      source_digest: 'dig-bm-tok',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) => mkTelemetryRun(i, i <= 2, { total_tokens: 96_000 })),
    });
    expect(lowTokens.action).toBe('early_stop_failed');
    if (lowTokens.action === 'early_stop_failed') {
      expect(lowTokens.reason).toContain('avg_trajectory_tokens=96000 < 128000');
    }

    // 4. avg_professional_software_calls < 5 -> 拦截
    const lowProfAvg = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-prof-avg',
      source_digest: 'dig-bm-prof-avg',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) =>
        mkTelemetryRun(i, i <= 2, {
          prof_calls: 3,
          breakdown: { 'R / Bioconductor flowCore': 2, LibreOffice: 1 },
        }),
      ),
    });
    expect(lowProfAvg.action).toBe('early_stop_failed');
    if (lowProfAvg.action === 'early_stop_failed') {
      expect(lowProfAvg.reason).toContain('avg_professional_software_calls=3 < 5');
    }

    // 5. 其中一款已声明专业软件在 5 次中 0 次调用 -> 拦截
    const unusedOneProf = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-unused',
      source_digest: 'dig-bm-unused',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) =>
        mkTelemetryRun(i, i <= 2, {
          prof_calls: 6,
          breakdown: { 'R / Bioconductor flowCore': 6, LibreOffice: 0 },
        }),
      ),
    });
    expect(unusedOneProf.action).toBe('early_stop_failed');
    if (unusedOneProf.action === 'early_stop_failed') {
      expect(unusedOneProf.reason).toContain('LibreOffice');
      expect(unusedOneProf.reason).toContain('0 次调用');
    }

    // 6. 两款软件均在 5 次中出现过，但没有任何 1 次满分成功运行同时调用全部两款软件 -> 拦截
    const splitAcrossRuns = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-bm-split',
      source_digest: 'dig-bm-split',
      options: { preset: 'formal_5' },
      sub_runs: [1, 2, 3, 4, 5].map((i) =>
        mkTelemetryRun(
          i,
          i === 1, // 仅 run 1 满分，但 run 1 未调用 LibreOffice；LibreOffice 仅在失败的 run 2..5 中调用
          {
            prof_calls: 6,
            breakdown:
              i === 1
                ? { 'R / Bioconductor flowCore': 6, LibreOffice: 0 }
                : { 'R / Bioconductor flowCore': 3, LibreOffice: 3 },
          },
        ),
      ),
    });
    expect(splitAcrossRuns.action).toBe('early_stop_failed');
    if (splitAcrossRuns.action === 'early_stop_failed') {
      expect(splitAcrossRuns.reason).toContain('无任何 1 次满分运行（reward=1）完整调用全部已声明专业软件');
    }
  });

  test('I3-ALE 单飞容器冒烟 & I4-ALE 数学必败态同组在途 AbortController 强杀（4/4 强杀、3/5 超时强杀、0/4 绝不误杀第 5 路、0/5 强杀在途 demo_run）', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-abort-and-smoke-'));
    try {
      const taskId = 'FIN-V2-ABORT-001';
      const wfDir = join(tmp, 'wf-abort', 'custom-steps', 'ALE');
      const taskDir = join(wfDir, 'staged', 'tasks', taskId);
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution'), { recursive: true });
      await mkdir(join(taskDir, 'tests'), { recursive: true });
      await writeFile(join(taskDir, 'task.toml'), '[metadata]\ntask_id = "FIN-V2-ABORT-001"\n', 'utf8');
      await writeFile(join(taskDir, 'environment', 'Dockerfile'), 'FROM ubuntu:22.04\nUSER root\nUSER user\n', 'utf8');
      await writeFile(join(taskDir, 'instruction.md'), '核算应付净额。\n', 'utf8');
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify({
          task_id: taskId,
          version: '1.0.0',
          software: [{ name: 'R Statistical Computing', package_id: 'r-base-core', executables: ['Rscript'] }],
          requiredSystemPackages: ['r-base-core'],
        }),
        'utf8',
      );
      // 含真实执行语句的 solve.sh，触发标定前单飞容器冒烟
      await writeFile(
        join(taskDir, 'solution', 'solve.sh'),
        '#!/usr/bin/env bash\nset -euo pipefail\npython3 /solution/compute.py\n',
        'utf8',
      );

      const writeDigestStamp = async (wfId: string, digest: string) => {
        await writeFile(
          join(wfDir, 'staged', '.source-digest.json'),
          JSON.stringify({ workflow_id: wfId, source_digest: digest, task_id: taskId }) + '\n',
          'utf8',
        );
      };

      // --- Part A: 单飞容器冒烟验证（5 路并发只跑 1 次冒烟，失败淘汰缓存并在 0 Token 阶段阻断） ---
      let smokeInvokeCount = 0;
      let shouldFailSmoke = true;
      const mockSmokeRunner = async () => {
        smokeInvokeCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (shouldFailSmoke) {
          throw new Error('Order v2 容器预检冒烟失败（0 模型 Token 阻断）：exit=1, reward=0');
        }
        return { reward: 1 as const, raw_score: 1.0 };
      };

      const failBatch = await Promise.allSettled(
        [1, 2, 3, 4, 5].map(() => ensureOrderV2ContainerSmoke(taskDir, 'smoke-digest-1', 'img:v1', mockSmokeRunner as any)),
      );
      expect(smokeInvokeCount).toBe(1);
      expect(failBatch.every((r) => r.status === 'rejected')).toBe(true);

      // 修复后再次并发调用同一 digest：因失败缓存已自动淘汰，会重新执行 1 次并缓存成功结果
      shouldFailSmoke = false;
      await Promise.all([1, 2, 3, 4, 5].map(() => ensureOrderV2ContainerSmoke(taskDir, 'smoke-digest-1', 'img:v1', mockSmokeRunner as any)));
      expect(smokeInvokeCount).toBe(2);
      // 成功缓存命中，第 6 次调用不再启动容器
      await ensureOrderV2ContainerSmoke(taskDir, 'smoke-digest-1', 'img:v1', mockSmokeRunner as any);
      expect(smokeInvokeCount).toBe(2);

      const makeMetadata = (runId: string, runIndex: number, reward: 0 | 1, timedOut = false) => ({
        schema_version: 'ale.order_v2.metadata.v1' as const,
        task_id: taskId,
        task_version: '1.0.0',
        run_id: runId,
        run_index: runIndex,
        model: runId.startsWith('demo_') ? 'gpt-5.6-sol' : 'gpt-6.3-astra',
        reasoning_effort: runId.startsWith('demo_') ? 'high' : 'medium',
        harness: 'Codex',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        timeout_sec: 5400,
        timed_out: timedOut,
        termination_status: (timedOut ? 'timeout' : 'completed') as 'timeout' | 'completed',
        reward,
        raw_score: reward === 1 ? 1.0 : 0.3,
        success: reward === 1,
        tool_calls: 15,
        professional_software_calls: 6,
        professional_software_breakdown: { 'R Statistical Computing': 6 },
        trajectory_tokens_cl100k: 150_000,
        api_usage: {
          input_tokens: 100_000,
          output_tokens: 10_000,
          total_tokens: 110_000,
          cached_input_tokens: 0,
          reasoning_output_tokens: 5_000,
        },
        reasoning_exposed: true,
      });

      const makeSubRunCtx = (wfId: string, digest: string, subRunKey: string, runConfig: Record<string, unknown>): any => ({
        project_key: 'ALE',
        project_id: 'p-ale',
        workflow_id: wfId,
        step_key: 'ale_calibrate_8plus1',
        sub_run_key: subRunKey,
        source_digest: digest,
        sandbox_dir: join(tmp, `sb-${wfId}-${subRunKey}`),
        project_workflow_dir: wfDir,
        question_draft: { question: '核算应付净额。' },
        attachments: [],
        run_config: runConfig,
        run_input: {},
        signal: new AbortController().signal,
      });

      // --- Part B: 4/4 过易必败立即通过 AbortController 强杀在途 cal_run_05，且保留真实业务早停原因 ---
      await writeDigestStamp('wf-4of4', 'dig-4of4');
      let run5AbortedByGroup = false;
      const settled4of4 = await Promise.allSettled(
        ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05'].map((key, idx) =>
          executeAleCalibrationSubRun(makeSubRunCtx('wf-4of4', 'dig-4of4', key, { preset: 'formal_5' }), {
            ensureImageTag: async () => 'img:4of4',
            ensureContainerSmoke: async () => {},
            executeSingleRun: async (p) => {
              if (key === 'cal_run_05') {
                await new Promise<void>((_, reject) => {
                  const t = setTimeout(() => reject(new Error('cal_run_05 was NOT aborted in time!')), 5_000);
                  const onAbort = () => {
                    clearTimeout(t);
                    run5AbortedByGroup = true;
                    reject(new Error('ALE Order v2 运行已取消'));
                  };
                  if (p.abortSignal?.aborted) onAbort();
                  else p.abortSignal?.addEventListener('abort', onAbort, { once: true });
                });
              }
              await new Promise((r) => setTimeout(r, 10 * (idx + 1)));
              return { metadata: makeMetadata(key, idx + 1, 1), runDir: join(taskDir, 'trajectories', key), failedItems: [] };
            },
          }),
        ),
      );

      expect(run5AbortedByGroup).toBe(true);
      expect(settled4of4[4]?.status).toBe('rejected');
      if (settled4of4[4]?.status === 'rejected') {
        expect(String(settled4of4[4].reason)).toContain('同组早停联动取消');
      }
      // 校验返回结果附带 declared_prof_software
      if (settled4of4[0]?.status === 'fulfilled') {
        expect(settled4of4[0].value.declared_prof_software).toEqual(['R Statistical Computing']);
      }

      const recorded4of4: RecordedSubRun[] = settled4of4.map((res, i) => {
        const key = `cal_run_0${i + 1}`;
        return res.status === 'fulfilled'
          ? {
              id: crypto.randomUUID(),
              sub_run_key: key,
              status: 'succeeded',
              config: { preset: 'formal_5' },
              result: res.value,
              error: null,
              started_at: new Date().toISOString(),
              finished_at: new Date().toISOString(),
            }
          : {
              id: crypto.randomUUID(),
              sub_run_key: key,
              status: 'failed',
              config: { preset: 'formal_5' },
              result: null,
              error: String((res.reason as Error)?.message ?? res.reason),
              started_at: new Date().toISOString(),
              finished_at: new Date().toISOString(),
            };
      });

      const decision4of4 = planAleCalibrationSubRuns({
        project_key: 'ALE',
        workflow_id: 'wf-4of4',
        source_digest: 'dig-4of4',
        options: { preset: 'formal_5' },
        sub_runs: recorded4of4,
      });
      expect(decision4of4.action).toBe('early_stop_failed');
      if (decision4of4.action === 'early_stop_failed') {
        // 绝不能误报成 infra_failed，必须保留“超出允许上限 3”的真实业务早停原因！
        expect(decision4of4.reason).toContain('超出允许上限 3');
        expect((decision4of4.summary as any)?.infra_failed_sub_run).toBeUndefined();
        expect(decision4of4.repair_evaluation).toBeUndefined();
      }

      // complete_all_subruns 显式保留五次观测，即使前四次全部通过，第五次仍完成。
      await writeDigestStamp('wf-complete-five', 'dig-complete-five');
      let completedCount = 0;
      let fifthSawAbort = false;
      const completeFive = await Promise.allSettled(
        [1, 2, 3, 4, 5].map(index => {
          const key = `cal_run_0${index}`;
          return executeAleCalibrationSubRun(makeSubRunCtx('wf-complete-five', 'dig-complete-five', key, {
            preset: 'formal_5', complete_all_subruns: true,
          }), {
            ensureImageTag: async () => 'img:complete-five',
            ensureContainerSmoke: async () => {},
            executeSingleRun: async params => {
              await new Promise(resolve => setTimeout(resolve, index === 5 ? 70 : index * 5));
              if (index === 5) {
                expect(completedCount).toBe(4);
                fifthSawAbort = Boolean(params.abortSignal?.aborted);
              }
              completedCount++;
              return {metadata: makeMetadata(key, index, 1), runDir: join(taskDir, 'trajectories', key), failedItems: []};
            },
          });
        }),
      );
      expect(completeFive.every(result => result.status === 'fulfilled')).toBe(true);
      expect(completedCount).toBe(5);
      expect(fifthSawAbort).toBe(false);

      // 完整观测模式仍响应用户显式取消，不把取消误当成兼容镜像重试。
      await writeDigestStamp('wf-cancel-five', 'dig-cancel-five');
      const userCancel = new AbortController();
      const cancelContext = makeSubRunCtx('wf-cancel-five', 'dig-cancel-five', 'cal_run_01', {
        preset: 'formal_5', complete_all_subruns: true,
      });
      cancelContext.signal = userCancel.signal;
      const cancelRun = executeAleCalibrationSubRun(cancelContext, {
        ensureImageTag: async () => 'img:cancel-five',
        ensureContainerSmoke: async () => {},
        executeSingleRun: async params => {
          userCancel.abort();
          expect(params.abortSignal?.aborted).toBe(true);
          throw new Error('用户取消');
        },
      });
      await expect(cancelRun).rejects.toThrow('用户取消');

      // build → smoke → rollout 每个边界响应取消，禁止取消后仍发模型。
      for (const phase of ['build', 'smoke']) {
        const workflowId = `wf-cancel-${phase}`;
        const digest = `dig-cancel-${phase}`;
        await writeDigestStamp(workflowId, digest);
        const controller = new AbortController();
        const context = makeSubRunCtx(workflowId, digest, 'cal_run_01', {preset:'formal_5', complete_all_subruns:true});
        context.signal = controller.signal;
        let smokeCalls = 0;
        let rolloutCalls = 0;
        await expect(executeAleCalibrationSubRun(context, {
          ensureImageTag: async () => {
            if (phase === 'build') controller.abort();
            return 'img:cancel-boundary';
          },
          ensureContainerSmoke: async (_task, _digest, _image, _verifier, signal) => {
            smokeCalls++;
            controller.abort();
            expect(signal?.aborted).toBe(true);
          },
          executeSingleRun: async () => {
            rolloutCalls++;
            throw new Error('不应派发');
          },
        })).rejects.toThrow();
        expect(smokeCalls).toBe(phase === 'build' ? 0 : 1);
        expect(rolloutCalls).toBe(0);
      }

      // --- Part C: 0/4 时绝不强杀第 5 路（因为 1/5 合法达标！） ---
      await writeDigestStamp('wf-0of4', 'dig-0of4');
      let run5SawAbortIn0of4 = false;
      const settled0of4 = await Promise.allSettled(
        ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05'].map((key, idx) =>
          executeAleCalibrationSubRun(makeSubRunCtx('wf-0of4', 'dig-0of4', key, { preset: 'formal_5' }), {
            ensureImageTag: async () => 'img:0of4',
            ensureContainerSmoke: async () => {},
            executeSingleRun: async (p) => {
              if (key === 'cal_run_05') {
                // 等待前 4 路全部以 reward=0 收官后，确认第 5 路未被 abort，随后第 5 路拿到满分 reward=1！
                await new Promise((r) => setTimeout(r, 80));
                run5SawAbortIn0of4 = Boolean(p.abortSignal?.aborted);
                return { metadata: makeMetadata(key, 5, 1), runDir: join(taskDir, 'trajectories', key), failedItems: [] };
              }
              await new Promise((r) => setTimeout(r, 10));
              return { metadata: makeMetadata(key, idx + 1, 0), runDir: join(taskDir, 'trajectories', key), failedItems: [] };
            },
          }),
        ),
      );

      expect(run5SawAbortIn0of4).toBe(false);
      expect(settled0of4.every((r) => r.status === 'fulfilled')).toBe(true);
      const recorded0of4: RecordedSubRun[] = settled0of4.map((res, i) => ({
        id: crypto.randomUUID(),
        sub_run_key: `cal_run_0${i + 1}`,
        status: 'succeeded',
        config: { preset: 'formal_5' },
        result: (res as PromiseFulfilledResult<Record<string, unknown>>).value,
        error: null,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
      }));
      const decision1of5 = planAleCalibrationSubRuns({
        project_key: 'ALE',
        workflow_id: 'wf-0of4',
        source_digest: 'dig-0of4',
        options: { preset: 'formal_5' },
        sub_runs: recorded0of4,
      });
      expect(decision1of5.action).toBe('succeeded');

      // --- Part D: formal_5plus1 5 路标定 0/5 未过线时，立即强杀仍在空跑的 demo_run_01 ---
      await writeDigestStamp('wf-0of5-demo', 'dig-0of5-demo');
      let demoAbortedByGroup = false;
      const settled0of5PlusDemo = await Promise.allSettled(
        ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05', 'demo_run_01'].map((key, idx) =>
          executeAleCalibrationSubRun(makeSubRunCtx('wf-0of5-demo', 'dig-0of5-demo', key, { preset: 'formal_5plus1' }), {
            ensureImageTag: async () => 'img:0of5',
            ensureContainerSmoke: async () => {},
            executeSingleRun: async (p) => {
              if (key === 'demo_run_01') {
                await new Promise<void>((_, reject) => {
                  const t = setTimeout(() => reject(new Error('demo_run_01 was NOT aborted after 0/5!')), 5_000);
                  const onAbort = () => {
                    clearTimeout(t);
                    demoAbortedByGroup = true;
                    reject(new Error('ALE Order v2 运行已取消'));
                  };
                  if (p.abortSignal?.aborted) onAbort();
                  else p.abortSignal?.addEventListener('abort', onAbort, { once: true });
                });
              }
              await new Promise((r) => setTimeout(r, 10));
              return { metadata: makeMetadata(key, idx + 1, 0), runDir: join(taskDir, 'trajectories', key), failedItems: [] };
            },
          }),
        ),
      );
      expect(demoAbortedByGroup).toBe(true);
      expect(settled0of5PlusDemo[5]?.status).toBe('rejected');
      if (settled0of5PlusDemo[5]?.status === 'rejected') {
        expect(String(settled0of5PlusDemo[5].reason)).toContain('同组早停联动取消');
      }

      // --- Part E: formal_5 出现 >=3 轮超时判 unmeasured 时，立即联动强杀仍在运行的 cal_run_04..05 ---
      await writeDigestStamp('wf-3to', 'dig-3to');
      let timeoutAbortedCount = 0;
      const settled3Timeouts = await Promise.allSettled(
        ['cal_run_01', 'cal_run_02', 'cal_run_03', 'cal_run_04', 'cal_run_05'].map((key, idx) =>
          executeAleCalibrationSubRun(makeSubRunCtx('wf-3to', 'dig-3to', key, { preset: 'formal_5' }), {
            ensureImageTag: async () => 'img:3to',
            ensureContainerSmoke: async () => {},
            executeSingleRun: async (p) => {
              if (idx >= 3) {
                await new Promise<void>((_, reject) => {
                  const t = setTimeout(() => reject(new Error(`${key} was NOT aborted after 3 timeouts!`)), 5_000);
                  const onAbort = () => {
                    clearTimeout(t);
                    timeoutAbortedCount += 1;
                    reject(new Error('ALE Order v2 运行已取消'));
                  };
                  if (p.abortSignal?.aborted) onAbort();
                  else p.abortSignal?.addEventListener('abort', onAbort, { once: true });
                });
              }
              await new Promise((r) => setTimeout(r, 10));
              return { metadata: makeMetadata(key, idx + 1, 0, true), runDir: join(taskDir, 'trajectories', key), failedItems: [] };
            },
          }),
        ),
      );
      expect(timeoutAbortedCount).toBe(2);
      expect(settled3Timeouts[3]?.status).toBe('rejected');
      expect(settled3Timeouts[4]?.status).toBe('rejected');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('P1-1 & P1-3 回归：跨进程 group_epoch 隔离、异常/TTL/128上限内存清理、无 preset 历史 5+1 兼容、单飞镜像锁释放与冒烟脚本 SHA-256 缓存刷新', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-p1-epoch-smoke-img-'));
    try {
      // 1. 历史 5+1 记录含失败 demo_run_01 时：默认自动归一为纯 formal_5（2/5 标定已达标即直接判 succeeded 放行第 8 步，绝不因废弃 demo_run 阻断或烧钱补跑！）
      const legacyCalRuns = [1, 2, 3, 4, 5].map((i) => mockSubRun(`cal_run_0${i}`, 'succeeded', i <= 2, {}));
      const legacyFailedDemo = mockSubRun('demo_run_01', 'succeeded', false, {});
      const legacyNormalized = planAleCalibrationSubRuns({
        project_key: 'ALE',
        workflow_id: 'wf-legacy-5p1',
        source_digest: 'dig-legacy-5p1',
        options: {},
        sub_runs: [...legacyCalRuns, legacyFailedDemo],
      });
      expect(legacyNormalized.action).toBe('succeeded');
      if (legacyNormalized.action === 'succeeded') {
        expect(legacyNormalized.summary).toMatchObject({
          mode: 'formal_5',
          calibration_pass_count: 2,
          qualification_status: 'formal_qualified',
        });
      }

      // 2. 准备 Order v2 staged 任务夹具
      const taskId = 'FIN-V2-P1-001';
      const wfDir = join(tmp, 'wf-p1', 'custom-steps', 'ALE');
      const taskDir = join(wfDir, 'staged', 'tasks', taskId);
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution'), { recursive: true });
      await mkdir(join(taskDir, 'tests'), { recursive: true });
      await writeFile(join(taskDir, 'task.toml'), '[metadata]\ntask_id = "FIN-V2-P1-001"\n', 'utf8');
      await writeFile(join(taskDir, 'environment', 'Dockerfile'), 'FROM ubuntu:22.04\nUSER root\nUSER user\n', 'utf8');
      await writeFile(join(taskDir, 'instruction.md'), '核算净敞口。\n', 'utf8');
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify({
          task_id: taskId,
          version: '1.0.0',
          software_and_tools: [{ name: 'R Statistical Computing', package_id: 'r-base-core', executables: ['Rscript'] }],
          requiredSystemPackages: ['r-base-core'],
        }),
        'utf8',
      );
      await writeFile(
        join(taskDir, 'solution', 'solve.sh'),
        '#!/usr/bin/env bash\nset -euo pipefail\nRscript /solution/solve.R\n',
        'utf8',
      );
      await writeFile(join(taskDir, 'tests', 'test.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(taskDir, 'tests', 'grade.py'), 'print("v1")\n', 'utf8');
      await writeFile(
        join(wfDir, 'staged', '.source-digest.json'),
        JSON.stringify({ workflow_id: 'wf-epoch', source_digest: 'dig-epoch', task_id: taskId }) + '\n',
        'utf8',
      );

      // 3. ensureOrderV2ImageTag：并发时严格单飞，结算后立即释放 inflightOrderV2Images（外部 docker rmi 后再次调用必重调 imageBuilder）
      let imageBuildCalls = 0;
      const mockImageBuilder = async (_dir: string, opts?: { imageTag?: string }) => {
        imageBuildCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return opts?.imageTag || 'img:built';
      };
      const concurrentTags = await Promise.all(
        [1, 2, 3, 4, 5].map(() => ensureOrderV2ImageTag(taskDir, 'wf-epoch', 'dig-epoch', mockImageBuilder as any)),
      );
      expect(imageBuildCalls).toBe(1);
      expect(new Set(concurrentTags).size).toBe(1);
      expect(getAleCalibrationTrackerStatsForTest().inflightImages).toBe(0);

      // 结算后再次调用（模拟外部 docker rmi prune 后重跑）：不拿死缓存，重新走 buildOrderV2TaskImage（内含 inspect 复用或重建）
      await ensureOrderV2ImageTag(taskDir, 'wf-epoch', 'dig-epoch', mockImageBuilder as any);
      expect(imageBuildCalls).toBe(2);
      expect(getAleCalibrationTrackerStatsForTest().inflightImages).toBe(0);

      // 4. ensureOrderV2ContainerSmoke：原地修改 grade.py / solve.sh / test.sh 实时 SHA-256 变更必然重跑冒烟；缓存严控 <= 64 项
      let smokeCalls = 0;
      let gradeBroken = false;
      const smokeRunner = async () => {
        smokeCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (gradeBroken) throw new Error('patched grade.py syntax error in smoke');
        return { reward: 1 as const, raw_score: 1.0 };
      };
      await Promise.all(
        [1, 2, 3].map(() => ensureOrderV2ContainerSmoke(taskDir, 'dig-epoch', 'img:v1', smokeRunner as any)),
      );
      expect(smokeCalls).toBe(1);
      await ensureOrderV2ContainerSmoke(taskDir, 'dig-epoch', 'img:v1', smokeRunner as any);
      expect(smokeCalls).toBe(1); // 内容未变命中缓存

      // 原地修改 grade.py 为坏脚本（sourceDigest 与 imageTag 完全不变） -> 必须穿透旧缓存并阻断！
      gradeBroken = true;
      await writeFile(join(taskDir, 'tests', 'grade.py'), 'raise RuntimeError("bad patch")\n', 'utf8');
      await expect(ensureOrderV2ContainerSmoke(taskDir, 'dig-epoch', 'img:v1', smokeRunner as any)).rejects.toThrow(
        /patched grade\.py syntax error/,
      );
      expect(smokeCalls).toBe(2);

      // 修复 grade.py 后重跑通过并缓存，再原地修改 solve.sh 再次触发重检
      gradeBroken = false;
      await writeFile(join(taskDir, 'tests', 'grade.py'), 'print("v2-fixed")\n', 'utf8');
      await ensureOrderV2ContainerSmoke(taskDir, 'dig-epoch', 'img:v1', smokeRunner as any);
      expect(smokeCalls).toBe(3);
      await writeFile(
        join(taskDir, 'solution', 'solve.sh'),
        '#!/usr/bin/env bash\nset -euo pipefail\nRscript /solution/solve_v2.R\n',
        'utf8',
      );
      await ensureOrderV2ContainerSmoke(taskDir, 'dig-epoch', 'img:v1', smokeRunner as any);
      expect(smokeCalls).toBe(4);

      // 连续写入 70 个不同 sourceDigest 验证 passedOrderV2Smokes 严格不超过 64
      for (let i = 0; i < 70; i += 1) {
        await ensureOrderV2ContainerSmoke(taskDir, `dig-cap-${i}`, 'img:v1', async () => ({ reward: 1, raw_score: 1 }));
      }
      expect(getAleCalibrationTrackerStatsForTest().passedSmokes).toBeLessThanOrEqual(64);
      expect(getAleCalibrationTrackerStatsForTest().inflightSmokes).toBe(0);

      // 5. 跨进程 group_epoch 隔离：模拟 API 进程未清理 Worker 内存，旧 epoch 早停熔断绝不误伤同 (workflow_id, source_digest) 的新 epoch！
      triggerInFlightAleCalibrationAbort('wf-epoch:dig-epoch:epoch-old', '旧运行组 4/4 早停');
      const makeSubCtx = (subRunKey: string, groupEpoch: string): any => ({
        project_key: 'ALE',
        project_id: 'p-ale',
        workflow_id: 'wf-epoch',
        step_key: 'ale_calibrate_8plus1',
        sub_run_key: subRunKey,
        source_digest: 'dig-epoch',
        sandbox_dir: join(tmp, `sb-${groupEpoch}-${subRunKey}`),
        project_workflow_dir: wfDir,
        question_draft: { question: '核算净敞口。' },
        attachments: [],
        run_config: { preset: 'formal_5', group_epoch: groupEpoch, skip_container_smoke: true },
        run_input: {},
        signal: new AbortController().signal,
      });
      const mkMeta = (runId: string, reward: 0 | 1) => ({
        schema_version: 'ale.order_v2.metadata.v1' as const,
        task_id: taskId,
        task_version: '1.0.0',
        run_id: runId,
        run_index: 1,
        model: 'gpt-6.3-astra',
        reasoning_effort: 'medium',
        harness: 'Codex',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        timeout_sec: 5400,
        timed_out: false,
        termination_status: 'completed' as const,
        reward,
        raw_score: reward,
        success: reward === 1,
        tool_calls: 12,
        professional_software_calls: 6,
        professional_software_breakdown: { 'R Statistical Computing': 6 },
        trajectory_tokens_cl100k: 135_000,
        api_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, cached_input_tokens: 0, reasoning_output_tokens: 0 },
        reasoning_exposed: false,
      });

      // 旧 epoch 迟到任务仍被精准拦截
      await expect(
        executeAleCalibrationSubRun(makeSubCtx('cal_run_05', 'epoch-old'), {
          ensureImageTag: async () => 'img:ok',
          executeSingleRun: async () => ({ metadata: mkMeta('cal_run_05', 1), runDir: taskDir, failedItems: [] }),
        }),
      ).rejects.toThrow(/同组早停联动取消：旧运行组 4\/4 早停/);

      // 新 epoch 完全隔离，正常执行成功！
      const newEpochOut = await executeAleCalibrationSubRun(makeSubCtx('cal_run_01', 'epoch-new'), {
        ensureImageTag: async () => 'img:ok',
        executeSingleRun: async () => ({ metadata: mkMeta('cal_run_01', 1), runDir: taskDir, failedItems: [] }),
      });
      expect(newEpochOut.run_success).toBe(true);
      expect(newEpochOut.declared_prof_software).toEqual(['R Statistical Computing']);

      // 6. 异常中断 / TTL 超期回收：当同组部分子运行抛异常结束且 controllers 归零时立即释放内存；空置 >10 分钟组自动淘汰
      await Promise.allSettled([
        executeAleCalibrationSubRun(makeSubCtx('cal_run_01', 'epoch-err'), {
          ensureImageTag: async () => 'img:ok',
          executeSingleRun: async () => ({ metadata: mkMeta('cal_run_01', 1), runDir: taskDir, failedItems: [] }),
        }),
        executeAleCalibrationSubRun(makeSubCtx('cal_run_02', 'epoch-err'), {
          ensureImageTag: async () => 'img:ok',
          executeSingleRun: async () => {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error('Docker daemon socket disconnected');
          },
        }),
      ]);
      // epoch-err 因异常退出在 finally 立即清理，仅剩刚才单跑 1/5 的 epoch-new 处于静置态
      expect(getAleCalibrationTrackerStatsForTest().activeGroups).toBe(1);

      // 推进时钟 >10 分钟与 >30 秒：静置未满组与过期 aborted 记录全部清零
      pruneStaleAleCalibrationGroups(Date.now() + 11 * 60_000);
      expect(getAleCalibrationTrackerStatsForTest().activeGroups).toBe(0);
      expect(getAleCalibrationTrackerStatsForTest().abortedGroups).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});


describe('完整五轮观测与镜像失败边界', () => {
  test('complete_all_subruns 等待第五次，五次完成后才裁决过易', () => {
    const options={preset:'formal_5',complete_all_subruns:true};
    const base={project_key:'ALE',workflow_id:'wf-complete',source_digest:'digest',options};
    const four=[1,2,3,4].map(i=>mockSubRun(`cal_run_0${i}`,'succeeded',true));
    expect(planAleCalibrationSubRuns({...base,sub_runs:[...four,mockSubRun('cal_run_05','running')]}).action).toBe('wait');
    const done=planAleCalibrationSubRuns({...base,sub_runs:[...four,mockSubRun('cal_run_05','succeeded',true)]});
    expect(done.action).toBe('early_stop_failed');
    expect(done.summary?.calibration_completed).toBe(5);
    expect(planAleCalibrationSubRuns({...base,sub_runs:[...four,mockSubRun('cal_run_05','failed')]}).action).toBe('early_stop_failed');
  });
  test('取消或构建失败仅调用一次，不回退兼容镜像', async () => {
    let calls=0;
    const builder=async()=>{calls++;throw new Error('Docker build 已取消');};
    await expect(ensureOrderV2ImageTag('/tmp/no-build','wf-cancel','digest',builder)).rejects.toThrow('已取消');
    expect(calls).toBe(1);
    await expect(ensureOrderV2ImageTag('/tmp/no-build','wf-cancel','digest',builder,true)).rejects.toThrow('禁止');
    expect(calls).toBe(1);
  });
});

test('取消终态不补发，全取消及部分完成余取消均保留终态，早停保留失败依据', () => {
  const base = {project_key:'ALE', workflow_id:'cancel-terminal', source_digest:'digest', options:{preset:'formal_5', complete_all_subruns:true}};
  const cancelled = [1,2,3,4,5].map(index => mockSubRun(`cal_run_0${index}`, 'cancelled'));
  const all = planAleCalibrationSubRuns({...base, sub_runs:cancelled});
  expect(all.action).toBe('failed');
  expect(all.summary?.cancelled).toBe(true);
  const partial = planAleCalibrationSubRuns({...base, sub_runs:[mockSubRun('cal_run_01','succeeded',false),...cancelled.slice(1)]});
  expect(partial.action).toBe('failed');
  expect(partial.summary?.cancelled).toBe(true);
  const early = planAleCalibrationSubRuns({...base, options:{preset:'formal_5'}, sub_runs:[...[1,2,3,4].map(index => mockSubRun(`cal_run_0${index}`,'succeeded',true)),cancelled[4]!]});
  expect(early.action).toBe('early_stop_failed');
  expect(early.summary?.cancelled).toBeUndefined();
  expect(planAleCalibrationSubRuns({...base, sub_runs:[]}).action).toBe('enqueue');
});

test('冒烟取消信号传递且失败不缓存，取消后的重试执行真实mock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ale-cancel-smoke-'));
  try {
    await mkdir(join(dir, 'solution'));
    await writeFile(join(dir, 'solution', 'solve.sh'), 'exit 0');
    const cancel = new AbortController();
    let called = 0;
    const runner: any = async (_task: string, _image: string, options: any) => {
      called++;
      expect(options.signal).toBe(cancel.signal);
      cancel.abort();
      return {reward: 1, raw_score: 1};
    };
    await expect(ensureOrderV2ContainerSmoke(dir,'digest','image',runner,'verifier',cancel.signal)).rejects.toThrow();
    expect(called).toBe(1);
    await ensureOrderV2ContainerSmoke(dir,'digest','image',async () => {called++;return {reward:1,raw_score:1};},'verifier');
    expect(called).toBe(2);
    await expect(ensureOrderV2ContainerSmoke(dir,'digest','image',runner,'verifier',cancel.signal)).rejects.toThrow();
    expect(called).toBe(2);
  } finally {await rm(dir,{recursive:true,force:true});}
});
