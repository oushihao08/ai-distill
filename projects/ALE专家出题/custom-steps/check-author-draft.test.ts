/**
 * 被测对象：`projects/ALE专家出题/scripts/check-author-draft.ts`（Step 4 作者沙盒内嵌成品物理预检）。
 * 测试边界：验证合规内嵌 `.xlsx`（写实缓存 + 清痕）通过预检，且能确定性拦截内嵌工作簿使用 `=TEXT(...)`、表头行跨列合并吞没多列头及挂载 `input.json` 清单失配。
 */
import { describe, expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthorDraft } from '../scripts/check-author-draft';
import { ALE_EXPERT_PACKAGE_TAG, runSubprocessCmd, sha256Hex } from '../scripts/contracts';

const OFFICE_LINT_SRC = join(import.meta.dir, '..', 'scripts', 'office_lint.py');

async function buildSampleXlsx(pyBody: string, outPath: string, scrubAndWriteCache = true): Promise<Uint8Array> {
  const res = await runSubprocessCmd('python3', ['-B', '-c', pyBody, outPath], { timeoutMs: 30_000 });
  if (res.status !== 0) throw new Error(`build xlsx failed: ${res.stderr || res.stdout}`);
  if (scrubAndWriteCache) {
    const lint = await runSubprocessCmd(
      'python3',
      ['-B', OFFICE_LINT_SRC, '--write-cache', '--scrub-docprops', '--json', outPath],
      { timeoutMs: 30_000 },
    );
    if (lint.status !== 0) throw new Error(`office_lint write-cache failed: ${lint.stderr || lint.stdout}`);
  }
  return new Uint8Array(await readFile(outPath));
}

function makeValidDraft(xlsxBytes: Uint8Array, manifestFilename = '案卷材料_第01册.pdf', manifestSha?: string) {
  const sha = sha256Hex(xlsxBytes);
  const b64 = Buffer.from(xlsxBytes).toString('base64');
  const rubricItems = Array.from({ length: 20 }, (_, i) => ({
    id: `R${String(i + 1).padStart(2, '0')}`,
    score: 5,
    target_and_points: `核定项第${i + 1}条（5分）`,
    pass_criteria: '准确算出核定结果300.00元。',
    professional_rationale: '依据《民法典》第五百零九条核定。',
    source_location: 'output/核算底稿.xlsx!汇总!B4',
    numeric_and_tolerance: '300.00元，容差±0.05元',
    acceptable_alternatives: '按万元列示0.03万元同等得分',
    failure_candidates: '未按实收冲抵或公式断链判0分',
  }));
  const pkg = {
    schema_version: 'ale_expert_v1',
    task_id: 'ALE-EXP-LEG05-099',
    domain_l1: '法律',
    domain_l2_code: 'LEG-05',
    domain_l2_name: '合同与交易',
    software_version: 'LibreOffice 24.8',
    software_license: '免费/开源',
    os: 'MacOS',
    task_name: '股权交割对价与留置金核定',
    estimated_duration: '主办律师独立完成约四小时',
    task_overview: '委托方拟收购标的公司股权，请依据在卷档案核定交割对价。',
    detailed_requirements: '在 output/核算底稿.xlsx 输出核定计算表，保留两位小数。',
    hidden_difficulties: ['跨表期初与期末余额比对去重'],
    input_material_manifest: [
      {
        index: 1,
        filename: manifestFilename,
        ...(manifestSha ? { sha256: manifestSha } : {}),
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
    question: `任务说明\n${pkg.task_overview}\n\n具体要求\n${pkg.detailed_requirements}`,
    rubric: rubricItems.map((r) => ({ id: r.id, max_score: r.score, criterion: r.pass_criteria })),
    reference_answer: '核定交割对价为300.00元。',
    answer_approach: `推导说明\n<<<${ALE_EXPERT_PACKAGE_TAG}\n${JSON.stringify(pkg)}\n${ALE_EXPERT_PACKAGE_TAG}>>>`,
  };
}

describe('checkAuthorDraft Step-4 embedded OOXML pre-check', () => {
  test('passes clean scrubbed workbook and blocks TEXT(), merged header wipe, and manifest mismatch', async () => {
    const ws = await realpath(await mkdtemp(join(tmpdir(), 'ale-draft-test-')));
    try {
      await mkdir(join(ws, 'skills', 'legal', 'assets'), { recursive: true });
      await mkdir(join(ws, 'input'), { recursive: true });
      await mkdir(join(ws, 'output'), { recursive: true });
      await copyFile(OFFICE_LINT_SRC, join(ws, 'skills', 'legal', 'assets', 'office_lint.py'));
      await writeFile(
        join(ws, 'input', 'input.json'),
        JSON.stringify({
          materials: [{ id: 'm1', name: '附件1' }],
          raw_files: [{ name: '案卷材料_第01册.pdf', path: 'input/raw/案卷材料_第01册.pdf', sha256: '0'.repeat(64), size_bytes: 10 }],
        }),
      );

      // 1. 合规工作簿应通过
      const cleanXlsx = await buildSampleXlsx(
        `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "汇总"
ws["A1"] = "交割核定汇总"
ws["A2"], ws["B2"], ws["C2"], ws["D2"] = "项目", "基数（元）", "扣减（元）", "净额（元）"
ws["A3"], ws["B3"], ws["C3"], ws["D3"] = "对价", 500.0, 200.0, "=B3-C3"
wb.save(sys.argv[1])
`,
        join(ws, 'clean.xlsx'),
      );
      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx)));
      await checkAuthorDraft(ws);

      // 2. 清单文件名失配应被拦截
      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx, '错误文件名.pdf')));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/input_material_manifest/);

      // 3. 公式使用 TEXT() 应被拦截
      const textFormulaXlsx = await buildSampleXlsx(
        `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "汇总"
ws["A2"], ws["B2"], ws["C2"] = "项目", "日期序列", "说明"
ws["A3"], ws["B3"], ws["C3"] = "基准日", 45791, '=TEXT(B3,"yyyy-mm-dd")'
wb.save(sys.argv[1])
`,
        join(ws, 'text_fn.xlsx'),
      );
      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(textFormulaXlsx)));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/TEXT\(\)/);

      // 4. 第 2 行跨 5 列合并吞掉列头应被拦截
      const mergedHeaderXlsx = await buildSampleXlsx(
        `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "汇总"
ws["A1"] = "九期利润表"
ws["A2"] = "年度"
ws.merge_cells("A2:E2")
ws["A3"], ws["B3"], ws["C3"], ws["D3"], ws["E3"] = "2004年", 100, 20, 30, "=B3-C3-D3"
wb.save(sys.argv[1])
`,
        join(ws, 'merged_hdr.xlsx'),
      );
      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(mergedHeaderXlsx)));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/表头行跨/);

      // 5. 中文细则混入日文假名“の”应被拦截
      const kanaDraft = makeValidDraft(cleanXlsx);
      kanaDraft.answer_approach = kanaDraft.answer_approach.replace('准确算出核定结果300.00元', '准确算出核定の一百元');
      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(kanaDraft));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/非中文假名字符/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  test('validates input_material_manifest 1:1 against materials[].path in db_text mode', async () => {
    const ws = await realpath(await mkdtemp(join(tmpdir(), 'ale-draft-dbtext-')));
    try {
      await mkdir(join(ws, 'skills', 'legal', 'assets'), { recursive: true });
      await mkdir(join(ws, 'input'), { recursive: true });
      await mkdir(join(ws, 'output'), { recursive: true });
      await copyFile(OFFICE_LINT_SRC, join(ws, 'skills', 'legal', 'assets', 'office_lint.py'));
      await writeFile(
        join(ws, 'input', 'input.json'),
        JSON.stringify({
          materials: [{ id: 'm1', name: '附件1', path: 'input/attachments/附件1.txt', sha256: 'a'.repeat(64) }],
        }),
      );

      const cleanXlsx = await buildSampleXlsx(
        `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "汇总"
ws["A1"] = "交割核定汇总"
ws["A2"], ws["B2"], ws["C2"], ws["D2"] = "项目", "基数（元）", "扣减（元）", "净额（元）"
ws["A3"], ws["B3"], ws["C3"], ws["D3"] = "对价", 500.0, 200.0, "=B3-C3"
wb.save(sys.argv[1])
`,
        join(ws, 'clean.xlsx'),
      );

      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx, '附件1.txt')));
      await checkAuthorDraft(ws);

      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx, '附件1.txt', 'a'.repeat(64))));
      await checkAuthorDraft(ws);

      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx, '附件1.txt', 'b'.repeat(64))));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/SHA-256/);

      await writeFile(join(ws, 'output', 'result.json'), JSON.stringify(makeValidDraft(cleanXlsx, '错误文件名.docx')));
      await expect(checkAuthorDraft(ws)).rejects.toThrow(/input_material_manifest.*db_text/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});
