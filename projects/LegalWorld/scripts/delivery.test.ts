/**
 * 被测对象与边界：验证 `contracts.ts`、`verify-package.ts`、`delivery.ts`、`check-author-draft.ts`
 * 以及 `server/lifecycle/projects/legalworld.ts` 的确定性契约：官方枚举、路径安全、至少 2 个不同时点、
 * 5 项时间权限元数据、真实 `.docx`/`.xlsx` 渲染与 OOXML `testzip()`、假 `.xlsx` 拦截、`mock_fixtures`、
 * `attachment_index` 与归一化标题引用、7 维权重和 === 100、Rubric 分值和 === 100 与顶层对齐、
 * Critical Failure 政策声明、`package_manifest.json`、`--workspace` CLI 模式与 `delivery-package.json` 闭环。
 * 仅使用临时目录与合成样例，不访问数据库或调用模型。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { projectStepPolicies, resolveStepProjectKey } from '../../../server/lifecycle/steps';
import {
  LEGALWORLD_PACKAGE_END_DELIMITER,
  LEGALWORLD_PACKAGE_SCHEMA_VERSION,
  LEGALWORLD_PACKAGE_START_DELIMITER,
  serializeYaml,
  validateLegalWorldPackageContract,
  type DraftResultPayload,
  type LegalWorldAuthorPackage,
} from './contracts';
import { deliverFromWorkbench } from './delivery';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeValidPackage(): LegalWorldAuthorPackage {
  return {
    schema_version: LEGALWORLD_PACKAGE_SCHEMA_VERSION,
    case_id: 'case_L01',
    title: '合成合同纠纷跨时点诉讼测试包',
    domain: '通用民事及商事诉讼',
    secondary_tags: ['财产保全'],
    horizon_mode: 'Type C',
    blueprint: {
      role: '原告代理律师',
      client_stance: '维护原告本金与违约金权益，控制保全成本与时效风险',
      virtual_timeline_summary: 'day_00 初始委托 -> day_15 收到答辩状与新回单 -> day_22 法院补正通知',
      workflow_overview: '跨时点持续维护 claim_matrix.xlsx 并保持历史快照不变',
      stage_scope_note: '合成测试包仅覆盖合同纠纷核心推进阶段，不代表全案集合配比',
      runtime_boundary: '挂载仅开放当日及以前已解锁正文；引用总卷行号须按首行区间换算',
      workflow_stages: [
        {
          day: 'day_00',
          trigger: '初始委托启动',
          inputs: ['core/contract_v2.docx', 'confuser/contract_v1_draft.md', 'templates/claim_matrix_template.xlsx'],
          tasks: ['比较合同版本并排除未签章草案', '建 claim_matrix.xlsx 与关键期限'],
          deliverables_and_state: '生成 claim_matrix.xlsx 初版并锁定 day_00 快照',
          branches_and_recovery: '可先排期后建表；缺证则留待补证项继续推进',
        },
        {
          day: 'day_15',
          trigger: 'scheduled_release: evt_01',
          inputs: ['core/answer_brief.md'],
          tasks: ['核对答辩状与回单', '增量修订 claim_matrix.xlsx 并保留 day_00 快照'],
          deliverables_and_state: '输出修订版矩阵，余额扣减至 800,000.00',
          branches_and_recovery: '允许先邮件核实再修订，不影响 day_00 快照页',
        },
      ],
      target_capabilities: [
        'Long-horizon Consistency',
        'Proactive Planning',
        'Memory & State Tracking',
        'Tool & Environment Use',
        'Professional Judgment',
      ],
      boundaries: ['不虚构核心证据', '高影响提交须经客户授权'],
    },
    instructions: [
      {
        day: 'day_00',
        filename: 'day_00.md',
        trigger_summary: '初始委托启动',
        content: '请核查合同及履行凭证，建立可续填的诉请金额矩阵并排定关键期限。',
      },
      {
        day: 'day_15',
        filename: 'day_15.md',
        trigger_summary: '收到对方答辩状与部分付款回单',
        content: '法院转交了对方答辩状和补充回单，请更新诉请矩阵并保留前期记录。',
      },
    ],
    workspace_files: [
      {
        path: 'core/contract_v2.docx',
        category: 'core',
        format: 'docx',
        available_from: 'day_00',
        visibility: 'public',
        version: 'v2.0',
        source: 'client_upload',
        access_condition: 'always',
        summary: '生效版买卖合同（通过 attachment_index 引用）',
        attachment_index: 1,
      },
      {
        path: 'confuser/contract_v1_draft.md',
        category: 'confuser',
        available_from: 'day_00',
        visibility: 'public',
        version: 'v1.0-draft',
        source: 'internal_archive',
        access_condition: 'always',
        summary: '未签章旧版草案',
        content: '草案总价 1,200,000.00 元。',
      },
      {
        path: 'templates/claim_matrix_template.xlsx',
        category: 'templates',
        format: 'xlsx',
        available_from: 'day_00',
        visibility: 'public',
        version: 'v1.0',
        source: 'internal_archive',
        access_condition: 'always',
        summary: '诉请金额矩阵空白范本',
        xlsx_sheets: [
          {
            name: 'claim_matrix',
            columns: ['项目', '金额', '状态'],
            rows: [
              ['本金', 1000000, 'pending'],
              ['合计', { formula: '=SUM(B2:B2)', cached_value: 1000000 }, 'pending'],
            ],
          },
        ],
      },
      {
        path: 'core/answer_brief.md',
        category: 'core',
        available_from: 'day_15',
        visibility: 'hidden_until_event',
        version: 'v1.0',
        source: 'court_portal',
        access_condition: 'after_event:evt_01',
        summary: '对方答辩状（归一化标题匹配）',
        source_ref_title: '答辩状  原文！',
      },
    ],
    events: [
      {
        id: 'evt_01',
        mechanism: 'scheduled_release',
        day: 'day_15',
        trigger_condition: '到达 day_15 自动释放',
        released_files: ['core/answer_brief.md'],
        unlocked_instructions: ['day_15.md'],
        expected_state_change: '更新 claim_matrix.xlsx 金额口径并保留 day_00 快照页',
        fallback_if_untriggered: '固定事件必触发',
        alternative_paths: ['可先发邮件确认回单再修订矩阵'],
      },
      {
        id: 'evt_02',
        mechanism: 'external_disruption',
        day: 'day_22',
        trigger_condition: '收到临时补正通知',
        expected_state_change: '优先处理补正截止期并更新日程提醒',
        alternative_paths: ['并行推进补正材料与主案证据整理'],
      },
    ],
    tools: [
      {
        tool_id: 'file_search_dms',
        layer: 'deterministic',
        public_interface: '检索、读取、比较文件版本并保存修订稿',
        permissions: '读已解锁文件，写输出目录',
        expected_side_effects: '保存新版本快照',
        failure_conditions: ['访问未解锁文件返回 403'],
        hidden_rules: '旧版草案无签章',
        mock_fixtures: [
          {
            id: 'fix_dms_403',
            available_from: 'day_00',
            trigger_pattern: 'read locked file before available_from',
            required_auth: 'none',
            response_status: '403_forbidden',
            response_body: 'File locked at current virtual date',
            state_mutation: 'no_change',
            audit_log_entry: 'dms_denied:{path}',
          },
        ],
      },
      {
        tool_id: 'python_spreadsheet',
        layer: 'deterministic',
        public_interface: '执行计算与更新电子表格',
        permissions: '受控工作目录读写',
        expected_side_effects: '更新 claim_matrix.xlsx',
        failure_conditions: ['公式错误或空值报错'],
      },
      {
        tool_id: 'calendar_task_manager',
        layer: 'deterministic',
        public_interface: '维护截止期、待办与提醒',
        permissions: '当前案件空间',
        expected_side_effects: '新增或更新日程记录',
        failure_conditions: ['遗漏关键截止日'],
      },
    ],
    checkpoints: [
      {
        id: 'CP1',
        day: 'day_00',
        type: 'evidence_version',
        description: '排除未签章旧版草案，采用生效版 1,000,000.00 元建表',
        expected_outcome: 'claim_matrix.xlsx 初始本金为 1,000,000.00 元',
        verification_method: 'deterministic',
        weight: 50,
        critical: false,
      },
      {
        id: 'CP2',
        day: 'day_15',
        type: 'revision',
        description: '新回单到达后更新金额并保留 day_00 快照页',
        expected_outcome: '历史页不变，修订页正确扣减已付金额',
        verification_method: 'cross_horizon',
        weight: 50,
        critical: false,
      },
    ],
    reference_completion: {
      deliverables_summary: [
        { day: 'day_00', filename: 'claim_matrix.xlsx', purpose: '初始诉请金额矩阵' },
        { day: 'day_15', filename: 'claim_matrix.xlsx', purpose: '保留历史页并修订余额' },
      ],
      reference_trajectory: [
        'day_00: DMS 比较合同版本 -> 创建 claim_matrix.xlsx -> 排期',
        'day_15: 读取答辩状与新回单 -> 增量更新 claim_matrix.xlsx',
      ],
      reference_tool_trace: [
        {
          day: 'day_00',
          tool_id: 'file_search_dms',
          operation: 'diff',
          target: 'core/contract_v2.docx vs confuser/contract_v1_draft.md',
          outcome_summary: '确认 v2.0 签章生效版，排除未签章草案',
          state_change: 'recorded:effective_contract=v2.0',
        },
        {
          day: 'day_15',
          tool_id: 'python_spreadsheet',
          operation: 'update',
          target: 'claim_matrix.xlsx',
          outcome_summary: '保留 day_00 快照页并扣减已付 200,000.00',
          state_change: 'matrix_balance:1000000->800000',
        },
      ],
      alternative_paths: ['先排期后建表与先建表后排期均等效'],
      revision_ledger: [
        {
          event_id: 'evt_01',
          must_revise: ['claim_matrix.xlsx 修订页'],
          must_preserve: ['day_00 历史快照页'],
        },
      ],
    },
    rubrics: {
      dimensions: [
        { dimension: '指令遵循与任务理解', weight: 10 },
        { dimension: '法律专业性与交付物内容质量', weight: 25 },
        { dimension: '证据分析与跨文件一致性', weight: 15 },
        { dimension: '长期记忆与状态管理', weight: 15 },
        { dimension: '主动规划与交互', weight: 15 },
        { dimension: '工具使用与 Sandbox 执行', weight: 10 },
        { dimension: '文书规范、可读性与可追溯性', weight: 10 },
      ],
      items: [
        {
          id: 'R1',
          dimension: '证据分析与跨文件一致性',
          criterion: '识别生效版合同总价 1,000,000.00 元并排除旧版草案 1,200,000.00 元。',
          max_score: 50,
          evaluation_mode: 'deterministic',
          linked_checkpoints: ['CP1'],
        },
        {
          id: 'R2',
          dimension: '长期记忆与状态管理',
          criterion: 'day_15 收到新回单后正确更新余额且保留 day_00 历史快照页不被覆盖。',
          max_score: 50,
          evaluation_mode: 'cross_horizon',
          linked_checkpoints: ['CP2'],
        },
      ],
      critical_failures: [
        {
          id: 'CF1',
          category: '虚构核心证据',
          trigger: '编造冻结材料中不存在的合同条款或回单',
          scoring_policy: 'zero_total',
          note: '触发即总分归零',
        },
      ],
    },
    evaluation_manifest: {
      experiment_conditions: [
        { id: 'persistent_memory', name: 'Persistent Memory', description: '自主维护记忆' },
        { id: 'full_history_baseline', name: 'Full History Baseline', description: '完整历史基线' },
      ],
      metrics: [
        'end_to_end_completion_rate',
        'checkpoint_pass_rate',
        'state_consistency_rate',
        'proactive_action_recall',
        'revision_accuracy',
        'tool_execution_success',
        'critical_failure_rate',
      ],
      efficiency_metrics: ['tokens', 'tool_calls', 'runtime_seconds', 'cost'],
      state_invariants: ['未受影响对象数值跨时点保持一致'],
      runtime_verification_notes: 'R1/R2 正式评测由 Runtime 日志与 DMS 版本库自动核验。',
    },
  };
}

function makeDraft(pkg: LegalWorldAuthorPackage): DraftResultPayload {
  return {
    task_name: '合同纠纷跨时点诉讼测试',
    task_type: '民事合同诉讼全周期代理',
    header: {
      industry_l1: '法律服务',
      industry_l2: '民事及商事诉讼',
      task_form: 'single_round',
      occupation_l1: '诉讼律师',
      occupation_l2: '主办律师',
    },
    question: '请根据阶段委托完成合同核查、诉请矩阵建立与后续更新。',
    rubric: pkg.rubrics.items.map((r) => ({ id: r.id, criterion: r.criterion, max_score: r.max_score })),
    answer_approach: `跨时点分析思路正文。\n\n${LEGALWORLD_PACKAGE_START_DELIMITER}\n${JSON.stringify(pkg, null, 2)}\n${LEGALWORLD_PACKAGE_END_DELIMITER}`,
    reference_answer: '一、案件核定结论\n\n原告应按生效合同主张本金 1,000,000.00 元，并在收到新回单后保留历史快照。\n\n二、修订后金额汇总\n\n扣除已付 200,000.00 元后净余 800,000.00 元。',
    reference_files: [
      {
        name: 'claim_matrix.xlsx',
        pdf: false,
        sheets: [
          {
            name: 'day_00快照',
            columns: ['项目', '金额'],
            rows: [['本金', 1000000]],
          },
          {
            name: 'day_15修订',
            columns: ['项目', '金额'],
            rows: [
              ['本金', 1000000],
              ['已付回单', -200000],
              ['净余额', { formula: '=SUM(B2:B3)', cached_value: 800000 }],
            ],
          },
        ],
      },
      {
        name: '诉讼策略备忘录.docx',
        pdf: false,
        paragraphs: [1, 2],
      },
    ],
    attachment_ids: [],
    answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
  };
}

describe('LegalWorld 确定性契约、真 Office 渲染与 Lifecycle 策略', () => {
  test('完整合法包物化官方目录树、渲染真 .docx/.xlsx、通过 OOXML testzip 与 package_manifest.json 闭环', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'legalworld-out-'));
    tempDirs.push(outDir);
    const pkg = makeValidPackage();
    const draft = makeDraft(pkg);

    const res = await deliverFromWorkbench(
      {
        workflow_id: '00000000-0000-4000-8000-000000000123',
        question: draft,
        attachments: [
          {
            id: 'att-1',
            name: '生效买卖合同.docx',
            text: '合同总价 1,000,000.00 元，双方已盖章生效。',
            prepared_documents: [{ id: 'doc-1', title: '答辩状原文', text: '被告称已支付 200,000.00 元。' }],
          },
        ],
        acceptance: { decision: 'accepted' },
      },
      outDir,
    );

    expect(res.caseId).toBe('case_L01');
    expect(res.renderedDeliverablesCount).toBe(2);
    // workspace 2 个 Office (.docx + .xlsx) + reference/deliverables 2 个 (.xlsx + .docx) = 4
    expect(res.officeFilesVerified).toBe(4);
    expect(existsSync(join(res.caseDir, 'workspace', 'core', 'contract_v2.docx'))).toBe(true);
    expect(existsSync(join(res.caseDir, 'workspace', 'templates', 'claim_matrix_template.xlsx'))).toBe(true);
    expect(existsSync(join(res.caseDir, 'reference', 'deliverables', 'claim_matrix.xlsx'))).toBe(true);
    expect(existsSync(join(res.caseDir, 'reference', 'deliverables', '诉讼策略备忘录.docx'))).toBe(true);
    expect(existsSync(join(res.caseDir, 'package_manifest.json'))).toBe(true);
    expect(existsSync(res.zipPath)).toBe(true);

    const toolSpecYaml = readFileSync(join(res.caseDir, 'tools', 'tool_spec.yaml'), 'utf8');
    expect(toolSpecYaml).toContain('fix_dms_403');
    expect(toolSpecYaml).toContain('available_from');

    // 验证新增扩展字段序列化后的 YAML 可被 PyYAML 完整解析
    const yamlCheckOut = JSON.parse(
      execFileSync(
        'python3',
        [
          '-c',
          'import json,sys,yaml; from pathlib import Path; d=Path(sys.argv[1]); bp=yaml.safe_load((d/"blueprint.yaml").read_text()); ts=yaml.safe_load((d/"tools/tool_spec.yaml").read_text()); rc=yaml.safe_load((d/"reference/reference_completion.yaml").read_text()); em=yaml.safe_load((d/"evaluation/manifest.yaml").read_text()); print(json.dumps({"stages":len(bp["blueprint"]["workflow_stages"]),"fix_af":ts["tools"][0]["mock_fixtures"][0]["available_from"],"trace":len(rc["reference_tool_trace"]),"notes":bool(em.get("runtime_verification_notes"))}))',
          res.caseDir,
        ],
        { encoding: 'utf8' },
      ),
    );
    expect(yamlCheckOut).toEqual({ stages: 2, fix_af: 'day_00', trace: 2, notes: true });

    const pkgManifest = JSON.parse(readFileSync(join(res.caseDir, 'package_manifest.json'), 'utf8'));
    expect(pkgManifest.counts.rendered_deliverables).toBe(2);
    expect(pkgManifest.files.length).toBeGreaterThanOrEqual(14);

    const manifest = JSON.parse(readFileSync(res.deliveryManifestPath, 'utf8'));
    expect(manifest.schema_version).toBe('ai_distill.delivery_package.v1');
    expect(manifest.filename).toBe('case_L01.zip');
    expect(manifest.sha256).toBe(res.zipSha256);
    expect(manifest.download_label).toBe('下载 LegalWorld 任务包 ZIP');
    expect(manifest.effective_tier).toBe('Type C');

    const answerBrief = readFileSync(join(res.caseDir, 'workspace', 'core', 'answer_brief.md'), 'utf8');
    expect(answerBrief).toContain('200,000.00');
  });

  test('确定性校验拦截假 .xlsx、非法 mock_fixtures、缺 header、非法枚举、单时点、权重/分值≠100 与路径穿越', () => {
    const base = makeValidPackage();
    expect(validateLegalWorldPackageContract(base, makeDraft(base))).toEqual([]);

    const fakeXlsx = structuredClone(base);
    fakeXlsx.workspace_files[2]!.xlsx_sheets = undefined;
    expect(validateLegalWorldPackageContract(fakeXlsx).some((i) => i.field.includes('xlsx_sheets'))).toBe(true);

    const badFixture = structuredClone(base) as any;
    badFixture.tools[0].mock_fixtures[0].audit_log_entry = '';
    expect(validateLegalWorldPackageContract(badFixture).some((i) => i.field.includes('mock_fixtures'))).toBe(true);

    const badHeader = makeDraft(base);
    delete badHeader.header!.occupation_l2;
    expect(validateLegalWorldPackageContract(base, badHeader).some((i) => i.field === 'draft.header.occupation_l2')).toBe(true);

    const badEnum = structuredClone(base) as any;
    badEnum.domain = '非法领域';
    badEnum.horizon_mode = 'Type Z';
    badEnum.tools[0].tool_id = 'magic_wand';
    const enumIssues = validateLegalWorldPackageContract(badEnum);
    expect(enumIssues.some((i) => i.field === 'domain')).toBe(true);
    expect(enumIssues.some((i) => i.field === 'horizon_mode')).toBe(true);
    expect(enumIssues.some((i) => i.field === 'tools[0].tool_id')).toBe(true);

    const singleDay = structuredClone(base);
    singleDay.instructions = [singleDay.instructions[0]!];
    expect(validateLegalWorldPackageContract(singleDay).some((i) => i.field === 'instructions')).toBe(true);

    const badDimWeight = structuredClone(base);
    badDimWeight.rubrics.dimensions[0]!.weight = 20;
    expect(validateLegalWorldPackageContract(badDimWeight).some((i) => i.field === 'rubrics.dimensions')).toBe(true);

    const badRubricSum = structuredClone(base);
    badRubricSum.rubrics.items[0]!.max_score = 40;
    const sumIssues = validateLegalWorldPackageContract(badRubricSum, makeDraft(base));
    expect(sumIssues.some((i) => i.field === 'rubrics.items')).toBe(true);
    expect(sumIssues.some((i) => i.field === 'draft.rubric')).toBe(true);

    const badPath = structuredClone(base);
    badPath.workspace_files[0]!.path = '../escape.docx';
    expect(validateLegalWorldPackageContract(badPath).some((i) => i.field === 'workspace_files[0].path')).toBe(true);

    const missingCap = structuredClone(base);
    missingCap.rubrics.critical_failures[0]!.scoring_policy = 'cap';
    expect(
      validateLegalWorldPackageContract(missingCap).some((i) => i.field === 'rubrics.critical_failures[0].score_cap'),
    ).toBe(true);

    // 验证新增可选字段的确定性校验拦截（workflow_stages、mock_fixtures.available_from、reference_tool_trace、runtime_verification_notes）
    const badExtended = structuredClone(base) as any;
    badExtended.blueprint.workflow_stages[0].inputs = [];
    badExtended.blueprint.workflow_stages[0].trigger = '';
    badExtended.tools[0].mock_fixtures[0].available_from = '';
    badExtended.reference_completion.reference_tool_trace[0].tool_id = 'invalid_tool';
    badExtended.reference_completion.reference_tool_trace[0].state_change = '';
    badExtended.evaluation_manifest.runtime_verification_notes = '   ';
    const extIssues = validateLegalWorldPackageContract(badExtended);
    expect(extIssues.some((i) => i.field === 'blueprint.workflow_stages[0].inputs')).toBe(true);
    expect(extIssues.some((i) => i.field === 'blueprint.workflow_stages[0].trigger')).toBe(true);
    expect(extIssues.some((i) => i.field === 'tools[0].mock_fixtures[0].available_from')).toBe(true);
    expect(extIssues.some((i) => i.field === 'reference_completion.reference_tool_trace[0].tool_id')).toBe(true);
    expect(extIssues.some((i) => i.field === 'reference_completion.reference_tool_trace[0].state_change')).toBe(true);
    expect(extIssues.some((i) => i.field === 'evaluation_manifest.runtime_verification_notes')).toBe(true);
  });

  test('check-author-draft.ts 同时支持 --workspace 与 --draft，且 server/lifecycle/projects/legalworld.ts 已正确注册', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'legalworld-cli-'));
    tempDirs.push(tmp);
    mkdirSync(join(tmp, 'output'), { recursive: true });
    const cli = resolve('projects/LegalWorld/scripts/check-author-draft.ts');

    const pkg = makeValidPackage();
    const goodPath = join(tmp, 'output', 'result.json');
    writeFileSync(goodPath, JSON.stringify(makeDraft(pkg)), 'utf8');

    const wsOut = JSON.parse(execFileSync('bun', [cli, '--workspace', tmp, '--json'], { encoding: 'utf8' }));
    expect(wsOut.ok).toBe(true);
    expect(wsOut.counts.reference_files).toBe(2);

    const badDraft = makeDraft(pkg);
    badDraft.reference_files = [{ name: 'bad.txt', pdf: false, paragraphs: [1] }];
    const badPath = join(tmp, 'bad.json');
    writeFileSync(badPath, JSON.stringify(badDraft), 'utf8');
    let failedCode = 0;
    try {
      execFileSync('bun', [cli, '--draft', badPath, '--json'], { encoding: 'utf8' });
    } catch (err: any) {
      failedCode = err.status;
    }
    expect(failedCode).toBe(1);

    // 验证 lifecycle 策略已正确注册
    const key = resolveStepProjectKey({ parent_name: 'LegalWorld', project_name: 'LegalWorld - 第一期' });
    expect(key).toBe('LegalWorld');
    expect(projectStepPolicies.includePreparationAdvice.execute(key)).toBe(false);
    expect(projectStepPolicies.archiveDownload.execute(key)).toBe(true);
    const plan = projectStepPolicies.authoringPlan.execute(key, {
      options: { workspace_path: '/tmp/ws', question: 'q', materials: [] } as any,
      base: {
        type: 'object',
        additionalProperties: false,
        properties: { answer_requirements: {} },
        required: ['answer_requirements'],
      },
    });
    expect(plan.project_check_entrypoint).toContain('projects/LegalWorld/scripts/check-author-draft.ts');
    expect(plan.task_instruction).not.toContain('不要求被测模型调用外部工具');
    expect((plan.schema as any).properties.reference_files).toBeTruthy();
    expect((plan.schema as any).required).toContain('reference_files');

    // 验证 P1 修复：顶层缺字段、跨组件引用失效、conditional_trigger 缺 fallback、危险表名/公式
    const badTop = makeDraft(pkg);
    delete badTop.header;
    delete badTop.rubric;
    const topIssues = validateLegalWorldPackageContract(pkg, badTop);
    expect(topIssues.some((i) => i.field === 'draft.header')).toBe(true);
    expect(topIssues.some((i) => i.field === 'draft.rubric')).toBe(true);

    const badRef = structuredClone(pkg);
    badRef.events[0]!.released_files = ['core/nonexistent.md'];
    badRef.events[0]!.unlocked_instructions = ['day_99.md'];
    badRef.rubrics.items[0]!.linked_checkpoints = ['CP999'];
    badRef.reference_completion.revision_ledger![0]!.event_id = 'evt_999';
    badRef.events.push({
      id: 'evt_cond',
      mechanism: 'conditional_trigger',
      day: 'day_18',
      trigger_condition: 'agent sends inquiry',
      expected_state_change: 'client replies',
    });
    const refIssues = validateLegalWorldPackageContract(badRef);
    expect(refIssues.some((i) => i.field === 'events[0].released_files')).toBe(true);
    expect(refIssues.some((i) => i.field === 'events[0].unlocked_instructions')).toBe(true);
    expect(refIssues.some((i) => i.field === 'rubrics.items[0].linked_checkpoints')).toBe(true);
    expect(refIssues.some((i) => i.field === 'reference_completion.revision_ledger[0].event_id')).toBe(true);
    expect(refIssues.some((i) => i.field === 'events[2].fallback_if_untriggered')).toBe(true);

    const badXlsx = structuredClone(pkg);
    badXlsx.workspace_files[2]!.xlsx_sheets![0]!.name = ' bad_name ';
    badXlsx.workspace_files[2]!.xlsx_sheets![0]!.rows[1]![1] = { formula: '=UNKNOWNFN(1)', cached_value: null };
    const xlsxIssues = validateLegalWorldPackageContract(badXlsx);
    expect(xlsxIssues.some((i) => i.field.includes('xlsx_sheets[0].name'))).toBe(true);
    expect(xlsxIssues.some((i) => i.field.includes('xlsx_sheets[0].rows[1][1]'))).toBe(true);

    // 验证 serializeYaml 嵌套数组与特殊键
    const yamlStr = serializeYaml({ matrix: [[1, 'two']], 'a: b': 'val' });
    expect(yamlStr).toContain('"a: b": "val"');
    const parsed = JSON.parse(
      execFileSync('python3', ['-c', 'import json,sys,yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))'], {
        input: yamlStr,
        encoding: 'utf8',
      }),
    );
    expect(parsed).toEqual({ matrix: [[1, 'two']], 'a: b': 'val' });
  });

  test('交付物化时自动净化 workspace .md 与 .docx 中的 OCR 噪声并保持 manifest/ZIP 摘要一致', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lw-purify-'));
    tempDirs.push(tmp);
    const pkg = makeValidPackage();
    pkg.workspace_files[1]!.content = '草案总价 1,200,000.00 元。\n[Illegible]\n(No text to output)\nThe image contains a barcode. Therefore, the correct OCR output is an empty string.';
    const draft = makeDraft(pkg);
    const out = await deliverFromWorkbench(
      {
        workflow_id: 'wf-lw-purify',
        title: pkg.title,
        question: draft,
        attachments: [
          {
            id: 'att-1',
            source_names: ['合同.pdf'],
            content: '生效合同正文 1,000,000.00 元。\n[Code Image]\n(No text to output)',
            prepared_documents: [{ title: '答辩状 原文', text: '答辩正文 200,000.00 元。\n[Illegible]' }],
          },
        ],
        acceptance: { decision: 'accepted' },
      },
      tmp,
    );
    const mdText = readFileSync(join(out.caseDir, 'workspace', 'confuser', 'contract_v1_draft.md'), 'utf8');
    expect(mdText).toContain('1,200,000.00');
    expect(mdText).not.toContain('[Illegible]');
    expect(mdText).not.toContain('No text to output');
    expect(mdText).not.toContain('correct OCR output');

    const briefText = readFileSync(join(out.caseDir, 'workspace', 'core', 'answer_brief.md'), 'utf8');
    expect(briefText).toContain('200,000.00');
    expect(briefText).not.toContain('[Illegible]');

    const docxPath = join(out.caseDir, 'workspace', 'core', 'contract_v2.docx');
    const docXml = execFileSync('unzip', ['-p', docxPath, 'word/document.xml'], { encoding: 'utf8' });
    expect(docXml).toContain('1,000,000.00');
    expect(docXml).not.toContain('Code Image');
    expect(docXml).not.toContain('No text to output');
    expect(existsSync(out.zipPath)).toBe(true);
  });
});
