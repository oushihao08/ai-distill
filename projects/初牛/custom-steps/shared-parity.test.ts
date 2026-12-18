/**
 * 测试对象：初牛（Chuniu）与 ALE 接入项目笼共用底座后的全阶段一致性验证：
 * - `runChuniuPreAuthoringLock` 支持无整理材料合册 `附件1.docx`、有整理分册 `001-<标题>.docx`、`[input_mode=image_pdf]` 及原件二进制直通；
 * - `executeChuniuVerifyGate` 通过 `runCagedVerifyGateLifecycle` 展开 Harbor 包并签发 `.source-digest.json`，失败时清空 `staged/`；
 * - `triggerInFlightGroupEarlyAbort` 复用共用协调器强杀同伴控制器；
 * - 初牛与 ALE 的 `scripts/archive.ts` 复用 `archive-helper.ts` 完成冻结附件加载、合法 `staged` 绑定与符号链接拦截。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { prepare as prepareAleArchive } from '../../ALE/scripts/archive';
import { prepare as prepareChuniuArchive } from '../scripts/archive';
import { runChuniuPreAuthoringLock } from './pre-authoring-lock';
import { triggerInFlightGroupEarlyAbort } from './rollout-3models';
import { executeChuniuVerifyGate } from './verify-gate';

const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

const tempDirs: string[] = [];
afterEach(async () => {
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe('U4: 初牛与 ALE 共用项目笼四阶段与第 8 步归档底座对齐测试', () => {
  test('runChuniuPreAuthoringLock 同时支持历史合册 附件1.docx 与整理分册 001-<标题>.docx 锁定', async () => {
    const plain = await runChuniuPreAuthoringLock({
      project_key: '初牛',
      project_id: 'p-cn',
      workflow_id: 'wf-plain',
      materials: [{ id: 'm1', sha256: 'a'.repeat(64), text: '工程总承包合同第一条：含税上限 1,200 万元。' }],
    });
    expect((plain.frozen_metadata as any).input_mode).toBe('redacted_docx');
    expect((plain.frozen_metadata as any).locked_data_room_inputs[0].data_room_path).toBe(
      'environment/model_visible_data_room/附件1.docx',
    );

    const split = await runChuniuPreAuthoringLock({
      project_key: '初牛',
      project_id: 'p-cn',
      workflow_id: 'wf-split',
      materials: [
        {
          id: 'm2',
          sha256: 'b'.repeat(64),
          text: '合册备份',
          prepared_documents: [
            { id: 'doc-a', title: '补充协议（一）', text: '双方确认核减现场签证 18.50 万元。' },
            { id: 'doc-b', title: '竣工结算汇总表', text: '审定净额 1,050.00 万元。' },
          ],
        },
      ],
    });
    expect((split.frozen_metadata as any).input_mode).toBe('prepared_docx');
    expect((split.frozen_metadata as any).locked_data_room_inputs.map((x: any) => x.data_room_path)).toEqual([
      'environment/model_visible_data_room/001-补充协议(一).docx',
      'environment/model_visible_data_room/002-竣工结算汇总表.docx',
    ]);
  });

  test('executeChuniuVerifyGate 抛错时自动清理 staged 目录，triggerInFlightGroupEarlyAbort 正常返回计数', async () => {
    const wfDir = await mkdtemp(join(tmpdir(), 'chuniu-verify-lifecycle-'));
    tempDirs.push(wfDir);
    await mkdir(join(wfDir, 'staged', 'tasks', 'OLD'), { recursive: true });
    await writeFile(join(wfDir, 'staged', 'tasks', 'OLD', 'stale.txt'), 'stale');

    await expect(
      executeChuniuVerifyGate({
        project_key: '初牛',
        project_id: 'p-cn',
        workflow_id: '11111111-2222-4333-8444-555555555555',
        step_key: 'chuniu_harbor_verify_gate',
        sub_run_key: 'main',
        source_digest: 'dig-empty',
        project_workflow_dir: wfDir,
        sub_run_dir: join(wfDir, 'run'),
        question_draft: {
          question: '测试空 rubric 拦截',
          answer_approach: '<<<CHUNIU_PACKAGE_JSON\n{"verifier_rubric":{"criteria":[]}}\nCHUNIU_PACKAGE_JSON>>>',
        },
        attachments: [],
      }),
    ).rejects.toThrow(/criteria 为空/);

    // 旧 staged 残余已被干净清除
    expect(existsSync(join(wfDir, 'staged'))).toBe(false);
    expect(triggerInFlightGroupEarlyAbort('wf-nonexistent:dig', '早停验证')).toBe(0);
  });

  test('初牛与 ALE 第 8 步 scripts/archive.ts 共用安全附件加载、staged 绑定及符号链接阻断', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'shared-archive-prep-'));
    tempDirs.push(storageRoot);
    const wfId = '88888888-4444-4444-8444-121212121212';
    const attId = '77777777-4444-4444-8444-343434343434';
    const attText = '冻结脱敏案卷正文';
    const attSha = sha256Hex(Buffer.from(attText, 'utf8'));

    const fakePool = {
      async query(sql: string) {
        if (sql.includes('FROM ai_distill.artifacts ar')) {
          return {
            rows: [{ id: attId, storage_path: null, sha256: attSha, content: attText }],
          };
        }
        return { rows: [] };
      },
    } as unknown as Pool;

    // 1. 初牛 staged 绑定
    const cnTaskDir = join(storageRoot, wfId, 'custom-steps', '初牛', 'staged', 'tasks', 'CN-DEMO-01');
    await mkdir(join(cnTaskDir, 'runs'), { recursive: true });
    await writeFile(
      join(storageRoot, wfId, 'custom-steps', '初牛', 'staged', '.source-digest.json'),
      JSON.stringify({ workflow_id: wfId, source_digest: 'src-v1', task_id: 'CN-DEMO-01' }),
    );
    const cnInput: any = {
      source_digest: 'src-v1',
      question: {
        attachment_ids: [attId],
        answer_approach: '<<<CHUNIU_PACKAGE_JSON\n{"task_meta":{"task_id":"CN-DEMO-01"}}\nCHUNIU_PACKAGE_JSON>>>',
      },
      attachments: [],
    };
    await prepareChuniuArchive(cnInput, {
      pool: fakePool,
      workflowId: wfId,
      storageRoot,
      frozen: { materials: [{ id: attId, sha256: attSha }] } as any,
    });
    expect(cnInput.attachments).toHaveLength(1);
    expect(cnInput.attachments[0].text).toBe(attText);
    expect(cnInput.chuniu_staged).toMatchObject({ task_id: 'CN-DEMO-01', has_runs: true });

    // 2. ALE staged 绑定与符号链接越界拦截
    const aleTaskDir = join(storageRoot, wfId, 'custom-steps', 'ALE', 'staged', 'tasks', 'ALE-DEMO-01');
    await mkdir(join(aleTaskDir, 'evidence'), { recursive: true });
    await writeFile(
      join(storageRoot, wfId, 'custom-steps', 'ALE', 'staged', '.source-digest.json'),
      JSON.stringify({ workflow_id: wfId, source_digest: 'src-v1', task_id: 'ALE-DEMO-01' }),
    );
    const aleInput: any = {
      source_digest: 'src-v1',
      question: {
        attachment_ids: [attId],
        answer_approach: '<<<ALE_PACKAGE_JSON\n{"task_card":{"taskId":"ALE-DEMO-01"}}\nALE_PACKAGE_JSON>>>',
      },
      attachments: [],
    };
    await prepareAleArchive(aleInput, {
      pool: fakePool,
      workflowId: wfId,
      storageRoot,
      frozen: { materials: [{ id: attId, sha256: attSha }] } as any,
    });
    expect(aleInput.ale_staged).toMatchObject({
      task_id: 'ALE-DEMO-01',
      source_digest: 'src-v1',
      has_evidence: true,
    });

    // 植入符号链接后 ALE 归档必须拒绝
    await writeFile(join(storageRoot, 'secret.txt'), 'secret');
    await symlink(join(storageRoot, 'secret.txt'), join(aleTaskDir, 'evidence', 'escape.json'));
    await expect(
      prepareAleArchive(aleInput, {
        pool: fakePool,
        workflowId: wfId,
        storageRoot,
        frozen: { materials: [{ id: attId, sha256: attSha }] } as any,
      }),
    ).rejects.toMatchObject({ reason_code: 'publication_staged_symlink_forbidden' });
  });

  test('chuniu_judge.py 指定 HARBOR_FROZEN_JUDGE_REPORT 哈希失效或缺失时必须非零退出，禁止退回纯确定性评分', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chuniu-judge-hash-'));
    const artDir = join(root, 'artifacts');
    const logDir = join(root, 'logs');
    await mkdir(artDir, { recursive: true });
    await mkdir(logDir, { recursive: true });
    await writeFile(join(artDir, 'result.md'), '# hello\n', 'utf8');
    await writeFile(
      join(logDir, 'scores.json'),
      JSON.stringify({ score_100: 100, normalized_score: 1.0, items: [] }),
      'utf8',
    );
    const badReport = join(root, 'frozen_judge.json');
    await writeFile(
      badReport,
      JSON.stringify({
        artifacts_sha256: '0'.repeat(64),
        judge_score_100: 90,
        criteria_evaluations: [],
      }),
      'utf8',
    );
    const judgePy = join(process.cwd(), 'projects', '初牛', 'scripts', 'chuniu_judge.py');
    const pyBin = Bun.which('python3') || '/usr/bin/python3';
    const errFile = join(root, 'judge.err');
    const res = Bun.spawnSync(
      ['sh', '-c', `"$1" -B "$2" --artifacts-dir "$3" --verifier-log-dir "$4" >"${errFile}.out" 2>"${errFile}"`, '_', pyBin, judgePy, artDir, logDir],
      {
        env: { ...process.env, HARBOR_FROZEN_JUDGE_REPORT: badReport },
      },
    );
    expect(res.exitCode).not.toBe(0);
    const outText = await Bun.file(errFile).text();
    expect(outText).toContain('artifacts_sha256 mismatch');
  });
});
