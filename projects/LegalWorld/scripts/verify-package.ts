/**
 * 职责：把通过契约校验的 `LEGALWORLD_PACKAGE_JSON` 与工作台冻结附件确定性物化为官方
 * `case_LXX/` 7 组件任务包目录（含真实 OOXML `.docx`/`.xlsx`/`.pdf` 产物与 `package_manifest.json`）
 * 与 `<case_id>.zip`，对整包与所有包内 Office 二进制文件执行 `testzip()` 完整性及 SHA-256 校验。
 *
 * 关键入口：`materializeAndVerifyLegalWorldPackage()`。
 * 副作用：写入 `<outParentDir>/<case_id>/` 与 `<outParentDir>/<case_id>.zip`，调用 Python `zipfile`。
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { buildDocx, preparedTextDocument } from '../../../server/document-generation/docx';
import { renderReferenceFiles } from '../../../server/document-generation/reference-files';
import { buildXlsx } from '../../../server/document-generation/xlsx';
import { purifyMaterialText } from '../../../shared/scan-noise';
import {
  LEGALWORLD_WORKSPACE_CATEGORIES,
  assertSafeRelativePath,
  normalizeLookupTitle,
  sanitizeCaseId,
  serializeYaml,
  sha256Hex,
  validateLegalWorldPackageContract,
  type DraftResultPayload,
  type LegalWorldAuthorPackage,
  type LegalWorldWorkspaceFileEntry,
} from './contracts';

export interface AttachmentInputRecord {
  id?: string;
  sha256?: string;
  name?: string;
  model_name?: string;
  text?: string;
  content?: string;
  original_files?: ReadonlyArray<{ name?: string }>;
  prepared_documents?: ReadonlyArray<{ id?: string; title?: string; text?: string }>;
}

export interface MaterializeLegalWorldOptions {
  outParentDir: string;
  caseId?: string;
  workflowId: string;
  pkg: LegalWorldAuthorPackage;
  attachments?: ReadonlyArray<AttachmentInputRecord>;
  draft?: DraftResultPayload;
}

export interface MaterializedLegalWorldResult {
  caseId: string;
  caseDir: string;
  zipPath: string;
  zipSha256: string;
  zipBytes: number;
  zipEntries: string[];
  workspaceFileCount: number;
  instructionCount: number;
  eventCount: number;
  toolCount: number;
  checkpointCount: number;
  rubricCount: number;
  renderedDeliverables: { name: string; relative_path: string; size_bytes: number; sha256: string }[];
  officeFilesVerified: number;
}

interface FrozenIndex {
  byAttachmentIndex: string[];
  byDocIndex: { title: string; text: string }[];
  exactTitle: Map<string, string>;
  normalizedTitle: Map<string, string>;
}

function buildFrozenIndex(attachments: ReadonlyArray<AttachmentInputRecord>): FrozenIndex {
  const byAttachmentIndex: string[] = [];
  const byDocIndex: { title: string; text: string }[] = [];
  const exactTitle = new Map<string, string>();
  const normalizedTitle = new Map<string, string>();

  for (const att of attachments) {
    const attText = String(att.text ?? att.content ?? '');
    byAttachmentIndex.push(attText);
    for (const candidateName of [att.name, att.model_name, ...(att.original_files ?? []).map((o) => o.name)]) {
      if (candidateName && attText) {
        exactTitle.set(candidateName.trim(), attText);
        normalizedTitle.set(normalizeLookupTitle(candidateName), attText);
      }
    }
    if (Array.isArray(att.prepared_documents)) {
      for (const doc of att.prepared_documents) {
        const dt = String(doc.text ?? '');
        const title = String(doc.title ?? '');
        // 保留数组下标与原始 prepared_documents 一一对应，防止空文本导致 doc_index 偏移
        byDocIndex.push({ title, text: dt });
        if (title && dt) {
          exactTitle.set(title.trim(), dt);
          normalizedTitle.set(normalizeLookupTitle(title), dt);
        }
      }
    }
  }
  return { byAttachmentIndex, byDocIndex, exactTitle, normalizedTitle };
}

function resolveWorkspaceText(wf: LegalWorldWorkspaceFileEntry, frozen: FrozenIndex): string {
  if (typeof wf.content === 'string' && wf.content.length > 0) {
    return wf.content;
  }
  if (typeof wf.doc_index === 'number' && wf.doc_index >= 1) {
    const found = frozen.byDocIndex[wf.doc_index - 1];
    if (!found) {
      throw new Error(`workspace_files[${wf.path}] 引用的 doc_index=${wf.doc_index} 超出冻结分册总数（${frozen.byDocIndex.length}）`);
    }
    return found.text;
  }
  if (typeof wf.attachment_index === 'number' && wf.attachment_index >= 1) {
    const found = frozen.byAttachmentIndex[wf.attachment_index - 1];
    if (found === undefined) {
      throw new Error(`workspace_files[${wf.path}] 引用的 attachment_index=${wf.attachment_index} 超出冻结附件总数（${frozen.byAttachmentIndex.length}）`);
    }
    return found;
  }
  if (wf.source_ref_title) {
    const exact = frozen.exactTitle.get(wf.source_ref_title.trim());
    if (exact !== undefined) return exact;
    const norm = frozen.normalizedTitle.get(normalizeLookupTitle(wf.source_ref_title));
    if (norm !== undefined) return norm;
    throw new Error(`workspace_files[${wf.path}] 引用的冻结材料未找到: ${wf.source_ref_title}`);
  }
  throw new Error(`workspace_files[${wf.path}] 缺少可用内容或引用`);
}

function verifyZipAndBuildArchive(sourceDir: string, zipOutPath: string, rootFolderName: string): { entries: string[]; officeCount: number } {
  const pyCode = [
    'import json, sys, zipfile',
    'from pathlib import Path',
    'src = Path(sys.argv[1]).resolve()',
    'out = Path(sys.argv[2]).resolve()',
    'root = sys.argv[3]',
    'out.parent.mkdir(parents=True, exist_ok=True)',
    'files = sorted(p for p in src.rglob("*") if p.is_file())',
    'if not files:',
    '    raise RuntimeError(f"ZIP source directory is empty: {src}")',
    'office_count = 0',
    'for f in files:',
    '    if f.suffix.lower() in (".docx", ".xlsx"):',
    '        with zipfile.ZipFile(f, "r") as ozf:',
    '            bad = ozf.testzip()',
    '            if bad is not None:',
    '                raise RuntimeError(f"Corrupt Office zip {f} at {bad}")',
    '        office_count += 1',
    'entries = []',
    'with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
    '    for f in files:',
    '        arc = f"{root}/{f.relative_to(src).as_posix()}"',
    '        zi = zipfile.ZipInfo(filename=arc, date_time=(2026, 1, 1, 0, 0, 0))',
    '        zi.compress_type = zipfile.ZIP_DEFLATED',
    '        zi.external_attr = 0o644 << 16',
    '        zf.writestr(zi, f.read_bytes())',
    '        entries.append(arc)',
    'with zipfile.ZipFile(out, "r") as zf:',
    '    bad = zf.testzip()',
    '    if bad is not None:',
    '        raise RuntimeError(f"ZIP integrity check failed at {bad}")',
    'print(json.dumps({"entries": entries, "office_count": office_count}, ensure_ascii=False))',
  ].join('\n');

  const stdout = execFileSync('python3', ['-c', pyCode, sourceDir, zipOutPath, rootFolderName], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout) as { entries: string[]; office_count: number };
  return { entries: parsed.entries, officeCount: parsed.office_count };
}

async function collectPackageManifestEntries(rootDir: string): Promise<{ path: string; size_bytes: number; sha256: string }[]> {
  const results: { path: string; size_bytes: number; sha256: string }[] = [];
  const walk = async (dir: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const full = join(dir, name);
      const st = await stat(full);
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        const rel = relative(rootDir, full).replaceAll('\\', '/');
        if (rel === 'package_manifest.json') continue;
        const bytes = new Uint8Array(await readFile(full));
        results.push({ path: rel, size_bytes: bytes.byteLength, sha256: sha256Hex(bytes) });
      }
    }
  };
  await walk(rootDir);
  return results;
}

export async function materializeAndVerifyLegalWorldPackage(
  options: MaterializeLegalWorldOptions,
): Promise<MaterializedLegalWorldResult> {
  const issues = validateLegalWorldPackageContract(options.pkg, options.draft);
  if (issues.length > 0) {
    const detail = issues.map((i) => `${i.field}: ${i.message}`).join('; ');
    throw new Error(`LegalWorld 契约校验失败（共 ${issues.length} 项）: ${detail}`);
  }

  const caseId = sanitizeCaseId(options.caseId || options.pkg.case_id);
  const outRoot = resolve(options.outParentDir);
  const caseDir = join(outRoot, caseId);
  const zipPath = join(outRoot, `${caseId}.zip`);

  await rm(caseDir, { recursive: true, force: true });
  await rm(zipPath, { force: true });

  await mkdir(join(caseDir, 'instructions'), { recursive: true });
  for (const cat of LEGALWORLD_WORKSPACE_CATEGORIES) {
    await mkdir(join(caseDir, 'workspace', cat), { recursive: true });
  }
  await mkdir(join(caseDir, 'events'), { recursive: true });
  await mkdir(join(caseDir, 'tools'), { recursive: true });
  await mkdir(join(caseDir, 'checkpoints'), { recursive: true });
  await mkdir(join(caseDir, 'reference'), { recursive: true });
  await mkdir(join(caseDir, 'rubrics'), { recursive: true });
  await mkdir(join(caseDir, 'evaluation'), { recursive: true });

  const pkg = options.pkg;

  // 01 Blueprint
  await writeFile(
    join(caseDir, 'blueprint.yaml'),
    `${serializeYaml({
      schema_version: pkg.schema_version,
      case_id: caseId,
      workflow_id: options.workflowId,
      title: pkg.title,
      domain: pkg.domain,
      secondary_tags: pkg.secondary_tags ?? [],
      horizon_mode: pkg.horizon_mode,
      blueprint: pkg.blueprint,
    })}\n`,
    'utf8',
  );

  // 03 Instructions
  for (const inst of pkg.instructions) {
    const safeName = assertSafeRelativePath(inst.filename, 'instruction.filename');
    await writeFile(
      join(caseDir, 'instructions', safeName),
      `${inst.content.replaceAll('\r\n', '\n').trimEnd()}\n`,
      'utf8',
    );
  }

  // 02 Workspace files & manifest.yaml（真实 .docx/.xlsx/文本渲染）
  const frozenIndex = buildFrozenIndex(options.attachments ?? []);
  const manifestEntries: Array<Record<string, unknown>> = [];
  for (const wf of pkg.workspace_files) {
    const safeRel = assertSafeRelativePath(wf.path, 'workspace_file.path');
    const absTarget = join(caseDir, 'workspace', safeRel);
    await mkdir(dirname(absTarget), { recursive: true });

    const ext = extname(safeRel).toLowerCase();
    let bytes: Uint8Array;
    if (ext === '.xlsx' || wf.format === 'xlsx') {
      if (!wf.xlsx_sheets?.length) {
        throw new Error(`workspace_files[${safeRel}] 缺少 xlsx_sheets`);
      }
      bytes = buildXlsx(
        wf.xlsx_sheets.map(({ name, columns, rows }) => ({
          name,
          columns,
          rows: rows.map((row) => Object.fromEntries(columns.map((col, idx) => [col, row[idx]]))),
          fitOnePageWide: true,
        })),
      );
    } else if (ext === '.docx' || wf.format === 'docx') {
      const rawBodyText = resolveWorkspaceText(wf, frozenIndex);
      const purifiedDocxText = purifyMaterialText(rawBodyText, { englishOnlyParagraphs: false, stripAllFenceLines: true });
      const bodyText = purifiedDocxText.trim() ? purifiedDocxText : rawBodyText;
      bytes = await buildDocx(preparedTextDocument(bodyText.replaceAll('\r\n', '\n').trimEnd(), safeRel));
    } else {
      const rawBodyText = resolveWorkspaceText(wf, frozenIndex);
      const purifiedText = purifyMaterialText(rawBodyText, { englishOnlyParagraphs: false });
      const bodyText = purifiedText.trim() ? purifiedText : rawBodyText;
      bytes = Buffer.from(`${bodyText.replaceAll('\r\n', '\n').trimEnd()}\n`, 'utf8');
    }

    await writeFile(absTarget, bytes);
    manifestEntries.push({
      path: safeRel,
      category: wf.category,
      format: ext === '.xlsx' || wf.format === 'xlsx' ? 'xlsx' : ext === '.docx' || wf.format === 'docx' ? 'docx' : 'text',
      available_from: wf.available_from,
      visibility: wf.visibility,
      version: wf.version,
      source: wf.source,
      access_condition: wf.access_condition,
      ...(wf.summary ? { summary: wf.summary } : {}),
      ...(wf.source_ref_title ? { source_ref_title: wf.source_ref_title } : {}),
      ...(wf.attachment_index ? { attachment_index: wf.attachment_index } : {}),
      ...(wf.doc_index ? { doc_index: wf.doc_index } : {}),
      size_bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
    });
  }
  await writeFile(
    join(caseDir, 'workspace', 'manifest.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, files: manifestEntries })}\n`,
    'utf8',
  );

  // Events
  await writeFile(
    join(caseDir, 'events', 'timeline.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, events: pkg.events })}\n`,
    'utf8',
  );

  // 04 Tool Specification（含结构化 mock_fixtures；Runtime 加载前须剥离 hidden_rules 与 mock_fixtures）
  await writeFile(
    join(caseDir, 'tools', 'tool_spec.yaml'),
    `# NOTE: Runtime 挂载给 Agent 时必须剥离 hidden_rules 与 mock_fixtures，仅开放 public_interface。\n${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, tools: pkg.tools })}\n`,
    'utf8',
  );

  // 05 Checkpoints
  await writeFile(
    join(caseDir, 'checkpoints', 'checkpoints.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, checkpoints: pkg.checkpoints })}\n`,
    'utf8',
  );

  // 06 Reference Completion + 真实 Office/PDF 交付实件
  const refAnswer = typeof options.draft?.reference_answer === 'string' ? options.draft.reference_answer : '';
  if (refAnswer.trim()) {
    await writeFile(
      join(caseDir, 'reference', 'reference_answer.md'),
      `${refAnswer.replaceAll('\r\n', '\n').trimEnd()}\n`,
      'utf8',
    );
  }
  const renderedDeliverables: { name: string; relative_path: string; size_bytes: number; sha256: string }[] = [];
  if (Array.isArray(options.draft?.reference_files) && options.draft.reference_files.length > 0) {
    const rendered = await renderReferenceFiles(refAnswer, options.draft.reference_files);
    const deliverablesDir = join(caseDir, 'reference', 'deliverables');
    await mkdir(deliverablesDir, { recursive: true });
    for (const file of rendered) {
      const safeName = assertSafeRelativePath(file.name, 'reference_file.name');
      const target = join(deliverablesDir, safeName);
      await writeFile(target, file.bytes);
      renderedDeliverables.push({
        name: safeName,
        relative_path: `reference/deliverables/${safeName}`,
        size_bytes: file.bytes.byteLength,
        sha256: sha256Hex(file.bytes),
      });
    }
  }
  await writeFile(
    join(caseDir, 'reference', 'reference_completion.yaml'),
    `${serializeYaml({
      schema_version: pkg.schema_version,
      case_id: caseId,
      ...pkg.reference_completion,
      rendered_deliverables: renderedDeliverables,
    })}\n`,
    'utf8',
  );

  // 07 Rubrics
  await writeFile(
    join(caseDir, 'rubrics', 'scoring_dimensions.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, dimensions: pkg.rubrics.dimensions })}\n`,
    'utf8',
  );
  await writeFile(
    join(caseDir, 'rubrics', 'rubrics.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, items: pkg.rubrics.items })}\n`,
    'utf8',
  );
  await writeFile(
    join(caseDir, 'rubrics', 'critical_failures.yaml'),
    `${serializeYaml({ schema_version: pkg.schema_version, case_id: caseId, critical_failures: pkg.rubrics.critical_failures })}\n`,
    'utf8',
  );

  // Evaluation manifest
  await writeFile(
    join(caseDir, 'evaluation', 'manifest.yaml'),
    `${serializeYaml({
      schema_version: pkg.schema_version,
      case_id: caseId,
      workflow_id: options.workflowId,
      ...pkg.evaluation_manifest,
    })}\n`,
    'utf8',
  );

  // Package-level SHA-256 manifest
  const manifestFiles = await collectPackageManifestEntries(caseDir);
  await writeFile(
    join(caseDir, 'package_manifest.json'),
    `${JSON.stringify(
      {
        schema_version: pkg.schema_version,
        case_id: caseId,
        workflow_id: options.workflowId,
        domain: pkg.domain,
        horizon_mode: pkg.horizon_mode,
        counts: {
          instructions: pkg.instructions.length,
          workspace_files: manifestEntries.length,
          events: pkg.events.length,
          tools: pkg.tools.length,
          checkpoints: pkg.checkpoints.length,
          rubric_items: pkg.rubrics.items.length,
          rendered_deliverables: renderedDeliverables.length,
        },
        files: manifestFiles,
        generated_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const { entries: zipEntries, officeCount } = verifyZipAndBuildArchive(caseDir, zipPath, caseId);
  const zipBuffer = new Uint8Array(await readFile(zipPath));

  return {
    caseId,
    caseDir,
    zipPath,
    zipSha256: sha256Hex(zipBuffer),
    zipBytes: zipBuffer.byteLength,
    zipEntries,
    workspaceFileCount: manifestEntries.length,
    instructionCount: pkg.instructions.length,
    eventCount: pkg.events.length,
    toolCount: pkg.tools.length,
    checkpointCount: pkg.checkpoints.length,
    rubricCount: pkg.rubrics.items.length,
    renderedDeliverables,
    officeFilesVerified: officeCount,
  };
}
