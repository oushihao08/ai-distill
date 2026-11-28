/**
 * 职责：定义跨项目共用的“事务式多子运行组（Transactional Run-Group）”纯类型契约。
 * 适用场景：统一表达 ALE 及其变体项目的 `5+1`（6 槽）、`formal_5`（5 槽）、`3+1`（4 槽）、`8+1`、
 *          以及异构多模型面板（如 4 个不同模型作答+独立评分 = 4 槽、初牛 3 模型 L4 = 3 槽）。
 * 核心不变量：
 * - 1 个 Agent 执行单元固定占 1 个队列/并发槽位（`5+1` = 6 个独立单槽子任务）。
 * - 同一事务组共享 `group_id` 与上游 `source_digest`：全员未达终态前不提前提交成功（Barrier），
 *   一旦命中早停红线（超时超标、通过数超上限、数学必败、单槽一票否决或基础设施错误）立即原子取消同组全部在途/待领子任务。
 */
import type {
  CustomStepAnchor,
  CustomStepDefinition,
  CustomStepLane,
  CustomStepPresetOption,
  IsolatedRunContext,
  RecordedSubRun,
  RepairEvaluationJson,
  SubRunDecision,
} from '../custom-steps/contract';

export type { CustomStepPresetOption } from '../custom-steps/contract';

/** 模式 A：K 路重复标定 + 可选 M 路示范/对照（覆盖 5+0、5+1、3+1、8+1 等全部随机采样标定形态）。 */
export interface CalibrationControlTopology {
  kind: 'calibration_plus_control';
  preset_key: string;
  label: string;
  calibration: {
    /** 标定运行次数 K（如 5+1 中的 5，3+1 中的 3）。 */
    runs: number;
    model: string;
    reasoning_effort: string;
    harness?: string;
    /** 合格通过次数闭区间 [min_pass, max_pass]（如 [1, 3] 或 [1, 2]）。 */
    pass_range: [number, number];
    /** 是否要求严格 reward === 1.0（且 normalized_score === 1.0）才算通过。 */
    strict_reward_one?: boolean;
    /** 允许的最大超时数；一旦超时数 >= abort_at_timeouts 立即判 unmeasured 早停撤单（如 formal_5 的 3）。 */
    abort_at_timeouts?: number;
    /** 当剩余未完场次数已不可能凑够 min_pass 时是否立即早停撤单（默认 true；纯采样模式可设 false 跑满全组以采集均值）。 */
    fail_fast_impossible?: boolean;
    /** 全组完成后的附加均值门槛（如 Order v2 要求的 >=10 工具调用、>=128k 去重 token、>=5 专业软件调用）。 */
    min_avg_tool_calls?: number;
    min_avg_tokens?: number;
    min_avg_prof_software_calls?: number;
  };
  /** 可选的 +M 示范/对照队列（如 5+1 中的 +1，3+1 中的 +1；纯 5 路时为 undefined 或 required_passes=0）。 */
  control?: {
    required_passes: number;
    /** 首波并发派发的示范路数（5+1 严格 6 槽时设为 1；8+1 高并发补采时可设为 3）。 */
    parallel_attempts: number;
    /** 示范未过时的最大补发总尝试上限（如 1 表示严格只跑 1 路，3 表示最多补到 3 路）。 */
    max_attempts: number;
    model: string;
    reasoning_effort: string;
    harness?: string;
    /** `concurrent`：与标定同波并发抢槽（如 5+1 同时发 6 槽）；`after_calibration`：标定达标后再发示范波。 */
    schedule: 'concurrent' | 'after_calibration';
  };
  timeout_minutes: number;
  regrade_only?: boolean;
}

/** 模式 B：异构多模型作答/独立评分面板（覆盖“4 个不同模型作答+评分”、“3 模型 L4 对抗”等确定性矩阵形态）。 */
export interface ModelPanelSlotSpec {
  slot_key: string;
  label?: string;
  model: string;
  provider_or_harness: string;
  reasoning_effort?: string;
  /** 可选独立裁判/评分模型（当单槽包含“作答 + 独立模型评分”闭环时冻结记录）。 */
  judge_model?: string | null;
  /** 单槽分数上限（百分制 0..100，用于难度压制测试如“所有模型得分 <= 60”）。 */
  max_score_100?: number | null;
  /** 单槽分数下限（百分制 0..100，用于能力达标或基准对照测试）。 */
  min_score_100?: number | null;
  extra_input?: Record<string, unknown>;
}

export interface ModelPanelTopology {
  kind: 'model_panel';
  preset_key: string;
  label: string;
  /** 面板中的每个元素对应 1 个独立队列槽位（如 4 个不同模型即占 4 个槽位）。 */
  slots: ModelPanelSlotSpec[];
  verdict_mode: 'all_below_max_score' | 'all_above_min_score' | 'pass_count_in_range';
  /** 当 verdict_mode === 'all_below_max_score' 时的默认百分制上限（如 60）。 */
  default_max_score_100?: number;
  /** 当 verdict_mode === 'all_above_min_score' 时的默认百分制下限（如 80）。 */
  default_min_score_100?: number;
  /** 当 verdict_mode === 'pass_count_in_range' 时要求通过的模型个数闭区间。 */
  pass_range?: [number, number];
  /** 单模型一旦突破上下限红线是否立即早停取消其余在途模型（默认 true）。 */
  fail_fast_on_slot_violation?: boolean;
  /** 可选全组完成后的附加质量门槛（供各项目按需开启）。 */
  min_avg_minutes?: number | null;
  min_avg_steps?: number | null;
  min_each_turns_or_minutes?: number | null;
  min_each_uncached_input_tokens?: number | null;
  timeout_minutes: number;
  regrade_only?: boolean;
}

export type RunGroupTopology = CalibrationControlTopology | ModelPanelTopology;

/** 单条已完成子任务向事务协调器暴露的标准化观测指标（由通用提取器或项目提取器映射）。 */
export interface NormalizedUnitObservation {
  sub_run_key: string;
  cohort: 'calibration' | 'control' | 'panel';
  status: RecordedSubRun['status'];
  infra_error: boolean;
  anti_hack_triggered: boolean;
  timed_out: boolean;
  passed: boolean;
  /** 归一化得分 0..1 */
  score_01: number;
  /** 百分制得分 0..100 */
  score_100: number;
  reward: number | null;
  model: string | null;
  judge_model: string | null;
  duration_minutes: number;
  turns: number;
  tool_calls: number;
  trajectory_tokens: number;
  uncached_input_tokens: number;
  prof_software_calls: number;
  error: string | null;
  raw_result: Record<string, unknown> | null;
}

export interface CustomVerdictContext {
  topology: RunGroupTopology;
  observations: ReadonlyArray<NormalizedUnitObservation>;
  base_summary: Record<string, unknown>;
}

export type CustomVerdictOverride =
  | { ok: true; summary_patch?: Record<string, unknown> }
  | {
      ok: false;
      reason: string;
      verdict?: RepairEvaluationJson['verdict'];
      recommended_scope?: RepairEvaluationJson['recommended_scope'];
      action_items?: string[];
      summary_patch?: Record<string, unknown>;
    };

export interface RunGroupCoordinatorSpec {
  resolveTopology: (options?: Record<string, unknown>) => RunGroupTopology;
  extractObservation?: (run: RecordedSubRun, topology: RunGroupTopology) => NormalizedUnitObservation;
  /** 全组屏障收齐且基础规则通过后，允许项目补充额外领域不变量核验（如专业软件全覆盖核验）。 */
  verifyCompletedBarrier?: (ctx: CustomVerdictContext) => CustomVerdictOverride;
}

export interface DefineRunGroupStepOptions extends RunGroupCoordinatorSpec {
  project_key: string;
  step_key: string;
  name: string;
  description: string;
  section_title?: string;
  anchor: CustomStepAnchor;
  lane?: CustomStepLane;
  max_parallel_subruns?: number;
  blocks_downstream_ordinal?: 4 | 8;
  allow_explicit_pilot_skip?: boolean;
  ui_presets: CustomStepPresetOption[];
  executeUnit: (ctx: IsolatedRunContext) => Promise<{ passed?: boolean; failure_reason?: string; [key: string]: unknown }>;
  decorateDecision?: (decision: SubRunDecision, subRuns: ReadonlyArray<RecordedSubRun>, options?: Record<string, unknown>) => SubRunDecision;
}

export type BuiltRunGroupStep = CustomStepDefinition;
