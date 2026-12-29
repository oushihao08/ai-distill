/**
 * 测试对象：通用交付前/交付期材料 PDF 渲染底座（`server/materials/material-pdf-render.ts`）、导出服务（`server/materials/material-export-service.ts`）与飞书兼容适配层（`server/publishing/material-pdf.ts`）。
 * 验证边界：
 * - 题目在未出题、未评分、未归档阶段即可导出 `image`（分件与 `--combined` 合册）及 `hybrid`（真实 LibreOffice + pypdfium2 流式去空白混合卷）PDF；
 * - 落盘产物具备合法 `%PDF-` 文件头、SHA-256 清单与二次调用缓存复用（`reused: true`），且不改动工作流步骤表；
 * - `readWorkflowExportedMaterialFile` 正常读取 `.pdf` / `.docx`，严格拒绝路径穿越、符号链接与非白名单扩展名；
 * - `server/publishing/material-pdf.ts` 对底层错误保持飞书 `FeishuError` 错误码原样映射。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { STEP_REGISTRY } from '@shared/step-registry';
import { canonicalJson } from '@shared/workflow-config';
import {
  buildDeterministicPreparedDocumentPdfs,
  buildDeterministicPreparedHybridPdfVolumes,
} from '../project-cage/deterministic-materials';
import { exportCurrentMaterialDocx, readCurrentRedactionForDocx } from './redacted-docx-export';
import {
  exportCurrentMaterialPdf,
  readWorkflowExportedMaterialFile,
} from './material-export-service';
import {
  MaterialPdfRenderError,
  chineseVolumeNumber,
  materialVolumeName,
  renderMaterialImagePdfAttachments,
} from './material-pdf-render';
import { documentBlocksToText } from './pdf';
import { redactionInputDigest } from './redaction-jobs';

const workflowId = 'aaaaaaaa-1111-4111-8111-111111111111';
const attemptId = 'bbbbbbbb-2222-4222-8222-222222222222';
const materialId = 'cccccccc-3333-4333-8333-333333333333';
const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

const tempRoots: string[] = [];
afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function createPreDeliveryWorkflowFixture() {
  const root = await mkdtemp(join(tmpdir(), 'material-pdf-export-'));
  tempRoots.push(root);
  const storageRoot = join(root, 'storage');
  const projectExportsRoot = join(root, 'assets', 'out');
  const hybridCacheDir = join(root, 'hybrid-cache');
  await mkdir(join(storageRoot, 'sources'), { recursive: true });
  await mkdir(projectExportsRoot, { recursive: true });

  const original = new TextEncoder().encode('%PDF-1.4 raw source placeholder');
  await writeFile(join(storageRoot, 'sources', 'source.pdf'), original);

  const sources = [
    {
      material_id: materialId,
      source_sha256: sha256Hex(original),
      artifact_id: '44444444-4444-4444-8444-444444444444',
      artifact_sha256: 'extraction-hash',
    },
  ];
  const docStructure: any = {
    format: 'redacted-structure-v1',
    pages: [
      { page: 1, blocks: [{ id: 'b1', kind: 'heading', level: 1, text: '民事起诉状' }, { id: 'b2', kind: 'paragraph', text: '原告请求判令被告支付工程结算款人民币 580.00 万元。' }] },
      { page: 2, blocks: [{ id: 'b3', kind: 'heading', level: 1, text: '安装班组决算单' }, { id: 'b4', kind: 'paragraph', text: '决算核定金额合计人民币 985,588.00 元。' }] },
    ],
  };
  const doc1Text = documentBlocksToText(docStructure.pages[0].blocks);
  const doc2Text = documentBlocksToText(docStructure.pages[1].blocks);
  const markdown = `${doc1Text}\n\n${doc2Text}`;
  const input = { materials: sources, digest: redactionInputDigest(sources) };
  const indexContent = JSON.stringify({
    format: 'redacted-index-v2',
    redacted_sha256: sha256Hex(markdown),
    materials: [
      {
        material_id: materialId,
        markdown: `${doc1Text}\n\n${doc2Text}`,
        document: docStructure,
        structure_sha256: sha256Hex(JSON.stringify(docStructure)),
      },
    ],
    prepared_documents: [
      { id: 'doc-1', title: '民事起诉状', text: doc1Text },
      { id: 'doc-2', title: '安装班组决算单', text: doc2Text },
    ],
  });

  // 模拟尚未出题、尚未评分、尚未归档（ordinal 4..8 全处于 waiting）的交付前状态
  const steps = STEP_REGISTRY.filter((s) => s.visible).map((s) => ({
    ordinal: s.ordinal,
    status: s.ordinal >= 4 ? 'waiting' : 'succeeded',
  }));
  const docxArtifacts: Array<{ id: string; attempt_id: string; sha256: string; storage_path: string; material_id: string }> = [];
  const manifestArtifacts: Array<{ id: string; attempt_id: string; sha256: string; storage_path: string; content: string }> = [];
  const sqlCalls: string[] = [];

  const client = {
    release() {},
    async query(sql: string, values?: unknown[]) {
      sqlCalls.push(sql);
      if (sql.startsWith('SELECT p.material_backend')) {
        return { rows: [{ material_backend: 'legacy', has_library_snapshot: false }] };
      }
      if (sql.includes('FROM ai_distill.workflows w') && sql.includes('JOIN ai_distill.projects p')) {
        return {
          rows: [
            {
              id: workflowId,
              workflow_id: workflowId,
              project_id: 'proj-ale',
              project_name: 'ALE',
              parent_name: 'ALE',
              phase_name: '第一期',
              title: '建设工程合册测试题',
              source_key: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.startsWith('SELECT id, title, source_key FROM ai_distill.workflows')) {
        return { rows: [{ id: workflowId, title: '建设工程合册测试题', source_key: null }], rowCount: 1 };
      }
      if (sql.includes('FROM ai_distill.steps WHERE workflow_id=$1 AND ordinal NOT IN')) {
        return { rows: steps, rowCount: steps.length };
      }
      if (sql.includes('SELECT status FROM ai_distill.steps WHERE workflow_id=$1 AND ordinal=9')) {
        return { rows: [{ status: 'succeeded' }], rowCount: 1 };
      }
      if (sql.includes("ar.kind='redacted_markdown'")) {
        return {
          rows: [
            {
              id: attemptId,
              status: 'succeeded',
              input,
              result: { redacted_sha256: sha256Hex(markdown) },
              content: markdown,
              sha256: sha256Hex(markdown),
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("ar.kind='private_extracted_pages'")) {
        return { rows: sources, rowCount: 1 };
      }
      if (sql.startsWith('SELECT count(*)::int')) {
        return { rows: [{ count: sources.length }], rowCount: 1 };
      }
      if (sql.includes("kind='redacted_index'")) {
        return { rows: [{ content: indexContent, sha256: sha256Hex(indexContent) }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT id,original_name,storage_path,sha256,size_bytes FROM ai_distill.materials')) {
        return {
          rows: [
            {
              id: materialId,
              original_name: 'source.pdf',
              storage_path: 'sources/source.pdf',
              sha256: sha256Hex(original),
              size_bytes: original.byteLength,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("kind='redacted_docx_manifest'")) {
        return { rows: manifestArtifacts, rowCount: manifestArtifacts.length };
      }
      if (sql.includes("kind='redacted_docx'") || (sql.includes('kind=$2') && values?.[1] === 'redacted_docx')) {
        return { rows: docxArtifacts, rowCount: docxArtifacts.length };
      }
      if (sql.startsWith('INSERT INTO ai_distill.artifacts')) {
        if (sql.includes("'redacted_docx_manifest'")) {
          manifestArtifacts.push({
            id: String(values?.[0]),
            attempt_id: String(values?.[2]),
            storage_path: String(values?.[3]),
            sha256: String(values?.[4]),
            content: String(values?.[6]),
          });
        } else {
          docxArtifacts.push({
            id: String(values?.[0]),
            attempt_id: String(values?.[2]),
            storage_path: String(values?.[4]),
            sha256: String(values?.[5]),
            material_id: String(values?.[7]),
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE ai_distill.artifacts SET attempt_id')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const pool = {
    connect: async () => client,
    query: (sql: string, values?: unknown[]) => client.query(sql, values),
  } as unknown as Pool;

  return { root, storageRoot, projectExportsRoot, hybridCacheDir, pool, sqlCalls };
}

describe('U1: 交付前/交付期通用零空白材料 PDF 渲染与导出服务', () => {
  test('原文组合按卷隐藏文书，作者、DOCX 与混合 PDF 共用可见投影', async () => {
    const f = await createPreDeliveryWorkflowFixture();
    const members = [1, 2].map(position => {
      const title = `凭证${position}`;
      const text = `收款${position}万元`;
      const blocks = [{id: 'b1', kind: 'paragraph' as const, text}];
      const structure = [...blocks, {id: 'b2', kind: 'paragraph' as const, text: '原卷隐藏意见'}];
      const markdown = documentBlocksToText(structure);
      return {
        file: {material_id: `file-${position}`, member_position: position, markdown,
          document: {version: 1, pages: [{page: 1, text: markdown, structure}]}},
        artifact: {id: `member-${position}`, kind: 'source_markdown', content: markdown, sha256: sha256Hex(markdown), attempt_id: null},
        expected: {id: `m${position}_receipt`, title, text,
          document: {format: 'redacted-structure-v1' as const, pages: [{page: 1, blocks}]}},
      };
    });
    const index = JSON.stringify({format: 'source-index-v1', materials: members.map(m => m.file)});
    const artifacts = [...members.map(m => m.artifact), {
      id: 'index', kind: 'source_index', content: index, sha256: sha256Hex(index), attempt_id: null,
    }];
    const manifest = {
      version: 4, origin: {bundle_id: 'bundle', material_mode: 'original'},
      files: members.map(m => ({material_id: m.file.material_id})),
      material_markdown: {artifact_id: 'overview'}, material_index: {artifact_id: 'index', sha256: sha256Hex(index)},
      bundle: {name: '双卷', members: members.map(({file}) => ({position: file.member_position, document_titles: ['隐藏意见']}))},
      member_markdowns: members.map(({file, artifact, expected}) => ({
        position: file.member_position, artifact_id: artifact.id, sha256: artifact.sha256, source_names: ['隐藏意见'],
        material_scope: {result: {format: 'material-preparation-v2', documents: [
          {id: 'receipt', title: expected.title, visibility: 'visible', block_ids: ['u1p1b1']},
          {id: 'hidden', title: '隐藏意见', visibility: 'hidden', block_ids: ['u1p1b2']},
        ]}},
      })),
    };
    const originals = await Promise.all(members.map(async ({file}) => {
      const name = file.material_id + '.txt';
      await writeFile(join(f.storageRoot, name), file.markdown);
      return {id: file.material_id, original_name: name, storage_path: name,
        sha256: sha256Hex(file.markdown), size_bytes: Buffer.byteLength(file.markdown)};
    }));
    const query = async (sql: string, values?: unknown[]) => {
      if (sql.startsWith('SELECT p.material_backend')) return {rows: [{material_backend: 'library_v1'}]};
      if (sql.startsWith('SELECT project_id,package_id')) return {rows: [{
        bundle_id: 'bundle', material_mode: 'original', snapshot_manifest: manifest, snapshot_digest: sha256Hex(canonicalJson(manifest)),
        markdown_artifact_id: 'overview', index_artifact_id: 'index',
      }]};
      if (sql.includes('id=ANY') && sql.startsWith('SELECT')) return {rows: structuredClone(artifacts)};
      if (sql.startsWith('SELECT id,original_name')) return {rows: originals};
      return f.pool.query(sql, values);
    };
    const pool = {query, connect: async () => ({query, release() {}})} as unknown as Pool;
    const projection = await readCurrentRedactionForDocx(pool, workflowId, f.storageRoot);
    const expected = members.map(m => m.expected);
    expect(projection.prepared_documents).toEqual(expected);
    expect(projection.question_materials?.material_bundle?.attachments.map(a => a.document_titles)).toEqual([['凭证1'], ['凭证2']]);
    expect(projection.question_materials?.model_attachments?.map(a => a.source_names)).toEqual([['凭证1'], ['凭证2']]);
    const [docx, hybrid] = await Promise.all([
      exportCurrentMaterialDocx(pool, workflowId, f.storageRoot, f.projectExportsRoot, 'original'),
      exportCurrentMaterialPdf(pool, workflowId, f.storageRoot, f.projectExportsRoot, {mode: 'hybrid', hybridCacheDir: f.hybridCacheDir}),
    ]);
    expect(docx.files.map(file => file.filename)).toEqual(['001-凭证1.docx', '002-凭证2.docx']);
    const paragraphs = docx.files.map(file => {
      const extracted = spawnSync('python3', ['-c', [
        'import io, sys, zipfile, xml.etree.ElementTree as ET',
        'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:',
        '    document = ET.fromstring(archive.read("word/document.xml"))',
        '    sys.stdout.write("".join(document.itertext()))',
      ].join('\n')], {input: file.bytes, encoding: 'utf8'});
      expect(extracted.status).toBe(0);
      return extracted.stdout;
    });
    expect(paragraphs).toEqual(expected.map(doc => doc.text));
    const visibleOnly = await buildDeterministicPreparedDocumentPdfs(
      [{id: workflowId, prepared_documents: expected}], {cacheDir: f.hybridCacheDir},
    );
    expect(hybrid.files.map(file => file.filename)).toEqual(['凭证1.pdf', '凭证2.pdf']);
    expect(hybrid.files.map(file => sha256Hex(file.bytes))).toEqual(visibleOnly.map(file => file.sha256));
    manifest.member_markdowns[0]!.material_scope.result.documents[0]!.visibility = 'hidden';
    await Promise.all([
      expect(exportCurrentMaterialDocx(pool, workflowId, f.storageRoot, f.projectExportsRoot, 'original')).rejects.toThrow('无可见正文'),
      expect(exportCurrentMaterialPdf(pool, workflowId, f.storageRoot, f.projectExportsRoot, {mode: 'hybrid', hybridCacheDir: f.hybridCacheDir})).rejects.toThrow('无可见正文'),
    ]);
  }, 30_000);

  test('交付前（未出题/未归档）支持导出分件/合册图像 PDF、安全单文件读取与二次缓存复用，且不修改步骤状态', async () => {
    const f = await createPreDeliveryWorkflowFixture();
    let convertCount = 0;
    const fakeConverter = async (files: ReadonlyArray<{ bytes: Uint8Array }>) => {
      convertCount += 1;
      return files.map((item, idx) =>
        Buffer.from(`%PDF-1.4\n%fake-image-pdf-${idx}-${sha256Hex(item.bytes).slice(0, 12)}\n%%EOF\n`, 'utf8'),
      );
    };

    const first = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
      mode: 'image',
      imagePdfConverter: fakeConverter,
    });
    expect(first.mode).toBe('image');
    expect(first.combined).toBe(false);
    expect(first.reused).toBe(false);
    expect(first.archive_path).toBe('附件库/ALE/第一期/建设工程合册测试题');
    expect(first.artifacts).toHaveLength(1);
    expect(first.artifacts[0]!.filename).toBe('民事起诉状.pdf');
    expect(convertCount).toBe(1);

    const second = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
      mode: 'image',
      imagePdfConverter: fakeConverter,
    });
    expect(second.reused).toBe(true);
    expect(convertCount).toBe(1);

    // 合册模式固定输出 案卷材料.pdf
    const combinedRes = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
      mode: 'image',
      combined: true,
      imagePdfConverter: fakeConverter,
    });
    expect(combinedRes.combined).toBe(true);
    expect(combinedRes.artifacts[0]!.filename).toBe('案卷材料.pdf');

    // 验证安全读取已导出的 PDF 与拦截越界/符号链接
    const readBack = await readWorkflowExportedMaterialFile(f.pool, workflowId, f.projectExportsRoot, '案卷材料.pdf');
    expect(readBack.contentType).toBe('application/pdf');
    expect(readBack.bytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    await expect(
      readWorkflowExportedMaterialFile(f.pool, workflowId, f.projectExportsRoot, '../原件/source.pdf'),
    ).rejects.toThrow(/材料导出文件名无效/);
    await expect(
      readWorkflowExportedMaterialFile(f.pool, workflowId, f.projectExportsRoot, 'material-pdf-manifest.json'),
    ).rejects.toThrow(/仅允许单个 \.docx 或 \.pdf/);

    const resultDir = join(f.projectExportsRoot, first.archive_path, '成果');
    await symlink(join(resultDir, '案卷材料.pdf'), join(resultDir, 'symlinked.pdf'));
    await expect(
      readWorkflowExportedMaterialFile(f.pool, workflowId, f.projectExportsRoot, 'symlinked.pdf'),
    ).rejects.toThrow(/符号链接/);

    // 确认全程不写 steps 或 step_attempts
    expect(
      f.sqlCalls.some((sql) => /^(INSERT|UPDATE|DELETE).*ai_distill\.(steps|step_attempts)/i.test(sql)),
    ).toBe(false);
  });

  test(
    '交付前默认按脱敏分类逐份导出 <文书名>.pdf（无分册），显式 combined=true 合并为单文件 案卷材料.pdf，并命中二次缓存',
    async () => {
      const f = await createPreDeliveryWorkflowFixture();
      const docFirst = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
        hybridCacheDir: f.hybridCacheDir,
      });
      expect(docFirst.mode).toBe('hybrid');
      expect(docFirst.combined).toBe(false);
      expect(docFirst.reused).toBe(false);
      expect(docFirst.artifacts).toHaveLength(1);
      // legacy fixture 无 prepared_documents，回退导出单个 案卷材料.pdf
      expect(docFirst.artifacts[0]!.filename).toBe('案卷材料.pdf');
      expect(docFirst.files[0]!.bytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');

      const docSecond = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
        mode: 'hybrid',
        hybridCacheDir: f.hybridCacheDir,
      });
      expect(docSecond.reused).toBe(true);
      expect(docSecond.artifacts.map((a) => a.sha256)).toEqual(docFirst.artifacts.map((a) => a.sha256));

      const combinedFirst = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
        mode: 'hybrid',
        combined: true,
        hybridCacheDir: f.hybridCacheDir,
      });
      expect(combinedFirst.mode).toBe('hybrid');
      expect(combinedFirst.combined).toBe(true);
      expect(combinedFirst.artifacts).toHaveLength(1);
      expect(combinedFirst.artifacts[0]!.filename).toBe('案卷材料.pdf');
      expect(combinedFirst.files[0]!.bytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    },
    30_000,
  );

  test('分册命名与飞书适配层错误码映射保持 100% 兼容', async () => {
    expect(chineseVolumeNumber(1)).toBe('一');
    expect(chineseVolumeNumber(12)).toBe('十二');
    expect(materialVolumeName('案卷材料', 0, 1)).toBe('案卷材料.pdf');
    expect(materialVolumeName('案卷材料', 1, 3)).toBe('案卷材料（第二册）.pdf');

    const root = await mkdtemp(join(tmpdir(), 'feishu-pdf-compat-'));
    tempRoots.push(root);
    await expect(
      renderMaterialImagePdfAttachments(
        [{ bytes: new TextEncoder().encode('x'), filename: '001-裁定书.docx' }],
        'wf-err',
        root,
        {
          converter: async () => {
            throw new MaterialPdfRenderError('material_pdf_cjk_font_failed', 'missing font');
          },
        },
      ),
    ).rejects.toMatchObject({ reason_code: 'material_pdf_cjk_font_failed' });

    const { convertMaterialDocxToImagePdf } = await import('../publishing/material-pdf');
    const prevSoffice = process.env.LIBREOFFICE_PATH;
    process.env.LIBREOFFICE_PATH = '/nonexistent/soffice-bin-for-test';
    try {
      await expect(
        convertMaterialDocxToImagePdf([{ bytes: new TextEncoder().encode('PK\x03\x04invalid') }], 'wf-soffice', root),
      ).rejects.toMatchObject({ code: 'feishu_pdf_conversion_failed' });
    } finally {
      if (prevSoffice === undefined) delete process.env.LIBREOFFICE_PATH;
      else process.env.LIBREOFFICE_PATH = prevSoffice;
    }
  });
});
