/**
 * 被测对象：`server/run-group/`（跨项目事务式多子运行组协调器、5+1 / 3+1 / 多模型面板屏障、早停撤单、同值全灭诊断与声明式工厂）。
 * 验证边界：纯函数状态机与 `CustomStepRegistry` 注册契约验证，不发起真实模型或数据库调用。
 */
import { describe, expect, test } from 'bun:test';
import { CustomStepRegistry, defineProjectCustomSteps } from '../custom-steps/registry';
import type { RecordedSubRun } from '../custom-steps/contract';
import {
  buildRunGroupRepairEvaluation,
  defineRunGroupCustomStep,
  deriveDeterministicGroupId,
  planTransactionalRunGroup,
  type CalibrationControlTopology,
  type ModelPanelTopology,
  type RunGroupCoordinatorSpec,
} from './index';

function makeRun(
  key: string,
  status: RecordedSubRun['status'],
  result: Record<string, unknown> | null,
  error: string | null = null,
): RecordedSubRun {
  return {
    id: crypto.randomUUID(),
    sub_run_key: key,
    status,
    config: {},
    result,
    error,
    started_at: new Date().toISOString(),
    finished_at: status === 'waiting' || status === 'running' ? null : new Date().toISOString(),
  };
}

const fivePlusOneSpec: RunGroupCoordinatorSpec = {
  resolveTopology: (opts): CalibrationControlTopology => {
    const preset = typeof opts?.preset === 'string' ? opts.preset : 'formal_5plus1';
    if (preset === 'sample_3plus1') {
      return {
        kind: 'calibration_plus_control',
        preset_key: 'sample_3plus1',
        label: '3+1 标定组',
        calibration: {
          runs: 3,
          model: 'gpt-6.1-sol',
          reasoning_effort: 'xhigh',
          pass_range: [1, 2],
          strict_reward_one: true,
          fail_fast_impossible: true,
        },
        control: {
          required_passes: 1,
          parallel_attempts: 1,
          max_attempts: 2,
          model: 'gpt-5.6-sol',
          reasoning_effort: 'xhigh',
          schedule: 'concurrent',
        },
        timeout_minutes: 75,
        regrade_only: opts?.regrade_only === true,
      };
    }
    return {
      kind: 'calibration_plus_control',
      preset_key: 'formal_5plus1',
      label: '5+1 正式标定组',
      calibration: {
        runs: 5,
        model: 'gpt-6.1-sol',
        reasoning_effort: 'xhigh',
        pass_range: [1, 3],
        strict_reward_one: true,
        abort_at_timeouts: 3,
        fail_fast_impossible: true,
        min_avg_tool_calls: 10,
      },
      control: {
        required_passes: 1,
        parallel_attempts: 1,
        max_attempts: 3,
        model: 'gpt-5.6-sol',
        reasoning_effort: 'xhigh',
        schedule: 'concurrent',
      },
      timeout_minutes: 90,
      regrade_only: opts?.regrade_only === true,
    };
  },
};

const fourModelPanelSpec: RunGroupCoordinatorSpec = {
  resolveTopology: (opts): ModelPanelTopology => ({
    kind: 'model_panel',
    preset_key: 'panel_4models_judge',
    label: '4 模型独立作答+裁判评分',
    slots: [
      { slot_key: 'slot_gpt', model: 'gpt-6.1-sol', provider_or_harness: 'codex', judge_model: 'gpt-6.1-sol' },
      { slot_key: 'slot_claude', model: 'claude-4.6-opus', provider_or_harness: 'api', judge_model: 'gpt-6.1-sol' },
      { slot_key: 'slot_gemini', model: 'gemini-3.1-pro', provider_or_harness: 'api', judge_model: 'gpt-6.1-sol' },
      { slot_key: 'slot_deepseek', model: 'deepseek-r2', provider_or_harness: 'api', judge_model: 'gpt-6.1-sol' },
    ],
    verdict_mode: opts?.mode === 'range' ? 'pass_count_in_range' : 'all_below_max_score',
    default_max_score_100: 60,
    pass_range: [1, 2],
    fail_fast_on_slot_violation: true,
    timeout_minutes: 60,
    regrade_only: opts?.regrade_only === true,
  }),
};

describe('Transactional Run-Group Engine (5+1, 3+1, 4-Model Panel)', () => {
  test('5+1 首轮原子展开 6 个独立单槽任务，遵守全员完赛屏障并在示范首轮失利后单槽补发', () => {
    const wf = 'wf-001';
    const digest = 'sha-v1';
    const gid = deriveDeterministicGroupId(wf, digest, 'formal_5plus1');

    // 1. 首轮：5 标定 + 1 示范 = 6 个独立单槽子任务
    const wave1 = planTransactionalRunGroup(
      { project_key: 'ALE_V2', workflow_id: wf, source_digest: digest, sub_runs: [] },
      fivePlusOneSpec,
    );
    expect(wave1.action).toBe('enqueue');
    if (wave1.action === 'enqueue') {
      expect(wave1.next_sub_runs).toHaveLength(6);
      expect(wave1.next_sub_runs.map((r) => r.sub_run_key)).toEqual([
        'cal_run_01',
        'cal_run_02',
        'cal_run_03',
        'cal_run_04',
        'cal_run_05',
        'demo_run_01',
      ]);
      expect(wave1.next_sub_runs.every((r) => r.config?.group_id === gid)).toBe(true);
    }

    // 2. 屏障验证：即使标定已过 2 路且示范已过 1 路，只要仍有 3 路标定在途，严禁提前判 succeeded
    const partial = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: wf,
        source_digest: digest,
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 15 }),
          makeRun('cal_run_02', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 14 }),
          makeRun('cal_run_03', 'running', null),
          makeRun('cal_run_04', 'waiting', null),
          makeRun('cal_run_05', 'waiting', null),
          makeRun('demo_run_01', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 12 }),
        ],
      },
      fivePlusOneSpec,
    );
    expect(partial.action).toBe('wait');

    // 3. 标定 5 路全部完赛（2/5 达标），若 demo_run_01 未过（reward=0），自动单槽补发 demo_run_02
    const needRetryDemo = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: wf,
        source_digest: digest,
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 15 }),
          makeRun('cal_run_02', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 14 }),
          makeRun('cal_run_03', 'succeeded', { reward: 0, normalized_score: 0.7, tool_calls: 12 }),
          makeRun('cal_run_04', 'succeeded', { reward: 0, normalized_score: 0.6, tool_calls: 11 }),
          makeRun('cal_run_05', 'succeeded', { reward: 0, normalized_score: 0.5, tool_calls: 13 }),
          makeRun('demo_run_01', 'succeeded', { reward: 0, normalized_score: 0.8, tool_calls: 12 }),
        ],
      },
      fivePlusOneSpec,
    );
    expect(needRetryDemo.action).toBe('enqueue');
    if (needRetryDemo.action === 'enqueue') {
      expect(needRetryDemo.next_sub_runs.map((r) => r.sub_run_key)).toEqual(['demo_run_02']);
    }

    // 4. demo_run_02 通过 -> 整组事务屏障收束 succeeded
    const allDone = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: wf,
        source_digest: digest,
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 15 }),
          makeRun('cal_run_02', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 14 }),
          makeRun('cal_run_03', 'succeeded', { reward: 0, normalized_score: 0.7, tool_calls: 12 }),
          makeRun('cal_run_04', 'succeeded', { reward: 0, normalized_score: 0.6, tool_calls: 11 }),
          makeRun('cal_run_05', 'succeeded', { reward: 0, normalized_score: 0.5, tool_calls: 13 }),
          makeRun('demo_run_01', 'succeeded', { reward: 0, normalized_score: 0.8, tool_calls: 12 }),
          makeRun('demo_run_02', 'succeeded', { reward: 1, normalized_score: 1, tool_calls: 16 }),
        ],
      },
      fivePlusOneSpec,
    );
    expect(allDone.action).toBe('succeeded');
    if (allDone.action === 'succeeded') {
      expect(allDone.summary).toMatchObject({
        calibration_pass_count: 2,
        control_pass_count: 1,
        qualified: true,
      });
    }
  });

  test('5+1 与 3+1 事务级早停撤单：>=3 超时熔断 unmeasured、超上限偏易撤单、数学必败撤单', () => {
    // >=3 超时立即 unmeasured 早停
    const timeoutStop = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: 'wf-to',
        source_digest: 'dig',
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 0, timed_out: true }),
          makeRun('cal_run_02', 'succeeded', { reward: 0, termination_status: 'timeout' }),
          makeRun('cal_run_03', 'succeeded', { reward: 0, timed_out: true }),
          makeRun('cal_run_04', 'running', null),
          makeRun('cal_run_05', 'waiting', null),
          makeRun('demo_run_01', 'running', null),
        ],
      },
      fivePlusOneSpec,
    );
    expect(timeoutStop.action).toBe('early_stop_failed');
    if (timeoutStop.action === 'early_stop_failed') {
      expect(timeoutStop.cancel_waiting_sub_runs).toBe(true);
      expect(timeoutStop.summary?.unmeasured).toBe(true);
    }

    // 4 连过超出上限 3 -> 立即早停
    const tooEasy = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: 'wf-easy',
        source_digest: 'dig',
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 1 }),
          makeRun('cal_run_02', 'succeeded', { reward: 1 }),
          makeRun('cal_run_03', 'succeeded', { reward: 1 }),
          makeRun('cal_run_04', 'succeeded', { reward: 1 }),
          makeRun('cal_run_05', 'running', null),
          makeRun('demo_run_01', 'running', null),
        ],
      },
      fivePlusOneSpec,
    );
    expect(tooEasy.action).toBe('early_stop_failed');
    if (tooEasy.action === 'early_stop_failed') {
      expect(tooEasy.cancel_waiting_sub_runs).toBe(true);
      expect(tooEasy.repair_evaluation?.verdict).toBe('too_easy_tighten');
    }

    // 3+1 首轮展开 4 槽（3 标定 + 1 对照），3 路全败时立即早停取消在途 demo_run_01
    const init3p1 = planTransactionalRunGroup(
      { project_key: 'ALE_V2', workflow_id: 'wf-3p1', source_digest: 'dig', options: { preset: 'sample_3plus1' }, sub_runs: [] },
      fivePlusOneSpec,
    );
    expect(init3p1.action).toBe('enqueue');
    if (init3p1.action === 'enqueue') {
      expect(init3p1.next_sub_runs).toHaveLength(4);
    }

    const hard3p1 = planTransactionalRunGroup(
      {
        project_key: 'ALE_V2',
        workflow_id: 'wf-3p1',
        source_digest: 'dig',
        options: { preset: 'sample_3plus1' },
        sub_runs: [
          makeRun('cal_run_01', 'succeeded', { reward: 0 }),
          makeRun('cal_run_02', 'succeeded', { reward: 0 }),
          makeRun('cal_run_03', 'succeeded', { reward: 0 }),
          makeRun('demo_run_01', 'running', null),
        ],
      },
      fivePlusOneSpec,
    );
    expect(hard3p1.action).toBe('early_stop_failed');
    if (hard3p1.action === 'early_stop_failed') {
      expect(hard3p1.cancel_waiting_sub_runs).toBe(true);
    }
  });

  test('4 个不同模型作答+独立评分面板（4 槽）：首轮 4 槽并发、单模型破红线早停撤单、全员收齐后达标', () => {
    const init4 = planTransactionalRunGroup(
      { project_key: 'PANEL_PROJ', workflow_id: 'wf-4m', source_digest: 'dig-4m', sub_runs: [] },
      fourModelPanelSpec,
    );
    expect(init4.action).toBe('enqueue');
    if (init4.action === 'enqueue') {
      expect(init4.next_sub_runs).toHaveLength(4);
      expect(init4.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
        'slot_gpt',
        'slot_claude',
        'slot_gemini',
        'slot_deepseek',
      ]);
      expect(init4.next_sub_runs[1]?.input?.judge_model).toBe('gpt-6.1-sol');
    }

    // 单模型突破 60 分红线 -> 立即早停取消其余 3 个在途模型槽位
    const breach = planTransactionalRunGroup(
      {
        project_key: 'PANEL_PROJ',
        workflow_id: 'wf-4m',
        source_digest: 'dig-4m',
        sub_runs: [
          makeRun('slot_gpt', 'succeeded', { model: 'gpt-6.1-sol', judge_model: 'gpt-6.1-sol', score_100: 72.5 }),
          makeRun('slot_claude', 'running', null),
          makeRun('slot_gemini', 'waiting', null),
          makeRun('slot_deepseek', 'waiting', null),
        ],
      },
      fourModelPanelSpec,
    );
    expect(breach.action).toBe('early_stop_failed');
    if (breach.action === 'early_stop_failed') {
      expect(breach.cancel_waiting_sub_runs).toBe(true);
      expect(breach.repair_evaluation?.verdict).toBe('too_easy_tighten');
    }

    // 4 模型全部 <= 60 分完赛 -> succeeded
    const passAll = planTransactionalRunGroup(
      {
        project_key: 'PANEL_PROJ',
        workflow_id: 'wf-4m',
        source_digest: 'dig-4m',
        sub_runs: [
          makeRun('slot_gpt', 'succeeded', { model: 'gpt-6.1-sol', judge_model: 'gpt-6.1-sol', score_100: 54 }),
          makeRun('slot_claude', 'succeeded', { model: 'claude-4.6-opus', judge_model: 'gpt-6.1-sol', score_100: 48 }),
          makeRun('slot_gemini', 'succeeded', { model: 'gemini-3.1-pro', judge_model: 'gpt-6.1-sol', score_100: 41 }),
          makeRun('slot_deepseek', 'succeeded', { model: 'deepseek-r2', judge_model: 'gpt-6.1-sol', score_100: 35 }),
        ],
      },
      fourModelPanelSpec,
    );
    expect(passAll.action).toBe('succeeded');
  });

  test('regrade_only 秒级离线重评与 ≥3 路同值全灭告警，且 defineRunGroupCustomStep 零样板接入注册表', () => {
    const failedBaseRuns = [1, 2, 3, 4].map((i) =>
      makeRun(`slot_${i}`, 'succeeded', {
        score_100: 0,
        grade_items: [{ criterion_id: 'C_DEBT_TOTAL', passed: false, observed: 5010.25 }],
      }),
    );
    const evalDiag = buildRunGroupRepairEvaluation({
      sub_runs: failedBaseRuns,
      decision: {
        action: 'failed',
        reason: '0/4 通过',
        progress_label: '0/4',
        summary: { panel_pass_count: 0, panel_total_slots: 4 },
      },
    });
    expect(evalDiag.verdict).toBe('needs_grader_patch');
    expect(evalDiag.recommended_scope).toBe('grader_only_regrade');
    expect(evalDiag.action_items[0]).toContain('同值全灭告警');

    // regrade_only 规划阶段：针对历史产物生成 __regrade 子任务
    const regradePlan = planTransactionalRunGroup(
      {
        project_key: 'PANEL_PROJ',
        workflow_id: 'wf-rg',
        source_digest: 'dig-rg',
        options: { regrade_only: true },
        sub_runs: [
          makeRun('slot_gpt', 'succeeded', { score_100: 68 }),
          makeRun('slot_claude', 'succeeded', { score_100: 42 }),
          makeRun('slot_gemini', 'succeeded', { score_100: 39 }),
          makeRun('slot_deepseek', 'succeeded', { score_100: 31 }),
        ],
      },
      fourModelPanelSpec,
    );
    expect(regradePlan.action).toBe('enqueue');
    if (regradePlan.action === 'enqueue') {
      expect(regradePlan.next_sub_runs.map((r) => r.sub_run_key)).toEqual([
        'slot_gpt__regrade',
        'slot_claude__regrade',
        'slot_gemini__regrade',
        'slot_deepseek__regrade',
      ]);
    }

    // 声明式构建并挂载新变体项目定制步骤
    const builtStep = defineRunGroupCustomStep({
      project_key: 'VariantProject20',
      step_key: 'variant20_4model_panel',
      name: '四模型独立作答与评分事务组',
      description: '4 个异构模型并发作答评分',
      section_title: '变体项目四模型对抗与诊断',
      anchor: { ordinal: 4, placement: 'after', order: 1 },
      max_parallel_subruns: 6,
      blocks_downstream_ordinal: 8,
      ui_presets: [
        { value: 'panel_4models_judge', title: '四模型并发（占 4 槽）', default_parallel_slots: 4, total_units: 4 },
      ],
      ...fourModelPanelSpec,
      executeUnit: async () => ({ passed: true, score_100: 45 }),
    });

    const reg = new CustomStepRegistry();
    reg.registerProject('VariantProject20', defineProjectCustomSteps('VariantProject20', [builtStep]));
    expect(reg.listForProject('VariantProject20')[0]?.ui_presets?.[0]?.default_parallel_slots).toBe(4);
  });
});
