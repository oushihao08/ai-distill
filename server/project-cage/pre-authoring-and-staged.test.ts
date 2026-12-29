/**
 * 测试对象：ALE 与初牛共用的项目笼前置材料锁复现器（`pre-authoring-lock.ts`）、定制步骤生命周期底座（`staged-lifecycle.ts`）与归档安全绑定底座（`archive-helper.ts`）。
 * 验证边界：
 * - `runCagedPreAuthoringLock` + `materializeLockedBeforeGateInputs` 在 `raw_passthrough`、`prepared_docx`、`prepared_pdf_hybrid`、`image_pdf`、`combined_docx` 模式下的锁定与第 4 步 SHA-256 严格核验；
 * - `runCagedVerifyGateLifecycle` 在异常或 `passed: false` 时强制清空 `staged/`，在 `passed: true` 时原子签发 `.source-digest.json`；
 * - `createCagedStagedDirResolver` 多槽并发单飞（5 路同发仅构建 1 次）及 `source_digest` / `instruction.md` 变更失效重建；
 * - `createInFlightGroupAbortCoordinator` 同组兄弟 `AbortController` 强杀、排除触发者自身与重置恢复；
 * - `resolveVerifiedCagedStagedTaskDir` 正常绑定、摘要不匹配忽略及符号链接/非法路径段拦截。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveChuniuDataRoomMaterials } from '../../projects/初牛/scripts/docx-material';
import { resolveVerifiedCagedStagedTaskDir } from './archive-helper';
import {
  materializeLockedBeforeGateInputs,
  resolveEffectiveInputMode,
  resolveRegisteredBeforeGateTextMaterials,
  runCagedPreAuthoringLock,
} from './pre-authoring-lock';
import {
  createCagedStagedDirResolver,
  createInFlightGroupAbortCoordinator,
  extractDelimitedPackageJson,
  readStagedSourceDigest,
  runCagedVerifyGateLifecycle,
} from './staged-lifecycle';

const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

const tempDirs: string[] = [];
afterEach(async () => {
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe('U3: 项目笼共用前置材料锁复现、定制步骤生命周期与第 8 步归档安全底座', () => {
  test('runCagedPreAuthoringLock + materializeLockedBeforeGateInputs 完整闭环 prepared_docx / image_pdf / combined_docx 并拦截篡改指纹', async () => {
    const root = await mkdtemp(join(tmpdir(), 'caged-lock-materialize-'));
    tempDirs.push(root);
    const cacheDir = join(root, 'deterministic-pdf-cache-v2');
    const fakePdfConverter = async (files: ReadonlyArray<{ bytes: Uint8Array }>) =>
      files.map((f, i) => Buffer.from(`%PDF-1.4\n%img-${i}-${sha256Hex(f.bytes).slice(0, 12)}\n%%EOF\n`, 'utf8'));

    const sampleAtt = {
      id: 'att-1',
      sha256: 'a'.repeat(64),
      text: '合册全文备份',
      prepared_documents: [
        { id: 'd1', title: '建设工程施工合同', text: '合同总价 2,400.00 万元。' },
        { id: 'd2', title: '工程结算审核定案表', text: '审定结算造价 2,180.50 万元。' },
      ],
    };

    // 1. 默认分册 DOCX 模式（初牛挂载路径对齐验证）
    const docxLock = await runCagedPreAuthoringLock(
      {
        project_key: '初牛',
        project_id: 'p1',
        workflow_id: 'w1',
        materials: [sampleAtt],
      },
      {
        projectRoot: root,
        projectLabel: '初牛',
        mountDir: 'environment/model_visible_data_room',
        mountPathField: 'data_room_path',
        lockedArrayKey: 'locked_data_room_inputs',
        splitPreparedDocumentsByTitle: true,
        enablePreparedPdfHybridByDirection: true,
        enableImagePdfByDirection: true,
      },
    );
    expect((docxLock.frozen_metadata as any).input_mode).toBe('prepared_docx');
    const materializedDocx = await materializeLockedBeforeGateInputs({
      beforeGates: [docxLock.frozen_metadata],
      attachments: [sampleAtt],
      storageRoot: root,
      cacheDir,
    });
    expect(materializedDocx?.map((m) => m.name)).toEqual([
      '001-建设工程施工合同.docx',
      '002-工程结算审核定案表.docx',
    ]);

    // 2. 图像 PDF 模式（[input_mode=image_pdf]）锁定 + 第 4 步复现 + 初牛数据室解析对齐
    const imgLock = await runCagedPreAuthoringLock(
      {
        project_key: '初牛',
        project_id: 'p1',
        workflow_id: 'w2',
        materials: [sampleAtt],
        authoring_direction: '[input_mode=image_pdf] 穿透扫描件核对定案表',
      },
      {
        projectRoot: root,
        projectLabel: '初牛',
        mountDir: 'environment/model_visible_data_room',
        mountPathField: 'data_room_path',
        lockedArrayKey: 'locked_data_room_inputs',
        splitPreparedDocumentsByTitle: true,
        enableImagePdfByDirection: true,
        cacheDir,
        imagePdfConverter: fakePdfConverter,
      },
    );
    expect((imgLock.frozen_metadata as any).input_mode).toBe('image_pdf');
    const lockedImgList = (imgLock.frozen_metadata as any).locked_data_room_inputs;
    expect(lockedImgList.map((x: any) => x.data_room_path)).toEqual([
      'environment/model_visible_data_room/建设工程施工合同.pdf',
      'environment/model_visible_data_room/工程结算审核定案表.pdf',
    ]);

    const materializedImgs = await materializeLockedBeforeGateInputs({
      beforeGates: [imgLock.frozen_metadata],
      attachments: [sampleAtt],
      storageRoot: root,
      cacheDir,
      imagePdfConverter: fakePdfConverter,
    });
    expect(materializedImgs?.map((m) => m.sha256)).toEqual(lockedImgList.map((x: any) => x.sha256));

    const resolvedChuniuImgs = await resolveChuniuDataRoomMaterials(
      lockedImgList.map((x: any) => ({ path: x.data_room_path, sha256: x.sha256 })),
      [sampleAtt],
      { cacheDir, imagePdfConverter: fakePdfConverter },
    );
    expect(resolvedChuniuImgs.map((m) => m.name)).toEqual(['建设工程施工合同.pdf', '工程结算审核定案表.pdf']);
    expect(resolvedChuniuImgs.map((m) => m.sha256)).toEqual(lockedImgList.map((x: any) => x.sha256));

    // 3. 显式 [input_mode=combined_docx] 强制退回合册 附件1.docx
    const combinedLock = await runCagedPreAuthoringLock(
      {
        project_key: '初牛',
        project_id: 'p1',
        workflow_id: 'w3',
        materials: [sampleAtt],
        authoring_direction: '[input_mode=combined_docx] 合册模式',
      },
      {
        projectRoot: root,
        projectLabel: '初牛',
        mountDir: 'environment/model_visible_data_room',
        mountPathField: 'data_room_path',
        lockedArrayKey: 'locked_data_room_inputs',
        includeRedactedInputMode: true,
        splitPreparedDocumentsByTitle: true,
      },
    );
    expect((combinedLock.frozen_metadata as any).input_mode).toBe('redacted_docx');
    expect((combinedLock.frozen_metadata as any).locked_data_room_inputs[0].data_room_path).toBe(
      'environment/model_visible_data_room/附件1.docx',
    );

    // 4. 篡改锁定 SHA-256 时严格抛出 authoring_input_binding_changed
    const tamperedGate = structuredClone(docxLock.frozen_metadata) as any;
    tamperedGate.locked_data_room_inputs[0].sha256 = 'f'.repeat(64);
    await expect(
      materializeLockedBeforeGateInputs({
        beforeGates: [tamperedGate],
        attachments: [sampleAtt],
        storageRoot: root,
        cacheDir,
      }),
    ).rejects.toMatchObject({ reason_code: 'authoring_input_binding_changed' });

    // 5. 统一声明式 db_text 模式：直读数据库文本、动态切换白名单与投影防篡改
    const dbLock = await runCagedPreAuthoringLock(
      {
        project_key: 'ALE专家出题',
        project_id: 'p1',
        workflow_id: 'w4',
        materials: [{ id: 'att-db', sha256: sha256Hex('raw-source'), text: '合同金额 100 万元，邮箱 raw@example.org' }],
      },
      {
        projectRoot: root,
        projectLabel: 'ALE专家出题',
        mountDir: '输入材料',
        mountPathField: 'input_material_path',
        lockedArrayKey: 'locked_input_materials',
        defaultInputMode: 'db_text',
        allowedDirectionModes: ['db_text', 'combined_docx', 'prepared_docx'],
      },
    );
    expect((dbLock.frozen_metadata as any).input_mode).toBe('db_text');
    expect((dbLock.frozen_metadata as any).locked_input_materials[0]).toMatchObject({
      authoring_attachment_name: '附件1.txt',
      input_material_path: '输入材料/附件1.txt',
      format: 'txt',
      sha256: sha256Hex('合同金额 100 万元，邮箱 raw@example.org'),
    });
    expect(
      resolveEffectiveInputMode('[input_mode=image_pdf]', {
        defaultInputMode: 'db_text',
        allowedDirectionModes: ['db_text', 'combined_docx'],
      }, true),
    ).toBe('db_text');
    expect(
      resolveEffectiveInputMode('[input_mode=combined_docx]', {
        defaultInputMode: 'db_text',
        allowedDirectionModes: ['db_text', 'combined_docx'],
      }, true),
    ).toBe('combined_docx');

    const mockRegistry = {
      getByStepKey: (key: string) =>
        key === 'test_db_lock'
          ? {
              lockedMaterialProjection: {
                version: 'mask_v1',
                apply: (atts: any[]) => atts.map((a) => ({ ...a, text: String(a.text).replace('raw@example.org', 'ra***@example.org') })),
              },
            }
          : undefined,
    } as any;
    const maskedDbLock = await runCagedPreAuthoringLock(
      {
        project_key: 'ALE专家出题',
        project_id: 'p1',
        workflow_id: 'w5',
        materials: [{ id: 'att-db', sha256: sha256Hex('raw-source'), text: '邮箱 ra***@example.org' }],
      },
      {
        projectRoot: root,
        projectLabel: 'ALE专家出题',
        mountDir: '输入材料',
        mountPathField: 'input_material_path',
        lockedArrayKey: 'locked_input_materials',
        defaultInputMode: 'db_text',
      },
    );
    (maskedDbLock.frozen_metadata as any).material_projection = 'mask_v1';
    const verifiedDb = resolveRegisteredBeforeGateTextMaterials({
      frozenGates: { test_db_lock: maskedDbLock.frozen_metadata! },
      registry: mockRegistry,
      materials: [{ id: 'att-db', sha256: sha256Hex('raw-source'), text: '邮箱 raw@example.org' }],
    });
    expect(verifiedDb?.[0]?.text).toBe('邮箱 ra***@example.org');
    expect(verifiedDb?.[0]?.sha256).toBe(sha256Hex('邮箱 ra***@example.org'));
    expect(() =>
      resolveRegisteredBeforeGateTextMaterials({
        frozenGates: { test_db_lock: maskedDbLock.frozen_metadata! },
        registry: mockRegistry,
        materials: [{ id: 'att-db', sha256: sha256Hex('raw-source'), text: '被篡改的正文' }],
      }),
    ).toThrow();

    // 6. 新版 db_text 锁在读取后立即纯净化并标记 text_purified: true，旧版无标记锁保持原始哈希兼容
    const noisyRaw = '合同金额 100 万元\n[Code Image]\n(No text to output)';
    const noisyClean = '合同金额 100 万元\n\n';
    const noisyDbLock = await runCagedPreAuthoringLock(
      {
        project_key: 'ALE专家出题',
        project_id: 'p1',
        workflow_id: 'w6',
        materials: [{ id: 'att-noisy', sha256: sha256Hex('noisy-src'), text: noisyRaw }],
      },
      {
        projectRoot: root,
        projectLabel: 'ALE专家出题',
        mountDir: '输入材料',
        mountPathField: 'input_material_path',
        lockedArrayKey: 'locked_input_materials',
        defaultInputMode: 'db_text',
      },
    );
    expect((noisyDbLock.frozen_metadata as any).text_purified).toBe(true);
    expect((noisyDbLock.frozen_metadata as any).locked_input_materials[0].sha256).toBe(sha256Hex(noisyClean));
    const verifiedNoisy = resolveRegisteredBeforeGateTextMaterials({
      frozenGates: { test_db_lock: noisyDbLock.frozen_metadata! },
      registry: { getByStepKey: () => undefined } as any,
      materials: [{ id: 'att-noisy', sha256: sha256Hex('noisy-src'), text: noisyRaw }],
    });
    expect(verifiedNoisy?.[0]?.text).toBe(noisyClean);
    expect(verifiedNoisy?.[0]?.sha256).toBe(sha256Hex(noisyClean));

    // 旧版锁（无 text_purified）仍按原始正文校验 SHA-256
    const legacyGate = {
      input_mode: 'db_text',
      locked_input_materials: [{
        index: 1,
        authoring_attachment_name: '附件1.txt',
        input_material_path: '输入材料/附件1.txt',
        format: 'txt',
        source_sha256: sha256Hex('noisy-src'),
        sha256: sha256Hex(noisyRaw),
        bytes: Buffer.byteLength(noisyRaw, 'utf8'),
      }],
    };
    const verifiedLegacy = resolveRegisteredBeforeGateTextMaterials({
      frozenGates: { test_db_lock: legacyGate },
      registry: { getByStepKey: () => undefined } as any,
      materials: [{ id: 'att-noisy', sha256: sha256Hex('noisy-src'), text: noisyRaw }],
    });
    expect(verifiedLegacy?.[0]?.text).toBe(noisyRaw);

    // buildDeterministicMaterialDocx 纯 Markdown 回退路径须先纯净化再生成 DOCX
    const { buildDeterministicMaterialDocx } = await import('./deterministic-materials');
    const mdDocx = await buildDeterministicMaterialDocx({
      text: '关键付款金额 888 元\n[Code Image]\nThe image contains a barcode. Therefore, the correct OCR output is an empty string.',
    });
    const mdDocxPath = join(root, 'md-fallback.docx');
    await writeFile(mdDocxPath, mdDocx);
    const unzipProc = Bun.spawn(['unzip', '-p', mdDocxPath, 'word/document.xml'], { stdout: 'pipe', stderr: 'pipe' });
    const mdXml = await new Response(unzipProc.stdout).text();
    expect(await unzipProc.exited).toBe(0);
    expect(mdXml).toContain('关键付款金额 888 元');
    expect(mdXml).not.toContain('Code Image');
    expect(mdXml).not.toContain('correct OCR output');
  });

  test('staged-lifecycle: 内嵌包解析、verify_gate 失败自动清场、并发单飞解析与同组早停联动', async () => {
    const root = await mkdtemp(join(tmpdir(), 'caged-staged-lifecycle-'));
    tempDirs.push(root);

    const parsed = extractDelimitedPackageJson<{ task_id: string }>(
      '思路说明\n<<<DEMO_PKG\n{"task_id":"T-001"}\nDEMO_PKG>>>',
      'DEMO_PKG',
    );
    expect(parsed).toEqual({ task_id: 'T-001' });
    expect(extractDelimitedPackageJson('无包裹块', 'DEMO_PKG')).toBeNull();

    const stagedRoot = join(root, 'staged');
    // passed=false 时必须清掉残余 staged 目录
    const failedGate = await runCagedVerifyGateLifecycle({
      stagedRoot,
      workflowId: 'wf-1',
      sourceDigest: 'dig-1',
      execute: async (dir) => {
        await mkdir(join(dir, 'tasks', 'T-001'), { recursive: true });
        await writeFile(join(dir, 'tasks', 'T-001', 'dirty.txt'), 'dirty');
        return { passed: false, task_id: 'T-001' };
      },
    });
    expect(failedGate.passed).toBe(false);
    expect(existsSync(stagedRoot)).toBe(false);

    // passed=true 时保留目录并写入 .source-digest.json
    const passedGate = await runCagedVerifyGateLifecycle({
      stagedRoot,
      workflowId: 'wf-1',
      sourceDigest: 'dig-1',
      execute: async (dir) => {
        const taskDir = join(dir, 'tasks', 'T-001');
        await mkdir(taskDir, { recursive: true });
        await writeFile(join(taskDir, 'instruction.md'), '初始题面 v1\n');
        return { passed: true, task_id: 'T-001' };
      },
    });
    expect(passedGate.passed).toBe(true);
    const stamp = await readStagedSourceDigest(stagedRoot);
    expect(stamp).toMatchObject({ workflow_id: 'wf-1', source_digest: 'dig-1', task_id: 'T-001' });

    // 并发单飞解析：dig-1 直接命中缓存；dig-2 5 槽并发只触发 1 次 materialize
    const resolver = createCagedStagedDirResolver();
    let materializeCalls = 0;
    const hitDir = await resolver.resolve({
      projectWorkflowDir: root,
      workflowId: 'wf-1',
      sourceDigest: 'dig-1',
      expectedTaskId: 'T-001',
      expectedInstruction: '初始题面 v1',
      materialize: async () => {
        materializeCalls += 1;
        return { taskId: 'T-001', taskDir: join(stagedRoot, 'tasks', 'T-001') };
      },
    });
    expect(hitDir).toBe(join(stagedRoot, 'tasks', 'T-001'));
    expect(materializeCalls).toBe(0);

    const parallelDirs = await Promise.all(
      Array.from({ length: 5 }, () =>
        resolver.resolve({
          projectWorkflowDir: root,
          workflowId: 'wf-1',
          sourceDigest: 'dig-2',
          expectedTaskId: 'T-001',
          expectedInstruction: '重出题题面 v2',
          materialize: async (dir) => {
            materializeCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            const taskDir = join(dir, 'tasks', 'T-001');
            await mkdir(taskDir, { recursive: true });
            await writeFile(join(taskDir, 'instruction.md'), '重出题题面 v2\n');
            return { taskId: 'T-001', taskDir };
          },
        }),
      ),
    );
    expect(materializeCalls).toBe(1);
    expect(new Set(parallelDirs).size).toBe(1);

    // 同组早停协调器：强杀同组其余控制器，保留触发者自身
    const abortCoord = createInFlightGroupAbortCoordinator({ abortedTtlMs: 5_000 });
    const slot1 = abortCoord.attachController('grp-1');
    const slot2 = abortCoord.attachController('grp-1');
    const slot3 = abortCoord.attachController('grp-1');
    const killed = abortCoord.triggerAbort('grp-1', 'slot1 超分早停', slot1.controller);
    expect(killed).toBe(2);
    expect(slot1.controller.signal.aborted).toBe(false);
    expect(slot2.controller.signal.aborted).toBe(true);
    expect(slot3.controller.signal.aborted).toBe(true);
    expect(abortCoord.getAbortedReason('grp-1')).toBe('slot1 超分早停');
    slot1.release();
    slot2.release();
    slot3.release();
    abortCoord.resetGroup('grp-1');
    expect(abortCoord.getAbortedReason('grp-1')).toBeNull();
  });

  test('archive-helper: 验证合法 staged 绑定、忽略过期摘要，并严格阻断符号链接与越界路径段', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'caged-archive-helper-'));
    tempDirs.push(storageRoot);
    const wfId = '12345678-1234-4234-8234-1234567890ab';
    const stagedRoot = join(storageRoot, wfId, 'custom-steps', '初牛', 'staged');
    const taskDir = join(stagedRoot, 'tasks', 'CN-001');
    await mkdir(join(taskDir, 'runs'), { recursive: true });
    await writeFile(
      join(stagedRoot, '.source-digest.json'),
      JSON.stringify({ workflow_id: wfId, source_digest: 'digest-cur', task_id: 'CN-001' }),
    );

    const ok = await resolveVerifiedCagedStagedTaskDir({
      projectKey: '初牛',
      projectLabel: '初牛',
      workflowId: wfId,
      taskId: 'CN-001',
      storageRoot,
      currentSourceDigest: 'digest-cur',
    });
    expect(ok?.verifiedSourceDigest).toBe('digest-cur');

    const stale = await resolveVerifiedCagedStagedTaskDir({
      projectKey: '初牛',
      projectLabel: '初牛',
      workflowId: wfId,
      taskId: 'CN-001',
      storageRoot,
      currentSourceDigest: 'digest-new',
    });
    expect(stale).toBeNull();

    await expect(
      resolveVerifiedCagedStagedTaskDir({
        projectKey: '初牛',
        projectLabel: '初牛',
        workflowId: wfId,
        taskId: '../escape',
        storageRoot,
      }),
    ).rejects.toMatchObject({ reason_code: 'publication_staged_path_invalid' });

    const outsideFile = join(storageRoot, 'outside.txt');
    await writeFile(outsideFile, 'secret');
    await symlink(outsideFile, join(taskDir, 'runs', 'leak.txt'));
    await expect(
      resolveVerifiedCagedStagedTaskDir({
        projectKey: '初牛',
        projectLabel: '初牛',
        workflowId: wfId,
        taskId: 'CN-001',
        storageRoot,
        currentSourceDigest: 'digest-cur',
      }),
    ).rejects.toMatchObject({ reason_code: 'publication_staged_symlink_forbidden' });
  });
});
