/**
 * 职责：跨项目笼（ALE / 初牛等）共用的确定性门禁与多槽实跑生命周期辅助：
 * - `extractDelimitedPackageJson()`：提取草稿 `answer_approach` 内嵌的 `<<<TAG ... TAG>>>` JSON 载荷。
 * - `writeStagedSourceDigest()` / `readStagedSourceDigest()`：读写并校验 `staged/.source-digest.json` 题目版本指纹印章。
 * - `runCagedVerifyGateLifecycle()`：执行 `verify_gate` 标准三段式生命周期（预清理 `staged/` -> 执行确定性装配与校验 -> 抛错或 `passed === false` 时强制清理 `staged/` 防脏产物泄漏，通过时原子写入 `.source-digest.json`）。
 * - `createCagedStagedDirResolver()`：为多槽并发实跑提供进程内并发单飞（Singleflight）暂存目录解析，校验 `.source-digest.json` 与 `instruction.md` 一致性，缺失或过期时单次重建。
 * - `createInFlightGroupAbortCoordinator()`：带 TTL 与容量裁剪的同组在途 `AbortController` 联动早停协调器。
 * 边界：100% 确定性物理生命周期管理，零模型调用，零业务语义审查。
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface StagedSourceDigestStamp {
  workflow_id: string;
  source_digest: string;
  task_id: string;
  updated_at: string;
}

/** 从草稿文本中解析 `<<<TAG ... TAG>>>` 包裹的 JSON 对象；未命中时返回 `null`，命中但 JSON 非法时原样抛错。 */
export function extractDelimitedPackageJson<T = Record<string, unknown>>(
  rawText: unknown,
  delimiterTag: string,
): T | null {
  const text = String(rawText ?? '');
  const escaped = delimiterTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<<<${escaped}\\s*([\\s\\S]*?)\\s*${escaped}>>>`).exec(text);
  if (!match?.[1]) return null;
  return JSON.parse(match[1]) as T;
}

export async function writeStagedSourceDigest(
  stagedRoot: string,
  meta: { workflow_id: string; source_digest: string; task_id: string },
): Promise<StagedSourceDigestStamp> {
  const stamp: StagedSourceDigestStamp = {
    workflow_id: meta.workflow_id,
    source_digest: meta.source_digest,
    task_id: meta.task_id,
    updated_at: new Date().toISOString(),
  };
  await writeFile(join(stagedRoot, '.source-digest.json'), `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
  return stamp;
}

export async function readStagedSourceDigest(stagedRoot: string): Promise<StagedSourceDigestStamp | null> {
  const stampPath = join(stagedRoot, '.source-digest.json');
  if (!existsSync(stampPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(stampPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      workflow_id: typeof parsed.workflow_id === 'string' ? parsed.workflow_id : '',
      source_digest: typeof parsed.source_digest === 'string' ? parsed.source_digest : '',
      task_id: typeof parsed.task_id === 'string' ? parsed.task_id.trim() : '',
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : '',
    };
  } catch {
    return null;
  }
}

/**
 * 统一 `verify_gate` 生命周期包装器：
 * 1. 启动前清空 `stagedRoot`；
 * 2. 运行项目专属确定性组装与校验回调；
 * 3. 若抛错或 `passed !== true`，立即清空 `stagedRoot` 防止半成品污染下游多槽运行或第 8 步归档；
 * 4. 若 `passed === true`，写入 `.source-digest.json` 供后续槽位与归档校验版本绑定。
 */
export async function runCagedVerifyGateLifecycle<
  TResult extends { passed: boolean; task_id: string },
>(params: {
  stagedRoot: string;
  workflowId: string;
  sourceDigest: string;
  execute: (stagedRoot: string) => Promise<TResult>;
}): Promise<TResult> {
  const { stagedRoot, workflowId, sourceDigest, execute } = params;
  await rm(stagedRoot, { recursive: true, force: true });
  let result: TResult;
  try {
    result = await execute(stagedRoot);
  } catch (err) {
    await rm(stagedRoot, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  if (!result.passed) {
    await rm(stagedRoot, { recursive: true, force: true }).catch(() => {});
    return result;
  }

  await writeStagedSourceDigest(stagedRoot, {
    workflow_id: workflowId,
    source_digest: sourceDigest,
    task_id: result.task_id,
  });
  return result;
}

function normalizeInstructionText(text: unknown): string {
  return String(text ?? '').replace(/\r\n/g, '\n').trim();
}

export interface ResolveCagedStagedTaskDirParams {
  projectWorkflowDir: string;
  workflowId: string;
  sourceDigest: string;
  expectedTaskId?: string | null;
  expectedInstruction?: string | null;
  /** 可选附加目录就绪判断（例如要求存在 `task.json` 与 `tests/test.sh`） */
  isCandidateReady?: (candidateDir: string) => boolean | Promise<boolean>;
  /** 当不存在无印章历史单目录兼容需求时设为 false；ALE 保留 true 以兼容无印章单目录夹具 */
  allowUnstampedSingleSubdirFallback?: boolean;
  materialize: (stagedRoot: string) => Promise<{ taskId: string; taskDir: string }>;
}

/**
 * 创建隔离的并发单飞 `staged/tasks/<task_id>` 目录解析器：
 * 多路槽位并发启动时仅执行一次校验或重建，并通过 `.source-digest.json` + `instruction.md` 双重核对杜绝重出题后复用旧题包。
 */
export function createCagedStagedDirResolver() {
  const inflight = new Map<string, Promise<string>>();

  async function resolve(params: ResolveCagedStagedTaskDirParams): Promise<string> {
    const cacheKey = `${params.projectWorkflowDir}:${params.sourceDigest}`;
    const existing = inflight.get(cacheKey);
    if (existing) return existing;

    const stagedRoot = join(params.projectWorkflowDir, 'staged');
    const stagedTasksBase = join(stagedRoot, 'tasks');
    const stampPath = join(stagedRoot, '.source-digest.json');
    const hasStampFile = existsSync(stampPath);
    const stamp = hasStampFile ? await readStagedSourceDigest(stagedRoot) : null;
    const digestMatches = !hasStampFile || Boolean(stamp && (!params.sourceDigest || stamp.source_digest === params.sourceDigest));
    const expectedInstr = normalizeInstructionText(params.expectedInstruction);

    const checkInstructionAndReady = async (dirPath: string): Promise<boolean> => {
      if (!existsSync(dirPath)) return false;
      if (params.isCandidateReady && !(await params.isCandidateReady(dirPath))) {
        return false;
      }
      const instrPath = join(dirPath, 'instruction.md');
      if (!existsSync(instrPath)) {
        return !expectedInstr;
      }
      if (!expectedInstr) return true;
      const diskInstr = normalizeInstructionText(await readFile(instrPath, 'utf8'));
      return diskInstr === expectedInstr;
    };

    if (digestMatches && existsSync(stagedTasksBase)) {
      const targetTaskId = params.expectedTaskId ?? stamp?.task_id ?? null;
      if (targetTaskId) {
        const candidate = join(stagedTasksBase, targetTaskId);
        if (await checkInstructionAndReady(candidate)) {
          return candidate;
        }
      }
      if (!hasStampFile && params.allowUnstampedSingleSubdirFallback) {
        const dirs = (await readdir(stagedTasksBase, { withFileTypes: true })).filter(
          (d: { isDirectory(): boolean }) => d.isDirectory(),
        );
        if (dirs.length === 1) {
          const fallbackCandidate = join(stagedTasksBase, dirs[0]!.name);
          if (!params.expectedTaskId || (await checkInstructionAndReady(fallbackCandidate))) {
            return fallbackCandidate;
          }
        }
      }
    }

    const inflightAfterCheck = inflight.get(cacheKey);
    if (inflightAfterCheck) return inflightAfterCheck;

    const taskPromise = (async () => {
      await rm(stagedRoot, { recursive: true, force: true });
      const built = await params.materialize(stagedRoot);
      await writeStagedSourceDigest(stagedRoot, {
        workflow_id: params.workflowId,
        source_digest: params.sourceDigest,
        task_id: built.taskId,
      });
      return built.taskDir;
    })().finally(() => {
      inflight.delete(cacheKey);
    });

    inflight.set(cacheKey, taskPromise);
    return taskPromise;
  }

  return {
    resolve,
    getInflightCount: () => inflight.size,
  };
}

export interface InFlightGroupAbortCoordinatorOptions {
  abortedTtlMs?: number;
  idleActiveTtlMs?: number;
  maxEntries?: number;
}

/**
 * 事务运行组进程内同组在途 `AbortController` 早停联动协调器（支持父 `AbortSignal` 级联、排除触发者自身、TTL 过期与容量上限防泄漏）。
 */
export function createInFlightGroupAbortCoordinator(options?: InFlightGroupAbortCoordinatorOptions) {
  const abortedTtlMs = options?.abortedTtlMs ?? 30_000;
  const idleActiveTtlMs = options?.idleActiveTtlMs ?? 3_600_000;
  const maxEntries = options?.maxEntries ?? 128;

  const activeControllers = new Map<string, { controllers: Set<AbortController>; lastUpdatedAt: number }>();
  const abortedReasons = new Map<string, { reason: string; expiresAt: number }>();

  function prune(nowMs = Date.now()): void {
    for (const [k, v] of abortedReasons.entries()) {
      if (nowMs > v.expiresAt) abortedReasons.delete(k);
    }
    while (abortedReasons.size > maxEntries) {
      const oldest = abortedReasons.keys().next().value;
      if (oldest === undefined) break;
      abortedReasons.delete(oldest);
    }
    for (const [k, g] of activeControllers.entries()) {
      if (g.controllers.size === 0 && nowMs - g.lastUpdatedAt > idleActiveTtlMs) {
        activeControllers.delete(k);
      }
    }
    if (activeControllers.size > maxEntries) {
      const idle = [...activeControllers.entries()]
        .filter(([, g]) => g.controllers.size === 0)
        .sort((a, b) => a[1].lastUpdatedAt - b[1].lastUpdatedAt);
      for (const [k] of idle) {
        if (activeControllers.size <= maxEntries) break;
        activeControllers.delete(k);
      }
    }
  }

  function getAbortedReason(groupKey: string, nowMs = Date.now()): string | null {
    const entry = abortedReasons.get(groupKey);
    if (!entry) return null;
    if (nowMs > entry.expiresAt) {
      abortedReasons.delete(groupKey);
      return null;
    }
    return entry.reason;
  }

  function triggerAbort(groupKey: string, reason: string, excludeController?: AbortController): number {
    const nowMs = Date.now();
    abortedReasons.delete(groupKey);
    abortedReasons.set(groupKey, { reason, expiresAt: nowMs + abortedTtlMs });
    prune(nowMs);
    const group = activeControllers.get(groupKey);
    if (!group || group.controllers.size === 0) return 0;
    let abortedCount = 0;
    for (const ctrl of group.controllers) {
      if (ctrl !== excludeController && !ctrl.signal.aborted) {
        ctrl.abort();
        abortedCount += 1;
      }
    }
    return abortedCount;
  }

  function attachController(groupKey: string, parentSignal?: AbortSignal): {
    controller: AbortController;
    release: () => void;
  } {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal?.aborted) {
      controller.abort();
    } else {
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    }
    const nowMs = Date.now();
    let group = activeControllers.get(groupKey);
    if (!group) {
      group = { controllers: new Set(), lastUpdatedAt: nowMs };
      activeControllers.set(groupKey, group);
    }
    group.controllers.add(controller);
    group.lastUpdatedAt = nowMs;

    const release = () => {
      parentSignal?.removeEventListener('abort', onParentAbort);
      const cur = activeControllers.get(groupKey);
      if (cur) {
        cur.controllers.delete(controller);
        cur.lastUpdatedAt = Date.now();
        if (cur.controllers.size === 0) {
          activeControllers.delete(groupKey);
          const existingAbort = abortedReasons.get(groupKey);
          if (existingAbort) {
            existingAbort.expiresAt = Math.max(existingAbort.expiresAt, Date.now() + abortedTtlMs);
          }
        }
      }
    };
    return { controller, release };
  }

  function resetGroup(groupKey: string): void {
    abortedReasons.delete(groupKey);
    const cur = activeControllers.get(groupKey);
    if (cur && cur.controllers.size === 0) {
      activeControllers.delete(groupKey);
    }
  }

  return {
    prune,
    getAbortedReason,
    triggerAbort,
    attachController,
    resetGroup,
    getStats: () => ({
      activeGroups: activeControllers.size,
      abortedGroups: abortedReasons.size,
    }),
  };
}
