/** 测试 ALE 专家混合 PDF 的入队投影、Worker 重放、旧锁兼容与篡改拦截，仅操作本地测试材料。 */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustomStepRegistry } from '../../../server/custom-steps/registry';
import { buildDeterministicPreparedHybridPdfVolumes } from '../../../server/project-cage/deterministic-materials';
import {
  materializeRegisteredBeforeGateInputs,
  resolveRegisteredBeforeGateTextMaterials,
} from '../../../server/project-cage/pre-authoring-lock';
import { registerAleExpertCustomSteps } from './index';
import { runAleExpertPreAuthoringLock } from './pre-authoring-lock';

test('ALE专家出题默认走 db_text 数据库直读（与豆包一致），支持邮箱脱敏投影校验与 [input_mode=...] 动态切换', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ale-db-text-lock-'));
  const registry = new CustomStepRegistry();
  registerAleExpertCustomSteps(registry);
  const text = '卷宗正文，联系邮箱：raw_user@example.org，金额 10,000.00 元。';
  const expectedMasked = '卷宗正文，联系邮箱：ra****@example.org，金额 10,000.00 元。';
  const source = [{
    id: 'att-1',
    sha256: createHash('sha256').update(text).digest('hex'),
    text,
    prepared_documents: [{ id: '1', title: '一审卷宗', text }],
  }];
  try {
    const { frozen_metadata: dbGate } = await runAleExpertPreAuthoringLock({
      project_key: 'ALE专家出题',
      workflow_id: 'w-db',
      project_id: 'p-db',
      materials: source,
    });
    expect(dbGate?.input_mode).toBe('db_text');
    expect(dbGate?.material_projection).toBe('ale_expert_clean_materials_v2');
    const locked = dbGate!.locked_input_materials as Array<{ authoring_attachment_name: string; sha256: string; format: string }>;
    expect(locked[0]).toMatchObject({
      authoring_attachment_name: '附件1.txt',
      format: 'txt',
      sha256: createHash('sha256').update(expectedMasked).digest('hex'),
    });

    const verified = resolveRegisteredBeforeGateTextMaterials({
      frozenGates: { ale_expert_pre_authoring_lock: dbGate! },
      registry,
      materials: source,
    });
    expect(verified?.[0]?.text).toBe(expectedMasked);
    expect(() =>
      resolveRegisteredBeforeGateTextMaterials({
        frozenGates: { ale_expert_pre_authoring_lock: dbGate! },
        registry,
        materials: [{ ...source[0]!, text: '已篡改内容' }],
      }),
    ).toThrow();

    const { frozen_metadata: combinedGate } = await runAleExpertPreAuthoringLock({
      project_key: 'ALE专家出题',
      workflow_id: 'w-combined',
      project_id: 'p-db',
      materials: source,
      authoring_direction: '[input_mode=combined_docx]',
    });
    expect(combinedGate?.input_mode).toBe('redacted_docx');

    const { frozen_metadata: preparedGate } = await runAleExpertPreAuthoringLock({
      project_key: 'ALE专家出题',
      workflow_id: 'w-prepared',
      project_id: 'p-db',
      materials: source,
      authoring_direction: '[input_mode=prepared_docx]',
    });
    expect(preparedGate?.input_mode).toBe('prepared_docx');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('混合 PDF 清港邮箱投影：冻结、Worker、历史锁与其他项目隔离，任何不匹配仍失败', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ale-email-lock-'));
  const registry = new CustomStepRegistry();
  registerAleExpertCustomSteps(registry);
  const key = 'ale_expert_pre_authoring_lock';
  const text = '单位登记邮箱：original@example.org\nThe following table is a simple diagram of the relationship between two variables: A_1 and A_2 .\n对控股子公司、孙公司、孙公司、孙公司、孙公司、孙公司、孙公司、孙公司、孙公司、孙公司';
  const source = [{ id: 'a', sha256: createHash('sha256').update(text).digest('hex'), text,
    prepared_documents: [{ id: '1', title: '归档登记', text }] }];
  const alternate = [{ ...source[0]!, text: '其他材料', prepared_documents: [{ id: '2', title: '其他材料', text: '其他材料' }] }];
  const storageBeforeTest = process.env.STORAGE_DIR;
  try {
    process.env.STORAGE_DIR = root;
    const { frozen_metadata: gate } = await runAleExpertPreAuthoringLock({ project_key: 'ALE专家出题',
      workflow_id: 'test', project_id: 'test', materials: alternate, model_materials: source,
      authoring_direction: '[input_mode=prepared_pdf_hybrid]' });
    expect(gate?.input_mode).toBe('prepared_pdf_hybrid');
    expect(gate?.material_projection).toBe('ale_expert_clean_materials_v2');
    const replay = (frozen: Record<string, unknown>, stepKey = key) => materializeRegisteredBeforeGateInputs({
      frozenGates: { [stepKey]: frozen }, registry, attachments: source, storageRoot: root });
    const files = await replay(gate!);
    const locked = gate!.locked_input_materials as Array<{sha256: string; authoring_attachment_name: string}>;
    expect(files).toHaveLength(1);
    expect(files![0]!.name).toBe(locked[0]!.authoring_attachment_name);
    expect(createHash('sha256').update(files![0]!.bytes).digest('hex')).toBe(locked[0]!.sha256);
    const original = (await buildDeterministicPreparedHybridPdfVolumes(source))[0]!;
    expect(original.sha256).not.toBe(locked[0]!.sha256);
    const { material_projection: _, ...legacy } = gate!;
    expect((await replay(legacy))![0]!.sha256).toBe(locked[0]!.sha256);
    const unmaskedLock = { ...legacy, locked_input_materials: [{ ...locked[0], sha256: original.sha256 }] };
    expect((await replay(unmaskedLock))![0]!.sha256).toBe(original.sha256);
    expect((await replay(unmaskedLock, 'different_project_lock'))![0]!.sha256).toBe(original.sha256);
    await expect(replay(legacy, 'different_project_lock')).rejects.toMatchObject({ reason_code: 'authoring_input_binding_changed' });
    for (const changed of [
      { ...gate, locked_input_materials: unmaskedLock.locked_input_materials },
      { ...gate, material_projection: 'unknown' },
      { ...gate, locked_input_materials: [] },
      { ...gate, locked_input_materials: [{ ...locked[0], authoring_attachment_name: '错误册名.pdf' }] },
      { ...legacy, locked_input_materials: [{ ...locked[0], sha256: '0'.repeat(64) }] },
    ]) await expect(replay(changed)).rejects.toMatchObject({ reason_code: 'authoring_input_binding_changed' });
  } finally {
    if (storageBeforeTest === undefined) delete process.env.STORAGE_DIR;
    else process.env.STORAGE_DIR = storageBeforeTest;
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
