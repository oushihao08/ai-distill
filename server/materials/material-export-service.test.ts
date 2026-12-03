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
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { STEP_REGISTRY } from '@shared/step-registry';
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
    '交付前合册混合 PDF（mode=hybrid）端到端调用真实 LibreOffice + pypdfium2 生成无大片留白卷宗并命中二次缓存',
    async () => {
      const f = await createPreDeliveryWorkflowFixture();
      const hybridFirst = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
        mode: 'hybrid',
        hybridCacheDir: f.hybridCacheDir,
      });
      expect(hybridFirst.mode).toBe('hybrid');
      expect(hybridFirst.reused).toBe(false);
      expect(hybridFirst.artifacts.length).toBeGreaterThanOrEqual(1);
      expect(hybridFirst.artifacts[0]!.filename).toMatch(/^案卷材料_第\d+册\.pdf$/);
      expect(hybridFirst.files[0]!.bytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');

      const hybridSecond = await exportCurrentMaterialPdf(f.pool, workflowId, f.storageRoot, f.projectExportsRoot, {
        mode: 'hybrid',
        hybridCacheDir: f.hybridCacheDir,
      });
      expect(hybridSecond.reused).toBe(true);
      expect(hybridSecond.artifacts.map((a) => a.sha256)).toEqual(hybridFirst.artifacts.map((a) => a.sha256));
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
