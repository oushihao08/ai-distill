/**
 * 文件职责：验证一等公民【材料包组合】（library_bundles）的结构化名置换、锁序、成员永久占用防重及多附件 Project Cage DOCX 投影。
 * 验证边界：覆盖表格脚注/标题/hidden_texts 同步替换不复活剧透、Work 禁组合拦截、跨期部分成员重叠拦截、submitted 状态拦截及多成员独立 DOCX 生成。
 */

import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { documentBlocksToText } from '../materials/pdf';
import { preparationBlocks, visiblePreparedDocuments, preparationUnits } from '../../shared/material-preparation-result';
import { applyBundleAliasOverridesToMember } from '../../shared/material-bundle';
import { resolveCagedInputMaterials } from '../project-cage/deterministic-materials';
import { readQuestionMaterials } from '../question-materials';
import { installLibraryBlob } from './storage';
import { createLibraryBundle, createLibraryBundleQuestion, inspectBundleCandidates, loadLibraryBundle } from './bundles';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

const pkgA = '11111111-1111-4111-8111-111111111111';
const pkgB = '22222222-2222-4222-8222-222222222222';
const revA = 'aaaaaaaa-1111-4111-8111-111111111111';
const revB = 'bbbbbbbb-2222-4222-8222-222222222222';
const redA = 'cccccccc-1111-4111-8111-111111111111';
const redB = 'dddddddd-2222-4222-8222-222222222222';
const projChuniu = '55555555-5555-4555-8555-555555555555';
const projWork = '66666666-6666-4666-8666-666666666666';
const groupId = '77777777-7777-4777-8777-777777777777';
const bundleId = '88888888-8888-4888-8888-888888888888';
const bundleLinkId = '99999999-9999-4999-8999-999999999999';

test('applyBundleAliasOverridesToMember keeps block projection, table footnotes, titles and hidden_texts 100% consistent', () => {
  const blocks: any[] = [
    { id: 'h1', kind: 'heading', level: 1, text: '王建国借款合同纠纷卷' },
    { id: 'p1', kind: 'paragraph', text: '申请人王建国依据（2024）渝01执**38号申请执行。' },
    { id: 'p_spoiler', kind: 'paragraph', text: '本院终审裁定：王建国胜诉获赔50万元。' },
    {
      id: 't1',
      kind: 'table',
      caption: '王建国债权明细表',
      rows: [{ cells: [{ text: '债权人：王建国' }, { text: '案号：**38号' }] }],
      footnotes: ['注：经核对王建国原件无误'],
    },
  ];
  const pageText = documentBlocksToText(blocks);
  const redactedIndex = {
    format: 'redacted-index-v2',
    redacted_sha256: sha(pageText),
    materials: [
      {
        material_id: 'f1',
        markdown: pageText,
        document: { format: 'redacted-structure-v1', pages: [{ page: 1, text: pageText, blocks }] },
        structure_sha256: sha(JSON.stringify({ format: 'redacted-structure-v1', pages: [{ page: 1, text: pageText, blocks }] })),
      },
    ],
    pages: [{ material_id: 'f1', page: 1, text: pageText }],
    prepared_documents: [
      {
        id: 'doc_1',
        title: '王建国借款合同纠纷卷',
        text: pageText,
        document: { format: 'redacted-structure-v1', pages: [{ page: 1, blocks: structuredClone(blocks) }] },
        segments: [{ file_id: 'f1', page: 1, start: 0, end: pageText.length }],
      },
    ],
  };

  const preparationResult: any = {
    format: 'material-preparation-v2',
    package_summary: '王建国执行案摘要',
    documents: [
      {
        id: 'doc_1',
        title: '王建国借款合同纠纷卷',
        document_type: '申请书',
        tags: ['执行'],
        summary: '王建国追偿',
        notes: '案号**38号',
        visibility: 'visible',
        visibility_reason: '',
        block_ids: preparationBlocks(preparationUnits(redactedIndex)).map((b) => b.id),
        hidden_texts: [{ source_text: '本院终审裁定：王建国胜诉获赔50万元。', reason: '泄题裁判结论' }],
      },
    ],
    combinations: [
      {
        id: 'c1',
        core_work: '核算王建国债权',
        direction: '执行审查',
        party: '王建国代理律师',
        document_ids: ['doc_1'],
        scenes: [{ scene: '王建国执行分配', as_of: '依据**38号' }],
        deliverables: ['王建国债权核定表'],
        notes: '',
      },
    ],
  };

  // 同时包含链式互换边缘场景：王建国 -> 欧阳建邦（长度变化！），**38号 -> **79号
  const out = applyBundleAliasOverridesToMember({
    redactedIndex,
    preparationResult,
    overrides: [
      { before: '王建国', after: '欧阳建邦' },
      { before: '**38号', after: '**79号' },
    ],
    sha256Hex: sha,
  });

  expect(out.markdown).not.toContain('王建国');
  expect(out.markdown).not.toContain('**38号');
  expect(out.markdown).toContain('欧阳建邦');
  expect(out.markdown).toContain('注：经核对欧阳建邦原件无误');
  const matDoc = out.redactedIndex.materials[0].document;
  expect(documentBlocksToText(matDoc.pages[0].blocks)).toBe(out.redactedIndex.materials[0].markdown);
  expect(out.redactedIndex.prepared_documents[0].title).toBe('欧阳建邦借款合同纠纷卷');

  // 关键验证：经过长度变化的置换后，hidden_texts 仍然精准命中并隐藏泄题段落，绝不复活！
  const visibleDocs = visiblePreparedDocuments(out.preparationResult!, preparationUnits(out.redactedIndex));
  expect(visibleDocs).toHaveLength(1);
  expect(visibleDocs[0]!.text).toContain('申请人欧阳建邦依据（2024）渝01执**79号申请执行。');
  expect(visibleDocs[0]!.text).not.toContain('胜诉获赔50万元');
});

test('loadLibraryBundle blocks allow_bundle=false projects, enforces ASC lock order, and rejects overlapping member uses', async () => {
  const lockQueries: string[] = [];
  let pkgBUsedInOtherPhase = false;
  let pkgASubmittedInSamePhase = false;

  const makePool = (targetProjectId: string, parentName: string) => {
    const query = async (sql: string, values: any[] = []) => {
      if (sql.includes('FOR UPDATE')) lockQueries.push(`${sql.trim().slice(0, 65)} | ${JSON.stringify(values)}`);
      if (sql.includes('FROM ai_distill.library_bundles WHERE id = $1')) {
        return {
          rows: [
            {
              id: bundleId,
              name: '双包组合',
              original_first: true,
              material_mode: 'original',
              processing_mode: 'original',
              member_count: 2,
              estimated_page_count: 32,
              deleted_at: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_distill.library_bundle_members')) {
        // 故意按逆序返回 package_id（pkgB 在前，pkgA 在后），验证服务端仍按 UUID 升序加锁与认领！
        return {
          rows: [
            { bundle_id: bundleId, position: 1, package_id: pkgB, revision_id: revB, extraction_job_id: 'ext-b', redaction_id: null },
            { bundle_id: bundleId, position: 2, package_id: pkgA, revision_id: revA, extraction_job_id: 'ext-a', redaction_id: null },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('FROM ai_distill.library_packages WHERE id = ANY')) {
        expect(values[0]).toEqual([pkgA, pkgB]); // 严格升序！
        return {
          rows: [
            { id: pkgA, name: '包A', deleted_at: null },
            { id: pkgB, name: '包B', deleted_at: null },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('FROM ai_distill.projects WHERE id = $1 FOR UPDATE')) {
        return {
          rows: [
            {
              id: targetProjectId,
              name: `${parentName} - 第一期`,
              parent_name: parentName,
              material_load_policy: null,
              material_backend: 'library_v1',
              deleted_at: null,
              project_group_id: groupId,
              phase_name: '第一期',
              phase_no: 1,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_distill.project_step_configs')) {
        return { rows: [{ config: { material_processing_mode: 'aliases' } }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO ai_distill.project_library_bundles')) {
        return { rows: [{ id: bundleLinkId, project_id: targetProjectId, bundle_id: bundleId, position: 1, lock_version: 1 }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.project_library_bundles')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT rev.id, rev.source_info')) {
        return { rows: [{id:revA,source_info:{extraction_job_id:'ext-ab'},redaction_id:redB}], rowCount:1 };
      }
      if (sql.includes('SELECT b.sha256,b.size_bytes FROM ai_distill.library_files')) {
        const isA = values[0] === pkgA;
        return { rows: [{ sha256: (isA ? 'a' : 'b').repeat(64), size_bytes: 100 }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.project_material_uses u') && sql.includes('FOR UPDATE OF u')) {
        const currentPkg = values[1];
        if (currentPkg === pkgB && pkgBUsedInOtherPhase) {
          return {
            rows: [{ id: 'use-other', owner_phase_id: 'other-phase', package_id: pkgB, phase_name: '旧期', status: 'in_use' }],
            rowCount: 1,
          };
        }
        if (currentPkg === pkgA && pkgASubmittedInSamePhase) {
          return {
            rows: [{ id: 'use-sub', owner_phase_id: targetProjectId, package_id: pkgA, phase_name: '第一期', status: 'submitted' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO ai_distill.project_material_uses')) {
        return { rows: [{ id: `use-${values[2]}`, package_id: values[2], status: 'in_use' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    return { connect: async () => ({ query, release() {} }), query } as unknown as Pool;
  };

  // 1. Work法律全场景 默认禁止加载材料包组合
  await expect(loadLibraryBundle(makePool(projWork, 'Work法律全场景'), projWork, bundleId)).rejects.toThrow('禁止加载【材料包组合】');

  // 2. 成员包 B 已在同主项目其他期次占用 -> 拦截回滚
  pkgBUsedInOtherPhase = true;
  await expect(loadLibraryBundle(makePool(projChuniu, '初牛'), projChuniu, bundleId)).rejects.toThrow('不能在本项目其他期次重复加载');

  // 3. 成员包 A 在同期次已提交 -> claimMaterialUse 拦截回滚
  pkgBUsedInOtherPhase = false;
  pkgASubmittedInSamePhase = true;
  await expect(loadLibraryBundle(makePool(projChuniu, '初牛'), projChuniu, bundleId)).rejects.toThrow('该材料已提交');

  // 4. 全部成员干净可用 -> 初牛成功加载并为全部成员登记永久占用
  pkgASubmittedInSamePhase = false;
  lockQueries.length = 0;
  const loaded = await loadLibraryBundle(makePool(projChuniu, '初牛'), projChuniu, bundleId);
  expect(loaded).toMatchObject({ id: bundleLinkId, bundle_id: bundleId, reused: false });
  expect(lockQueries[0]).toContain('FROM ai_distill.library_bundles');
  expect(lockQueries[1]).toContain('FROM ai_distill.library_packages');
  expect(lockQueries[2]).toContain('FROM ai_distill.project_groups');
});

test.each([false, true])('creates version=4 question and independent DOCX volumes (original_first=%j)', async (whole) => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-question-cage-'));
  try {
    const blobA = await installLibraryBlob(root, new TextEncoder().encode('原件A'), 'text/plain', 'local');
    const blobB = await installLibraryBlob(root, new TextEncoder().encode('原件B'), 'text/plain', 'local');
    const textA = '甲项目应收款本金 120 万元，逾期利息 15 万元。';
    const textB = '乙供应商采购合同违约金上限 30 万元，质保金 **38号。';
    const docA = JSON.stringify({
      version: 1,
      source_sha256: blobA.sha256,
      pages: [{ page: 1, text: textA, structure: [{ id: 'a1', kind: 'paragraph', text: textA }], method: 'ocr', issues: [] }],
    });
    const docB = JSON.stringify({
      version: 1,
      source_sha256: blobB.sha256,
      pages: [{ page: 1, text: textB, structure: [{ id: 'b1', kind: 'paragraph', text: textB }], method: 'ocr', issues: [] }],
    });
    const idxA = JSON.stringify({
      format: 'redacted-index-v2',
      redacted_sha256: sha(textA),
      pages: [{ material_id: 'file-a', page: 1, text: textA }],
      materials: [{ material_id: 'file-a', markdown: textA, document: { format: 'redacted-structure-v1', pages: [{ page: 1, blocks: [{ id: 'a1', kind: 'paragraph', text: textA }] }] } }],
      prepared_documents: [{ id: 'doc_1', title: '甲项目结算函', text: textA, document: { format: 'redacted-structure-v1', pages: [{ page: 1, blocks: [{ id: 'a1', kind: 'paragraph', text: textA }] }] } }],
    });
    const idxB = JSON.stringify({
      format: 'redacted-index-v2',
      redacted_sha256: sha(textB),
      pages: [{ material_id: 'file-b', page: 1, text: textB }],
      materials: [{ material_id: 'file-b', markdown: textB, document: { format: 'redacted-structure-v1', pages: [{ page: 1, blocks: [{ id: 'b1', kind: 'paragraph', text: textB }] }] } }],
      prepared_documents: [{ id: 'doc_1', title: '乙供应商合同', text: textB, document: { format: 'redacted-structure-v1', pages: [{ page: 1, blocks: [{ id: 'b1', kind: 'paragraph', text: textB }] }] } }],
    });

    const savedArtifacts: any[] = [];
    let savedSourceRow: any = null;
    const bundleDigest = 'e'.repeat(64);
    const files = [
      { member_position: 1, file_id: 'whole-a', source_file_id: 'file-a' },
      { member_position: 2, file_id: 'whole-b', source_file_id: 'file-b' },
    ];
    const docs = [
      { id: 'receipt', title: '收款回单', text: '甲公司收款', segments: [{file_id: 'whole-a'}] },
      { id: 'review', title: '复核结果', text: '审批结论', segments: [{file_id: 'whole-a'}] },
      { id: 'invoice', title: '第二卷发票', text: '乙公司开票', segments: [{file_id: 'whole-b'}] },
    ];
    const combined = docs.map(doc => doc.text).join('\n\n');
    const index = JSON.stringify({
      format: 'redacted-index-v2', redacted_sha256: sha(combined),
      materials: files.map(file => ({material_id: file.file_id})), prepared_documents: docs,
    });

    const query = async (sql: string, values: any[] = []) => {
      if (whole && sql.includes('SELECT rev.id, rev.source_info')) {
        expect(values).toEqual([bundleId, 'whole-redaction']);
        return {rows: [{id: 'whole-revision', source_info: {files, extraction_job_id: 'whole-extract'}, redaction_id: 'whole-redaction'}]};
      }
      if (whole && sql.includes('SELECT i.text_content AS index_text')) {
        expect(values).toEqual(['whole-redaction', bundleId, 'whole-revision', 'whole-extract']);
        return {rows: [{index_text: index, index_sha: sha(index), markdown: combined, markdown_sha: sha(combined)}]};
      }
      if (whole && sql.includes('SELECT e.id, r.file_count')) return {rows: [{id: values[2], file_count: 1}]};
      if (whole && sql.includes('FROM ai_distill.library_preparations p')) {
        return {rows: [{id: 'whole-prep', name: '初牛', result: {
          format: 'material-preparation-v2',
          documents: docs.map((doc, i) => ({
            id: doc.id, title: doc.title, visibility: i === 1 ? 'hidden' : 'visible', block_ids: [`u${i+1}p1b1`],
          })),
        }}]};
      }
      if (sql.includes('SELECT bundle_id FROM ai_distill.project_library_bundles')) {
        return { rows: [{ bundle_id: bundleId }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT question_tags FROM ai_distill.projects')) {
        return { rows: [{ question_tags: ['财务审计'] }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.question_library_sources WHERE project_id = $1 AND request_key = $2')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM ai_distill.library_bundles WHERE id = $1')) {
        return {
          rows: [
            {
              id: bundleId,
              name: '甲乙双卷统筹审计包-L4',
              material_mode: 'redacted',
              processing_mode: 'aliases',
              template_key: 'budget_pool_competition',
              blueprint: { unifying_role: '集团风控总监', shared_constraint: '总拨款上限100万' },
              alias_overrides: [{ member_position: 2, before: '**38号', after: '**99号', reason: '尾号消歧' }],
              member_count: 2,
              estimated_page_count: 28,
              bundle_digest: bundleDigest,
              ...(whole ? {
                original_first: true, material_mode: 'original', processing_mode: 'original', alias_overrides: [],
                template_key: 'private-key', blueprint: {unifying_role: '原名角色', target_level: 'L4+', notes: '原文备注'},
              } : {}),
              deleted_at: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_distill.library_bundle_members WHERE bundle_id = $1')) {
        return {
          rows: [
            { position: 1, package_id: pkgA, revision_id: revA, extraction_job_id: 'ext-a', redaction_id: whole ? null : redA, member_label: '甲项目卷', member_role: '核减逾期利息', estimated_page_count: 14 },
            { position: 2, package_id: pkgB, revision_id: revB, extraction_job_id: 'ext-b', redaction_id: whole ? null : redB, member_label: '乙合同卷', member_role: '核查违约金上限', estimated_page_count: 14 },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('FROM ai_distill.library_packages WHERE id = ANY')) {
        return { rows: [{ id: pkgA, name: '包A', deleted_at: null }, { id: pkgB, name: '包B', deleted_at: null }], rowCount: 2 };
      }
      if (sql.includes('FROM ai_distill.projects WHERE id = $1')) {
        return {
          rows: [{ id: projChuniu, name: '初牛 - 第一期', parent_name: '初牛', material_load_policy: null, material_backend: 'library_v1', question_tags: ['财务审计'], deleted_at: null, project_group_id: groupId }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_distill.project_step_configs')) {
        return { rows: [{ config: { material_processing_mode: 'aliases' } }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.project_library_bundles WHERE id = $1')) {
        return { rows: [{ id: bundleLinkId, project_id: projChuniu, bundle_id: bundleId, selected_redaction_id: whole ? 'whole-redaction' : null, lock_version: 1, removed_at: null }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.project_library_bundle_uses')) {
        return { rows: [{ package_id: pkgA, material_use_id: 'u1' }, { package_id: pkgB, material_use_id: 'u2' }], rowCount: 2 };
      }
      if (sql.includes('FROM ai_distill.project_material_uses WHERE id=$1')) {
        return { rows: [{ id: values[0], package_id: values[0] === 'u1' ? pkgA : pkgB, owner_phase_id: projChuniu, status: 'in_use' }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.library_redactions r')) {
        const isA = values[0] === redA;
        const txt = isA ? textA : textB;
        const idx = isA ? idxA : idxB;
        return {
          rows: [{ id: values[0], extraction_job_id: isA ? 'ext-a' : 'ext-b', validation_report: { usable_for_question: true }, markdown: txt, markdown_sha256: sha(txt), redacted_index: idx, index_sha256: sha(idx) }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_distill.library_files f')) {
        const isA = values[0] === revA;
        const blob = isA ? blobA : blobB;
        const doc = isA ? docA : docB;
        const txt = isA ? textA : textB;
        return {
          rows: [{ id: isA ? 'file-a' : 'file-b', original_name: isA ? '甲.pdf' : '乙.pdf', position: 1, redaction_mode: 'model', source_sha256: blob.sha256, source_size_bytes: blob.size_bytes, source_content_type: 'text/plain', source_storage_path: blob.storage_path, source_storage_target: 'local', document_content: doc, document_blob_sha256: sha(doc), document_sha256: sha(txt), document_issues: [] }],
          rowCount: 1,
        };
      }
      if (sql.includes("to_regclass('ai_distill.library_preparations')")) return { rows: [{ available: whole }], rowCount: 1 };
      if (sql.startsWith('INSERT INTO ai_distill.artifacts')) {
        savedArtifacts.push({
          id: values[0],
          workflow_id: values[1],
          kind: values[2] ?? 'private_extracted_pages',
          storage_path: values[3],
          sha256: values[4],
          size_bytes: values[5],
          content: values[6],
          attempt_id: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO ai_distill.steps')) {
        expect(sql).toContain('step_key');
        expect(sql).not.toContain('(id,');
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO ai_distill.question_library_sources')) {
        savedSourceRow = {
          workflow_id: values[0],
          project_id: values[1],
          package_id: null,
          revision_id: null,
          redaction_id: null,
          bundle_id: values[2],
          project_bundle_id: values[3],
          material_mode: values[4],
          source_digest: values[5],
          snapshot_manifest: JSON.parse(values[6]),
          snapshot_digest: values[7],
          markdown_artifact_id: values[8],
          index_artifact_id: values[9],
        };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT p.material_backend,EXISTS')) {
        return { rows: [{ material_backend: 'library_v1', has_library_snapshot: true }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.question_library_sources') && sql.includes('WHERE workflow_id=$1')) {
        return { rows: [savedSourceRow], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.artifacts') && sql.includes('id=ANY')) {
        const wanted = new Set(values[1]);
        return { rows: savedArtifacts.filter((a) => wanted.has(a.id)), rowCount: wanted.size };
      }
      return { rows: [], rowCount: 0 };
    };

    const pool = { connect: async () => ({ query, release() {} }), query } as unknown as Pool;
    const created = await createLibraryBundleQuestion(pool, root, projChuniu, bundleLinkId, {
      request_key: '12345678-1234-4123-8123-123456789abc',
      expected_link_version: 1,
      title: '季度预算顺位分配核查',
      target_level: 'L4',
      question_tags: ['财务审计'],
    });
    expect(created.reused).toBe(false);
    expect(savedSourceRow.snapshot_manifest.version).toBe(4);

    // 读取组合题目材料快照：验证产出 2 个独立附件且 alias_overrides 已生效、无 before 旧词泄露
    const qm = await readQuestionMaterials(pool, created.id, root);
    expect(qm.origin).toMatchObject({ kind: 'library_v1', bundle_id: bundleId, package_id: null });
    expect(qm.attachments).toHaveLength(2);
    expect(qm.model_attachments).toHaveLength(2);
    if (whole) {
      expect(qm.material_bundle).toEqual({
        bundle_name: '组合材料', template_key: 'custom', blueprint: {target_level: 'L4+'},
        member_count: 2, estimated_total_pages: 28,
        attachments: [1, 2].map(position => ({
          attachment_name: `附件${position}`, member_position: position, member_label: `第${position}组独立业务材料`,
          member_role: '', estimated_pages: 14, document_titles: [position === 1 ? '收款回单' : '第二卷发票'],
        })),
      });
      expect(qm.model_attachments!.map(a => a.source_names)).toEqual([['收款回单'], ['第二卷发票']]);
      expect(qm.model_attachments!.map(a => a.prepared_documents!.map(doc => doc.text))).toEqual([['甲公司收款'], ['乙公司开票']]);
      expect(qm.attachments[0]!.content).toBe('甲公司收款\n\n审批结论');
    } else {
      expect(qm.model_attachments![0]!.content).toContain('甲项目应收款本金 120 万元');
      expect(qm.model_attachments![1]!.content).toContain('质保金 **99号');
      expect(qm.model_attachments![1]!.content).not.toContain('**38号');
      expect(qm.material_bundle?.attachments).toHaveLength(2);
      expect(qm.material_bundle?.blueprint.unifying_role).toBe('集团风控总监');
    }

    // 验证 Project Cage（初牛/ALE）直接从两个成员附件生成 2 份字节级不同且各自独立的 DOCX 文件！
    const caged = await resolveCagedInputMaterials(
      undefined,
      qm.model_attachments!.map((att) => ({
        id: att.id,
        sha256: att.sha256,
        text: att.content,
        prepared_documents: att.prepared_documents,
      })),
      { allowedPathPrefixes: ['input/'], emptyErrorLabel: '测试附件为空' },
    );
    expect(caged.map((m) => m.name)).toEqual(['附件1.docx', '附件2.docx']);
    expect(caged[0]!.sha256).not.toBe(caged[1]!.sha256);
    expect(caged[0]!.bytes!.byteLength).toBeGreaterThan(500);
    expect(caged[1]!.bytes!.byteLength).toBeGreaterThan(500);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inspect and create reject a prior redacted declaration even when the new file defaults to model', async () => {
  const files = [{ id: redA, original_name: '新文件.docx', redaction_mode: 'model', declared_elsewhere: true }];
  const pool = {
    query: async () => ({rows: [{id:pkgA, current_revision_id:revA, files, declared_redacted:true}], rowCount:1}),
  } as unknown as Pool;
  await expect(inspectBundleCandidates(pool, {package_ids:[pkgA]})).rejects.toThrow('已声明脱敏');
  await expect(createLibraryBundle(pool, {
    name: '历史同源声明冲突',
    members: [
      {package_id:pkgA,revision_id:revA,extraction_job_id:crypto.randomUUID()},
      {package_id:pkgB,revision_id:revB,extraction_job_id:crypto.randomUUID()},
    ],
  })).rejects.toThrow('同一文件已声明脱敏');
});

test('createLibraryBundle rejects <2 members or duplicate package_id', async () => {
  const dummyPool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }) } as unknown as Pool;
  await expect(
    createLibraryBundle(dummyPool, {
      name: '单包伪组合',
      members: [{ package_id: pkgA, revision_id: revA, redaction_id: redA }],
    }),
  ).rejects.toThrow('2 至 12');

  const first = { package_id: pkgA, revision_id: revA, extraction_job_id: 'eeeeeeee-1111-4111-8111-111111111111' };
  const second = { package_id: pkgB, revision_id: revB, extraction_job_id: 'eeeeeeee-2222-4222-8222-222222222222' };
  await expect(createLibraryBundle(dummyPool, { name: '重复包组合', members: [first, first] }))
    .rejects.toThrow('重复的成员 package_id');
  await expect(createLibraryBundle(dummyPool, { name: '旧模式', material_mode: 'redacted', members: [first, second] }))
    .rejects.toThrow('只能使用基础材料包原文');
  for (const extra of [{redaction_id: redA}, {preparation_id: redB}]) {
    await expect(createLibraryBundle(dummyPool, { name: '混入处理结果', members: [{...first,...extra}, second] }))
      .rejects.toThrow('仅允许基础包原文');
  }

  const assessed: string[] = [];
  const query = async (sql: string, values: any[] = []) => {
    if (sql.includes('FROM ai_distill.library_load_eligibility')) {
      assessed.push(values[1]);
      return { rows: [{ estimated_page_count: 42, load_eligible: true }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_packages WHERE id = ANY')) {
      return { rows: [{ id: pkgA, name: 'A' }, { id: pkgB, name: 'B' }], rowCount: 2 };
    }
    if (sql.includes('SELECT b.sha256,b.size_bytes FROM ai_distill.library_files')) {
      const ch = values[0] === pkgA ? 'a' : 'b';
      return { rows: [{ sha256: ch.repeat(64), size_bytes: 10 }], rowCount: 1 };
    }
    if (sql.includes('SELECT m.position AS member_position')) {
      return { rows: [first,second].map((member,i) => ({
        member_position:i+1, position:1, file_count:1, source_file_id:member.package_id,
        source_document_id:member.revision_id, original_name:'材料.txt', redaction_mode:'model',
        sha256:(i?'b':'a').repeat(64),size_bytes:'10',storage_target:'local',page_count:1,issues:[],
      })), rowCount:2 };
    }
    if (sql.includes('FROM ai_distill.library_bundles lb')) {
      return { rows: [{id:bundleId, name:'AB组合', material_mode:'original', processing_mode:'original',
        member_count:2, estimated_page_count:84, lock_version:1, created_at:new Date(), updated_at:new Date()}], rowCount:1 };
    }
    return {rows:[], rowCount:1};
  };
  const strictSqlPool = {query,connect:async()=>({query,release(){}})} as unknown as Pool;

  await createLibraryBundle(strictSqlPool, { name: 'AB组合', original_first: true, members: [first, second] });
  expect(assessed.sort()).toEqual([first.extraction_job_id, second.extraction_job_id]);
});
