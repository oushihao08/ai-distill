/**
 * 文件职责：验证 Step 4 出题端对【材料包组合】的强制感知契约、附件顺序归一、内部黑话拦截及 Step 5 下游单向隔离。
 * 验证边界：确认作者沙盒写入并最终清理 `input/material-bundle.json`，提示词包含 `<材料包组合出题契约>`，摘要感知蓝图变更，公开题面禁现内部组合词，且被测模型输入零泄露。
 */

import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAnswerInput } from '../answer-models/input';
import { runAuthoring } from './executor';
import { inputDigest } from './jobs';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

test('runAuthoring injects material-bundle.json & prompt contract, normalizes attachment_ids, blocks leaked bundle jargon, and isolates Step 5', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-author-exec-'));
  try {
    const att1Text = '甲项目结算核减明细：本金 200 万元。';
    const att2Text = '乙项目垫资申请单：申请额度 150 万元。';
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const bundleContext = {
      bundle_name: '甲乙项目专项垫资统筹包',
      template_key: 'budget_pool_competition',
      member_count: 2,
      estimated_total_pages: 36,
      blueprint: {
        unifying_role: '集团投决会风控负责人',
        shared_constraint: '季度专项垫资池上限 220 万元，按净回收率排定分配顺位',
      },
      attachments: [
        { attachment_name: '附件1', member_position: 1, member_label: '甲项目卷', member_role: '核减虚增利息', estimated_pages: 18, document_titles: ['甲结算单'] },
        { attachment_name: '附件2', member_position: 2, member_label: '乙项目卷', member_role: '核查担保顺位', estimated_pages: 18, document_titles: ['乙申请书'] },
      ],
    };

    let capturedPrompt = '';
    let capturedBundleJson: any = null;
    let capturedAuthorDir = '';

    // 1. 若模型把“材料包组合”写进公开题面，validate 回调必须当场拦截拒绝！
    await expect(
      runAuthoring({
        workspace_path: root,
        root: join(root, 'run-leaked'),
        project_name: '初牛 - 第一期',
        question: '统筹核定测试题',
        materials: [
          { id: id1, sha256: sha(att1Text), text: att1Text },
          { id: id2, sha256: sha(att2Text), text: att2Text },
        ],
        material_bundle: bundleContext,
        project_context: {
          source_digest: sha('skill'),
          files: [{ path: 'skill/SKILL.md', text: '# Skill\n按真实岗位出题' }],
        },
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        execute: (async (task: any) => {
          const badDraft = {
            task_name: '测试任务',
            task_type: '财务核查',
            header: { industry_l1: '金融', industry_l2: '投研', task_form: 'single_round', occupation_l1: '风控', occupation_l2: '总监' },
            question: '请阅读本次材料包组合中的两份文件并计算总额。',
            attachment_ids: [id1, id2],
            rubric: [{ id: 'r1', criterion: '核定准确', max_score: 10 }],
            answer_approach: '逐卷核对',
            reference_answer: '200万',
            answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
          };
          return { result: task.validate(badDraft), session_id: 's1', usage: {}, duration_ms: 10 };
        }) as any,
      }),
    ).rejects.toThrow('内部组合生产术语');

    // 2. 合规题面（即使模型把 attachment_ids 倒序写成 [id2, id1]），成功入库、归一顺序并清理沙盒敏感输入
    const authored = await runAuthoring({
      workspace_path: root,
      root: join(root, 'run-clean'),
      project_name: '初牛 - 第一期',
      question: '季度垫资额度统筹核定',
      materials: [
        { id: id1, sha256: sha(att1Text), text: att1Text },
        { id: id2, sha256: sha(att2Text), text: att2Text },
      ],
      material_bundle: bundleContext,
      project_context: {
        source_digest: sha('skill'),
        files: [{ path: 'skill/SKILL.md', text: '# Skill\n按真实岗位出题' }],
      },
      model: 'gpt-5.4',
      reasoning_effort: 'high',
      execute: (async (task: any) => {
        capturedPrompt = task.prompt;
        capturedAuthorDir = task.directory;
        capturedBundleJson = JSON.parse(await readFile(join(task.directory, 'input', 'material-bundle.json'), 'utf8'));
        const cleanDraft = {
          task_name: '季度专项垫资立项与顺位分配核定',
          task_type: '财务与风控分析',
          header: { industry_l1: '金融', industry_l2: '风控', task_form: 'single_round', occupation_l1: '风控', occupation_l2: '总监' },
          question: '你作为集团投决会风控负责人，请结合本批报审的甲、乙两宗项目案卷（附件1、附件2），在 220 万元总额度内给出核定分配方案。',
          attachment_ids: [id2, id1], // 故意倒序，验证自动归一为 [id1, id2]
          rubric: [{ id: 'r1', criterion: '准确核减甲项目虚增利息并完成额度顺位分配', max_score: 100 }],
          answer_approach: '先核减再按净回收率分配',
          reference_answer: '甲项目核定150万，乙项目核定70万。',
          answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
        };
        return { result: task.validate(cleanDraft), session_id: 's2', usage: {}, duration_ms: 15 };
      }) as any,
    });

    expect(capturedPrompt).toContain('<材料包组合出题契约>');
    expect(capturedPrompt).toContain('【材料包组合】');
    expect(capturedPrompt).toContain('material-bundle.json');
    expect(capturedBundleJson).toMatchObject({
      bundle_name: '甲乙项目专项垫资统筹包',
      template_key: 'budget_pool_competition',
      member_count: 2,
    });
    // 执行结束后沙盒内 material-bundle.json 已自动清理
    await expect(stat(join(capturedAuthorDir, 'input', 'material-bundle.json'))).rejects.toThrow();
    // attachment_ids 已被强制归一为冻结附件顺序 [id1, id2]
    expect(authored.draft.attachment_ids).toEqual([id1, id2]);

    // 3. 验证下游 Step 5 作答组装（单向隔离）：只看到自然题面与 附件1、附件2，零内部组合字段泄露！
    const step5Input = buildAnswerInput(
      {
        question_version: authored.question_version,
        question: authored.draft.question,
        attachment_ids: authored.draft.attachment_ids,
        answer_requirements: authored.draft.answer_requirements,
        material_origin: {
          kind: 'library_v1',
          material_mode: 'redacted',
          bundle_id: '88888888-8888-4888-8888-888888888888',
          package_id: null,
          revision_id: null,
          redaction_id: null,
          snapshot_digest: 'f'.repeat(64),
        },
      },
      [
        { id: id1, kind: 'redacted_markdown', sha256: sha(att1Text), text: att1Text },
        { id: id2, kind: 'redacted_markdown', sha256: sha(att2Text), text: att2Text },
      ],
    );
    expect(step5Input.materials.map((m) => m.name)).toEqual(['附件1', '附件2']);
    expect(JSON.stringify(step5Input.materials)).not.toContain('投决会风控负责人');
    expect(JSON.stringify(step5Input)).not.toContain('material-bundle');
    expect(JSON.stringify(step5Input)).not.toContain('budget_pool_competition');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inputDigest tracks material_bundle blueprint changes without altering single-package digests', () => {
  const baseSingle: any = {
    title: '单包题',
    project_prompt: { workspace_path: '/tmp/ws', skill_path: 'skill', source_digest: 'a'.repeat(64), files: [] },
    material_origin: {
      kind: 'library_v1',
      material_mode: 'redacted',
      package_id: 'p1',
      revision_id: 'r1',
      redaction_id: 'red1',
      snapshot_digest: 'b'.repeat(64),
    },
    materials: [{ id: 'm1', sha256: 'c'.repeat(64) }],
  };
  const dSingle = inputDigest(baseSingle);
  expect(dSingle).toHaveLength(64);

  const bundleA: any = {
    ...baseSingle,
    title: '组合题',
    material_origin: {
      kind: 'library_v1',
      material_mode: 'redacted',
      bundle_id: 'b1',
      package_id: null,
      revision_id: null,
      redaction_id: null,
      snapshot_digest: 'd'.repeat(64),
    },
    material_bundle: {
      bundle_name: '组合1',
      template_key: 'custom',
      member_count: 2,
      estimated_total_pages: 20,
      blueprint: { shared_constraint: '总额100万' },
      attachments: [],
    },
  };
  const bundleB = structuredClone(bundleA);
  bundleB.material_bundle.blueprint.shared_constraint = '总额200万';
  expect(inputDigest(bundleA)).not.toBe(inputDigest(bundleB));
});
