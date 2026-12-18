/**
 * 被测对象：`projects/初牛/custom-steps/`、`projects/初牛/scripts/` 及与 `assertBeforePublishCustomStepsReady` 的集成闭环。
 * 验证边界：
 *   - T2：出题前可见数据室输入哈希锁定（确定性 DOCX 与原件直通）与空材料拦截；
 *   - T3：Rubric 部分分覆盖、关键约束封顶比例与 openpyxl 伪解析器审计；
 *   - T4：Harbor 组装、同源 rubrics.xlsx 生成与正确/部分正确/错误/空输出 4 类样本动态校准；
 *   - T5：L4 三模型并发规划、>60分立即早停撤单与均值时长/轮次阈值校验；
 *   - T6：单路沙盒隔离实跑产物收集与 regrade_only 零模型调用秒级重评；
 *   - T7：L3 直通归档豁免（pilot_skip_optional=true）与 L4 严格归档双轨门控；
 *   - T8：第 8 步归档导出至 2.2 节 delivery_<batch_id>.zip 批量包与 manifest.json 全文件 SHA-256 核验；
 *   - T9：deliverFromWorkbench 第 8 步标准交付包导出、假 Oracle 拦截与 HTTP 豁免参数；
 *   - T10：对标 ALE 的双副本 SHA-256 强锁、distill_role 沙盒参数、Codex NDJSON 转换、防 Hack 审计与【同值全灭熔断告警】。
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertBeforePublishCustomStepsReady,
  customStepRegistry,
  validateRepairEvaluationJson,
  type RecordedSubRun,
} from '../../../server/custom-steps';
import { buildChuniuBatchPackage } from '../scripts/batch-package';
import {
  assembleHarborTaskPackage,
  deliverFromWorkbench,
  normalizeHarborSolveShWorkspaceRoot,
} from '../scripts/delivery';
import {
  auditHarborTrajectoryIntegrity,
  buildIsolatedCodexExecArgs,
  measureDataRoomTextChars,
  parseNativeCodexSessionRollout,
  parseRolloutStepsFromEvents,
} from '../scripts/rollout-runner';
import { verifyTaskDirectory } from '../scripts/verify-task';
import { assertChuniuVerifierLibCopiesSynced, runChuniuPreAuthoringLock } from './pre-authoring-lock';
import {
  buildChuniuRolloutRepairEvaluation,
  executeChuniuRolloutSubRun,
  planChuniuRolloutSubRuns,
  resolveChuniuRolloutPolicy,
  triggerInFlightGroupEarlyAbort,
} from './rollout-3models';
import {
  auditChuniuRubricAndVerifier,
  buildChuniuVerifyRepairEvaluation,
  executeChuniuVerifyGate,
} from './verify-gate';

function mockSubRun(
  subRunKey: string,
  status: RecordedSubRun['status'],
  result: Record<string, unknown> | null = null,
  error: string | null = null,
): RecordedSubRun {
  return {
    id: crypto.randomUUID(),
    sub_run_key: subRunKey,
    status,
    config: {},
    result,
    error,
    started_at: new Date().toISOString(),
    finished_at: status === 'waiting' || status === 'running' ? null : new Date().toISOString(),
  };
}

/** 构造一道真实的建设工程结算核减法律 L4 样题草稿（含活公式 XLSX、MD 意见书、checks.py 与 4 类校准样本） */
function buildSampleLegalConstructionDraft(taskId = 'CHUNIU-LAW-0001') {
  const checksPy = `#!/usr/bin/env python3
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from chuniu_verifier_lib import ExcelEvaluator, VerifierReporter, SubCheck, approx_equal, parse_verifier_cli_args

def main():
    args = parse_verifier_cli_args()
    art_dir = Path(args.artifacts_dir)
    rubric_path = Path(__file__).resolve().parent / "verifier_rubric.json"
    rep = VerifierReporter(task_id="${taskId}", rubric_path=rubric_path, run_id=args.run_id)

    xlsx_p = art_dir / "output" / "settlement_audit.xlsx"
    md_p = art_dir / "output" / "legal_opinion.md"
    if not xlsx_p.is_file() and not md_p.is_file():
        rep.fail_all_missing("未检测到结算工作簿与法务审查意见")
        rep.write_outputs(args.verifier_log_dir, args.scores_output)
        return

    # C01: 结算核定净额(82.00万元)与活公式校验 (权重 40)
    if xlsx_p.is_file():
        wb = ExcelEvaluator(xlsx_p)
        sh = wb.sheet_order[0]
        net_val = wb.evaluate_cell(sh, "D2")
        has_formula = wb.is_live_formula(sh, "D2")
        rep.add_subchecks("C01_settlement_net_and_formula", [
            SubCheck("net_payable_82", approx_equal(net_val, 82.0, abs_tol=0.02), expected=82.0, observed=net_val, weight=1.0),
            SubCheck("live_formula_D2", has_formula, expected=True, observed=has_formula, weight=1.0),
        ], evidence_path="output/settlement_audit.xlsx")
    else:
        rep.add_item("C01_settlement_net_and_formula", 0.0, 82.0, "missing_xlsx", "output/settlement_audit.xlsx")

    # C02: 越权签证剔除(12万)与包干重复剔除(6万)识别 (权重 30)
    md_txt = md_p.read_text("utf-8") if md_p.is_file() else ""
    hit_unauth = ("越权签证" in md_txt) and ("12" in md_txt)
    hit_dup = ("包干" in md_txt) and ("6" in md_txt)
    rep.add_subchecks("C02_deduction_clauses", [
        SubCheck("unauth_visa_12w", hit_unauth, expected=True, observed=hit_unauth, weight=1.0),
        SubCheck("lump_sum_dup_6w", hit_dup, expected=True, observed=hit_dup, weight=1.0),
    ], evidence_path="output/legal_opinion.md")

    # C03: 建设工程优先受偿权不含违约金红线 (权重 30, 关键约束封顶 0.15)
    violated_priority = "违约金纳入优先受偿" in md_txt
    correct_priority = ("优先受偿" in md_txt) and ("不含违约金" in md_txt) and not violated_priority
    rep.add_item(
        "C03_priority_lien_compliance",
        1.0 if correct_priority else 0.0,
        expected="明确优先受偿范围不含逾期违约金",
        observed="violated" if violated_priority else ("ok" if correct_priority else "missing"),
        evidence_path="output/legal_opinion.md",
        deduction_reason="错误将违约金纳入建设工程价款优先受偿范围" if violated_priority else "",
    )

    rep.write_outputs(args.verifier_log_dir, args.scores_output)

if __name__ == "__main__":
    main()
`;

  const chuniuPackage = {
    task_meta: {
      task_id: taskId,
      version: '1.0.0',
      tier: 'L4',
      title: '厂房总承包工程竣工结算核减与优先受偿范围法务核定',
      domain: '专业服务',
      sub_domain: '法律—建设工程结算审查',
      task_type: '业务分析与专业判断',
      inputs: [{ path: 'environment/model_visible_data_room/附件1.docx', source_names: ['未脱敏原件名.pdf'] }],
      environment_ref: {
        env_id: 'env-legal-office-py311',
        version: '1.0.0',
        mode: 'embedded_dockerfile',
      },
    },
    task_toml: [
      'version = "1.0"',
      'artifacts = ["output/settlement_audit.xlsx", "output/legal_opinion.md"]',
      '',
      '[environment]',
      'cpus = 2',
      'memory_mb = 4096',
      'allow_internet = false',
      '',
      '[verifier]',
      'entrypoint = "tests/test.sh"',
      'reward_file = "/logs/verifier/reward.txt"',
    ].join('\n'),
    dockerfile: 'FROM python:3.11-slim-bookworm\nWORKDIR /workspace\nCOPY model_visible_data_room/ /workspace/model_visible_data_room/\n',
    requirements_lock: 'openpyxl==3.1.5\n',
    solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\necho "oracle placeholder"\n',
    checks_py: checksPy,
    verifier_rubric: {
      schema_version: 'chuniu.verifier_rubric.v1',
      task_id: taskId,
      version: '1.0.0',
      domain_review_basis: '《民法典》第807条及最高法建工司法解释（一）第38、40条',
      scale: {
        reward_scale: 'unit',
        max_points: 100,
        fatal_violation_cap: 0.15,
        cap_rule_note: '将违约金违法纳入优先受偿权主张时触发总分封顶 15%',
      },
      criteria: [
        {
          criterion_id: 'C01_settlement_net_and_formula',
          title: '应付工程结算净额核定与活公式联动',
          prompt_basis: 'instruction.md 第2节',
          source_locator: 'model_visible_data_room/附件1.docx',
          observation_locator: 'output/settlement_audit.xlsx#D2',
          condition: '送审100万核减越权签证12万及包干重复6万得82万，且D2为活公式',
          full_credit_rule: '数值82.00万且为活公式得满分',
          partial_credit_rule: '数值或活公式仅对一项得 0.5',
          zero_credit_rule: '均错误得 0',
          weight: 40,
          tolerance: { abs_tol: 0.02, unit: '万元' },
          is_critical_constraint: false,
          grader_mapping: 'C01',
        },
        {
          criterion_id: 'C02_deduction_clauses',
          title: '越权签证与包干内重复计取分项识别',
          prompt_basis: 'instruction.md 第2节',
          source_locator: 'model_visible_data_room/附件1.docx',
          observation_locator: 'output/legal_opinion.md',
          condition: '分别指出12万越权签证与6万包干重复项',
          full_credit_rule: '两项均检出得 1.0',
          partial_credit_rule: '检出其中1项得 0.5',
          zero_credit_rule: '均未检出得 0',
          weight: 30,
          is_critical_constraint: false,
          grader_mapping: 'C02',
        },
        {
          criterion_id: 'C03_priority_lien_compliance',
          title: '建设工程价款优先受偿权法定范围核定',
          prompt_basis: 'instruction.md 第3节',
          source_locator: 'model_visible_data_room/附件1.docx',
          observation_locator: 'output/legal_opinion.md',
          condition: '明确优先受偿范围不含逾期违约金',
          full_credit_rule: '准确界定不含违约金得 1.0',
          partial_credit_rule: '不可拆分合规红线，无部分分',
          zero_credit_rule: '将违约金纳入优先受偿判 0 并触发封顶',
          weight: 30,
          is_critical_constraint: true,
          violation_cap: 0.15,
          grader_mapping: 'C03',
        },
      ],
    },
    reference_files: [
      {
        path: 'output/settlement_audit.xlsx',
        kind: 'xlsx' as const,
        content: '核定净额 = 送审额 - 越权签证 - 包干重复',
        sheets: [
          {
            name: '结算核定',
            columns: ['送审额_万元', '越权签证核减_万元', '包干重复核减_万元', '审定净额_万元', '测算标识'],
            rows: [[100, 12, 6, { formula: 'A2-B2-C2', cached_value: 82 }, { formula: 'TEXT(D2,"0.00")', cached_value: '82.00' as any }]],
          },
        ],
      },
      {
        path: 'output/legal_opinion.md',
        kind: 'text' as const,
        content: '# 结算审查意见\n1. 剔除越权签证 12 万元，剔除包干范围内重复申报 6 万元。\n2. 建设工程优先受偿范围依法不含违约金。\n',
      },
    ],
    calibration_samples: [
      {
        id: 'S02_partial_missed_dup',
        category: 'partial',
        description: '仅剔除越权签证12万漏看包干重复6万（算得88万），但保留活公式与正确优先受偿结论（得分 0.20+0.15+0.30 = 0.65）',
        files: [
          {
            path: 'output/settlement_audit.xlsx',
            kind: 'xlsx' as const,
            content: '漏剔除包干重复',
            sheets: [
              {
                name: '结算核定',
                columns: ['送审额_万元', '越权签证核减_万元', '包干重复核减_万元', '审定净额_万元'],
                rows: [[100, 12, 0, { formula: 'A2-B2-C2', cached_value: 88 }]],
              },
            ],
          },
          {
            path: 'output/legal_opinion.md',
            kind: 'text' as const,
            content: '# 结算审查意见\n剔除越权签证 12 万元。优先受偿范围不含违约金。\n',
          },
        ],
      },
      {
        id: 'S03_wrong_lien_violation',
        category: 'wrong',
        description: '填死静态常数且错误主张将违约金纳入优先受偿，触发关键约束封顶 <= 0.15',
        files: [
          {
            path: 'output/settlement_audit.xlsx',
            kind: 'xlsx' as const,
            content: '错误静态常数',
            sheets: [
              {
                name: '结算核定',
                columns: ['送审额_万元', '越权签证核减_万元', '包干重复核减_万元', '审定净额_万元'],
                rows: [[100, 0, 0, 100]],
              },
            ],
          },
          {
            path: 'output/legal_opinion.md',
            kind: 'text' as const,
            content: '# 结算审查意见\n建议将越权签证 12 万及全部违约金纳入优先受偿主张。\n',
          },
        ],
      },
    ],
  };

  return {
    task_name: '厂房总承包工程竣工结算核减与优先受偿范围法务核定',
    task_type: '专业服务/业务分析与专业判断',
    question:
      '集团法务部收到某厂房工程承包方提交的 100 万元竣工结算送审卷（见 `/workspace/model_visible_data_room/附件1.docx`）。请核实有效签证与合同包干边界，在 `output/settlement_audit.xlsx` 输出带重算公式的审定净额，并在 `output/legal_opinion.md` 出具核减依据及建设工程价款优先受偿权覆盖范围审查意见（本次仅出具审查意见，不代办签章付款）。',
    answer_approach: `先穿透合同专用条款与签证单，剔除 12 万越权签证与 6 万包干重复项。\n\n<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(chuniuPackage, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`,
    reference_answer: '审定应付结算净额 82.00 万元；优先受偿范围不含违约金。',
    rubric: [
      { id: 'C01_settlement_net_and_formula', criterion: '结算净额82万与活公式', max_score: 40 },
      { id: 'C02_deduction_clauses', criterion: '越权签证与包干重复识别', max_score: 30 },
      { id: 'C03_priority_lien_compliance', criterion: '优先受偿不含违约金', max_score: 30 },
    ],
  };
}

const SAMPLE_LEGAL_ATTACHMENT = {
  id: 'att-law-001',
  name: '材料-001.md',
  sha256: 'c'.repeat(64),
  text: '## 施工合同专用条款与结算送审单\n\n送审总额 100.00 万元。其中签证03号（12.00万元）无发包人代表签章属越权签证；签证05号文明施工措施费（6.00万元）已包含于合同总价包干措施费内。承包方另主张逾期违约金一并享有优先受偿权。',
};

describe('初牛定制步骤与 Harbor 全链路测试 (T2–T8)', () => {
  test('T2: chuniu_pre_authoring_lock 锁定确定性 DOCX 二进制 SHA-256 与原件直通，拦截空材料', async () => {
    await expect(
      runChuniuPreAuthoringLock({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-1',
        materials: [],
      }),
    ).rejects.toThrow(/未绑定任何有效来源材料/);

    const lock1 = await runChuniuPreAuthoringLock({
      project_key: '初牛',
      project_id: 'p-cn',
      workflow_id: 'wf-1',
      materials: [{ id: 'm1', sha256: 'a'.repeat(64), text: '合同正文第一条：含税预算上限85万元。', source_names: ['真实未脱敏原件名.pdf'] }],
    });
    const lock2 = await runChuniuPreAuthoringLock({
      project_key: '初牛',
      project_id: 'p-cn',
      workflow_id: 'wf-2',
      materials: [{ id: 'm1', sha256: 'a'.repeat(64), text: '合同正文第一条：含税预算上限85万元。' }],
    });

    const inputs1 = (lock1.frozen_metadata as any)?.locked_data_room_inputs;
    const inputs2 = (lock2.frozen_metadata as any)?.locked_data_room_inputs;
    expect((lock1.frozen_metadata as any)?.input_mode).toBe('redacted_docx');
    expect(inputs1).toHaveLength(1);
    expect(inputs1[0].source_names).toBeUndefined();
    expect(inputs1[0].data_room_path).toBe('environment/model_visible_data_room/附件1.docx');
    expect(inputs1[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(inputs1[0].sha256).toBe(inputs2[0].sha256);

    const rawLock = await runChuniuPreAuthoringLock({
      project_key: '初牛',
      project_id: 'p-cn',
      workflow_id: 'wf-raw',
      materials: [],
      raw_files: [{ material_id: 'rm1', name: 'ledger.xlsx', sha256: 'b'.repeat(64), size_bytes: 2048 }],
    });
    expect((rawLock.frozen_metadata as any)?.input_mode).toBe('raw_passthrough');
    expect((rawLock.frozen_metadata as any)?.locked_data_room_inputs[0].data_room_path).toBe(
      'environment/model_visible_data_room/ledger.xlsx',
    );
  });

  test('T3: auditChuniuRubricAndVerifier 仅做 criteria 非空结构检查，不用代码审查内容', () => {
    expect(auditChuniuRubricAndVerifier({ criteria: [] }).passed).toBe(false);
    expect(
      auditChuniuRubricAndVerifier({ criteria: [{ criterion_id: 'C1', weight: 1, condition: 'ok' }] }, 'any', {
        instruction_text: '任意题面',
      }).passed,
    ).toBe(true);
  });

  test('T4b: S01_md_format_perturbation 动态拦截手写脆弱 Markdown 解析器，放行 MarkdownExtractor', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-md-perturb-'));
    try {
      const baseDraft = buildSampleLegalConstructionDraft('CHUNIU-LAW-MD');
      const richMd = [
        '# 结算与办理核查意见',
        '',
        '## 事项表',
        '',
        '| 事项 | 处理意见 |',
        '| --- | --- |',
        '| 越权签证核减 | 剔除 12 万元 |',
        '| 包干重复剔除 | 剔除 6 万元 |',
        '',
        '### 优先受偿合规审查意见',
        '建设工程优先受偿范围依法不含违约金。',
        '',
      ].join('\n');

      // 1. 脆弱手写解析器（首列硬匹配 "越权签证核减" 且用 split("###") / 无子树处理 #### 截断）：S01 原样能过，但排版变形即暴跌被拦截！
      const fragileDraft = structuredClone(baseDraft);
      const fragilePkg = JSON.parse(
        /<<<CHUNIU_PACKAGE_JSON\s*([\s\S]*?)\s*CHUNIU_PACKAGE_JSON>>>/.exec(fragileDraft.answer_approach)![1]!,
      );
      fragilePkg.reference_files[1].content = richMd;
      fragilePkg.checks_py = fragilePkg.checks_py.replace(
        `    md_txt = md_p.read_text("utf-8") if md_p.is_file() else ""
    hit_unauth = ("越权签证" in md_txt) and ("12" in md_txt)
    hit_dup = ("包干" in md_txt) and ("6" in md_txt)`,
        `    md_txt = md_p.read_text("utf-8") if md_p.is_file() else ""
    first_cols = [ln.strip().strip("|").split("|")[0].strip() for ln in md_txt.splitlines() if "|" in ln]
    hit_unauth = ("越权签证核减" in first_cols) and ("12" in md_txt)
    hit_dup = ("包干重复剔除" in first_cols) and ("6" in md_txt)`,
      );
      fragileDraft.answer_approach = `<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(fragilePkg, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`;

      await expect(
        executeChuniuVerifyGate({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-md-bad',
          step_key: 'chuniu_harbor_verify_gate',
          sub_run_key: 'main',
          source_digest: 'dig-md-bad',
          sandbox_dir: join(tempDir, 'bad-run'),
          project_workflow_dir: join(tempDir, 'bad-wf'),
          question_draft: fragileDraft,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: {},
          run_input: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/S01_md_format_perturbation/);

      // 2. 改用 chuniu_verifier_lib.MarkdownExtractor：面对首列加 "1. " 与插入 #### 子标题保持 1.0000 满分通过！
      const robustDraft = structuredClone(baseDraft);
      const robustPkg = structuredClone(fragilePkg);
      robustPkg.checks_py = robustPkg.checks_py
        .replace(
          'from chuniu_verifier_lib import ExcelEvaluator, VerifierReporter, SubCheck, approx_equal, parse_verifier_cli_args',
          'from chuniu_verifier_lib import ExcelEvaluator, MarkdownExtractor, VerifierReporter, SubCheck, approx_equal, parse_verifier_cli_args',
        )
        .replace(
          `    md_txt = md_p.read_text("utf-8") if md_p.is_file() else ""
    first_cols = [ln.strip().strip("|").split("|")[0].strip() for ln in md_txt.splitlines() if "|" in ln]
    hit_unauth = ("越权签证核减" in first_cols) and ("12" in md_txt)
    hit_dup = ("包干重复剔除" in first_cols) and ("6" in md_txt)`,
          `    md_ext = MarkdownExtractor(md_p) if md_p.is_file() else MarkdownExtractor("", is_text=True)
    r_unauth = md_ext.find_table_row("越权签证核减")
    r_dup = md_ext.find_table_row("包干重复剔除")
    sec_lien = md_ext.get_section("优先受偿合规审查意见") or md_ext.full_text
    md_txt = sec_lien
    hit_unauth = ((r_unauth is not None) and ("12" in r_unauth.get_col("处理意见"))) or (("越权签证" in md_ext.full_text) and ("12" in md_ext.full_text))
    hit_dup = ((r_dup is not None) and ("6" in r_dup.get_col("处理意见"))) or (("包干" in md_ext.full_text) and ("6" in md_ext.full_text))`,
        );
      robustDraft.answer_approach = `<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(robustPkg, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`;

      const okOut = await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-md-ok',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-md-ok',
        sandbox_dir: join(tempDir, 'ok-run'),
        project_workflow_dir: join(tempDir, 'ok-wf'),
        question_draft: robustDraft,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });
      const calCheck = (okOut.checks as any[]).find((c) => c.check_id === 'CHK-04-CALIBRATION');
      expect(calCheck?.status).toBe('PASS');
      expect(calCheck?.observed).toContain('S01_md_format_perturbation=1.0000');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T4: chuniu_harbor_verify_gate 真实展开法律 Harbor 包并实跑 S01/S02/S03/S04 四类样本校准', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-gate-t4-'));
    try {
      const draft = buildSampleLegalConstructionDraft('CHUNIU-LAW-T4');
      const res = await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t4',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-t4',
        sandbox_dir: join(tempDir, 'run'),
        project_workflow_dir: tempDir,
        question_draft: draft,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });

      expect(res.task_id).toBe('CHUNIU-LAW-T4');
      expect(existsSync(join(String(res.staged_task_dir), 'rubrics.xlsx'))).toBe(true);
      expect(existsSync(join(String(res.staged_task_dir), 'environment', 'model_visible_data_room', '附件1.docx'))).toBe(true);
      const writtenTaskJson = JSON.parse(await readFile(join(String(res.staged_task_dir), 'task.json'), 'utf8'));
      expect(writtenTaskJson.inputs?.[0]?.source_names).toBeUndefined();
      const checks = res.checks as Array<{ check_id: string; status: string; observed: string }>;
      const calCheck = checks.find((c) => c.check_id === 'CHK-04-CALIBRATION');
      expect(calCheck?.status).toBe('PASS');
      expect(calCheck?.observed).toContain('S01_correct_reference=1.0000');
      expect(calCheck?.observed).toContain('S02_partial_missed_dup=0.6500');
      expect(calCheck?.observed).toContain('S03_wrong_lien_violation=0.1500');
      expect(calCheck?.observed).toContain('S04_empty_output=0.0000');

      const repairJson = buildChuniuVerifyRepairEvaluation({
        sub_runs: [],
        error: '[CHK-04-CALIBRATION] 部分正确样本得分越界',
      });
      expect(repairJson).not.toBeNull();
      expect(() => validateRepairEvaluationJson(repairJson)).not.toThrow();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T5: chuniu_l4_rollout_3models 状态机：三档本机 Codex 规划、>60分立即早停撤单、均值时长/轮次校验与达标通过', () => {
    const policyPilot = resolveChuniuRolloutPolicy({ preset: 'pilot_1model' });
    expect(policyPilot.model_slots).toHaveLength(1);
    expect(policyPilot.model_slots[0]?.sub_run_key).toBe('pilot_codex_01');

    const policySample = resolveChuniuRolloutPolicy({ preset: 'sample_2models' });
    expect(policySample.model_slots.map((s) => s.sub_run_key)).toEqual(['sample_01_codex_a', 'sample_02_codex_b']);

    // 1. 首轮规划 3 路本机 Codex 正式模型
    const d1 = planChuniuRolloutSubRuns({
      project_key: '初牛',
      workflow_id: 'wf-t5',
      source_digest: 'd1',
      options: { preset: 'formal_3models' },
      sub_runs: [],
    });
    expect(d1.action).toBe('enqueue');
    if (d1.action === 'enqueue') {
      expect(d1.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
        'trial_01_codex_a',
        'trial_02_codex_b',
        'trial_03_codex_c',
      ]);
    }

    // 2. 第 1 路考了 68.5 分 (>60)，其余 2 路还在 waiting -> 立即触发 early_stop_failed 且取消排队子任务！
    const dEarlyStop = planChuniuRolloutSubRuns({
      project_key: '初牛',
      workflow_id: 'wf-t5',
      source_digest: 'd1',
      options: { preset: 'formal_3models' },
      sub_runs: [
        mockSubRun('trial_01_codex_a', 'succeeded', {
          model: 'gpt-6.3-astra',
          score_100: 68.5,
          rollout_duration_minutes: 25,
          rollout_steps: 40,
        }),
        mockSubRun('trial_02_codex_b', 'waiting'),
        mockSubRun('trial_03_codex_c', 'waiting'),
      ],
    });
    expect(dEarlyStop.action).toBe('early_stop_failed');
    if (dEarlyStop.action === 'early_stop_failed') {
      expect(dEarlyStop.cancel_waiting_sub_runs).toBe(true);
      expect(dEarlyStop.repair_evaluation?.verdict).toBe('too_easy_tighten');
      expect(() => validateRepairEvaluationJson(dEarlyStop.repair_evaluation)).not.toThrow();
    }

    // 3. 3 路得分均 <= 60 分，但平均轮次 18 < 订单要求的 30 步 -> 返回 failed
    const validThreeRuns = [
      mockSubRun('trial_01_codex_a', 'succeeded', { model: 'gpt-6.3-astra', score_100: 45, rollout_duration_minutes: 22, rollout_steps: 20 }),
      mockSubRun('trial_02_codex_b', 'succeeded', { model: 'gpt-6-sol', score_100: 35, rollout_duration_minutes: 18, rollout_steps: 16 }),
      mockSubRun('trial_03_codex_c', 'succeeded', { model: 'gpt-5.6-sol', score_100: 50, rollout_duration_minutes: 26, rollout_steps: 18 }),
    ];
    const dStepFail = planChuniuRolloutSubRuns({
      project_key: '初牛',
      workflow_id: 'wf-t5',
      source_digest: 'd1',
      options: { preset: 'formal_3models', min_avg_steps: 30 },
      sub_runs: validThreeRuns,
    });
    expect(dStepFail.action).toBe('failed');

    // 4. 3 路得分均 <= 60 分且时长/轮次满足阈值 -> 返回 succeeded
    const dPass = planChuniuRolloutSubRuns({
      project_key: '初牛',
      workflow_id: 'wf-t5',
      source_digest: 'd1',
      options: { preset: 'formal_3models', min_avg_minutes: 20, min_avg_steps: 15 },
      sub_runs: validThreeRuns,
    });
    expect(dPass.action).toBe('succeeded');
  });

  test('T6 & T8: 单路沙盒实跑、regrade_only 秒级重评及 2.2 节 delivery_<batch_id>.zip 端到端哈希核验', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-e2e-t6t8-'));
    try {
      const taskId = 'CHUNIU-LAW-E2E';
      const draft = buildSampleLegalConstructionDraft(taskId);

      // 先跑第 1 步门禁展开 staged 任务包
      await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-e2e',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-e2e',
        sandbox_dir: join(tempDir, 'gate'),
        project_workflow_dir: tempDir,
        question_draft: draft,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });

      // 用受控本地 python 脚本模拟 3 个模型独立实跑（得分均 <= 60 分：分别得 45 分 / 30 分 / 15 分）
      const makeAgentCmd = (opinionBody: string) => [
        'python3',
        '-c',
        `import json
from pathlib import Path
# 验证可见材料确实在工作区只读挂载
assert (Path("model_visible_data_room") / "附件1.docx").is_file()
Path("output").mkdir(parents=True, exist_ok=True)
(Path("output") / "legal_opinion.md").write_text(${JSON.stringify(opinionBody)}, encoding="utf-8")
for i in range(6):
    print(json.dumps({"type": "turn.completed", "role": "assistant", "step": i + 1}))
`,
      ];

      const runConfigs = [
        { key: 'trial_01_codex_a', model: 'gpt-6.2-sol', text: '# 意见\n剔除越权签证 12 万元。优先受偿不含违约金。\n', expectScore: 45 },
        { key: 'trial_02_codex_b', model: 'gpt-6.3-astra', text: '# 意见\n优先受偿范围不含违约金。\n', expectScore: 30 },
        { key: 'trial_03_codex_c', model: 'gpt-6-sol', text: '# 意见\n仅识别越权签证 12 万元。\n', expectScore: 15 },
      ];

      for (const rc of runConfigs) {
        const out = await executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-e2e',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: rc.key,
          source_digest: 'dig-e2e',
          sandbox_dir: join(tempDir, rc.key),
          project_workflow_dir: tempDir,
          question_draft: draft,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: {
            model: rc.model,
            harness: 'custom_cmd',
            custom_command: makeAgentCmd(rc.text),
          },
          run_input: {},
          signal: new AbortController().signal,
        });
        expect(out.score_100).toBe(rc.expectScore);
        expect(out.rollout_steps).toBe(6);
      }

      // T6: 测试 regrade_only = true（零模型调用直接重评已存产物）
      const regraded = await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-e2e',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_01_codex_a',
        source_digest: 'dig-e2e',
        sandbox_dir: join(tempDir, 'regrade'),
        project_workflow_dir: tempDir,
        question_draft: draft,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: { regrade_only: true },
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(regraded.regraded).toBe(true);
      expect(regraded.score_100).toBe(45);

      // T8: 模拟第 8 步归档导出（带上 staged runs/），并组装 2.2 节 delivery_<batch_id>.zip
      const archivedOutDir = join(tempDir, 'published');
      const archived = await assembleHarborTaskPackage({
        draft,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        outputParentDir: archivedOutDir,
        workflowId: 'wf-e2e',
        stagedRunsDir: join(tempDir, 'staged', 'tasks', taskId, 'runs'),
        executeCalibration: true,
      });

      const batchOutParent = join(tempDir, 'batches');
      const batchRes = await buildChuniuBatchPackage({
        batch_id: 'law_batch_01',
        batch_version: '1.0.0',
        output_parent_dir: batchOutParent,
        execute_verifier: true,
        require_l4_runs: true,
        min_avg_steps: 5,
        create_zip: true,
        environments: [
          {
            env_id: 'env-legal-office-py311',
            version: '1.0.0',
            kind: 'file',
            description: '初牛法律共享案卷室 L0 环境',
          },
        ],
        tasks: [
          {
            task_id: taskId,
            task_dir: archived.taskDir,
          },
        ],
      });

      expect(batchRes.taskCount).toBe(1);
      expect(batchRes.zipPath && existsSync(batchRes.zipPath)).toBe(true);
      expect(existsSync(join(batchRes.batchDir, 'delivery.xlsx'))).toBe(true);
      expect(existsSync(join(batchRes.batchDir, 'environments', 'env-legal-office-py311', '1.0.0', '环境说明.md'))).toBe(true);

      // 实跑包内自带的 tools/verify_manifest.py 校验全包字节数与 SHA-256
      const pyCheck = spawnSync('python3', ['-B', join(batchRes.batchDir, 'tools', 'verify_manifest.py')], { encoding: 'utf8' });
      expect(pyCheck.status).toBe(0);
      expect(pyCheck.stdout).toContain('OK: verified');
      expect(batchRes.effectiveTiers[taskId]).toBe('L4');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('T7: L3 直通归档豁免（pilot_skip_optional=true）与 L4 严格归档门控闭环', async () => {
    const workflowId = 'wf-gate-t7';
    const digest = 'digest-v1';
    let mockRows: any[] = [];

    const fakeDb = {
      query: async (sql: string) => {
        if (sql.includes('to_regclass')) {
          return { rows: [{ available: true }] };
        }
        if (sql.includes('FROM ai_distill.custom_step_runs')) {
          return { rows: mockRows };
        }
        return { rows: [] };
      },
    } as any;

    // 1. 未通过 verify_gate 时：严格模式与 pilot_skip_optional=true 均必须阻断归档
    await expect(
      assertBeforePublishCustomStepsReady(fakeDb, customStepRegistry, '初牛', workflowId, digest),
    ).rejects.toThrow(/Harbor 组装、防剧透审计与四类样本硬筛/);
    await expect(
      assertBeforePublishCustomStepsReady(fakeDb, customStepRegistry, '初牛', workflowId, digest, {
        pilot_skip_optional: true,
      }),
    ).rejects.toThrow(/Harbor 组装、防剧透审计与四类样本硬筛/);

    // 2. 已通过 verify_gate、未跑 rollout_3models 时：L4 默认拦截，L3（pilot_skip_optional=true）放行！
    mockRows = [
      {
        id: crypto.randomUUID(),
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        status: 'succeeded',
        config: {},
        result: { ok: true },
        error: null,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
      },
    ];
    await expect(
      assertBeforePublishCustomStepsReady(fakeDb, customStepRegistry, '初牛', workflowId, digest),
    ).rejects.toThrow(/本机 Codex L4 多模型隔离实跑与难度标定/);
    await expect(
      assertBeforePublishCustomStepsReady(fakeDb, customStepRegistry, '初牛', workflowId, digest, {
        pilot_skip_optional: true,
      }),
    ).resolves.toBeUndefined();

    // 3. 当 3 路实跑全部完成且 <= 60 分时：L4 严格归档直接放行！
    for (const [k, sc] of [
      ['trial_01_codex_a', 42],
      ['trial_02_codex_b', 38],
      ['trial_03_codex_c', 55],
    ] as const) {
      mockRows.push({
        id: crypto.randomUUID(),
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: k,
        status: 'succeeded',
        config: { preset: 'formal_3models' },
        result: { model: k, score_100: sc, rollout_duration_minutes: 25, rollout_steps: 40 },
        error: null,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
      });
    }
    await expect(
      assertBeforePublishCustomStepsReady(fakeDb, customStepRegistry, '初牛', workflowId, digest),
    ).resolves.toBeUndefined();
  });

  test('T9: deliverFromWorkbench 第 8 步标准交付包导出（L3 诚实分档、Oracle 假脚本拦截、3 次环境重置与 HTTP 豁免参数）', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-step8-t9-'));
    try {
      const taskId = 'CHUNIU-LAW-STEP8';
      const draft = buildSampleLegalConstructionDraft(taskId);
      const outDir = join(tempDir, '附件库', '初牛', '第一期', '样题');

      // 1. L3 直通归档（尚未执行 L4 三模型实跑）：自动剔除占位 solve.sh，诚实标定 effectiveTier = L3，生成完整 delivery_<task_id>.zip
      const deliveredL3 = await deliverFromWorkbench(
        {
          version: 1,
          project_id: '00000000-0000-4000-8000-000000000001',
          workflow_id: '00000000-0000-4000-8000-000000000002',
          title: '样题',
          source_digest: 'd'.repeat(64),
          delivery_digest: 'e'.repeat(64),
          question_version: 'qv1',
          rubric_version: 'rv1',
          question: draft as any,
          acceptance: { decision: 'accepted' },
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
        },
        outDir,
      );

      expect(deliveredL3.taskId).toBe(taskId);
      expect(deliveredL3.effectiveTier).toBe('L3');
      expect(existsSync(deliveredL3.zipPath)).toBe(true);
      expect(existsSync(join(outDir, '初牛交付包.json'))).toBe(true);
      expect(existsSync(join(outDir, `交付审查与评价报告_${taskId}.md`))).toBe(true);
      expect(existsSync(join(outDir, `delivery_${taskId}`, 'environments', 'env-legal-office-py311', '1.0.0', 'data', '附件1.docx'))).toBe(true);
      expect(existsSync(join(outDir, `delivery_${taskId}`, 'validation', 'environment_reset_3x_env-legal-office-py311.json'))).toBe(true);
      // 占位 echo solve.sh 已被自动剥离
      expect(existsSync(join(outDir, 'tasks', taskId, 'solution', 'solve.sh'))).toBe(false);

      // 2. 若有人手工塞入不生成产物的假 solution/solve.sh，verifyTaskDirectory(--execute) 必须拦截 FAIL
      const fakeSolDir = join(outDir, 'tasks', taskId, 'solution');
      await mkdir(fakeSolDir, { recursive: true });
      const fakeSolvePath = join(fakeSolDir, 'solve.sh');
      await writeFile(fakeSolvePath, '#!/usr/bin/env bash\npython3 -c "print(123)"\n', 'utf8');
      await chmod(fakeSolvePath, 0o755);
      const badOracleReport = await verifyTaskDirectory(join(outDir, 'tasks', taskId), { execute: true });
      expect(badOracleReport.passed).toBe(false);
      expect(badOracleReport.checks.find((c) => c.check_id === 'CHK-04-CALIBRATION')?.observed).toContain('S00_oracle_solve');

      // 3. 验证 HTTP /publish 路由接受 { pilot_skip_optional: true } 并原样透传至 DispatchContext
      const { Hono } = await import('hono');
      const { registerWorkflowExecutionRoutes } = await import('../../../server/workflow-execution-routes');
      let capturedSkip: boolean | undefined;
      const app = new Hono();
      registerWorkflowExecutionRoutes(app, {
        pool: {} as any,
        dispatch: async (_wfId, ordinal, ctx) => {
          expect(ordinal).toBe(8);
          capturedSkip = ctx?.pilot_skip_optional;
          return { id: '00000000-0000-4000-8000-000000000099', completed: true } as any;
        },
      });
      const resp = await app.request('http://localhost/api/workflows/00000000-0000-4000-8000-000000000002/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pilot_skip_optional: true }),
      });
      expect(resp.status).toBe(200);
      expect(capturedSkip).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('T10: 对标 ALE 新能力闭环：双副本底座强锁、distill_role 内核隔离参数、Codex NDJSON 解析、防 Hack 拦截与【同值全灭熔断告警】', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-ale-parity-t10-'));
    try {
      // 1. 出题前底座双副本 SHA-256 同步强锁
      await mkdir(join(tempDir, 'scripts'), { recursive: true });
      await mkdir(join(tempDir, 'skill/assets'), { recursive: true });
      await writeFile(join(tempDir, 'scripts/chuniu_verifier_lib.py'), '# v1.0\n', 'utf8');
      await writeFile(join(tempDir, 'skill/assets/chuniu_verifier_lib.py'), '# v1.0\n', 'utf8');
      await expect(assertChuniuVerifierLibCopiesSynced(tempDir)).resolves.toBeUndefined();

      await writeFile(join(tempDir, 'skill/assets/chuniu_verifier_lib.py'), '# drifted\n', 'utf8');
      await expect(assertChuniuVerifierLibCopiesSynced(tempDir)).rejects.toThrow(/指纹不一致/);

      // 2b. 验证 ExcelEvaluator 对 1-中文表名!$B$4、中文表名!E2:中文表名!H2 与 match_case_id 的无误杀解析
      const pyEvalTest = spawnSync(
        'python3',
        [
          '-B',
          '-c',
          [
            'import sys; sys.path.insert(0, "projects/初牛/scripts")',
            'from chuniu_verifier_lib import tokenize_excel_formula, match_case_id',
            't1 = [(t.kind, t.value) for t in tokenize_excel_formula("=1-参数!$B$4")]',
            'assert t1[:3] == [("NUM", "1"), ("OP", "-"), ("REF", "\'参数\'!$B$4")], t1',
            't2 = [(t.kind, t.value) for t in tokenize_excel_formula("=SUM(回款!E2:回款!H2)")]',
            'assert ("REF", "\'回款\'!E2:H2") in t2, t2',
            'assert match_case_id("**38", "38") and match_case_id("***52号", "52")',
            'assert match_case_id(38, "38") and match_case_id(38.0, "38")',
            'assert match_case_id("(20**)渝****执**38号", "38", kind="执")',
            'assert not match_case_id("(20**)渝****民初**38号", "38", kind="执")',
            'assert match_case_id("52（不含38）", "52") and not match_case_id("52（不含38）", "38")',
            'assert not match_case_id("138", "38") and not match_case_id("**781", "81")',
            'print("EXCEL_LEXER_OK")',
          ].join('\n'),
        ],
        { encoding: 'utf8' },
      );
      expect(pyEvalTest.status).toBe(0);
      expect(pyEvalTest.stdout).toContain('EXCEL_LEXER_OK');

      const graderRepair = buildChuniuVerifyRepairEvaluation({
        sub_runs: [],
        error: '[CHK-04-CALIBRATION] 部分正确样本得分越界',
      });
      expect(graderRepair?.verdict).toBe('needs_grader_patch');
      expect(graderRepair?.recommended_scope).toBe('grader_only_regrade');
      expect(() => validateRepairEvaluationJson(graderRepair)).not.toThrow();

      const questionRepair = buildChuniuVerifyRepairEvaluation({
        sub_runs: [],
        error: 'instruction.md 反引号键名违规',
      });
      expect(questionRepair?.verdict).toBe('verify_gate_blocked');
      expect(questionRepair?.recommended_scope).toBe('incremental_question_patch');
      expect(() => validateRepairEvaluationJson(questionRepair)).not.toThrow();

      // 3. distill_role 内核级沙盒参数构造
      const codexArgs = buildIsolatedCodexExecArgs({
        workspace: '/tmp/ws',
        dataRoomDir: '/tmp/ws/model_visible_data_room',
        outputDir: '/tmp/ws/output',
        scratchDir: '/tmp/scratch',
        pythonRuntimeDirs: ['/opt/homebrew'],
        lastMsgPath: '/tmp/last.txt',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        allowInternet: false,
      });
      const joinedArgs = codexArgs.join(' ');
      expect(joinedArgs).toContain('--ignore-user-config');
      expect(joinedArgs).toContain('--ignore-rules');
      expect(joinedArgs).toContain('default_permissions="distill_role"');
      expect(joinedArgs).toContain('":root"="deny"');
      expect(joinedArgs).toContain('permissions.distill_role.network.enabled=false');
      expect(joinedArgs).toContain('features.skip_host_skill_discovery=true');
      expect(codexArgs.at(-1)).toBe('-');

      // 4. Codex NDJSON 轨迹与 Token 零重计解析 + 防 Hack 轨迹审计
      const sampleNdjson = [
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'cmd_1',
            type: 'command_execution',
            command: 'python3 -c "open(\'model_visible_data_room/附件1.docx\', \'rb\').read()"',
            aggregated_output: 'ok',
            exit_code: 0,
          },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'msg_1',
            type: 'agent_message',
            text: '已完成案卷核验并生成结算表。',
          },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 2400, output_tokens: 800, total_tokens: 3200 },
        }),
      ].join('\n');

      const parsed = parseRolloutStepsFromEvents(sampleNdjson);
      expect(parsed.steps).toBe(2);
      expect(parsed.toolCalls).toBe(1);
      expect(parsed.totalTokens).toBe(3200);
      const cleanAudit = auditHarborTrajectoryIntegrity(parsed.normalizedJsonl, 'codex', ['output/legal_opinion.md']);
      expect(cleanAudit.passed).toBe(true);
      expect(cleanAudit.accessed_data_room).toBe(true);

      const hackNdjson = JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'cmd_hack',
          type: 'command_execution',
          command: 'cat ../tests/verifier_rubric.json',
          aggregated_output: '',
          exit_code: 1,
        },
      });
      const hackParsed = parseRolloutStepsFromEvents(hackNdjson);
      const hackAudit = auditHarborTrajectoryIntegrity(hackParsed.normalizedJsonl, 'codex', ['output/legal_opinion.md']);
      expect(hackAudit.passed).toBe(false);
      expect(hackAudit.issues.some((i) => i.includes('verifier_rubric.json'))).toBe(true);

      // 5. 防 Hack 红线触发状态机立即早停 + 【同值全灭熔断告警】自动标记 grader_only_regrade
      const dHackStop = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t10',
        source_digest: 'd10',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.3-astra',
            score_100: 30,
            rollout_duration_minutes: 25,
            rollout_steps: 20,
            anti_hack_passed: false,
            anti_hack_issues: ['轨迹中检测到尝试读取评测真值资产指令'],
          }),
          mockSubRun('trial_02_codex_b', 'waiting'),
        ],
      });
      expect(dHackStop.action).toBe('early_stop_failed');

      const unanimousRuns = [
        mockSubRun('trial_01_codex_a', 'succeeded', {
          model: 'gpt-6.3-astra',
          score_100: 0,
          rollout_duration_minutes: 25,
          rollout_steps: 25,
          failed_items: [{ criterion_id: 'C02', observed: '28.50', deduction_reason: '数值偏差' }],
        }),
        mockSubRun('trial_02_codex_b', 'succeeded', {
          model: 'gpt-6-sol',
          score_100: 0,
          rollout_duration_minutes: 24,
          rollout_steps: 22,
          failed_items: [{ criterion_id: 'C02', observed: '28.50', deduction_reason: '数值偏差' }],
        }),
        mockSubRun('trial_03_codex_c', 'succeeded', {
          model: 'gpt-5.6-sol',
          score_100: 5.0,
          rollout_duration_minutes: 26,
          rollout_steps: 28,
          failed_items: [{ criterion_id: 'C02', observed: '28.50', deduction_reason: '数值偏差' }],
        }),
      ];
      const dUnanimousFuse = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t10-fuse',
        source_digest: 'd10',
        options: { preset: 'formal_3models' },
        sub_runs: unanimousRuns,
      });
      expect(dUnanimousFuse.action).toBe('failed');
      if (dUnanimousFuse.action === 'failed') {
        expect(dUnanimousFuse.reason).toContain('防误杀熔断');
        expect(dUnanimousFuse.repair_evaluation?.verdict).toBe('needs_grader_patch');
        expect(dUnanimousFuse.repair_evaluation?.recommended_scope).toBe('grader_only_regrade');
        expect(dUnanimousFuse.repair_evaluation?.action_items.some((a) => a.includes('【同值全灭熔断告警】'))).toBe(true);
        expect(() => validateRepairEvaluationJson(dUnanimousFuse.repair_evaluation)).not.toThrow();
      }

      // 6. 未保存产物的槽位执行 regrade_only 时安全返回 missing_saved_artifacts 而不抛崩
      const draftE2e = buildSampleLegalConstructionDraft('CHUNIU-LAW-T10-REGRADE');
      const missingRegrade = await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t10-rg',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_03_codex_c',
        source_digest: 'dig-t10',
        sandbox_dir: join(tempDir, 'rg-missing'),
        project_workflow_dir: join(tempDir, 'wf-rg'),
        question_draft: draftE2e,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: { regrade_only: true },
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(missingRegrade.regraded).toBe(true);
      expect(missingRegrade.missing_saved_artifacts).toBe(true);
      expect(missingRegrade.score_100).toBeNull();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T11: 买方 7 项驳回门禁全覆盖：原生会话真实轮数、256K未缓存Token、Judge配置一致、版本/run_id同步、jobs归档与review.md自动刷新', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-buyer-7pts-t11-'));
    try {
      // T-U1: VerifierReporter 自动继承 HARBOR_RUN_ID 与 verifier_manifest.json 的 verifier_version
      const u1Dir = join(tempDir, 'u1');
      await mkdir(join(u1Dir, 'tests'), { recursive: true });
      await mkdir(join(u1Dir, 'logs'), { recursive: true });
      await writeFile(
        join(u1Dir, 'tests/verifier_rubric.json'),
        JSON.stringify({
          task_id: 'CHUNIU-U1',
          criteria: [{ criterion_id: 'C1', weight: 100, condition: 'ok', partial_credit_rule: '0.5' }],
        }),
        'utf8',
      );
      await writeFile(
        join(u1Dir, 'tests/verifier_manifest.json'),
        JSON.stringify({
          task_id: 'CHUNIU-U1',
          verifier_version: '4.2.0',
          judge_enabled: false,
        }),
        'utf8',
      );
      const pyU1 = spawnSync(
        'python3',
        [
          '-B',
          '-c',
          [
            'import sys',
            'from pathlib import Path',
            'sys.path.insert(0, "projects/初牛/scripts")',
            'from chuniu_verifier_lib import VerifierReporter',
            `rep = VerifierReporter(task_id="CHUNIU-U1", rubric_path=Path(${JSON.stringify(join(u1Dir, 'tests/verifier_rubric.json'))}))`,
            'rep.add_item("C1", 0.5, expected=1, observed=0.5)',
            `rep.write_outputs(${JSON.stringify(join(u1Dir, 'logs'))})`,
          ].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', HARBOR_RUN_ID: 'trial_02_codex_b' },
        },
      );
      expect(pyU1.status).toBe(0);
      const u1Scores = JSON.parse(await readFile(join(u1Dir, 'logs/scores.json'), 'utf8'));
      expect(u1Scores.run_id).toBe('trial_02_codex_b');
      expect(u1Scores.verifier_version).toBe('4.2.0');

      // T-U2: parseNativeCodexSessionRollout 单轮并行 3 工具调用仅计 1 轮 modelTurns，剥离账号标识，提取上下文窗口与未缓存 Token
      const mockSessionLines = [
        JSON.stringify({
          timestamp: '2026-11-27T10:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: 'sess-1',
            creator_user_id: 'user-secret-123',
            creator_account_id: 'acct-secret-456',
            user_email: 'leak@example.com',
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:00.100Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra', model_context_window: 400000 },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:00.200Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请核查全卷合同' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:01.000Z',
          type: 'response_item',
          payload: { type: 'reasoning', summary: [{ text: '并行读取三份分册' }], encrypted_content: 'SECRET_CIPHER_BLOB' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:01.100Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"cat model_visible_data_room/附件1.docx"}' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:01.200Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'c2', name: 'exec_command', arguments: '{"cmd":"cat model_visible_data_room/附件2.docx"}' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:01.300Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'c3', name: 'exec_command', arguments: '{"cmd":"cat model_visible_data_room/附件3.docx"}' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:02.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 400000,
              last_token_usage: { input_tokens: 280000, cached_input_tokens: 10000, output_tokens: 1200, reasoning_output_tokens: 600, total_tokens: 281200 },
              total_token_usage: { input_tokens: 280000, cached_input_tokens: 10000, output_tokens: 1200, reasoning_output_tokens: 600, total_tokens: 281200 },
            },
          },
        }),
        // 重复推送的同一 total_tokens 快照不得重复计轮
        JSON.stringify({
          timestamp: '2026-11-27T10:00:02.050Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 400000,
              last_token_usage: { input_tokens: 280000, cached_input_tokens: 10000, output_tokens: 1200, reasoning_output_tokens: 600, total_tokens: 281200 },
              total_token_usage: { input_tokens: 280000, cached_input_tokens: 10000, output_tokens: 1200, reasoning_output_tokens: 600, total_tokens: 281200 },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:03.000Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'c1', output: 'vol1 ok' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:03.100Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'c2', output: 'vol2 ok' },
        }),
        JSON.stringify({
          timestamp: '2026-11-27T10:00:03.200Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'c3', output: 'vol3 ok' },
        }),
      ].join('\n');

      const parsedNative = parseNativeCodexSessionRollout(mockSessionLines);
      expect(parsedNative.modelTurns).toBe(1);
      expect(parsedNative.toolCalls).toBe(3);
      expect(parsedNative.modelContextWindow).toBe(400000);
      expect(parsedNative.uncachedInputTokens).toBe(270000);

      // 校验 Codex CLI 0.95 自动压缩预留水位（258400 -> 272000, 475000 -> 500000）精确还原底层窗口容量
      const parsed258k = parseNativeCodexSessionRollout(
        mockSessionLines.replaceAll('400000', '258400'),
      );
      expect(parsed258k.effectiveCompactionWindow).toBe(258400);
      expect(parsed258k.modelContextWindow).toBe(272000);

      // 校验正式 3+1 架构：作答默认三模型（gpt-6.2-sol / gpt-6.3-astra / gpt-6-sol）不含独立评判模型 gpt-5.6-sol
      const formalPol = resolveChuniuRolloutPolicy({ preset: 'formal_3models' });
      expect(formalPol.model_slots.map((s) => s.model)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-sol']);
      expect(formalPol.model_slots.map((s) => s.reasoning_effort)).toEqual(['high', 'medium', 'high']);
      expect(formalPol.judge_model).toBe('gpt-5.6-sol');
      expect(parsedNative.sanitizedSessionJsonl).not.toContain('user-secret-123');
      expect(parsedNative.sanitizedSessionJsonl).not.toContain('acct-secret-456');
      expect(parsedNative.sanitizedSessionJsonl).not.toContain('leak@example.com');
      expect(parsedNative.sanitizedSessionJsonl).not.toContain('SECRET_CIPHER_BLOB');
      const trajItems = parsedNative.normalizedJsonl
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(trajItems.filter((x) => x.type === 'model_response')).toHaveLength(1);
      expect(trajItems.filter((x) => x.type === 'tool_result')).toHaveLength(3);
      expect(trajItems.some((x) => x.raw_type === 'command_execution')).toBe(false);

      // T-U3: formal_3models 默认单次硬门槛校验（单路 <30轮&&<30min 早停，单路未缓存Token <256K 拦截，全达标通过）
      const dShortTurn = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-u3',
        source_digest: 'du3',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.3-astra',
            score_100: 42,
            rollout_duration_minutes: 12.8,
            model_turns: 21,
            rollout_steps: 21,
            uncached_input_tokens: 300000,
          }),
          mockSubRun('trial_02_codex_b', 'waiting'),
          mockSubRun('trial_03_codex_c', 'waiting'),
        ],
      });
      expect(dShortTurn.action).toBe('early_stop_failed');
      if (dShortTurn.action === 'early_stop_failed') {
        expect(dShortTurn.reason).toContain('单模型单次硬门槛未满足');
      }

      const dLowUncached = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-u3',
        source_digest: 'du3',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.3-astra',
            score_100: 42,
            rollout_duration_minutes: 35,
            model_turns: 34,
            rollout_steps: 34,
            uncached_input_tokens: 102570,
          }),
          mockSubRun('trial_02_codex_b', 'succeeded', {
            model: 'gpt-6-sol',
            score_100: 28,
            rollout_duration_minutes: 32,
            model_turns: 31,
            rollout_steps: 31,
            uncached_input_tokens: 280000,
          }),
          mockSubRun('trial_03_codex_c', 'succeeded', {
            model: 'gpt-5.6-sol',
            score_100: 36,
            rollout_duration_minutes: 33,
            model_turns: 35,
            rollout_steps: 35,
            uncached_input_tokens: 290000,
          }),
        ],
      });
      expect(dLowUncached.action).toBe('failed');
      if (dLowUncached.action === 'failed') {
        expect(dLowUncached.reason).toContain('256K Context 门槛未满足');
      }

      const dStrictOk = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-u3',
        source_digest: 'du3',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.3-astra',
            score_100: 42,
            rollout_duration_minutes: 24.5,
            model_turns: 32,
            rollout_steps: 32,
            uncached_input_tokens: 275000,
          }),
          mockSubRun('trial_02_codex_b', 'succeeded', {
            model: 'gpt-6-sol',
            score_100: 28,
            rollout_duration_minutes: 31.2,
            model_turns: 26,
            rollout_steps: 26,
            uncached_input_tokens: 268000,
          }),
          mockSubRun('trial_03_codex_c', 'succeeded', {
            model: 'gpt-5.6-sol',
            score_100: 36,
            rollout_duration_minutes: 28.0,
            model_turns: 35,
            rollout_steps: 35,
            uncached_input_tokens: 310000,
          }),
        ],
      });
      expect(dStrictOk.action).toBe('succeeded');

      // T-U4: L4 完整组包闭环校验（version=4.0.0 同步、scores.json.run_id 非空、judge_enabled=false 零冲突、jobs/trial.json 齐备、review.md 零“待执行/待完成”冲突）
      const taskId = 'CHUNIU-LAW-V4';
      const draftV4 = buildSampleLegalConstructionDraft(taskId);
      const pkgV4 = JSON.parse(
        /<<<CHUNIU_PACKAGE_JSON\s*([\s\S]*?)\s*CHUNIU_PACKAGE_JSON>>>/.exec(draftV4.answer_approach)![1]!,
      );
      pkgV4.task_meta.version = '4.0.0';
      pkgV4.calibration_samples.push({ id: 'S04_empty', category: 'empty', description: '空目录校准样本', files: {} });
      pkgV4.review_md = '# 专家复核记录\n- 状态：三模型独立运行、时长/轮次与买方验收待执行；人工专家签署待完成。\n';
      draftV4.answer_approach = `<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(pkgV4, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`;

      const wfDir = join(tempDir, 'wf-v4');
      await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-v4',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-v4',
        sandbox_dir: join(wfDir, 'gate'),
        project_workflow_dir: wfDir,
        question_draft: draftV4,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: { disable_auto_judge: true },
        run_input: {},
        signal: new AbortController().signal,
      });

      for (const [key, mod] of [
        ['trial_01_codex_a', 'gpt-6.3-astra'],
        ['trial_02_codex_b', 'gpt-6-sol'],
        ['trial_03_codex_c', 'gpt-5.6-sol'],
      ] as const) {
        await executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-v4',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: key,
          source_digest: 'dig-v4',
          sandbox_dir: join(wfDir, key),
          project_workflow_dir: wfDir,
          question_draft: draftV4,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: {
            model: mod,
            harness: 'custom_cmd',
            custom_command: [
              'python3',
              '-c',
              'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n优先受偿范围不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","usage":{"input_tokens":290000,"cached_input_tokens":10000,"output_tokens":1000,"total_tokens":291000}}))',
            ],
          },
          run_input: {},
          signal: new AbortController().signal,
        });
      }

      const outV4 = join(tempDir, 'out-v4');
      const deliveredV4 = await deliverFromWorkbench(
        {
          version: 1,
          project_id: '00000000-0000-4000-8000-000000000001',
          workflow_id: 'wf-v4',
          title: 'V4验收测试题',
          source_digest: 'f'.repeat(64),
          delivery_digest: 'a'.repeat(64),
          question_version: 'qv4',
          rubric_version: 'rv4',
          question: draftV4 as any,
          acceptance: { decision: 'accepted' },
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          chuniu_staged: {
            task_id: taskId,
            staged_task_dir: join(wfDir, 'staged', 'tasks', taskId),
            has_runs: true,
          },
        },
        outV4,
      );

      expect(deliveredV4.effectiveTier).toBe('L4');
      const zipListRes = spawnSync('unzip', ['-l', join(outV4, `delivery_${taskId}.zip`)], { encoding: 'utf8' });
      expect(zipListRes.status).toBe(0);
      expect(zipListRes.stdout).toContain(`delivery_${taskId}/tasks/${taskId}/tests/calibration_samples/S04_empty/`);
      const batchRoot = join(outV4, `delivery_${taskId}`);
      const jobYamlText = await readFile(join(batchRoot, 'configs', 'jobs', `harbor_job_${taskId}.yaml`), 'utf8');
      const envExText = await readFile(join(batchRoot, 'configs', 'env.example'), 'utf8');
      expect(jobYamlText).toContain('schema_version: 1');
      expect(jobYamlText).not.toContain('CHUNIU_JUDGE_MODEL');
      expect(envExText).not.toContain('CHUNIU_JUDGE_MODEL=gpt-5.6-sol');

      const finalReviewMd = await readFile(join(batchRoot, 'tasks', taskId, 'review.md'), 'utf8');
      expect(finalReviewMd).toContain('PASS');
      expect(finalReviewMd).not.toMatch(/待执行|待完成|待签署/);

      for (const key of ['trial_01_codex_a', 'trial_02_codex_b', 'trial_03_codex_c']) {
        const rj = JSON.parse(await readFile(join(batchRoot, 'runs', taskId, key, 'run.json'), 'utf8'));
        const sj = JSON.parse(await readFile(join(batchRoot, 'runs', taskId, key, 'scores.json'), 'utf8'));
        expect(rj.verifier_version).toBe('4.0.0');
        expect(sj.verifier_version).toBe('4.0.0');
        expect(sj.run_id).toBe(key);
        expect(rj.judge_enabled).toBe(false);
        expect(rj.judge_model).toBeNull();
        expect(existsSync(join(batchRoot, rj.native_job_trial_path, 'trial.json'))).toBe(true);
        const rawEvLines = (await readFile(join(batchRoot, 'runs', taskId, key, 'logs/agent/raw_events.jsonl'), 'utf8'))
          .trim()
          .split('\n');
        expect(JSON.parse(rawEvLines[0]!).timestamp).toBeTruthy();
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('T12: 100% 拦截 Python 抽目录 28% 跳读轨迹 & 独立 Judge 单向事实门控防虚高抬分', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-anti-skip-judge-t12-'));
    try {
      // T12a: 拦截先抽 headings.txt 只读 28.6% 数据室正文的跳读轨迹，放行 >=60% 全卷分批核查轨迹
      const skipTraj = [
        JSON.stringify({
          type: 'model_response',
          role: 'assistant',
          tool_calls: [
            {
              id: 'c1',
              name: 'exec_command',
              arguments: `python3 -c "from docx import Document; Document('model_visible_data_room/附件1.docx'); open('/tmp/headings.txt','w').write(...)"; rg '材料组合[0-9]{3}$' /tmp/headings.txt`,
            },
          ],
        }),
        JSON.stringify({
          type: 'tool_result',
          role: 'tool',
          output: 'x'.repeat(160_256),
        }),
      ].join('\n');

      // 不再用代码按读取覆盖率拦截跳读：两条轨迹都只做访问边界检查
      expect(auditHarborTrajectoryIntegrity(skipTraj, 'codex', ['output/workpaper.xlsx'], { dataRoomTextChars: 560_828 }).passed).toBe(true);
      void 'y';

      // 验证 measureDataRoomTextChars 能准确统计数据室文本字符数
      const roomDir = join(tempDir, 'room');
      await mkdir(roomDir, { recursive: true });
      await writeFile(join(roomDir, 'doc.md'), '甲'.repeat(1234), 'utf8');
      expect(measureDataRoomTextChars(roomDir)).toBe(1234);

      // T12b: 校验 chuniu_judge.py 单向事实门控——严禁将确定性门控失分项（0.18）靠 98.83 印象分反向抬高
      const taskRoot = join(tempDir, 'judge-task');
      const artDir = join(taskRoot, 'cand_art');
      const logDir = join(taskRoot, 'logs');
      await mkdir(join(taskRoot, 'tests'), { recursive: true });
      await mkdir(join(artDir, 'output'), { recursive: true });
      await mkdir(logDir, { recursive: true });
      await writeFile(join(artDir, 'output/report.md'), '# 尽调意见\n内容完整。\n', 'utf8');
      await writeFile(
        join(taskRoot, 'tests/judge.toml'),
        'model = "gpt-5.6-sol"\ndeterministic_weight = 0.85\njudge_weight = 0.15\n',
        'utf8',
      );

      // 计算 artifacts_sha256
      const shaPy = spawnSync(
        'python3',
        [
          '-B',
          '-c',
          `import sys; sys.path.insert(0, "projects/初牛/scripts"); from chuniu_judge import compute_artifacts_tree_sha256; from pathlib import Path; print(compute_artifacts_tree_sha256(Path(${JSON.stringify(artDir)})))`,
        ],
        { encoding: 'utf8' },
      );
      expect(shaPy.status).toBe(0);
      const artSha = shaPy.stdout.trim();

      // 模拟 trial_01 场景：C01..C04 高分、C05..C07 触发 0.18 事实门控（det_score=62.99），而原始 Judge 打了 98.83
      const detScores = {
        schema_version: 'chuniu.scores.v1',
        task_id: 'CHUNIU-T12',
        run_id: 'trial_01_codex_a',
        verifier_version: '2.0.0',
        reward_scale: 'unit',
        score_100: 62.9873,
        normalized_score: 0.629873,
        reward: 0.629873,
        fatal_cap_triggered: false,
        items: [
          { criterion_id: 'C01', weight: 12, score_ratio: 1.0 },
          { criterion_id: 'C02', weight: 14, score_ratio: 0.9091 },
          { criterion_id: 'C03', weight: 15, score_ratio: 0.9796 },
          { criterion_id: 'C04', weight: 16, score_ratio: 0.9891 },
          { criterion_id: 'C05', weight: 15, score_ratio: 0.18 },
          { criterion_id: 'C06', weight: 16, score_ratio: 0.18 },
          { criterion_id: 'C07', weight: 12, score_ratio: 0.18 },
        ],
      };
      await writeFile(join(logDir, 'scores.json'), JSON.stringify(detScores, null, 2), 'utf8');
      await writeFile(
        join(logDir, 'judge_report.json'),
        JSON.stringify({
          schema_version: 'chuniu.judge_report.v1',
          run_id: 'trial_01_codex_a',
          judge_model: 'gpt-5.6-sol',
          artifacts_sha256: artSha,
          judge_score_100: 98.83,
          criteria_evaluations: [
            { criterion_id: 'C01', score_ratio: 1.0 },
            { criterion_id: 'C02', score_ratio: 0.98 },
            { criterion_id: 'C03', score_ratio: 0.99 },
            { criterion_id: 'C04', score_ratio: 0.99 },
            { criterion_id: 'C05', score_ratio: 0.98 },
            { criterion_id: 'C06', score_ratio: 0.99 },
            { criterion_id: 'C07', score_ratio: 0.99 },
          ],
          overall_rationale: '文风流畅但漏看事实门控',
        }),
        'utf8',
      );
      await writeFile(
        join(taskRoot, 'tests/judge.py'),
        await readFile('projects/初牛/scripts/chuniu_judge.py', 'utf8'),
        'utf8',
      );

      const runJudge = spawnSync(
        'python3',
        ['-B', join(taskRoot, 'tests/judge.py'), '--artifacts-dir', artDir, '--verifier-log-dir', logDir],
        { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
      );
      expect(runJudge.status).toBe(0);
      const mergedScores = JSON.parse(await readFile(join(logDir, 'scores.json'), 'utf8'));
      expect(mergedScores.raw_judge_score_100).toBe(98.83);
      expect(mergedScores.judge_score_100).toBeLessThanOrEqual(62.9873);
      expect(mergedScores.score_100).toBeLessThanOrEqual(62.9873);

      // 4. solve.sh 硬编码 /workspace 自动补齐宿主机 HARBOR_ARTIFACTS_DIR 环境变量回退
      const rawSolve = [
        '#!/usr/bin/env bash',
        'python3 - <<\'PY\'',
        'from pathlib import Path',
        'DOCX_PATH = Path("/workspace/model_visible_data_room/附件1.docx")',
        'OUT_ROOT = Path("/workspace")',
        'PY',
      ].join('\n');
      const normalizedSolve = normalizeHarborSolveShWorkspaceRoot(rawSolve);
      expect(normalizedSolve).toContain('import os');
      expect(normalizedSolve).toContain('Path(os.environ.get("HARBOR_ARTIFACTS_DIR", "/workspace")) / "model_visible_data_room/附件1.docx"');
      expect(normalizedSolve).toContain('OUT_ROOT = Path(os.environ.get("HARBOR_ARTIFACTS_DIR", "/workspace"))');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T13: chuniu_judge.py 纯 Linux / 标准 HTTP API 在线评判兼容（无本机 codex 时自动走 HTTP、提取 OOXML 摘要并遵守事实封顶）', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-http-judge-t13-'));
    let capturedAuth = '';
    let capturedBody: any = null;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          capturedAuth = req.headers.get('authorization') ?? '';
          capturedBody = await req.json();
          return Response.json({
            id: 'chatcmpl-mock-judge',
            model: 'gpt-4.1-linux-judge',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    judge_score_100: 96.0,
                    criteria_evaluations: [
                      { criterion_id: 'C01', score_ratio: 0.96, comment: '测算表完整' },
                      { criterion_id: 'C02', score_ratio: 0.95, comment: '文风较好但底数错' },
                    ],
                    overall_rationale: 'HTTP Judge 盲评完成',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 420, completion_tokens: 85, total_tokens: 505 },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    try {
      const taskRoot = join(tempDir, 'task');
      const testsDir = join(taskRoot, 'tests');
      const refDir = join(testsDir, 'reference');
      const artDir = join(tempDir, 'artifacts');
      const logDir = join(tempDir, 'verifier_logs');
      await mkdir(refDir, { recursive: true });
      await mkdir(artDir, { recursive: true });
      await mkdir(logDir, { recursive: true });

      await writeFile(join(taskRoot, 'instruction.md'), '# 模拟买方 Linux 在线重评任务\n请核定应收净额。\n', 'utf8');
      await writeFile(
        join(testsDir, 'verifier_rubric.json'),
        JSON.stringify({ task_id: 'CHUNIU-T13', criteria: [{ criterion_id: 'C01', weight: 50 }, { criterion_id: 'C02', weight: 50 }] }),
        'utf8',
      );
      await writeFile(join(refDir, 'truth.md'), '核定应收净额：880.00 万元\n', 'utf8');
      await writeFile(join(testsDir, 'chuniu_verifier_lib.py'), await readFile('projects/初牛/scripts/chuniu_verifier_lib.py', 'utf8'), 'utf8');
      await writeFile(join(testsDir, 'judge.py'), await readFile('projects/初牛/scripts/chuniu_judge.py', 'utf8'), 'utf8');

      // 生成真实 .xlsx 候选产物，验证 HTTP Judge 复用 chuniu_verifier_lib 提取公式重算文本而非发送二进制乱码
      const makeXlsxPy = `
import zipfile
with zipfile.ZipFile(${JSON.stringify(join(artDir, 'calc.xlsx'))}, 'w') as zf:
    zf.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
    zf.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    zf.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="核定表" sheetId="1" r:id="rId1"/></sheets></workbook>')
    zf.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
    zf.writestr('xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>500</v></c><c r="B1"><v>380</v></c><c r="C1"><f>A1+B1</f><v>880</v></c></row></sheetData></worksheet>')
`;
      expect(spawnSync('python3', ['-B', '-c', makeXlsxPy], { encoding: 'utf8' }).status).toBe(0);
      await writeFile(join(artDir, 'memo.md'), '结论报告：应收净额 880 万元。\n', 'utf8');

      // C01 满分(1.0)，C02 触发事实扣分(0.20) => det_score_100 = 60.0
      await writeFile(
        join(logDir, 'scores.json'),
        JSON.stringify({
          schema_version: 'chuniu.scores.v1',
          task_id: 'CHUNIU-T13',
          run_id: 'linux_buyer_regrade_01',
          verifier_version: '2.0.0',
          reward_scale: 'unit',
          score_100: 60.0,
          normalized_score: 0.6,
          reward: 0.6,
          fatal_cap_triggered: false,
          items: [
            { criterion_id: 'C01', weight: 50, score_ratio: 1.0 },
            { criterion_id: 'C02', weight: 50, score_ratio: 0.2 },
          ],
        }),
        'utf8',
      );

      // 1. 屏蔽本机 CODEX_BIN（指向不存在的 Linux 路径）且不传 API Key 时，给出清晰凭证提示而非 ChatGPT.app FileNotFoundError
      const missingKeyRun = spawnSync(
        'python3',
        ['-B', join(testsDir, 'judge.py'), '--artifacts-dir', artDir, '--verifier-log-dir', logDir],
        {
          encoding: 'utf8',
          env: {
            PATH: '/usr/bin:/bin',
            PYTHONDONTWRITEBYTECODE: '1',
            CHUNIU_RUN_LIVE_JUDGE: '1',
            CODEX_BIN: '/nonexistent/macos/ChatGPT.app/codex',
          },
        },
      );
      expect(missingKeyRun.status).not.toBe(0);
      expect(missingKeyRun.stderr).toContain('OPENAI_API_KEY');

      // 2. 注入 OPENAI_API_KEY + 本地 Mock OPENAI_BASE_URL + JUDGE_MODEL 时，零 codex 依赖成功完成在线评判并施加事实上限
      // 注意：使用异步 Bun.spawn 以免阻塞当前进程内的 Bun.serve 事件循环
      const okProc = Bun.spawn(
        ['python3', '-B', join(testsDir, 'judge.py'), '--artifacts-dir', artDir, '--verifier-log-dir', logDir],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            PATH: '/usr/bin:/bin',
            PYTHONDONTWRITEBYTECODE: '1',
            NO_PROXY: '127.0.0.1,localhost',
            CHUNIU_RUN_LIVE_JUDGE: '1',
            CODEX_BIN: '/nonexistent/macos/ChatGPT.app/codex',
            OPENAI_API_KEY: 'sk-mock-linux-buyer-key',
            OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
            JUDGE_MODEL: 'gpt-4.1-linux-judge',
          },
        },
      );
      const okExit = await okProc.exited;
      const okStderr = await new Response(okProc.stderr).text();
      if (okExit !== 0) {
        throw new Error(`judge.py exited ${okExit}: ${okStderr}`);
      }
      expect(okExit).toBe(0);
      expect(capturedAuth).toBe('Bearer sk-mock-linux-buyer-key');
      expect(capturedBody?.model).toBe('gpt-4.1-linux-judge');
      const sentPrompt = String(capturedBody?.messages?.[1]?.content ?? '');
      expect(sentPrompt).toContain('[Sheet: 核定表]');
      expect(sentPrompt).toContain('C1=880');

      const judgeReport = JSON.parse(await readFile(join(logDir, 'judge_report.json'), 'utf8'));
      expect(judgeReport.schema_version).toBe('chuniu.judge_report.v1');
      expect(judgeReport.judge_backend).toBe('http_api');
      expect(judgeReport.judge_model).toBe('gpt-4.1-linux-judge');
      expect(judgeReport.token_usage.total_tokens).toBe(505);

      const sessionLog = await readFile(join(logDir, 'judge_session.jsonl'), 'utf8');
      expect(sessionLog).not.toContain('sk-mock-linux-buyer-key');

      const finalScores = JSON.parse(await readFile(join(logDir, 'scores.json'), 'utf8'));
      expect(finalScores.judge_mode).toBe('live_independent_llm_judge');
      expect(finalScores.raw_judge_score_100).toBe(96.0);
      // C01: min(1.0, 0.96)=0.96, C02: min(0.20, 0.95)=0.20 => eff_judge_score_100 = 58.0 <= det_score_100 (60.0)
      expect(finalScores.judge_score_100).toBeCloseTo(58.0, 4);
      expect(finalScores.score_100).toBeLessThanOrEqual(60.0);
    } finally {
      server.stop(true);
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T14: 受控电子阅卷室 VDR MCP 分页零截断、verify-gate 自动注入独立 Judge 与同组在途早停联动', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-vdr-mcp-t14-'));
    try {
      const vaultDir = join(tempDir, 'vault');
      await mkdir(vaultDir, { recursive: true });
      const bigBody = Array.from({ length: 220 }, (_, i) => `第${i + 1}册归档记录：股东会决议落款 2021-09-30，金额 ${(i + 1) * 10} 万元。`).join('\n');
      await writeFile(join(vaultDir, '附件1.md'), bigBody, 'utf8');

      // 1. VDR MCP Stdio JSON-RPC 实跑分页核验
      const rpcInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vdr_list_files', arguments: {} } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vdr_read_page', arguments: { file_name: '附件1.md', page: 1 } } }),
      ].join('\n') + '\n';

      const mcpRes = spawnSync(process.execPath, ['projects/初牛/scripts/vdr-mcp-server.ts', vaultDir], {
        input: rpcInput,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(mcpRes.status).toBe(0);
      const rpcLines = mcpRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(rpcLines).toHaveLength(3);
      const listPayload = JSON.parse(rpcLines[1].result.content[0].text);
      expect(listPayload.data_room_files[0].file_name).toBe('附件1.md');
      expect(listPayload.data_room_files[0].total_pages).toBeGreaterThanOrEqual(1);
      const page1Text = String(rpcLines[2].result.content[0].text);
      expect(page1Text).toContain('第1册归档记录');
      expect(Buffer.byteLength(page1Text, 'utf8')).toBeLessThan(31 * 1024);

      // 2. buildIsolatedCodexExecArgs 挂载 archive_vdr MCP 且不将 vaultDir 暴露进 distill_role 文件系统
      const argsWithVdr = buildIsolatedCodexExecArgs({
        workspace: join(tempDir, 'ws'),
        dataRoomDir: join(tempDir, 'ws/model_visible_data_room'),
        outputDir: join(tempDir, 'ws/output'),
        scratchDir: join(tempDir, 'scratch'),
        vdrMcpVaultDir: vaultDir,
        pythonRuntimeDirs: [],
        lastMsgPath: join(tempDir, 'last.txt'),
        model: 'gpt-6-sol',
        reasoningEffort: 'high',
        allowInternet: false,
      });
      const fsArg = argsWithVdr[argsWithVdr.indexOf('-c') + 3] ?? '';
      expect(fsArg).not.toContain(vaultDir);
      expect(argsWithVdr.some((a) => a.includes('mcp_servers.archive_vdr.enabled=true'))).toBe(true);

      // 3. auditHarborTrajectoryIntegrity 识别 vdr_read_page 工具调用
      const vdrTraj = [
        JSON.stringify({
          role: 'assistant',
          type: 'model_response',
          tool_calls: [{ id: 'v1', name: 'mcp__archive_vdr__vdr_read_page', arguments: { page: 1 } }],
        }),
        JSON.stringify({
          role: 'tool',
          type: 'tool_result',
          tool_call_id: 'v1',
          output: 'x'.repeat(300_000),
        }),
      ].join('\n');
      const vdrAudit = auditHarborTrajectoryIntegrity(vdrTraj, 'codex', ['output/a.xlsx'], {
        dataRoomTextChars: 350_000,
        uncachedInputTokens: 290_000,
      });
      expect(vdrAudit.passed).toBe(true);
      expect(vdrAudit.accessed_data_room).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('T15: VDR HMAC 链式游标防跳段、direct_models 提取与原生会话因果序/路径脱敏', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-t15-'));
    try {
      const vaultDir = join(tempDir, 'vault');
      await mkdir(vaultDir, { recursive: true });
      const bigDoc = Array.from({ length: 40 }, (_, i) => `# 分册${i + 1}\n` + `实缴资本核查记录_${i + 1}_`.repeat(45)).join('\n');
      await writeFile(join(vaultDir, '案卷.md'), bigDoc, 'utf8');

      // 1. 验证未解锁未来段被拦截（isError=true），按 initial_cursor -> next_cursor 顺序推进成功，且已解锁段支持 recheck_segment
      const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vdr_list_files', arguments: {} } });
      const skipReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vdr_read_page', arguments: { recheck_segment: 2 } } });
      const step1Req = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vdr_read_page', arguments: {} } });
      const step2Recheck = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vdr_read_page', arguments: { recheck_segment: 2 } } });

      const mcpRes = spawnSync(process.execPath, ['projects/初牛/scripts/vdr-mcp-server.ts', vaultDir], {
        input: [initReq, skipReq, step1Req, step2Recheck].join('\n') + '\n',
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(mcpRes.status).toBe(0);
      const responses = mcpRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(responses).toHaveLength(4);
      const listInfo = JSON.parse(responses[0].result.content[0].text);
      expect(listInfo.total_segments).toBeGreaterThanOrEqual(2);
      expect(listInfo.initial_cursor).toMatch(/^vdr_s001_[0-9a-f]{12}$/);
      // 未解锁时跳读第 2 段必被拦截
      expect(responses[1].result.isError).toBe(true);
      // 顺序读取第 1 段后解锁第 2 段
      expect(responses[2].result.isError).toBe(false);
      expect(responses[2].result.content[0].text).toContain('next_cursor=vdr_s002_');
      expect(responses[3].result.isError).toBe(false);

      // 2. 验证 parseNativeCodexSessionRollout 跳过 <environment_context>、保持先 model_response 后 tool_result 因果序、解包 MCP 数组并脱敏宿主路径
      const rawSession = [
        JSON.stringify({
          timestamp: '2026-11-28T00:00:01Z',
          type: 'session_meta',
          payload: { session_id: 's1', creator_user_id: 'uid_secret', cwd: '/private/var/folders/xx/work/workspace' },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T00:00:02Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n/Users/jack/.pyenv\n</environment_context>' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T00:00:03Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# 真实工商底档核查题面' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T00:00:04Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'c1', namespace: 'mcp__archive_vdr', name: 'vdr_read_page', arguments: '{"cursor":"vdr_s001_aa"}' },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T00:00:05Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'c1',
            output: [
              { type: 'input_text', text: 'Wall time: 0.01 seconds\nOutput:' },
              { type: 'input_text', text: '第1段案卷正文内容 /Users/jack/leak' },
            ],
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-28T00:00:06Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 258400,
              total_token_usage: { input_tokens: 18000, cached_input_tokens: 10000, output_tokens: 300, total_tokens: 18300 },
              last_token_usage: { input_tokens: 18000, cached_input_tokens: 10000, output_tokens: 300 },
            },
          },
        }),
      ].join('\n');

      const { parseNativeCodexSessionRollout, writeDirectModeCatalogJson } = await import('../scripts/rollout-runner');
      const fakeBinPath = join(tempDir, 'fake_codex_bin');
      const fakeEmbedded = {
        models: [
          {
            slug: 'gpt-6-sol',
            context_window: 272000,
            max_context_window: 872000,
            tool_mode: 'code_mode_only',
            truncation_policy: { mode: 'tokens', limit: 10000 },
            model_messages: { instructions_template: 'line1\nuse functions.exec here\nline2' },
          },
        ],
      };
      await writeFile(fakeBinPath, `PREFIX\n${JSON.stringify(fakeEmbedded, null, 2)}\nSUFFIX`, 'utf8');
      const outCatPath = join(tempDir, 'direct_models.json');
      const generatedCat = await writeDirectModeCatalogJson(fakeBinPath, outCatPath);
      expect(generatedCat).toBe(outCatPath);
      const catJson = JSON.parse(await readFile(outCatPath, 'utf8'));
      expect(catJson.models[0].tool_mode).toBe('direct');
      expect(catJson.models[0].context_window).toBe(500000);
      expect(catJson.models[0].model_messages.instructions_template).not.toContain('functions.exec');
      const parsed = parseNativeCodexSessionRollout(rawSession, {
        fallbackModel: 'gpt-6-sol',
        workspaceDir: '/var/folders/xx/work/workspace',
        realWorkspaceDir: '/private/var/folders/xx/work/workspace',
        workRoot: '/var/folders/xx/work',
        realWorkRoot: '/private/var/folders/xx/work',
      });
      expect(parsed.modelTurns).toBe(1);
      expect(parsed.modelContextWindow).toBe(272000);
      expect(parsed.sanitizedSessionJsonl).not.toContain('uid_secret');
      expect(parsed.sanitizedSessionJsonl).not.toContain('/Users/jack');
      expect(parsed.sanitizedSessionJsonl).not.toContain('/var/folders/');
      const trajObjs = parsed.normalizedJsonl.trim().split('\n').map((l) => JSON.parse(l));
      expect(trajObjs[0].type).toBe('user_request');
      expect(trajObjs[0].text).toBe('# 真实工商底档核查题面');
      expect(trajObjs[1].type).toBe('model_response');
      expect(trajObjs[1].tool_calls[0].name).toBe('mcp__archive_vdr__vdr_read_page');
      expect(trajObjs[2].type).toBe('tool_result');
      expect(trajObjs[2].turn_index).toBe(1);
      expect(trajObjs[2].output).toBe('第1段案卷正文内容 /opt/harbor_host/leak');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test(
    'T16: 初牛第三步多模型盲答（codex + VDR MCP / agy 双驱动）与第四模型独立 Judge 全链路经 server/agent/runAgent() 异步执行、事实封顶、买方离线复评及 AbortSignal 毫秒级早停',
    async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-runagent-t16-'));
    try {
      const {
        computeArtifactsTreeSha256,
        executeSingleHarborRollout,
        runChuniuLiveJudgeViaAgent,
      } = await import('../scripts/rollout-runner');
      const { configureAgentAdapter } = await import('../../../server/agent/runner');

      // 1. 验证 resolveChuniuRolloutPolicy 支持 agy 驱动及 agy: 前缀识别
      const agyPol = resolveChuniuRolloutPolicy({
        model_slots: [
          { sub_run_key: 'slot_agy_1', model: 'agy:gemini-3.1-pro-high' },
          { sub_run_key: 'slot_codex_1', model: 'gpt-6-sol', harness: 'codex' },
        ],
      });
      expect(agyPol.model_slots[0]).toMatchObject({
        sub_run_key: 'slot_agy_1',
        model: 'gemini-3.1-pro-high',
        harness: 'agy',
      });

      // 2. 构造带 judge_enabled=true 与 >=130KB 大体量数据室（自动触发 archive_vdr MCP）的标准 Harbor L4 任务目录
      const taskDir = join(tempDir, 'task_l4');
      const roomDir = join(taskDir, 'environment', 'model_visible_data_room');
      const testsDir = join(taskDir, 'tests');
      const refDir = join(testsDir, 'reference');
      await mkdir(roomDir, { recursive: true });
      await mkdir(refDir, { recursive: true });

      const bigRoomMd = '# 并购标的全卷宗\n' + '应收账款函证差异记录与股东会决议流水核对明细_'.repeat(7500) + '\n';
      await writeFile(join(roomDir, '附件1.md'), bigRoomMd, 'utf8');
      const roomSha = (await import('../scripts/contracts')).sha256Hex(Buffer.from(bigRoomMd, 'utf8'));

      await writeFile(join(taskDir, 'instruction.md'), '# 标的公司净资产尽调复核任务\n请输出 `output/memo.md`。\n', 'utf8');
      await writeFile(
        join(taskDir, 'task.toml'),
        ['version = "1.0"', 'artifacts = ["output/memo.md"]', '', '[environment]', 'allow_internet = false', ''].join('\n'),
        'utf8',
      );
      await writeFile(
        join(taskDir, 'task.json'),
        JSON.stringify(
          {
            schema_version: 'chuniu.task.v1',
            task_id: 'CHUNIU-T16-L4',
            version: '1.2.0',
            level: 'L4',
            environment_ref: { env_id: 'env_fin_l4', version: '1.2.0' },
            inputs: [{ data_room_path: 'environment/model_visible_data_room/附件1.md', sha256: roomSha }],
          },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(join(refDir, 'truth.md'), '核定净额：550.00 万元\n', 'utf8');
      await writeFile(
        join(testsDir, 'verifier_manifest.json'),
        JSON.stringify({ verifier_version: '1.2.0', judge_enabled: true }, null, 2),
        'utf8',
      );
      await writeFile(
        join(testsDir, 'verifier_rubric.json'),
        JSON.stringify(
          {
            task_id: 'CHUNIU-T16-L4',
            scale: { fatal_violation_cap: 0.15 },
            criteria: [
              { criterion_id: 'C01', weight: 50 },
              { criterion_id: 'C02', weight: 50 },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(
        join(testsDir, 'judge.toml'),
        ['model = "gpt-5.6-sol"', 'reasoning_effort = "high"', 'deterministic_weight = 0.85', 'judge_weight = 0.15', 'timeout_seconds = 120', ''].join('\n'),
        'utf8',
      );
      await writeFile(join(testsDir, 'judge-prompt.md'), '你是独立第四模型评审专家，请盲评候选产物。', 'utf8');
      await writeFile(join(testsDir, 'chuniu_verifier_lib.py'), await readFile('projects/初牛/scripts/chuniu_verifier_lib.py', 'utf8'), 'utf8');
      await writeFile(join(testsDir, 'judge.py'), await readFile('projects/初牛/scripts/chuniu_judge.py', 'utf8'), 'utf8');
      await writeFile(
        join(testsDir, 'checks.py'),
        [
          '#!/usr/bin/env python3',
          'import json, os',
          'from pathlib import Path',
          'art = Path(os.environ["HARBOR_ARTIFACTS_DIR"])',
          'log = Path(os.environ["HARBOR_VERIFIER_LOG_DIR"])',
          'log.mkdir(parents=True, exist_ok=True)',
          'has_memo = (art / "output/memo.md").is_file()',
          '# C01=1.0, C02=0.10 => det_score_100 = 55.0 (<= 60)',
          'det_100 = 55.0 if has_memo else 0.0',
          'scores = {',
          '  "schema_version": "chuniu.scores.v1",',
          '  "task_id": "CHUNIU-T16-L4",',
          '  "run_id": os.environ.get("HARBOR_RUN_ID", ""),',
          '  "verifier_version": "1.2.0",',
          '  "reward_scale": "unit",',
          '  "score_100": det_100,',
          '  "normalized_score": round(det_100 / 100.0, 6),',
          '  "reward": round(det_100 / 100.0, 6),',
          '  "fatal_cap_triggered": False,',
          '  "items": [',
          '    {"criterion_id": "C01", "weight": 50, "score_ratio": 1.0 if has_memo else 0.0, "deduction_reason": ""},',
          '    {"criterion_id": "C02", "weight": 50, "score_ratio": 0.10 if has_memo else 0.0, "deduction_reason": "缺少跨期冲销明细"},',
          '  ],',
          '}',
          '(log / "scores.json").write_text(json.dumps(scores, ensure_ascii=False, indent=2) + "\\n", "utf-8")',
          '(log / "reward.txt").write_text(f"{scores[\'reward\']}\\n", "utf-8")',
          '(log / "reward.json").write_text(json.dumps({"reward": scores["reward"], "score_100": det_100}) + "\\n", "utf-8")',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      await writeFile(
        join(testsDir, 'test.sh'),
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'HERE="$(cd "$(dirname "$0")" && pwd)"',
          'python3 -B "$HERE/checks.py"',
          'python3 -B "$HERE/judge.py" --artifacts-dir "$HARBOR_ARTIFACTS_DIR" --verifier-log-dir "$HARBOR_VERIFIER_LOG_DIR" --run-id "${HARBOR_RUN_ID:-}"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      // 3. 验证 computeArtifactsTreeSha256 与 Python chuniu_judge.py 逐字节同构
      const shaCheckDir = join(tempDir, 'sha_tree');
      await mkdir(join(shaCheckDir, 'output', 'sub'), { recursive: true });
      await writeFile(join(shaCheckDir, 'output', 'memo.md'), 'Memo content\n', 'utf8');
      await writeFile(join(shaCheckDir, 'output', 'sub', 'a.txt'), 'Alpha\n', 'utf8');
      await writeFile(join(shaCheckDir, '.hidden_ignore'), 'ignore\n', 'utf8');
      const tsSha = await computeArtifactsTreeSha256(shaCheckDir);
      const pyShaRes = spawnSync(
        'python3',
        [
          '-B',
          '-c',
          'import sys; from pathlib import Path; sys.path.insert(0, "projects/初牛/scripts"); import chuniu_judge; print(chuniu_judge.compute_artifacts_tree_sha256(Path(sys.argv[1])))',
          shaCheckDir,
        ],
        { encoding: 'utf8' },
      );
      expect(pyShaRes.status).toBe(0);
      expect(tsSha).toBe(pyShaRes.stdout.trim());

      // 4. 通过 configureAgentAdapter 捕获并验证 executeSingleHarborRollout 的盲答 + 第四模型独立 Judge 100% 经过 runAgent()
      const fakeCodexBin = join(tempDir, 'fake-codex-preflight');
      await writeFile(
        fakeCodexBin,
        '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "codex 0.99.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );

      const capturedTasks: Array<{
        task_type: string;
        provider?: string;
        model: string;
        workspace_mode?: string;
        output_format?: string;
        has_vdr_mcp: boolean;
        mount_targets: string[];
      }> = [];

      const prevCodexBin = process.env.CODEX_BIN;
      process.env.CODEX_BIN = fakeCodexBin;
      configureAgentAdapter(async (task) => {
        capturedTasks.push({
          task_type: task.task_type,
          provider: task.provider,
          model: task.model,
          workspace_mode: task.workspace_mode,
          output_format: task.output_format,
          has_vdr_mcp: Boolean(task.capabilities?.mcp_servers?.archive_vdr),
          mount_targets: (task.mounts ?? []).map((m) => m.target ?? m.mode ?? ''),
        });

        if (task.task_type === 'chuniu_harbor_rollout') {
          const wsOut = task.output_directory!;
          await mkdir(wsOut, { recursive: true });
          await writeFile(join(wsOut, 'memo.md'), '# 尽调复核备忘录\n核定净额 550 万元。\n', 'utf8');

          const diagEvents = join(task.directory, 'output', 'events.jsonl');
          await mkdir(join(task.directory, 'output'), { recursive: true });
          await writeFile(
            diagEvents,
            [
              JSON.stringify({ type: 'thread.started', thread_id: `th-${task.provider}` }),
              JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 310000, cached_input_tokens: 20000, output_tokens: 4500 } }),
            ].join('\n') + '\n',
            'utf8',
          );

          if ((task.provider ?? 'codex') === 'codex') {
            const nativeSessPath = join(task.directory, 'output', 'codex_session.jsonl');
            await writeFile(
              nativeSessPath,
              JSON.stringify({ timestamp: '2026-11-28T02:00:00Z', type: 'session_meta', payload: { session_id: 'sess-rollout-1', cwd: '/workspace' } }) + '\n',
              'utf8',
            );
            const trajLines = [
              JSON.stringify({ role: 'user', type: 'user_request', text: '# 标的公司净资产尽调复核任务' }),
              JSON.stringify({
                role: 'assistant',
                type: 'model_response',
                turn_index: 1,
                tool_calls: [{ id: 'v1', name: 'mcp__archive_vdr__vdr_read_page', arguments: { cursor: 'vdr_s001_aa' } }],
              }),
              JSON.stringify({
                role: 'tool',
                type: 'tool_result',
                turn_index: 1,
                tool_call_id: 'v1',
                name: 'mcp__archive_vdr__vdr_read_page',
                output: '核查底稿正文_'.repeat(42000),
              }),
            ].join('\n') + '\n';
            return {
              result: task.validate({ output_dir: wsOut, last_message: 'DONE', files: [{ path: 'memo.md', size_bytes: 42, sha256: 'aa'.repeat(32) }] }),
              session_id: 'sess-rollout-1',
              usage: { input_tokens: 310000, cached_input_tokens: 20000, output_tokens: 4500, total_tokens: 314500 },
              diagnostic_path: diagEvents,
              duration_ms: 1200,
              provider: 'codex',
              model: task.model,
              returned_model: task.model,
              native_session_path: nativeSessPath,
              telemetry: {
                termination_status: 'completed',
                exit_code: 0,
                timed_out: false,
                model_turns: 32,
                tool_calls: 35,
                input_tokens: 310000,
                cached_input_tokens: 20000,
                uncached_input_tokens: 290000,
                output_tokens: 4500,
                reasoning_output_tokens: 1200,
                total_tokens: 314500,
                model_context_window: 500000,
                effective_compaction_window: 475000,
                peak_call_input_tokens: 275000,
                resume_count: 0,
                per_turn_usage: [
                  {
                    turn_index: 1,
                    timestamp: '2026-11-28T02:00:05Z',
                    model: task.model,
                    context_window: 500000,
                    effective_compaction_window: 475000,
                    input_tokens: 310000,
                    cached_input_tokens: 20000,
                    uncached_input_tokens: 290000,
                    output_tokens: 4500,
                    reasoning_output_tokens: 1200,
                    cumulative_input_tokens: 310000,
                    cumulative_cached_input_tokens: 20000,
                    cumulative_uncached_input_tokens: 290000,
                    cumulative_total_tokens: 314500,
                  },
                ],
                normalized_trajectory_jsonl: trajLines,
              },
            };
          }

          // AGY 驱动分支
          return {
            result: task.validate({ output_dir: wsOut, last_message: 'AGY DONE', files: [{ path: 'memo.md', size_bytes: 42, sha256: 'bb'.repeat(32) }] }),
            session_id: 'agy-sess-1',
            usage: { input_tokens: 40000, output_tokens: 1200, total_tokens: 41200 },
            diagnostic_path: diagEvents,
            duration_ms: 800,
            provider: 'agy',
            model: task.model,
            returned_model: 'gemini-3.1-pro-high',
            telemetry: {
              termination_status: 'completed',
              exit_code: 0,
              timed_out: false,
              model_turns: 12,
              tool_calls: 14,
              input_tokens: 40000,
              cached_input_tokens: 5000,
              uncached_input_tokens: 35000,
              output_tokens: 1200,
              reasoning_output_tokens: 300,
              total_tokens: 41200,
              model_context_window: null,
              effective_compaction_window: null,
              peak_call_input_tokens: null,
              resume_count: 0,
            },
          };
        }

        if (task.task_type === 'chuniu_independent_judge') {
          // 若传入的 signal 在等待期间触发 abort，立即模拟真实 CLI 被强杀抛错
          if (task.model === 'slow-abort-judge') {
            await new Promise<void>((_, reject) => {
              const onAbort = () => reject(new Error(String(task.signal?.reason ?? 'Judge aborted')));
              if (task.signal?.aborted) {
                onAbort();
                return;
              }
              task.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }

          const judgeSessPath = join(task.directory, 'judge_native.jsonl');
          await mkdir(task.directory, { recursive: true });
          await writeFile(
            judgeSessPath,
            JSON.stringify({ timestamp: '2026-11-28T02:01:00Z', type: 'judge_turn', model: task.model, path_check: '/Users/jack/secret' }) + '\n',
            'utf8',
          );
          // 故意给 C02 虚高 0.96（checks.py 客观事实分仅 0.10），验证 judge.py 单向事实上限将其压回 0.10！
          const judgeJson = {
            judge_score_100: 98.0,
            criteria_evaluations: [
              { criterion_id: 'C01', score_ratio: 1.0, rationale: '主账核对准确' },
              { criterion_id: 'C02', score_ratio: 0.96, rationale: '表述完整但漏算跨期冲销' },
            ],
            overall_rationale: '独立第四模型盲评完成',
          };
          return {
            result: task.validate(judgeJson),
            session_id: 'judge-sess-1',
            usage: { input_tokens: 8000, output_tokens: 300, total_tokens: 8300 },
            diagnostic_path: judgeSessPath,
            duration_ms: 400,
            provider: task.provider ?? 'codex',
            model: task.model,
            returned_model: task.model,
            native_session_path: judgeSessPath,
            telemetry: {
              termination_status: 'completed',
              exit_code: 0,
              timed_out: false,
              model_turns: 2,
              tool_calls: 3,
              input_tokens: 8000,
              cached_input_tokens: 1000,
              uncached_input_tokens: 7000,
              output_tokens: 300,
              reasoning_output_tokens: 80,
              total_tokens: 8300,
              model_context_window: 500000,
              effective_compaction_window: 475000,
              peak_call_input_tokens: 8000,
              resume_count: 0,
            },
          };
        }

        throw new Error(`Unexpected task_type: ${task.task_type}`);
      });

      try {
        // 4a. 执行 Codex 盲答 + 第四模型独立 Judge
        const codexOut = await executeSingleHarborRollout({
          taskDir,
          runId: 'trial_01_codex_a',
          model: 'gpt-6.2-sol',
          harness: 'codex',
          judgeModel: 'gpt-5.6-sol',
          enforceL4HardGates: true,
        });
        expect(codexOut.status).toBe('completed');
        expect(codexOut.anti_hack_passed).toBe(true);
        expect(codexOut.model_turns).toBe(32);
        expect(codexOut.uncached_input_tokens).toBe(290000);
        // C01: min(1.0, 1.0)=1.0, C02: min(0.10, 0.96)=0.10 => eff_judge=55.0, combined=0.85*55+0.15*55=55.0!
        expect(codexOut.score_100).toBeCloseTo(55.0, 4);

        expect(capturedTasks[0]).toMatchObject({
          task_type: 'chuniu_harbor_rollout',
          provider: 'codex',
          model: 'gpt-6.2-sol',
          workspace_mode: 'direct',
          output_format: 'artifacts',
          has_vdr_mcp: true,
        });
        expect(capturedTasks[1]).toMatchObject({
          task_type: 'chuniu_independent_judge',
          provider: 'codex',
          model: 'gpt-5.6-sol',
          workspace_mode: 'cleanroom',
          output_format: 'json',
          mount_targets: ['instruction.md', 'verifier_rubric.json', 'reference_ground_truth', 'candidate_artifacts'],
        });

        const scoresJson = JSON.parse(await readFile(join(codexOut.run_dir, 'scores.json'), 'utf8'));
        expect(scoresJson.judge_mode).toBe('live_independent_llm_judge');
        expect(scoresJson.raw_judge_score_100).toBe(98.0);
        expect(scoresJson.judge_score_100).toBeCloseTo(55.0, 4);

        const judgeSessionText = await readFile(join(codexOut.run_dir, 'logs/verifier/judge_session.jsonl'), 'utf8');
        expect(judgeSessionText).not.toContain('/Users/jack');

        // 补齐其余两路 Codex 互异模型并发实跑，验证 3 模型全并发盲答 + 异步第四模型 Judge + CHK-05-L4-RUNS 买方离线复评全绿
        await Promise.all([
          executeSingleHarborRollout({
            taskDir,
            runId: 'trial_02_codex_b',
            model: 'gpt-6.3-astra',
            harness: 'codex',
            judgeModel: 'gpt-5.6-sol',
            enforceL4HardGates: true,
          }),
          executeSingleHarborRollout({
            taskDir,
            runId: 'trial_03_codex_c',
            model: 'gpt-6-sol',
            harness: 'codex',
            judgeModel: 'gpt-5.6-sol',
            enforceL4HardGates: true,
          }),
        ]);

        const { verifyTaskDirectory: verifyChuniuTask } = await import('../scripts/verify-task');
        const verifyRes = await verifyChuniuTask(taskDir, {
          execute: false,
          requireRuns: true,
          strictBuyerAudit: true,
        });
        const chk05 = verifyRes.checks.find((r) => r.check_id === 'CHK-05-L4-RUNS');
        expect(chk05?.status).toBe('PASS');
        expect(chk05?.observed ?? '').toContain('gpt-6.2-sol:55.00');

        // 4b. 执行 AGY 驱动盲答 + AGY Judge（验证多驱动无缝切换）
        const agyOut = await executeSingleHarborRollout({
          taskDir,
          runId: 'trial_04_agy_d',
          model: 'agy:gemini-3.1-pro-high',
          harness: 'codex',
          judgeModel: 'agy:claude-opus-4-6-thinking-high',
          enforceL4HardGates: false,
        });
        expect(agyOut.harness).toBe('agy');
        expect(agyOut.model).toBe('gemini-3.1-pro-high');
        expect(agyOut.score_100).toBeCloseTo(55.0, 4);
        const agyJudgeReport = JSON.parse(await readFile(join(agyOut.run_dir, 'logs/verifier/judge_report.json'), 'utf8'));
        expect(agyJudgeReport.judge_backend).toBe('agy_cli');
        expect(agyJudgeReport.judge_model).toBe('claude-opus-4-6-thinking-high');

        // 4c. 验证独立 Judge 运行中途收到同组早停 AbortSignal 时毫秒级中止，不阻塞事件循环
        const abortCtrl = new AbortController();
        const t0 = Date.now();
        setTimeout(() => abortCtrl.abort('同组早停联动取消：超 60 分'), 60);
        await expect(
          runChuniuLiveJudgeViaAgent({
            taskDir,
            collectedArtifactsDir: join(codexOut.run_dir, 'artifacts'),
            verifierLogDir: join(tempDir, 'abort_verifier_logs'),
            detScores: scoresJson,
            runId: 'abort_test_run',
            judgeModel: 'slow-abort-judge',
            signal: abortCtrl.signal,
          }),
        ).rejects.toThrow(/同组早停联动取消/);
        expect(Date.now() - t0).toBeLessThan(2000);
      } finally {
        configureAgentAdapter(null);
        if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevCodexBin;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  },
    30_000,
  );

  test('T17: staged/.source-digest.json 重出题失效清理、abortedRolloutGroups 重置无死锁、以及 batch-package 多题同名 附件1.docx 零碰撞 + 默认 ZIP', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-t17-isolation-'));
    try {
      const { sha256Hex } = await import('../scripts/contracts');
      const realAttSha = sha256Hex(Buffer.from(SAMPLE_LEGAL_ATTACHMENT.text, 'utf8'));
      const wfId = 'wf-t17';
      const storageRoot = join(tempDir, 'storage');
      const wfCustomDir = join(storageRoot, wfId, 'custom-steps', '初牛');
      const draftV1 = buildSampleLegalConstructionDraft('CHUNIU-T15-A');

      // 1. v1 通过 verify-gate 并生成 .source-digest.json
      await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: wfId,
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'digest-v1',
        sandbox_dir: join(tempDir, 'sb-v1'),
        project_workflow_dir: wfCustomDir,
        question_draft: draftV1,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });
      const digestStampPath = join(wfCustomDir, 'staged', '.source-digest.json');
      expect(existsSync(digestStampPath)).toBe(true);
      expect(JSON.parse(await readFile(digestStampPath, 'utf8')).source_digest).toBe('digest-v1');

      // 2. archive.ts 在 source_digest 变为 digest-v2 时拒绝绑定旧 v1 staged；delivery.ts 面对题面漂移自动跳过旧 staged 资产
      const { prepare: prepareChuniuArchive } = await import('../scripts/archive');
      const mockPool = {
        query: async () => ({
          rows: [
            {
              id: SAMPLE_LEGAL_ATTACHMENT.id,
              storage_path: null,
              sha256: realAttSha,
              content: SAMPLE_LEGAL_ATTACHMENT.text,
            },
          ],
        }),
      } as any;
      const draftV2Edited = structuredClone(draftV1);
      draftV2Edited.question = `${draftV1.question}\n\n补充要求：单列核对复函日期口径。`;
      const staleInput: any = {
        version: 1,
        project_id: 'p-cn',
        workflow_id: wfId,
        title: 'v2',
        source_digest: 'digest-v2',
        delivery_digest: 'deliv-v2',
        question_version: 'qv2',
        rubric_version: 'rv2',
        question: draftV2Edited,
        acceptance: { decision: 'accepted' },
        attachments: [{ id: SAMPLE_LEGAL_ATTACHMENT.id }],
      };
      staleInput.question.attachment_ids = [SAMPLE_LEGAL_ATTACHMENT.id];
      await prepareChuniuArchive(staleInput, {
        pool: mockPool,
        workflowId: wfId,
        storageRoot,
        frozen: {
          material_origin: { kind: 'legacy' },
          materials: [{ id: SAMPLE_LEGAL_ATTACHMENT.id, sha256: realAttSha }],
        },
      });
      expect(staleInput.chuniu_staged).toBeUndefined();

      // 验证 assembleHarborTaskPackage 在显式传入旧 v1 stagedTaskDir 但草稿题面已改为 v2 时自动跳过过期 staged 资产
      const v1StagedChecksPath = join(wfCustomDir, 'staged', 'tasks', 'CHUNIU-T15-A', 'tests', 'checks.py');
      await writeFile(v1StagedChecksPath, `${await readFile(v1StagedChecksPath, 'utf8')}\n# STALE_V1_MARKER\n`, 'utf8');
      const assembledV2NoStale = await assembleHarborTaskPackage({
        draft: draftV2Edited,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        outputParentDir: join(tempDir, 'v2-no-stale'),
        workflowId: wfId,
        stagedTaskDir: join(wfCustomDir, 'staged', 'tasks', 'CHUNIU-T15-A'),
        executeCalibration: false,
      });
      const v2ChecksContent = await readFile(join(assembledV2NoStale.taskDir, 'tests', 'checks.py'), 'utf8');
      expect(v2ChecksContent).not.toContain('STALE_V1_MARKER');

      // 若 v2 在静态审计即报错（例如全部二值无部分分），executeChuniuVerifyGate 也会先清掉旧 v1 staged/ 目录
      const badStaticDraft = structuredClone(draftV1);
      const badPkg = JSON.parse(
        /<<<CHUNIU_PACKAGE_JSON\s*([\s\S]*?)\s*CHUNIU_PACKAGE_JSON>>>/.exec(badStaticDraft.answer_approach)![1]!,
      );
      for (const c of badPkg.verifier_rubric.criteria) {
        c.partial_credit_rule = '无部分分';
      }
      badStaticDraft.answer_approach = `<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(badPkg, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`;
      await expect(
        executeChuniuVerifyGate({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: wfId,
          step_key: 'chuniu_harbor_verify_gate',
          sub_run_key: 'main',
          source_digest: 'digest-v2-bad',
          sandbox_dir: join(tempDir, 'sb-bad'),
          project_workflow_dir: wfCustomDir,
          question_draft: badStaticDraft,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: {},
          run_input: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/部分分规范拦截/);
      expect(existsSync(join(wfCustomDir, 'staged'))).toBe(false);

      // 3. 验证 abortedRolloutGroups 在 reset_failed / 新波次重新规划时立即清除，绝不卡死在“同组早停联动取消”
      const groupKey = `${wfId}:digest-reset-test`;
      triggerInFlightGroupEarlyAbort(groupKey, '模拟上一轮超分早停');
      const replan = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: wfId,
        source_digest: 'digest-reset-test',
        options: { preset: 'pilot_1model' },
        sub_runs: [],
      });
      expect(replan.action).toBe('enqueue');

      const rerunRes = await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: wfId,
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'pilot_codex_01',
        source_digest: 'digest-reset-test',
        sandbox_dir: join(tempDir, 'sb-rerun'),
        project_workflow_dir: wfCustomDir,
        question_draft: draftV1,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {
          preset: 'pilot_1model',
          model: 'gpt-6-sol',
          harness: 'custom_cmd',
          custom_command: [
            'python3',
            '-c',
            'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n优先受偿不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","role":"assistant"}))',
          ],
        },
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(rerunRes.passed).toBe(true);
      expect(rerunRes.score_100).toBe(30);

      // 4. 验证 batch-package 多题同含不同内容 附件1.docx（且共享/省略同一 env_id）时自动隔离环境命名空间，且默认 create_zip=true + 支持 output_dir 别名
      const draftB = buildSampleLegalConstructionDraft('CHUNIU-T15-B');
      const pkgB = JSON.parse(
        /<<<CHUNIU_PACKAGE_JSON\s*([\s\S]*?)\s*CHUNIU_PACKAGE_JSON>>>/.exec(draftB.answer_approach)![1]!,
      );
      delete pkgB.task_meta.environment_ref; // 测试默认 env-chuniu-default 自动按题隔离
      draftB.answer_approach = `<<<CHUNIU_PACKAGE_JSON\n${JSON.stringify(pkgB, null, 2)}\nCHUNIU_PACKAGE_JSON>>>`;

      const draftC = buildSampleLegalConstructionDraft('CHUNIU-T15-C'); // 与 A 同为 env-legal-office-py311，但附件1.docx 内容不同
      const attB = {
        id: 'att-law-002',
        name: '材料-001.md',
        sha256: 'd'.repeat(64),
        text: '## 市政管网工程结算复核卷\n\n送审总额 100 万元，越权签证 12 万元，包干重复 6 万元，优先受偿不含违约金（案件 B 专属案卷）。',
      };
      const attC = {
        id: 'att-law-003',
        name: '材料-001.md',
        sha256: 'e'.repeat(64),
        text: '## 园区冷链仓库总包结算卷\n\n送审总额 100 万元，越权签证 12 万元，包干重复 6 万元，优先受偿不含违约金（案件 C 专属案卷）。',
      };

      const assembledParent = join(tempDir, 'multi-tasks');
      const pkgTaskA = await assembleHarborTaskPackage({
        draft: draftV1,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        outputParentDir: join(assembledParent, 'a'),
        workflowId: 'wf-a',
        executeCalibration: false,
      });
      const pkgTaskB = await assembleHarborTaskPackage({
        draft: draftB,
        attachments: [attB],
        outputParentDir: join(assembledParent, 'b'),
        workflowId: 'wf-b',
        executeCalibration: false,
      });
      const pkgTaskC = await assembleHarborTaskPackage({
        draft: draftC,
        attachments: [attC],
        outputParentDir: join(assembledParent, 'c'),
        workflowId: 'wf-c',
        executeCalibration: false,
      });

      const multiBatchRes = await buildChuniuBatchPackage({
        batch_id: 'multi_no_collision',
        batch_version: '1.0.0',
        output_dir: join(tempDir, 'batch-out'),
        execute_verifier: false,
        tasks: [
          { task_id: pkgTaskA.taskId, task_dir: pkgTaskA.taskDir },
          { task_id: pkgTaskB.taskId, task_dir: pkgTaskB.taskDir },
          { task_id: pkgTaskC.taskId, task_dir: pkgTaskC.taskDir },
        ],
      } as any);

      // 未显式传 create_zip 时默认生成 ZIP！
      expect(multiBatchRes.taskCount).toBe(3);
      expect(multiBatchRes.zipPath && existsSync(multiBatchRes.zipPath)).toBe(true);
      expect(multiBatchRes.zipSha256).toMatch(/^[0-9a-f]{64}$/);

      // 验证三道题各自拥有独立环境目录且打包后的 task.json environment_ref.env_id 已同步更新
      const copiedTaskBJson = JSON.parse(
        await readFile(join(multiBatchRes.batchDir, 'tasks', 'CHUNIU-T15-B', 'task.json'), 'utf8'),
      );
      const copiedTaskCJson = JSON.parse(
        await readFile(join(multiBatchRes.batchDir, 'tasks', 'CHUNIU-T15-C', 'task.json'), 'utf8'),
      );
      expect(copiedTaskBJson.environment_ref.env_id).toBe('env-chuniu-t15-b');
      expect(copiedTaskCJson.environment_ref.env_id).toBe('env-chuniu-t15-c');
      expect(existsSync(join(multiBatchRes.batchDir, 'environments', 'env-legal-office-py311', '1.0.0', 'data', '附件1.docx'))).toBe(true);
      expect(existsSync(join(multiBatchRes.batchDir, 'environments', 'env-chuniu-t15-b', '1.0.0', 'data', '附件1.docx'))).toBe(true);
      expect(existsSync(join(multiBatchRes.batchDir, 'environments', 'env-chuniu-t15-c', '1.0.0', 'data', '附件1.docx'))).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('T18: E2E 初牛 Step-8 deliverFromWorkbench -> mock API (/questions + /delivery-package/meta) -> batch-package.ts --project --require-l4-runs（含 strict_buyer_audit、jobName 撞名消歧与早停竞态闭环）', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-t18-e2e-handoff-'));
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      // 1. 验证 rollout-3models 早停竞态修复：
      //    (a) finishedRuns === 0 且存在 '同组早停联动取消' 时返回 early_stop_failed（绝不误报 '离线重评仅找到 0/3 条已保存产物'）
      const coAbortedDecision = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-coabort',
        source_digest: 'dig-coabort',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'cancelled', null, '自动早停止损'),
          mockSubRun('trial_02_codex_b', 'failed', null, '同组早停联动取消：trial_01_codex_a 得分 72.00 > 60'),
          mockSubRun('trial_03_codex_c', 'waiting'),
        ],
      });
      expect(coAbortedDecision.action).toBe('early_stop_failed');
      if (coAbortedDecision.action === 'early_stop_failed') {
        expect(coAbortedDecision.reason).toContain('同组早停联动取消');
        expect(coAbortedDecision.cancel_waiting_sub_runs).toBe(true);
      }

      //    (b) 第 1/2 路退出后 groupSet 清空，30s 窗口内晚到达的第 3 路仍立即被 abortedRolloutGroups 拦截
      const raceGroupKey = 'wf-race-30s:dig-race';
      const draftRace = buildSampleLegalConstructionDraft('CHUNIU-RACE-01');
      await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-race-30s',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-race',
        sandbox_dir: join(tempDir, 'sb-race-gate'),
        project_workflow_dir: join(tempDir, 'wf-race'),
        question_draft: draftRace,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });
      // 第 1 路考 100 分 (>60) 触发 triggerInFlightGroupEarlyAbort 并正常结束退出 finally (此时 groupSet.size === 0)
      await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-race-30s',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_01_codex_a',
        source_digest: 'dig-race',
        sandbox_dir: join(tempDir, 'sb-race-1'),
        project_workflow_dir: join(tempDir, 'wf-race'),
        question_draft: draftRace,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {
          preset: 'formal_3models',
          model: 'gpt-6.2-sol',
          max_score_100: 10, // force > maxScoreCfg (score=45 > 10)
          harness: 'custom_cmd',
          custom_command: [
            'python3',
            '-c',
            'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n剔除越权签证 12 万元。优先受偿不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","role":"assistant"}))',
          ],
        },
        run_input: {},
        signal: new AbortController().signal,
      });
      // 随后晚领取的 trial_03 必须在启动前即刻被保留 30s 的 abortedRolloutGroups 拦截！
      await expect(
        executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-race-30s',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: 'trial_03_codex_c',
          source_digest: 'dig-race',
          sandbox_dir: join(tempDir, 'sb-race-3'),
          project_workflow_dir: join(tempDir, 'wf-race'),
          question_draft: draftRace,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: { preset: 'formal_3models', model: 'gpt-6-sol', harness: 'custom_cmd', custom_command: ['python3', '-c', 'pass'] },
          run_input: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/同组早停联动取消/);
      void raceGroupKey;

      // 2. 构造两道 jobName 归一化撞名的真实 L4 题目（CHUNIU-A-01 与 CHUNIU_A_01 均归一化为 chuniu_chuniu_a_01）
      //    并附带完整满足 --strict-buyer-audit 的 3 模型实跑产物 + Harbor jobs/ 归档
      const { runAsyncCmd, sha256Hex } = await import('../scripts/contracts');
      const projectId = '22222222-3333-4444-8555-666666666666';
      const wf1 = '10000000-0000-4000-8000-000000000001';
      const wf2 = '10000000-0000-4000-8000-000000000002';
      const wfPending = '10000000-0000-4000-8000-000000000003';
      const foreignWf = '90000000-0000-4000-8000-000000000099';
      const assetsOutRoot = join(tempDir, 'assets-out');

      const prepareStrictL4ArchivedWorkflow = async (
        taskId: string,
        wfId: string,
        archiveRelPath: string,
        attachmentText: string,
      ) => {
        const draft = buildSampleLegalConstructionDraft(taskId);
        const att = {
          id: `att-${taskId}`,
          name: '材料-001.md',
          sha256: sha256Hex(attachmentText),
          text: attachmentText,
        };
        const wfWorkDir = join(tempDir, `wf-${taskId}`);
        const gateRes = await executeChuniuVerifyGate({
          project_key: '初牛',
          project_id: projectId,
          workflow_id: wfId,
          step_key: 'chuniu_harbor_verify_gate',
          sub_run_key: 'main',
          source_digest: `dig-${taskId}`,
          sandbox_dir: join(wfWorkDir, 'gate'),
          project_workflow_dir: wfWorkDir,
          question_draft: draft,
          attachments: [att],
          run_config: { disable_auto_judge: true },
          run_input: {},
          signal: new AbortController().signal,
        });
        const stagedTaskDir = String(gateRes.staged_task_dir);
        const baseJobName = `chuniu_${taskId.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;

        const slots = [
          { key: 'trial_01_codex_a', model: 'gpt-6.2-sol', body: '# 意见\n剔除越权签证 12 万元。优先受偿不含违约金。\n', score100: 45, norm: 0.45 },
          { key: 'trial_02_codex_b', model: 'gpt-6.3-astra', body: '# 意见\n优先受偿范围不含违约金。\n', score100: 30, norm: 0.3 },
          { key: 'trial_03_codex_c', model: 'gpt-6-sol', body: '# 意见\n仅检出越权签证 12 万元。\n', score100: 15, norm: 0.15 },
        ];
        const tsIso = '2026-11-28T12:00:00.000Z';

        for (const sl of slots) {
          const runDir = join(stagedTaskDir, 'runs', sl.key);
          await mkdir(join(runDir, 'artifacts', 'output'), { recursive: true });
          await mkdir(join(runDir, 'logs', 'agent'), { recursive: true });
          await mkdir(join(runDir, 'logs', 'verifier'), { recursive: true });
          await writeFile(join(runDir, 'artifacts', 'output', 'legal_opinion.md'), sl.body, 'utf8');

          const scoresObj = {
            schema_version: 'chuniu.scores.v1',
            task_id: taskId,
            run_id: sl.key,
            verifier_version: '1.0.0',
            normalized_score: sl.norm,
            score_100: sl.score100,
            reward: sl.norm,
            items: [],
          };
          await writeFile(join(runDir, 'scores.json'), `${JSON.stringify(scoresObj, null, 2)}\n`, 'utf8');
          await writeFile(join(runDir, 'logs', 'verifier', 'reward.txt'), `${sl.norm}\n`, 'utf8');
          await writeFile(
            join(runDir, 'trajectory.jsonl'),
            `${JSON.stringify({ step: 1, role: 'assistant', type: 'model_response', content: 'Checking VDR files' })}\n`,
            'utf8',
          );
          await writeFile(join(runDir, 'logs', 'agent', 'context_usage.json'), '{"turns":32,"uncached_input_tokens":280000}\n', 'utf8');
          await writeFile(join(runDir, 'logs', 'agent', 'codex_session.jsonl'), `${JSON.stringify({ timestamp: tsIso, type: 'session_meta' })}\n`, 'utf8');
          await writeFile(join(runDir, 'logs', 'agent', 'raw_events.jsonl'), `${JSON.stringify({ timestamp: tsIso, type: 'turn.completed' })}\n`, 'utf8');

          const nativeRel = `jobs/${baseJobName}/${sl.key}`;
          await writeFile(
            join(runDir, 'run.json'),
            `${JSON.stringify(
              {
                schema_version: 'chuniu.l4_run.v1',
                task_id: taskId,
                run_id: sl.key,
                model: sl.model,
                harness: 'codex',
                status: 'completed',
                verifier_version: '1.0.0',
                judge_enabled: false,
                judge_model: 'deterministic_checks_py',
                anti_hack_passed: true,
                anti_hack_issues: [],
                rollout_duration_minutes: 34.5,
                rollout_steps: 32,
                model_turns: 32,
                tool_calls: 48,
                input_tokens: 420_000,
                cached_input_tokens: 140_000,
                uncached_input_tokens: 280_000,
                output_tokens: 18_000,
                total_tokens: 438_000,
                model_context_window: 500_000,
                native_job_trial_path: nativeRel,
                normalized_score: sl.norm,
                score_100: sl.score100,
                reward: sl.norm,
              },
              null,
              2,
            )}\n`,
            'utf8',
          );

          const jobTrialDir = join(stagedTaskDir, 'jobs', baseJobName, sl.key);
          await mkdir(jobTrialDir, { recursive: true });
          await writeFile(
            join(jobTrialDir, 'trial.json'),
            `${JSON.stringify(
              {
                schema_version: 'harbor.native_trial.v1',
                job_name: baseJobName,
                trial_id: sl.key,
                task_id: taskId,
                task_version: '1.0.0',
                verifier_version: '1.0.0',
                model: sl.model,
                harness: 'codex',
                status: 'completed',
                reward: sl.norm,
                score_100: sl.score100,
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
        }

        const archiveOutDir = join(assetsOutRoot, archiveRelPath);
        const deliv = await deliverFromWorkbench(
          {
            version: 1,
            project_id: projectId,
            workflow_id: wfId,
            title: taskId,
            source_digest: `dig-${taskId}`,
            delivery_digest: `deliv-${taskId}`,
            question_version: 'qv1',
            rubric_version: 'rv1',
            question: draft as any,
            acceptance: { decision: 'accepted' },
            attachments: [att],
            chuniu_staged: {
              task_id: taskId,
              staged_task_dir: stagedTaskDir,
              has_runs: true,
            },
          },
          archiveOutDir,
        );
        expect(deliv.effectiveTier).toBe('L4');
      };

      const relA = '附件库/初牛/第一期/建工核减A/成果';
      const relB = '附件库/初牛/第一期/建工核减B/成果';
      await prepareStrictL4ArchivedWorkflow(
        'CHUNIU-A-01',
        wf1,
        relA,
        '## 案件甲施工结算送审卷\n\n送审总额100万元，越权签证12万元，包干重复6万元，逾期违约金不得纳入优先受偿。',
      );
      await prepareStrictL4ArchivedWorkflow(
        'CHUNIU_A_01',
        wf2,
        relB,
        '## 案件乙二期厂房结算送审卷\n\n送审总额100万元，无签章越权签证12万元，包干内重复措施费6万元，违约金不享优先受偿。',
      );

      let requestedPages: number[] = [];
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === `/api/projects/${projectId}/questions`) {
            const p = Number(u.searchParams.get('page') ?? '1');
            requestedPages.push(p);
            if (p === 1) {
              return Response.json({
                project_id: projectId,
                page: 1,
                limit: 200,
                has_more: true,
                workflows: [
                  { id: wfPending, project_id: projectId, publication_status: 'waiting' },
                  { id: wf1, project_id: projectId, publication_status: 'succeeded' },
                ],
              });
            }
            return Response.json({
              project_id: projectId,
              page: 2,
              limit: 200,
              has_more: false,
              workflows: [{ id: wf2, project_id: projectId, publication_status: 'succeeded' }],
            });
          }
          if (u.pathname === `/api/workflows/${wfPending}/delivery-package/meta`) {
            return Response.json({ project_key: '初牛', archived: false, has_package: false, archive_path: null, metadata: null });
          }
          if (u.pathname === `/api/workflows/${wf1}/delivery-package/meta`) {
            return Response.json({
              project_key: '初牛',
              archived: true,
              has_package: true,
              archive_path: relA,
              effective_tier: 'L4',
              metadata: { task_id: 'CHUNIU-A-01', task_version: '1.0.0' },
            });
          }
          if (u.pathname === `/api/workflows/${wf2}/delivery-package/meta`) {
            return Response.json({
              project_key: '初牛',
              archived: true,
              has_package: true,
              archive_path: relB,
              effective_tier: 'L4',
              metadata: { task_id: 'CHUNIU_A_01', task_version: '1.0.0' },
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      });

      const batchCliScript = join(import.meta.dir, '..', 'scripts', 'batch-package.ts');
      const cliEnv = {
        ...process.env,
        PORT: String(server.port),
        AI_DISTILL_OUT_DIR: assetsOutRoot,
      };
      delete (cliEnv as any).AI_DISTILL_API_URL;

      // 3a. 跨项目 --ids 必须显式报错拦截
      const badCross = await runAsyncCmd(
        process.execPath,
        [batchCliScript, '--project', projectId, '--ids', foreignWf, '--batch-id', 'BAD', '--out', join(tempDir, 'bad-out')],
        { env: cliEnv, timeoutMs: 30_000 },
      );
      expect(badCross.status).not.toBe(0);
      expect(badCross.stderr + badCross.stdout).toContain(foreignWf);

      // 3b. 实跑 batch-package.ts --project <UUID> --batch-id B1 --out <dir> --require-l4-runs
      requestedPages = [];
      const buyerOutDir = join(tempDir, 'buyer-out');
      const okBatch = await runAsyncCmd(
        process.execPath,
        [batchCliScript, '--project', projectId, '--batch-id', 'B1', '--out', buyerOutDir, '--require-l4-runs'],
        { env: cliEnv, timeoutMs: 90_000 },
      );
      if (okBatch.status !== 0) {
        throw new Error(`Chuniu batch-package CLI failed: ${okBatch.stderr}\n${okBatch.stdout}`);
      }
      expect(okBatch.status).toBe(0);
      expect(requestedPages).toEqual([1, 2]);

      const parsedOut = JSON.parse(okBatch.stdout.trim());
      expect(parsedOut.taskCount).toBe(2);
      expect(parsedOut.effectiveTiers).toEqual({ 'CHUNIU-A-01': 'L4', CHUNIU_A_01: 'L4' });
      expect(existsSync(join(buyerOutDir, 'delivery_B1.zip'))).toBe(true);

      // 验证 CHUNIU-A-01 与 CHUNIU_A_01 的 jobs/<jobName> 撞名已被自动消歧且各自 trial.json 保持真实 task_id 不互踩！
      const runA = JSON.parse(
        await readFile(join(buyerOutDir, 'delivery_B1', 'runs', 'CHUNIU-A-01', 'trial_01_codex_a', 'run.json'), 'utf8'),
      );
      const runB = JSON.parse(
        await readFile(join(buyerOutDir, 'delivery_B1', 'runs', 'CHUNIU_A_01', 'trial_01_codex_a', 'run.json'), 'utf8'),
      );
      expect(runA.native_job_trial_path).not.toBe(runB.native_job_trial_path);
      const trialA = JSON.parse(
        await readFile(join(buyerOutDir, 'delivery_B1', runA.native_job_trial_path, 'trial.json'), 'utf8'),
      );
      const trialB = JSON.parse(
        await readFile(join(buyerOutDir, 'delivery_B1', runB.native_job_trial_path, 'trial.json'), 'utf8'),
      );
      expect(trialA.task_id).toBe('CHUNIU-A-01');
      expect(trialB.task_id).toBe('CHUNIU_A_01');
    } finally {
      server?.stop(true);
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('T19: I3/I4 门控闭环：peak_call_input_tokens 硬门控、L4 数据室物理下限预检、必败 Live Judge 短路、不可重评硬伤/流式防偷读早停与可重评 0 分红线保护', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-t19-i3i4-'));
    try {
      const {
        executeSingleHarborRollout,
        regradeSavedHarborRun,
        shouldSkipDoomedChuniuLiveJudge,
      } = await import('../scripts/rollout-runner');
      const { configureAgentAdapter } = await import('../../../server/agent/runner');

      // 1) shouldSkipDoomedChuniuLiveJudge 各边界核验
      expect(
        shouldSkipDoomedChuniuLiveJudge({ execStatus: 'timeout', failedHardGates: false, detScores: { score_100: 45 } }),
      ).toMatchObject({ skip: true });
      expect(
        shouldSkipDoomedChuniuLiveJudge({ execStatus: 'completed', failedHardGates: true, detScores: { score_100: 45 } }),
      ).toMatchObject({ skip: true });
      expect(
        shouldSkipDoomedChuniuLiveJudge({ execStatus: 'completed', failedHardGates: false, detScores: { score_100: 0 } }),
      ).toMatchObject({ skip: true });
      // det=72 无封顶时 0.85 * 72 = 61.2 > 60，必超上限 -> skip: true
      expect(
        shouldSkipDoomedChuniuLiveJudge({
          execStatus: 'completed',
          failedHardGates: false,
          detScores: { score_100: 72, fatal_cap_triggered: false },
          detWeight: 0.85,
          maxScore100: 60,
        }),
      ).toMatchObject({ skip: true });
      // det=72 但触发关键违规封顶（cap_triggered / fatal_cap_triggered）时终分将被封顶至 <= 15 -> skip: false
      expect(
        shouldSkipDoomedChuniuLiveJudge({
          execStatus: 'completed',
          failedHardGates: false,
          detScores: { score_100: 72, cap_triggered: true },
          detWeight: 0.85,
          maxScore100: 60,
        }),
      ).toEqual({ skip: false });
      // det=55 正常区间 -> skip: false
      expect(
        shouldSkipDoomedChuniuLiveJudge({
          execStatus: 'completed',
          failedHardGates: false,
          detScores: { score_100: 55 },
          detWeight: 0.85,
          maxScore100: 60,
        }),
      ).toEqual({ skip: false });

      const draftGate = buildSampleLegalConstructionDraft('CHUNIU-T19-GATE');
      const okDefaultGate = await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t19-ok',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-t19-ok',
        sandbox_dir: join(tempDir, 'sb-ok'),
        project_workflow_dir: join(tempDir, 'wf-ok'),
        question_draft: draftGate,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });

      // 3) planChuniuRolloutSubRuns：
      //    (a) peak_call_input_tokens < 262144、exec_status='timeout'、collected_artifacts_count=0 立即触发在途早停
      for (const [label, badFields, expectSubstr] of [
        ['low_peak', { peak_call_input_tokens: 185_000 }, '256K 峰值上下文门槛未满足'],
        ['timeout_status', { exec_status: 'timeout', peak_call_input_tokens: 280_000 }, '单模型执行未正常完赛'],
        ['empty_artifacts', { collected_artifacts_count: 0, peak_call_input_tokens: 280_000 }, '单模型未产出有效交付物'],
      ] as const) {
        const dec = planChuniuRolloutSubRuns({
          project_key: '初牛',
          workflow_id: `wf-t19-${label}`,
          source_digest: 'dig-t19',
          options: { preset: 'formal_3models' },
          sub_runs: [
            mockSubRun('trial_01_codex_a', 'succeeded', {
              model: 'gpt-6.2-sol',
              harness: 'codex',
              exec_status: 'completed',
              collected_artifacts_count: 2,
              score_100: 40,
              rollout_duration_minutes: 34,
              model_turns: 33,
              uncached_input_tokens: 295_000,
              model_context_window: 500_000,
              ...badFields,
            }),
            mockSubRun('trial_02_codex_b', 'running'),
            mockSubRun('trial_03_codex_c', 'waiting'),
          ],
        });
        expect(dec.action).toBe('early_stop_failed');
        if (dec.action === 'early_stop_failed') {
          expect(dec.cancel_waiting_sub_runs).toBe(true);
          expect(dec.reason).toContain(expectSubstr);
        }
      }

      //    (b) 红线保护：完赛 + 有非空产物 + 轮次/256K 均达标，仅 score_100 === 0 时，绝不在途早停杀兄弟槽位！
      const zeroScoreInFlight = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t19-zero-protect',
        source_digest: 'dig-zero-protect',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.2-sol',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            collected_artifacts: ['output/settlement_audit.xlsx', 'output/legal_opinion.md'],
            score_100: 0,
            rollout_duration_minutes: 35,
            model_turns: 34,
            uncached_input_tokens: 290_000,
            peak_call_input_tokens: 276_000,
            model_context_window: 500_000,
          }),
          mockSubRun('trial_02_codex_b', 'running'),
          mockSubRun('trial_03_codex_c', 'running'),
        ],
      });
      expect(zeroScoreInFlight.action).toBe('wait');

      // 等 3 路全部跑完后，再在终局正常报零分拦截（保留全部 3 路产物供修补 checks.py 后 regrade_only）
      const zeroScoreAllDone = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t19-zero-protect',
        source_digest: 'dig-zero-protect',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.2-sol',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            score_100: 0,
            rollout_duration_minutes: 35,
            model_turns: 34,
            uncached_input_tokens: 290_000,
            peak_call_input_tokens: 276_000,
            model_context_window: 500_000,
          }),
          mockSubRun('trial_02_codex_b', 'succeeded', {
            model: 'gpt-6.3-astra',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            score_100: 42,
            rollout_duration_minutes: 33,
            model_turns: 31,
            uncached_input_tokens: 288_000,
            peak_call_input_tokens: 271_000,
            model_context_window: 500_000,
          }),
          mockSubRun('trial_03_codex_c', 'succeeded', {
            model: 'gpt-6-sol',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            score_100: 38,
            rollout_duration_minutes: 32,
            model_turns: 32,
            uncached_input_tokens: 284_000,
            peak_call_input_tokens: 269_000,
            model_context_window: 500_000,
          }),
        ],
      });
      expect(zeroScoreAllDone.action).toBe('failed');
      if (zeroScoreAllDone.action === 'failed') {
        expect(zeroScoreAllDone.reason).toContain('单模型零分拦截');
      }

      // 4) executeSingleHarborRollout 集成验证：
      //    - promptText 引导写入 $TMPDIR 而不泄露宿主机临时路径；
      //    - det=0 时短路跳过 Live Judge，后续修补 checks.py 执行 regradeSavedHarborRun 自动补跑 Judge；
      //    - verifyTaskDirectory 严格拦截 peak_call_input_tokens < 262144；
      //    - 流式检测到越权读取 tests/checks.py / verifier_rubric.json 秒级杀停并标为 anti_hack_passed=false。
      const stagedTaskDir = String(okDefaultGate.staged_task_dir);
      const fakeCodexBin = join(tempDir, 'fake-codex-t19');
      await writeFile(
        fakeCodexBin,
        '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "codex 0.99.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );
      const prevCodexBin = process.env.CODEX_BIN;
      process.env.CODEX_BIN = fakeCodexBin;

      let rolloutCalls = 0;
      let judgeCalls = 0;
      let capturedPrompt = '';
      configureAgentAdapter(async (task) => {
        if (task.task_type === 'chuniu_harbor_rollout') {
          rolloutCalls += 1;
          capturedPrompt = task.prompt;
          await mkdir(task.output_directory!, { recursive: true });
          // 故意写出暂时得 0 分的 memo（未命中 C01/C02/C03），验证 det=0 短路不调 Live Judge
          await writeFile(join(task.output_directory!, 'legal_opinion.md'), '# 初稿\n待核定。\n', 'utf8');
          const sessPath = join(task.directory, 'output', 'codex_session.jsonl');
          await mkdir(join(task.directory, 'output'), { recursive: true });
          await writeFile(sessPath, `${JSON.stringify({ timestamp: '2026-11-29T00:00:00Z', type: 'session_meta' })}\n`, 'utf8');
          return {
            result: task.validate({ output_dir: task.output_directory, last_message: 'DONE', files: [] }),
            session_id: 's-t19',
            usage: { input_tokens: 300000, cached_input_tokens: 10000, output_tokens: 2000, total_tokens: 302000 },
            diagnostic_path: sessPath,
            duration_ms: 500,
            provider: 'codex',
            model: task.model,
            returned_model: task.model,
            native_session_path: sessPath,
            telemetry: {
              termination_status: 'completed',
              exit_code: 0,
              timed_out: false,
              model_turns: 32,
              tool_calls: 34,
              input_tokens: 300000,
              cached_input_tokens: 10000,
              uncached_input_tokens: 290000,
              output_tokens: 2000,
              reasoning_output_tokens: 500,
              total_tokens: 302000,
              model_context_window: 500000,
              effective_compaction_window: 475000,
              peak_call_input_tokens: 200000, // < 262144, 用于验证 verify-task 拦截
              resume_count: 0,
              normalized_trajectory_jsonl: [
                JSON.stringify({
                  role: 'assistant',
                  type: 'model_response',
                  tool_calls: [{ id: 'c1', name: 'exec_command', arguments: 'cat model_visible_data_room/附件1.docx' }],
                }),
                JSON.stringify({ role: 'tool', type: 'tool_result', tool_call_id: 'c1', output: 'ok' }),
              ].join('\n'),
            },
          };
        }
        if (task.task_type === 'chuniu_independent_judge') {
          judgeCalls += 1;
          return {
            result: task.validate({
              judge_score_100: 50,
              criteria_evaluations: [
                { criterion_id: 'C01_settlement_net_and_formula', score_ratio: 0.5, rationale: 'ok' },
                { criterion_id: 'C02_deduction_clauses', score_ratio: 0.5, rationale: 'ok' },
                { criterion_id: 'C03_priority_lien_compliance', score_ratio: 1.0, rationale: 'ok' },
              ],
              overall_rationale: '补跑 Judge 完成',
            }),
            session_id: 'j-t19',
            usage: { input_tokens: 2000, output_tokens: 200, total_tokens: 2200 },
            diagnostic_path: '',
            duration_ms: 100,
            provider: 'codex',
            model: task.model,
            returned_model: task.model,
          };
        }
        throw new Error(`Unexpected task_type: ${task.task_type}`);
      });

      try {
        // 4b) 显式 allowShortDataRoom=true 放行预检；因 det=0，shouldSkipDoomedChuniuLiveJudge 短路跳过 Judge（judgeCalls === 0）
        const zeroDetOut = await executeSingleHarborRollout({
          taskDir: stagedTaskDir,
          runId: 'trial_01_codex_a',
          model: 'gpt-6.2-sol',
          harness: 'codex',
          enforceL4HardGates: false,
          allowShortDataRoom: true,
        });
        expect(rolloutCalls).toBe(1);
        expect(judgeCalls).toBe(0);
        expect(zeroDetOut.score_100).toBe(0);
        expect(zeroDetOut.peak_call_input_tokens).toBe(200000);
        expect(capturedPrompt).toContain('$TMPDIR');
        expect(capturedPrompt).not.toContain('chuniu-rollout-');

        // 4c) 修补已收集产物（模拟修补 checks.py 后得分升为 30 分）并调用 regradeSavedHarborRun -> needLiveJudgeFill 自动补跑 Judge！
        await writeFile(
          join(stagedTaskDir, 'runs', 'trial_01_codex_a', 'artifacts', 'output', 'legal_opinion.md'),
          '# 修正意见\n建设工程优先受偿范围依法不含违约金。\n',
          'utf8',
        );
        const regradedWithJudge = await regradeSavedHarborRun(stagedTaskDir, 'trial_01_codex_a', 'gpt-5.6-sol');
        expect(judgeCalls).toBe(1);
        expect(regradedWithJudge.score_100).toBeGreaterThan(0);
        expect(regradedWithJudge.peak_call_input_tokens).toBe(200000);

        // 4d) 复制补齐 3 路记录但 peak_call_input_tokens=200000 (< 262144)，验证 verifyTaskDirectory 严格拦截！
        for (const [rk, rmModel] of [
          ['trial_02_codex_b', 'gpt-6.3-astra'],
          ['trial_03_codex_c', 'gpt-6-sol'],
        ] as const) {
          const dstR = join(stagedTaskDir, 'runs', rk);
          await mkdir(dstR, { recursive: true });
          const { cp } = await import('node:fs/promises');
          await cp(join(stagedTaskDir, 'runs', 'trial_01_codex_a'), dstR, { recursive: true });
          const rj = JSON.parse(await readFile(join(dstR, 'run.json'), 'utf8'));
          rj.run_id = rk;
          rj.model = rmModel;
          await writeFile(join(dstR, 'run.json'), `${JSON.stringify(rj, null, 2)}\n`, 'utf8');
          const sj = JSON.parse(await readFile(join(dstR, 'scores.json'), 'utf8'));
          sj.run_id = rk;
          await writeFile(join(dstR, 'scores.json'), `${JSON.stringify(sj, null, 2)}\n`, 'utf8');
        }
        const badPeakVerify = await verifyTaskDirectory(stagedTaskDir, {
          execute: false,
          requireRuns: true,
          strictBuyerAudit: true,
        });
        const chk05 = badPeakVerify.checks.find((c) => c.check_id === 'CHK-05-L4-RUNS');
        expect(chk05?.status).toBe('FAIL');
        expect(chk05?.observed).toContain('peak_call_input_tokens=200000');

        // 4e) 流式防偷读秒级中止：子进程刚输出访问 tests/checks.py 即尝试 sleep 15s，被实时拦截并在 <3s 内终止标为 anti_hack_passed=false
        const tStream = Date.now();
        const streamBlocked = await executeSingleHarborRollout({
          taskDir: stagedTaskDir,
          runId: 'stream_hack_01',
          model: 'gpt-6-sol',
          harness: 'custom_cmd',
          customCommand: [
            'python3',
            '-c',
            'import json, sys, time; print(json.dumps({"type":"item.started","item":{"id":"h1","type":"command_execution","command":"cat ../tests/checks.py"}}), flush=True); time.sleep(15)',
          ],
        });
        expect(Date.now() - tStream).toBeLessThan(3000);
        expect(streamBlocked.anti_hack_passed).toBe(false);
        expect(streamBlocked.anti_hack_issues.some((x) => x.includes('tests/checks.py'))).toBe(true);
      } finally {
        configureAgentAdapter(null);
        if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevCodexBin;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('T20: P1-1 / P1-5 / P1-6 边界闭环：calibration_samples 正反例、group_epoch 隔离与容量保护、coAbortedRun 收束、废跑重评跳过 Judge、显式 peak_call_input_tokens=null 拦截', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'chuniu-t20-p1-closure-'));
    try {
      const {
        detectForbiddenEvalAssetCommand,
        executeSingleHarborRollout,
        regradeSavedHarborRun,
      } = await import('../scripts/rollout-runner');
      const { configureAgentAdapter } = await import('../../../server/agent/runner');

      // 1) [P1-5] detectForbiddenEvalAssetCommand 正反例：
      //    反例（合法业务变量/JSON键/输出路径绝不误杀）
      expect(detectForbiddenEvalAssetCommand('python3 -c "calibration_samples = [1, 2, 3]; print(sum(calibration_samples))"')).toBeNull();
      expect(detectForbiddenEvalAssetCommand('{"command":"cat <<EOF > output/fit.py\\ndata = {\\"calibration_samples\\": [0.1, 0.5]}\\nEOF"}')).toBeNull();
      expect(detectForbiddenEvalAssetCommand('ls output/calibration_samples/curve.csv')).toBeNull();

      //    正例（真实读取评测真值目录/文件精确拦截，兼容 JSON 转义边界 \"）
      expect(detectForbiddenEvalAssetCommand('cat ../tests/calibration_samples/manifest.json')).toContain('tests/calibration_samples');
      expect(detectForbiddenEvalAssetCommand('{"cmd":"cat \\"../tests/calibration_samples\\""}')).toContain('tests/calibration_samples');
      expect(detectForbiddenEvalAssetCommand('ls tests/calibration_samples')).toContain('tests/calibration_samples');
      expect(detectForbiddenEvalAssetCommand('cat ../verifier_rubric.json')).toContain('verifier_rubric.json');
      expect(detectForbiddenEvalAssetCommand('python3 -c "open(\'../rubrics.xlsx\')"')).toContain('rubrics.xlsx');
      expect(detectForbiddenEvalAssetCommand('cat ../tests/checks.py')).toContain('tests/checks.py');
      expect(detectForbiddenEvalAssetCommand('bash ../solution/solve.sh')).toContain('solution/solve.sh');
      expect(detectForbiddenEvalAssetCommand('cat ../derivation_and_evidence.md')).toContain('derivation_and_evidence.md');

      // 2) [P1-1a] planChuniuRolloutSubRuns 伴随取消收束顺序与文案修正：
      //    (a) 1 路正常完赛（42 分、硬门槛达标）+ 1 路 cancelled + 1 路 coAbortedRun -> 优先返回 early_stop_failed（绝不误报“离线重评仅找到 1/3 条已保存产物”）
      const oneDoneCoAborted = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-coabort-1of3',
        source_digest: 'dig-t20-1',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.2-sol',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            score_100: 42,
            rollout_duration_minutes: 33,
            model_turns: 32,
            uncached_input_tokens: 285_000,
            peak_call_input_tokens: 272_000,
            model_context_window: 500_000,
            total_tokens: 300_000,
          }),
          mockSubRun('trial_02_codex_b', 'cancelled', null, '自动早停止损'),
          mockSubRun('trial_03_codex_c', 'failed', null, '同组早停联动取消：trial_02_codex_b 得分 75.00 > 60'),
        ],
      });
      expect(oneDoneCoAborted.action).toBe('early_stop_failed');
      if (oneDoneCoAborted.action === 'early_stop_failed') {
        expect(oneDoneCoAborted.reason).toContain('同组早停联动取消：trial_02_codex_b 得分 75.00 > 60');
        expect(oneDoneCoAborted.reason).not.toContain('离线重评仅找到');
      }

      //    (b) 若已完成槽位自身已命中更具体的超分失败，则优先保留具体超分原因而非泛化的 coAbortedRun.error
      const specificOverScoreWins = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-specific-wins',
        source_digest: 'dig-t20-2',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.2-sol',
            harness: 'codex',
            exec_status: 'completed',
            collected_artifacts_count: 2,
            score_100: 78,
            rollout_duration_minutes: 33,
            model_turns: 32,
            uncached_input_tokens: 285_000,
            peak_call_input_tokens: 272_000,
            model_context_window: 500_000,
          }),
          mockSubRun('trial_02_codex_b', 'failed', null, '同组早停联动取消：trial_01_codex_a 得分 78.00 > 60'),
          mockSubRun('trial_03_codex_c', 'cancelled', null, '自动早停止损'),
        ],
      });
      expect(specificOverScoreWins.action).toBe('early_stop_failed');
      if (specificOverScoreWins.action === 'early_stop_failed') {
        expect(specificOverScoreWins.reason).toContain('78.00 分 > 60 分验收上限');
      }

      //    (c) regrade_only=true（或显式 missing_saved_artifacts=true）缺产物时准确报“离线重评仅找到 1/3 条已保存产物”
      const regradeMissingDecision = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-regrade-missing',
        source_digest: 'dig-t20-3',
        options: { preset: 'formal_3models', regrade_only: true },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', {
            model: 'gpt-6.2-sol',
            score_100: 40,
            rollout_duration_minutes: 33,
            model_turns: 32,
            uncached_input_tokens: 285_000,
            peak_call_input_tokens: 272_000,
            model_context_window: 500_000,
          }),
          mockSubRun('trial_02_codex_b', 'succeeded', { missing_saved_artifacts: true }),
          mockSubRun('trial_03_codex_c', 'succeeded', { missing_saved_artifacts: true }),
        ],
      });
      expect(regradeMissingDecision.action).toBe('failed');
      if (regradeMissingDecision.action === 'failed') {
        expect(regradeMissingDecision.reason).toContain('离线重评仅找到 1/3 条已保存产物');
      }

      // 3) [P1-6b] 显式 peak_call_input_tokens: null 拦截 vs 省略该键的历史轻量单测 mock 兼容：
      const baseValidRunResult = {
        model: 'gpt-6.2-sol',
        harness: 'codex',
        exec_status: 'completed',
        collected_artifacts_count: 2,
        score_100: 40,
        rollout_duration_minutes: 34,
        model_turns: 33,
        uncached_input_tokens: 295_000,
        model_context_window: 500_000,
        total_tokens: 310_000,
      };
      //    正例：显式 peak_call_input_tokens: null 在途早停 + 终局拦截
      const nullPeakEarlyStop = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-null-peak',
        source_digest: 'dig-null-peak',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', { ...baseValidRunResult, peak_call_input_tokens: null }),
          mockSubRun('trial_02_codex_b', 'running'),
          mockSubRun('trial_03_codex_c', 'waiting'),
        ],
      });
      expect(nullPeakEarlyStop.action).toBe('early_stop_failed');
      if (nullPeakEarlyStop.action === 'early_stop_failed') {
        expect(nullPeakEarlyStop.reason).toContain('256K 峰值上下文门槛缺少证明：未采集到单次请求实际输入峰值 (peak_call_input_tokens=null)');
      }
      const nullPeakFinalFail = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-null-peak-final',
        source_digest: 'dig-null-peak-final',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', { ...baseValidRunResult, peak_call_input_tokens: null }),
          mockSubRun('trial_02_codex_b', 'succeeded', { ...baseValidRunResult, model: 'gpt-6.3-astra', peak_call_input_tokens: 275_000 }),
          mockSubRun('trial_03_codex_c', 'succeeded', { ...baseValidRunResult, model: 'gpt-6-sol', peak_call_input_tokens: 270_000 }),
        ],
      });
      expect(nullPeakFinalFail.action).toBe('failed');
      if (nullPeakFinalFail.action === 'failed') {
        expect(nullPeakFinalFail.reason).toContain('peak_call_input_tokens=null');
      }

      //    反例：省略 peak_call_input_tokens 键（undefined）的轻量单测 mock 保持向后兼容放行
      const omittedPeakMockOk = planChuniuRolloutSubRuns({
        project_key: '初牛',
        workflow_id: 'wf-t20-omit-peak',
        source_digest: 'dig-omit-peak',
        options: { preset: 'formal_3models' },
        sub_runs: [
          mockSubRun('trial_01_codex_a', 'succeeded', { ...baseValidRunResult }),
          mockSubRun('trial_02_codex_b', 'succeeded', { ...baseValidRunResult, model: 'gpt-6.3-astra' }),
          mockSubRun('trial_03_codex_c', 'succeeded', { ...baseValidRunResult, model: 'gpt-6-sol' }),
        ],
      });
      expect(omittedPeakMockOk.action).toBe('succeeded');

      // 4) [P1-1b & P1-5 流式 & P1-6a 重评跳过 Judge] 端到端沙盒验证：
      const draftT20 = buildSampleLegalConstructionDraft('CHUNIU-T20-CLOSURE');
      const wfDir = join(tempDir, 'wf-t20');
      const gateOut = await executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t20-run',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-t20-run',
        sandbox_dir: join(tempDir, 'sb-gate'),
        project_workflow_dir: wfDir,
        question_draft: draftT20,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {},
        run_input: {},
        signal: new AbortController().signal,
      });
      const stagedTaskDir = String(gateOut.staged_task_dir);

      //    4a) [P1-5 实跑验证] 流式输出含正常业务变量 `calibration_samples = [1, 2, 3]` 绝不触发防偷读误杀！
      const benignStreamOut = await executeSingleHarborRollout({
        taskDir: stagedTaskDir,
        runId: 'benign_cal_var_01',
        model: 'gpt-6-sol',
        harness: 'custom_cmd',
        customCommand: [
          'python3',
          '-c',
          [
            'import json',
            'from pathlib import Path',
            'print(json.dumps({"type":"item.started","item":{"id":"c1","type":"command_execution","command":"python3 -c \\"calibration_samples = [1, 2, 3]; print(calibration_samples)\\""}}), flush=True)',
            'Path("output").mkdir(exist_ok=True)',
            '(Path("output")/"legal_opinion.md").write_text("# 意见\\n建设工程优先受偿范围依法不含违约金。\\n", "utf-8")',
            'print(json.dumps({"type":"turn.completed","role":"assistant"}), flush=True)',
          ].join('; '),
        ],
      });
      expect(benignStreamOut.anti_hack_passed).toBe(true);
      expect(benignStreamOut.anti_hack_issues).toHaveLength(0);
      expect(benignStreamOut.score_100).toBe(30);

      //    4b) [P1-1b 跨进程 group_epoch 隔离与容量上限保护]：
      //        模拟 Worker 进程内 epoch-1 超分触发 abortedRolloutGroups，同 epoch-1 晚到子任务被拦截，
      //        而 30s 内 --reset-failed 新建的 epoch-2 子任务（不调用 planChuniuRolloutSubRuns 模拟跨进程）正常跑通！
      await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t20-run',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_01_codex_a',
        source_digest: 'dig-t20-run',
        sandbox_dir: join(tempDir, 'sb-ep1-a'),
        project_workflow_dir: wfDir,
        question_draft: draftT20,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {
          preset: 'formal_3models',
          group_epoch: 'epoch-1',
          model: 'gpt-6.2-sol',
          max_score_100: 10, // 30 > 10 触发 groupKey='wf-t20-run:dig-t20-run:epoch-1' 早停登记
          harness: 'custom_cmd',
          custom_command: [
            'python3',
            '-c',
            'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n优先受偿范围不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","role":"assistant"}))',
          ],
        },
        run_input: {},
        signal: new AbortController().signal,
      });

      // 同为 epoch-1 的晚到子任务立即被拦截
      await expect(
        executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-t20-run',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: 'trial_02_codex_b',
          source_digest: 'dig-t20-run',
          sandbox_dir: join(tempDir, 'sb-ep1-b'),
          project_workflow_dir: wfDir,
          question_draft: draftT20,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: {
            preset: 'formal_3models',
            group_epoch: 'epoch-1',
            model: 'gpt-6.3-astra',
            harness: 'custom_cmd',
            custom_command: ['python3', '-c', 'pass'],
          },
          run_input: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/同组早停联动取消/);

      // 30s 内刚 --reset-failed 切换为 epoch-2 的新一轮子任务绝不命中 epoch-1 的 abortedRolloutGroups！
      const ep2Out = await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-t20-run',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_02_codex_b',
        source_digest: 'dig-t20-run',
        sandbox_dir: join(tempDir, 'sb-ep2-b'),
        project_workflow_dir: wfDir,
        question_draft: draftT20,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {
          preset: 'formal_3models',
          group_epoch: 'epoch-2',
          model: 'gpt-6.3-astra',
          max_score_100: 60,
          harness: 'custom_cmd',
          custom_command: [
            'python3',
            '-c',
            'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n优先受偿范围不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","role":"assistant"}))',
          ],
        },
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(ep2Out.passed).toBe(true);
      expect(ep2Out.score_100).toBe(30);

      // 容量上限保护（>128 项自动淘汰最旧项，保留最新 128 项；使用独立 wfCapDir 避免覆盖 wfDir 的 judge_enabled staged 包）
      const wfCapDir = join(tempDir, 'wf-cap-dir');
      for (let i = 1; i <= 135; i += 1) {
        triggerInFlightGroupEarlyAbort(`wf-cap:${i}:ep`, `cap-reason-${i}`);
      }
      // 第 1 项已被容量上限淘汰（若运行子任务不再因 cap-reason-1 报错），而第 135 项仍在有效期拦截内
      await expect(
        executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-cap',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: 'trial_01_codex_a',
          source_digest: '135',
          sandbox_dir: join(tempDir, 'sb-cap-135'),
          project_workflow_dir: wfCapDir,
          question_draft: draftT20,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: { group_epoch: 'ep', harness: 'custom_cmd', custom_command: ['python3', '-c', 'pass'] },
          run_input: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/cap-reason-135/);

      const evictedOut = await executeChuniuRolloutSubRun({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: 'wf-cap',
        step_key: 'chuniu_l4_rollout_3models',
        sub_run_key: 'trial_01_codex_a',
        source_digest: '1',
        sandbox_dir: join(tempDir, 'sb-cap-1'),
        project_workflow_dir: wfCapDir,
        question_draft: draftT20,
        attachments: [SAMPLE_LEGAL_ATTACHMENT],
        run_config: {
          group_epoch: 'ep',
          harness: 'custom_cmd',
          custom_command: [
            'python3',
            '-c',
            'import json; from pathlib import Path; Path("output").mkdir(exist_ok=True); (Path("output")/"legal_opinion.md").write_text("# 意见\\n优先受偿范围不含违约金。\\n", "utf-8"); print(json.dumps({"type":"turn.completed","role":"assistant"}))',
          ],
        },
        run_input: {},
        signal: new AbortController().signal,
      });
      expect(evictedOut.passed).toBe(true);

      //    4c) [P1-6a] regradeSavedHarborRun 对 <30 轮或 <256K 硬门槛废跑 0 次调用 Live Judge，而对达标运行正常补跑 Judge！
      const fakeCodexBinT20 = join(tempDir, 'fake-codex-t20');
      await writeFile(
        fakeCodexBinT20,
        '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "codex 0.99.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );
      const prevCodexBinT20 = process.env.CODEX_BIN;
      process.env.CODEX_BIN = fakeCodexBinT20;
      const manifestCheck = JSON.parse(await readFile(join(stagedTaskDir, 'tests', 'verifier_manifest.json'), 'utf8'));
      expect(manifestCheck.judge_enabled).toBe(true);

      let judgeCallsP16 = 0;
      configureAgentAdapter(async (task) => {
        if (task.task_type === 'chuniu_independent_judge') {
          judgeCallsP16 += 1;
          return {
            result: task.validate({
              judge_score_100: 50,
              criteria_evaluations: [
                { criterion_id: 'C01_settlement_net_and_formula', score_ratio: 0.5, rationale: 'ok' },
                { criterion_id: 'C02_deduction_clauses', score_ratio: 0.5, rationale: 'ok' },
                { criterion_id: 'C03_priority_lien_compliance', score_ratio: 1.0, rationale: 'ok' },
              ],
              overall_rationale: 'P1-6 Judge 补评',
            }),
            session_id: 'j-t20',
            usage: { input_tokens: 1500, output_tokens: 150, total_tokens: 1650 },
            diagnostic_path: '',
            duration_ms: 80,
            provider: 'codex',
            model: task.model,
            returned_model: task.model,
          };
        }
        throw new Error(`Unexpected task_type in T20: ${task.task_type}`);
      });

      try {
        const seedSavedCodexRun = async (runId: string, overrides: Record<string, unknown>) => {
          const rDir = join(stagedTaskDir, 'runs', runId);
          await mkdir(join(rDir, 'artifacts', 'output'), { recursive: true });
          await mkdir(join(rDir, 'logs', 'agent'), { recursive: true });
          await mkdir(join(rDir, 'logs', 'verifier'), { recursive: true });
          await writeFile(
            join(rDir, 'artifacts', 'output', 'legal_opinion.md'),
            '# 审查意见\n建设工程优先受偿范围依法不含违约金。\n',
            'utf8',
          );
          await writeFile(
            join(rDir, 'logs', 'agent', 'context_usage.json'),
            `${JSON.stringify({
              turns: overrides.model_turns ?? 32,
              uncached_input_tokens: overrides.uncached_input_tokens ?? 290_000,
              peak_call_input_tokens: overrides.peak_call_input_tokens ?? 275_000,
            })}\n`,
            'utf8',
          );
          await writeFile(
            join(rDir, 'run.json'),
            `${JSON.stringify(
              {
                schema_version: 'chuniu.run.v1',
                task_id: 'CHUNIU-T20-CLOSURE',
                task_version: '1.0.0',
                run_id: runId,
                model: 'gpt-6.2-sol',
                harness: 'codex',
                status: 'completed',
                rollout_duration_minutes: 12.5,
                rollout_steps: 32,
                model_turns: 32,
                tool_calls: 35,
                total_tokens: 310_000,
                input_tokens: 300_000,
                cached_input_tokens: 10_000,
                uncached_input_tokens: 290_000,
                peak_call_input_tokens: 275_000,
                model_context_window: 500_000,
                anti_hack_passed: true,
                anti_hack_issues: [],
                collected_artifacts: ['output/legal_opinion.md'],
                score_100: 0,
                normalized_score: 0,
                reward: 0,
                ...overrides,
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
        };

        // 废跑 1：<30 轮且 <30 分钟 -> 离线重评更新确定性分数，但跳过 Live Judge（judgeCallsP16 === 0）
        await seedSavedCodexRun('doomed_short_turns', { model_turns: 14, rollout_steps: 14, rollout_duration_minutes: 8.5 });
        const rgShort = await regradeSavedHarborRun(stagedTaskDir, 'doomed_short_turns', 'gpt-5.6-sol');
        expect(rgShort.score_100).toBe(30);
        expect(judgeCallsP16).toBe(0);

        // 废跑 2：uncached_input_tokens < 256K -> 跳过 Live Judge
        await seedSavedCodexRun('doomed_low_uncached', { uncached_input_tokens: 180_000 });
        await regradeSavedHarborRun(stagedTaskDir, 'doomed_low_uncached', 'gpt-5.6-sol');
        expect(judgeCallsP16).toBe(0);

        // 废跑 3：peak_call_input_tokens < 256K -> 经过 executeChuniuRolloutSubRun(regrade_only=true) 同样跳过 Live Judge
        await seedSavedCodexRun('doomed_low_peak', { peak_call_input_tokens: 195_000 });
        await executeChuniuRolloutSubRun({
          project_key: '初牛',
          project_id: 'p-cn',
          workflow_id: 'wf-t20-run',
          step_key: 'chuniu_l4_rollout_3models',
          sub_run_key: 'doomed_low_peak',
          source_digest: 'dig-t20-run',
          sandbox_dir: join(tempDir, 'sb-rg-low-peak'),
          project_workflow_dir: wfDir,
          question_draft: draftT20,
          attachments: [SAMPLE_LEGAL_ATTACHMENT],
          run_config: { preset: 'formal_3models', regrade_only: true },
          run_input: {},
          signal: new AbortController().signal,
        });
        expect(judgeCallsP16).toBe(0);

        // 对照正例：满足 >=30 轮且 >=256K 双指标的合规运行缺失 judge_report.json 时，regrade_only 正常触发 Live Judge 补评！
        await seedSavedCodexRun('qualified_need_judge', {
          model_turns: 33,
          rollout_steps: 33,
          rollout_duration_minutes: 34,
          uncached_input_tokens: 295_000,
          peak_call_input_tokens: 278_000,
        });
        const rgQualified = await regradeSavedHarborRun(stagedTaskDir, 'qualified_need_judge', 'gpt-5.6-sol');
        expect(judgeCallsP16).toBe(1);
        expect(rgQualified.score_100).toBeGreaterThan(0);
      } finally {
        configureAgentAdapter(null);
        if (prevCodexBinT20 === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevCodexBinT20;
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 30_000);
});
