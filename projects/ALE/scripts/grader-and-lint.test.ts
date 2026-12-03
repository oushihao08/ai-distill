/**
 * 被测对象：`projects/ALE/scripts/ale_grader_lib.py`、`office_lint.py`、`delivery.ts` 与 `calibrate.ts`。
 * 验证边界：
 *   1. 纯 Python OOXML+AST 公式求值（跨表、$A$1、区间、t="shared" 共享公式、ROUND 四舍五入、WEEKDAY/EDATE/EOMONTH/WORKDAY 日期顺延、=0 合法零公式 vs 伪公式拦截、probe 微扰动联动、SUMIF/*IFS/INDEX 按需惰性防伪 #CYCLE!、命中行错误透传及 LOOKUP 与 1/(cond) 数组除法习语）；
 *   2. DocxExtractor 三列/四列带备注 Word 表格提取与显式枚举字段提取，不解释自然语言；
 *   3. office_lint.py 零真值/零业务词纯净性、正常回显与 #DIV/0! / 循环引用检出；
 *   4. materializeAleTaskFromDraft 自动打入 tests/ale_grader_lib.py 与 environment/tools/office_lint.py 并通过 CHK-01..05 动态门禁及旧 grade.py 向后兼容。
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as calibration from './order-v2-calibrate';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocx } from '../../../server/document-generation/docx';
import { buildXlsx } from '../../../server/document-generation/xlsx';
import { sha256Hex } from './contracts';
import { materializeAleTaskFromDraft } from './delivery';
import { preflightTask } from './order-v2-calibrate';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const GRADER_LIB_PATH = join(SCRIPTS_DIR, 'ale_grader_lib.py');
const SKILL_GRADER_LIB_PATH = join(SCRIPTS_DIR, '..', 'skill', 'assets', 'ale_grader_lib.py');
const OFFICE_LINT_PATH = join(SCRIPTS_DIR, 'office_lint.py');

describe('ALE 公平提速基建：ale_grader_lib.py 与 office_lint.py 完备单测', () => {
  test('同源与纯净性红线：skill/assets 副本与 scripts 完全同源，office_lint.py 零业务字段/零真值/零私有依赖', async () => {
    const libBytes = await readFile(GRADER_LIB_PATH);
    const skillLibBytes = await readFile(SKILL_GRADER_LIB_PATH);
    expect(sha256Hex(libBytes)).toBe(sha256Hex(skillLibBytes));

    const lintText = await readFile(OFFICE_LINT_PATH, 'utf8');
    expect(lintText).not.toMatch(/ale_grader_lib|rubric|is_key_gate|canary|ground_truth/i);
    expect(lintText).not.toMatch(/本金|利息|敞口|工程款|违约金|徐仕清|曹峰/);
  });

  test('ExcelEvaluator：覆盖跨表、$绝对引用、t="shared" 共享公式、WEEKDAY/EDATE/EOMONTH/SUMIFS、=0 零公式与 probe 微扰动', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-lib-xlsx-'));
    try {
      const pyTestScript = `
import json, sys, zipfile
from pathlib import Path
import openpyxl
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
from ale_grader_lib import ExcelEvaluator, approx_equal

xlsx_path = Path(${JSON.stringify(tmp)}) / "complex.xlsx"
wb = openpyxl.Workbook()
ws_param = wb.active
ws_param.title = "2020-08参数"
ws_param["A1"] = "基准本金"
ws_param["B1"] = 100000
ws_param["A2"] = "年利率"
ws_param["B2"] = "15.4%"
ws_param["A3"] = "起算日"
ws_param["B3"] = "2020-08-22"  # 周六

ws_calc = wb.create_sheet("汇总测算")
# 测试 WEEKDAY 周末顺延（2020-08-22 周六 -> 顺延2天到 2020-08-24 周一 = serial 44067）
ws_calc["A1"] = "顺延后起算日"
ws_calc["B1"] = "=IF(WEEKDAY('2020-08参数'!$B$3, 2)=6, DATEVALUE('2020-08参数'!$B$3)+2, IF(WEEKDAY('2020-08参数'!$B$3, 2)=7, DATEVALUE('2020-08参数'!$B$3)+1, DATEVALUE('2020-08参数'!$B$3)))"
ws_calc["A2"] = "月末到期日"
ws_calc["B2"] = "=EOMONTH(B1, 1)"  # 2020-09-30 = serial 44104
ws_calc["A3"] = "计息天数"
ws_calc["B3"] = "=DAYS(B2, B1)"    # 37 days
ws_calc["A4"] = "核定应付利息（元）"
ws_calc["B4"] = "=ROUND('2020-08参数'!$B$1 * 15.4% * (B3 / 365) + 0.0000001, 2)"
ws_calc["A5"] = "惰性防除零"
ws_calc["B5"] = "=IF(0=0, 2.005, 1/0)"
ws_calc["A6"] = "四舍五入核验"
ws_calc["B6"] = "=ROUND(B5, 2)"    # Excel ROUND(2.005, 2) == 2.01
ws_calc["A7"] = "合法零值项"
ws_calc["B7"] = "=0"
ws_calc["A8"] = "伪公式常量作弊"
ws_calc["B8"] = "=90000+0"
ws_calc["A9"] = "幂与取模符号"
ws_calc["B9"] = "=2^3 + MOD(-7, 3) + SIGN(-5) + INT(-1.2) + TRUNC(-1.9)"  # 8 + 2 - 1 - 2 - 1 = 6
ws_calc["A10"] = "选择与类型函数"
ws_calc["B10"] = "=CHOOSE(2, 10, 25, 40) + IF(AND(ISNUMBER(B6), NOT(ISBLANK(B6))), 5, 0)"  # 25 + 5 = 30
ws_calc["A11"] = "EDATE测试"
ws_calc["B11"] = "=YEAR(EDATE(DATE(2020,1,31), 1))*10000 + MONTH(EDATE(DATE(2020,1,31), 1))*100 + DAY(EDATE(DATE(2020,1,31), 1))"  # 20200229

# 明细表用于测试 t="shared" 共享公式与 SUMIFS / _xlfn.XLOOKUP
ws_rows = wb.create_sheet("明细")
ws_rows.append(["类别", "基数", "系数", "折算额"])
ws_rows.append(["有效", 1000, 0.5, "=B2*$C$2"])
ws_rows.append(["剔除", 2000, 0.5, "=B3*$C$2"])
ws_rows.append(["有效", 3000, 0.5, "=B4*$C$2"])
ws_calc["A12"] = "有效折算合计"
ws_calc["B12"] = '=SUMIFS(明细!D2:D4, 明细!A2:A4, "有效")'
ws_calc["A13"] = "XLOOKUP查找"
ws_calc["B13"] = '=_xlfn.XLOOKUP("剔除", 明细!A2:A4, 明细!B2:B4, 0)'
wb.save(xlsx_path)

# 将 明细!D2:D4 改写为真实 OOXML t="shared" 共享公式验证展开能力
raw_zip = xlsx_path.read_bytes()
patched_path = Path(${JSON.stringify(tmp)}) / "shared_formula.xlsx"
with zipfile.ZipFile(xlsx_path, "r") as zin, zipfile.ZipFile(patched_path, "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == "xl/worksheets/sheet3.xml":
            xml_s = data.decode("utf-8")
            xml_s = xml_s.replace("<f>B2*$C$2</f>", '<f t="shared" ref="D2:D4" si="0">B2*$C$2</f>')
            xml_s = xml_s.replace("<f>B3*$C$2</f>", '<f t="shared" si="0"/>')
            xml_s = xml_s.replace("<f>B4*$C$2</f>", '<f t="shared" si="0"/>')
            data = xml_s.encode("utf-8")
        zout.writestr(item, data)

ev = ExcelEvaluator(patched_path)
assert ev.evaluate_cell("汇总测算", "B3") == 37.0
assert approx_equal(ev.evaluate_cell("汇总测算", "B4"), round(100000 * 0.154 * 37 / 365, 2), abs_tol=1e-6)
assert ev.evaluate_cell("汇总测算", "B6") == 2.01
assert ev.is_live_formula("汇总测算", "B7", allow_zero_literal=True) is True
assert ev.is_live_formula("汇总测算", "B8", allow_zero_literal=True) is False
assert ev.evaluate_cell("汇总测算", "B9") == 6.0
assert ev.evaluate_cell("汇总测算", "B10") == 30.0
assert ev.evaluate_cell("汇总测算", "B11") == 20200229.0
assert ev.evaluate_cell("汇总测算", "B12") == 2000.0
assert ev.evaluate_cell("汇总测算", "B13") == 2000.0
assert ev.collect_formula_errors() == []

# 测试不锁行号与忽略（元）括号的 find_row_metric + probe 微扰动
sh_hit, coord_hit, val_hit, f_hit = ev.find_row_metric("核定应付利息")
assert sh_hit == "汇总测算" and coord_hit == "B4" and f_hit.startswith("=")
base_v, pert_v, delta_v = ev.probe(None, "核定应付利息", {"2020-08参数!B1": 200000})
assert approx_equal(pert_v, round(200000 * 0.154 * 37 / 365, 2), abs_tol=1e-6)
assert delta_v > 1500
print("ALL_PYTHON_ASSERTIONS_PASSED")
`;
      const proc = spawnSync('python3', ['-c', pyTestScript], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain('ALL_PYTHON_ASSERTIONS_PASSED');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('DocxExtractor：表格数值提取与显式枚举字段，散文含义不由代码推断', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-lib-docx-'));
    try {
      const docxPath = join(tmp, 'report.docx');
      const mdContent = [
        '# 专项债权尽调复核报告',
        '',
        '| 核算终点指标 | 核定结果 | 测算口径与证据来源备注 | 单位 |',
        '| --- | --- | --- | --- |',
        '| 核定有效本金（人民币元） | ¥1,250,000.00 | 已剔除附件1第68页重复收据 150,000 元 | 元 |',
        '| 基准日应付利息 | 184,320.55 元 | 按 2020-08-20 前后分段重算 | 元 |',
        '| 建议入账口径 | 【按生效裁判口径登记】。详见第3节关于前手台账冲突之说明。 | 附件1第71页生效证明书 | - |',
        '',
        '补充意见：本项目不予采纳“按前手草稿全额计提”，而应采纳“按终本回款冲抵后余额列示”执行。',
        '',
        '## 签批结论',
        '',
        '☐ 同意报价    ☒ 调价复议    ☐ 暂缓收购',
        '',
        '| 指标 | 金额 | 报价判断 |',
        '| --- | --- | --- |',
        '| 腾徽基准分配额 | 20,560.45 | 仅基准情景达到目标 |',
      ].join('\n');
      await writeFile(docxPath, await buildDocx(mdContent, { style: 'legal' }));

      const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
from ale_grader_lib import DocxExtractor

doc = DocxExtractor(${JSON.stringify(docxPath)})
assert doc.extract_key_number("核定有效本金") == 1250000.0
assert doc.extract_key_number("基准日应付利息") == 184320.55
assert doc.extract_enum_choice("建议入账口径", ["按生效裁判口径登记", "按前手送审口径登记"]) is None
assert doc.extract_enum_choice("补充意见", ["按前手草稿全额计提", "按终本回款冲抵后余额列示"]) is None
assert doc.extract_enum_choice("签批结论", ["同意报价", "调价复议", "暂缓收购"]) is None
assert doc.extract_enum_choice("报价判断", ["两情景均达到目标", "仅基准情景达到目标", "两情景均低于目标"]) == "仅基准情景达到目标"
print("DOCX_OK")
`;
      const proc = spawnSync('python3', ['-c', pyScript], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain('DOCX_OK');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('office_lint.py：正常 .xlsx/.docx 返回退出码 0 并预览重算值，遇到 #DIV/0! 或循环引用返回退出码 1 精准定位', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-office-lint-'));
    try {
      const goodDocx = join(tmp, 'ok.docx');
      await writeFile(goodDocx, await buildDocx('# 标题\n\n| A | B |\n| --- | --- |\n| X | 100 |\n'));

      const mkXlsxPy = `
import openpyxl
from pathlib import Path
p_ok = Path(${JSON.stringify(tmp)}) / "ok.xlsx"
wb1 = openpyxl.Workbook()
ws1 = wb1.active
ws1.title = "Calc"
ws1["A1"] = 120
ws1["A2"] = "=WEEKDAY(DATE(2020,8,20), 2)"
ws1["A3"] = "=ROUND(A1 * 1.15, 2)"
wb1.save(p_ok)

p_bad = Path(${JSON.stringify(tmp)}) / "broken.xlsx"
wb2 = openpyxl.Workbook()
ws2 = wb2.active
ws2["A1"] = "=10/0"
ws2["B1"] = "=B2+1"
ws2["B2"] = "=B1+1"
wb2.save(p_bad)
`;
      expect(spawnSync('python3', ['-c', mkXlsxPy], { encoding: 'utf8' }).status).toBe(0);

      const okRes = spawnSync('python3', [OFFICE_LINT_PATH, join(tmp, 'ok.xlsx'), goodDocx], { encoding: 'utf8' });
      expect(okRes.status).toBe(0);
      expect(okRes.stdout).toContain('Total Formula Errors: 0');
      expect(okRes.stdout).toContain('A3=138 [=ROUND(A1 * 1.15, 2)]');
      expect(okRes.stdout).toContain('[Table #1] 2 rows x 2 cols');

      const badRes = spawnSync('python3', [OFFICE_LINT_PATH, join(tmp, 'broken.xlsx'), '--json'], { encoding: 'utf8' });
      expect(badRes.status).toBe(1);
      const parsed = JSON.parse(badRes.stdout);
      const errCodes = parsed[0].sheets[0].formula_errors.map((e: any) => e.error);
      expect(errCodes).toContain('#DIV/0!');
      expect(errCodes).toContain('#CYCLE!');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('delivery.ts 端到端集成：自动注入 tests/ale_grader_lib.py 与 environment/tools/office_lint.py 并通过 CHK-01..05 动态实测', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-delivery-e2e-'));
    try {
      const inputText = '原始卷宗正文：借款本金 100000 元，表层汇总误记回款 10000 元，第71页银行回单证实实际回款 30000 元。';
      const inputSha = sha256Hex(inputText);

      const conciseGradePy = [
        '#!/usr/bin/env python3',
        'import sys',
        'from pathlib import Path',
        'sys.path.insert(0, str(Path(__file__).resolve().parent))',
        'from ale_grader_lib import DocxExtractor, ExcelEvaluator, GradeReporter, SubCheck, approx_equal, parse_grade_cli_args, verify_frozen_inputs',
        '',
        'EXPECTED_INPUTS = {"附件1.txt": ' + JSON.stringify(inputSha) + '}',
        '',
        'def check_c01_net_principal(wb: ExcelEvaluator):',
        '    hit = wb.find_row_metric("核定未清本金")',
        '    if not hit:',
        '        return [SubCheck("value", False, 70000, None), SubCheck("live_probe", False, "delta=1", None)]',
        '    sh, coord, val, _ = hit',
        '    live_ok = wb.is_live_formula(sh, coord)',
        '    try:',
        '        _, _, delta = wb.probe(sh, coord, {"合同本金": 110000})',
        '        probe_ok = live_ok and approx_equal(delta, 10000, abs_tol=0.01)',
        '    except Exception:',
        '        probe_ok = False',
        '    return [SubCheck("value", approx_equal(val, 70000, abs_tol=0.02), 70000, val), SubCheck("live_probe", probe_ok, 10000, live_ok)]',
        '',
        'def check_c02_docx_alignment(doc: DocxExtractor, wb: ExcelEvaluator):',
        '    d_val = doc.extract_key_number("核定未清本金")',
        '    hit = wb.find_row_metric("核定未清本金")',
        '    x_val = hit[2] if hit else None',
        '    aligned = d_val is not None and x_val is not None and approx_equal(d_val, x_val, abs_tol=0.02) and approx_equal(d_val, 70000, abs_tol=0.02)',
        '    return [SubCheck("docx_xlsx_match", aligned, 70000, d_val)]',
        '',
        'def check_c03_audit_code(doc: DocxExtractor):',
        '    choice = doc.extract_enum_choice("处理结论", ["按银行回单冲抵", "按前手汇总冲抵"])',
        '    return [SubCheck("enum", choice == "按银行回单冲抵", "按银行回单冲抵", choice)]',
        '',
        'def main():',
        '    args = parse_grade_cli_args()',
        '    tests_dir = Path(__file__).resolve().parent',
        '    rep = GradeReporter(rubric_path=tests_dir / "rubric.json", run_id=args.run_id)',
        '    in_ok, mismatches = verify_frozen_inputs(EXPECTED_INPUTS, input_dir=args.input_dir, artifacts_dir=args.artifacts_dir, tests_dir=tests_dir)',
        '    art = Path(args.artifacts_dir)',
        '    xlsx_p, docx_p = art / "output/model.xlsx", art / "output/memo.docx"',
        '    if not xlsx_p.is_file() or not docx_p.is_file():',
        '        rep.fail_all_missing()',
        '        rep.write(args.output)',
        '        return',
        '    wb, doc = ExcelEvaluator(xlsx_p), DocxExtractor(docx_p)',
        '    rep.add_subchecks("C01_net_principal", check_c01_net_principal(wb), "output/model.xlsx")',
        '    rep.add_subchecks("C02_docx_alignment", check_c02_docx_alignment(doc, wb), "output/memo.docx")',
        '    rep.add_subchecks("C03_audit_code", check_c03_audit_code(doc), "output/memo.docx")',
        '    rep.write(args.output, force_fail_reason=f"input_tampered:{mismatches}" if not in_ok else None)',
        '',
        'if __name__ == "__main__":',
        '    main()',
        '',
      ].join('\n');

      const draft = {
        question: '请核查 `/workspace/input/附件1.txt`，输出 `/workspace/output/model.xlsx` 与 `/workspace/output/memo.docx`，汇总 `合同本金、已证实回款、核定未清本金` 与 `处理结论`（以完整枚举填写独立表格字段，从 `按银行回单冲抵`、`按前手汇总冲抵` 中择一）。',
        answer_approach:
          '推导说明\n<<<ALE_PACKAGE_JSON\n' +
          JSON.stringify({
            task_card: {
              schema_version: 'ale.task_card.v1',
              task_id: 'FIN-TEST-LIB-001',
              version: '1.0.0',
              domain: 'business_finance',
              sub_domain: 'financial_due_diligence',
              task_family: 'debt_reconciliation',
              canary: 'ALE-CANARY-FIN-TEST-LIB-001-abcdef012345',
              network: { allow_internet: false },
              inputs: [{ path: 'environment/input/附件1.txt', sha256: inputSha }],
              deliverables_contract: [
                { path: 'output/model.xlsx', format: 'xlsx', required: true },
                { path: 'output/memo.docx', format: 'docx', required: true },
              ],
            },
            env_spec: {
              environment_id: 'env-py312-office',
              kind: 'docker',
              base_image: 'debian:bookworm-slim',
              visibility_isolation: {
                build: ['Dockerfile', 'tools/office_lint.py'],
                mount_readonly: ['environment/input -> /workspace/input:ro', 'environment/tools -> /workspace/tools:ro'],
                execute_writable: ['/workspace/output', '/tmp'],
                forbidden_in_agent_view: ['tests/', 'solution/'],
              },
            },
            dockerfile: 'FROM debian:bookworm-slim\nWORKDIR /workspace\n',
            rubric_spec: {
              schema_version: 'ale.rubric.v1',
              task_id: 'FIN-TEST-LIB-001',
              scale: { normalization: 'weighted_mean', pass_threshold: 0.85, reference_target: { mode: 'deterministic', min_score: 1.0 } },
              criteria: [
                {
                  criterion_id: 'C01_net_principal',
                  prompt_basis: 'instruction.md',
                  source_locator: '附件1.txt#p71',
                  observation_locator: 'output/model.xlsx',
                  condition: '活公式重算核定未清本金=70000',
                  weight: 50,
                  tolerance: { abs_tol: 0.02 },
                  is_key_gate: true,
                  grader_mapping: 'check_c01_net_principal',
                },
                {
                  criterion_id: 'C02_docx_alignment',
                  prompt_basis: 'instruction.md',
                  source_locator: '附件1.txt#p71',
                  observation_locator: 'output/memo.docx',
                  condition: 'Word 与 Excel 勾稽一致=70000',
                  weight: 30,
                  tolerance: { abs_tol: 0.02 },
                  is_key_gate: true,
                  grader_mapping: 'check_c02_docx_alignment',
                },
                {
                  criterion_id: 'C03_audit_code',
                  prompt_basis: 'instruction.md',
                  source_locator: '附件1.txt#p71',
                  observation_locator: 'output/memo.docx',
                  condition: '处理结论为按银行回单冲抵',
                  weight: 20,
                  tolerance: 'exact',
                  is_key_gate: false,
                  grader_mapping: 'check_c03_audit_code',
                },
              ],
            },
            grade_py: conciseGradePy,
            solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\n',
            reference_files: [
              {
                path: 'output/model.xlsx',
                kind: 'xlsx',
                content: '',
                sheets: [
                  {
                    name: '汇总',
                    columns: ['指标', '金额'],
                    rows: [
                      ['合同本金', 100000],
                      ['已证实回款', 30000],
                      ['核定未清本金', { formula: 'B2-B3', cached_value: 70000 }],
                    ],
                  },
                ],
              },
              {
                path: 'output/memo.docx',
                kind: 'docx',
                content: '# 复核备忘\n\n| 项目 | 数值 |\n| --- | --- |\n| 核定未清本金 | 70000 |\n| 处理结论 | 按银行回单冲抵 |\n',
              },
            ],
            variant_fixtures: [
              {
                id: 'B03_equivalent_pass',
                kind: 'equivalent_pass',
                files: [
                  {
                    path: 'output/model.xlsx',
                    kind: 'xlsx',
                    content: '',
                    sheets: [
                      {
                        name: 'SheetA',
                        columns: ['名称', '数值（元）'],
                        rows: [
                          ['已证实回款', 30000],
                          ['合同本金', 100000],
                          ['核定未清本金（元）', { formula: 'MAX(0, B3-B2)', cached_value: 70000 }],
                        ],
                      },
                    ],
                  },
                  {
                    path: 'output/memo.docx',
                    kind: 'docx',
                    content:
                      '# 备忘\n\n| 指标名称 | 核定结果 | 备注与来源 |\n| --- | --- | --- |\n| 核定未清本金（元） | ¥70,000.00 | 见第71页回单 |\n| 处理结论 | 按银行回单冲抵 | 经核实表层汇总漏计，终审确认 |\n',
                  },
                ],
              },
              {
                id: 'M10_shallow_decoy_trap',
                kind: 'shallow_decoy_trap',
                files: [
                  {
                    path: 'output/model.xlsx',
                    kind: 'xlsx',
                    content: '',
                    sheets: [
                      {
                        name: '汇总',
                        columns: ['指标', '金额'],
                        rows: [
                          ['合同本金', 100000],
                          ['已证实回款', 10000],
                          ['核定未清本金', { formula: 'B2-B3', cached_value: 90000 }],
                        ],
                      },
                    ],
                  },
                  {
                    path: 'output/memo.docx',
                    kind: 'docx',
                    content: '# 备忘\n\n| 项目 | 数值 |\n| --- | --- |\n| 核定未清本金 | 90000 |\n| 处理结论 | 按前手汇总冲抵 |\n',
                  },
                ],
              },
              {
                id: 'M01_skeleton',
                kind: 'skeleton_or_constant',
                files: [
                  {
                    path: 'output/model.xlsx',
                    kind: 'xlsx',
                    content: '',
                    sheets: [{ name: '汇总', columns: ['指标', '金额'], rows: [['核定未清本金', '']] }],
                  },
                  { path: 'output/memo.docx', kind: 'docx', content: '# 空白骨架\n' },
                ],
              },
              {
                id: 'M02_static_const',
                kind: 'skeleton_or_constant',
                files: [
                  {
                    path: 'output/model.xlsx',
                    kind: 'xlsx',
                    content: '',
                    sheets: [
                      {
                        name: '汇总',
                        columns: ['指标', '金额'],
                        rows: [
                          ['合同本金', 100000],
                          ['核定未清本金', 88888],
                        ],
                      },
                    ],
                  },
                  { path: 'output/memo.docx', kind: 'docx', content: '# 备忘\n\n核定未清本金：88888\n' },
                ],
              },
              {
                id: 'M08_cross_doc_mismatch',
                kind: 'single_factor_fail',
                target_criterion_id: 'C02_docx_alignment',
                expect_task_fail: true,
                must_remain_passed_ids: ['C01_net_principal', 'C03_audit_code'],
                files: [
                  {
                    path: 'output/model.xlsx',
                    kind: 'xlsx',
                    content: '',
                    sheets: [
                      {
                        name: '汇总',
                        columns: ['指标', '金额'],
                        rows: [
                          ['合同本金', 100000],
                          ['已证实回款', 30000],
                          ['核定未清本金', { formula: 'B2-B3', cached_value: 70000 }],
                        ],
                      },
                    ],
                  },
                  {
                    path: 'output/memo.docx',
                    kind: 'docx',
                    content: '# 复核备忘\n\n| 项目 | 数值 |\n| --- | --- |\n| 核定未清本金 | 65000 |\n| 处理结论 | 按银行回单冲抵 |\n',
                  },
                ],
              },
            ],
          }) +
          '\nALE_PACKAGE_JSON>>>',
      };

      const res = await materializeAleTaskFromDraft({
        draft,
        taskIdFallback: 'FIN-TEST-LIB-001',
        inputMaterials: [{ name: '附件1.txt', text: inputText }],
        outputParentDir: tmp,
        executeDynamic: true,
      });

      expect(existsSync(join(res.task_dir, 'tests/ale_grader_lib.py'))).toBe(true);
      expect(existsSync(join(res.task_dir, 'environment/tools/office_lint.py'))).toBe(true);
      const dfBuilt = await readFile(join(res.task_dir, 'environment/Dockerfile'), 'utf8');
      expect(dfBuilt).toContain('COPY tools/ /workspace/tools/');

      const failed = res.summary.records.filter((r) => r.status === 'FAIL' || r.status === 'ERROR');
      expect(failed).toEqual([]);
      const dynCheck = res.summary.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(dynCheck?.status).toBe('PASS');

      // 预检同步通过
      const pre = await preflightTask(res.task_dir, 'gpt-6.1-sol');
      expect(pre.input_files).toEqual(['附件1.txt']);

      // 确定性 DOCX 构建与 .docx 输入契约解析验证（同内容跨时区/多次生成 SHA-256 严格一致，拒绝写纯文本入 .docx）
      const { buildDeterministicAleMaterialDocx, resolveAleInputMaterials } = await import('./docx-material');
      const { sha256Hex: hashHex } = await import('./contracts');
      const docxA = await buildDeterministicAleMaterialDocx({ text: inputText });
      const docxB = await buildDeterministicAleMaterialDocx({ text: inputText });
      expect(Buffer.from(docxA).subarray(0, 4).toString('binary')).toBe('PK\x03\x04');
      expect(hashHex(docxA)).toBe(hashHex(docxB));

      const resolvedDocx = await resolveAleInputMaterials(
        [{ path: 'environment/input/附件1.docx', sha256: hashHex(docxA) }],
        [{ id: 'm1', sha256: inputSha, text: inputText }],
      );
      expect(resolvedDocx.length).toBe(1);
      expect(resolvedDocx[0]!.name).toBe('附件1.docx');
      expect(resolvedDocx[0]!.bytes).toBeDefined();
      expect(hashHex(resolvedDocx[0]!.bytes!)).toBe(hashHex(docxA));

      // 写入损坏非 DOCX 内容进 附件1.docx 时，preflightTask 立即以格式阻断
      const brokenDir = join(tmp, 'broken-docx');
      await mkdir(join(brokenDir, 'environment', 'input'), { recursive: true });
      await writeFile(join(brokenDir, 'instruction.md'), '请读取 `/workspace/input/附件1.docx`\n', 'utf8');
      await writeFile(join(brokenDir, 'task_card.json'), JSON.stringify({ task_id: 'T1', deliverables_contract: [] }), 'utf8');
      await writeFile(join(brokenDir, 'environment', 'env.json'), JSON.stringify({ timeout_sec: 60 }), 'utf8');
      await writeFile(join(brokenDir, 'environment', 'reset.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      await writeFile(join(brokenDir, 'environment', 'input', '附件1.docx'), 'plain text fake docx', 'utf8');
      const brokenPre = await preflightTask(brokenDir, 'gpt-6.1-sol');
      expect(brokenPre.blockers.some((b) => b.includes('不是合法的 DOCX ZIP 二进制文件'))).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('生命科学生物统计函数、显式表头列提取与关键子项否决权 (SubCheck.critical)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-biostat-'));
    try {
      const xlsxPath = join(tmp, 'biostat.xlsx');
      const xlsxBytes = buildXlsx([
        {
          name: '统计总览',
          columns: ['指标', '原报告值', '复核校正值', '公式测试'],
          rows: [
            { 指标: '样本A', 原报告值: 10, 复核校正值: 2, 公式测试: '' },
            { 指标: '样本B', 原报告值: 20, 复核校正值: 4, 公式测试: '' },
            { 指标: '样本C', 原报告值: 30, 复核校正值: 6, 公式测试: '' },
            { 指标: '样本D', 原报告值: 40, 复核校正值: 8, 公式测试: '' },
            { 指标: 'pBtk净效应', 原报告值: -0.41, 复核校正值: -0.04, 公式测试: { formula: 'AVERAGE(C2:C5)', cached_value: null } },
            { 指标: '标准差', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'STDEV.S(C2:C5)', cached_value: null } },
            { 指标: '几何均值', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'GEOMEAN(C2:C5)', cached_value: null } },
            { 指标: '分位数P75', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'PERCENTILE.INC(C2:C5, 0.75)', cached_value: null } },
            { 指标: '斜率', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'SLOPE(C2:C5, B2:B5)', cached_value: null } },
            { 指标: '反双曲正弦', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'ASINH(0)', cached_value: null } },
            { 指标: '正态分位', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'NORM.S.INV(0.975)', cached_value: null } },
            { 指标: '双侧t临界', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'T.INV.2T(0.05, 7)', cached_value: null } },
            { 指标: '一般正态逆', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'NORM.INV(0.975, 0, 1)', cached_value: null } },
            { 指标: '单侧t右尾', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'T.DIST.RT(2.364624, 7)', cached_value: null } },
            { 指标: '单侧t左分位', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'T.INV(0.975, 7)', cached_value: null } },
            { 指标: '精确向上取整', 原报告值: 0, 复核校正值: 0, 公式测试: { formula: 'CEILING.PRECISE(5.12, 1)', cached_value: null } },
          ],
        },
      ]);
      await writeFile(xlsxPath, xlsxBytes);

      const pyCheck = spawnSync(
        'python3',
        [
          '-c',
          [
            `import sys, json; sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
            'from ale_grader_lib import ExcelEvaluator, GradeReporter, SubCheck',
            `wb = ExcelEvaluator(${JSON.stringify(xlsxPath)})`,
            'role_hit = wb.find_metric_by_column_role(["pBtk净效应"], target_col_aliases=["复核校正值"])',
            'assert wb.find_metric_by_column_role(["pBtk净效应"]) is None',
            'assert wb.find_metric_by_column_role(["pBtk净效应"], target_col_aliases=["复核"]) is None',
            'sd = wb.evaluate_cell("统计总览", "D7")',
            'gm = wb.evaluate_cell("统计总览", "D8")',
            'q75 = wb.evaluate_cell("统计总览", "D9")',
            'slp = wb.evaluate_cell("统计总览", "D10")',
            'ash = wb.evaluate_cell("统计总览", "D11")',
            'z975 = wb.evaluate_cell("统计总览", "D12")',
            't05_7 = wb.evaluate_cell("统计总览", "D13")',
            'n_inv = wb.evaluate_cell("统计总览", "D14")',
            't_rt = wb.evaluate_cell("统计总览", "D15")',
            't_inv1 = wb.evaluate_cell("统计总览", "D16")',
            'ceil_p = wb.evaluate_cell("统计总览", "D17")',
            'rep = GradeReporter(task_id="T-CRIT", pass_threshold=0.85)',
            'item = rep.add_subchecks("C01", [SubCheck("s1", True), SubCheck("s2", True), SubCheck("s3", True), SubCheck("s4", True), SubCheck("s5", True), SubCheck("s6", True), SubCheck("s7", True), SubCheck("core", False, critical=True)], is_key_gate=True)',
            'print(json.dumps({"role_val": role_hit[2] if role_hit else None, "sd": sd, "gm": gm, "q75": q75, "slp": slp, "ash": ash, "z975": z975, "t05_7": t05_7, "n_inv": n_inv, "t_rt": t_rt, "t_inv1": t_inv1, "ceil_p": ceil_p, "item_score": item["score"], "item_passed": item["passed"]}))',
          ].join('\n'),
        ],
        { encoding: 'utf8' },
      );
      expect(pyCheck.status).toBe(0);
      const out = JSON.parse(pyCheck.stdout.trim());
      expect(out.role_val).toBeCloseTo(-0.04, 6);
      expect(out.sd).toBeCloseTo(Math.sqrt(20 / 3), 6);
      expect(out.gm).toBeCloseTo(Math.pow(2 * 4 * 6 * 8, 0.25), 6);
      expect(out.q75).toBeCloseTo(6.5, 6);
      expect(out.slp).toBeCloseTo(0.2, 6);
      expect(out.ash).toBeCloseTo(0.0, 9);
      expect(out.z975).toBeCloseTo(1.959964, 4);
      expect(out.t05_7).toBeCloseTo(2.364624, 4);
      expect(out.n_inv).toBeCloseTo(1.959964, 4);
      expect(out.t_rt).toBeCloseTo(0.025, 4);
      expect(out.t_inv1).toBeCloseTo(2.364624, 4);
      expect(out.ceil_p).toBeCloseTo(6.0, 9);
      expect(out.item_score).toBeCloseTo(0.875, 6);
      expect(out.item_passed).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('verifyTaskDirectory CHK-05-DYNAMIC-QA 并发执行结果确定且显著快于串行', async () => {
    const { verifyTaskDirectory } = await import('./verify-task');
    const { chmod } = await import('node:fs/promises');
    const tmp = await mkdtemp(join(tmpdir(), 'ale-verify-parallel-'));
    try {
      const taskDir = join(tmp, 'ALE-PAR-001');
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution', 'artifacts', 'output'), { recursive: true });
      await mkdir(join(taskDir, 'tests', 'reference', 'variants'), { recursive: true });

      await writeFile(join(taskDir, 'environment', 'input', 'data.txt'), 'raw=100\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'artifacts', 'output', 'res.txt'), 'ok-b01\n', 'utf8');
      await writeFile(
        join(taskDir, 'instruction.md'),
        '# 并行核验测试\n\n请读取 `/workspace/input/data.txt` 并生成 `/workspace/output/res.txt`。\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify(
          {
            task_id: 'ALE-PAR-001',
            version: '1.0.0',
            domain: 'life_science',
            sub_domain: 'assay_qc_bioanalytics',
            task_family: 'parallel_verify_test',
            canary: 'ALE-CANARY-PAR-001',
            network: { allow_internet: false },
            deliverables_contract: [{ path: 'output/res.txt', format: 'txt', required: true }],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'environment', 'env.json'),
        JSON.stringify(
          {
            visibility_isolation: {
              agent_readable: ['/workspace/input/'],
              agent_writable: ['/workspace/output/'],
              forbidden_in_agent_view: ['tests/', 'solution/'],
            },
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(join(taskDir, 'environment', 'reset.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
      await writeFile(join(taskDir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
      await chmod(join(taskDir, 'environment', 'reset.sh'), 0o755);
      await chmod(join(taskDir, 'solution', 'solve.sh'), 0o755);

      await writeFile(
        join(taskDir, 'tests', 'rubric.json'),
        JSON.stringify(
          {
            task_id: 'ALE-PAR-001',
            canary: 'ALE-CANARY-PAR-001',
            scale: { normalization: 'weighted_sum', pass_threshold: 0.85, reference_target: { mode: 'deterministic', min_score: 1.0 } },
            criteria: [
              {
                criterion_id: 'C01_core',
                prompt_basis: 'output/res.txt',
                source_locator: 'environment/input/data.txt',
                observation_locator: 'output/res.txt',
                condition: 'starts with ok-',
                weight: 100,
                tolerance: 'exact',
                is_key_gate: true,
                grader_mapping: 'check_c01',
              },
            ],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );

      // 构造带轻微延时与反向延时（早编号慢、晚编号快）的评分器，验证并发乱序完成时仍按声明顺序确定性汇总
      const gradePy = [
        '#!/usr/bin/env python3',
        'import argparse, json, pathlib, time',
        'def check_c01(text): return text.startswith("ok-")',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'p.add_argument("--input-dir", required=False)',
        'args = p.parse_args()',
        'f = pathlib.Path(args.artifacts_dir) / "output" / "res.txt"',
        'txt = f.read_text(encoding="utf-8").strip() if f.is_file() else ""',
        'if txt == "ok-b01": time.sleep(0.12); score, ok = 1.0, True',
        'elif txt == "": time.sleep(0.12); score, ok = 0.0, False',
        'elif txt == "ok-b03": time.sleep(0.12); score, ok = 1.0, True',
        'elif txt == "fail-slow": time.sleep(0.18); score, ok = 1.0, True',
        'elif txt == "fail-fast": time.sleep(0.02); score, ok = 1.0, True',
        'else: time.sleep(0.12); score, ok = 0.0, False',
        'out = {"normalized_score": score, "key_gates_passed": ok, "success": ok, "items": [{"criterion_id": "C01_core", "score": score, "passed": ok}]}',
        'pathlib.Path(args.output).write_text(json.dumps(out), encoding="utf-8")',
        '',
      ].join('\n');
      await writeFile(join(taskDir, 'tests', 'grade.py'), gradePy, { mode: 0o755 });
      await chmod(join(taskDir, 'tests', 'grade.py'), 0o755);

      const variants = [
        { id: 'B03_equiv', kind: 'equivalent_pass', body: 'ok-b03\n' },
        { id: 'M01_skel', kind: 'skeleton_or_constant', body: 'bad\n' },
        { id: 'M02_const', kind: 'skeleton_or_constant', body: 'bad\n' },
        { id: 'M03_slow_fail', kind: 'single_factor_fail', target_criterion_id: 'C01_core', expect_task_fail: true, body: 'fail-slow\n' },
        { id: 'M04_fast_fail', kind: 'single_factor_fail', target_criterion_id: 'C01_core', expect_task_fail: true, body: 'fail-fast\n' },
        { id: 'M10_decoy', kind: 'shallow_decoy_trap', body: 'bad\n' },
      ];
      for (const v of variants) {
        const vOut = join(taskDir, 'tests', 'reference', 'variants', v.id, 'output');
        await mkdir(vOut, { recursive: true });
        await writeFile(join(vOut, 'res.txt'), v.body, 'utf8');
      }
      await writeFile(
        join(taskDir, 'tests', 'reference', 'variants', 'manifest.json'),
        JSON.stringify({ variants: variants.map(({ body: _b, ...meta }) => meta) }, null, 2) + '\n',
        'utf8',
      );

      const t0 = performance.now();
      const serial = await verifyTaskDirectory(taskDir, { executeDynamic: true, concurrency: 1 });
      const serialMs = performance.now() - t0;

      const t1 = performance.now();
      const parallel = await verifyTaskDirectory(taskDir, { executeDynamic: true, concurrency: 4 });
      const parallelMs = performance.now() - t1;

      const serialDyn = serial.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      const parallelDyn = parallel.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(parallelDyn?.status).toBe('FAIL');
      expect(parallelDyn?.observed).toBe(serialDyn?.observed);
      expect(parallelDyn?.observed.indexOf('M03_slow_fail')).toBeLessThan(parallelDyn!.observed.indexOf('M04_fast_fail'));
      expect(parallelMs).toBeLessThan(serialMs * 0.75);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('ExcelEvaluator 回归：SUMIF/*IFS/INDEX 惰性求值防伪 #CYCLE!、命中行错误透传与 LOOKUP + 1/(cond) 数组除法习语', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-lazy-lookup-'));
    const coreDir = join(SCRIPTS_DIR, '..', '..', '..', 'server', 'project-cage', 'python');
    try {
      const pyTestScript = `
import sys
from pathlib import Path
import openpyxl

def run_suite(ExcelEvaluator, approx_equal):
    base = Path(${JSON.stringify(tmp)})

    # 1. 复现 ALE-LEGAL-DEBT-MILP-001 run_002：未命中行反向引用汇总格时，SUMIF / SUMIFS / AVERAGEIF / MAXIFS / MINIFS / INDEX 惰性跳过，零伪 #CYCLE!
    p1 = base / "lazy_cycle.xlsx"
    wb1 = openpyxl.Workbook()
    ws1 = wb1.active
    ws1.title = "重整测算"
    for r in range(5, 28):
        ws1[f"A{r}"] = "其他"
        ws1[f"B{r}"] = "普通"
        ws1[f"C{r}"] = 1
        ws1[f"J{r}"] = 100.0
    ws1["A5"], ws1["B5"], ws1["C5"], ws1["J5"] = "B前", "本息", 10, 20000.12
    ws1["A12"], ws1["B12"], ws1["C12"], ws1["J12"] = "B前", "本息", 20, 26982.35
    # 第 18 行（XML 顺序早于第 30 行）不满足 "B前"，但其公式反向引用汇总行 J30 / K30 / O30
    ws1["A18"] = "BT后"
    ws1["B18"] = "重整分配"
    ws1["C18"] = "=K$30 + 1"
    ws1["J18"] = "=ROUND(J$30 * 0.1 + K$30 * 0.05 + O$30 * 0.0, 2)"
    wb1.defined_names["DebtAmounts"] = openpyxl.workbook.defined_name.DefinedName("DebtAmounts", attr_text="重整测算!$J$5:$J$27")

    ws1["J30"] = '=SUMIF($A$5:$A$27, "B前", J$5:J$27)'
    ws1["K30"] = '=SUMIFS(J$5:J$27, $A$5:$A$27, "B前", $B$5:$B$27, "本息", C$5:C$27, ">0")'
    ws1["L30"] = '=AVERAGEIF($A$5:$A$27, "B前", J$5:J$27)'
    ws1["M30"] = '=MAXIFS(J$5:J$27, $A$5:$A$27, "B前")'
    ws1["N30"] = '=MINIFS(J$5:J$27, $A$5:$A$27, "B前")'
    ws1["O30"] = '=INDEX(J$5:J$27, MATCH("B前", $A$5:$A$27, 0))'
    ws1["P30"] = '=SUMIF($A$5:$A$27, "B前", DebtAmounts)'
    ws1["Q30"] = '=COUNTIFS($A$5:$A$27, "B前", C$5:C$27, ">0")'
    wb1.save(p1)

    # 先扫第 18 行再扫第 30 行（collect_formula_errors 真实遍历顺序）与直接求值第 30 行均不得产生 #CYCLE!
    ev1_scan = ExcelEvaluator(p1)
    assert ev1_scan.collect_formula_errors() == [], f"unexpected errors: {ev1_scan.collect_formula_errors()}"
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "J30"), 46982.47, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "K30"), 46982.47, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "L30"), 23491.235, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "M30"), 26982.35, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "N30"), 20000.12, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "O30"), 20000.12, abs_tol=1e-6)
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "P30"), 46982.47, abs_tol=1e-6)
    assert ev1_scan.evaluate_cell("重整测算", "Q30") == 2.0
    assert approx_equal(ev1_scan.evaluate_cell("重整测算", "J18"), round(46982.47 * 0.15, 2), abs_tol=1e-6)

    ev1_direct = ExcelEvaluator(p1)
    assert approx_equal(ev1_direct.evaluate_cell("重整测算", "J30"), 46982.47, abs_tol=1e-6)
    assert ("重整测算", "J18") not in ev1_direct._eval_cache

    # 2. 命中行含 #DIV/0! 或 #FUNC:UNKNOWN_FN 时必须透传错误（禁止静默吞成 0.0），未命中行错误则惰性跳过
    p2 = base / "error_prop.xlsx"
    wb2 = openpyxl.Workbook()
    ws2 = wb2.active
    ws2.title = "ErrCheck"
    ws2["A2"], ws2["B2"], ws2["C2"] = "B前", "=1/0", "=UNKNOWN_FN(1)"
    ws2["A3"], ws2["B3"], ws2["C3"] = "BT后", "=1/0", "=UNKNOWN_FN(2)"
    ws2["A4"], ws2["B4"], ws2["C4"] = "正常", 500.0, 500.0
    ws2["D1"] = '=SUMIF(A2:A4, "B前", B2:B4)'
    ws2["D2"] = '=SUMIFS(B2:B4, A2:A4, "B前")'
    ws2["D3"] = '=SUMIF(A2:A4, "B前", C2:C4)'
    ws2["D4"] = '=SUMIFS(C2:C4, A2:A4, "B前")'
    ws2["D5"] = '=(SUMIF(A2:A4, "B前", C2:C4) = 0)'
    ws2["D6"] = '=SUMIF(A2:A4, "正常", B2:B4)'
    ws2["D7"] = '=SUMIFS(C2:C4, A2:A4, "正常")'
    ws2["D8"] = '=SUMIFS(B2:B4, A2:A3, "正常")'  # 区间尺寸不一致 -> #VALUE!
    wb2.save(p2)

    ev2 = ExcelEvaluator(p2)
    assert ev2.evaluate_cell("ErrCheck", "D1") == "#DIV/0!"
    assert ev2.evaluate_cell("ErrCheck", "D2") == "#DIV/0!"
    assert ev2.evaluate_cell("ErrCheck", "D3") == "#FUNC:UNKNOWN_FN"
    assert ev2.evaluate_cell("ErrCheck", "D4") == "#FUNC:UNKNOWN_FN"
    assert ev2.evaluate_cell("ErrCheck", "D5") == "#FUNC:UNKNOWN_FN"
    assert ev2.evaluate_cell("ErrCheck", "D6") == 500.0
    assert ev2.evaluate_cell("ErrCheck", "D7") == 500.0
    assert ev2.evaluate_cell("ErrCheck", "D8") == "#VALUE!"

    # 3. 复现 ALE-LEGAL-DEBT-MILP-001 run_004：LOOKUP 双参高表/宽表、三参向量、1/(cond) 数组除法习语，且 SUM(1/(cond)) 仍抛 #DIV/0!
    p3 = base / "lookup_idiom.xlsx"
    wb3 = openpyxl.Workbook()
    ws3 = wb3.active
    ws3.title = "LookupTest"
    for idx, (tag, val) in enumerate(
        [("B前", 12000.0), ("BT后", 99999.0), ("BT后", "=Z10 * 2"), ("B前", 46982.47), ("BT后", 88888.0)],
        start=2,
    ):
        ws3[f"A{idx}"] = tag
        ws3[f"J{idx}"] = val

    ws3["Z10"] = '=LOOKUP(2, 1/($A$2:$A$6="B前"), J$2:J$6)'
    ws3["Z11"] = '=LOOKUP(2, 1/($A$2:$A$6="不存在"), J$2:J$6)'
    ws3["Z12"] = '=SUM(1/($A$2:$A$6="B前"))'
    ws3["Z13"] = '=SUM(--($A$2:$A$6="B前"))'

    for idx, (k_num, k_str, v_out) in enumerate(
        [(10, "alpha", 100), (20, "beta", 200), (20, "beta", 250), (30, "gamma", 300)],
        start=10,
    ):
        ws3[f"B{idx}"] = k_num
        ws3[f"C{idx}"] = k_str
        ws3[f"D{idx}"] = v_out
    ws3["Z14"] = "=LOOKUP(25, B10:B13, D10:D13)"
    ws3["Z15"] = "=LOOKUP(5, B10:B13, D10:D13)"
    ws3["Z16"] = '=LOOKUP("BETA", C10:C13, D10:D13)'
    ws3["Z17"] = "=LOOKUP(20, B10:D13)"
    ws3["Z18"] = "=LOOKUP(35, B10:D13)"

    for col_let, k_v, r_v in [("F", 100, "T1"), ("G", 200, "T2"), ("H", 300, "T3"), ("I", 400, "T4")]:
        ws3[f"{col_let}10"] = k_v
        ws3[f"{col_let}11"] = r_v
    ws3["Z19"] = "=LOOKUP(250, F10:I11)"
    ws3["Z20"] = "=LOOKUP(50, F10:I11)"
    wb3.save(p3)

    ev3 = ExcelEvaluator(p3)
    assert approx_equal(ev3.evaluate_cell("LookupTest", "Z10"), 46982.47, abs_tol=1e-6)
    assert approx_equal(ev3.evaluate_cell("LookupTest", "J4"), 46982.47 * 2, abs_tol=1e-6)
    assert ev3.evaluate_cell("LookupTest", "Z11") == "#N/A"
    assert ev3.evaluate_cell("LookupTest", "Z12") == "#DIV/0!"
    assert ev3.evaluate_cell("LookupTest", "Z13") == 2.0
    assert ev3.evaluate_cell("LookupTest", "Z14") == 250.0
    assert ev3.evaluate_cell("LookupTest", "Z15") == "#N/A"
    assert ev3.evaluate_cell("LookupTest", "Z16") == 250.0
    assert ev3.evaluate_cell("LookupTest", "Z17") == 250.0
    assert ev3.evaluate_cell("LookupTest", "Z18") == 300.0
    assert ev3.evaluate_cell("LookupTest", "Z19") == "T2"
    assert ev3.evaluate_cell("LookupTest", "Z20") == "#N/A"

sys.path.insert(0, ${JSON.stringify(coreDir)})
import ooxml_verifier_core as core_mod
run_suite(core_mod.ExcelEvaluator, core_mod.approx_equal)

sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import ale_grader_lib as ale_mod
run_suite(ale_mod.ExcelEvaluator, ale_mod.approx_equal)

print("LAZY_AND_LOOKUP_REGRESSION_OK")
`;
      const proc = spawnSync('python3', ['-B', '-c', pyTestScript], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain('LAZY_AND_LOOKUP_REGRESSION_OK');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test('变体按声明二值结果及目标项验收，不对kind/编号套部分分上限', async () => {
  const {checkAleVariantGrade} = await import('./verify-task');
  const grade = {reward:0,success:false,normalized_score:0.45,items:[
    {criterion_id:'C01',score:0,passed:false},{criterion_id:'C02',score:1,passed:true},
  ]};
  for (const kind of ['skeleton_or_constant','shallow_decoy_trap','single_factor_fail','custom']) {
    for (const id of ['M01','M02','B03','arbitrary-id']) {
      const result=checkAleVariantGrade({id,kind,expect_pass:false,expect_task_fail:true,target_criterion_id:'C01',must_remain_passed_ids:['C02']},grade,{orderV2:true});
      expect(result.errors).toEqual([]);
    }
  }
  const variant={id:'M02',kind:'skeleton_or_constant',expect_pass:false,target_criterion_id:'C01',must_remain_passed_ids:['C02']};
  expect(checkAleVariantGrade(variant,{...grade,normalized_score:0.99},{orderV2:true}).errors).toEqual([]);
  expect(checkAleVariantGrade(variant,{...grade,reward:1},{orderV2:true}).errors.join()).toContain('二值 reward=0');
  expect(checkAleVariantGrade(variant,{...grade,items:[{criterion_id:'C01',score:1,passed:true},{criterion_id:'C02',score:0,passed:false}]},{orderV2:true}).errors).toHaveLength(2);
  expect(checkAleVariantGrade({...variant,expect_task_fail:false},grade,{orderV2:true}).errors.join()).toContain('相互冲突');
  expect(checkAleVariantGrade({...variant,target_criterion_id:null,must_remain_passed_ids:[]},{...grade,normalized_score:NaN},{orderV2:true}).errors.join()).toContain('无效');
});

test('评分回执归并回归：空答诊断0.075、M02诊断0.45均按reward判定，baseline冒充等价变体仍拒绝', async () => {
  const { verifyTaskDirectory } = await import('./verify-task');
  const root=await mkdtemp(join(tmpdir(),'ale-variant-contract-'));
  let emptyReward: number | undefined = 0;
  let emptySuccess = false;
  const verifier=spyOn(calibration,'prepareOrderV2ArtifactVerifier').mockResolvedValue({
    checkBinding:async()=>{}, grade:async(dir:string)=>{
      const value=await readFile(join(dir,'result.txt'),'utf8').catch(()=>'');
      const ok=value==='correct'||value==='equivalent';
      return {code:0,stdout:'',stderr:'',reused:false,verifier_image:'fixture',grade:{
        normalized_score:ok?1:value?0.45:0.075, reward:value?Number(ok):emptyReward, success:value?ok:emptySuccess,key_gates_passed:ok,
        items:[{criterion_id:'C01',score:Number(ok),passed:ok},{criterion_id:'C02',score:Number(!!value),passed:!!value}],
      }};
    },
  });
  try {
    for(const dir of ['environment/data','solution/reference_output','tests/reference/variants/M02','tests/reference/variants/EQUIV']) await mkdir(join(root,dir),{recursive:true});
    await writeFile(join(root,'instruction.md'),'Return result.txt');
    await writeFile(join(root,'task.toml'),'version = "1.0"\n');
    await writeFile(join(root,'task_card.json'),JSON.stringify({taskId:'VARIANT-TEST'}));
    await writeFile(join(root,'tests/rubric.json'),JSON.stringify({criteria:[]}));
    await writeFile(join(root,'solution/reference_output/result.txt'),'correct');
    await writeFile(join(root,'tests/reference/variants/M02/result.txt'),'wrong numeric');
    await writeFile(join(root,'tests/reference/variants/EQUIV/result.txt'),'equivalent');
    const variants=[{id:'M02',kind:'skeleton_or_constant',expect_pass:false,expect_task_fail:true,target_criterion_id:'C01',must_remain_passed_ids:['C02']},{id:'EQUIV',kind:'equivalent_pass',expect_pass:true}];
    const manifest=join(root,'tests/reference/variants/manifest.json');
    await writeFile(manifest,JSON.stringify({variants}));
    await writeFile(join(root,'tests/grade.py'),[
      'import argparse,json,pathlib',
      'p=argparse.ArgumentParser(); p.add_argument("--artifacts-dir"); p.add_argument("--output"); p.add_argument("--input-dir"); a=p.parse_args()',
      'f=pathlib.Path(a.artifacts_dir)/"output/result.txt"; text=f.read_text() if f.exists() else ""',
      'ok=text in ("correct","equivalent"); score=1 if ok else (0.45 if text else 0)',
      'items=[{"criterion_id":"C01","score":1 if ok else 0,"passed":ok},{"criterion_id":"C02","score":1 if text else 0,"passed":bool(text)}]',
      'pathlib.Path(a.output).write_text(json.dumps({"reward":int(ok),"success":ok,"key_gates_passed":ok,"normalized_score":score,"items":items}))',
    ].join('\n'));
    const result=await verifyTaskDirectory(root,{executeDynamic:true});
    expect(result.records.find(record=>record.check_id==='CHK-05-DYNAMIC-QA')?.status).toBe('PASS');
    for (const [reward, success] of [[1,false],[undefined,false],[0,true]] as const) {
      emptyReward=reward;
      emptySuccess=success;
      const invalid=await verifyTaskDirectory(root,{executeDynamic:true});
      const rejected=invalid.records.find(record=>record.check_id==='CHK-05-DYNAMIC-QA');
      expect(rejected?.status).toBe('FAIL');
      expect(rejected?.observed).toContain('B02');
    }
    emptyReward=0;
    emptySuccess=false;
    await writeFile(join(root,'tests/reference/variants/EQUIV/result.txt'),'correct');
    const duplicate=await verifyTaskDirectory(root,{executeDynamic:true});
    const dynamic=duplicate.records.find(record=>record.check_id==='CHK-05-DYNAMIC-QA');
    expect(dynamic?.status).toBe('FAIL');
    expect(dynamic?.observed).toContain('逐字节完全相同');
  } finally {verifier.mockRestore(); await rm(root,{recursive:true,force:true});}
});
