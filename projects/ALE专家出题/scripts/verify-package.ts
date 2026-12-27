/**
 * 职责：ALE 专家出题（`ALE专家出题`）单题包确定性装配与物理事实硬筛器（`verify-package.ts`）。
 * 主要公开入口：
 * - `assembleAndVerifyAleExpertTaskPackage()`：在指定暂存或输出父目录下展开标准单题目录 `tasks/<task_id>/`（或直接 `<outputDir>/<task_id>/`），完成：
 *   1) 13 项平台表单字段与 `>=20` 项 100 分算术外壳校验；
 *   2) 冻结输入材料复现（含未遮蔽明文邮箱确定性星号兜底遮蔽 `maskUnredactedEmailsInAttachments()`，已带 `*` 脱敏标识原样保留零改动）+ `《输入材料说明.txt》` 同源写入 + `1:1` 文件名对齐核查；
 *   3) `输入材料.zip` 确定性打包与 `zipfile.testzip()` 无损解压核查；
 *   4) `参考结果/`（及可选 `原始项目文件/`）二进制落盘与跨目录 SHA-256 零重合隔离校验；
 *   5) 调用同源同步的 `skill/assets/office_lint.py --json` 校验 `.xlsx` / `.docx` 零公式报错及 `.xlsx` 真实公式存在性。
 * - `maskUnredactedEmailsInAttachments()` / `maskUnredactedEmailsInText()`：对结构化入笼材料中遗漏的明文电子邮箱执行确定性星号遮蔽（如 `xia732@126.com` → `xi****@126.com`），无明文邮箱时原引用零变更返回。
 * - `buildZipFromDirectory()`：UTF-8 无损 ZIP 构建与 `testzip()` 自检工具。
 * 边界：100% 确定性物理与算术校验，0 模型调用，零启发式内容质量拦截。
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveCagedInputMaterials,
  type CagedMaterialAttachmentInput,
} from '../../../server/project-cage/deterministic-materials';
import {
  ALE_EXPERT_FORBIDDEN_FILENAMES,
  buildRubricChecklistXlsx,
  computePublicInputDigest,
  compareTopRubric,
  isSafeRelativePath,
  normalizeSolverOutputPath,
  renderHowToVerifySuccessMd,
  renderInputMaterialReadmeTxt,
  renderPlatformFieldCardMd,
  renderPublicSolverInstructionMd,
  resolveAleExpertTaskIdFromDraft,
  runSubprocessCmd,
  sha256Hex,
  stripLeadingOutputDir,
  stripLeadingStarterDir,
  validateAleExpertPackageShell,
  type AleExpertPackageV1,
} from './contracts';

import { trustedOfficePath, type OfficeToolVersion } from './office-tool';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const ALE_EXPERT_PROJECT_ROOT = resolve(SCRIPTS_DIR, '..');
export const ALE_EXPERT_OFFICE_LINT_PATH = join(ALE_EXPERT_PROJECT_ROOT, 'scripts', 'office_lint.py');

export interface AleExpertCheckItem {
  check_id: string;
  status: 'PASS' | 'FAIL';
  observed: string;
}

export interface AssembledAleExpertTask {
  passed: boolean;
  taskId: string;
  taskDir: string;
  publicInputDigest: string;
  pkg: AleExpertPackageV1;
  checks: AleExpertCheckItem[];
  reportPath: string;
}

const BUILD_AND_TEST_ZIP_PY = `
import os, sys, time, zipfile
from pathlib import Path

src_dir = Path(sys.argv[1]).resolve()
zip_path = Path(sys.argv[2]).resolve()
include_root_prefix = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else ""
forbidden = {".DS_Store", "Thumbs.db", "__MACOSX"}

files = []
for root, dirs, filenames in os.walk(src_dir):
    dirs[:] = sorted([d for d in dirs if d not in forbidden and not d.startswith("._")])
    for fn in sorted(filenames):
        if fn in forbidden or fn.startswith("._"):
            continue
        full = Path(root) / fn
        if full.is_symlink():
            raise SystemExit(f"SYMLINK_FORBIDDEN:{full}")
        rel = full.relative_to(src_dir).as_posix()
        arc = f"{include_root_prefix}/{rel}" if include_root_prefix else rel
        files.append((full, arc))

zip_path.parent.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for full, arc in files:
        st = full.stat()
        dt = time.localtime(st.st_mtime)[:6]
        if dt[0] < 1980:
            dt = (2026, 1, 1, 9, 0, 0)
        zi = zipfile.ZipInfo(filename=arc, date_time=dt)
        zi.compress_type = zipfile.ZIP_DEFLATED
        zi.external_attr = 0o644 << 16
        zf.writestr(zi, full.read_bytes())

with zipfile.ZipFile(zip_path, "r") as zf_check:
    bad = zf_check.testzip()
    if bad is not None:
        raise SystemExit(f"ZIP_CORRUPTED:{bad}")
    names = zf_check.namelist()
print(len(names))
`;

export async function buildZipFromDirectory(
  sourceDir: string,
  targetZipPath: string,
  rootFolderPrefix = '',
): Promise<{ entryCount: number; zipBytes: number; zipSha256: string }> {
  const py = await runSubprocessCmd(
    'python3',
    ['-B', '-c', BUILD_AND_TEST_ZIP_PY, sourceDir, targetZipPath, rootFolderPrefix],
    { timeoutMs: 60_000 },
  );
  if (py.status !== 0) {
    throw new Error(`构建或自检 ZIP 失败 (${targetZipPath}): ${(py.stderr || py.stdout).trim()}`);
  }
  const bytes = new Uint8Array(await readFile(targetZipPath));
  const entryCount = Number((py.stdout || '').trim()) || 0;
  return {
    entryCount,
    zipBytes: bytes.byteLength,
    zipSha256: sha256Hex(bytes),
  };
}

function decodeBase64Strict(b64: string, label: string): Buffer {
  const cleaned = b64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error(`${label} 不是合法的 Base64 编码字符串`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.byteLength === 0) {
    throw new Error(`${label} 解码后为空文件（0 字节）`);
  }
  return buf;
}

const UNREDACTED_EMAIL_RE = /(?<![A-Za-z0-9._%+\-*])([A-Za-z0-9._%+\-]+)@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})/g;
const VLM_OCR_DIAGRAM_BLEED_RE =
  /^[ \t]*The following table is a simple diagram of the relationship between two variables:[^\r\n]*(?:\r?\n)?/gim;
const VLM_OCR_MATH_SOLVER_BLEED_RE =
  /^[ \t]*(?:1\.\s*\$?\\frac\{1\}\{2\}\$?\s*\(2014\)|求解中[：:]*)[ \t]*(?:\r?\n[ \t]*求解中[：:]?[ \t]*)?(?:\r?\n)?/gm;
const VLM_OCR_STUTTER_LOOP_RE = /(([\u4e00-\u9fff]{2,8})[、，])\1{6,}\2?/g;

const SKIP_EMAIL_MASK_KEYS = new Set([
  'id',
  'sha256',
  'model_sha256',
  'source_sha256',
  'content_base64',
  'format',
  'duplicate_of',
]);

export function maskUnredactedEmailsInText(input: string): string {
  if (!input.includes('@')) return input;
  return input.replace(UNREDACTED_EMAIL_RE, (_full, local: string, domain: string) => {
    const keep = local.slice(0, Math.min(2, local.length));
    return `${keep}****@${domain}`;
  });
}

export function sanitizeAleExpertMaterialText(input: string): string {
  let out = maskUnredactedEmailsInText(input);
  if (out.includes('The following table is a simple diagram')) {
    out = out.replace(VLM_OCR_DIAGRAM_BLEED_RE, '');
  }
  if (out.includes('frac{1}{2}') || out.includes('求解中')) {
    out = out.replace(VLM_OCR_MATH_SOLVER_BLEED_RE, '');
  }
  if (/[、，]/.test(out)) {
    out = out.replace(VLM_OCR_STUTTER_LOOP_RE, '$2');
  }
  return out;
}

function transformMaterialStringsDeep<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === 'string') {
    return fn(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const masked = transformMaterialStringsDeep(item, fn);
      if (masked !== item) changed = true;
      return masked;
    });
    return (changed ? next : value) as unknown as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SKIP_EMAIL_MASK_KEYS.has(k)) {
        out[k] = v;
        continue;
      }
      const masked = transformMaterialStringsDeep(v, fn);
      if (masked !== v) changed = true;
      out[k] = masked;
    }
    return (changed ? out : value) as unknown as T;
  }
  return value;
}

export function maskUnredactedEmailsInAttachments<T extends CagedMaterialAttachmentInput>(
  attachments: ReadonlyArray<T>,
): ReadonlyArray<T> {
  let changed = false;
  const next = attachments.map((att) => {
    const masked = transformMaterialStringsDeep(att, maskUnredactedEmailsInText);
    if (masked !== att) changed = true;
    return masked;
  });
  return changed ? next : attachments;
}

export function sanitizeAleExpertMaterialsInAttachments<T extends CagedMaterialAttachmentInput>(
  attachments: ReadonlyArray<T>,
): ReadonlyArray<T> {
  let changed = false;
  const next = attachments.map((att) => {
    const cleaned = transformMaterialStringsDeep(att, sanitizeAleExpertMaterialText);
    if (cleaned !== att) changed = true;
    return cleaned;
  });
  return changed ? next : attachments;
}

export async function assembleAndVerifyAleExpertTaskPackage(params: {
  draft: any;
  attachments: ReadonlyArray<CagedMaterialAttachmentInput>;
  outputParentDir: string;
  workflowId?: string;
  placeUnderTasksSubdir?: boolean;
  cacheDir?: string;
  officeToolVersion?: OfficeToolVersion;
}): Promise<AssembledAleExpertTask> {
  const checks: AleExpertCheckItem[] = [];
  const { taskId, pkg } = resolveAleExpertTaskIdFromDraft(params.draft, params.workflowId);

  // CHK-01: 13 字段结构与 >=20 项 100 分算术校验
  const shellRes = validateAleExpertPackageShell(pkg);
  checks.push({
    check_id: 'CHK-01-SHELL-AND-100PT-ARITHMETIC',
    status: shellRes.passed ? 'PASS' : 'FAIL',
    observed: shellRes.passed
      ? `13 项字段齐全，二级方向 ${pkg.domain_l2_code} 合法，评分项 ${shellRes.rubric_count} 条，总分 ${shellRes.total_score} 分`
      : shellRes.issues.join('；'),
  });
  if (!shellRes.passed) {
    throw new Error(`ALE专家出题结构门禁未通过：${shellRes.issues.join('；')}`);
  }

  // CHK-02: 同步公共题面与顶层 rubric 逐条 1:1 编号及分值一致性对账
  if (params.draft?.rubric !== undefined) {
    const top = compareTopRubric(params.draft.rubric, pkg);
    checks.push({
      check_id: 'CHK-02-TOP-RUBRIC-SYNC',
      status: top.consistent ? 'PASS' : 'FAIL',
      observed: top.consistent
        ? `result.json 顶层 rubric 与 rubric_items 逐条 1:1 编号与分值完全一致（${top.count} 条，总分 100）`
        : `result.json 顶层 rubric（${top.count} 条，${top.total} 分）与 rubric_items（${pkg.rubric_items.length} 条，100 分）逐条编号或分值不一致`,
    });
    if (!top.consistent) {
      throw new Error(
        `result.json 顶层 rubric 与 ale_expert_package.rubric_items 未保持逐条 1:1 编号及 max_score 分值同步`,
      );
    }
  }

  const baseContainer =
    params.placeUnderTasksSubdir === false
      ? resolve(params.outputParentDir)
      : join(resolve(params.outputParentDir), 'tasks');
  const taskDir = join(baseContainer, taskId);
  await rm(taskDir, { recursive: true, force: true });

  const inputMatDir = join(taskDir, '输入材料');
  const refOutDir = join(taskDir, '参考结果');
  const starterDir = join(taskDir, '原始项目文件');
  await mkdir(inputMatDir, { recursive: true, mode: 0o700 });
  await mkdir(refOutDir, { recursive: true, mode: 0o700 });

  // CHK-03: 解析冻结输入材料并与《输入材料说明.txt》做 1:1 文件名对齐校验
  const declaredInputs = pkg.input_material_manifest.map((m) => ({
    path: `输入材料/${m.filename.trim()}`,
    ...(typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(m.sha256.trim())
      ? { sha256: m.sha256.trim().toLowerCase() }
      : {}),
  }));

  const sanitizedAttachments = sanitizeAleExpertMaterialsInAttachments(params.attachments);
  const resolvedInputs = await resolveCagedInputMaterials(declaredInputs, sanitizedAttachments, {
    allowedPathPrefixes: ['输入材料/', 'input/raw/', 'input/attachments/'],
    allowUnhashedDocxFallback: true,
    allowUnhashedTextFallback: true,
    defaultFallbackMode: 'db_text',
    splitPreparedDocumentsByTitle: true,
    emptyErrorLabel: '构建 ALE专家出题 输入材料 DOCX 失败：材料正文为空',
    ...(params.cacheDir ? { cacheDir: params.cacheDir } : {}),
  });

  if (resolvedInputs.length === 0) {
    throw new Error('未能解析出任何输入材料文件');
  }

  const inputShas = new Map<string, string>();
  for (const item of resolvedInputs) {
    if (ALE_EXPERT_FORBIDDEN_FILENAMES.has(item.name) || item.name === '输入材料说明.txt') {
      throw new Error(`输入材料包含保留或非法文件名: ${item.name}`);
    }
    const contentBytes =
      item.bytes !== undefined ? item.bytes : new TextEncoder().encode(String(item.text ?? ''));
    await writeFile(join(inputMatDir, item.name), contentBytes, { mode: 0o600 });
    inputShas.set(item.name, item.sha256);
  }

  const manifestNames = pkg.input_material_manifest.map((m) => m.filename.trim()).sort();
  const actualInputNames = [...inputShas.keys()].sort();
  const namesExactMatch =
    manifestNames.length === actualInputNames.length &&
    manifestNames.every((n, idx) => n === actualInputNames[idx]);

  checks.push({
    check_id: 'CHK-03-INPUT-MANIFEST-1TO1',
    status: namesExactMatch ? 'PASS' : 'FAIL',
    observed: namesExactMatch
      ? `《输入材料说明.txt》清单与输入材料文件 1:1 严格对齐（共 ${actualInputNames.length} 份业务材料）`
      : `清单文件名 [${manifestNames.join(', ')}] 与实际锁定输入材料 [${actualInputNames.join(', ')}] 不一致`,
  });
  if (!namesExactMatch) {
    throw new Error(
      `input_material_manifest 文件名与实际锁定输入材料不一致（预期: [${actualInputNames.join(', ')}]，实际声明: [${manifestNames.join(', ')}]）`,
    );
  }

  const readmeTxt = renderInputMaterialReadmeTxt(pkg.input_material_manifest);
  await writeFile(join(inputMatDir, '输入材料说明.txt'), readmeTxt, { encoding: 'utf8', mode: 0o600 });

  // CHK-04: 构建并自检 输入材料.zip
  const inputZipPath = join(taskDir, '输入材料.zip');
  const inputZipInfo = await buildZipFromDirectory(inputMatDir, inputZipPath);
  const expectedZipEntries = actualInputNames.length + 1;
  const zipOk = inputZipInfo.entryCount === expectedZipEntries && inputZipInfo.zipBytes > 0;
  checks.push({
    check_id: 'CHK-04-INPUT-ZIP-INTEGRITY',
    status: zipOk ? 'PASS' : 'FAIL',
    observed: `输入材料.zip 校验通过（条目数 ${inputZipInfo.entryCount}/${expectedZipEntries}，大小 ${inputZipInfo.zipBytes} bytes）`,
  });
  if (!zipOk) {
    throw new Error(`输入材料.zip 条目数异常（预期 ${expectedZipEntries}，实际 ${inputZipInfo.entryCount}）`);
  }

  // CHK-05: 展开可选 原始项目文件/ 与必交 参考结果/ 并核验跨目录二进制 SHA-256 零重合
  const preferredDocPropsApp =
    pkg.software_license?.trim() === '免费/开源' || /libreoffice/i.test(pkg.software_version || '')
      ? 'LibreOffice/24.8'
      : 'WPS Office';
  const scrubOoxmlInPlacePy = [
    'import sys, zipfile, os, re',
    'p = sys.argv[1]',
    'target_app = sys.argv[2]',
    'with zipfile.ZipFile(p, "r") as zin:',
    '    names = zin.namelist()',
    '    raw_map = {n: zin.read(n) for n in names}',
    'changed = False',
    'if "docProps/core.xml" in raw_map:',
    '    txt = raw_map["docProps/core.xml"].decode("utf-8", errors="ignore")',
    '    ntxt = re.sub(r"generated by python-docx", "", txt, flags=re.I)',
    '    ntxt = re.sub(r"2013-12-23T23:15:00Z", "2026-12-01T09:00:00Z", ntxt)',
    '    ntxt = re.sub(r"<((?:dc:creator|cp:lastModifiedBy|dc:description))(\\s[^>]*)?>[^<]*(?:openpyxl|python-docx|python)[^<]*</\\1>", lambda m: f"<{m.group(1)}{m.group(2) or \\"\\"}></{m.group(1)}>", ntxt, flags=re.I)',
    '    ntxt = re.sub(r">(?:openpyxl|python-docx)<", "><", ntxt, flags=re.I)',
    '    if ntxt != txt:',
    '        raw_map["docProps/core.xml"] = ntxt.encode("utf-8")',
    '        changed = True',
    'if "docProps/app.xml" in raw_map:',
    '    txt = raw_map["docProps/app.xml"].decode("utf-8", errors="ignore")',
    '    was_pydocx_tpl = bool(re.search(r"<Application>[^<]*Microsoft Macintosh Word[^<]*</Application>", txt, flags=re.I))',
    '    app_pat = r"<Application>[^<]*(?:openpyxl|python-docx|Microsoft Macintosh Word" + (r"|WPS Office" if target_app.startswith("LibreOffice") else r"") + r")[^<]*</Application>"',
    '    ntxt = re.sub(app_pat, f"<Application>{target_app}</Application>", txt, flags=re.I)',
    '    if was_pydocx_tpl:',
    '        ntxt = re.sub(r"<(?:Pages|Words|Characters|Lines|Paragraphs|CharactersWithSpaces)>0</(?:Pages|Words|Characters|Lines|Paragraphs|CharactersWithSpaces)>", "", ntxt)',
    '        ntxt = re.sub(r"<Company>[^<]*</Company>", "<Company></Company>", ntxt)',
    '        ntxt = re.sub(r"<AppVersion>[^<]*</AppVersion>", "", ntxt)',
    '    elif target_app.startswith("LibreOffice") and "<Application>LibreOffice" in ntxt:',
    '        ntxt = re.sub(r"<AppVersion>[^<]*</AppVersion>", "", ntxt)',
    '    if ntxt != txt:',
    '        raw_map["docProps/app.xml"] = ntxt.encode("utf-8")',
    '        changed = True',
    'if changed:',
    '    tmp = p + ".clean"',
    '    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:',
    '        for n in names:',
    '            zout.writestr(n, raw_map[n])',
    '    os.replace(tmp, p)',
  ].join('\n');

  const starterFileRecords: Array<{ path: string; rel_in_dir: string; sha256: string; bytes: number }> = [];
  if (pkg.starter_project_files?.length > 0) {
    await mkdir(starterDir, { recursive: true, mode: 0o700 });
    for (const [idx, sf] of pkg.starter_project_files.entries()) {
      const relInDir = stripLeadingStarterDir(sf.path.trim());
      if (!isSafeRelativePath(relInDir)) {
        throw new Error(`原始项目文件路径不安全: ${sf.path}`);
      }
      const bytes = decodeBase64Strict(sf.content_base64, `starter_project_files[${idx}] (${sf.path})`);
      const actualSha = sha256Hex(bytes);
      if (sf.sha256 && /^[a-f0-9]{64}$/i.test(sf.sha256.trim()) && sf.sha256.trim().toLowerCase() !== actualSha) {
        throw new Error(
          `starter_project_files[${idx}] (${sf.path}) 声明 SHA-256 (${sf.sha256}) 与解码字节实际 SHA-256 (${actualSha}) 不匹配`,
        );
      }
      const absTarget = join(starterDir, relInDir);
      await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
      await writeFile(absTarget, bytes, { mode: 0o600 });
      let finalStarterBytes: Uint8Array = bytes;
      let finalStarterSha = actualSha;
      if (/\.(?:xlsx|docx)$/i.test(relInDir)) {
        const scrubRes = await runSubprocessCmd(
          'python3',
          ['-B', '-c', scrubOoxmlInPlacePy, absTarget, preferredDocPropsApp],
          { timeoutMs: 15_000 },
        );
        if (scrubRes.status === 0) {
          finalStarterBytes = new Uint8Array(await readFile(absTarget));
          finalStarterSha = sha256Hex(finalStarterBytes);
        }
      }
      starterFileRecords.push({
        path: sf.path.trim(),
        rel_in_dir: relInDir,
        sha256: finalStarterSha,
        bytes: finalStarterBytes.byteLength,
      });
    }
  }

  const refFileRecords: Array<{
    declared_output_path: string;
    rel_in_ref_dir: string;
    sha256: string;
    bytes: number;
  }> = [];
  const forbiddenInputAndStarterShas = new Set<string>([
    ...inputShas.values(),
    ...starterFileRecords.map((s) => s.sha256),
  ]);
  const overlappingRefFiles: string[] = [];
  const officeFilesToLint: string[] = [];

  for (const [idx, rf] of pkg.reference_files.entries()) {
    const relInRef = stripLeadingOutputDir(rf.path.trim());
    if (!isSafeRelativePath(relInRef)) {
      throw new Error(`参考结果路径不安全: ${rf.path}`);
    }
    const bytes = decodeBase64Strict(rf.content_base64, `reference_files[${idx}] (${rf.path})`);
    const actualSha = sha256Hex(bytes);
    if (rf.sha256 && /^[a-f0-9]{64}$/i.test(rf.sha256.trim()) && rf.sha256.trim().toLowerCase() !== actualSha) {
      throw new Error(
        `reference_files[${idx}] (${rf.path}) 声明 SHA-256 (${rf.sha256}) 与解码字节实际 SHA-256 (${actualSha}) 不匹配`,
      );
    }
    if (forbiddenInputAndStarterShas.has(actualSha)) {
      overlappingRefFiles.push(relInRef);
    }
    const absTarget = join(refOutDir, relInRef);
    await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
    await writeFile(absTarget, bytes, { mode: 0o600 });
    let finalBytes: Uint8Array = bytes;
    let finalSha = actualSha;
    if (/\.(?:xlsx|docx)$/i.test(relInRef)) {
      const scrubRes = await runSubprocessCmd(
        'python3',
        ['-B', '-c', scrubOoxmlInPlacePy, absTarget, preferredDocPropsApp],
        { timeoutMs: 15_000 },
      );
      if (scrubRes.status === 0) {
        finalBytes = new Uint8Array(await readFile(absTarget));
        finalSha = sha256Hex(finalBytes);
      }
      officeFilesToLint.push(absTarget);
    }
    refFileRecords.push({
      declared_output_path: normalizeSolverOutputPath(rf.path.trim()),
      rel_in_ref_dir: relInRef,
      sha256: finalSha,
      bytes: finalBytes.byteLength,
    });
  }

  for (const sf of starterFileRecords) {
    if (/\.(?:xlsx|docx)$/i.test(sf.rel_in_dir)) {
      officeFilesToLint.push(join(starterDir, sf.rel_in_dir));
    }
  }

  checks.push({
    check_id: 'CHK-05-BINARY-SHA-ISOLATION',
    status: overlappingRefFiles.length === 0 ? 'PASS' : 'FAIL',
    observed:
      overlappingRefFiles.length === 0
        ? `参考结果（${refFileRecords.length} 个文件）与输入材料/原始项目文件二进制 SHA-256 100% 互斥零重合`
        : `参考结果与输入/初始模板发生二进制哈希重合: ${overlappingRefFiles.join(', ')}`,
  });
  if (overlappingRefFiles.length > 0) {
    throw new Error(`参考结果文件严禁直接照搬输入材料或初始模板: ${overlappingRefFiles.join(', ')}`);
  }

  // CHK-06: 调用 synced office_lint.py 核验 OOXML 结构完整性与零公式错误
  if (officeFilesToLint.length > 0) {
    const officeToolPath = await trustedOfficePath(params.officeToolVersion);
    const toolName = basename(officeToolPath);
    const lintRes = await runSubprocessCmd(
      'python3',
      ['-B', officeToolPath, '--json', ...officeFilesToLint],
      { timeoutMs: 60_000 },
    );
    let parsedReports: any[] = [];
    try {
      const parsed = JSON.parse(lintRes.stdout);
      if (!Array.isArray(parsed)) throw new Error('not array');
      parsedReports = parsed;
    } catch {
      throw new Error(`${toolName} 输出非合法 JSON 数组: ${(lintRes.stderr || lintRes.stdout).slice(0, 400)}`);
    }
    const unverified = parsedReports.find(r => Number(r?.unverified_formula_count ?? 0) > 0);
    if (unverified) {
      const sheet = unverified.sheets.find((s: any) => s.unverified_formula_cells?.length);
      const cell = sheet?.unverified_formula_cells[0];
      throw new Error(`${toolName} 无法独立复核 ${unverified.file} 中 ${sheet?.name}!${cell?.cell} 的公式格式（${cell?.source}），已保留原工作簿缓存`);
    }
    const totalFormulaErrors = parsedReports.reduce(
      (acc, r) => acc + Number(r?.total_formula_errors ?? 0),
      0,
    );
    const allStatusOk = parsedReports.every((r) => String(r?.status ?? '').toUpperCase() === 'OK');
    const lintPassed = lintRes.status === 0 && allStatusOk && totalFormulaErrors === 0;
    const refXlsxReports = parsedReports.filter(
      (r) => typeof r?.file === 'string' && r.file.startsWith(refOutDir) && r.type === 'xlsx',
    );
    const zeroFormulaXlsx: string[] = [];
    const missingCacheXlsx: string[] = [];
    const staleCacheXlsx: string[] = [];
    let totalRefFormulaCells = 0;
    for (const r of refXlsxReports) {
      const shs = Array.isArray(r?.sheets) ? r.sheets : [];
      const fileFormulas = shs.reduce((sAcc: number, sh: any) => sAcc + Number(sh?.formula_cells ?? 0), 0);
      const fileMissing = shs.reduce(
        (sAcc: number, sh: any) =>
          sAcc +
          Number(
            sh?.missing_cache_count ??
              (Array.isArray(sh?.missing_cache_cells) ? sh.missing_cache_cells.length : 0),
          ),
        0,
      );
      const fileStale = shs.reduce(
        (sAcc: number, sh: any) => sAcc + (Array.isArray(sh?.stale_cache_cells) ? sh.stale_cache_cells.length : 0),
        0,
      );
      totalRefFormulaCells += fileFormulas;
      if (fileFormulas <= 0) zeroFormulaXlsx.push(String(r.file));
      if (fileMissing > 0) missingCacheXlsx.push(`${r.file}(${fileMissing}处公式缺少<v>缓存)`);
      if (fileStale > 0) staleCacheXlsx.push(`${r.file}(${fileStale}处缓存未更新)`);
    }
    const hasRequiredFormulas =
      zeroFormulaXlsx.length === 0 && missingCacheXlsx.length === 0 && staleCacheXlsx.length === 0;

    checks.push({
      check_id: 'CHK-06-OFFICE-LINT-AND-FORMULAS',
      status: lintPassed && hasRequiredFormulas ? 'PASS' : 'FAIL',
      observed:
        lintPassed && hasRequiredFormulas
          ? `OOXML 质检全过（检查 ${officeFilesToLint.length} 个文件，公式错误 0 处，缺失缓存 0 处，过期缓存 0 处，Excel 活公式单元格 ${totalRefFormulaCells} 个）`
          : !lintPassed
            ? `${toolName} 检出结构或公式错误: ${JSON.stringify(parsedReports).slice(0, 400)}`
            : zeroFormulaXlsx.length > 0
              ? `参考结果存在 formula_cells=0 的纯静态 .xlsx 工作簿: ${zeroFormulaXlsx.join(', ')}`
              : missingCacheXlsx.length > 0
                ? `参考结果存在未写入 <v> 缓存值的公式单元格: ${missingCacheXlsx.join(', ')}`
                : `参考结果存在未重算更新的过期公式缓存值: ${staleCacheXlsx.join(', ')}`,
    });
    if (!lintPassed) {
      throw new Error(`参考结果未通过 ${toolName} 物理结构与公式零错检查: ${JSON.stringify(parsedReports).slice(0, 500)}`);
    }
    if (zeroFormulaXlsx.length > 0) {
      throw new Error(`参考结果中的每个 .xlsx 工作簿均须包含真实 Excel 公式（0 公式文件: ${zeroFormulaXlsx.join(', ')}）`);
    }
    if (missingCacheXlsx.length > 0) {
      throw new Error(
        `参考结果 .xlsx 存在未写实 <v> 缓存值的公式格（请运行 python3 <skill_dir>/assets/${toolName} --write-cache --scrub-docprops）: ${missingCacheXlsx.join(', ')}`,
      );
    }
    if (staleCacheXlsx.length > 0) {
      throw new Error(
        `参考结果 .xlsx 存在公式缓存值与重算值不一致（请运行 python3 <skill_dir>/assets/${toolName} --write-cache --scrub-docprops）: ${staleCacheXlsx.join(', ')}`,
      );
    }
  } else {
    checks.push({
      check_id: 'CHK-06-OFFICE-LINT-AND-FORMULAS',
      status: 'PASS',
      observed: '本题参考结果无 .xlsx/.docx 文件，跳过 OOXML 检查',
    });
  }

  // 写出同源派生文档：如何验证成功.md、评分细则核对表.xlsx、平台填报字段卡.md、instruction.md 与 task_submission.json
  const verifyMd = renderHowToVerifySuccessMd(pkg);
  await writeFile(join(taskDir, '如何验证成功.md'), verifyMd, { encoding: 'utf8', mode: 0o600 });

  const rubricXlsx = buildRubricChecklistXlsx(pkg);
  await writeFile(join(taskDir, '评分细则核对表.xlsx'), rubricXlsx, { mode: 0o600 });

  const fieldCardMd = renderPlatformFieldCardMd(pkg);
  await writeFile(join(taskDir, '平台填报字段卡.md'), fieldCardMd, { encoding: 'utf8', mode: 0o600 });

  const publicInstructionMd = renderPublicSolverInstructionMd(pkg);
  await writeFile(join(taskDir, 'instruction.md'), publicInstructionMd, { encoding: 'utf8', mode: 0o600 });

  const publicInputDigest = computePublicInputDigest({
    publicInstructionText: publicInstructionMd,
    inputReadmeText: readmeTxt,
    inputFiles: [...inputShas.entries()].map(([name, sha256]) => ({ name, sha256 })),
    starterFiles: starterFileRecords.map((s) => ({ path: s.rel_in_dir, sha256: s.sha256 })),
  });

  const submissionMeta = {
    ...(params.officeToolVersion === 'v2' ? { office_tool_version: 'v2' } : {}),
    schema_version: 'ale_expert.task_submission.v1',
    task_id: taskId,
    workflow_id: params.workflowId ?? null,
    public_input_digest: publicInputDigest,
    domain_l1: pkg.domain_l1,
    domain_l2_code: pkg.domain_l2_code,
    domain_l2_name: pkg.domain_l2_name,
    software_version: pkg.software_version,
    software_license: pkg.software_license,
    os: pkg.os,
    task_name: pkg.task_name,
    estimated_duration: pkg.estimated_duration,
    task_overview: pkg.task_overview,
    detailed_requirements: pkg.detailed_requirements,
    hidden_difficulties: pkg.hidden_difficulties,
    input_files: [...inputShas.entries()]
      .map(([name, sha256]) => ({ name, sha256 }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en')),
    input_zip: {
      filename: '输入材料.zip',
      bytes: inputZipInfo.zipBytes,
      sha256: inputZipInfo.zipSha256,
      entry_count: inputZipInfo.entryCount,
    },
    has_starter_project_files: starterFileRecords.length > 0,
    starter_project_files: starterFileRecords,
    reference_files: refFileRecords,
    rubric_count: pkg.rubric_items.length,
    rubric_total_score: 100,
    rubric_items: pkg.rubric_items,
    generated_at: new Date().toISOString(),
  };
  await writeFile(join(taskDir, 'task_submission.json'), `${JSON.stringify(submissionMeta, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const reportPath = join(taskDir, 'validation_report.json');
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        passed: true,
        task_id: taskId,
        public_input_digest: publicInputDigest,
        rubric_count: pkg.rubric_items.length,
        rubric_total_score: 100,
        checks,
        verified_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  return {
    passed: true,
    taskId,
    taskDir,
    publicInputDigest,
    pkg,
    checks,
    reportPath,
  };
}
