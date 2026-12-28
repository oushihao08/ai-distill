/**
 * 测试对象：`projects/ALE专家出题/` 契约外壳、前置材料锁、0 槽门禁（`office_lint.py` 实跑 + ZIP + SHA-256 隔离）、3 槽三阶段平台仿真（异构模型防重、`blind-cache/` 自动复用、双条款标记）、单题与整批（<=5题）交付打包及生命周期一包一题注册。
 * 验证边界：使用内存注入 `AgentRunner` 替身验证多槽运行器编排与物理挂载隔离边界，使用真实 `python3` + `office_lint.py` 验证 OOXML 公式检查与 ZIP 打包；不连接真实数据库或计费外部模型。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { buildDocx } from '../../../server/document-generation/docx';
import { buildXlsx } from '../../../server/document-generation/xlsx';
import { projectStepPolicies, resolveStepProjectKey } from '../../../server/lifecycle/steps';
import { buildDeterministicMaterialDocx } from '../../../server/project-cage/deterministic-materials';
import { syncProjectCageTools } from '../../../server/project-cage/cage-tools-sync';
import { repositoryRoot } from '../../../server/paths';
import { listProjectSkills, resolveAuthoringProjectSkill, scanRuleWorkspace } from '../../../server/rule-files';
import { defaultMaterialLoadPolicy } from '../../../shared/material-load-policy';
import { buildAleExpertBatchPackage } from '../scripts/batch-package';
import {
  ALE_EXPERT_DOMAIN_CATALOG,
  ALE_EXPERT_PACKAGE_TAG,
  computePublicInputDigest,
  renderInputMaterialReadmeTxt,
  renderPlatformFieldCardMd,
  renderPublicSolverInstructionMd,
  resolveCanonicalDomainL1,
  runSubprocessCmd,
  sha256Hex,
  stripLeadingStarterDir,
  validateAleExpertPackageShell,
  type AleExpertPackageV1,
  type AleExpertRubricItem,
} from '../scripts/contracts';
import { deliverFromWorkbench, type AleExpertDeliveryInput } from '../scripts/delivery';
import { officeToolFromFrozenFiles, parseOfficeTool, trustedOfficePath } from '../scripts/office-tool';
import {
  ALE_EXPERT_OFFICE_LINT_PATH,
  maskUnredactedEmailsInAttachments,
  maskUnredactedEmailsInText,
} from '../scripts/verify-package';
import { executeAleExpertPackageGate } from './package-gate';
import {
  executeAleExpertEvalSubRun,
  planAleExpertEvalSubRuns,
  resolveAleExpertEvalPolicy,
  setAleExpertTestAgentRunner,
} from './platform-eval';
import { runAleExpertPreAuthoringLock } from './pre-authoring-lock';

const tempDirs: string[] = [];

afterEach(async () => {
  setAleExpertTestAgentRunner(undefined);
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

function make20RubricItems(scoreEach = 5): AleExpertRubricItem[] {
  return Array.from({ length: 20 }, (_, i) => {
    const id = `R${String(i + 1).padStart(2, '0')}`;
    return {
      id,
      score: scoreEach,
      target_and_points: `《债权清偿核定台账.xlsx》工作表「本息核定」第 ${i + 1} 项指标（${scoreEach}分）`,
      pass_criteria: `单元格核定数值等于 ${(i + 1) * 100}.00 元（容差 ±0.05 元）`,
      professional_rationale: '依据《民法典》第561条清偿抵充规则计算得出',
      source_location: '输入材料：`附件1.docx`第2节；参考结果：`output/债权清偿核定台账.xlsx`工作表「本息核定」',
      numeric_and_tolerance: `标准值 ${(i + 1) * 100}.00 元，允许绝对容差 ±0.05 元`,
      acceptable_alternatives: '以万元列示且数值折算一致同等达标',
      failure_candidates: '直接扣减本金未先冲抵费用，判 0 分',
    };
  });
}

async function buildSampleDraftAndAttachment(taskId = 'ALE-EXP-LEG03-T01', l2Code = 'LEG-03') {
  const matText = '工业设备购销合同正文：甲方宏远环保科技，乙方盛达制造，合同总价 500,000.00 元。';
  const inputDocxBytes = await buildDeterministicMaterialDocx({ text: matText }, 'empty');
  const inputSha = sha256Hex(inputDocxBytes);

  const refXlsxBytes = buildXlsx([
    {
      name: '本息核定',
      columns: ['项目', '本金_元', '利息_元', '合计_元'],
      rows: [
        {
          项目: '第一期设备款',
          本金_元: 1000,
          利息_元: 250,
          合计_元: { formula: 'B2+C2', cached_value: 1250 },
        },
      ],
    },
  ]);
  const refDocxBytes = await buildDocx('# 法律审查意见书\n\n经核查合同及回单，核定本息合计 1,250.00 元。', {
    style: 'legal',
  });

  const rubricItems = make20RubricItems(5);
  const pkg: AleExpertPackageV1 = {
    schema_version: 'ale_expert_v1',
    task_id: taskId,
    domain_l1: '法律',
    domain_l2_code: l2Code,
    domain_l2_name: ALE_EXPERT_DOMAIN_CATALOG['法律']![l2Code]!,
    software_version: 'LibreOffice 24.8、Python 3.12',
    software_license: '免费/开源',
    os: 'Linux',
    task_name: '设备买卖欠款抵充与诉请核定',
    estimated_duration: '有5年经验的商事律师完成约3.5小时',
    task_overview: '作为主办律师核查设备购销合同欠款与分期回款抵充情况，出具核定台账与审查意见书。',
    detailed_requirements:
      '请在 `output/` 下生成 `output/债权清偿核定台账.xlsx` 与 `output/法律审查意见书.docx`，金额保留两位小数。',
    hidden_difficulties: [
      '补充协议调整违约金起算宽限期',
      '未签章对账单草稿需予剔除',
    ],
    input_material_manifest: [
      {
        index: 1,
        filename: '附件1.docx',
        sha256: inputSha,
        content_summary: '记载双方签署的设备购销合同主体条款与付款节点。',
        business_usage: '用于核实基础交易价款与违约责任约定。',
        source_and_redaction_note: '源自真实商事案卷，已完成全卷一致性化名脱敏。',
      },
    ],
    starter_project_files: [],
    reference_files: [
      {
        path: 'output/债权清偿核定台账.xlsx',
        sha256: sha256Hex(refXlsxBytes),
        content_base64: Buffer.from(refXlsxBytes).toString('base64'),
      },
      {
        path: 'output/法律审查意见书.docx',
        sha256: sha256Hex(refDocxBytes),
        content_base64: Buffer.from(refDocxBytes).toString('base64'),
      },
    ],
    rubric_items: rubricItems,
  };

  const draft = {
    task_name: pkg.task_name,
    task_type: `${pkg.domain_l1} / ${pkg.domain_l2_code} ${pkg.domain_l2_name}`,
    header: {
      industry_l1: pkg.domain_l1,
      industry_l2: pkg.domain_l2_name,
      task_form: 'single_round',
      occupation_l1: '法律专业人员',
      occupation_l2: '执业律师',
    },
    question: `## 任务说明\n${pkg.task_overview}\n\n## 具体要求\n${pkg.detailed_requirements}`,
    attachment_ids: ['00000000-0000-4000-8000-000000000011'],
    rubric: rubricItems.map((it) => ({
      id: it.id,
      max_score: it.score,
      criterion: `${it.target_and_points}：${it.pass_criteria}`,
    })),
    reference_answer: '核定本息合计 1,250.00 元。',
    answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
    answer_approach: `推导说明\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(pkg, null, 2)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
  };

  const attachments = [
    {
      id: '00000000-0000-4000-8000-000000000011',
      sha256: sha256Hex(matText),
      name: '材料-001.md',
      text: matText,
      material_mode: 'redacted' as const,
    },
  ];

  return { pkg, draft, attachments, inputDocxBytes, refXlsxBytes };
}

describe('ALE专家出题 契约、生命周期隔离与 0 槽硬门禁', () => {
  test('15x88 官方目录完整（共 15 个一级领域、88 个二级方向）且生命周期与 ALE 严格隔离', () => {
    const l1Keys = Object.keys(ALE_EXPERT_DOMAIN_CATALOG);
    expect(l1Keys).toHaveLength(15);
    const totalL2 = l1Keys.reduce((acc, k) => acc + Object.keys(ALE_EXPERT_DOMAIN_CATALOG[k]!).length, 0);
    expect(totalL2).toBe(88);

    expect(resolveStepProjectKey({ parent_name: 'ALE专家出题', project_name: 'ALE专家出题 - 第一期' })).toBe(
      'ALE专家出题',
    );
    expect(
      resolveStepProjectKey({ parent_name: 'ALE专家出题-B组对照', project_name: 'ALE专家出题-B组对照 - 第一期' }),
    ).toBe('ALE专家出题');
    expect(resolveStepProjectKey({ parent_name: 'ALE', project_name: 'ALE - 第一期' })).toBe('ALE');
    expect(projectStepPolicies.materialQuestion.execute('ALE专家出题', { active: true })).toContain('只能对应一道题');
    expect(projectStepPolicies.materialQuestion.execute('ALE专家出题', { active: false })).toBeNull();
    expect(projectStepPolicies.archiveDownload.execute('ALE专家出题', undefined as any)).toBe(true);
    expect(defaultMaterialLoadPolicy('ALE专家出题')).toEqual({
      require_prepared: false,
      allow_bundle: false,
      min_estimated_pages: null,
    });
  });

  test('validateAleExpertPackageShell 与 computePublicInputDigest 覆盖官方目录精确名、分值校验与完整盲测输入摘要', async () => {
    const { pkg } = await buildSampleDraftAndAttachment();
    expect(validateAleExpertPackageShell(pkg).passed).toBe(true);
    expect(resolveCanonicalDomainL1('芯片（半导体/IC）')).toBe('芯片');
    expect(resolveCanonicalDomainL1('法律（Legal）')).toBe('法律');
    expect(stripLeadingStarterDir('原始项目文件/历史LPR牌价表.xlsx')).toBe('历史LPR牌价表.xlsx');
    expect(stripLeadingStarterDir('output/历史LPR牌价表.xlsx')).toBe('历史LPR牌价表.xlsx');
    expect(ALE_EXPERT_DOMAIN_CATALOG['法律']!['LEG-01']).toBe('诉讼支持与电子取证');
    expect(ALE_EXPERT_DOMAIN_CATALOG['Life']!['LIFE-03']).toBe('制剂与制药工艺（CMC）');

    const wrongL2Name = { ...pkg, domain_l2_code: 'LEG-01', domain_l2_name: '诉讼支持与电子取证（eDiscovery）' };
    const rWrongName = validateAleExpertPackageShell(wrongL2Name);
    expect(rWrongName.passed).toBe(false);
    expect(rWrongName.issues.some((x) => x.includes('诉讼支持与电子取证'))).toBe(true);

    const tooFew = { ...pkg, rubric_items: pkg.rubric_items.slice(0, 19) };
    const rFew = validateAleExpertPackageShell(tooFew);
    expect(rFew.passed).toBe(false);
    expect(rFew.issues.some((x) => x.includes('20 项'))).toBe(true);

    const wrongSum = {
      ...pkg,
      rubric_items: pkg.rubric_items.map((it, idx) => (idx === 0 ? { ...it, score: 4 } : it)),
    };
    const rSum = validateAleExpertPackageShell(wrongSum);
    expect(rSum.passed).toBe(false);
    expect(rSum.issues.some((x) => x.includes('99 分'))).toBe(true);

    const badL2 = { ...pkg, domain_l2_code: 'FIN-01' };
    expect(validateAleExpertPackageShell(badL2).passed).toBe(false);

    // 验证公开输入摘要对 task_name 与《输入材料说明.txt》任一变动均敏感
    const baseDigest = computePublicInputDigest({
      publicInstructionText: renderPublicSolverInstructionMd(pkg),
      inputReadmeText: renderInputMaterialReadmeTxt(pkg.input_material_manifest),
      inputFiles: [{ name: '附件1.docx', sha256: pkg.input_material_manifest[0]!.sha256! }],
      starterFiles: [],
    });
    const renamedPkg = { ...pkg, task_name: '设备买卖欠款抵充与诉请核定（修订版）' };
    const renamedDigest = computePublicInputDigest({
      publicInstructionText: renderPublicSolverInstructionMd(renamedPkg),
      inputReadmeText: renderInputMaterialReadmeTxt(renamedPkg.input_material_manifest),
      inputFiles: [{ name: '附件1.docx', sha256: pkg.input_material_manifest[0]!.sha256! }],
      starterFiles: [],
    });
    expect(renamedDigest).not.toBe(baseDigest);

    const editedReadmeManifest = [
      { ...pkg.input_material_manifest[0]!, business_usage: '用于核实基础交易价款、补充协议宽限期及违约责任约定。' },
    ];
    const editedReadmeDigest = computePublicInputDigest({
      publicInstructionText: renderPublicSolverInstructionMd(pkg),
      inputReadmeText: renderInputMaterialReadmeTxt(editedReadmeManifest),
      inputFiles: [{ name: '附件1.docx', sha256: pkg.input_material_manifest[0]!.sha256! }],
      starterFiles: [],
    });
    expect(editedReadmeDigest).not.toBe(baseDigest);
  });

  test('pre-authoring-lock 与 ale_expert_package_gate 通过真实 office_lint.py、ZIP 自检并在失败时清理 staged/', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-exp-gate-'));
    tempDirs.push(tmp);
    const { pkg, draft, attachments, inputDocxBytes } = await buildSampleDraftAndAttachment();

    const gateOut = await runAleExpertPreAuthoringLock({
      workflow_id: '00000000-0000-4000-8000-000000000001',
      project_id: '00000000-0000-4000-8000-000000000002',
      title: '测试题',
      materials: [{ id: attachments[0]!.id, sha256: attachments[0]!.sha256, text: attachments[0]!.text }],
    });
    expect(Array.isArray((gateOut.frozen_metadata as any).locked_input_materials)).toBe(true);

    const wfDir = join(tmp, 'wf-01');
    const res = await executeAleExpertPackageGate({
      workflow_id: '00000000-0000-4000-8000-000000000001',
      project_id: '00000000-0000-4000-8000-000000000002',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_package_gate',
      sub_run_key: 'default',
      source_digest: 'digest-v1',
      project_workflow_dir: wfDir,
      question_draft: draft,
      attachments,
    });
    expect(res.passed).toBe(true);
    const stagedTaskDir = String(res.staged_task_dir);
    expect(existsSync(join(stagedTaskDir, '如何验证成功.md'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, '评分细则核对表.xlsx'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, '平台填报字段卡.md'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, '输入材料', '输入材料说明.txt'))).toBe(true);
    expect(existsSync(join(stagedTaskDir, '输入材料.zip'))).toBe(true);
    expect(existsSync(join(wfDir, 'staged', '.source-digest.json'))).toBe(true);

    // 构造输入与参考结果二进制重合，验证报错并清空 staged/
    const leakedPkg: AleExpertPackageV1 = {
      ...pkg,
      reference_files: [
        ...pkg.reference_files,
        {
          path: 'output/照抄输入.docx',
          sha256: sha256Hex(inputDocxBytes),
          content_base64: Buffer.from(inputDocxBytes).toString('base64'),
        },
      ],
    };
    const leakedDraft = {
      ...draft,
      answer_approach: `<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(leakedPkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    };
    await expect(
      executeAleExpertPackageGate({
        workflow_id: '00000000-0000-4000-8000-000000000001',
        project_id: '00000000-0000-4000-8000-000000000002',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_package_gate',
        sub_run_key: 'default',
        source_digest: 'digest-v2',
        project_workflow_dir: wfDir,
        question_draft: leakedDraft,
        attachments,
      }),
    ).rejects.toThrow('严禁直接照搬输入材料');
    expect(existsSync(join(wfDir, 'staged'))).toBe(false);

    // 构造无公式硬编码 .xlsx，验证 office_lint 硬性拦截
    const hardcodedXlsxBytes = buildXlsx([
      {
        name: '纯手填表',
        columns: ['项目', '合计_元'],
        rows: [{ 项目: '第一期', 合计_元: 1250 }],
      },
    ]);
    const noFormulaPkg: AleExpertPackageV1 = {
      ...pkg,
      reference_files: [
        {
          path: 'output/债权清偿核定台账.xlsx',
          sha256: sha256Hex(hardcodedXlsxBytes),
          content_base64: Buffer.from(hardcodedXlsxBytes).toString('base64'),
        },
      ],
    };
    const noFormulaDraft = {
      ...draft,
      answer_approach: `<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(noFormulaPkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    };
    await expect(
      executeAleExpertPackageGate({
        workflow_id: '00000000-0000-4000-8000-000000000001',
        project_id: '00000000-0000-4000-8000-000000000002',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_package_gate',
        sub_run_key: 'default',
        source_digest: 'digest-v3',
        project_workflow_dir: wfDir,
        question_draft: noFormulaDraft,
        attachments,
      }),
    ).rejects.toThrow('公式');

    // 构造顶层 rubric 总分仍为 100 但第 1、2 项分值与 rubric_items 错位，验证逐条分值校验
    const skewedTopRubricDraft = {
      ...draft,
      rubric: draft.rubric.map((r, idx) =>
        idx === 0 ? { ...r, max_score: 6 } : idx === 1 ? { ...r, max_score: 4 } : r,
      ),
    };
    await expect(
      executeAleExpertPackageGate({
        workflow_id: '00000000-0000-4000-8000-000000000001',
        project_id: '00000000-0000-4000-8000-000000000002',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_package_gate',
        sub_run_key: 'default',
        source_digest: 'digest-v4',
        project_workflow_dir: wfDir,
        question_draft: skewedTopRubricDraft,
        attachments,
      }),
    ).rejects.toThrow('max_score');
  });
});

describe('ALE专家出题 3 槽平台仿真、blind-cache 复用与单题/整批交付打包', () => {
  test('强制异构盲测模型、物理隔离盲测挂载、自动命中 blind-cache 并完成单题与整批打包', async () => {
    expect(() =>
      resolveAleExpertEvalPolicy({ model_1: 'gpt-6-astra', model_2: 'gpt-6-astra' }),
    ).toThrow('异构模型');
    expect(
      resolveAleExpertEvalPolicy({
        slots: [{ sub_run_key: 'only_blind', role: 'stage2_blind_eval', model: 'gpt-6-astra' }],
      }).enable_stage1_review,
    ).toBe(false);
    expect(() =>
      resolveAleExpertEvalPolicy({
        slots: [{ sub_run_key: 'only_stage1', role: 'stage1_review', model: 'gpt-5.6-sol' }],
      }),
    ).toThrow('阶段二盲测槽位');

    // 默认 formal_platform_3slots / pilot_platform_2slots 关闭红黄牌，直接单波入队盲测
    const defaultFormalDirect = resolveAleExpertEvalPolicy({ preset: 'formal_platform_3slots' });
    expect(defaultFormalDirect.enable_stage1_review).toBe(false);
    expect(defaultFormalDirect.slots.map((s) => s.role)).toEqual(['stage2_blind_eval', 'stage2_blind_eval']);
    const directFormalPlan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-direct',
      sub_runs: [],
      options: { preset: 'formal_platform_3slots' },
    });
    expect(directFormalPlan.action).toBe('enqueue');
    if (directFormalPlan.action !== 'enqueue') throw new Error('expected direct blind enqueue');
    expect(directFormalPlan.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
      'stage2_blind_model_1',
      'stage2_blind_model_2',
    ]);
    const directPass = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-direct',
      options: { preset: 'formal_platform_3slots' },
      sub_runs: [
        {
          id: 'b1',
          sub_run_key: 'stage2_blind_model_1',
          status: 'succeeded',
          config: directFormalPlan.next_sub_runs[0]!.config,
          result: { role: 'stage2_blind_eval', solver_model: 'gemini-4-neon', score_100: 42, exec_status: 'completed', collected_artifacts_count: 1 },
        },
        {
          id: 'b2',
          sub_run_key: 'stage2_blind_model_2',
          status: 'succeeded',
          config: directFormalPlan.next_sub_runs[1]!.config,
          result: { role: 'stage2_blind_eval', solver_model: 'gemini-4-hydrogen', score_100: 38, exec_status: 'completed', collected_artifacts_count: 1 },
        },
      ],
    });
    expect(directPass.action).toBe('succeeded');
    expect((directPass.summary as any).stage1_review_enabled).toBe(false);
    expect((directPass.summary as any).stage1_verdict).toBe('Skipped');
    expect((directPass.summary as any).reference_score_100).toBeNull();
    expect((directPass.summary as any).platform_settleable).toBe(true);

    const tmp = await mkdtemp(join(tmpdir(), 'ale-exp-eval-'));
    tempDirs.push(tmp);
    const v2Tool = await trustedOfficePath('v2');
    const frozen = [{ path: 'skill/assets/office_lint_v2.py', sha256: sha256Hex(await readFile(v2Tool)) }];
    expect(officeToolFromFrozenFiles(frozen)).toBe('v2');
    expect(officeToolFromFrozenFiles([])).toBe('v1');
    expect(() => officeToolFromFrozenFiles([{ ...frozen[0]!, sha256: 'untrusted' }])).toThrow('SHA-256');
    expect(() => parseOfficeTool('../other.py')).toThrow();
    const wfDir = join(tmp, 'wf-eval');
    const { pkg, draft, attachments, refXlsxBytes } = await buildSampleDraftAndAttachment('ALE-EXP-LEG03-001', 'LEG-03');

    await executeAleExpertPackageGate({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_package_gate',
      sub_run_key: 'default',
      source_digest: 'digest-eval-1',
      project_workflow_dir: wfDir,
      authoring_skill_files: frozen,
      question_draft: draft,
      attachments,
    });

    const initialPlan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: [],
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true },
    });
    expect(initialPlan.action).toBe('enqueue');
    if (initialPlan.action !== 'enqueue') throw new Error('expected enqueue');
    expect(initialPlan.next_sub_runs).toHaveLength(1);
    expect(initialPlan.next_sub_runs[0]!.sub_run_key).toBe('stage1_review');

    let blindSolverInvocations = 0;
    let stage1PromptObserved = '';
    const stage1Targets: string[] = [];
    const blindMountedEntries: string[] = [];
    const stage2GraderTargets: string[] = [];

    setAleExpertTestAgentRunner((async (task: any) => {
      if (['ale_expert_stage1_review', 'ale_expert_stage2_grade'].includes(task.task_type)) {
        expect(task.mounts.find((m: { target: string }) => m.target === 'office_lint.py')?.source).toBe(v2Tool);
      }
      if (task.task_type === 'ale_expert_stage1_review') {
        stage1PromptObserved = String(task.prompt || '');
        for (const m of task.mounts ?? []) {
          stage1Targets.push(String(m.target || ''));
        }
        return {
          result: {
            deep_review: {
              verdict: 'Accept',
              red_card_hits: [],
              yellow_card_hits: [],
              defect_details: [],
            },
            reference_items: pkg.rubric_items.map((r) => ({
              id: r.id,
              passed: true,
              evidence: '参考结果实测完全匹配',
            })),
          },
          session_id: 's1',
          usage: {},
          diagnostic_path: '',
          duration_ms: 50,
          provider: 'codex',
          model: task.model,
        };
      }
      if (task.task_type === 'ale_expert_blind_rollout') {
        blindSolverInvocations += 1;
        const wsEntries = await readdir(task.working_directory);
        blindMountedEntries.push(...wsEntries);
        await writeFile(join(task.output_directory, '债权清偿核定台账.xlsx'), refXlsxBytes);
        await writeFile(join(task.working_directory, 'calc.py'), 'print(1)\n');
        await writeFile(join(task.working_directory, '清洗中间底表.csv'), 'col1,col2\n1,2\n');
        return {
          result: {
            output_dir: task.output_directory,
            last_message: 'done',
            files: [{ path: '债权清偿核定台账.xlsx', size_bytes: refXlsxBytes.byteLength, sha256: sha256Hex(refXlsxBytes) }],
          },
          session_id: 'blind',
          usage: {},
          diagnostic_path: '',
          duration_ms: 120,
          provider: 'codex',
          model: task.model,
          telemetry: {
            termination_status: 'completed',
            exit_code: 0,
            timed_out: false,
            model_turns: 8,
            tool_calls: 6,
            input_tokens: 12000,
            cached_input_tokens: 4000,
            uncached_input_tokens: 8000,
            output_tokens: 1500,
            reasoning_output_tokens: 500,
            total_tokens: 13500,
            model_context_window: 272000,
            effective_compaction_window: null,
            peak_call_input_tokens: 9000,
            resume_count: 0,
          },
        };
      }
      if (task.task_type === 'ale_expert_stage2_grade') {
        for (const m of task.mounts ?? []) {
          stage2GraderTargets.push(String(m.target || ''));
        }
        const passCount = String(task.directory || '').includes('stage2_blind_model_1') ? 8 : 10;
        return {
          result: {
            items: pkg.rubric_items.map((r, idx) => ({
              id: r.id,
              passed: idx < passCount,
              observed: idx < passCount ? '匹配' : '漏算抵充项',
              rationale: idx < passCount ? '达标' : '未达标',
            })),
          },
          session_id: 'grade',
          usage: {},
          diagnostic_path: '',
          duration_ms: 40,
          provider: 'codex',
          model: task.model,
        };
      }
      throw new Error(`unexpected task_type: ${task.task_type}`);
    }) as any);

    const recordedRuns: any[] = [];
    for (const spec of initialPlan.next_sub_runs) {
      const out = await executeAleExpertEvalSubRun({
        workflow_id: '00000000-0000-4000-8000-000000000010',
        project_id: '00000000-0000-4000-8000-000000000020',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_platform_eval',
        sub_run_key: spec.sub_run_key,
        source_digest: 'digest-eval-1',
        project_workflow_dir: wfDir,
        authoring_skill_files: frozen,
        question_draft: { ...draft, question_version: 'qv1' },
        attachments,
        run_config: spec.config,
      });
      recordedRuns.push({
        id: spec.sub_run_key,
        sub_run_key: spec.sub_run_key,
        status: 'succeeded',
        config: spec.config,
        result: out,
      });
    }

    // 阶段一命中黄牌或参考未满分时必须立即阻断失败，绝不入队阶段二盲测
    const blockedByStage1 = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: [
        {
          ...recordedRuns[0]!,
          result: {
            ...recordedRuns[0]!.result,
            stage1_passed: false,
            deep_review_verdict: 'Revise',
            yellow_card_hits: ['公开题面出现程序员沙盒词汇'],
          },
        },
      ],
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true },
    });
    expect(blockedByStage1.action).toBe('failed');
    expect((blockedByStage1.summary as any).stage2_skipped_due_to_stage1).toBe(true);
    expect(blindSolverInvocations).toBe(0);

    // 阶段一 Accept 0红0黄100分 后，第二波单波入队 2 槽异构盲测
    const wave2Plan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: recordedRuns,
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true },
    });
    expect(wave2Plan.action).toBe('enqueue');
    if (wave2Plan.action !== 'enqueue') throw new Error('expected wave2 enqueue');
    expect(wave2Plan.next_sub_runs).toHaveLength(2);

    for (const spec of wave2Plan.next_sub_runs) {
      const out = await executeAleExpertEvalSubRun({
        workflow_id: '00000000-0000-4000-8000-000000000010',
        project_id: '00000000-0000-4000-8000-000000000020',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_platform_eval',
        sub_run_key: spec.sub_run_key,
        source_digest: 'digest-eval-1',
        project_workflow_dir: wfDir,
        authoring_skill_files: frozen,
        question_draft: { ...draft, question_version: 'qv1' },
        attachments,
        run_config: spec.config,
      });
      recordedRuns.push({
        id: spec.sub_run_key,
        sub_run_key: spec.sub_run_key,
        status: 'succeeded',
        config: spec.config,
        result: out,
      });
    }

    expect(stage1PromptObserved).toContain('法律垂类专项：真人律师质检仿真度');
    expect(stage1PromptObserved).toContain('对抗性反例自构压测');
    expect(stage1PromptObserved).toContain('签约时序、条款闸门与证据时点');

    // 默认单模独立于显式双模，且默认关闭阶段一红黄牌直接盲答。
    const pilot = resolveAleExpertEvalPolicy();
    expect(pilot.preset).toBe('pilot_platform_2slots');
    expect(pilot.enable_stage1_review).toBe(false);
    expect(pilot.slots.map(s => s.role)).toEqual(['stage2_blind_eval']);
    const binding = { project_key: 'ALE专家出题', workflow_id: 'pilot', source_digest: 'pilot-source' };
    const initialDirect = planAleExpertEvalSubRuns({ ...binding, sub_runs: [] });
    if (initialDirect.action !== 'enqueue') throw new Error('expected direct pilot blind answer');
    expect(initialDirect.next_sub_runs).toHaveLength(1);
    expect(initialDirect.next_sub_runs[0]!.config).toMatchObject({
      provider: 'codex', model: 'gpt-6.1-sol', reasoning_effort: 'medium', enable_stage1_review: false,
    });
    // 显式开启红黄牌时，Worker 取深审 config 重新规划不得将 high 传给默认盲答。
    const pilotWithS1 = resolveAleExpertEvalPolicy({ enable_stage1_review: true });
    expect(pilotWithS1.slots.map(s => s.role)).toEqual(['stage1_review', 'stage2_blind_eval']);
    const initial = planAleExpertEvalSubRuns({ ...binding, options: { enable_stage1_review: true }, sub_runs: [] });
    if (initial.action !== 'enqueue') throw new Error('expected pilot review');
    const reviewConfig = initial.next_sub_runs[0]!.config!;
    expect(reviewConfig.reasoning_effort).toBe('high');
    const blind = planAleExpertEvalSubRuns({
      ...binding, options: reviewConfig, sub_runs: [{ ...recordedRuns[0]!, config: reviewConfig }],
    });
    if (blind.action !== 'enqueue') throw new Error('expected pilot blind answer');
    expect(blind.next_sub_runs).toHaveLength(1);
    expect(blind.next_sub_runs[0]!.config).toMatchObject({
      provider: 'codex', model: 'gpt-6.1-sol', reasoning_effort: 'medium',
    });
    expect(resolveAleExpertEvalPolicy({ preset: 'pilot_platform_2slots', model_1: 'gpt-6-sol', reasoning_effort: 'high' }).slots[0])
      .toMatchObject({ model: 'gpt-6-sol', reasoning_effort: 'high' });
    const formal = resolveAleExpertEvalPolicy({ preset: 'formal_platform_3slots' });
    expect(resolveAleExpertEvalPolicy().max_mean_score).toBe(80);
    expect(resolveAleExpertEvalPolicy().reviewer_model).toBe('gemini-4-neon');
    expect(resolveAleExpertEvalPolicy().grader_model).toBe('gemini-4-neon');
    expect(formal.slots.find((s) => s.sub_run_key === 'stage2_blind_model_1')).toMatchObject({
      provider: 'agy',
      model: 'gemini-4-neon',
      reasoning_effort: 'high',
    });
    expect(formal.slots.find((s) => s.sub_run_key === 'stage2_blind_model_2')).toMatchObject({
      provider: 'agy',
      model: 'gemini-4-hydrogen',
      reasoning_effort: 'high',
    });
    expect(stage1Targets).toContain('输入材料.zip');
    expect(stage1Targets).toContain('评分细则核对表.xlsx');
    expect(blindMountedEntries).not.toContain('参考结果');
    expect(blindMountedEntries).not.toContain('如何验证成功.md');
    expect(blindMountedEntries).not.toContain('平台填报字段卡.md');
    expect(stage2GraderTargets).not.toContain('参考结果');
    expect(stage2GraderTargets).toContain('如何验证成功.md');
    expect(blindMountedEntries).not.toContain('office_lint.py');
    expect(recordedRuns.map(r => r.result.office_tool_version)).toEqual(['v2', 'v2', 'v2']);
    expect(blindSolverInvocations).toBe(2);

    const blindRun1Arts = recordedRuns[1]!.result.collected_artifacts as string[];
    expect(blindRun1Arts).toContain('债权清偿核定台账.xlsx');
    expect(blindRun1Arts).toContain('_workspace_extra/清洗中间底表.csv');
    expect(blindRun1Arts.some((p: string) => p.endsWith('calc.py'))).toBe(false);

    const finalDecision = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: recordedRuns,
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true },
    });
    expect(finalDecision.action).toBe('succeeded');
    expect((finalDecision.summary as any).stage1_verdict).toBe('Accept');
    expect((finalDecision.summary as any).reference_score_100).toBe(100);
    expect((finalDecision.summary as any).platform_settleable).toBe(true);
    expect((finalDecision.summary as any).section_2_6_manual_review_flag).toBe(true);
    expect((finalDecision.summary as any).section_4_1_manual_review_flag).toBe(true);

    // 验证当均分高于本地安全上限（如 65 >= 60）但低于官方 80 线时，platform_settleable 仍为 true 且返修诊断精确为 too_easy_tighten
    const highMeanRuns = recordedRuns.map((r) =>
      r.sub_run_key === 'stage2_blind_model_1'
        ? { ...r, result: { ...r.result, score_100: 60 } }
        : r.sub_run_key === 'stage2_blind_model_2'
          ? { ...r, result: { ...r.result, score_100: 70 } }
          : r,
    );
    const tooEasyDecision = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: highMeanRuns,
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true, max_mean_score: 50 },
    });
    expect(tooEasyDecision.action).toBe('failed');
    if (tooEasyDecision.action === 'failed') {
      expect((tooEasyDecision.summary as any).platform_settleable).toBe(true);
      expect(tooEasyDecision.repair_evaluation?.verdict).toBe('too_easy_tighten');
    }

    // 验证 audit_consensus_zero: true 在 Stage-2 基础达标后入队 Stage-2.5 共同 0 分合规仲裁并支持通过/阻断
    const wave25Plan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: recordedRuns,
      options: {
        preset: 'formal_platform_3slots',
        enable_stage1_review: true,
        audit_consensus_zero: true,
        buyer_checklist: ['检查2023民诉法第216条'],
      },
    });
    expect(wave25Plan.action).toBe('enqueue');
    if (wave25Plan.action !== 'enqueue') throw new Error('expected wave 2.5 enqueue');
    expect(wave25Plan.next_sub_runs).toHaveLength(1);
    expect(wave25Plan.next_sub_runs[0]!.sub_run_key).toBe('stage2_5_consensus_zero_review');
    expect((wave25Plan.next_sub_runs[0]!.config as any).buyer_checklist).toEqual(['检查2023民诉法第216条']);

    const s25Out = await executeAleExpertEvalSubRun({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_platform_eval',
      sub_run_key: wave25Plan.next_sub_runs[0]!.sub_run_key,
      source_digest: 'digest-eval-1',
      project_workflow_dir: wfDir,
      authoring_skill_files: frozen,
      question_draft: { ...draft, question_version: 'qv1' },
      attachments,
      run_config: wave25Plan.next_sub_runs[0]!.config,
    });
    expect(s25Out.role).toBe('stage2_5_consensus_zero_review');
    expect(Number(s25Out.consensus_zero_count)).toBeGreaterThanOrEqual(0);

    const s25PassDecision = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: [
        ...recordedRuns,
        {
          id: 'stage2_5_consensus_zero_review',
          sub_run_key: 'stage2_5_consensus_zero_review',
          status: 'succeeded',
          config: wave25Plan.next_sub_runs[0]!.config,
          result: s25Out,
        },
      ],
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true, audit_consensus_zero: true },
    });
    expect(s25PassDecision.action).toBe('succeeded');
    expect((s25PassDecision.summary as any).stage2_5_verdict).toBe('Accept');

    const s25FailDecision = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000010',
      project_id: '00000000-0000-4000-8000-000000000020',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-eval-1',
      sub_runs: [
        ...recordedRuns,
        {
          id: 'stage2_5_consensus_zero_review',
          sub_run_key: 'stage2_5_consensus_zero_review',
          status: 'succeeded',
          config: wave25Plan.next_sub_runs[0]!.config,
          result: {
            ...s25Out,
            deep_review_verdict: 'Revise',
            yellow_card_hits: ['共同0分项存在06未约定暗桩'],
            defect_details: ['合规高于压分'],
          },
        },
      ],
      options: { preset: 'formal_platform_3slots', enable_stage1_review: true, audit_consensus_zero: true },
    });
    expect(s25FailDecision.action).toBe('failed');
    if (s25FailDecision.action === 'failed') {
      expect(s25FailDecision.reason).toContain('阶段 2.5');
      expect((s25FailDecision.summary as any).platform_settleable).toBe(false);
    }

    const feedback = finalDecision.summary?.author_feedback as any;
    expect(feedback.question_version).toBe('qv1');
    expect(feedback.source_digest).toBe('digest-eval-1');
    expect(feedback.blind_score_summary.runs.map((slot: any) => slot.score_100)).toEqual(recordedRuns.slice(1).map(r => r.result.score_100));
    expect(feedback.both_passed_criteria[0]).toMatchObject({
      criterion_id: 'R01', target: pkg.rubric_items[0]!.target_and_points,
      evidence: [{ sub_run_key: 'stage2_blind_model_1', observed: '匹配', rationale: '达标' },
                 { sub_run_key: 'stage2_blind_model_2', observed: '匹配', rationale: '达标' }],
    });
    expect(feedback.reference_review.score_100).toBe(100);
    // 验证修改评分细则但公开题面与输入材料未变时，3 槽重跑中两路盲测均自动命中 blind-cache（0 次新增盲测调用）
    for (const spec of [...initialPlan.next_sub_runs, ...wave2Plan.next_sub_runs]) {
      const cachedOut = await executeAleExpertEvalSubRun({
        workflow_id: '00000000-0000-4000-8000-000000000010',
        project_id: '00000000-0000-4000-8000-000000000020',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_platform_eval',
        sub_run_key: spec.sub_run_key,
        source_digest: 'digest-eval-2-rubric-tuned',
        project_workflow_dir: wfDir,
        authoring_skill_files: frozen,
        question_draft: draft,
        attachments,
        run_config: spec.config,
      });
      if (spec.config.role === 'stage2_blind_eval') {
        expect(cachedOut.cache_hit).toBe(true);
      }
    }
    expect(blindSolverInvocations).toBe(2);

    // 注入历史遗留的旧子运行目录，验证 verified_sub_run_keys 白名单严格过滤串分
    const stagedTaskDirPath = join(wfDir, 'staged', 'tasks', pkg.task_id);
    const staleDir = join(stagedTaskDirPath, 'runs', 'stale_pilot_run');
    await mkdir(staleDir, { recursive: true });
    await writeFile(
      join(staleDir, 'run.json'),
      JSON.stringify({ role: 'stage2_blind_eval', solver_model: 'old-model', score_100: 95 }),
    );

    // 验证第 8 步单题归档与整批（<=5 题）打包
    const deliveryOut1 = join(tmp, 'delivery-q1');
    const deliveryInput: AleExpertDeliveryInput = {
      version: 1,
      project_id: '00000000-0000-4000-8000-000000000020',
      workflow_id: '00000000-0000-4000-8000-000000000010',
      title: pkg.task_name,
      source_digest: 'digest-eval-1',
      delivery_digest: 'dd1',
      office_tool_version: 'v2',
      question_version: 'qv1',
      rubric_version: 'rv1',
      question: draft as any,
      acceptance: {},
      attachments,
      ale_expert_staged: {
        task_id: pkg.task_id,
        staged_task_dir: stagedTaskDirPath,
        has_runs: true,
        verified_sub_run_keys: ['stage1_review', 'stage2_blind_model_1', 'stage2_blind_model_2'],
      },
    };
    const dRes1 = await deliverFromWorkbench(deliveryInput, deliveryOut1);
    await expect(deliverFromWorkbench(
      { ...deliveryInput, office_tool_version: 'v1' }, join(tmp, 'mismatched-staged-office-version'),
    )).rejects.toThrow('Office 版本不符');
    const firstGrade = join(stagedTaskDirPath, 'runs', 'stage2_blind_model_1', 'grade_report.json');
    const originalGradeBytes = await readFile(firstGrade);
    const wrongGrade = JSON.parse(originalGradeBytes.toString('utf8'));
    delete wrongGrade.office_tool_version;
    await writeFile(firstGrade, JSON.stringify(wrongGrade));
    await expect(deliverFromWorkbench(deliveryInput, join(tmp, 'mismatched-grade-office-version')))
      .rejects.toThrow('归档评测回执未绑定 v2');
    await writeFile(firstGrade, originalGradeBytes);
    expect(existsSync(join(deliveryOut1, 'delivery-package.json'))).toBe(true);
    expect(existsSync(dRes1.zipPath)).toBe(true);
    expect(existsSync(dRes1.cleanWebDir)).toBe(true);
    expect(existsSync(dRes1.cleanWebZipPath)).toBe(true);
    expect(existsSync(join(dRes1.cleanWebDir, '平台填报字段卡.md'))).toBe(true);
    expect(existsSync(join(dRes1.cleanWebDir, '如何验证成功.md'))).toBe(true);
    expect(existsSync(join(dRes1.cleanWebDir, '输入材料.zip'))).toBe(true);
    expect(existsSync(join(dRes1.cleanWebDir, '参考结果'))).toBe(true);
    expect(existsSync(join(dRes1.cleanWebDir, '质检与难度实测回执'))).toBe(false);
    expect(existsSync(join(dRes1.cleanWebDir, 'task_submission.json'))).toBe(false);
    expect(existsSync(join(dRes1.cleanWebDir, 'validation_report.json'))).toBe(false);
    expect(existsSync(join(dRes1.cleanWebDir, 'instruction.md'))).toBe(false);
    expect(existsSync(join(dRes1.taskDir, '质检与难度实测回执', 'runs', 'stale_pilot_run'))).toBe(false);
    const diffStmtPath = join(dRes1.taskDir, '质检与难度实测回执', '双模型难度对账单.json');
    expect(existsSync(diffStmtPath)).toBe(true);
    const diffStmt = JSON.parse(await readFile(diffStmtPath, 'utf8'));
    expect(diffStmt.mean_score_100).toBe(45);
    expect(diffStmt.score_delta).toBe(10);
    expect(diffStmt.settlement_band).toBe('40-50');
    expect(diffStmt.platform_settleable).toBe(true);

    const batchOut = join(tmp, 'batch-out');
    const batchRes = await buildAleExpertBatchPackage({
      batchId: 'TEST01',
      outputDir: batchOut,
      tasks: [{ taskDir: dRes1.taskDir, sourceGroup: 'source-A' }],
    });
    expect(batchRes.task_count).toBe(1);
    expect(existsSync(batchRes.zip_path)).toBe(true);
    expect(existsSync(join(batchRes.output_dir, '专家批次总览表.xlsx'))).toBe(true);

    // 验证未跑阶段一/二评测的单题默认禁止打入正式批次包
    const unverifiedDeliveryOut = join(tmp, 'delivery-unverified');
    const dUnverified = await deliverFromWorkbench(
      {
        version: 1,
        project_id: '00000000-0000-4000-8000-000000000020',
        workflow_id: '00000000-0000-4000-8000-000000000019',
        title: pkg.task_name,
        source_digest: 'digest-eval-unv',
        delivery_digest: 'dd-unv',
        question_version: 'qv1',
        rubric_version: 'rv1',
        question: draft as any,
        acceptance: {},
        attachments,
      },
      unverifiedDeliveryOut,
    );
    await expect(
      buildAleExpertBatchPackage({
        batchId: 'TEST_REJECT_UNV',
        outputDir: join(tmp, 'batch-reject-unv'),
        tasks: [{ taskDir: dUnverified.taskDir }],
      }),
    ).rejects.toThrow('阶段一深审');
  }, 30_000);

  test('maskUnredactedEmailsInAttachments 确定性遮蔽遗漏明文邮箱且对已星号脱敏标识零改动幂等', () => {
    expect(maskUnredactedEmailsInText('联系人邮箱：xia732@126.com，备用 x@corp.cn')).toBe(
      '联系人邮箱：xi****@126.com，备用 x****@corp.cn',
    );
    const alreadyMasked = '协执账户 08*********************f6@wx.tenpay.com 与 xi****@126.com';
    expect(maskUnredactedEmailsInText(alreadyMasked)).toBe(alreadyMasked);

    const cleanAttachments = [
      {
        id: 'att-clean',
        sha256: 'a'.repeat(64),
        text: alreadyMasked,
        prepared_documents: [
          {
            id: 'doc-1',
            title: '协执通知',
            text: alreadyMasked,
          },
        ],
      },
    ];
    expect(maskUnredactedEmailsInAttachments(cleanAttachments)).toBe(cleanAttachments);

    const rawEmailAttachments = [
      {
        id: 'att-email',
        sha256: 'b'.repeat(64),
        text: '年检表填写电子邮箱 xia732@126.com',
        prepared_documents: [
          {
            id: 'doc-2',
            title: '年检报告书',
            text: '电子邮箱：xia732@126.com',
            document: {
              format: 'redacted-structure-v1' as const,
              pages: [
                {
                  page_number: 1,
                  blocks: [{ type: 'paragraph' as const, text: '电子邮箱 xia732@126.com' }],
                },
              ],
            },
          },
        ],
      },
    ];
    const masked = maskUnredactedEmailsInAttachments(rawEmailAttachments);
    expect(masked).not.toBe(rawEmailAttachments);
    expect(masked[0]!.sha256).toBe('b'.repeat(64));
    expect(masked[0]!.text).toBe('年检表填写电子邮箱 xi****@126.com');
    expect(masked[0]!.prepared_documents![0]!.text).toBe('电子邮箱：xi****@126.com');
    expect((masked[0]!.prepared_documents![0]!.document!.pages[0]!.blocks[0] as any).text).toBe(
      '电子邮箱 xi****@126.com',
    );
    expect(maskUnredactedEmailsInAttachments(masked)).toBe(masked);
  });

  test('四大行业专属 Skill（legal / life_science / life_health / manufacturing）发现、零断链扫描、office_lint 同源同步与跨领域契约全覆盖', async () => {
    const aleExpertRoot = join(repositoryRoot, 'projects', 'ALE专家出题');
    const projectMeta = {
      workspace_path: aleExpertRoot,
      local_skill_path: join(aleExpertRoot, 'skills'),
      parent_name: 'ALE专家出题',
    };

    const listed = await listProjectSkills(projectMeta);
    const canonicalPaths = ['legal', 'life_science', 'life_health', 'manufacturing'].map((name) =>
      join(aleExpertRoot, 'skills', name));
    expect(listed.items.filter((item) => canonicalPaths.includes(item.path)).map((item) => item.name).sort()).toEqual([
      'ale-expert-legal-authoring',
      'ale-expert-life-health-authoring',
      'ale-expert-life-science-authoring',
      'ale-expert-manufacturing-authoring',
    ]);

    for (const shortName of ['legal', 'life_science', 'life_health', 'manufacturing']) {
      const resolved = await resolveAuthoringProjectSkill(projectMeta, shortName);
      expect(resolved.path).toBe(join(aleExpertRoot, 'skills', shortName));
      expect(resolved.hooks_root).toBe(aleExpertRoot);
      const scanned = await scanRuleWorkspace(aleExpertRoot, resolved.path);
      expect(scanned.issues).toEqual([]);
      expect(scanned.files.some((f) => f.path.endsWith('/SKILL.md'))).toBe(true);
      expect(scanned.files.some((f) => f.path.endsWith('/assets/书面表达组合库.txt'))).toBe(true);
      expect(scanned.files.some((f) => f.path.endsWith('/assets/office_lint.py'))).toBe(true);
    }

    const syncRes = await syncProjectCageTools(aleExpertRoot, { checkOnly: true });
    expect(syncRes.configured).toBe(true);
    expect(syncRes.drifted_files).toEqual([]);
    const cageManifest = JSON.parse(await readFile(join(aleExpertRoot, 'scripts', 'cage-tools.json'), 'utf8'));
    const v2Expected = cageManifest.office_lint_v2
      ? [
          'scripts/office_lint_v2.py',
          ...(cageManifest.office_lint_v2.skill_directories as string[]).map((d) => `${d}/assets/office_lint_v2.py`),
        ]
      : [];
    const versionedAssets = listed.items
      .filter((item) => !canonicalPaths.includes(item.path) && existsSync(join(item.path, 'assets', 'office_lint.py')))
      .map((item) => join(relative(aleExpertRoot, item.path), 'assets', 'office_lint.py'));
    expect([...syncRes.checked_files].sort()).toEqual([
      'scripts/office_lint.py',
      'skills/legal/assets/office_lint.py',
      'skills/life_health/assets/office_lint.py',
      'skills/life_science/assets/office_lint.py',
      'skills/manufacturing/assets/office_lint.py',
      ...versionedAssets,
      ...v2Expected,
    ].sort());

    const authoringPlan = projectStepPolicies.authoringPlan.execute('ALE专家出题', {
      options: {},
      base: { prompt_mode: 'default' } as any,
    });
    expect(authoringPlan.contract_prefix).toContain('【ALE专家出题专属契约】');
    expect(authoringPlan.contract_prefix).toContain('<<<ALE_EXPERT_PACKAGE_JSON');
    expect(authoringPlan.contract_prefix).toContain('office_lint.py');
    expect(authoringPlan.contract_prefix).toContain('db_text');
    expect(authoringPlan.runner_instruction).toContain('project_check_command');
    expect(authoringPlan.contract_prefix).not.toContain('对外可签协议/决议/呈庭异议申请');

    const { pkg } = await buildSampleDraftAndAttachment();
    const validTaxonomyCases: Array<[string, string, string]> = [
      ['Health', 'HEA-04', '临床统计与临床研究'],
      ['Life', 'LIFE-03', '制剂与制药工艺（CMC）'],
      ['Biology', 'BIO-02', '临床遗传与变异解读'],
      ['Robotics', 'ROB-04', '机械与结构'],
      ['Electronic Engineering', 'EE-01', '硬件电路与PCB'],
      ['Chemistry', 'CHE-05', '化工过程'],
      ['芯片', 'CHIP-06', '工艺与测试'],
      ['Math', 'MTH-02', '运筹与优化'],
      ['金融', 'FIN-02', '企业财务与经营分析'],
    ];
    for (const [domain_l1, domain_l2_code, domain_l2_name] of validTaxonomyCases) {
      expect(validateAleExpertPackageShell({ ...pkg, domain_l1, domain_l2_code, domain_l2_name }).passed).toBe(true);
    }
    expect(validateAleExpertPackageShell({ ...pkg, domain_l1: '制造' }).passed).toBe(false);
    expect(validateAleExpertPackageShell({ ...pkg, domain_l1: '生命科学和医疗' }).passed).toBe(false);
    const legalCard = renderPlatformFieldCardMd(pkg);
    expect(legalCard).toContain('评分细则核对表.xlsx');
    expect(legalCard).not.toContain('作业输出路径');
    expect(legalCard.split('### 08-2. 参考结果')[1]!).not.toContain('output/');
    expect(legalCard.split('## 08. 附件与结果文件')[1]!).not.toContain('`');
    const cleanLegalCard = renderPlatformFieldCardMd({
      ...pkg,
      detailed_requirements: '请出具核定台账与法律审查意见书，金额保留两位小数。',
    });
    expect(cleanLegalCard).not.toContain('`');
    expect(cleanLegalCard).not.toContain('output/');
    const solverInst = renderPublicSolverInstructionMd(pkg);
    expect(solverInst).toContain('必交成果文件清单');
    expect(solverInst).toContain('output/');
    const nonLegalCard = renderPlatformFieldCardMd({ ...pkg, domain_l1: 'Health', domain_l2_code: 'HEA-04', domain_l2_name: '临床统计与临床研究' });
    expect(nonLegalCard).toContain('作业输出路径');
  });

  test('ale_expert_package_gate 拦截空 <v> 缓存工作簿，且 office_lint.py --write-cache --scrub-docprops 一步无损修复通过', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-exp-cache-gate-'));
    tempDirs.push(tmp);
    const { pkg, draft, attachments } = await buildSampleDraftAndAttachment('ALE-EXP-LIFE02-CACHE', 'LEG-03');

    const uncachedXlsxBytes = buildXlsx([
      {
        name: '药代核算',
        columns: ['组别', '基线值', '倍数', '核定暴露', '给药判定'],
        rows: [
          {
            组别: '中度肾损',
            基线值: 100,
            倍数: 1.94,
            核定暴露: { formula: 'B2*C2', cached_value: null },
            给药判定: { formula: 'IF(D2>150,"50 mg BID","100 mg BID")', cached_value: null },
          },
        ],
      },
    ]);

    const pkgUncached: AleExpertPackageV1 = {
      ...pkg,
      reference_files: [
        {
          path: 'output/债权清偿核定台账.xlsx',
          sha256: sha256Hex(uncachedXlsxBytes),
          content_base64: Buffer.from(uncachedXlsxBytes).toString('base64'),
        },
        pkg.reference_files[1]!,
      ],
    };
    const draftUncached = {
      ...draft,
      answer_approach: `推导\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(pkgUncached, null, 2)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    };

    await expect(
      executeAleExpertPackageGate({
        workflow_id: '00000000-0000-4000-8000-000000000091',
        project_id: '00000000-0000-4000-8000-000000000092',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_package_gate',
        source_digest: 'digest-uncached',
        project_workflow_dir: join(tmp, 'wf-uncached'),
        question_draft: draftUncached,
        attachments,
        options: {},
      }),
    ).rejects.toThrow('--write-cache');

    const fixedXlsxPath = join(tmp, 'fixed.xlsx');
    await writeFile(fixedXlsxPath, uncachedXlsxBytes);
    const writeCacheRes = await runSubprocessCmd(
      'python3',
      ['-B', ALE_EXPERT_OFFICE_LINT_PATH, '--write-cache', '--scrub-docprops', '--json', fixedXlsxPath],
      { timeoutMs: 15_000 },
    );
    expect(writeCacheRes.status).toBe(0);
    const fixedBytes = new Uint8Array(await readFile(fixedXlsxPath));
    const pkgFixed: AleExpertPackageV1 = {
      ...pkg,
      reference_files: [
        {
          path: 'output/债权清偿核定台账.xlsx',
          sha256: sha256Hex(fixedBytes),
          content_base64: Buffer.from(fixedBytes).toString('base64'),
        },
        pkg.reference_files[1]!,
      ],
    };
    const draftFixed = {
      ...draft,
      answer_approach: `推导\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(pkgFixed, null, 2)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    };

    const passGate = await executeAleExpertPackageGate({
      workflow_id: '00000000-0000-4000-8000-000000000091',
      project_id: '00000000-0000-4000-8000-000000000092',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_package_gate',
      sub_run_key: 'default',
      source_digest: 'digest-fixed',
      project_workflow_dir: join(tmp, 'wf-fixed'),
      question_draft: draftFixed,
      attachments,
    });
    expect(passGate.passed).toBe(true);
  });

  test('formal_platform_redteam_5slots 可选加强三路并行红队：物理隔离清单/参考结果、传递 office_lint 探针，任一红队打回即阻断阶段二，全过解锁异构双盲', async () => {
    const defaultPolicy = resolveAleExpertEvalPolicy();
    expect(defaultPolicy.preset).toBe('pilot_platform_2slots');

    const redteamPolicy = resolveAleExpertEvalPolicy({ preset: 'formal_platform_redteam_5slots' });
    expect(redteamPolicy.preset).toBe('formal_platform_redteam_5slots');
    expect(redteamPolicy.slots.map((s) => s.sub_run_key)).toEqual([
      'stage1_redteam_spec',
      'stage1_redteam_facts',
      'stage1_redteam_dynamics',
      'stage2_blind_model_1',
      'stage2_blind_model_2',
    ]);

    const policyWithChecklist = resolveAleExpertEvalPolicy({
      preset: 'formal_platform_redteam_5slots',
      buyer_checklist: ['确认签署日不早于卷内最晚日期'],
    });
    expect(policyWithChecklist.slots.map((s) => s.sub_run_key)).toEqual([
      'stage1_redteam_spec',
      'stage1_redteam_facts',
      'stage1_redteam_dynamics',
      'stage1_buyer_checklist',
      'stage2_blind_model_1',
      'stage2_blind_model_2',
    ]);

    const wave1Enq = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000101',
      project_id: '00000000-0000-4000-8000-000000000102',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-redteam-1',
      sub_runs: [],
      options: { preset: 'formal_platform_redteam_5slots', buyer_checklist: ['确认签署日不早于卷内最晚日期'] },
    });
    expect(wave1Enq.action).toBe('enqueue');
    if (wave1Enq.action !== 'enqueue') throw new Error('expected wave1 enqueue');
    expect(wave1Enq.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
      'stage1_redteam_spec',
      'stage1_redteam_facts',
      'stage1_redteam_dynamics',
      'stage1_buyer_checklist',
    ]);
    for (const s of wave1Enq.next_sub_runs.slice(0, 3)) {
      expect((s.config as any).buyer_checklist).toBeUndefined();
    }
    expect((wave1Enq.next_sub_runs[3]!.config as any).buyer_checklist).toEqual(['确认签署日不早于卷内最晚日期']);

    const tmp = await mkdtemp(join(tmpdir(), 'ale-exp-redteam-5slots-'));
    tempDirs.push(tmp);
    const wfDir = join(tmp, 'wf-redteam');
    const { pkg, draft, attachments, refXlsxBytes } = await buildSampleDraftAndAttachment('ALE-EXP-LEG03-RT1', 'LEG-03');
    const frozen: Array<{ path: string; sha256: string }> = [];

    await executeAleExpertPackageGate({
      workflow_id: '00000000-0000-4000-8000-000000000101',
      project_id: '00000000-0000-4000-8000-000000000102',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_package_gate',
      sub_run_key: 'default',
      source_digest: 'digest-redteam-1',
      project_workflow_dir: wfDir,
      authoring_skill_files: frozen,
      question_draft: draft,
      attachments,
    });

    const observedByRunDir = new Map<string, {
      mounts: string[];
      inputFiles: string[];
      probeJson: any;
      prompt: string;
      systemPrompt: string;
    }>();
    let blindCalls = 0;

    setAleExpertTestAgentRunner((async (task: any) => {
      if (task.task_type === 'ale_expert_stage1_review') {
        const probeFile = (task.input_files ?? []).find((f: any) => f.name === 'office_lint_probe.json');
        observedByRunDir.set(String(task.directory || ''), {
          mounts: (task.mounts ?? []).map((m: any) => String(m.target || '')),
          inputFiles: (task.input_files ?? []).map((f: any) => String(f.name || '')),
          probeJson: probeFile ? JSON.parse(String(probeFile.text || 'null')) : null,
          prompt: String(task.prompt || ''),
          systemPrompt: String(task.system_prompt || ''),
        });
        const isDynamics = String(task.directory || '').includes('stage1_redteam_dynamics');
        return {
          result: {
            deep_review: { verdict: 'Accept', red_card_hits: [], yellow_card_hits: [], defect_details: [] },
            reference_items: isDynamics
              ? pkg.rubric_items.map((r) => ({ id: r.id, passed: true, evidence: '100% 匹配' }))
              : [],
          },
          session_id: 'rt-s1',
          usage: {},
          diagnostic_path: '',
          duration_ms: 10,
          provider: 'agy',
          model: task.model,
        };
      }
      if (task.task_type === 'ale_expert_blind_rollout') {
        blindCalls += 1;
        await writeFile(join(task.output_directory, '债权清偿核定台账.xlsx'), refXlsxBytes);
        return {
          result: {
            output_dir: task.output_directory,
            last_message: 'done',
            files: [{ path: '债权清偿核定台账.xlsx', size_bytes: refXlsxBytes.byteLength, sha256: sha256Hex(refXlsxBytes) }],
          },
          session_id: 'rt-blind',
          usage: {},
          diagnostic_path: '',
          duration_ms: 15,
          provider: 'agy',
          model: task.model,
        };
      }
      if (task.task_type === 'ale_expert_stage2_grade') {
        const passCount = String(task.directory || '').includes('stage2_blind_model_1') ? 6 : 8;
        return {
          result: {
            items: pkg.rubric_items.map((r, idx) => ({
              id: r.id,
              passed: idx < passCount,
              observed: idx < passCount ? '达标' : '缺项',
              rationale: idx < passCount ? '匹配' : '不匹配',
            })),
          },
          session_id: 'rt-grade',
          usage: {},
          diagnostic_path: '',
          duration_ms: 10,
          provider: 'agy',
          model: task.model,
        };
      }
      throw new Error(`unexpected task_type: ${task.task_type}`);
    }) as any);

    const wave1Recorded: any[] = [];
    for (const spec of wave1Enq.next_sub_runs) {
      const res = await executeAleExpertEvalSubRun({
        workflow_id: '00000000-0000-4000-8000-000000000101',
        project_id: '00000000-0000-4000-8000-000000000102',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_platform_eval',
        sub_run_key: spec.sub_run_key,
        source_digest: 'digest-redteam-1',
        project_workflow_dir: wfDir,
        authoring_skill_files: frozen,
        question_draft: { ...draft, question_version: 'qv1' },
        attachments,
        run_config: spec.config,
      });
      wave1Recorded.push({
        id: spec.sub_run_key,
        sub_run_key: spec.sub_run_key,
        status: 'succeeded',
        config: spec.config,
        result: res,
      });
    }

    const obsEntries = [...observedByRunDir.entries()];
    const specObs = obsEntries.find(([k]) => k.includes('stage1_redteam_spec'))?.[1];
    const factsObs = obsEntries.find(([k]) => k.includes('stage1_redteam_facts'))?.[1];
    const dynObs = obsEntries.find(([k]) => k.includes('stage1_redteam_dynamics'))?.[1];
    const buyerObs = obsEntries.find(([k]) => k.includes('stage1_buyer_checklist'))?.[1];
    expect(specObs?.mounts).not.toContain('参考结果');
    expect(specObs?.inputFiles).not.toContain('office_lint_probe.json');
    expect(specObs?.prompt).not.toContain('确认签署日不早于卷内最晚日期');
    expect(specObs?.systemPrompt).toContain('遮标答');
    expect(factsObs?.mounts).toContain('参考结果');
    expect(factsObs?.inputFiles).toContain('office_lint_probe.json');
    expect(factsObs?.probeJson?.[0]?.strict_xml_dom_errors).toEqual([]);
    expect(factsObs?.prompt).not.toContain('确认签署日不早于卷内最晚日期');
    expect(dynObs?.mounts).toContain('参考结果');
    expect(dynObs?.inputFiles).toContain('office_lint_probe.json');
    expect(dynObs?.prompt).not.toContain('确认签署日不早于卷内最晚日期');
    expect(buyerObs?.prompt).toContain('确认签署日不早于卷内最晚日期');

    // 任一红队发现黄牌即立即阻断阶段二并写入 repair_evaluation
    const blockedWave = wave1Recorded.map((r) =>
      r.sub_run_key === 'stage1_redteam_facts'
        ? {
            ...r,
            result: {
              ...r.result,
              stage1_passed: false,
              deep_review_verdict: 'Revise',
              yellow_card_hits: ['公式列存在静态手填值 C4'],
              defect_details: ['请将 C4 改为求和公式'],
            },
          }
        : r,
    );
    const blockedPlan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000101',
      project_id: '00000000-0000-4000-8000-000000000102',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-redteam-1',
      sub_runs: blockedWave,
      options: { preset: 'formal_platform_redteam_5slots', buyer_checklist: ['确认签署日不早于卷内最晚日期'] },
    });
    expect(blockedPlan.action).toBe('failed');
    if (blockedPlan.action === 'failed') {
      expect((blockedPlan.summary as any).stage2_skipped_due_to_stage1).toBe(true);
      expect(blockedPlan.reason).toContain('[stage1_redteam_facts]');
      expect(blockedPlan.repair_evaluation?.action_items.join('\n')).toContain('请将 C4 改为求和公式');
    }
    expect(blindCalls).toBe(0);

    // 全部红队 Accept 后，单波齐发 2 槽异构盲测并最终 formal_platform_qualified
    const wave2Enq = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000101',
      project_id: '00000000-0000-4000-8000-000000000102',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-redteam-1',
      sub_runs: wave1Recorded,
      options: { preset: 'formal_platform_redteam_5slots', buyer_checklist: ['确认签署日不早于卷内最晚日期'] },
    });
    expect(wave2Enq.action).toBe('enqueue');
    if (wave2Enq.action !== 'enqueue') throw new Error('expected wave2 enqueue');
    expect(wave2Enq.next_sub_runs.map((s) => s.sub_run_key)).toEqual([
      'stage2_blind_model_1',
      'stage2_blind_model_2',
    ]);

    const allRecorded = [...wave1Recorded];
    for (const spec of wave2Enq.next_sub_runs) {
      const res = await executeAleExpertEvalSubRun({
        workflow_id: '00000000-0000-4000-8000-000000000101',
        project_id: '00000000-0000-4000-8000-000000000102',
        project_key: 'ALE专家出题',
        step_key: 'ale_expert_platform_eval',
        sub_run_key: spec.sub_run_key,
        source_digest: 'digest-redteam-1',
        project_workflow_dir: wfDir,
        authoring_skill_files: frozen,
        question_draft: { ...draft, question_version: 'qv1' },
        attachments,
        run_config: spec.config,
      });
      allRecorded.push({
        id: spec.sub_run_key,
        sub_run_key: spec.sub_run_key,
        status: 'succeeded',
        config: spec.config,
        result: res,
      });
    }
    const finalRes = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000101',
      project_id: '00000000-0000-4000-8000-000000000102',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-redteam-1',
      sub_runs: allRecorded,
      options: { preset: 'formal_platform_redteam_5slots', buyer_checklist: ['确认签署日不早于卷内最晚日期'] },
    });
    expect(finalRes.action).toBe('succeeded');
    expect((finalRes.summary as any).qualification_status).toBe('formal_platform_qualified');
    expect((finalRes.summary as any).mean_score_100).toBe(35);
    expect(blindCalls).toBe(2);
  });

  test('stage1_review_only 支持 1 槽低成本合规深审：仅跑 Stage1 + 参考 100/100，不入队盲测且准确产出修复评价', async () => {
    const s1Policy = resolveAleExpertEvalPolicy({ preset: 'stage1_review_only' });
    expect(s1Policy.preset).toBe('stage1_review_only');
    expect(s1Policy.slots).toHaveLength(1);
    expect(s1Policy.slots[0]!.role).toBe('stage1_review');

    const enq = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000201',
      project_id: '00000000-0000-4000-8000-000000000202',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-s1-only',
      sub_runs: [],
      options: { preset: 'stage1_review_only' },
    });
    expect(enq.action).toBe('enqueue');
    if (enq.action !== 'enqueue') throw new Error('expected stage1 enqueue');
    expect(enq.next_sub_runs.map((s) => s.sub_run_key)).toEqual(['stage1_review']);

    const failedPlan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000201',
      project_id: '00000000-0000-4000-8000-000000000202',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-s1-only',
      options: { preset: 'stage1_review_only' },
      sub_runs: [
        {
          id: 's1',
          sub_run_key: 'stage1_review',
          status: 'succeeded',
          config: enq.next_sub_runs[0]!.config,
          result: {
            role: 'stage1_review',
            deep_review_verdict: 'Revise',
            red_card_hits: [],
            yellow_card_hits: ['跨文档15日期限打架'],
            defect_details: ['《执行方案》写催告后15日，与《意见书》解散事由出现日起15日矛盾'],
            reference_score_100: 96,
            failed_reference_items: [{ id: 'R26', score: 0, evidence: '未与意见书口径一致' }],
          },
        },
      ],
    });
    expect(failedPlan.action).toBe('failed');
    expect(failedPlan.repair_evaluation?.action_items?.some((item) => item.includes('跨文档15日期限打架') || item.includes('R26'))).toBe(true);

    const passedPlan = planAleExpertEvalSubRuns({
      workflow_id: '00000000-0000-4000-8000-000000000201',
      project_id: '00000000-0000-4000-8000-000000000202',
      step_key: 'ale_expert_platform_eval',
      source_digest: 'digest-s1-only',
      options: { preset: 'stage1_review_only' },
      sub_runs: [
        {
          id: 's1',
          sub_run_key: 'stage1_review',
          status: 'succeeded',
          config: enq.next_sub_runs[0]!.config,
          result: {
            role: 'stage1_review',
            deep_review_verdict: 'Accept',
            red_card_hits: [],
            yellow_card_hits: [],
            defect_details: [],
            reference_score_100: 100,
            failed_reference_items: [],
          },
        },
      ],
    });
    expect(passedPlan.action).toBe('succeeded');
    expect((passedPlan.summary as any).qualification_status).toBe('stage1_review_only');
    expect((passedPlan.summary as any).platform_settleable).toBe(false);
    expect((passedPlan.summary as any).mean_score_100).toBeUndefined();
    expect((passedPlan.summary as any).settlement_band).toBeUndefined();
    expect((passedPlan.summary as any).section_2_6_manual_review_flag).toBe(false);
  });

  test('db_text 数据库纯文本模式直出 输入材料/附件1.txt 并通过 ale_expert_package_gate 6/6', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-exp-db-text-'));
    tempDirs.push(tmp);
    const { pkg, draft, attachments } = await buildSampleDraftAndAttachment();
    const rawText = attachments[0]!.text!;
    const txtSha = sha256Hex(rawText);
    const dbPkg: AleExpertPackageV1 = {
      ...pkg,
      input_material_manifest: [
        {
          ...pkg.input_material_manifest[0]!,
          seq: 1,
          filename: '附件1.txt',
          summary: '数据库脱敏纯文本案卷',
          purpose: '完整案件依据',
          source_and_redaction_note: '全局材料库脱敏文本直读',
          sha256: txtSha,
        },
      ],
    };
    const dbDraft = {
      ...draft,
      answer_approach: `<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(dbPkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    };
    const wfDir = join(tmp, 'wf-db-text');
    const res = await executeAleExpertPackageGate({
      workflow_id: '00000000-0000-4000-8000-000000000301',
      project_id: '00000000-0000-4000-8000-000000000302',
      project_key: 'ALE专家出题',
      step_key: 'ale_expert_package_gate',
      sub_run_key: 'default',
      source_digest: 'digest-db-text',
      project_workflow_dir: wfDir,
      question_draft: dbDraft,
      attachments: [{ id: attachments[0]!.id, sha256: txtSha, text: rawText }],
    });
    expect(res.passed).toBe(true);
    expect(existsSync(join(String(res.staged_task_dir), '输入材料', '附件1.txt'))).toBe(true);
    expect(existsSync(join(String(res.staged_task_dir), '输入材料', '附件1.docx'))).toBe(false);
    expect(await readFile(join(String(res.staged_task_dir), '输入材料', '附件1.txt'), 'utf8')).toBe(rawText);
  });
});
