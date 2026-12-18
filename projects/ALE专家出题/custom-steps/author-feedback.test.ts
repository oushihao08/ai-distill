// 测试边界：仅核对冻结评分回执的版本、模型、数值、理由和作者诊断的传递，不评判任何自然语言答案的质量。
import { expect, test } from 'bun:test';
import { validateRepairEvaluationJson, type RecordedSubRun } from '../../../server/custom-steps/contract';
import { planAleExpertEvalSubRuns } from './platform-eval';

const binding = { workflow_id: 'wf-A', source_digest: 'digest-A', question_version: 'qv-A' };
function rows(scores: [number, number], ref: number, secondVersion = 'qv-A'): RecordedSubRun[] {
  const state = { status: 'succeeded' as const, config: {}, error: null, started_at: '', finished_at: '' };
  const stage1 = {
    sub_run_key: 'stage1_review', role: 'stage1_review', reviewer_model: 'reviewer',
    reference_score_100: ref, stage1_passed: ref === 100, deep_review_verdict: ref === 100 ? 'Accept' : 'Revise',
    failed_reference_items: ref === 100 ? [] : [{ id: 'R03', score: 9, evidence: '参考审查原文' }],
  };
  return [
    { ...state, id: 'review', sub_run_key: stage1.sub_run_key, result: { ...binding, ...stage1 } },
    ...scores.map((score_100, i) => {
      const sub_run_key = `stage2_blind_model_${i+1}`;
      return {
        ...state, id: sub_run_key, sub_run_key,
        result: { ...binding, ...(i === 1 ? {question_version:secondVersion} : {}), sub_run_key, role: 'stage2_blind_eval',
          solver_model: `model-${i+1}`, grader_model: 'grader', score_100, exec_status: 'completed', collected_artifacts_count: 1,
          passed_items: [
            { criterion_id: 'R01', target: '判据原名', score: 4, observed: `证据${i+1}`, rationale: `理由${i+1}` },
            { criterion_id: i === 0 ? 'R02' : 'R03', target: '单模型通过项', score: score_100-4, observed: '', rationale: '' },
          ],
          failed_items: [{ criterion_id: i === 0 ? 'R03' : 'R02', deduction_reason:'盲答扣分理由', observed:'盲答原文' }],
        },
      };
    }),
  ];
}
function decide(sub_runs: RecordedSubRun[], options: Record<string,unknown> = { preset: 'formal_platform_3slots', feedback_max_question_mean: 40 }) {
  return planAleExpertEvalSubRuns({ ...binding, project_key:'ALE专家出题', options: { preset: 'formal_platform_3slots', ...options }, sub_runs });
}
test('同版本双份评分原分及交集证据经诊断契约回读，参考错误独立保留，不扩展正式门槛', () => {
  const mixed=decide(rows([44,51],91));
  expect(mixed.action).toBe('failed');
  if (mixed.action !== 'failed') throw new Error(mixed.action);
  expect(mixed.repair_evaluation?.verdict).toBe('needs_prompt_and_grader_patch');
  const feedback=JSON.parse(validateRepairEvaluationJson(mixed.repair_evaluation).notes!);
  expect(feedback).toEqual(mixed.summary?.author_feedback);
  expect(feedback).toMatchObject({ ...binding, both_passed_points:4,
    blind_score_summary:{mean_score_100:47.5,target_max_question_mean_inclusive:40,runs:[{solver_model:'model-1',score_100:44},{solver_model:'model-2',score_100:51}]},
    both_passed_criteria:[{criterion_id:'R01',target:'判据原名',score:4,evidence:[{observed:'证据1',rationale:'理由1'},{observed:'证据2',rationale:'理由2'}]}],
    reference_review:{score_100:91,failed_reference_items:[{id:'R03',evidence:'参考审查原文'}]},
  });
  expect(feedback.both_passed_criteria).toHaveLength(1);
  expect(mixed.repair_evaluation?.action_items.some((s) => s.includes('去剧透收紧公开题面'))).toBe(true);
  expect(mixed.repair_evaluation?.action_items.some((s) => s.includes('盲测缓存将自动命中'))).toBe(false);
  const boundary=decide(rows([39,41],91));
  if (boundary.action !== 'failed') throw new Error(boundary.action);
  expect(boundary.repair_evaluation?.verdict).toBe('needs_grader_patch');
  expect(boundary.repair_evaluation?.action_items.some((s) => s.includes('保住零剧透公开题面边界'))).toBe(true);
  expect(boundary.repair_evaluation?.action_items.some((s) => s.includes('盲测缓存将自动命中'))).toBe(true);
  const localPass=decide(rows([44,51],100));
  expect(localPass.action).toBe('succeeded');
  expect(localPass.summary?.author_feedback).toBeDefined();
  expect(decide(rows([49,51],100),{}).action).toBe('succeeded'); // 默认已对齐官方不拒收死线 x < 80。
  expect(decide(rows([79,81],100),{}).action).toBe('failed');
  expect(decide(rows([49,51],100),{max_mean_score:50}).action).toBe('failed');
  expect(decide(rows([44,51],91,'other')).summary?.author_feedback).toBeUndefined();
  const stale = planAleExpertEvalSubRuns({ ...binding, source_digest: 'different-source', project_key:'ALE专家出题', options: { preset: 'formal_platform_3slots' }, sub_runs: rows([44,51],91) });
  expect(stale.summary?.author_feedback).toBeUndefined();
  const legacy=rows([44,51],91);delete legacy[1]!.result!.passed_items;
  expect(decide(legacy).summary?.author_feedback).toBeUndefined();

  // 验证两路异构盲测在同条评分项双双得 0 分时，both_failed_criteria 完整保留双方 observed 与扣分理由供反暗桩审查
  const consensusZeroRows = rows([40, 45], 100);
  (consensusZeroRows[1]!.result as any).failed_items = [
    { criterion_id: 'R09', score: 5, deduction_reason: '未合并掩码回执', observed: '暂计27份待核' },
  ];
  (consensusZeroRows[2]!.result as any).failed_items = [
    { criterion_id: 'R09', score: 5, deduction_reason: '按27份单列待核未锁26份', observed: '27份回执待核' },
  ];
  const czDecision = decide(consensusZeroRows);
  const czFeedback = (czDecision.summary as any)?.author_feedback;
  expect(czFeedback.both_failed_points).toBe(5);
  expect(czFeedback.both_failed_criteria).toEqual([
    {
      criterion_id: 'R09',
      score: 5,
      evidence: [
        { sub_run_key: 'stage2_blind_model_1', observed: '暂计27份待核', deduction_reason: '未合并掩码回执' },
        { sub_run_key: 'stage2_blind_model_2', observed: '27份回执待核', deduction_reason: '按27份单列待核未锁26份' },
      ],
    },
  ]);
});

test('allow_stage1_yellow_waiver 默认关闭拦截黄牌，开启后仅豁免0红牌黄牌进入二波盲测且绝不豁免红牌', () => {
  const yellowStage1: RecordedSubRun[] = [
    {
      id: 'review',
      sub_run_key: 'stage1_review',
      status: 'succeeded',
      config: {},
      error: null,
      started_at: '',
      finished_at: '',
      result: {
        ...binding,
        sub_run_key: 'stage1_review',
        role: 'stage1_review',
        reviewer_model: 'gpt-6.1-sol',
        deep_review_verdict: 'Revise',
        red_card_hits: [],
        yellow_card_hits: ['比较栏暂计边界未单列'],
        defect_details: ['仅1项黄牌'],
        reference_score_100: 98,
        failed_reference_items: [{ id: 'R04', score: 2, evidence: '未列暂计调节差额' }],
      },
    },
  ];
  expect(decide(yellowStage1, { preset: 'formal_platform_3slots' }).action).toBe('failed');

  const waivedEnqueue = decide(yellowStage1, { preset: 'formal_platform_3slots', allow_stage1_yellow_waiver: true });
  expect(waivedEnqueue.action).toBe('enqueue');
  if (waivedEnqueue.action !== 'enqueue') throw new Error(waivedEnqueue.action);
  expect(waivedEnqueue.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
    'stage2_blind_model_1',
    'stage2_blind_model_2',
  ]);
  expect(waivedEnqueue.next_sub_runs[0]?.config.allow_stage1_yellow_waiver).toBe(true);

  const redStage1: RecordedSubRun[] = [
    {
      ...yellowStage1[0]!,
      result: {
        ...yellowStage1[0]!.result,
        red_card_hits: ['命中红牌缺陷'],
      },
    },
  ];
  expect(decide(redStage1, { preset: 'formal_platform_3slots', allow_stage1_yellow_waiver: true }).action).toBe('failed');

  const yellowThenBlindPass = rows([22, 26], 98);
  (yellowThenBlindPass[0]!.result as any).red_card_hits = [];
  (yellowThenBlindPass[0]!.result as any).yellow_card_hits = ['仅1项黄牌'];
  const finalDecision = decide(yellowThenBlindPass, {
    preset: 'formal_platform_3slots',
    max_mean_score: 40.01,
    allow_stage1_yellow_waiver: true,
  });
  expect(finalDecision.action).toBe('succeeded');
  expect((finalDecision.summary as any)?.stage1_yellow_waived).toBe(true);
});
