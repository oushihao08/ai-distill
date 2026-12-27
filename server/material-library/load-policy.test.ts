/**
 * 文件职责：验证项目级材料加载准入策略（MaterialLoadPolicy）的主项目默认推导、模式联动防死锁与加载硬拦截行为。
 * 验证边界：覆盖豆包高经/医疗区分、Work禁组合、初牛/ALE允许组合、未整理拦截、纯排序豁免及最小页数校验。
 */

import { expect, test } from 'bun:test';
import type { Pool } from 'pg';
import {
  defaultMaterialLoadPolicy,
  resolveEffectiveMaterialLoadPolicy,
  validateMaterialLoadPolicyInput,
} from '../../shared/material-load-policy';
import { loadLibraryPackage, updateLoadedLibraryPackage } from './projects';

const projectId = '11111111-1111-4111-8111-111111111111';
const packageId = '22222222-2222-4222-8222-222222222222';
const redactionId = '33333333-3333-4333-8333-333333333333';
const linkId = '44444444-4444-4444-8444-444444444444';

function mockPool(respond: (sql: string, values: unknown[]) => unknown) {
  const statements: string[] = [];
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      statements.push(sql);
      return respond(sql, values) ?? { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query } as unknown as Pool, statements };
}

test('derives accurate per-project defaults without confusing 豆包高经济价值 and 豆包高经济价值-医疗', () => {
  expect(defaultMaterialLoadPolicy('豆包高经济价值')).toEqual({
    require_prepared: false,
    allow_bundle: false,
    min_estimated_pages: null,
  });
  expect(defaultMaterialLoadPolicy('豆包高经济价值-返修')).toEqual({
    require_prepared: false,
    allow_bundle: false,
    min_estimated_pages: null,
  });
  // 医疗子项目使用原文且不应被前缀误判为高经法律全卷强制整理
  expect(defaultMaterialLoadPolicy('豆包高经济价值-医疗')).toEqual({
    require_prepared: false,
    allow_bundle: false,
    min_estimated_pages: null,
  });
  expect(defaultMaterialLoadPolicy('Work法律全场景')).toEqual({
    require_prepared: false,
    allow_bundle: false,
    min_estimated_pages: null,
  });
  expect(defaultMaterialLoadPolicy('初牛')).toEqual({
    require_prepared: false,
    allow_bundle: true,
    min_estimated_pages: null,
  });
  expect(defaultMaterialLoadPolicy('ALE')).toEqual({
    require_prepared: false,
    allow_bundle: true,
    min_estimated_pages: null,
  });
});

test('derives effective_required_stage from processing_mode without mode-switch deadlocks', () => {
  const chuniuRedacted = resolveEffectiveMaterialLoadPolicy({
    project_key: '初牛',
    processing_mode: 'aliases',
  });
  expect(chuniuRedacted.effective_required_stage).toBe('redacted');
  expect(chuniuRedacted.allow_bundle).toBe(true);

  const chuniuOriginal = resolveEffectiveMaterialLoadPolicy({
    project_key: '初牛',
    processing_mode: 'original',
  });
  expect(chuniuOriginal.effective_required_stage).toBe('extracted');
  expect(chuniuOriginal.allow_bundle).toBe(true);

  const doubao = resolveEffectiveMaterialLoadPolicy({
    project_key: '豆包高经济价值',
    processing_mode: 'aliases',
  });
  expect(doubao.effective_required_stage).toBe('redacted');

  expect(() => validateMaterialLoadPolicyInput({ required_stage: 'extracted' }, 'aliases')).toThrow('脱敏模式');
  expect(() => validateMaterialLoadPolicyInput({ required_stage: 'redacted' }, 'original')).toThrow('原文模式');
  expect(validateMaterialLoadPolicyInput({ required_stage: 'prepared', allow_bundle: true }, 'aliases')).toEqual({
    require_prepared: true,
    allow_bundle: true,
  });
});

test('blocks loading unprepared package into 豆包高经济价值 and allows loading once compatible preparation exists', async () => {
  let hasPrep = false;
  const { pool } = mockPool((sql) => {
    if (sql.includes('FROM ai_distill.library_packages') && sql.includes('FOR UPDATE')) {
      return { rows: [{ id: packageId, deleted_at: null }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.projects') && sql.includes('FOR UPDATE')) {
      return {
        rows: [
          {
            id: projectId,
            name: '豆包高经济价值 - 第八期',
            parent_name: '豆包高经济价值',
            material_load_policy: { require_prepared: true },
            material_backend: 'library_v1',
            deleted_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM ai_distill.project_step_configs')) {
      return { rows: [{ config: { material_processing_mode: 'aliases' } }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_redactions')) {
      return {
        rows: [
          {
            id: redactionId,
            package_id: packageId,
            revision_id: 'revision-1',
            extraction_job_id: 'extract-1',
            usable: 'true',
            redaction_template_workflow: 'codex_plan',
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM ai_distill.library_load_eligibility')) {
      return { rows: [{ estimated_page_count: 25, load_eligible: true }], rowCount: 1 };
    }
    if (sql.includes("to_regclass('ai_distill.library_preparations')")) {
      return { rows: [{ available: true }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_preparations p')) {
      return hasPrep
        ? {
            rows: [
              {
                id: 'prep-1',
                name: '豆包高经济价值 - 第八期',
                parent_name: '豆包高经济价值',
                result: { format: 'material-preparation-v2', package_summary: '全卷摘要', documents: [], combinations: [] },
              },
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM ai_distill.project_library_packages') && sql.includes('removed_at IS NULL')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('max(position)')) return { rows: [{ next_position: 1 }], rowCount: 1 };
    if (sql.startsWith('INSERT INTO ai_distill.project_library_packages')) {
      return {
        rows: [
          {
            id: linkId,
            project_id: projectId,
            package_id: packageId,
            selected_revision_id: 'revision-1',
            selected_redaction_id: redactionId,
            position: 1,
            lock_version: 1,
          },
        ],
        rowCount: 1,
      };
    }
    return undefined;
  });

  await expect(loadLibraryPackage(pool, projectId, packageId, redactionId)).rejects.toThrow('材料整理（prepare）');

  hasPrep = true;
  const loaded = await loadLibraryPackage(pool, projectId, packageId, redactionId);
  expect(loaded).toMatchObject({ id: linkId, selected_redaction_id: redactionId });
});

test('pure position reorder on updateLoadedLibraryPackage is never blocked by tightened preparation policy', async () => {
  const { pool } = mockPool((sql) => {
    if (sql.startsWith('SELECT package_id FROM ai_distill.project_library_packages')) {
      return { rows: [{ package_id: packageId }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_packages') && sql.includes('FOR UPDATE')) {
      return { rows: [{ id: packageId, deleted_at: null }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.projects') && sql.includes('FOR UPDATE')) {
      return {
        rows: [
          {
            id: projectId,
            name: '豆包高经济价值 - 第八期',
            parent_name: '豆包高经济价值',
            material_load_policy: { require_prepared: true },
            material_backend: 'library_v1',
            deleted_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM ai_distill.project_library_packages') && sql.includes('FOR UPDATE')) {
      return {
        rows: [
          {
            id: linkId,
            project_id: projectId,
            package_id: packageId,
            selected_revision_id: 'revision-1',
            selected_redaction_id: redactionId,
            position: 1,
            lock_version: 2,
            removed_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE ai_distill.project_library_packages SET selected_revision_id')) {
      return { rows: [{ id: linkId, position: 3, lock_version: 3 }], rowCount: 1 };
    }
    return undefined;
  });

  const reordered = await updateLoadedLibraryPackage(pool, projectId, linkId, 2, { position: 3 });
  expect(reordered).toMatchObject({ id: linkId, position: 3, lock_version: 3 });
});

test('min_estimated_pages blocks short packages unless allow_short=true is explicitly passed', async () => {
  const { pool } = mockPool((sql) => {
    if (sql.includes('FROM ai_distill.library_load_eligibility')) {
      return { rows: [{ estimated_page_count: 18, load_eligible: true }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_packages') && sql.includes('FOR UPDATE')) {
      return { rows: [{ id: packageId, deleted_at: null }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.projects') && sql.includes('FOR UPDATE')) {
      return {
        rows: [
          {
            id: projectId,
            name: '初牛 - 第一期',
            parent_name: '初牛',
            material_load_policy: { min_estimated_pages: 30 },
            material_backend: 'library_v1',
            deleted_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM ai_distill.project_step_configs')) {
      return { rows: [{ config: { material_processing_mode: 'aliases' } }], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.library_redactions')) {
      return {
        rows: [{ id: redactionId, package_id: packageId, revision_id: 'revision-1', extraction_job_id: 'extract-1', usable: 'true', redaction_template_workflow: 'codex_plan' }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('INSERT INTO ai_distill.project_library_packages')) {
      return {
        rows: [{ id: linkId, project_id: projectId, package_id: packageId, selected_revision_id: 'revision-1', selected_redaction_id: redactionId, position: 1, lock_version: 1 }],
        rowCount: 1,
      };
    }
    return undefined;
  });

  await expect(loadLibraryPackage(pool, projectId, packageId, redactionId)).rejects.toThrow('不少于 30 页');
  const allowed = await loadLibraryPackage(pool, projectId, packageId, redactionId, undefined, undefined, { allow_short: true });
  expect(allowed).toMatchObject({ id: linkId });
});
