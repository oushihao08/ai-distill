/**
 * 测试对象：跨项目零业务规则底层纯工具底座（`server/project-cage/`）与同项目多副本自动同源同步机制。
 * 验证边界：
 * - U1：Python 公共核心零业务术语污染校验 + 双向纯工具能力互通实跑（ALE 获得 `MarkdownExtractor` / 带横杠表名区间词法，初牛获得 `_xlfn.STDEV.S` / `PERCENTILE.INC` / `T.DIST.2T` / `find_metric_by_column_role` 及 `office_lint.py` 统计函数求值，且各自 `GradeReporter` / `VerifierReporter` 互不串台）。
 * - U2：单文件确定性组装、多垂类 `skill/` + `skills/*` 原子同步、二次运行 0 写盘幂等、`ensureCageToolsSyncedForAuthoring` 在 `scanProjectPrompt` 前消除指纹错位、`pinned: true` 版本冻结，以及路径穿越/符号链接拦截。
 * - U3：确定性 `.docx` 二进制构建跨时间重复渲染逐字节 SHA-256 恒定，以及 `resolveCagedInputMaterials` 原件直通与 `附件N.docx` 还原。
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repositoryRoot } from '../paths';
import { readProjectPrompt, scanProjectPrompt, verifyFrozenProjectPrompt } from '../rule-files';
import {
  assembleSingleFileVerifierBundle,
  ensureCageToolsSyncedForAuthoring,
  syncProjectCageTools,
} from './cage-tools-sync';
import {
  buildDeterministicMaterialDocx,
  buildDeterministicPreparedDocxFiles,
  buildDeterministicPreparedHybridPdfVolumes,
  resolveCagedInputMaterials,
  selectHybridScanDocIndices,
} from './deterministic-materials';
import { assertProjectSkillAssetCopiesSynced, runCagedPreAuthoringLock } from './pre-authoring-lock';
import { classifyProfessionalSoftware, countProfessionalSoftwareCalls } from '../../projects/阿里ALE/scripts/order-v2';

const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

function runPythonClean(args: string[], cwd = repositoryRoot) {
  const outPath = join(tmpdir(), `cage-py-out-${randomUUID()}.txt`);
  const errPath = join(tmpdir(), `cage-py-err-${randomUUID()}.txt`);
  const bootstrap = [
    'import runpy, sys',
    `_out_f = open(${JSON.stringify(outPath)}, 'w', encoding='utf-8')`,
    `_err_f = open(${JSON.stringify(errPath)}, 'w', encoding='utf-8')`,
    'sys.stdout = _out_f',
    'sys.stderr = _err_f',
    'try:',
    args[0] === '-c'
      ? `    exec(compile(${JSON.stringify(args[1] ?? '')}, '<string>', 'exec'), {'__name__': '__main__'})`
      : `    sys.argv = ${JSON.stringify(args)}; runpy.run_path(sys.argv[0], run_name='__main__')`,
    'finally:',
    '    _out_f.flush(); _err_f.flush(); _out_f.close(); _err_f.close()',
  ].join('\n');

  try {
    const proc = spawnSync('python3', ['-B', '-c', bootstrap], {
      cwd,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    let capturedOut = '';
    let capturedErr = '';
    try {
      capturedOut = readFileSync(outPath, 'utf8');
    } catch {}
    try {
      capturedErr = readFileSync(errPath, 'utf8');
    } catch {}
    return {
      ...proc,
      stdout: capturedOut || proc.stdout || '',
      stderr: capturedErr || proc.stderr || '',
    };
  } finally {
    rmSync(outPath, { force: true });
    rmSync(errPath, { force: true });
  }
}

describe('U1: 零业务规则 Python 核心纯度与双向能力互通', () => {
  test('公共 Python 核心零买方/业务规则污染', async () => {
    const coreDir = join(repositoryRoot, 'server', 'project-cage', 'python');
    const [lintSrc, coreSrc] = await Promise.all([
      readFile(join(coreDir, 'office_lint.py'), 'utf8'),
      readFile(join(coreDir, 'ooxml_verifier_core.py'), 'utf8'),
    ]);

    const forbiddenTokens = [
      'ale_grader_lib',
      'chuniu_verifier_lib',
      'GradeReporter',
      'VerifierReporter',
      'is_key_gate',
      'reward.txt',
      'model_visible_data_room',
      'canary',
      'ground_truth',
      '本金',
      '徐仕清',
    ];
    for (const token of forbiddenTokens) {
      expect(lintSrc).not.toContain(token);
      expect(coreSrc).not.toContain(token);
    }
  });

  test('ALE 合成底座获得 MarkdownExtractor 与带横杠工作表区间词法，且保留 GradeReporter 契约', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'cage-u1-ale-'));
    try {
      const aleScriptDir = join(repositoryRoot, 'projects', '阿里ALE', 'scripts');
      const pyCode = `
import json, sys, zipfile
sys.path.insert(0, ${JSON.stringify(aleScriptDir)})
import ale_grader_lib as lib

# 1. 验证 MarkdownExtractor (原先仅初牛拥有)
md_path = ${JSON.stringify(join(tmpDir, 'report.md'))}
with open(md_path, 'w', encoding='utf-8') as f:
    f.write("# 总结报告\\n\\n## 核心指标\\n净现值为 1280.50 万元。\\n\\n| 科目 | 2024金额 |\\n| --- | --- |\\n| 营业收入 | 5,400.25 |\\n")
mext = lib.MarkdownExtractor(md_path)
sec = mext.get_section("核心指标") or ""
cell_num = mext.extract_key_number("营业收入", col_keys="2024金额")

# 2. 验证带横杠/数字开头工作表名与跨表前缀区间词法 (1-'1-参数'!A1 及 '1-参数'!A1:'1-参数'!A3)
xlsx_path = ${JSON.stringify(join(tmpDir, 'book.xlsx'))}
with zipfile.ZipFile(xlsx_path, 'w') as zf:
    zf.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
    zf.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    zf.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="1-参数" sheetId="1" r:id="rId1"/><sheet name="汇总" sheetId="2" r:id="rId2"/></sheets></workbook>')
    zf.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>')
    zf.writestr('xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>0.25</v></c></row><row r="2"><c r="A2"><v>0.35</v></c></row><row r="3"><c r="A3"><v>0.40</v></c></row></sheetData></worksheet>')
    zf.writestr('xl/worksheets/sheet2.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="B1"><f>1-\\'1-参数\\'!A1</f></c><c r="B2"><f>SUM(\\'1-参数\\'!A1:\\'1-参数\\'!A3)</f></c></row></sheetData></worksheet>')

ev = lib.ExcelEvaluator(xlsx_path)
val_sub = ev.eval_cell("汇总", "B1")
val_sum = ev.evaluate_cell("汇总", "B2")

# 3. 验证 ALE 专属 GradeReporter + SubCheck(critical=True)
rep = lib.GradeReporter(task_id="ALE-DEMO")
rep.add_subchecks("G1", [lib.SubCheck("c1", True, expected=1, observed=1, critical=True)], weight=10.0, is_key_gate=True)
payload = rep.build_report()

print(json.dumps({
    "has_sec": "1280.50" in sec,
    "cell_num": cell_num,
    "sheets": ev.sheet_names,
    "val_sub": round(float(val_sub), 6),
    "val_sum": round(float(val_sum), 6),
    "score": payload["raw_score"],
    "has_verifier_reporter": hasattr(lib, "VerifierReporter"),
}))
`;
      const proc = runPythonClean(['-c', pyCode]);
      expect(proc.status).toBe(0);
      const out = JSON.parse(proc.stdout.trim());
      expect(out.has_sec).toBe(true);
      expect(out.cell_num).toBe(5400.25);
      expect(out.sheets).toEqual(['1-参数', '汇总']);
      expect(out.val_sub).toBe(0.75);
      expect(out.val_sum).toBe(1.0);
      expect(out.score).toBe(10.0);
      expect(out.has_verifier_reporter).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('初牛合成底座与 office_lint 获得 _xlfn 统计分布求值与列角色检索，且保留 VerifierReporter 契约', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'cage-u1-chuniu-'));
    try {
      const chuniuScriptDir = join(repositoryRoot, 'projects', '初牛', 'scripts');
      const goodXlsx = join(tmpDir, 'stats_ok.xlsx');
      const badXlsx = join(tmpDir, 'div_err.xlsx');

      const pyCode = `
import json, sys, zipfile
sys.path.insert(0, ${JSON.stringify(chuniuScriptDir)})
import chuniu_verifier_lib as lib

def build_xlsx(path, b5_formula, b5_cached="0"):
    with zipfile.ZipFile(path, 'w') as zf:
        zf.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>')
        zf.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        zf.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Stats" sheetId="1" r:id="rId1"/></sheets></workbook>')
        zf.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>')
        zf.writestr('xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>指标名称</t></si><si><t>样本均值</t></si><si><t>合计值</t></si></sst>')
        zf.writestr('xl/worksheets/sheet1.xml', f'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2"><v>10</v></c><c r="B2"><f>_xlfn.STDEV.S(A2:A5)</f><v>12.909944</v></c><c r="C2"><v>100</v></c></row><row r="3"><c r="A3"><v>20</v></c><c r="B3"><f>_xlfn.PERCENTILE.INC(A2:A5,0.5)</f><v>25</v></c></row><row r="4"><c r="A4"><v>30</v></c><c r="B4"><f>_xlfn.T.DIST.2T(2.0,10)</f><v>0.073388</v></c></row><row r="5"><c r="A5"><v>40</v></c><c r="B5"><f>{b5_formula}</f><v>{b5_cached}</v></c></row></sheetData></worksheet>')

build_xlsx(${JSON.stringify(goodXlsx)}, "SUMPRODUCT(--(A2:A5&gt;15),--(A2:A5&lt;&gt;30))", "2")
build_xlsx(${JSON.stringify(badXlsx)}, "1/0", "0")

ev = lib.ExcelEvaluator(${JSON.stringify(goodXlsx)})
stdev_val = ev.evaluate_cell("Stats", "B2")
p50_val = ev.evaluate_cell("Stats", "B3")
tdist_val = ev.evaluate_cell("Stats", "B4")
sumprod_bcast = ev.evaluate_cell("Stats", "B5")

rep = lib.VerifierReporter(task_id="CHUNIU-DEMO")
rep.add_subchecks("G1", [lib.SubCheck("s1", True, expected=1, observed=1, deduction_reason="")], weight=20.0, is_critical_constraint=True)
payload = rep.build_scores_report()

print(json.dumps({
    "stdev": round(float(stdev_val), 4),
    "p50": round(float(p50_val), 4),
    "tdist": round(float(tdist_val), 5),
    "sumprod_bcast": round(float(sumprod_bcast), 4),
    "has_role_finder": hasattr(ev, "find_metric_by_column_role"),
    "schema_version": payload["schema_version"],
    "score_100": payload["score_100"],
    "cap_applied": payload["cap_applied"],
}))
`;
      const proc = runPythonClean(['-c', pyCode]);
      expect(proc.status).toBe(0);
      const out = JSON.parse(proc.stdout.trim());
      expect(out.stdev).toBeCloseTo(12.9099, 3);
      expect(out.p50).toBe(25);
      expect(out.tdist).toBeCloseTo(0.07339, 4);
      expect(out.sumprod_bcast).toBe(2);
      expect(out.has_role_finder).toBe(true);
      expect(out.schema_version).toBe('chuniu.scores.v1');
      expect(out.score_100).toBe(100);
      expect(out.cap_applied).toBe(false);

      // 初牛 office_lint.py 现支持 _xlfn.STDEV.S / PERCENTILE.INC / T.DIST.2T 且对 1/0 零容忍拦截
      const lintScript = join(chuniuScriptDir, 'office_lint.py');
      const okLint = runPythonClean([lintScript, goodXlsx]);
      expect(okLint.status).toBe(0);

      const errLint = runPythonClean([lintScript, badXlsx]);
      expect(errLint.status).toBe(1);
      expect(errLint.stdout + errLint.stderr).toContain('#DIV/0!');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('U2: 单文件组装、多垂类自动同步、出题前指纹对齐与安全防线', () => {
  test('多垂类 skill/ + skills/* 原子同步、0 写盘幂等、scanProjectPrompt 无 409、pinned 冻结与越界拦截', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'cage-u2-sync-'));
    try {
      const fakeCoreDir = join(tmpRoot, 'core');
      const projDir = join(tmpRoot, 'DemoProject');
      await mkdir(fakeCoreDir, { recursive: true });
      await mkdir(join(projDir, 'scripts'), { recursive: true });
      await mkdir(join(projDir, 'skill'), { recursive: true });
      await mkdir(join(projDir, 'skills', 'legal', 'assets'), { recursive: true });
      await mkdir(join(projDir, 'skills', 'bio'), { recursive: true });

      await writeFile(
        join(fakeCoreDir, 'office_lint.py'),
        '#!/usr/bin/env python3\nprint("lint-v1")\n',
        'utf8',
      );
      await writeFile(
        join(fakeCoreDir, 'ooxml_verifier_core.py'),
        '#!/usr/bin/env python3\n"""core doc"""\nfrom __future__ import annotations\nCORE_VERSION = "v1"\n',
        'utf8',
      );
      await writeFile(
        join(projDir, 'scripts', 'demo_tail.py'),
        'TAIL_MARKER = "buyer-v1"\ndef verify():\n    return f"{CORE_VERSION}:{TAIL_MARKER}"\n',
        'utf8',
      );

      const validSkillMd = (name: string) =>
        `---\nname: ${name}\ndescription: Demo vertical skill\n---\n\n# ${name}\n\n请复用 [demo_lib.py](assets/demo_lib.py) 编写校验脚本。\n`;
      await writeFile(join(projDir, 'skill', 'SKILL.md'), validSkillMd('demo-root'), 'utf8');
      await writeFile(join(projDir, 'skills', 'legal', 'SKILL.md'), validSkillMd('demo-legal'), 'utf8');
      // bio 垂类初始还没有 assets/ 目录，仅在 SKILL.md 引用了 assets/demo_lib.py
      await writeFile(join(projDir, 'skills', 'bio', 'SKILL.md'), validSkillMd('demo-bio'), 'utf8');

      await writeFile(
        join(projDir, 'scripts', 'cage-tools.json'),
        JSON.stringify(
          {
            schema_version: 'ai_distill.cage_tools.v1',
            shared_office_lint: 'scripts/office_lint.py',
            verifier_bundle: {
              tail_path: 'scripts/demo_tail.py',
              output_script_path: 'scripts/demo_lib.py',
              skill_asset_filename: 'demo_lib.py',
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      // 1. 首次同步：生成 scripts/office_lint.py + scripts/demo_lib.py + 3 个 Skill 下的 assets/demo_lib.py
      const first = await syncProjectCageTools(projDir, { pythonCoreDir: fakeCoreDir });
      expect(first.configured).toBe(true);
      expect(first.drifted_files).toEqual([]);
      expect(first.updated_files.sort()).toEqual([
        'scripts/demo_lib.py',
        'scripts/office_lint.py',
        'skill/assets/demo_lib.py',
        'skills/bio/assets/demo_lib.py',
        'skills/legal/assets/demo_lib.py',
      ]);

      // 校验 from __future__ import annotations 位于首个非注释语句，Python AST 与执行均合法
      const pyVerify = runPythonClean([
        '-c',
        `import sys; sys.path.insert(0, ${JSON.stringify(join(projDir, 'scripts'))}); import demo_lib; print(demo_lib.verify())`,
      ]);
      expect(pyVerify.status).toBe(0);
      expect(pyVerify.stdout.trim()).toBe('v1:buyer-v1');

      // 核验全部副本 SHA-256 逐字节一致
      await assertProjectSkillAssetCopiesSynced({
        projectRoot: projDir,
        projectLabel: 'DemoProject',
        masterScriptRelPath: 'scripts/demo_lib.py',
        assetFilename: 'demo_lib.py',
      });

      // 2. 二次同步幂等性：0 写盘
      const second = await syncProjectCageTools(projDir, { pythonCoreDir: fakeCoreDir });
      expect(second.updated_files).toEqual([]);
      expect(second.drifted_files).toEqual([]);

      // 3. 修改 tail 后：--check 检出漂移；模拟 jobs.ts 在 scanProjectPrompt 前自动同步，无 409 错位
      await writeFile(
        join(projDir, 'scripts', 'demo_tail.py'),
        'TAIL_MARKER = "buyer-v2"\ndef verify():\n    return f"{CORE_VERSION}:{TAIL_MARKER}"\n',
        'utf8',
      );
      const driftCheck = await syncProjectCageTools(projDir, { checkOnly: true, pythonCoreDir: fakeCoreDir });
      expect(driftCheck.drifted_files.length).toBe(4);

      await syncProjectCageTools(projDir, { checkOnly: false, pythonCoreDir: fakeCoreDir });
      const promptSnap = await scanProjectPrompt(projDir, join(projDir, 'skills', 'bio'));
      await verifyFrozenProjectPrompt(promptSnap);
      const promptFiles = await readProjectPrompt(promptSnap);
      expect(promptFiles.some((f) => f.path === 'skill/assets/demo_lib.py')).toBe(true);

      // 核对真实仓库 ALE 调用 ensureCageToolsSyncedForAuthoring + scanProjectPrompt 零异常
      const aleRoot = join(repositoryRoot, 'projects', '阿里ALE');
      await ensureCageToolsSyncedForAuthoring(aleRoot);
      const aleSnap = await scanProjectPrompt(aleRoot, join(aleRoot, 'skills', 'life_science'));
      await verifyFrozenProjectPrompt(aleSnap);
      const alePromptRead = await readProjectPrompt(aleSnap);
      expect(alePromptRead.some((f) => f.path === 'skill/assets/ale_grader_lib.py')).toBe(true);

      // 4. pinned: true 版本冻结：升级公共核心不影响已冻结项目的 scripts/demo_lib.py
      const beforePinSha = sha256Hex(await readFile(join(projDir, 'scripts', 'demo_lib.py')));
      await writeFile(
        join(projDir, 'scripts', 'cage-tools.json'),
        JSON.stringify(
          {
            schema_version: 'ai_distill.cage_tools.v1',
            pinned: true,
            shared_office_lint: 'scripts/office_lint.py',
            verifier_bundle: {
              tail_path: 'scripts/demo_tail.py',
              output_script_path: 'scripts/demo_lib.py',
              skill_asset_filename: 'demo_lib.py',
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(
        join(fakeCoreDir, 'ooxml_verifier_core.py'),
        '#!/usr/bin/env python3\nfrom __future__ import annotations\nCORE_VERSION = "v999-breaking"\n',
        'utf8',
      );
      const pinnedRes = await syncProjectCageTools(projDir, { pythonCoreDir: fakeCoreDir });
      expect(pinnedRes.pinned).toBe(true);
      expect(pinnedRes.updated_files).toEqual([]);
      const afterPinSha = sha256Hex(await readFile(join(projDir, 'scripts', 'demo_lib.py')));
      expect(afterPinSha).toBe(beforePinSha);

      // 5. 安全防线：拦截 ../ 路径穿越与符号链接目标
      await writeFile(
        join(projDir, 'scripts', 'cage-tools.json'),
        JSON.stringify({
          schema_version: 'ai_distill.cage_tools.v1',
          shared_office_lint: '../escaped.py',
        }),
        'utf8',
      );
      await expect(syncProjectCageTools(projDir, { pythonCoreDir: fakeCoreDir })).rejects.toThrow(/路径不安全/);

      const symTarget = join(projDir, 'scripts', 'sym_lint.py');
      await symlink(join(fakeCoreDir, 'office_lint.py'), symTarget);
      await writeFile(
        join(projDir, 'scripts', 'cage-tools.json'),
        JSON.stringify({
          schema_version: 'ai_distill.cage_tools.v1',
          shared_office_lint: 'scripts/sym_lint.py',
        }),
        'utf8',
      );
      await expect(syncProjectCageTools(projDir, { pythonCoreDir: fakeCoreDir })).rejects.toThrow(/严禁符号链接/);

      // assembleSingleFileVerifierBundle 缺少 future 锚点时显式报错
      expect(() =>
        assembleSingleFileVerifierBundle({
          coreSource: 'print("no future")',
          tailSource: 'x = 1',
          tailRelPath: 'scripts/t.py',
        }),
      ).toThrow(/from __future__ import annotations/);
    } finally {
      await rm(tmpDirOrRoot(tmpRoot), { recursive: true, force: true });
    }
  });
});

function tmpDirOrRoot(p: string): string {
  return p;
}

describe('U3: 确定性 DOCX 二进制复现与冻结材料解析', () => {
  test('buildDeterministicMaterialDocx 跨时间重复构建产出逐字节一致的 SHA-256，且支持原件与 DOCX 双解析', async () => {
    const sampleInput = {
      text: '# 财务尽调备忘录\n\n| 年度 | 营收（万元） |\n| --- | --- |\n| 2024 | 12,500.00 |\n| 2025 | 15,800.50 |\n',
    };
    const docxA = await buildDeterministicMaterialDocx(sampleInput);
    await new Promise((r) => setTimeout(r, 25));
    const docxB = await buildDeterministicMaterialDocx(sampleInput);

    const shaA = sha256Hex(docxA);
    const shaB = sha256Hex(docxB);
    expect(shaA).toBe(shaB);
    expect(docxA.byteLength).toBe(docxB.byteLength);
    expect(docxA).toEqual(docxB);

    // 验证 resolveCagedInputMaterials 同时支持原件二进制直通与确定性 DOCX 还原
    const rawCsvBytes = new TextEncoder().encode('id,val\n1,42.5\n');
    const rawCsvSha = sha256Hex(rawCsvBytes);
    const resolvedRaw = await resolveCagedInputMaterials(
      [{ path: 'environment/input/panel.csv', sha256: rawCsvSha }],
      [
        {
          id: 'm1',
          original_files: [
            {
              name: 'panel.csv',
              sha256: rawCsvSha,
              content_base64: Buffer.from(rawCsvBytes).toString('base64'),
            },
          ],
        },
      ],
      { allowedPathPrefixes: ['environment/input/', 'input/raw/'] },
    );
    expect(resolvedRaw).toHaveLength(1);
    expect(resolvedRaw[0]!.name).toBe('panel.csv');
    expect(resolvedRaw[0]!.sha256).toBe(rawCsvSha);

    const resolvedDocx = await resolveCagedInputMaterials(
      [{ path: 'environment/model_visible_data_room/附件1.docx', sha256: shaA }],
      [{ id: 'm2', sha256: sha256Hex(sampleInput.text), text: sampleInput.text }],
      { allowedPathPrefixes: ['environment/model_visible_data_room/'] },
    );
    expect(resolvedDocx).toHaveLength(1);
    expect(resolvedDocx[0]!.name).toBe('附件1.docx');
    expect(resolvedDocx[0]!.sha256).toBe(shaA);

    // 验证多原件直通即使仅部分出现在 declaredInputs 中仍完整保留全部冻结原件
    const rawPdfBytes = new TextEncoder().encode('%PDF-1.4 sample');
    const rawPdfSha = sha256Hex(rawPdfBytes);
    const resolvedMultiRaw = await resolveCagedInputMaterials(
      [{ path: 'environment/data/panel.csv', sha256: rawCsvSha }],
      [
        {
          id: 'm-multi-raw',
          original_files: [
            { name: 'panel.csv', sha256: rawCsvSha, content_base64: Buffer.from(rawCsvBytes).toString('base64') },
            { name: 'protocol.pdf', sha256: rawPdfSha, content_base64: Buffer.from(rawPdfBytes).toString('base64') },
          ],
        },
      ],
      { allowedPathPrefixes: ['environment/data/'], splitPreparedDocumentsByTitle: true },
    );
    expect(resolvedMultiRaw.map((m) => m.name)).toEqual(['panel.csv', 'protocol.pdf']);

    // 验证提取、脱敏、整理的标题逐份构建确定性 001-<整理标题>.docx，且同时兼容历史合册 附件1.docx
    const organizedAttachment = {
      id: 'm-org',
      sha256: sha256Hex('organized-text'),
      text: '卷一正文\n\n卷二正文\n\n卷三正文',
      prepared_documents: [
        { id: 'doc-1', title: '民事判决书', text: '一审判决：判令被告偿还本金 500 万元。' },
        { id: 'doc-2', title: '执行裁定书（冻结银行存款）', text: '裁定冻结被执行人银行存款 200 万元。' },
        { id: 'doc-3', title: '民事判决书', duplicate_of: 'doc-1', text: '重复归档的一审判决书副本。' },
      ],
    };
    const splitA = await buildDeterministicPreparedDocxFiles([organizedAttachment]);
    await new Promise((r) => setTimeout(r, 15));
    const splitB = await buildDeterministicPreparedDocxFiles([organizedAttachment]);
    expect(splitA.map((x) => x.name)).toEqual([
      '001-民事判决书.docx',
      '002-执行裁定书(冻结银行存款).docx',
      '003-民事判决书.docx',
    ]);
    expect(splitA.map((x) => x.sha256)).toEqual(splitB.map((x) => x.sha256));

    const resolvedSplit = await resolveCagedInputMaterials(
      [{ path: `environment/data/${splitA[1]!.name}`, sha256: splitA[1]!.sha256 }],
      [organizedAttachment],
      { allowedPathPrefixes: ['environment/data/'], splitPreparedDocumentsByTitle: true },
    );
    expect(resolvedSplit.map((m) => m.name)).toEqual([
      '001-民事判决书.docx',
      '002-执行裁定书(冻结银行存款).docx',
      '003-民事判决书.docx',
    ]);
    expect(resolvedSplit.map((m) => m.sha256)).toEqual(splitA.map((x) => x.sha256));

    // 若历史草稿显式绑定合册 附件1.docx 的 SHA-256，仍无损兼容返回 附件1.docx
    const combinedBytes = await buildDeterministicMaterialDocx(organizedAttachment);
    const combinedSha = sha256Hex(combinedBytes);
    const resolvedLegacyCombined = await resolveCagedInputMaterials(
      [{ path: 'environment/data/附件1.docx', sha256: combinedSha }],
      [organizedAttachment],
      { allowedPathPrefixes: ['environment/data/'], splitPreparedDocumentsByTitle: true },
    );
    expect(resolvedLegacyCombined).toHaveLength(1);
    expect(resolvedLegacyCombined[0]!.name).toBe('附件1.docx');
    expect(resolvedLegacyCombined[0]!.sha256).toBe(combinedSha);

    // 验证合册混合 PDF（矢量页 + 扫描凭证页）跨调用逐字节 SHA-256 恒定、不回落混入 .docx，且 Poppler/Tesseract 软件映射小写精准
    const tmpCache = await mkdtemp(join(tmpdir(), 'hybrid-pdf-cache-test-'));
    try {
      const hybridAtt = {
        id: 'att-hybrid-1',
        sha256: 'b'.repeat(64),
        text: '合并摘要',
        prepared_documents: [
          { id: 'd1', title: '劳务清包合同', text: '甲方与乙方签订劳务合同，单价54元每平方米。' },
          { id: 'd2', title: '安装班组决算单', text: '决算合计人民币985588.00元。' },
          { id: 'd3', title: '一审民事判决书', text: '本院认为应当按结算金额支付工程款。' },
        ],
      };
      const volsA = await buildDeterministicPreparedHybridPdfVolumes([hybridAtt], { cacheDir: tmpCache });
      const volsB = await buildDeterministicPreparedHybridPdfVolumes([hybridAtt], { cacheDir: tmpCache });
      expect(volsA.length).toBeGreaterThanOrEqual(1);
      expect(volsA.map((v) => v.sha256)).toEqual(volsB.map((v) => v.sha256));
      expect(Buffer.from(volsA[0]!.bytes.subarray(0, 5)).toString('utf8')).toBe('%PDF-');
      expect(volsA.some((v) => v.scan_pages.length > 0)).toBe(true);

      const resolvedHybrid = await resolveCagedInputMaterials(
        volsA.map((v) => ({ path: `environment/data/${v.name}`, sha256: v.sha256 })),
        [hybridAtt],
        { allowedPathPrefixes: ['environment/data/'], splitPreparedDocumentsByTitle: true, cacheDir: tmpCache },
      );
      expect(resolvedHybrid.map((m) => m.name)).toEqual(volsA.map((v) => v.name));
      expect(resolvedHybrid.every((m) => m.name.endsWith('.pdf'))).toBe(true);

      const lockOut = await runCagedPreAuthoringLock(
        {
          project_key: 'ALE',
          project_id: 'p1',
          workflow_id: 'w1',
          materials: [hybridAtt],
          authoring_direction: '[input_mode=prepared_pdf_hybrid] 全卷穿透审计',
        },
        {
          projectRoot: join(repositoryRoot, 'projects', '阿里ALE'),
          projectLabel: 'ALE',
          mountDir: 'environment/data',
          mountPathField: 'environment_input_path',
          lockedArrayKey: 'locked_environment_inputs',
          splitPreparedDocumentsByTitle: true,
          enablePreparedPdfHybridByDirection: true,
        },
      );
      expect((lockOut.frozen_metadata as any)?.input_mode).toBe('prepared_pdf_hybrid');

      const sw = classifyProfessionalSoftware(
        ['Poppler 22.02.0', 'Tesseract OCR 4.1.1'],
        ['poppler-utils=22.02.0-2ubuntu0.14', 'tesseract-ocr=4.1.1-2.1build1'],
      );
      expect(sw[0]!.identifiers).toContain('pdfimages');
      expect(sw[1]!.verify_command).toBe('command -v tesseract');
      const counted = countProfessionalSoftwareCalls(
        [
          {
            role: 'assistant',
            tool_calls: [
              { function: { name: 'run_shell', arguments: '{"command":"pdftotext -layout a.pdf -"}' } },
              { function: { name: 'run_shell', arguments: '{"command":"tesseract page.png stdout -l chi_sim"}' } },
            ],
          },
        ],
        ['Poppler 22.02.0', 'Tesseract OCR 4.1.1'],
        ['poppler-utils=22.02.0-2ubuntu0.14', 'tesseract-ocr=4.1.1-2.1build1'],
      );
      expect(counted.totalCalls).toBe(2);

      // 验证 selectHybridScanDocIndices 默认 v2 保持已锁题目 0 漂移，显式 v3 在无一级/二级关键词时确定性保底抽取工商/财务短页转扫描页
      const corporateDocs = [
        { index: 1, name: '001.docx', title: '有限责任公司章程', sizeBytes: 18000 },
        { index: 2, name: '002.docx', title: '外商投资企业联合年检报告书', sizeBytes: 12000 },
        { index: 3, name: '003.docx', title: '年度资产负债表及利润表', sizeBytes: 9500 },
        { index: 4, name: '004.docx', title: '董事会决议（一）', sizeBytes: 4200 },
        { index: 5, name: '005.docx', title: '董事会决议（二）', sizeBytes: 4300 },
        { index: 6, name: '006.docx', title: '股权转让协议', sizeBytes: 16500 },
        { index: 7, name: '007.docx', title: '法律意见书草稿', sizeBytes: 21000 },
        { index: 8, name: '008.docx', title: '股东会纪要', sizeBytes: 5100 },
      ];
      expect([...selectHybridScanDocIndices(corporateDocs, 'v2')]).toEqual([]);
      const v3Selected = [...selectHybridScanDocIndices(corporateDocs, 'v3')].sort((a, b) => a - b);
      expect(v3Selected).toEqual([2, 3]);
    } finally {
      await rm(tmpCache, { recursive: true, force: true });
    }
  }, 30_000);
});
