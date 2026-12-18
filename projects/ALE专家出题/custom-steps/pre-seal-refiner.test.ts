/**
 * 被测对象：`projects/ALE专家出题/scripts/pre-seal-refiner.ts`（步骤 4 封包前内置零记忆预审与原位修补闭环）。
 * 测试边界：使用注入的确定性 mock 审查器与修补执行器，验证：① 默认连续两轮独立 Accept(100/100) 时零修补调用直接放行；② 首轮 Accept 但复核第 2 轮拦截出 Revise 时仍触发原位修补并挂载 pre_seal_audit，直至修补后连续两轮独立 Accept(100/100) 才返回终稿并清理临时目录。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALE_EXPERT_PACKAGE_TAG, runSubprocessCmd, sha256Hex } from '../scripts/contracts';
import { refineAleExpertDraftBeforeSeal } from '../scripts/pre-seal-refiner';

const OFFICE_LINT_SRC = join(import.meta.dir, '..', 'scripts', 'office_lint.py');

async function buildCleanXlsx(outPath: string, totalFormula = '=B3-C3'): Promise<Uint8Array> {
  const py = `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "汇总"
ws["A1"] = "核定汇总"
ws["A2"], ws["B2"], ws["C2"], ws["D2"] = "项目", "基数（元）", "扣减（元）", "净额（元）"
ws["A3"], ws["B3"], ws["C3"], ws["D3"] = "对价", 500.0, 200.0, "${totalFormula}"
wb.save(sys.argv[1])
`;
  const r = await runSubprocessCmd('python3', ['-B', '-c', py, outPath], { timeoutMs: 20_000 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  const l = await runSubprocessCmd(
    'python3',
    ['-B', OFFICE_LINT_SRC, '--write-cache', '--scrub-docprops', '--json', outPath],
    { timeoutMs: 20_000 },
  );
  if (l.status !== 0) throw new Error(l.stderr || l.stdout);
  return new Uint8Array(await readFile(outPath));
}

function makeDraft(xlsxBytes: Uint8Array, taskOverview: string) {
  const sha = sha256Hex(xlsxBytes);
  const b64 = Buffer.from(xlsxBytes).toString('base64');
  const rubricItems = Array.from({ length: 20 }, (_, i) => ({
    id: `R${String(i + 1).padStart(2, '0')}`,
    score: 5,
    target_and_points: `核定项第${i + 1}条（5分）`,
    pass_criteria: '准确算出核定净额300.00元。',
    professional_rationale: '依据现行民商事法律核定。',
    source_location: 'output/核算底稿.xlsx!汇总!D3',
    numeric_and_tolerance: '300.00元，容差±0.05元',
    acceptable_alternatives: '以万元列示0.03万元同等得分',
    failure_candidates: '未按实收冲抵或公式错误判0分',
  }));
  const pkg = {
    schema_version: 'ale_expert_v1',
    task_id: 'ALE-EXP-LEG05-088',
    domain_l1: '法律',
    domain_l2_code: 'LEG-05',
    domain_l2_name: '合同与交易',
    software_version: 'LibreOffice 24.8',
    software_license: '免费/开源',
    os: 'MacOS',
    task_name: '股权交割对价与留置金核定',
    estimated_duration: '主办律师独立完成约四小时',
    task_overview: taskOverview,
    detailed_requirements: '在 output/核算底稿.xlsx 输出核定计算表。',
    hidden_difficulties: ['跨表期初与期末余额比对去重'],
    input_material_manifest: [
      {
        index: 1,
        filename: '案卷材料_第01册.pdf',
        content_summary: '工商内档与历年财务报表',
        business_usage: '核对实收资本与往来余额',
        source_and_redaction_note: '真实业务档案一致性化名处理',
      },
    ],
    starter_project_files: [],
    reference_files: [
      {
        path: 'output/核算底稿.xlsx',
        sha256: sha,
        content_base64: b64,
      },
    ],
    rubric_items: rubricItems,
  };
  return {
    task_name: pkg.task_name,
    task_type: '法律-合同与交易（LEG-05）',
    header: {
      industry_l1: '法律',
      industry_l2: '合同与交易',
      task_form: 'single_round',
      occupation_l1: '法律服务',
      occupation_l2: '并购律师',
    },
    question: `任务说明\n${pkg.task_overview}\n\n具体要求\n${pkg.detailed_requirements}`,
    attachment_ids: ['att-1'],
    rubric: rubricItems.map((r) => ({ id: r.id, max_score: r.score, criterion: r.pass_criteria })),
    reference_answer: '核定交割对价为300.00元。',
    answer_approach: `推导说明\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(pkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
    answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
  };
}

describe('refineAleExpertDraftBeforeSeal', () => {
  test('returns immediately on Accept(100/100) and performs in-place surgical repair on Revise', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ale-refiner-test-')));
    try {
      const authorDir = join(root, 'author');
      await mkdir(join(authorDir, 'input'), { recursive: true });
      await mkdir(join(authorDir, 'output'), { recursive: true });
      const xlsxBytes = await buildCleanXlsx(join(root, 'ref.xlsx'));
      const rawPdf = new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF\n'));
      const rawPdfSha = sha256Hex(rawPdf);
      const draftV1 = makeDraft(xlsxBytes, '初稿说明');
      const draftV2 = makeDraft(xlsxBytes, '修补后清洁定稿说明');

      const allPassedItems = Array.from({ length: 20 }, (_, i) => ({
        id: `R${String(i + 1).padStart(2, '0')}`,
        passed: true,
        evidence: 'ok',
      }));

      // 1. 首稿单轮 3 路零清单红队并行全部 Accept(100/100) -> 零修补调用直接放行（共 3 次红队调用）
      let acceptReviewCalls = 0;
      let repairCalls = 0;
      const outAccept = await refineAleExpertDraftBeforeSeal(
        {
          draft: draftV1,
          options: {
            workspace_path: root,
            root,
            question: '测试',
            materials: [{ id: 'att-1', sha256: '0'.repeat(64), text: 'test' }],
            raw_files: [{ name: '案卷材料_第01册.pdf', sha256: rawPdfSha, bytes: rawPdf }],
            model: 'gemini-4-hydrogen',
            reasoning_effort: 'high',
            provider: 'agy',
          },
          authorDirectory: authorDir,
          useCleanroom: false,
          workspace: root,
          schema: {},
          execute: async () => {
            throw new Error('must not call memoized ctx.execute');
          },
          validate: (v) => v,
        },
        {
          refinerRunner: async () => {
            repairCalls += 1;
            return { result: draftV2, session_id: 's1', usage: null, duration_ms: 1 } as any;
          },
          reviewerRunner: async () => {
            acceptReviewCalls += 1;
            return {
              result: {
                deep_review: { verdict: 'Accept', red_card_hits: [], yellow_card_hits: [], defect_details: [] },
                reference_items: allPassedItems,
              },
              session_id: `rev-${acceptReviewCalls}`,
              usage: null,
              duration_ms: 1,
            } as any;
          },
        },
      );
      expect(acceptReviewCalls).toBe(3);
      expect(repairCalls).toBe(0);
      expect(outAccept).toBe(draftV1);

      // 2. 首稿 3 路红队中 1 路检出 Revise -> 挂载 pre_seal_audit 并触发原位修补 -> 第 2 轮 3 路红队全 Accept(100/100) 后封包
      let reviewCount = 0;
      let sawAuditReport = false;
      let sawUnpackedRef = false;
      const outRepaired = await refineAleExpertDraftBeforeSeal(
        {
          draft: draftV1,
          options: {
            workspace_path: root,
            root,
            question: '测试',
            materials: [{ id: 'att-1', sha256: '0'.repeat(64), text: 'test' }],
            raw_files: [{ name: '案卷材料_第01册.pdf', sha256: rawPdfSha, bytes: rawPdf }],
            model: 'gemini-4-hydrogen',
            reasoning_effort: 'high',
            provider: 'agy',
          },
          authorDirectory: authorDir,
          useCleanroom: false,
          workspace: root,
          schema: {},
          execute: async () => {
            throw new Error('must not call memoized ctx.execute');
          },
          validate: (v) => v,
        },
        {
          refinerRunner: async () => {
            repairCalls += 1;
            const auditFile = join(authorDir, 'input', 'pre_seal_audit', 'stage1_pre_audit.json');
            const refFile = join(authorDir, 'input', 'pre_seal_audit', 'unpacked', '参考结果', '核算底稿.xlsx');
            sawAuditReport = existsSync(auditFile);
            sawUnpackedRef = existsSync(refFile);
            return { result: draftV2, session_id: 's2', usage: null, duration_ms: 1 } as any;
          },
          reviewerRunner: async (task: any) => {
            reviewCount += 1;
            const isFactsSlot = String(task.directory || '').includes('_facts');
            if (reviewCount <= 3 && isFactsSlot) {
              return {
                result: {
                  deep_review: {
                    verdict: 'Revise',
                    red_card_hits: [],
                    yellow_card_hits: ['复核截获：跨表说明不一致'],
                    defect_details: ['修正跨表说明'],
                  },
                  reference_items: allPassedItems.map((it, idx) =>
                    idx === 0 ? { ...it, passed: false, evidence: 'R01 fail' } : it,
                  ),
                },
                session_id: 'rev-r1-facts',
                usage: null,
                duration_ms: 1,
              } as any;
            }
            return {
              result: {
                deep_review: { verdict: 'Accept', red_card_hits: [], yellow_card_hits: [], defect_details: [] },
                reference_items: allPassedItems,
              },
              session_id: `rev-r2-${reviewCount}`,
              usage: null,
              duration_ms: 1,
            } as any;
          },
        },
      );
      expect(reviewCount).toBe(6);
      expect(repairCalls).toBe(1);
      expect(sawAuditReport).toBe(true);
      expect(sawUnpackedRef).toBe(true);
      expect(outRepaired).toBe(draftV2);
      expect(existsSync(join(authorDir, 'input', 'pre_seal_audit'))).toBe(false);

      // 3. 验证 Biology 生命科学领域触发垂类专属防伪修补守则
      const bioPkg = JSON.parse(JSON.stringify(makeDraft(xlsxBytes, '生物科学初稿')));
      const bioTagStart = bioPkg.answer_approach.indexOf(`<<<${ALE_EXPERT_PACKAGE_TAG}\n`) + ALE_EXPERT_PACKAGE_TAG.length + 4;
      const bioTagEnd = bioPkg.answer_approach.lastIndexOf(`\n${ALE_EXPERT_PACKAGE_TAG}>>>`);
      const parsedBioPkg = JSON.parse(bioPkg.answer_approach.slice(bioTagStart, bioTagEnd));
      parsedBioPkg.domain_l1 = 'Biology';
      parsedBioPkg.domain_l2_code = 'BIO-01';
      parsedBioPkg.domain_l2_name = '基因组与序列分析';
      bioPkg.answer_approach = `生物推导\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(parsedBioPkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`;

      let observedBioRepairPrompt = '';
      let bioReviews = 0;
      await refineAleExpertDraftBeforeSeal(
        {
          draft: bioPkg,
          options: {
            workspace_path: root,
            root,
            question: '测试生命科学',
            materials: [{ id: 'att-1', sha256: '0'.repeat(64), text: 'test' }],
            raw_files: [{ name: '案卷材料_第01册.pdf', sha256: rawPdfSha, bytes: rawPdf }],
            model: 'gemini-4-hydrogen',
            reasoning_effort: 'high',
            provider: 'agy',
          },
          authorDirectory: authorDir,
          useCleanroom: false,
          workspace: root,
          schema: {},
          execute: async () => {
            throw new Error('must not execute');
          },
          validate: (v) => v,
        },
        {
          refinerRunner: async (task: any) => {
            observedBioRepairPrompt = String(task.prompt || '');
            return { result: bioPkg, session_id: 's-bio', usage: null, duration_ms: 1 } as any;
          },
          reviewerRunner: async (task: any) => {
            bioReviews += 1;
            if (bioReviews <= 3 && String(task.directory || '').includes('_spec')) {
              return {
                result: {
                  deep_review: {
                    verdict: 'Revise',
                    red_card_hits: [],
                    yellow_card_hits: ['生物统计自由度疑似伪重复'],
                    defect_details: ['修正自由度边界'],
                  },
                  reference_items: allPassedItems,
                },
                session_id: 'bio-r1',
                usage: null,
                duration_ms: 1,
              } as any;
            }
            return {
              result: {
                deep_review: { verdict: 'Accept', red_card_hits: [], yellow_card_hits: [], defect_details: [] },
                reference_items: allPassedItems,
              },
              session_id: `bio-ok-${bioReviews}`,
              usage: null,
              duration_ms: 1,
            } as any;
          },
        },
      );
      expect(observedBioRepairPrompt).toContain('生命科学垂类生物学家仿真与 0 红 0~1 黄收敛守则');
      expect(observedBioRepairPrompt).not.toContain('法律深度');

      // 4. 验证 0 红 1 黄 100 分收敛策略：第 1-2 轮不放行、必触发原位修补；第 3 轮起三路并发合并仅余 <=1 黄且 100/100 即收敛，>=2 黄绝不放行
      let convergenceReviews = 0;
      let convergenceRepairs = 0;
      await refineAleExpertDraftBeforeSeal(
        {
          draft: bioPkg,
          options: {
            workspace_path: root,
            root,
            question: '测试收敛门禁',
            materials: [{ id: 'att-1', sha256: '0'.repeat(64), text: 'test' }],
            raw_files: [{ name: '案卷材料_第01册.pdf', sha256: rawPdfSha, bytes: rawPdf }],
            model: 'gemini-4-hydrogen',
            reasoning_effort: 'high',
            provider: 'agy',
          },
          authorDirectory: authorDir,
          useCleanroom: false,
          workspace: root,
          schema: {},
          execute: async () => {
            throw new Error('must not execute');
          },
          validate: (v) => v,
        },
        {
          maxRounds: 5,
          refinerRunner: async () => {
            convergenceRepairs += 1;
            return { result: bioPkg, session_id: `conv-rep-${convergenceRepairs}`, usage: null, duration_ms: 1 } as any;
          },
          reviewerRunner: async (task: any) => {
            convergenceReviews += 1;
            const roundCalls = convergenceReviews;
            const isSpec = String(task.directory || '').includes('_spec');
            const isFacts = String(task.directory || '').includes('_facts');
            // Round 1 (calls 1-3): 0 red, 1 yellow -> must NOT settle yet, trigger repair #1
            if (roundCalls <= 3 && isSpec) {
              return {
                result: {
                  deep_review: {
                    verdict: 'Revise',
                    red_card_hits: [],
                    yellow_card_hits: ['次级表述微调'],
                    defect_details: ['微调表述'],
                  },
                  reference_items: allPassedItems,
                },
                session_id: 'conv-r1',
                usage: null,
                duration_ms: 1,
              } as any;
            }
            // Round 2 (calls 4-6): 0 red, 2 yellow across redteams -> must NOT settle, trigger repair #2
            if (roundCalls > 3 && roundCalls <= 6 && (isSpec || isFacts)) {
              return {
                result: {
                  deep_review: {
                    verdict: 'Revise',
                    red_card_hits: [],
                    yellow_card_hits: [isSpec ? '黄牌一' : '黄牌二'],
                    defect_details: ['消除捆绑'],
                  },
                  reference_items: allPassedItems,
                },
                session_id: `conv-r2-${roundCalls}`,
                usage: null,
                duration_ms: 1,
              } as any;
            }
            // Round 3 (calls 7-9): 0 red, 1 yellow, 100 ref -> settles cleanly
            if (roundCalls > 6 && isSpec) {
              return {
                result: {
                  deep_review: {
                    verdict: 'Revise',
                    red_card_hits: [],
                    yellow_card_hits: ['仅余 1 条轻微次级表述提醒'],
                    defect_details: [],
                  },
                  reference_items: allPassedItems,
                },
                session_id: `conv-r3-${roundCalls}`,
                usage: null,
                duration_ms: 1,
              } as any;
            }
            return {
              result: {
                deep_review: { verdict: 'Accept', red_card_hits: [], yellow_card_hits: [], defect_details: [] },
                reference_items: allPassedItems,
              },
              session_id: `conv-ok-${roundCalls}`,
              usage: null,
              duration_ms: 1,
            } as any;
          },
        },
      );
      expect(convergenceRepairs).toBe(2);
      expect(convergenceReviews).toBe(9);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
