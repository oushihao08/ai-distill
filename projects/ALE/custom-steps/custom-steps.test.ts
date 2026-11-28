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
  executeAleCalibrationSubRun,
  planAleCalibrationSubRuns,
  resolveAleCalibrationPolicy,
} from './calibrate-8plus1';
import { ALE_CUSTOM_STEPS } from './index';
import { runAlePreAuthoringLock } from './pre-authoring-lock';
import { auditAleAntiSpoilerDesign, auditAleRubricGateBalance, executeAleVerifyGate } from './verify-gate';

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
  test('ale_pre_authoring_lock：锁定 environment/input/附件N.docx 与确定性 SHA-256（兼容仅哈希摘要输入与正文/分册输入），拒绝空材料', async () => {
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
          environment_input_path: 'environment/input/附件1.docx',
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
  });

  test('auditAleRubricGateBalance：拦截 ≥4 项时 100% 全设 is_key_gate=true 的误杀配置，放行 70/30 分层', () => {
    const allKeyGates = Array.from({ length: 8 }, (_, idx) => ({
      id: `C0${idx + 1}`,
      weight: 0.125,
      is_key_gate: true,
    }));
    const bad = auditAleRubricGateBalance({ pass_threshold: 0.85, criteria: allKeyGates });
    expect(bad.passed).toBe(false);
    expect(bad.warning_or_error).toMatch(/全部被设为 is_key_gate=true/);

    const overrideOk = auditAleRubricGateBalance({ pass_threshold: 0.85, criteria: allKeyGates }, true);
    expect(overrideOk.passed).toBe(true);

    const balancedCriteria = [
      { id: 'C01', weight: 0.18, is_key_gate: true },
      { id: 'C02', weight: 0.18, is_key_gate: true },
      { id: 'C03', weight: 0.17, is_key_gate: true },
      { id: 'C04', weight: 0.17, is_key_gate: true },
      { id: 'C05', weight: 0.1, is_key_gate: false },
      { id: 'C06', weight: 0.1, is_key_gate: false },
      { id: 'C07', weight: 0.1, is_key_gate: false },
    ];
    const good = auditAleRubricGateBalance({ pass_threshold: 0.85, criteria: balancedCriteria });
    expect(good.passed).toBe(true);
    expect(good.key_gates).toBe(4);
    expect(good.total).toBe(7);

    const overWeighted = [
      { id: 'C01', weight: 15, is_key_gate: true },
      { id: 'C02', weight: 15, is_key_gate: true },
      { id: 'C03', weight: 15, is_key_gate: true },
      { id: 'C04', weight: 15, is_key_gate: true },
      { id: 'C05', weight: 15, is_key_gate: true },
      { id: 'C06', weight: 18, is_key_gate: true },
      { id: 'C07', weight: 7, is_key_gate: false },
    ];
    const blockedOverweight = auditAleRubricGateBalance({ pass_threshold: 0.92, criteria: overWeighted });
    expect(blockedOverweight.passed).toBe(false);
    expect(blockedOverweight.warning_or_error).toMatch(/超过 80% 上限/);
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

  test('默认策略切换为 Order v2 formal_5plus1（5+1=6 槽单波同发），移除旧版 formal_8plus1 并阻断非 Order v2 题包', async () => {
    const calStepDef = ALE_CUSTOM_STEPS.find((s) => s.step_key === 'ale_calibrate_8plus1');
    expect(calStepDef).toBeDefined();
    expect(calStepDef!.max_parallel_subruns).toBeLessThanOrEqual(MAX_ALLOWED_PARALLEL_SUBRUNS);
    expect(calStepDef!.ui_presets?.some((p) => p.value === 'formal_8plus1')).toBe(false);
    expect(calStepDef!.ui_presets?.[0]?.value).toBe('formal_5plus1');

    const defaultPolicy = resolveAleCalibrationPolicy();
    expect(defaultPolicy).toMatchObject({
      preset: 'formal_5plus1',
      calibration_runs: 5,
      min_pass: 1,
      max_pass: 3,
      demo_required: 1,
      demo_parallel: 1,
      demo_max_attempts: 3,
      reasoning_effort: 'xhigh',
      concurrent_demo_with_calibration: true,
      is_formal_5plus1: true,
      strict_reward_one: true,
    });
    // 旧版 formal_8plus1 字符串自动回落至默认 formal_5plus1
    expect(resolveAleCalibrationPolicy({ preset: 'formal_8plus1' }).preset).toBe('formal_5plus1');

    // 默认首轮直接同发 cal_run_01..05 + demo_run_01 共 6 路
    const initConcurrent = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5p1',
      source_digest: 'dig-5p1',
      sub_runs: [],
      options: {},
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
      expect(initConcurrent.next_sub_runs[0]?.input).toMatchObject({
        phase: 'calibration',
        run_index: 1,
        model: 'gpt-6.1-sol',
      });
      expect(initConcurrent.next_sub_runs[5]?.input).toMatchObject({
        phase: 'clean_trajectory',
        run_index: 1,
        model: 'gpt-5.6-sol',
      });
    }

    // 显式传 concurrent_demo_with_calibration=false：支持两波模式
    const twoWaveOpts = { preset: 'formal_5plus1', concurrent_demo_with_calibration: false };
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
      expect(infraCrash.repair_evaluation?.verdict).toBe('manual_override');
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

  test('formal_5plus1 并发顺序与补发闭环：demo_run 先过须等 5 轮标定完结才判成功；首波 demo 失败自动补发直至耗尽', () => {
    const opts = { preset: 'formal_5plus1' };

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
      expect(exhausted.repair_evaluation?.action_items[0]).toMatch(/标定已达标（2\/5）/);
    }
  });

  test('auditAleAntiSpoilerDesign：拦截 >16 个固定过程字段剧透与缺失 M10 表层诱饵反例，放行黑盒终点设计', () => {
    const wideSpoilerDoc =
      '工作簿列依次为 `项目、截点、到账、一般天数、加倍天数、期初本金A、期初本金B、期初费用、期初已定息、期初一般息A、期初一般息B、期初加倍息、本段一般息A、本段一般息B、本段加倍息、B口径差、分前总额、期末总额`。';
    const badWide = auditAleAntiSpoilerDesign(wideSpoilerDoc, { variants: [] });
    expect(badWide.passed).toBe(false);
    expect(badWide.issues.join(' | ')).toMatch(/超过 16 个终点键上限/);
    expect(badWide.issues.join(' | ')).toMatch(/shallow_decoy_trap/);

    const cleanEndpointDoc =
      '工作簿汇总表仅需列出 `核定有效本金、基准日一般利息、迟延加倍债务利息、已证实第三方追索上限、基准日可入账净敞口、压力情景未清余额` 六项终点指标。';
    const good = auditAleAntiSpoilerDesign(cleanEndpointDoc, {
      variants: [{ id: 'M10_shallow_decoy_trap', kind: 'shallow_decoy_trap' }],
    });
    expect(good.passed).toBe(true);
    expect(good.issues).toEqual([]);
  });

  test('结构化返修评价 JSON（repair_evaluation）：强制 JSON 对象校验，自动聚合失分热点并推荐免重跑重评', () => {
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
    expect(evalJson.schema_version).toBe('custom_repair_eval_v1');
    expect(evalJson.verdict).toBe('needs_grader_patch');
    expect(evalJson.recommended_scope).toBe('grader_only_regrade');
    expect(evalJson.failed_criteria_hotspots[0]).toMatchObject({
      criterion_id: 'C06_RESP',
      fail_rate: 1,
    });
    expect(validateRepairEvaluationJson(evalJson).action_items.length).toBeGreaterThan(0);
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

  test('默认 Order v2 标定超时为 90 分钟（抽测 75 分钟）、拦截键名内嵌说明括号并识别 ≥3 路同值全灭告警', () => {
    const defPolicy = resolveAleCalibrationPolicy({});
    expect(defPolicy.timeout_minutes).toBe(90);
    expect(resolveAleCalibrationPolicy({ preset: 'sample_3plus1' }).timeout_minutes).toBe(75);

    const badParen = auditAleAntiSpoilerDesign(
      '请输出指标 `总费用差额（完整补正减核心精简）` 与 `配对样本量（例）`。',
      { variants: [{ kind: 'shallow_decoy_trap' }] },
    );
    expect(badParen.passed).toBe(false);
    expect(badParen.issues.some((i) => i.includes('尾部内嵌说明性括号'))).toBe(true);

    const okUnitParen = auditAleAntiSpoilerDesign(
      '请输出指标 `总费用差额` 与 `配对样本量（例）`。',
      { variants: [{ kind: 'shallow_decoy_trap' }] },
    );
    expect(okUnitParen.passed).toBe(true);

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
    expect(diag.action_items.some((a) => a.includes('同值全灭熔断告警'))).toBe(true);
  });

  test('formal_5plus1（6 槽）与 sample_3plus1（4 槽）：严格 1 Agent = 1 槽位并发规划、>=3 超时判 unmeasured 与 ui_presets 声明完整', () => {
    const calStepDef = ALE_CUSTOM_STEPS.find((s) => s.step_key === 'ale_calibrate_8plus1')!;
    expect(calStepDef.ui_presets?.[0]).toMatchObject({
      value: 'formal_5plus1',
      default_parallel_slots: 6,
      total_units: 6,
    });

    const p5p1 = resolveAleCalibrationPolicy({ preset: 'formal_5plus1' });
    expect(p5p1).toMatchObject({
      preset: 'formal_5plus1',
      calibration_runs: 5,
      min_pass: 1,
      max_pass: 3,
      demo_required: 1,
      demo_parallel: 1,
      demo_max_attempts: 3,
      concurrent_demo_with_calibration: true,
      reasoning_effort: 'xhigh',
      timeout_minutes: 90,
      is_formal_5plus1: true,
      strict_reward_one: true,
    });

    const wave5p1 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-5p1',
      source_digest: 'dig-5p1',
      options: { preset: 'formal_5plus1' },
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

    // sample_3plus1 首轮严格规划 4 槽（3 标定 + 1 对照）
    const wave3p1 = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-3p1',
      source_digest: 'dig-3p1',
      options: { preset: 'sample_3plus1' },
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

  test('staged/.source-digest.json 防串版、Order v2 第8步 trajectories/control_trajectories 同步与 regrade_only 超时保留', async () => {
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
              model: 'gpt-6.1-sol',
              reasoning_effort: 'xhigh',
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
      const regradeTimedOut = await executeAleCalibrationSubRun({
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
      expect(regradeTimedOut.normalized_score).toBe(1);
      expect(regradeTimedOut.reward).toBe(0);
      expect(regradeTimedOut.run_success).toBe(false);
      expect(regradeTimedOut.termination_status).toBe('timeout');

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
      await deliverFromWorkbench(deliveryInputV1, archiveOutV1);

      expect(existsSync(join(archiveOutV1, 'tasks', 'FIN-V2-001', 'trajectories', 'cal_run_01', 'metadata.json'))).toBe(true);
      expect(existsSync(join(archiveOutV1, 'tasks', 'FIN-V2-001', 'trajectories', 'cal_run_aborted_partial'))).toBe(false);
      expect(existsSync(join(archiveOutV1, 'tasks', 'FIN-V2-001', 'control_trajectories', 'demo_run_01', 'metadata.json'))).toBe(true);
      expect(existsSync(join(archiveOutV1, 'tasks', 'FIN-V2-001', 'evidence', 'calibration.json'))).toBe(true);
      expect(existsSync(join(archiveOutV1, 'delivery_FIN-V2-001.zip'))).toBe(true);
      const statusMd = await readFile(join(archiveOutV1, '交付状态与待办核验_FIN-V2-001.md'), 'utf8');
      expect(statusMd).toContain('Order v2 5+1 隔离容器标定');
      expect(statusMd).toContain('- [x] Order v2 5+1 隔离容器标定');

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
});
