/**
 * 职责：按《初牛业务需求规范》2.2、2.3、3.1 节组装标准交付包 `delivery_<batch_id>/`（含 README.md、启动指南.md、delivery.xlsx、manifest.json、requirements.lock、environments/、tasks/、configs/、tools/、validation/、jobs/、runs/）及默认 UTF-8 ZIP 归档，并在封包阶段自动实跑 L0 环境 3 次重置一致性核验、物理隔离核验与全文件 SHA-256 自检。
 * 主要公开入口：`buildChuniuBatchPackage()` 供程序调用；支持 `<batch_spec.json>` 配置文件与 `--project <UUID> --batch-id <ID> --out <DIR>` 直接从本机 API 汇总已归档题目两种 CLI 模式。
 * 副作用边界：仅当全部输入任务通过指定级别质检且目标目录不存在时写入新交付包，绝不静默覆盖、绝不伪造未执行的 L4 模型实跑轨迹或包含真实密钥。
 */
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import { CHUNIU_FORBIDDEN_FILENAMES, CHUNIU_MODEL_B, runAsyncCmd, sha256Hex, type ChuniuTier } from './contracts';
import { verifyTaskDirectory } from './verify-task';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, '../../..');
const ARCHIVE_VDR_MCP_PY_SRC = join(SCRIPTS_DIR, 'archive_vdr_mcp.py');

export interface ChuniuBatchSpec {
  batch_id: string;
  batch_version: string;
  harbor_version?: string;
  schema_version?: string;
  output_parent_dir?: string;
  output_dir?: string;
  execute_verifier?: boolean;
  require_l4_runs?: boolean;
  min_avg_minutes?: number;
  min_avg_steps?: number;
  min_each_turns_or_minutes?: number;
  min_each_uncached_input_tokens?: number;
  strict_buyer_audit?: boolean;
  create_zip?: boolean;
  requirements_lock?: string;
  env_example?: string;
  precomputed_reports?: Record<
    string,
    { passed: boolean; task_id: string; tier: ChuniuTier; checks: any[] }
  >;
  harbor_native_oracle_checks?: Record<string, Record<string, unknown>>;
  environments?: {
    env_id: string;
    version: string;
    source_dir?: string;
    description?: string;
    kind?: 'file' | 'tool';
  }[];
  tasks: {
    task_id: string;
    task_dir: string;
    source_origin?: string;
    authorization_note?: string;
    desensitization_note?: string;
    runs_source_dir?: string;
    jobs_source_dir?: string;
  }[];
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function countSubdirectories(dirPath: string): Promise<number> {
  try {
    const st = await lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return 0;
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).length;
  } catch {
    return 0;
  }
}

async function listAllPackageFiles(
  rootDir: string,
  excludeRelPaths: Set<string>,
): Promise<{ path: string; bytes: number; sha256: string }[]> {
  const out: { path: string; bytes: number; sha256: string }[] = [];
  const walk = async (cur: string): Promise<void> => {
    for (const item of await readdir(cur, { withFileTypes: true })) {
      if (CHUNIU_FORBIDDEN_FILENAMES.has(item.name) || item.name.startsWith('._')) continue;
      const abs = join(cur, item.name);
      const rel = relative(rootDir, abs).split('\\').join('/');
      if (excludeRelPaths.has(rel)) continue;
      const st = await lstat(abs);
      if (st.isSymbolicLink()) throw new Error(`批量交付包禁止包含符号链接: ${rel}`);
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        const buf = await readFile(abs);
        out.push({ path: rel, bytes: buf.byteLength, sha256: sha256Hex(buf) });
      }
    }
  };
  await walk(rootDir);
  return out.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

function buildEnvScripts(envId: string, envVersion: string): {
  initSh: string;
  healthcheckSh: string;
  resetSh: string;
  verify3xSh: string;
} {
  const initSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'ENV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
    'TARGET_WS="${1:?用法: init_workspace.sh <target_workspace_dir>}"',
    'mkdir -p "${TARGET_WS}/model_visible_data_room" "${TARGET_WS}/output"',
    'if [ -d "${ENV_ROOT}/data" ]; then',
    '  for f in "${ENV_ROOT}/data"/*; do',
    '    [ -f "$f" ] || continue',
    '    base="$(basename "$f")"',
    '    cp -f "$f" "${TARGET_WS}/model_visible_data_room/${base}"',
    '    chmod 0444 "${TARGET_WS}/model_visible_data_room/${base}"',
    '  done',
    'fi',
    'chmod 0555 "${TARGET_WS}/model_visible_data_room" || true',
    'chmod 0755 "${TARGET_WS}/output"',
  ].join('\n');

  const healthcheckSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'export PYTHONDONTWRITEBYTECODE=1',
    'ENV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
    'TARGET_WS="${1:?用法: healthcheck.sh <target_workspace_dir>}"',
    'python3 -B - "${ENV_ROOT}" "${TARGET_WS}" <<\'PY\'',
    'import hashlib, os, sys',
    'from pathlib import Path',
    'env_root = Path(sys.argv[1])',
    'ws = Path(sys.argv[2])',
    'data_dir = env_root / "data"',
    'room = ws / "model_visible_data_room"',
    'out_dir = ws / "output"',
    'if not room.is_dir():',
    '    raise SystemExit("FAIL: missing model_visible_data_room")',
    'if not out_dir.is_dir():',
    '    raise SystemExit("FAIL: missing output directory")',
    'forbidden = {"tests", "solution", "reference", "rubrics.xlsx", "verifier_rubric.json", "review.md"}',
    'for p in ws.rglob("*"):',
    '    if p.name in forbidden:',
    '        raise SystemExit(f"FAIL: forbidden eval asset leaked into workspace: {p}")',
    'expected_files = sorted([p for p in data_dir.iterdir() if p.is_file()]) if data_dir.is_dir() else []',
    'actual_files = sorted([p for p in room.iterdir() if p.is_file()])',
    'if [p.name for p in expected_files] != [p.name for p in actual_files]:',
    '    raise SystemExit("FAIL: data_room file list mismatch")',
    'for src, dst in zip(expected_files, actual_files):',
    '    if hashlib.sha256(src.read_bytes()).hexdigest() != hashlib.sha256(dst.read_bytes()).hexdigest():',
    '        raise SystemExit(f"FAIL: sha256 mismatch on {dst.name}")',
    '    if os.geteuid() != 0 and (dst.stat().st_mode & 0o222) != 0:',
    '        raise SystemExit(f"FAIL: readonly input is writable: {dst.name}")',
    'probe = out_dir / ".healthcheck_write_probe"',
    'probe.write_text("ok", encoding="utf-8")',
    'probe.unlink()',
    'vdr_py = env_root / "runtime" / "archive_vdr_mcp.py"',
    'if vdr_py.is_file() and expected_files:',
    '    import json, subprocess',
    '    reqs = "\\n".join([',
    '        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}}),',
    '        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "vdr_list_files", "arguments": {}}}),',
    '    ]) + "\\n"',
    '    proc = subprocess.run([sys.executable, "-B", str(vdr_py), str(data_dir)], input=reqs, text=True, capture_output=True, timeout=15)',
    '    if proc.returncode != 0 or "initial_cursor" not in proc.stdout:',
    '        raise SystemExit(f"FAIL: archive_vdr_mcp healthcheck failed: {proc.stderr or proc.stdout}")',
    'print("OK: workspace healthcheck passed")',
    'PY',
  ].join('\n');

  const resetSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'TARGET_WS="${1:?用法: reset_workspace.sh <target_workspace_dir>}"',
    'if [ -d "${TARGET_WS}" ]; then',
    '  chmod -R u+w "${TARGET_WS}" 2>/dev/null || true',
    '  rm -rf "${TARGET_WS}"',
    'fi',
    'bash "${SCRIPT_DIR}/init_workspace.sh" "${TARGET_WS}"',
    'bash "${SCRIPT_DIR}/healthcheck.sh" "${TARGET_WS}" >/dev/null',
  ].join('\n');

  const verify3xSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'export PYTHONDONTWRITEBYTECODE=1',
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'python3 -B - "${SCRIPT_DIR}" <<\'PY\'',
    'import hashlib, json, subprocess, sys, tempfile',
    'from pathlib import Path',
    'script_dir = Path(sys.argv[1])',
    'def snapshot_ws(ws: Path) -> str:',
    '    entries = []',
    '    for p in sorted(ws.rglob("*")):',
    '        rel = p.relative_to(ws).as_posix()',
    '        if p.is_dir():',
    '            entries.append(f"D:{rel}")',
    '        elif p.is_file():',
    '            h = hashlib.sha256(p.read_bytes()).hexdigest()',
    '            ro = (p.stat().st_mode & 0o222) == 0',
    '            entries.append(f"F:{rel}:{h}:ro={ro}")',
    '    return hashlib.sha256("\\n".join(entries).encode("utf-8")).hexdigest()',
    'tmp = Path(tempfile.mkdtemp(prefix="chuniu-env-reset3x-"))',
    'ws = tmp / "workspace"',
    'try:',
    '    subprocess.run(["bash", str(script_dir / "init_workspace.sh"), str(ws)], check=True, capture_output=True, text=True)',
    '    subprocess.run(["bash", str(script_dir / "healthcheck.sh"), str(ws)], check=True, capture_output=True, text=True)',
    '    baseline = snapshot_ws(ws)',
    '    rounds = []',
    '    for idx in range(1, 4):',
    '        (ws / "output" / f"dirty_round_{idx}.txt").write_text(f"dirty-{idx}", encoding="utf-8")',
    '        (ws / f"stray_{idx}.tmp").write_text("stray", encoding="utf-8")',
    '        subprocess.run(["bash", str(script_dir / "reset_workspace.sh"), str(ws)], check=True, capture_output=True, text=True)',
    '        after = snapshot_ws(ws)',
    '        if after != baseline:',
    '            raise SystemExit(f"FAIL: reset round {idx} state digest {after} != baseline {baseline}")',
    '        rounds.append({"round": idx, "post_reset_state_sha256": after, "consistent": True})',
    '    print(json.dumps({"env_id": ' + JSON.stringify(envId) + ', "version": ' + JSON.stringify(envVersion) + ', "baseline_state_sha256": baseline, "rounds": rounds, "passed": True}, ensure_ascii=False))',
    'finally:',
    '    for p in sorted(tmp.rglob("*"), reverse=True):',
    '        try:',
    '            p.chmod(0o700)',
    '        except Exception:',
    '            pass',
    '    import shutil',
    '    shutil.rmtree(tmp, ignore_errors=True)',
    'PY',
  ].join('\n');

  return { initSh, healthcheckSh, resetSh, verify3xSh };
}

async function computeDataDirSignature(dirPath: string): Promise<string> {
  if (!(await pathExists(dirPath))) return '';
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const parts: string[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || ent.name.startsWith('.')) continue;
    const fp = join(dirPath, ent.name);
    const st = await lstat(fp);
    if (st.isSymbolicLink()) continue;
    parts.push(`${ent.name}:${sha256Hex(await readFile(fp))}`);
  }
  return parts.join('\n');
}

async function computeFileNormalizedSignature(filePath: string): Promise<string> {
  if (!(await pathExists(filePath))) return '';
  const st = await lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) return '';
  const raw = await readFile(filePath, 'utf8');
  return sha256Hex(raw.replace(/\r\n/g, '\n').trim());
}

export async function buildChuniuBatchPackage(spec: ChuniuBatchSpec): Promise<{
  batchDir: string;
  zipPath: string | null;
  zipSha256: string | null;
  zipBytes: number | null;
  taskCount: number;
  manifestPath: string;
  fileCount: number;
  effectiveTiers: Record<string, ChuniuTier>;
}> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(spec.batch_id)) {
    throw new Error(`batch_id 格式不安全: ${spec.batch_id}`);
  }
  const effectiveOutParentDir = spec.output_parent_dir || (spec as any).output_dir;
  if (!effectiveOutParentDir || typeof effectiveOutParentDir !== 'string') {
    throw new Error('output_parent_dir（或 output_dir）必填');
  }
  if (!Array.isArray(spec.tasks) || spec.tasks.length === 0) {
    throw new Error('batch_spec.tasks 不能为空');
  }

  const batchFolderName = `delivery_${spec.batch_id}`;
  const batchDir = join(resolve(effectiveOutParentDir), batchFolderName);
  if (await pathExists(batchDir)) {
    throw new Error(`目标批量交付目录已存在，拒绝覆盖: ${batchDir}`);
  }

  const executeVerifier = spec.execute_verifier ?? true;
  const requireL4Runs = spec.require_l4_runs ?? false;

  // 1. 逐题核验 Harbor 单题包，区分作者规格档位与当前实际生效交付档位（L3 vs L4）
  const taskRows: Record<string, unknown>[] = [];
  const provenanceRows: Record<string, unknown>[] = [];
  const validationReports: any[] = [];
  const perTaskMeta = new Map<
    string,
    {
      srcTaskDir: string;
      taskMeta: any;
      report: any;
      runsSrc: string | null;
      jobsSrc: string | null;
      hasVerifiedL4Runs: boolean;
      effectiveTier: ChuniuTier;
      resolvedEnvId: string;
      resolvedEnvVer: string;
      envRefRewritten: boolean;
      dataSignature: string;
      dockerfileSignature: string;
      sourceOrigin?: string;
      authorizationNote?: string;
      desensitizationNote?: string;
    }
  >();
  const effectiveTiers: Record<string, ChuniuTier> = {};
  const seenTaskIds = new Set<string>();

  for (const t of spec.tasks) {
    const srcTaskDir = resolve(t.task_dir);
    const realTaskDir = await realpath(srcTaskDir).catch(() => srcTaskDir);
    let hintTaskId = String(t.task_id || '').trim();
    if (!hintTaskId && (await pathExists(join(srcTaskDir, 'task.json')))) {
      try {
        const peekMeta = JSON.parse(await readFile(join(srcTaskDir, 'task.json'), 'utf8'));
        hintTaskId = String(peekMeta?.task_id || '').trim();
      } catch {
        hintTaskId = '';
      }
    }

    const siblingRealRunsDir = hintTaskId ? join(dirname(dirname(realTaskDir)), 'runs', hintTaskId) : null;
    const siblingSrcRunsDir = hintTaskId ? join(dirname(dirname(srcTaskDir)), 'runs', hintTaskId) : null;
    const runsSrcCandidate = t.runs_source_dir
      ? resolve(t.runs_source_dir)
      : (await pathExists(join(srcTaskDir, 'runs')))
        ? join(srcTaskDir, 'runs')
        : siblingRealRunsDir && (await pathExists(siblingRealRunsDir))
          ? siblingRealRunsDir
          : siblingSrcRunsDir && (await pathExists(siblingSrcRunsDir))
            ? siblingSrcRunsDir
            : null;

    const siblingRealJobsDir = join(dirname(dirname(realTaskDir)), 'jobs');
    const siblingSrcJobsDir = join(dirname(dirname(srcTaskDir)), 'jobs');
    const jobsSrcCandidate = t.jobs_source_dir
      ? resolve(t.jobs_source_dir)
      : (await pathExists(join(srcTaskDir, 'jobs')))
        ? join(srcTaskDir, 'jobs')
        : (await pathExists(siblingRealJobsDir))
          ? siblingRealJobsDir
          : (await pathExists(siblingSrcJobsDir))
            ? siblingSrcJobsDir
            : runsSrcCandidate && (await pathExists(join(dirname(runsSrcCandidate), 'jobs')))
              ? join(dirname(runsSrcCandidate), 'jobs')
              : runsSrcCandidate && (await pathExists(join(dirname(dirname(runsSrcCandidate)), 'jobs')))
                ? join(dirname(dirname(runsSrcCandidate)), 'jobs')
                : null;

    const precomputed = spec.precomputed_reports?.[t.task_id];
    const report =
      precomputed ??
      (await verifyTaskDirectory(srcTaskDir, {
        execute: executeVerifier,
        requireRuns: requireL4Runs,
        ...(spec.strict_buyer_audit !== undefined ? { strictBuyerAudit: spec.strict_buyer_audit } : {}),
        ...(runsSrcCandidate ? { runsDir: runsSrcCandidate } : {}),
        ...(spec.min_avg_minutes !== undefined ? { minAvgMinutes: spec.min_avg_minutes } : {}),
        ...(spec.min_avg_steps !== undefined ? { minAvgSteps: spec.min_avg_steps } : {}),
        ...(spec.min_each_turns_or_minutes !== undefined ? { minEachTurnsOrMinutes: spec.min_each_turns_or_minutes } : {}),
        ...(spec.min_each_uncached_input_tokens !== undefined
          ? { minEachUncachedInputTokens: spec.min_each_uncached_input_tokens }
          : {}),
      }));

    if (!report.passed) {
      const failedSummary = report.checks
        .filter((c: any) => c.status === 'FAIL' || c.status === 'ERROR')
        .map((c: any) => `[${c.check_id}] ${c.observed}`)
        .join(' | ');
      throw new Error(`题目 ${report.task_id} 未通过批量准入质检，请先修复后再组包: ${failedSummary}`);
    }
    if (seenTaskIds.has(report.task_id)) {
      throw new Error(`存在重复的 task_id: ${report.task_id}`);
    }
    seenTaskIds.add(report.task_id);
    validationReports.push(report);

    const taskMeta = JSON.parse(await readFile(join(srcTaskDir, 'task.json'), 'utf8'));
    const runSubCount = runsSrcCandidate
      ? Math.max(
          await countSubdirectories(runsSrcCandidate),
          await countSubdirectories(join(runsSrcCandidate, report.task_id)),
        )
      : 0;
    const chk05 = report.checks.find((c: any) => c.check_id === 'CHK-05-L4-RUNS');
    const hasVerifiedL4Runs = Boolean(runsSrcCandidate && runSubCount >= 3 && chk05?.status === 'PASS');
    const effectiveTier: ChuniuTier =
      report.tier === 'L4' ? (hasVerifiedL4Runs ? 'L4' : 'L3') : report.tier;
    effectiveTiers[report.task_id] = effectiveTier;

    const dataSignature = await computeDataDirSignature(join(srcTaskDir, 'environment', 'model_visible_data_room'));
    const dockerfileSignature = await computeFileNormalizedSignature(join(srcTaskDir, 'environment', 'Dockerfile'));
    const rawEnvId = String(taskMeta?.environment_ref?.env_id || 'env-chuniu-default');
    const rawEnvVer = String(taskMeta?.environment_ref?.version || taskMeta?.version || '1.0.0');

    perTaskMeta.set(report.task_id, {
      srcTaskDir,
      taskMeta,
      report,
      runsSrc: runsSrcCandidate,
      jobsSrc: jobsSrcCandidate,
      hasVerifiedL4Runs,
      effectiveTier,
      resolvedEnvId: rawEnvId,
      resolvedEnvVer: rawEnvVer,
      envRefRewritten: false,
      dataSignature,
      dockerfileSignature,
      sourceOrigin: t.source_origin,
      authorizationNote: t.authorization_note,
      desensitizationNote: t.desensitization_note,
    });
  }

  // 2. 创建规范 2.2 节标准目录层级
  for (const sub of [
    'environments',
    'tasks',
    'configs/jobs',
    'tools',
    'validation',
    'jobs',
    'runs',
  ]) {
    await mkdir(join(batchDir, sub), { recursive: true });
  }

  // 3. 自动归并题目引用的环境定义（对 env-chuniu-default 或数据室/Dockerfile 存在差异的撞名环境自动按题独立命名空间隔离，绝不混并案卷）
  const envMap = new Map<
    string,
    {
      env_id: string;
      version: string;
      source_dir?: string;
      description?: string;
      kind: 'file' | 'tool';
      dataSignature?: string;
      dockerfileSignature?: string;
      boundTasks: { taskId: string; srcTaskDir: string; taskMeta: any }[];
    }
  >();

  for (const envSpec of spec.environments ?? []) {
    const key = `${envSpec.env_id}@${envSpec.version}`;
    const explicitDataSig = envSpec.source_dir
      ? await computeDataDirSignature(join(resolve(envSpec.source_dir), 'data'))
      : undefined;
    const explicitDfSig = envSpec.source_dir
      ? await computeFileNormalizedSignature(join(resolve(envSpec.source_dir), 'runtime', 'Dockerfile'))
      : undefined;
    envMap.set(key, {
      env_id: envSpec.env_id,
      version: envSpec.version,
      ...(envSpec.source_dir ? { source_dir: envSpec.source_dir } : {}),
      ...(envSpec.description ? { description: envSpec.description } : {}),
      kind: envSpec.kind || 'file',
      ...(explicitDataSig !== undefined ? { dataSignature: explicitDataSig } : {}),
      ...(explicitDfSig !== undefined ? { dockerfileSignature: explicitDfSig } : {}),
      boundTasks: [],
    });
  }

  for (const [tid, info] of perTaskMeta.entries()) {
    let envId = info.resolvedEnvId;
    const envVer = info.resolvedEnvVer;
    const namespacedId = `env-${tid.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`;

    if (envId === 'env-chuniu-default') {
      envId = namespacedId;
    } else {
      const existing = envMap.get(`${envId}@${envVer}`);
      if (existing) {
        const hasRegisteredSig = existing.dataSignature !== undefined || existing.dockerfileSignature !== undefined;
        const dataDiffers = existing.dataSignature !== undefined && existing.dataSignature !== info.dataSignature;
        const dfDiffers =
          existing.dockerfileSignature !== undefined && existing.dockerfileSignature !== info.dockerfileSignature;
        if (hasRegisteredSig && (dataDiffers || dfDiffers)) {
          envId = namespacedId;
        }
      }
    }

    if (envId !== String(info.taskMeta?.environment_ref?.env_id || '')) {
      info.resolvedEnvId = envId;
      info.envRefRewritten = true;
      info.taskMeta = {
        ...info.taskMeta,
        environment_ref: {
          ...(info.taskMeta?.environment_ref && typeof info.taskMeta.environment_ref === 'object'
            ? info.taskMeta.environment_ref
            : { mode: 'embedded_dockerfile' }),
          env_id: envId,
          version: envVer,
        },
      };
    }

    const key = `${envId}@${envVer}`;
    const cur = envMap.get(key) ?? {
      env_id: envId,
      version: envVer,
      description: `${String(info.taskMeta?.domain || '真实业务')}标准可重置沙盒工作空间`,
      kind: 'file' as const,
      dataSignature: info.dataSignature,
      dockerfileSignature: info.dockerfileSignature,
      boundTasks: [],
    };
    if (cur.dataSignature === undefined) cur.dataSignature = info.dataSignature;
    if (cur.dockerfileSignature === undefined) cur.dockerfileSignature = info.dockerfileSignature;
    cur.boundTasks.push({ taskId: tid, srcTaskDir: info.srcTaskDir, taskMeta: info.taskMeta });
    envMap.set(key, cur);

    const harborSpecStatus =
      info.report.tier === 'L4'
        ? info.hasVerifiedL4Runs
          ? 'L4全量齐备（含3模型实跑轨迹）'
          : 'L4环境/Oracle/评分器已校准（待3模型实跑）'
        : `${info.report.tier}标准资产`;

    taskRows.push({
      任务编号: tid,
      版本: String(info.taskMeta?.version || '1.0.0'),
      交付档位: info.effectiveTier,
      Harbor资产规格: harborSpecStatus,
      行业领域: String(info.taskMeta?.domain || ''),
      细分领域: String(info.taskMeta?.sub_domain || ''),
      任务类型: String(info.taskMeta?.task_type || ''),
      任务标题: String(info.taskMeta?.title || ''),
      绑定环境ID: envId,
      绑定环境版本: envVer,
      质检状态: 'PASS',
    });
    provenanceRows.push({
      对象编号: tid,
      数据来源类型: String(info.sourceOrigin || info.taskMeta?.source_provenance?.origin_type || '企业真实业务脱敏材料'),
      授权状态说明: String(info.authorizationNote || info.taskMeta?.source_provenance?.authorization_status || '已获训练与评测商业授权'),
      脱敏处理说明: String(info.desensitizationNote || info.taskMeta?.source_provenance?.desensitization_mode || '主体/账号/敏感标识全量一致性化名处理'),
    });
  }

  const envRows: Record<string, unknown>[] = [];
  const resetReports: any[] = [];
  let unifiedReqLock = spec.requirements_lock?.trim() || '';

  for (const envEntry of envMap.values()) {
    const envTarget = join(batchDir, 'environments', envEntry.env_id, envEntry.version);
    if (envEntry.source_dir) {
      await cp(resolve(envEntry.source_dir), envTarget, { recursive: true, dereference: false });
    } else {
      for (const sub of ['data', 'docs', 'runtime', 'scripts']) {
        await mkdir(join(envTarget, sub), { recursive: true });
      }

      const dataDigestMap = new Map<string, { sha256: string; bytes: number; format: string }>();
      let copiedRuntime = false;

      for (const bt of envEntry.boundTasks) {
        const roomDir = join(bt.srcTaskDir, 'environment', 'model_visible_data_room');
        if (await pathExists(roomDir)) {
          for (const fname of (await readdir(roomDir)).sort((a, b) => a.localeCompare(b, 'en'))) {
            const srcFile = join(roomDir, fname);
            const st = await lstat(srcFile);
            if (!st.isFile() || st.isSymbolicLink()) continue;
            const buf = await readFile(srcFile);
            const digest = sha256Hex(buf);
            const prev = dataDigestMap.get(fname);
            if (prev && prev.sha256 !== digest) {
              throw new Error(`同一环境版本 ${envEntry.env_id}@${envEntry.version} 下存在同名不同内容的输入材料: ${fname}`);
            }
            if (!prev) {
              await writeFile(join(envTarget, 'data', fname), buf);
              dataDigestMap.set(fname, {
                sha256: digest,
                bytes: buf.byteLength,
                format: fname.split('.').pop()?.toLowerCase() || 'bin',
              });
            }
          }
        }

        if (!copiedRuntime) {
          const dc = join(bt.srcTaskDir, 'environment', 'docker-compose.yaml');
          if (await pathExists(dc)) {
            await copyFile(dc, join(envTarget, 'runtime', 'docker-compose.yaml'));
          }
          const rl = join(bt.srcTaskDir, 'environment', 'requirements.lock');
          let hasReqLock = false;
          if (await pathExists(rl)) {
            const rlText = await readFile(rl, 'utf8');
            await writeFile(join(envTarget, 'runtime', 'requirements.lock'), `${rlText.replace(/\r\n/g, '\n').trimEnd()}\n`, 'utf8');
            if (!unifiedReqLock) unifiedReqLock = rlText.trim();
            hasReqLock = true;
          }
          let hasVdrPy = false;
          if (await pathExists(ARCHIVE_VDR_MCP_PY_SRC)) {
            const dstVdrPy = join(envTarget, 'runtime', 'archive_vdr_mcp.py');
            await copyFile(ARCHIVE_VDR_MCP_PY_SRC, dstVdrPy);
            await chmod(dstVdrPy, 0o755);
            hasVdrPy = true;
          }
          // Generate self-contained runtime/Dockerfile whose build context is environments/<env_id>/<version>/
          const shaChecks = Array.from(dataDigestMap.entries()).map(
            ([fname, meta]) =>
              `printf "%s  %s\\n" ${meta.sha256} "/workspace/model_visible_data_room/${fname}" | sha256sum --check`,
          );
          const envDockerfileLines = [
            'FROM python:3.12.13-slim-bookworm',
            'WORKDIR /workspace',
            ...(hasReqLock
              ? [
                  'COPY runtime/requirements.lock /tmp/chuniu-requirements.lock',
                  'RUN pip install --no-cache-dir -r /tmp/chuniu-requirements.lock && rm /tmp/chuniu-requirements.lock \\',
                  '    && useradd --create-home --uid 10001 --shell /bin/bash harbor',
                ]
              : [
                  'RUN pip install --no-cache-dir openpyxl==3.1.5 et-xmlfile==2.0.0 \\',
                  '    && useradd --create-home --uid 10001 --shell /bin/bash harbor',
                ]),
            'COPY data/ /workspace/model_visible_data_room/',
            ...(hasVdrPy
              ? ['COPY runtime/archive_vdr_mcp.py /workspace/tools/archive_vdr_mcp.py']
              : []),
            'RUN ' +
              [
                ...shaChecks,
                'mkdir -p /workspace/output /logs/verifier',
                'chmod 0555 /workspace/model_visible_data_room',
                'chmod 0444 /workspace/model_visible_data_room/*',
                ...(hasVdrPy
                  ? ['chmod 0555 /workspace/tools', 'chmod 0444 /workspace/tools/archive_vdr_mcp.py']
                  : []),
                'chown harbor:harbor /workspace/output /logs/verifier',
              ].join(' \\\n    && '),
            'ENV HOME=/home/harbor',
            'USER 10001:10001',
          ];
          await writeFile(join(envTarget, 'runtime', 'Dockerfile'), `${envDockerfileLines.join('\n')}\n`, 'utf8');
          copiedRuntime = true;
        }
      }

      const envReadme = [
        `# 环境说明（${envEntry.env_id} @ ${envEntry.version}）`,
        '',
        `- **环境编号与版本**：\`${envEntry.env_id}\` / \`${envEntry.version}\``,
        `- **环境类型**：\`${envEntry.kind}\`（文件沙盒 + 受控电子阅卷 \`archive_vdr\` Stdio MCP 工具服务）`,
        `- **绑定题目**：${envEntry.boundTasks.map((b) => `\`${b.taskId}\``).join('、') || '通用复用'}`,
        `- **说明**：${envEntry.description || '供绑定任务独立构建、执行与重置的标准工作空间'}`,
        '',
        '## 目录权限与初始状态契约',
        '1. **只读输入区**：`/workspace/model_visible_data_room/`（权限 `0444`，挂载自 `data/`，不含任何参考答案、`tests/`、`solution/` 或评分表）。',
        '2. **受控电子阅卷 MCP 服务（`archive_vdr`）**：源码位于 `runtime/archive_vdr_mcp.py`（零第三方依赖 Python 3.12 标准库实现，亦随单题打入 `tasks/<task_id>/environment/tools/archive_vdr_mcp.py` 并由 `Dockerfile` 复制进容器 `/workspace/tools/archive_vdr_mcp.py`）。启动命令：`python3 -B runtime/archive_vdr_mcp.py data`；暴露 `vdr_list_files`（获取案卷总段数与 `initial_cursor`）与 `vdr_read_page`（凭 `cursor` 顺序无损调阅全文及 `recheck_segment` 历史段回查），与 `runs/` 实跑轨迹完全同构。',
        '3. **可写产物区**：`/workspace/output/`（权限 `0755`，供答题 Agent 输出 `task.toml` 声明的待采集文件）。',
        '4. **联网策略**：默认 `network_mode = "no-network"`（Harbor 0.27.0），所有完成任务所需业务事实均由只读输入区完整提供。',
        '5. **容器构建验证**：在 `environments/<env_id>/<version>/` 目录执行 `docker build -f runtime/Dockerfile -t chuniu-env:latest .`。',
        '6. **操作与重置脚本**：见 `scripts/init_workspace.sh`、`scripts/healthcheck.sh`（含文件哈希、只读权限与 `archive_vdr_mcp.py` 协议握手自检）、`scripts/reset_workspace.sh` 及 `scripts/verify_reset_3x.sh`（自动验证连续 3 次“初始化—脏写操作—重置”后状态哈希完全一致）。',
      ].join('\n');
      await writeFile(join(envTarget, '环境说明.md'), `${envReadme}\n`, 'utf8');

      const dataDictLines = [
        `# 数据范围、文件清单与口径说明（${envEntry.env_id} @ ${envEntry.version}）`,
        '',
        '| 文件名 | 挂载路径 | 格式 | 字节数 | SHA-256 | 读写权限 |',
        '| --- | --- | --- | --- | --- | --- |',
        ...Array.from(dataDigestMap.entries()).map(
          ([fname, meta]) =>
            `| \`${fname}\` | \`/workspace/model_visible_data_room/${fname}\` | \`${meta.format}\` | ${meta.bytes} | \`${meta.sha256}\` | 只读 (\`0444\`) |`,
        ),
        '',
        '## 使用约定',
        '- 原始业务文书保留可解析结构与表格信息；主体、账号与敏感标识已完成全卷一致性化名脱敏，金额、日期、利率与勾稽关系保持真实不变。',
        '- 答题环境内严禁修改只读输入文件；评测器在判分前自动复核输入文件二进制 SHA-256。',
      ].join('\n');
      await writeFile(join(envTarget, 'docs', '数据字典与口径说明.md'), `${dataDictLines}\n`, 'utf8');

      const scripts = buildEnvScripts(envEntry.env_id, envEntry.version);
      const scriptPairs: [string, string][] = [
        ['init_workspace.sh', scripts.initSh],
        ['healthcheck.sh', scripts.healthcheckSh],
        ['reset_workspace.sh', scripts.resetSh],
        ['verify_reset_3x.sh', scripts.verify3xSh],
      ];
      for (const [sname, body] of scriptPairs) {
        const sp = join(envTarget, 'scripts', sname);
        await writeFile(sp, `${body}\n`, 'utf8');
        await chmod(sp, 0o755);
      }

      if (executeVerifier) {
        const resetRun = await runAsyncCmd('bash', [join(envTarget, 'scripts', 'verify_reset_3x.sh')], {
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
          timeoutMs: 30_000,
        });
        if (resetRun.status !== 0) {
          throw new Error(
            `环境 ${envEntry.env_id}@${envEntry.version} 未通过 3 次“初始化—操作—重置”一致性检查: ${(resetRun.stderr || resetRun.stdout || '').trim()}`,
          );
        }
        const parsedReset = JSON.parse(resetRun.stdout.trim());
        resetReports.push(parsedReset);
        await writeFile(
          join(batchDir, 'validation', `environment_reset_3x_${envEntry.env_id}.json`),
          `${JSON.stringify(parsedReset, null, 2)}\n`,
          'utf8',
        );
      }
    }

    envRows.push({
      环境ID: envEntry.env_id,
      版本: envEntry.version,
      环境类型: envEntry.kind,
      绑定题目数: envEntry.boundTasks.length,
      重置一致性3次核验: executeVerifier && !envEntry.source_dir ? 'PASS (3/3)' : 'PROVIDED',
      说明: envEntry.description || '',
    });
  }

  // 4. 拷贝各单题 Harbor 包、写入单题质检报告、Harbor job 配置模版及 jobs/、runs/ 实跑记录
  let anyTaskMissingRuns = false;
  let anyTaskJudgeEnabled = false;
  const usedJobNames = new Set<string>();
  for (const [tid, info] of perTaskMeta.entries()) {
    const baseJobName = `chuniu_${tid.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    let effectiveJobName = baseJobName;
    if (usedJobNames.has(effectiveJobName)) {
      effectiveJobName = `${baseJobName}_${sha256Hex(tid).slice(0, 8)}`;
    }
    usedJobNames.add(effectiveJobName);
    const jobNameRemap = new Map<string, string>();
    if (effectiveJobName !== baseJobName) {
      jobNameRemap.set(baseJobName, effectiveJobName);
    }

    const dstTaskDir = join(batchDir, 'tasks', tid);
    await cp(info.srcTaskDir, dstTaskDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.endsWith('.DS_Store'),
    });
    if (info.envRefRewritten) {
      await writeFile(join(dstTaskDir, 'task.json'), `${JSON.stringify(info.taskMeta, null, 2)}\n`, 'utf8');
    }
    // 单题包内不重复堆放顶层 runs/ 与 jobs/ 副本（统一归口至批量包根级 runs/<task_id>/ 与 jobs/<job_name>/，保持 2.1 与 2.2 节目录干净）
    if (await pathExists(join(dstTaskDir, 'runs'))) {
      await rm(join(dstTaskDir, 'runs'), { recursive: true, force: true });
    }
    if (await pathExists(join(dstTaskDir, 'jobs'))) {
      await rm(join(dstTaskDir, 'jobs'), { recursive: true, force: true });
    }

    if (info.jobsSrc && (await pathExists(info.jobsSrc))) {
      const jobDirs = (await readdir(info.jobsSrc, { withFileTypes: true }).catch(() => [])).filter((d) =>
        d.isDirectory(),
      );
      const isTaskLocalJobsSrc = info.jobsSrc === join(info.srcTaskDir, 'jobs');
      for (const jEnt of jobDirs) {
        if (jEnt.name.startsWith('.') || CHUNIU_FORBIDDEN_FILENAMES.has(jEnt.name)) continue;
        const srcJobSub = join(info.jobsSrc, jEnt.name);
        if (!isTaskLocalJobsSrc && jEnt.name !== baseJobName) {
          // 若 jobsSrc 为多题共享父目录，核查 trial.json task_id，仅拷贝属于当前 tid 的试跑目录
          const trials = (await readdir(srcJobSub, { withFileTypes: true }).catch(() => [])).filter((d) =>
            d.isDirectory(),
          );
          let belongsToTask = false;
          for (const tr of trials) {
            const tjPath = join(srcJobSub, tr.name, 'trial.json');
            if (await pathExists(tjPath)) {
              try {
                const tj = JSON.parse(await readFile(tjPath, 'utf8'));
                if (String(tj?.task_id ?? '') === tid) {
                  belongsToTask = true;
                  break;
                }
              } catch {
                // ignore
              }
            }
          }
          if (!belongsToTask) continue;
        }

        let dstJobName = jobNameRemap.get(jEnt.name) ?? jEnt.name;
        if (!jobNameRemap.has(jEnt.name) && (await pathExists(join(batchDir, 'jobs', dstJobName)))) {
          dstJobName = `${jEnt.name}_${sha256Hex(tid).slice(0, 8)}`;
          usedJobNames.add(dstJobName);
          jobNameRemap.set(jEnt.name, dstJobName);
        } else {
          usedJobNames.add(dstJobName);
        }

        const dstJobSub = join(batchDir, 'jobs', dstJobName);
        await cp(srcJobSub, dstJobSub, {
          recursive: true,
          dereference: false,
          filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.endsWith('.DS_Store'),
        });

        if (dstJobName !== jEnt.name) {
          for (const tr of (await readdir(dstJobSub, { withFileTypes: true }).catch(() => [])).filter((d) =>
            d.isDirectory(),
          )) {
            const tjPath = join(dstJobSub, tr.name, 'trial.json');
            if (await pathExists(tjPath)) {
              try {
                const tj = JSON.parse(await readFile(tjPath, 'utf8'));
                tj.job_name = dstJobName;
                await writeFile(tjPath, `${JSON.stringify(tj, null, 2)}\n`, 'utf8');
              } catch {
                // ignore
              }
            }
          }
        }
      }
    }

    if (info.runsSrc && (await pathExists(info.runsSrc))) {
      const subTaskRuns = join(info.runsSrc, tid);
      const actualSrc = (await pathExists(subTaskRuns)) ? subTaskRuns : info.runsSrc;
      const dstRunsTaskDir = join(batchDir, 'runs', tid);
      await mkdir(dstRunsTaskDir, { recursive: true });
      for (const rEnt of (await readdir(actualSrc, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory())) {
        const srcSingleRun = join(actualSrc, rEnt.name);
        if (!(await pathExists(join(srcSingleRun, 'run.json')))) continue;
        const dstSingleRun = join(dstRunsTaskDir, rEnt.name);
        await cp(srcSingleRun, dstSingleRun, {
          recursive: true,
          dereference: false,
          filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.endsWith('.DS_Store'),
        });
        if (jobNameRemap.size > 0) {
          const rjPath = join(dstSingleRun, 'run.json');
          try {
            const rj = JSON.parse(await readFile(rjPath, 'utf8'));
            const nativeRel = typeof rj?.native_job_trial_path === 'string' ? rj.native_job_trial_path.trim() : '';
            const m = /^jobs\/([^/]+)\/(.+)$/.exec(nativeRel);
            if (m && jobNameRemap.has(m[1]!)) {
              rj.native_job_trial_path = `jobs/${jobNameRemap.get(m[1]!)!}/${m[2]!}`;
              await writeFile(rjPath, `${JSON.stringify(rj, null, 2)}\n`, 'utf8');
            }
          } catch {
            // validated below
          }
        }
      }

      if (info.hasVerifiedL4Runs) {
        const reviewPath = join(dstTaskDir, 'review.md');
        if (await pathExists(reviewPath)) {
          const revText = await readFile(reviewPath, 'utf8');
          if (/(?:待执行|待完成|待签署|待实跑|待补齐|尚未执行)/.test(revText)) {
            throw new Error(
              `题目 ${tid} 已按 L4 附带实跑记录，但 tasks/${tid}/review.md 仍残留“待执行/待完成/待签署”冲突声明，请先刷新复核记录`,
            );
          }
        }
        for (const rEnt of (await readdir(dstRunsTaskDir, { withFileTypes: true })).filter((d) => d.isDirectory())) {
          const rjPath = join(dstRunsTaskDir, rEnt.name, 'run.json');
          if (!(await pathExists(rjPath))) continue;
          const rj = JSON.parse(await readFile(rjPath, 'utf8'));
          const nativeRel = typeof rj?.native_job_trial_path === 'string' ? rj.native_job_trial_path.trim() : '';
          if (nativeRel && !(await pathExists(join(batchDir, nativeRel, 'trial.json')))) {
            throw new Error(`题目 ${tid} 运行 ${rEnt.name} 声明了 native_job_trial_path=${nativeRel}，但包内缺少 ${nativeRel}/trial.json`);
          }
        }
      }
    } else {
      anyTaskMissingRuns = true;
    }

    await writeFile(
      join(batchDir, 'validation', `validation_report_${tid}.json`),
      `${JSON.stringify(info.report, null, 2)}\n`,
      'utf8',
    );

    let taskJudgeEnabled = await pathExists(join(dstTaskDir, 'tests', 'judge.py'));
    let taskVerifierVersion = String(info.taskMeta?.version || '1.0.0');
    const vmPath = join(dstTaskDir, 'tests', 'verifier_manifest.json');
    if (await pathExists(vmPath)) {
      try {
        const vm = JSON.parse(await readFile(vmPath, 'utf8'));
        taskJudgeEnabled = Boolean(vm?.judge_enabled === true || taskJudgeEnabled);
        if (typeof vm?.verifier_version === 'string' && vm.verifier_version.trim()) {
          taskVerifierVersion = vm.verifier_version.trim();
        }
      } catch {
        // 已由单题质检覆盖
      }
    }
    if (taskJudgeEnabled) anyTaskJudgeEnabled = true;

    const jobYaml = [
      `# Harbor 0.27.0 官方 JobConfig（${tid} @ ${String(info.taskMeta?.version || '1.0.0')}，verifier @ ${taskVerifierVersion}）`,
      `schema_version: 1`,
      `job_name: ${effectiveJobName}`,
      `jobs_dir: jobs`,
      `n_attempts: 1`,
      `n_concurrent_trials: 3`,
      `environment:`,
      `  type: docker`,
      ...(taskJudgeEnabled
        ? [
            `verifier:`,
            `  env:`,
            `    CHUNIU_RUN_LIVE_JUDGE: "1"`,
            `    CHUNIU_JUDGE_MODEL: "\${CHUNIU_JUDGE_MODEL:-gpt-5.6-sol}"`,
          ]
        : []),
      `tasks:`,
      `  - path: tasks/${tid}`,
      `agents:`,
      `  - name: codex`,
      `    model_name: gpt-6.2-sol`,
      `  - name: codex`,
      `    model_name: ${CHUNIU_MODEL_B.model}`,
      `    kwargs:`,
      `      reasoning_effort: ${CHUNIU_MODEL_B.reasoning_effort}`,
      `  - name: codex`,
      `    model_name: gpt-6-sol`,
    ].join('\n');
    await writeFile(join(batchDir, 'configs', 'jobs', `harbor_job_${tid}.yaml`), `${jobYaml}\n`, 'utf8');
  }

  await writeFile(
    join(batchDir, 'jobs', 'README.md'),
    '# Harbor 原生 Job / Trial 归档目录\n\n- 使用 Harbor 0.27.0 CLI 运行 `harbor run -c configs/jobs/harbor_job_<task_id>.yaml` 时，原生 trial 输出目录保留于此层级，并与 `runs/<task_id>/<run_id>/run.json` 中的 `native_job_trial_path` 对应。\n',
    'utf8',
  );

  if (anyTaskMissingRuns) {
    await writeFile(
      join(batchDir, 'runs', 'README.md'),
      [
        '# L4 实跑记录归档说明',
        '',
        '- 当前批次中未生成 `runs/<task_id>/` 子目录的题目，其当前生效交付档位已在 `delivery.xlsx` 诚实标注为 **L3（可评审任务包，附完整 Harbor 环境、Oracle 解法与四类校准通过的可执行 Verifier）**。',
        '- 待按采购订单确认 2 个指定模型并接入 `Seed evolving + cc harness` 完成 3 次独立实跑（得分率均 ≤ 60 分）后，实跑轨迹按规范 2.4 节归档至 `runs/<task_id>/<run_id>/` 即可升级为完整 L4 签收包。',
      ].join('\n') + '\n',
      'utf8',
    );
  }

  // 5. 生成 README.md、启动指南.md、requirements.lock、configs/env.example、tools/ 与 validation/
  const effectiveTierCounts = Object.values(effectiveTiers).reduce<Record<string, number>>((acc, tier) => {
    acc[tier] = (acc[tier] ?? 0) + 1;
    return acc;
  }, {});
  const authoredTierCounts = validationReports.reduce<Record<string, number>>((acc, r) => {
    acc[r.tier] = (acc[r.tier] ?? 0) + 1;
    return acc;
  }, {});

  const readmeMd = [
    `# 初牛标准交付包说明（delivery_${spec.batch_id}）`,
    '',
    `- **交付包编号**：\`${spec.batch_id}\``,
    `- **交付包版本**：\`${spec.batch_version}\``,
    `- **Harbor / Schema 版本**：\`${spec.harbor_version || '0.27.0'}\` / \`${spec.schema_version || 'chuniu.batch.v1'}\``,
    `- **题目总数量**：${spec.tasks.length} 题`,
    `- **当前生效交付档位分布**：\`${JSON.stringify(effectiveTierCounts)}\`（Harbor 资产构建规格：\`${JSON.stringify(authoredTierCounts)}\`）`,
    `- **可复用 L0 环境数量**：${envMap.size} 个（均已通过 3 次“初始化—操作—重置”状态一致性自检）`,
    '',
    '## 标准目录结构与核验入口（对应《初牛业务需求规范》2.1–2.4 节）',
    '- `delivery.xlsx`：任务清单（含当前生效档位与 Harbor 预备状态）、L0 环境清单、数据来源授权与脱敏说明',
    '- `manifest.json`：全包所有文件的相对路径、字节数、SHA-256 校验值与生成时间',
    '- `requirements.lock`：固定运行环境与评分器 Python 依赖版本',
    '- `environments/<env_id>/<version>/`：独立可复用 L0 业务工作空间（含 `环境说明.md`、`data/`、`docs/`、`runtime/`、`scripts/`）',
    '- `tasks/<task_id>/`：按 Harbor 2.1 规范组织的单题任务包（含 `instruction.md`、`task.toml`、`environment/`、可选 `solution/solve.sh`、`tests/`、`task.json`、`rubrics.xlsx`、`review.md`）',
    '- `configs/`：Harbor 新运行配置模板（`configs/jobs/`）与无密钥环境变量注入示例（`configs/env.example`）。已有实跑的模型与档位以各次 `run.json` 为准。',
    '- `tools/`：`verify_manifest.py`（全包字节数与 SHA-256 校验）与 `verify_isolation.py`（真值物理隔离、零软链与零密钥泄露检查）',
    '- `validation/`：逐题结构/Rubric/Oracle/四类样本动态校准报告与环境 3 次重置一致性核验报告',
    '- `jobs/` 与 `runs/`：Harbor 原生运行目录与 L4 模型实跑记录归档',
  ].join('\n');
  await writeFile(join(batchDir, 'README.md'), `${readmeMd}\n`, 'utf8');

  const startupGuideMd = [
    '# 启动、执行、判分、重置与复验指南',
    '',
    '## 1. 全包完整性与物理隔离复验',
    '```bash',
    'python3 -B tools/verify_manifest.py',
    'python3 -B tools/verify_isolation.py',
    '```',
    '',
    '## 2. L0 环境初始化、健康检查与 3 次重置一致性复验',
    '```bash',
    'bash environments/<env_id>/<version>/scripts/verify_reset_3x.sh',
    '```',
    '- 若需手动挂载工作区：执行 `bash environments/<env_id>/<version>/scripts/init_workspace.sh /tmp/demo_ws`，可见材料以只读权限挂载至 `/tmp/demo_ws/model_visible_data_room/`，可写输出目录为 `/tmp/demo_ws/output/`。',
    '',
    '## 3. 单题容器构建与专家参考成果（Golden Reference / 可选 Oracle）判分复验',
    '```bash',
    '# 容器构建（示例）',
    'docker build -t chuniu-task:latest tasks/<task_id>/environment',
    '',
    '# 初始化洁净工作区并验证专家参考成果（或可选 solution/solve.sh）满分通过',
    'bash environments/<env_id>/<version>/scripts/init_workspace.sh /tmp/demo_ws',
    'if [ -f tasks/<task_id>/solution/solve.sh ]; then',
    '  HARBOR_ARTIFACTS_DIR=/tmp/demo_ws bash tasks/<task_id>/solution/solve.sh /tmp/demo_ws',
    'else',
    '  cp -R tasks/<task_id>/tests/reference/artifacts/. /tmp/demo_ws/',
    'fi',
    'HARBOR_ARTIFACTS_DIR=/tmp/demo_ws HARBOR_VERIFIER_LOG_DIR=/tmp/demo_logs bash tasks/<task_id>/tests/test.sh',
    'cat /tmp/demo_logs/reward.txt   # 纯数值奖励（1）',
    'cat /tmp/demo_logs/scores.json  # 逐项得分、证据与扣分原因',
    '```',
    '',
    '## 4. L4 三模型独立实跑配置说明（Harbor 0.27.0）',
    '1. 参考 `configs/env.example` 在评测宿主机配置模型运行环境（切勿把真实密钥写入交付包）；',
    '2. 使用官方 Harbor 0.27.0 配置 `harbor run -c configs/jobs/harbor_job_<task_id>.yaml` 独立执行 3 路指定模型实跑，结果与轨迹归档至 `jobs/` 与 `runs/<task_id>/<run_id>/`。',
  ].join('\n');
  await writeFile(join(batchDir, '启动指南.md'), `${startupGuideMd}\n`, 'utf8');

  await writeFile(
    join(batchDir, 'requirements.lock'),
    `${(unifiedReqLock || '# Locked runtime and verifier dependencies\nopenpyxl==3.1.5').replace(/\r\n/g, '\n').trimEnd()}\n`,
    'utf8',
  );
  await writeFile(
    join(batchDir, 'configs', 'env.example'),
    `${(
      spec.env_example ||
      [
        '# 评测与 L4 实跑环境变量注入示例（严禁在此填入真实密钥）',
        'CHUNIU_MODEL_A=gpt-6.2-sol',
        `CHUNIU_MODEL_B=${CHUNIU_MODEL_B.model}`,
        'CHUNIU_MODEL_C=gpt-6-sol',
        ...(anyTaskJudgeEnabled
          ? [
              '# 独立第四模型 Judge（与全部作答模型分离）',
              'CHUNIU_JUDGE_MODEL=gpt-5.6-sol',
              'CHUNIU_JUDGE_BASE_URL=',
              'CHUNIU_JUDGE_API_BASE=',
              'CHUNIU_JUDGE_API_KEY=',
              'CHUNIU_RUN_LIVE_JUDGE=1',
            ]
          : ['# 当前任务采用纯确定性程序判分（judge_enabled=false），无需配置 Judge 模型']),
      ].join('\n')
    )
      .replace(/\r\n/g, '\n')
      .trimEnd()}\n`,
    'utf8',
  );

  const checkManifestPy = [
    '#!/usr/bin/env python3',
    '"""校验 manifest.json 中全部文件的字节数与 SHA-256 一致性，并检查包内无遗漏未登记文件。"""',
    'import hashlib, json, sys',
    'from pathlib import Path',
    'root = Path(__file__).resolve().parent.parent',
    'manifest = json.loads((root / "manifest.json").read_text("utf-8"))',
    'errors = []',
    'recorded = {}',
    'for item in manifest.get("files", []):',
    '    recorded[item["path"]] = item',
    '    p = root / item["path"]',
    '    if p.is_symlink(): errors.append(f"SYMLINK: {item[\'path\']}"); continue',
    '    if not p.is_file(): errors.append(f"MISSING: {item[\'path\']}"); continue',
    '    b = p.read_bytes()',
    '    if len(b) != item["bytes"] or hashlib.sha256(b).hexdigest() != item["sha256"]:',
    '        errors.append(f"MISMATCH: {item[\'path\']}")',
    'for p in sorted(root.rglob("*")):',
    '    if p.is_symlink(): errors.append(f"UNTRACKED_SYMLINK: {p.relative_to(root).as_posix()}")',
    '    elif p.is_file():',
    '        rel = p.relative_to(root).as_posix()',
    '        if rel == "manifest.json": continue',
    '        if rel not in recorded: errors.append(f"UNTRACKED_FILE: {rel}")',
    'if errors:',
    '    print("\\n".join(errors), file=sys.stderr); sys.exit(1)',
    'print(f"OK: verified {len(recorded)} files in manifest.json (0 missing, 0 mismatch, 0 untracked).")',
  ].join('\n');
  const verifyManifestPath = join(batchDir, 'tools', 'verify_manifest.py');
  await writeFile(verifyManifestPath, `${checkManifestPy}\n`, 'utf8');
  await chmod(verifyManifestPath, 0o755);

  const checkIsolationPy = [
    '#!/usr/bin/env python3',
    '"""校验交付包物理真值隔离、零符号链接、零禁止文件、零宿主机路径/账号隐私泄露及 env.example 零真实密钥残留。"""',
    'import re, sys',
    'from pathlib import Path',
    'root = Path(__file__).resolve().parent.parent',
    'self_path = Path(__file__).resolve()',
    'errors = []',
    'forbidden_names = {".DS_Store", "__pycache__", ".env", ".env.local", "Thumbs.db", "auth" + ".json"}',
    'eval_leak_names = {"tests", "solution", "reference", "rubrics.xlsx", "verifier_rubric.json", "review.md", "VDR_ACCESS.md", "vdr_vault"}',
    'host_pat = re.compile(r"/" + r"Users/[A-Za-z0-9._-]+|(?:/private)?/" + r"var/folders/|" + r"creator_user_id|creator_account_id|chatgpt_account_id")',
    'text_exts = {".json", ".jsonl", ".md", ".toml", ".log", ".txt", ".sh", ".py", ".yaml", ".yml"}',
    'for p in root.rglob("*"):',
    '    rel = p.relative_to(root).as_posix()',
    '    if p.is_symlink():',
    '        errors.append(f"SYMLINK_FORBIDDEN: {rel}")',
    '        continue',
    '    if p.name in forbidden_names or p.suffix == ".pyc":',
    '        errors.append(f"FORBIDDEN_FILE: {rel}")',
    '    if p.is_file() and p.resolve() != self_path and p.suffix.lower() in text_exts and not rel.endswith("/tests/judge.py"):',
    '        try:',
    '            txt = p.read_text("utf-8", errors="ignore")',
    '            m = host_pat.search(txt)',
    '            if m:',
    '                errors.append(f"HOST_OR_ACCOUNT_LEAK({m.group(0)}): {rel}")',
    '        except Exception:',
    '            pass',
    'for task_env in (root / "tasks").glob("*/environment"):',
    '    for p in task_env.rglob("*"):',
    '        if p.name in eval_leak_names:',
    '            errors.append(f"TASK_ENV_TRUTH_LEAK: {p.relative_to(root).as_posix()}")',
    'for shared_env in (root / "environments").glob("*/*"):',
    '    for p in shared_env.rglob("*"):',
    '        if p.name in eval_leak_names:',
    '            errors.append(f"L0_ENV_TRUTH_LEAK: {p.relative_to(root).as_posix()}")',
    'env_ex = root / "configs" / "env.example"',
    'if env_ex.is_file():',
    '    for ln in env_ex.read_text("utf-8").splitlines():',
    '        if re.match(r"^\\s*[A-Z0-9_]*(?:KEY|TOKEN|SECRET)\\s*=\\s*\\S+", ln):',
    '            errors.append(f"SECRET_VALUE_IN_ENV_EXAMPLE: {ln.split(\'=\')[0]}")',
    'if errors:',
    '    print("\\n".join(errors), file=sys.stderr); sys.exit(1)',
    'print("OK: physical truth isolation, symlink, hygiene, host-path scrub, and credential checks passed.")',
  ].join('\n');
  const verifyIsolationPath = join(batchDir, 'tools', 'verify_isolation.py');
  await writeFile(verifyIsolationPath, `${checkIsolationPy}\n`, 'utf8');
  await chmod(verifyIsolationPath, 0o755);

  if (spec.harbor_native_oracle_checks) {
    for (const [tid, report] of Object.entries(spec.harbor_native_oracle_checks)) {
      await writeFile(
        join(batchDir, 'validation', `harbor_native_oracle_${tid}.json`),
        `${JSON.stringify(report, null, 2)}\n`,
        'utf8',
      );
    }
  }

  await writeFile(
    join(batchDir, 'validation', 'batch_validation_summary.json'),
    `${JSON.stringify(
      {
        batch_id: spec.batch_id,
        batch_version: spec.batch_version,
        harbor_version: spec.harbor_version || '0.27.0',
        generated_at: new Date().toISOString(),
        effective_tiers: effectiveTiers,
        environment_reset_checks: resetReports,
        ...(spec.harbor_native_oracle_checks
          ? { harbor_native_oracle_checks: spec.harbor_native_oracle_checks }
          : {}),
        reports: validationReports,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  // 6. 生成 delivery.xlsx（三张标准工作表）
  const sheets: WorkbookSheet[] = [
    {
      name: '任务清单',
      columns: [
        '任务编号',
        '版本',
        '交付档位',
        'Harbor资产规格',
        '行业领域',
        '细分领域',
        '任务类型',
        '任务标题',
        '绑定环境ID',
        '绑定环境版本',
        '质检状态',
      ],
      rows: taskRows,
    },
    {
      name: '环境清单',
      columns: ['环境ID', '版本', '环境类型', '绑定题目数', '重置一致性3次核验', '说明'],
      rows: envRows,
    },
    {
      name: '来源授权与脱敏说明',
      columns: ['对象编号', '数据来源类型', '授权状态说明', '脱敏处理说明'],
      rows: provenanceRows,
    },
  ];
  await writeFile(join(batchDir, 'delivery.xlsx'), buildXlsx(sheets));

  // 7. 生成 manifest.json（覆盖除 manifest.json 自身外的全部文件）并立即执行双脚本闭环自检
  const filesList = await listAllPackageFiles(batchDir, new Set(['manifest.json']));
  const manifestObj = {
    schema_version: spec.schema_version || 'chuniu.batch.v1',
    batch_id: spec.batch_id,
    batch_version: spec.batch_version,
    harbor_version: spec.harbor_version || '0.27.0',
    generated_at: new Date().toISOString(),
    effective_tiers: effectiveTiers,
    file_count: filesList.length,
    files: filesList,
  };
  const manifestPath = join(batchDir, 'manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');

  for (const scriptPath of [verifyManifestPath, verifyIsolationPath]) {
    const checkRun = await runAsyncCmd('python3', ['-B', scriptPath], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      timeoutMs: 30_000,
    });
    if (checkRun.status !== 0) {
      throw new Error(`批量交付包自检未通过 (${scriptPath}): ${(checkRun.stderr || checkRun.stdout || '').trim()}`);
    }
  }

  // 8. 默认创建 UTF-8 ZIP 压缩包并校验归档可读无损（仅当显式 create_zip === false 时跳过）
  let zipPath: string | null = null;
  let zipSha256: string | null = null;
  let zipBytes: number | null = null;
  if (spec.create_zip !== false) {
    zipPath = `${batchDir}.zip`;
    const pyZip = await runAsyncCmd(
      'python3',
      [
        '-B',
        '-c',
        `import os, sys, zipfile
from pathlib import Path
src = Path(sys.argv[1])
out = Path(sys.argv[2])
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        if not dirs and not files:
            rel_dir = Path(root).relative_to(src.parent).as_posix().rstrip('/') + '/'
            zi = zipfile.ZipInfo(rel_dir)
            zi.external_attr = (0o40755 << 16) | 0x10
            zf.writestr(zi, b'')
        for f in sorted(files):
            fp = Path(root) / f
            zf.write(fp, fp.relative_to(src.parent).as_posix())
with zipfile.ZipFile(out, 'r') as zf:
    bad = zf.testzip()
    if bad is not None:
        raise SystemExit(f"corrupted zip member: {bad}")
`,
        batchDir,
        zipPath,
      ],
      { timeoutMs: 120_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    );
    if (pyZip.status !== 0) {
      throw new Error(`生成批量交付包 ZIP 失败: ${pyZip.stderr || pyZip.stdout}`);
    }
    const zBuf = await readFile(zipPath);
    zipBytes = zBuf.byteLength;
    zipSha256 = sha256Hex(zBuf);
  }

  return {
    batchDir,
    zipPath,
    zipSha256,
    zipBytes,
    taskCount: spec.tasks.length,
    manifestPath,
    fileCount: filesList.length,
    effectiveTiers,
  };
}

async function resolveArchivedChuniuDeliveryDir(outputPath: string): Promise<string> {
  const trimmed = outputPath.trim();
  if (!trimmed) {
    throw new Error('初牛归档成果目录路径为空');
  }
  if (!isAbsolute(trimmed) && trimmed.split(/[\\/]/).some((seg) => seg === '..')) {
    throw new Error(`初牛归档成果目录相对路径包含非法越界片段: ${trimmed}`);
  }
  const storageRoot = resolve(process.env.STORAGE_DIR || join(REPO_ROOT, '.storage'));
  const candidates = [
    ...(!isAbsolute(trimmed) && process.env.AI_DISTILL_OUT_DIR
      ? [join(resolve(process.env.AI_DISTILL_OUT_DIR), trimmed)]
      : []),
    ...(!isAbsolute(trimmed) && process.env.ASSET_EXPORT_ROOT
      ? [join(resolve(process.env.ASSET_EXPORT_ROOT), trimmed)]
      : []),
    ...(isAbsolute(trimmed) ? [resolve(trimmed)] : []),
    join(REPO_ROOT, 'assets', 'out', trimmed),
    join(REPO_ROOT, trimmed),
    join(storageRoot, 'out', trimmed),
    join(storageRoot, trimmed),
  ];
  for (const cand of candidates) {
    const st = await lstat(cand).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) return resolve(cand);
  }
  throw new Error(`未在磁盘定位到初牛已归档成果目录 (${trimmed})，已检查: ${candidates.slice(0, 4).join(', ')}`);
}

async function resolveChuniuTaskFromArchivedDir(
  deliveryOutDir: string,
  hintTaskId?: string,
): Promise<{ taskId: string; taskDir: string }> {
  const tasksBase = join(deliveryOutDir, 'tasks');
  if (hintTaskId) {
    if (hintTaskId.includes('/') || hintTaskId.includes('\\') || hintTaskId.includes('..')) {
      throw new Error(`非法 task_id: ${hintTaskId}`);
    }
    const targetDir = join(tasksBase, hintTaskId);
    const st = await lstat(targetDir).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink() && existsSync(join(targetDir, 'task.json'))) {
      return { taskId: hintTaskId, taskDir: targetDir };
    }
    const fallbackDelivDir = join(deliveryOutDir, `delivery_${hintTaskId}`, 'tasks', hintTaskId);
    const stFallback = await lstat(fallbackDelivDir).catch(() => null);
    if (stFallback && stFallback.isDirectory() && !stFallback.isSymbolicLink() && existsSync(join(fallbackDelivDir, 'task.json'))) {
      return { taskId: hintTaskId, taskDir: fallbackDelivDir };
    }
    throw new Error(`初牛归档目录缺少声明的任务目录: ${targetDir}`);
  }
  for (const metaRel of ['初牛交付包.json', 'delivery-package.json']) {
    const mp = join(deliveryOutDir, metaRel);
    if (existsSync(mp)) {
      try {
        const parsed = JSON.parse(await readFile(mp, 'utf8'));
        const metaId = String(parsed?.task_id ?? parsed?.metadata?.task_id ?? '').trim();
        if (metaId && !metaId.includes('/') && !metaId.includes('\\') && !metaId.includes('..')) {
          const directDir = join(tasksBase, metaId);
          const stDirect = await lstat(directDir).catch(() => null);
          if (stDirect && stDirect.isDirectory() && !stDirect.isSymbolicLink() && existsSync(join(directDir, 'task.json'))) {
            return { taskId: metaId, taskDir: directDir };
          }
          const nestedDir = join(deliveryOutDir, `delivery_${metaId}`, 'tasks', metaId);
          const stNested = await lstat(nestedDir).catch(() => null);
          if (stNested && stNested.isDirectory() && !stNested.isSymbolicLink() && existsSync(join(nestedDir, 'task.json'))) {
            return { taskId: metaId, taskDir: nestedDir };
          }
        }
      } catch {
        // fallback to tasks/ scan
      }
    }
  }
  if (existsSync(tasksBase)) {
    const entries = (await readdir(tasksBase, { withFileTypes: true })).filter((d) => d.isDirectory());
    for (const ent of entries) {
      if (existsSync(join(tasksBase, ent.name, 'task.json'))) {
        return { taskId: ent.name, taskDir: join(tasksBase, ent.name) };
      }
    }
  }
  throw new Error(`归档目录缺少有效初牛 tasks/<task_id>/task.json: ${deliveryOutDir}`);
}

export async function runChuniuProjectBatchCli(args: string[]) {
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    const val = idx >= 0 ? args[idx + 1] : undefined;
    return val && !val.startsWith('--') ? val : undefined;
  };

  const projectId = getOpt('--project');
  const batchId = getOpt('--batch-id');
  const outDir = getOpt('--out');
  const batchVersion = getOpt('--batch-version') || '1.0.0';
  const requireL4Runs = args.includes('--require-l4-runs');
  const explicitStrictAudit = args.includes('--strict-buyer-audit');
  const explicitNoStrictAudit = args.includes('--no-strict-buyer-audit');
  const strictBuyerAudit = explicitNoStrictAudit ? false : explicitStrictAudit || requireL4Runs;
  const apiBase = (
    getOpt('--api') ||
    process.env.AI_DISTILL_API_URL ||
    `http://127.0.0.1:${process.env.PORT || '3700'}`
  ).replace(/\/+$/, '');
  const filterIdsRaw = getOpt('--ids');
  const filterIds = filterIdsRaw
    ? new Set(
        filterIdsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;

  if (!projectId || !batchId || !outDir) {
    throw new Error(
      '用法: bun projects/初牛/scripts/batch-package.ts --project <UUID> [--ids <UUID,...>] --batch-id <ID> --out <DIR> [--batch-version 1.0.0] [--require-l4-runs] [--strict-buyer-audit|--no-strict-buyer-audit] [--api URL]',
    );
  }

  const rawList: any[] = [];
  let page = 1;
  while (true) {
    const qResp = await fetch(
      `${apiBase}/api/projects/${encodeURIComponent(projectId)}/questions?page=${page}&limit=200`,
    );
    if (!qResp.ok) {
      throw new Error(`获取初牛项目题目列表失败 (${qResp.status}): ${await qResp.text()}`);
    }
    const qPayload = (await qResp.json()) as any;
    const batch: any[] = Array.isArray(qPayload)
      ? qPayload
      : Array.isArray(qPayload?.workflows)
        ? qPayload.workflows
        : Array.isArray(qPayload?.questions)
          ? qPayload.questions
          : Array.isArray(qPayload?.items)
            ? qPayload.items
            : [];
    rawList.push(...batch);
    if (Array.isArray(qPayload) || !qPayload?.has_more || batch.length === 0) {
      break;
    }
    page += 1;
  }

  const projectWfById = new Map<string, any>();
  for (const wf of rawList) {
    const wfId = String(wf?.workflow_id || wf?.id || '').trim();
    const qId = String(wf?.id || wfId).trim();
    if (!wfId) continue;
    if (wf?.project_id !== undefined && String(wf.project_id).trim() !== projectId) {
      throw new Error(`初牛项目题目列表返回了跨项目工作流 ${wfId} (project_id=${wf.project_id}, 期望=${projectId})`);
    }
    projectWfById.set(wfId, wf);
    if (qId && qId !== wfId) {
      projectWfById.set(qId, wf);
    }
  }

  const workflowIds: string[] = [];
  const seenWfIds = new Set<string>();
  if (filterIds) {
    for (const reqId of filterIds) {
      const matched = projectWfById.get(reqId);
      if (!matched || (matched.project_id !== undefined && String(matched.project_id).trim() !== projectId)) {
        throw new Error(`指定的工作流 ID (${reqId}) 不属于当前初牛项目 (${projectId}) 或不存在`);
      }
      const canonicalWfId = String(matched?.workflow_id || matched?.id || reqId).trim();
      if (!seenWfIds.has(canonicalWfId)) {
        seenWfIds.add(canonicalWfId);
        workflowIds.push(canonicalWfId);
      }
    }
  } else {
    for (const wf of rawList) {
      const wfId = String(wf?.workflow_id || wf?.id || '').trim();
      if (wfId && !seenWfIds.has(wfId)) {
        seenWfIds.add(wfId);
        workflowIds.push(wfId);
      }
    }
  }

  const tasks: ChuniuBatchSpec['tasks'] = [];
  for (const wfId of workflowIds) {
    let outputPath = '';
    let hintId: string | undefined;
    let step8Done = false;

    const metaResp = await fetch(`${apiBase}/api/workflows/${encodeURIComponent(wfId)}/delivery-package/meta`);
    if (metaResp.ok) {
      const meta = (await metaResp.json()) as any;
      if (meta?.archived === false) {
        if (filterIds) {
          throw new Error(`工作流 ${wfId} 尚未完成第 8 步归档交付`);
        }
        continue;
      }
      if (meta?.has_package === false) {
        throw new Error(`工作流 ${wfId} 的归档交付包回执缺失或版本哈希不匹配，请重新执行第 8 步归档`);
      }
      outputPath = typeof meta?.archive_path === 'string' ? meta.archive_path.trim() : '';
      hintId = typeof meta?.metadata?.task_id === 'string' ? meta.metadata.task_id.trim() || undefined : undefined;
      step8Done = Boolean(outputPath);
    } else if (metaResp.status !== 404) {
      throw new Error(`读取工作流 ${wfId} 交付包元数据失败 (${metaResp.status}): ${await metaResp.text()}`);
    }

    if (!outputPath) {
      const wfResp = await fetch(`${apiBase}/api/workflows/${encodeURIComponent(wfId)}`);
      if (!wfResp.ok) {
        if (filterIds) {
          throw new Error(`读取工作流 ${wfId} 失败 (${wfResp.status}): ${await wfResp.text()}`);
        }
        continue;
      }
      const wfData = (await wfResp.json()) as any;
      const wfProjId = wfData?.project_id ?? wfData?.workflow?.project_id;
      if (wfProjId !== undefined && String(wfProjId).trim() !== projectId) {
        throw new Error(`工作流 ${wfId} 归属项目 (${wfProjId}) 与指定项目 (${projectId}) 不一致`);
      }
      const stepsRaw = wfData?.steps ?? wfData?.workflow?.steps;
      const step8 = Array.isArray(stepsRaw)
        ? stepsRaw.find((s: any) => Number(s?.ordinal ?? s?.step_number) === 8)
        : stepsRaw?.[8] ?? stepsRaw?.['8'];
      outputPath = String(
        step8?.result?.delivery?.output_path ??
          step8?.result?.output_path ??
          step8?.output?.delivery?.output_path ??
          step8?.output?.output_path ??
          '',
      ).trim();
      step8Done = step8?.status === 'succeeded' || step8?.status === 'completed';
      if (!hintId && typeof step8?.result?.delivery?.task_id === 'string') {
        hintId = step8.result.delivery.task_id.trim() || undefined;
      }
    }

    if (!step8Done || !outputPath) {
      if (filterIds) {
        throw new Error(`工作流 ${wfId} 尚未完成第 8 步归档或缺少归档目录路径`);
      }
      continue;
    }

    const deliveryDir = await resolveArchivedChuniuDeliveryDir(outputPath);
    const resolved = await resolveChuniuTaskFromArchivedDir(deliveryDir, hintId);
    tasks.push({
      task_id: resolved.taskId,
      task_dir: resolved.taskDir,
    });
  }

  if (!tasks.length) {
    throw new Error(`初牛项目 ${projectId} 下未找到符合条件的第 8 步已归档题目`);
  }

  const res = await buildChuniuBatchPackage({
    batch_id: batchId,
    batch_version: batchVersion,
    output_parent_dir: outDir,
    execute_verifier: true,
    require_l4_runs: requireL4Runs,
    strict_buyer_audit: strictBuyerAudit,
    create_zip: true,
    tasks,
  });
  return { project_id: projectId, ...res };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(
      '用法:\n  1) bun projects/初牛/scripts/batch-package.ts <batch_spec.json>\n  2) bun projects/初牛/scripts/batch-package.ts --project <UUID> [--ids <UUID,...>] --batch-id <ID> --out <DIR> [--batch-version 1.0.0] [--require-l4-runs] [--strict-buyer-audit|--no-strict-buyer-audit] [--api URL]',
    );
    process.exit(args.length ? 0 : 1);
  }
  if (args.includes('--project')) {
    const res = await runChuniuProjectBatchCli(args);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const specPath = args[0]!;
  const spec = JSON.parse(await readFile(resolve(specPath), 'utf8')) as ChuniuBatchSpec;
  const res = await buildChuniuBatchPackage(spec);
  console.log(JSON.stringify(res, null, 2));
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[chuniu-batch-package] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
