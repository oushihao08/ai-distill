/**
 * 职责：Step 4 出题沙盒内前置确定性物理与 OOXML 结构自检脚本（`check-author-draft.ts`）。
 * 主要公开入口：`checkAuthorDraft(workspace)`，由 `server/lifecycle/projects/ale-expert.ts` 经 `Bun.build` 打包为 `input/check-project-draft.mjs`，亦可供 CLI `workflow authoring check-ale-draft` 调用。
 * 边界：100% 确定性物理外壳、SHA-256 隔离、清单 1:1 对齐与 OOXML 公式/缓存/元数据/校验位/表头结构检查，0 模型调用，严禁任何语义/词频/字数伪智能审查。
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readSafeCliResultText } from '../../../server/agent/cli-runtime';
import {
  compareTopRubric,
  isSafeRelativePath,
  resolveAleExpertTaskIdFromDraft,
  runSubprocessCmd,
  sha256Hex,
  stripLeadingOutputDir,
  stripLeadingStarterDir,
  validateAleExpertPackageShell,
} from './contracts';

const OOXML_STRUCTURE_CHECK_PY = `
import json, re, sys, xml.etree.ElementTree as ET, zipfile

NS = {"x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
issues = []

def col_to_idx(col):
    n = 0
    for ch in col:
        n = n * 26 + (ord(ch.upper()) - 64)
    return n

for path in sys.argv[1:]:
    if not path.lower().endswith(".xlsx"):
        continue
    with zipfile.ZipFile(path, "r") as zf:
        wb = ET.fromstring(zf.read("xl/workbook.xml"))
        rels = {}
        if "xl/_rels/workbook.xml.rels" in zf.namelist():
            rroot = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            for rel in rroot:
                tgt = rel.attrib.get("Target", "").lstrip("/")
                rels[rel.attrib.get("Id", "")] = tgt if tgt.startswith("xl/") else f"xl/{tgt}"
        sheets = []
        sroot = wb.find("x:sheets", NS)
        if sroot is not None:
            for sh in sroot:
                rid = sh.attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id", "")
                tgt = rels.get(rid, "")
                if tgt and tgt in zf.namelist():
                    sheets.append((sh.attrib.get("name", tgt), tgt))
        for sh_name, tgt in sheets:
            root = ET.fromstring(zf.read(tgt))
            row_nonempty = {}
            max_col_used = 0
            for c in root.findall(".//x:sheetData/x:row/x:c", NS):
                coord = c.attrib.get("r", "")
                m = re.match(r"^([A-Z]+)(\\d+)$", coord)
                f_el = c.find("x:f", NS)
                v_el = c.find("x:v", NS)
                is_el = c.find("x:is", NS)
                if f_el is not None and f_el.text and re.search(r"\\bTEXT\\s*\\(", f_el.text, re.I):
                    issues.append(f"{path} [{sh_name}!{coord}] 公式含 TEXT()（离线 v1 缓存会退化为裸序列号，请改用原生数值/日期序列配单元格 number_format）")
                has_val = (f_el is not None and bool(f_el.text)) or (v_el is not None and v_el.text is not None) or (is_el is not None)
                if m and has_val:
                    cidx, ridx = col_to_idx(m.group(1)), int(m.group(2))
                    max_col_used = max(max_col_used, cidx)
                    row_nonempty.setdefault(ridx, set()).add(cidx)
            for mc in root.findall(".//x:mergeCells/x:mergeCell", NS):
                ref = mc.attrib.get("ref", "")
                mm = re.match(r"^([A-Z]+)(\\d+):([A-Z]+)(\\d+)$", ref)
                if not mm:
                    continue
                c1, r1, c2, r2 = col_to_idx(mm.group(1)), int(mm.group(2)), col_to_idx(mm.group(3)), int(mm.group(4))
                span = c2 - c1 + 1
                if r1 == r2 and r1 in (2, 3) and span >= 4 and len(row_nonempty.get(r1, set())) == 1:
                    next_cols = len(row_nonempty.get(r1 + 1, set()))
                    next2_cols = len(row_nonempty.get(r1 + 2, set()))
                    # 若紧邻下一行并非完整多列表头（例如下一行已是少于 span 一半表头或直接进入数据，且合并行吞没了本应放置表头的第2行）
                    if next_cols >= 4 and r1 == 2:
                        # 检查 r1+1 是否包含公式格（若 r1+1 已含公式或数值数据行，则 r1 合并直接导致整表缺失列头）
                        r_next_has_formula = False
                        for c in root.findall(f".//x:sheetData/x:row[@r='{r1+1}']/x:c", NS):
                            if c.find("x:f", NS) is not None:
                                r_next_has_formula = True
                                break
                        if r_next_has_formula:
                            issues.append(f"{path} [{sh_name}!{ref}] 表头行跨 {span} 列整体合并，导致第 {r1+1} 行数据列缺失独立表头")

print(json.dumps(issues, ensure_ascii=False))
`;

function decodeStrictBase64(b64: string, label: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error(`${label} 的 content_base64 不是合法的 Base64 编码`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.byteLength === 0) {
    throw new Error(`${label} 解码后字节数为 0`);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function resolveWorkspaceOfficeLint(workspace: string): Promise<string | null> {
  const direct = join(workspace, 'skill', 'assets', 'office_lint.py');
  if (existsSync(direct)) return direct;
  const projectCtx = join(workspace, 'input', 'project-context', 'skill', 'assets', 'office_lint.py');
  if (existsSync(projectCtx)) return projectCtx;
  const skillsDir = join(workspace, 'skills');
  if (existsSync(skillsDir)) {
    const entries = (await readdir(skillsDir)).sort((a, b) => a.localeCompare(b, 'en'));
    for (const entry of entries) {
      const candidate = join(skillsDir, entry, 'assets', 'office_lint.py');
      if (existsSync(candidate)) return candidate;
    }
  }
  const repoCandidate = join(workspace, 'projects', 'ALE专家出题', 'scripts', 'office_lint.py');
  if (existsSync(repoCandidate)) return repoCandidate;
  return null;
}

/** 确定性字符集编码边界检查：中文任务新增文本与细则严禁混入日文平假名/片假名（如输入法误敲“の”）。 */
const JAPANESE_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;

function assertNoJapaneseKanaInChinesePkg(pkg: ReturnType<typeof resolveAleExpertTaskIdFromDraft>['pkg']): void {
  if (!/[\u4E00-\u9FFF]/.test(pkg.task_name ?? '')) return;
  const fields: Array<[string, string]> = [
    ['task_name', pkg.task_name],
    ['task_overview', pkg.task_overview],
    ['detailed_requirements', pkg.detailed_requirements],
    ...(pkg.hidden_difficulties ?? []).map((s, i) => [`hidden_difficulties[${i}]`, s] as [string, string]),
    ...(pkg.input_material_manifest ?? []).flatMap((m, i) => [
      [`input_material_manifest[${i}].content_summary`, m.content_summary] as [string, string],
      [`input_material_manifest[${i}].business_usage`, m.business_usage] as [string, string],
      [`input_material_manifest[${i}].source_and_redaction_note`, m.source_and_redaction_note] as [string, string],
    ]),
    ...(pkg.rubric_items ?? []).flatMap((r) => [
      [`rubric_items.${r.id}.target_and_points`, r.target_and_points] as [string, string],
      [`rubric_items.${r.id}.pass_criteria`, r.pass_criteria] as [string, string],
      [`rubric_items.${r.id}.professional_rationale`, r.professional_rationale] as [string, string],
      [`rubric_items.${r.id}.numeric_and_tolerance`, r.numeric_and_tolerance] as [string, string],
      [`rubric_items.${r.id}.acceptable_alternatives`, r.acceptable_alternatives] as [string, string],
      [`rubric_items.${r.id}.failure_candidates`, r.failure_candidates] as [string, string],
    ]),
  ];
  const hits: string[] = [];
  for (const [label, text] of fields) {
    const m = JAPANESE_KANA_RE.exec(String(text ?? ''));
    if (m) hits.push(`${label} 含非中文假名字符“${m[0]}”`);
  }
  if (hits.length > 0) {
    throw new Error(`中文任务包字符集编码校验失败：${hits.slice(0, 6).join('；')}`);
  }
}

export async function checkAuthorDraft(workspace: string): Promise<void> {
  const output = resolve(workspace, 'output');
  const draft = JSON.parse(await readSafeCliResultText(output, resolve(output, 'result.json'), true));
  const { pkg } = resolveAleExpertTaskIdFromDraft(draft);
  const shell = validateAleExpertPackageShell(pkg);
  if (!shell.passed) throw new Error(shell.issues.join('；'));
  if (draft.rubric !== undefined && !compareTopRubric(draft.rubric, pkg).consistent) {
    throw new Error('顶层 rubric 与项目 rubric_items 的逐条编号或分值不一致。');
  }
  assertNoJapaneseKanaInChinesePkg(pkg);

  // 若存在干净沙盒 input/input.json 的 raw_files（或 input/raw 目录），确定性校验 input_material_manifest 文件名 1:1 对齐；
  // 默认 db_text 模式下无 raw_files，则按 materials[].path 提取 basename（如 附件1.txt）做 1:1 对齐。
  // 当 input.json 提供 64 位 sha256 且 manifest 条目显式填写了非空 sha256 时，同时核验 SHA-256 同源一致。
  const inputJsonPath = resolve(workspace, "input", "input.json");
  const inputRawDir = resolve(workspace, "input", "raw");
  let expectedNames: string[] = [];
  const expectedShas = new Map<string, string>();
  let expectedSource = "input/raw";
  const HEX64_RE = /^[a-f0-9]{64}$/i;
  if (existsSync(inputJsonPath)) {
    try {
      const inputData = JSON.parse(await readFile(inputJsonPath, "utf8"));
      const rawFiles = Array.isArray(inputData?.raw_files) ? inputData.raw_files : [];
      for (const m of rawFiles) {
        const name = typeof m?.name === "string" ? m.name.trim() : "";
        if (!name || name === "输入材料说明.txt" || name.startsWith(".")) continue;
        expectedNames.push(name);
        if (typeof m?.sha256 === "string" && HEX64_RE.test(m.sha256.trim())) {
          expectedShas.set(name, m.sha256.trim().toLowerCase());
        }
      }
      expectedNames.sort((a: string, b: string) => a.localeCompare(b, "en"));
      if (expectedNames.length === 0) {
        const materials = Array.isArray(inputData?.materials) ? inputData.materials : [];
        const dbTextNames: string[] = [];
        for (const m of materials) {
          const name = typeof m?.path === "string" && m.path.trim() ? basename(m.path.trim()) : "";
          if (!name || name === "输入材料说明.txt" || name.startsWith(".")) continue;
          dbTextNames.push(name);
          if (typeof m?.sha256 === "string" && HEX64_RE.test(m.sha256.trim())) {
            expectedShas.set(name, m.sha256.trim().toLowerCase());
          }
        }
        dbTextNames.sort((a: string, b: string) => a.localeCompare(b, "en"));
        if (dbTextNames.length > 0) {
          expectedNames = dbTextNames;
          expectedSource = "db_text: input/attachments";
        }
      }
    } catch {
      // ignore malformed input.json
    }
  }
  if (expectedNames.length === 0 && existsSync(inputRawDir)) {
    expectedNames = (await readdir(inputRawDir))
      .map((n) => n.trim())
      .filter((n) => Boolean(n) && n !== "输入材料说明.txt" && !n.startsWith("."))
      .sort((a: string, b: string) => a.localeCompare(b, "en"));
    expectedSource = "input/raw";
  }
  if (expectedNames.length > 0) {
    const manifestNames = pkg.input_material_manifest
      .map((m) => m.filename.trim())
      .sort((a: string, b: string) => a.localeCompare(b, "en"));
    if (JSON.stringify(expectedNames) !== JSON.stringify(manifestNames)) {
      throw new Error(
        `input_material_manifest 文件名与挂载输入文件（${expectedSource}）不 1:1 一致：期望 [${expectedNames.join(", ")}]，实际 [${manifestNames.join(", ")}]`,
      );
    }
    for (const m of pkg.input_material_manifest) {
      const name = m.filename.trim();
      const declaredSha = typeof m.sha256 === "string" ? m.sha256.trim().toLowerCase() : "";
      const expectedSha = expectedShas.get(name);
      if (declaredSha && expectedSha && declaredSha !== expectedSha) {
        throw new Error(
          `input_material_manifest[${name}] 声明 SHA-256 (${declaredSha}) 与挂载输入文件（${expectedSource}）不符 (${expectedSha})`,
        );
      }
    }
  }

  // 解码 starter_project_files 与 reference_files 执行 SHA-256 隔离与 OOXML 物理校验
  const tempRoot = await mkdtemp(join(tmpdir(), 'ale-check-draft-'));
  try {
    const starterShas = new Set<string>();
    const starterDir = join(tempRoot, 'starter');
    const refDir = join(tempRoot, 'ref');
    const officeTargets: Array<{ absPath: string; label: string; isRefXlsx: boolean }> = [];

    for (const [idx, sf] of (pkg.starter_project_files ?? []).entries()) {
      const rel = stripLeadingStarterDir(sf.path.trim());
      if (!isSafeRelativePath(rel)) throw new Error(`starter_project_files[${idx}] 路径不安全: ${sf.path}`);
      const bytes = decodeStrictBase64(sf.content_base64, `starter_project_files[${idx}] (${sf.path})`);
      const actualSha = sha256Hex(bytes);
      if (sf.sha256 && /^[a-f0-9]{64}$/i.test(sf.sha256.trim()) && sf.sha256.trim().toLowerCase() !== actualSha) {
        throw new Error(`starter_project_files[${idx}] (${sf.path}) 声明 SHA-256 与实际解码字节不符`);
      }
      starterShas.add(actualSha);
      const abs = join(starterDir, rel);
      await mkdirParent(abs);
      await writeFile(abs, bytes, { mode: 0o600 });
      if (/\.(?:xlsx|docx)$/i.test(rel)) {
        officeTargets.push({ absPath: abs, label: `原始项目文件/${rel}`, isRefXlsx: false });
      }
    }

    for (const [idx, rf] of pkg.reference_files.entries()) {
      const rel = stripLeadingOutputDir(rf.path.trim());
      if (!isSafeRelativePath(rel)) throw new Error(`reference_files[${idx}] 路径不安全: ${rf.path}`);
      const bytes = decodeStrictBase64(rf.content_base64, `reference_files[${idx}] (${rf.path})`);
      const actualSha = sha256Hex(bytes);
      if (rf.sha256 && /^[a-f0-9]{64}$/i.test(rf.sha256.trim()) && rf.sha256.trim().toLowerCase() !== actualSha) {
        throw new Error(`reference_files[${idx}] (${rf.path}) 声明 SHA-256 与实际解码字节不符`);
      }
      if (starterShas.has(actualSha)) {
        throw new Error(`参考结果 ${rf.path} 与原始项目文件发生二进制 SHA-256 重合`);
      }
      const abs = join(refDir, rel);
      await mkdirParent(abs);
      await writeFile(abs, bytes, { mode: 0o600 });
      if (/\.(?:xlsx|docx)$/i.test(rel)) {
        officeTargets.push({ absPath: abs, label: `output/${rel}`, isRefXlsx: /\.xlsx$/i.test(rel) });
      }
    }

    const officeLintPath = await resolveWorkspaceOfficeLint(resolve(workspace));
    if (officeTargets.length > 0 && officeLintPath) {
      const absFiles = officeTargets.map((t) => t.absPath);
      const labelByAbs = new Map(officeTargets.map((t) => [t.absPath, t]));
      const lintRes = await runSubprocessCmd(
        'python3',
        ['-B', officeLintPath, '--audit-inputs', '--verify-cn-codes', '--json', ...absFiles],
        { timeoutMs: 60_000 },
      );
      let reports: any[] = [];
      try {
        const parsed = JSON.parse(lintRes.stdout);
        if (!Array.isArray(parsed)) throw new Error('not array');
        reports = parsed;
      } catch {
        throw new Error(`office_lint.py 预检失败: ${(lintRes.stderr || lintRes.stdout).slice(0, 400)}`);
      }
      const errors: string[] = [];
      const isOpenSource = String(pkg.software_license ?? '').includes('开源');
      for (const rep of reports) {
        const meta = labelByAbs.get(String(rep?.file ?? ''));
        const name = meta?.label ?? basename(String(rep?.file ?? ''));
        if (String(rep?.status ?? '').toUpperCase() !== 'OK' || Number(rep?.total_formula_errors ?? 0) > 0) {
          errors.push(`${name} 存在公式错误或 OOXML 损坏 (total_formula_errors=${rep?.total_formula_errors ?? 'unknown'})`);
        }
        if (Number(rep?.unverified_formula_count ?? 0) > 0) {
          errors.push(`${name} 存在未验证公式格式单元格 (${rep.unverified_formula_count} 处)`);
        }
        const genWarns: string[] = Array.isArray(rep?.docprops_summary?.generator_warnings)
          ? rep.docprops_summary.generator_warnings
          : [];
        if (genWarns.length > 0) {
          errors.push(`${name} 残留未清痕文档元数据 (${genWarns.join(', ')})，请对最终打包文件执行 --scrub-docprops 并重新编码 Base64`);
        }
        const app = String(rep?.docprops_summary?.application ?? '');
        if (isOpenSource && /WPS\s*Office/i.test(app)) {
          errors.push(`${name} docProps.application 为 "${app}"，与免费/开源软件许可冲突`);
        }
        const invalidCodes = Number(rep?.cn_code_verification?.invalid_count ?? 0);
        if (invalidCodes > 0) {
          errors.push(`${name} 存在 ${invalidCodes} 处不符合 GB 32100/11643 校验位的 18 位证号`);
        }
        if (rep?.type === 'xlsx') {
          const sheets: any[] = Array.isArray(rep?.sheets) ? rep.sheets : [];
          const formulaCount = sheets.reduce((s, sh) => s + Number(sh?.formula_cells ?? 0), 0);
          const missingCount = sheets.reduce(
            (s, sh) => s + Number(sh?.missing_cache_count ?? (sh?.missing_cache_cells?.length ?? 0)),
            0,
          );
          const staleCount = sheets.reduce((s, sh) => s + Number(sh?.stale_cache_cells?.length ?? 0), 0);
          if (meta?.isRefXlsx && formulaCount === 0) {
            errors.push(`${name} 为 0 活公式工作簿`);
          }
          if (missingCount > 0 || staleCount > 0) {
            errors.push(`${name} 存在缺失缓存(${missingCount})或过期缓存(${staleCount})，请执行 office_lint.py --write-cache 后再写入 result.json`);
          }
          const zeroFanout = Array.isArray(rep?.input_audit?.zero_fanout_styled_inputs)
            ? rep.input_audit.zero_fanout_styled_inputs.length
            : 0;
          const constBranch = Array.isArray(rep?.input_audit?.constant_branch_formulas)
            ? rep.input_audit.constant_branch_formulas.length
            : 0;
          if (zeroFanout > 0) {
            errors.push(`${name} 存在 ${zeroFanout} 个零下游引用的假可调输入样式格 (zero_fanout_styled_inputs)`);
          }
          if (constBranch > 0) {
            errors.push(`${name} 存在 ${constBranch} 个恒值假分支公式 (constant_branch_formulas)`);
          }
        }
      }

      const xlsxFiles = officeTargets.filter((t) => /\.xlsx$/i.test(t.absPath)).map((t) => t.absPath);
      if (xlsxFiles.length > 0) {
        const structRes = await runSubprocessCmd(
          'python3',
          ['-B', '-c', OOXML_STRUCTURE_CHECK_PY, ...xlsxFiles],
          { timeoutMs: 30_000 },
        );
        if (structRes.status === 0 && structRes.stdout.trim()) {
          const structIssues = JSON.parse(structRes.stdout) as string[];
          for (const issue of structIssues) {
            let pretty = issue;
            for (const [abs, meta] of labelByAbs.entries()) {
              pretty = pretty.split(abs).join(meta.label);
            }
            errors.push(pretty);
          }
        }
      }

      if (errors.length > 0) {
        throw new Error(errors.join('；'));
      }
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function mkdirParent(filePath: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--workspace' || !args[1])) {
      throw new Error('用法：check-author-draft [--workspace 作者目录]');
    }
    await checkAuthorDraft(resolve(args[1] ?? '.'));
    console.log('题包外壳、内嵌成品缓存/清痕/输入扇出与细则分值核对通过。');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
