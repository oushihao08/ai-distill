/**
 * 被测对象：`server/project-cage/`（`defineProjectCage`、`writeStandardDeliveryManifest`、`readStandardDeliveryArchive`、`inspectDeliveryPackageMeta`）及在库项目的入笼合规边界。
 * 验证边界：使用临时目录与内存 PostgreSQL Pool 替身，不连接真实数据库或调用模型。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { CustomStepRegistry } from '../custom-steps/registry';
import { authorOnlySourceDigest } from '../publishing/tasks';
import { repositoryRoot } from '../paths';
import {
  DELIVERY_PACKAGE_MANIFEST_FILENAME,
  defineProjectCage,
  inspectDeliveryPackageMeta,
  readStandardDeliveryArchive,
  writeStandardDeliveryManifest,
} from './index';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

function createMockArchivePool(params: {
  workflowId: string;
  projectName: string;
  parentName: string | null;
  outputRelPath: string;
  step8Status?: string;
  authorAttempt: { id: string; status: string; input: Record<string, unknown>; result: Record<string, unknown> };
}): Pool {
  const query = async (sql: string) => {
    if (sql.includes('s8.status AS step8_status')) {
      return {
        rows: [
          {
            id: params.workflowId,
            project_name: params.projectName,
            parent_name: params.parentName,
            step8_status: params.step8Status ?? 'succeeded',
            step8_result: { delivery: { output_path: params.outputRelPath } },
          },
        ],
      };
    }
    if (sql.includes("s.ordinal = 8 AND s.status = 'succeeded'")) {
      if ((params.step8Status ?? 'succeeded') !== 'succeeded') return { rows: [] };
      return {
        rows: [
          {
            project_id: '00000000-0000-4000-8000-000000000010',
            title: '试点题',
            source_key: null,
            project_name: params.projectName,
            parent_name: params.parentName,
            phase_name: '第一期',
            result: { delivery: { output_path: params.outputRelPath } },
          },
        ],
      };
    }
    if (sql.includes('FROM ai_distill.steps WHERE workflow_id=$1 AND ordinal=4')) {
      return { rows: [{ status: 'succeeded' }] };
    }
    if (sql.includes('JOIN ai_distill.step_attempts a') || sql.includes('FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4')) {
      return { rows: [params.authorAttempt] };
    }
    return { rows: [] };
  };

  return {
    query,
    connect: async () => ({
      query,
      release: () => {},
    }),
  } as unknown as Pool;
}

describe('ProjectCage 契约与统一交付包回执', () => {
  test('defineProjectCage 校验 project_key 安全边界并按需注册定制步骤', () => {
    expect(() =>
      defineProjectCage({
        project_key: '../escape',
        skill_layout: 'multi_vertical',
        supported_material_inputs: ['direct_path'],
      }),
    ).toThrow('project_key 无效');

    const registry = new CustomStepRegistry();
    const cage = defineProjectCage({
      project_key: 'ALE_NEXT',
      skill_layout: 'hybrid',
      supported_material_inputs: ['library_package', 'direct_path'],
      delivery: { download_label: '下载 ALE_NEXT 交付包 ZIP' },
      custom_steps: [
        {
          step_key: 'ale_next_gate',
          name: '动态门禁',
          description: '动态反例门禁检查',
          anchor: { placement: 'after', ordinal: 4, order: 1 },
          blocks_downstream_ordinal: 8,
          allow_explicit_pilot_skip: true,
          mode: 'queued_single',
          lane: 'internal',
          executeRun: async () => ({ status: 'succeeded', result: {} }),
        },
      ],
    });
    cage.registerCustomSteps(registry);
    expect(registry.listForProject('ALE_NEXT')).toHaveLength(1);
    expect(cage.deliveryDownloadLabel).toBe('下载 ALE_NEXT 交付包 ZIP');
  });

  test('writeStandardDeliveryManifest + readStandardDeliveryArchive + inspectDeliveryPackageMeta 完整闭环与防篡改拦截', async () => {
    const assetRoot = await mkdtemp(join(tmpdir(), 'cage-assets-'));
    roots.push(assetRoot);
    const relDir = '附件库/ALE/第一期/试点题';
    const outDir = join(assetRoot, relDir);
    await mkdir(outDir, { recursive: true });

    const zipBytes = new TextEncoder().encode('PK\x03\x04mock-ale-delivery-zip-payload');
    await writeFile(join(outDir, 'delivery_ALE-001.zip'), zipBytes);

    const workflowId = '00000000-0000-4000-8000-000000000099';
    const authorAttempt = {
      id: '00000000-0000-4000-8000-000000000088',
      status: 'succeeded',
      input: { skill_path: 'projects/ALE/skills/life_science' },
      result: {
        question: '完整题面',
        question_version: 'qv1',
        rubric: [{ id: 'R1' }],
        rubric_version: 'rv1',
        attachment_ids: [],
      },
    };
    const digest = authorOnlySourceDigest(authorAttempt);

    await expect(
      writeStandardDeliveryManifest(outDir, {
        workflow_id: workflowId,
        source_digest: digest,
        artifact_relative_path: '../outside.zip',
      }),
    ).rejects.toThrow('相对路径不安全');

    const manifest = await writeStandardDeliveryManifest(outDir, {
      workflow_id: workflowId,
      source_digest: digest,
      question_version: 'qv1',
      rubric_version: 'rv1',
      artifact_relative_path: 'delivery_ALE-001.zip',
      download_label: '下载 ALE 标准交付包 ZIP',
      effective_tier: 'OrderV2',
      metadata: { schema: 'order-v2', pass_count: 2 },
    });
    expect(manifest.sha256).toBe(sha256Hex(zipBytes));

    const registry = new CustomStepRegistry();
    registry.registerProject('ALE', [
      {
        project_key: 'ALE',
        step_key: 'ale_calibrate_8plus1',
        name: '5+1标定',
        description: 'ALE 5+1 标定组',
        anchor: { placement: 'after', ordinal: 4, order: 2 },
        blocks_downstream_ordinal: 8,
        allow_explicit_pilot_skip: true,
        mode: 'queued_single',
        lane: 'agent',
        executeRun: async () => ({ status: 'succeeded', result: {} }),
      },
    ]);

    const pool = createMockArchivePool({
      workflowId,
      projectName: 'ALE · 第一期',
      parentName: 'ALE',
      outputRelPath: relDir,
      authorAttempt,
    });

    const meta = await inspectDeliveryPackageMeta(pool, workflowId, assetRoot, registry);
    expect(meta).toEqual({
      project_key: 'ALE',
      archived: true,
      has_package: true,
      archive_path: relDir,
      download_label: '下载 ALE 标准交付包 ZIP',
      filename: 'delivery_ALE-001.zip',
      sha256: sha256Hex(zipBytes),
      effective_tier: 'OrderV2',
      metadata: { schema: 'order-v2', pass_count: 2 },
      allow_pilot_skip_publish: true,
    });

    const downloaded = await readStandardDeliveryArchive(pool, workflowId, assetRoot);
    expect(downloaded.filename).toBe('delivery_ALE-001.zip');
    expect(Array.from(downloaded.bytes)).toEqual(Array.from(zipBytes));
    expect(downloaded.effectiveTier).toBe('OrderV2');

    // 篡改磁盘 ZIP 字节后，统一下载接口必须拒绝返回（409）
    await writeFile(join(outDir, 'delivery_ALE-001.zip'), new TextEncoder().encode('tampered-bytes'));
    await expect(readStandardDeliveryArchive(pool, workflowId, assetRoot)).rejects.toThrow('哈希校验未通过');
  });

  test('readStandardDeliveryArchive 自动向下兼容初牛交付包.json 与 Siriser五件套.json', async () => {
    const assetRoot = await mkdtemp(join(tmpdir(), 'cage-legacy-'));
    roots.push(assetRoot);
    const relDir = '附件库/初牛/第一期/历史题';
    const outDir = join(assetRoot, relDir);
    await mkdir(outDir, { recursive: true });

    const zipBytes = new TextEncoder().encode('PK\x03\x04legacy-chuniu-zip');
    await writeFile(join(outDir, 'delivery_CHUNIU-001.zip'), zipBytes);

    const workflowId = '00000000-0000-4000-8000-000000000077';
    const authorAttempt = {
      id: '00000000-0000-4000-8000-000000000078',
      status: 'succeeded',
      input: {},
      result: {
        question: '初牛题面',
        question_version: 'qv1',
        rubric: [{ id: 'R1' }],
        rubric_version: 'rv1',
        attachment_ids: [],
      },
    };
    const digest = authorOnlySourceDigest(authorAttempt);

    await writeFile(
      join(outDir, '初牛交付包.json'),
      JSON.stringify({
        workflow_id: workflowId,
        source_digest: digest,
        question_version: 'qv1',
        rubric_version: 'rv1',
        zip_relative_path: 'delivery_CHUNIU-001.zip',
        filename: 'delivery_CHUNIU-001.zip',
        zip_sha256: sha256Hex(zipBytes),
        zip_bytes: zipBytes.byteLength,
        effective_delivery_tier: 'L4',
      }),
    );

    const pool = createMockArchivePool({
      workflowId,
      projectName: '初牛 · 第一期',
      parentName: '初牛',
      outputRelPath: relDir,
      authorAttempt,
    });
    const res = await readStandardDeliveryArchive(pool, workflowId, assetRoot);
    expect(res.filename).toBe('delivery_CHUNIU-001.zip');
    expect(res.effectiveTier).toBe('L4');
    expect(DELIVERY_PACKAGE_MANIFEST_FILENAME).toBe('delivery-package.json');
  });

  test('在库项目笼合规巡检：受保护哈希子树无 README 污染且 scripts 目录零符号链接', async () => {
    for (const proj of ['阿里ALE', 'ALE专家出题', '初牛', 'Work法律全场景', 'LegalWorld']) {
      const projRoot = join(repositoryRoot, 'projects', proj);
      for (const protectedSub of ['materials', 'skill']) {
        const subDir = join(projRoot, protectedSub);
        const st = await lstat(subDir).catch(() => null);
        if (!st) continue;
        const entries = await readdir(subDir);
        expect(entries).not.toContain('README.md');
      }
      const skillsParent = join(projRoot, 'skills');
      const skillsSt = await lstat(skillsParent).catch(() => null);
      if (skillsSt?.isDirectory()) {
        for (const vertical of await readdir(skillsParent)) {
          if (vertical.startsWith('.')) continue;
          const vEntries = await readdir(join(skillsParent, vertical));
          expect(vEntries).not.toContain('README.md');
        }
      }
      const scriptsDir = join(projRoot, 'scripts');
      const walkNoSymlink = async (dir: string): Promise<void> => {
        for (const name of await readdir(dir)) {
          const full = join(dir, name);
          const info = await lstat(full);
          expect(info.isSymbolicLink()).toBe(false);
          if (info.isDirectory()) await walkNoSymlink(full);
        }
      };
      await walkNoSymlink(scriptsDir);
    }
  });
});
