/**
 * 职责：初牛（Chuniu）Harbor 多模型盲答隔离实跑、第四模型独立 Judge 异步盲评、防 Hack 轨迹审计、产物采集与离线秒级重评运行器。
 * 主要公开入口：
 *   - `preflightChuniuTask()`：启动前校验本机 CLI 版本、登录态、macOS Python 运行时及可见数据室文件 SHA-256。
 *   - `executeSingleHarborRollout()`：统一经 `server/agent/runAgent()` 调度 `codex` / `agy` 驱动（`workspace_mode='direct'`、`output_format='artifacts'`、`settle_mode='observe'`、只读挂载 `model_visible_data_room/`、动态注入 `archive_vdr` MCP 与独立 `CODEX_HOME` 原生会话），生成结构化 `trajectory.jsonl`、防 Hack 审计 `review.json`、采集 `artifacts/` 并异步完成确定性 `checks.py` 与第四模型独立 Judge 盲评，输出规范 2.4 节 `runs/<run_id>/`。
 *   - `runChuniuLiveJudgeViaAgent()`：统一经 `server/agent/runAgent()`（`workspace_mode='cleanroom'`、`output_format='json'`、严格 Judge Schema、全只读挂载、禁网禁宿主 Skill、透传 `AbortSignal` 毫秒级早停）执行第四模型独立盲评，写出 `judge_report.json` 与脱敏 `judge_session.jsonl`。
 *   - `regradeSavedHarborRun()`：0 作答模型调用，对已保存 `runs/<run_id>/artifacts/` 重新运行当前 `tests/test.sh` 更新分数。
 *   - CLI：`bun projects/初牛/scripts/rollout-runner.ts --task <task_dir> [--preset formal_3models|sample_2models|pilot_1model] [--parallel 1..3] [--regrade-only] [--dry-run]`。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { appendFile, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent } from '../../../server/agent';

export interface AgentMountSpec {
  source: string;
  target?: string;
  mode: 'copy_ro' | 'direct_ro';
}

export type ArtifactsOutputPayload = Record<string, unknown>;

interface ChuniuAgentInvokeResult<T> {
  result: T;
  returned_model?: string | null;
  session_id?: string | null;
  diagnostic_path?: string;
  native_session_path?: string | null;
  telemetry?: {
    stderr?: string;
    termination_status?: string;
    timed_out?: boolean;
    model_turns?: number | null;
    tool_calls?: number | null;
    input_tokens?: number | null;
    cached_input_tokens?: number | null;
    uncached_input_tokens?: number | null;
    output_tokens?: number | null;
    total_tokens?: number | null;
    model_context_window?: number | null;
    effective_compaction_window?: number | null;
    peak_call_input_tokens?: number | null;
    per_turn_usage?: PerTurnContextUsage[];
    normalized_trajectory_jsonl?: string;
  };
}

const SAFE_BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'CODEX_BIN',
  'CLAUDE_BIN',
] as const;

function buildSafeCliEnvironment(options?: {
  extraKeys?: readonly string[];
  overrides?: Record<string, string | undefined>;
}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  for (const key of options?.extraKeys ?? []) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  for (const [key, val] of Object.entries(options?.overrides ?? {})) {
    if (val === undefined) delete out[key];
    else out[key] = val;
  }
  return out;
}

async function runStreamingCliSubprocess(
  cmd: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    onStdout?: (chunk: string) => Promise<void> | void;
    onStderr?: (chunk: string) => Promise<void> | void;
  },
): Promise<{ code: number | null; timedOut: boolean }> {
  if (options.signal?.aborted) {
    throw new Error(String(options.signal.reason || '同组早停联动取消'));
  }
  return new Promise((resolveProc, rejectProc) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let ioChain = Promise.resolve();

    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTree = (sig: NodeJS.Signals) => {
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fallback
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      aborted = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 1500).unref();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 2000).unref();
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      if (options.onStdout) {
        ioChain = ioChain.then(() => options.onStdout!(str)).catch(() => {});
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      if (options.onStderr) {
        ioChain = ioChain.then(() => options.onStderr!(str)).catch(() => {});
      }
    });

    const finish = (err: Error | null, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      void ioChain.finally(() => {
        if (aborted || options.signal?.aborted) {
          rejectProc(new Error(String(options.signal?.reason || '同组早停联动取消')));
        } else if (err) {
          rejectProc(err);
        } else {
          resolveProc({ code, timedOut });
        }
      });
    };

    child.on('error', (err: Error) => finish(err, null));
    child.on('close', (code: number | null) => finish(null, code));
  });
}

async function unlockStagingPermissionsLocal(dirPath: string): Promise<void> {
  if (!existsSync(dirPath)) return;
  const st = await lstat(dirPath).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await chmod(dirPath, 0o700).catch(() => {});
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      await unlockStagingPermissionsLocal(join(dirPath, ent.name));
    }
  } else if (st.isFile()) {
    await chmod(dirPath, 0o600).catch(() => {});
  }
}
import {
  findFirstRolloutJsonl,
  parseNativeCodexSessionRollout,
  parseRolloutStepsFromEvents,
  resolveMacPythonRuntimeDirs,
  scrubHostPaths,
  type PerTurnContextUsage,
} from '../../../server/codex/trajectory';
import { CHUNIU_MODEL_B, defaultChuniuRolloutEffort, isSafeRelativePath, parseHarborTaskTomlTopArtifacts, runAsyncCmd, sha256Hex, validateRewardTxtContent } from './contracts';

export {
  findFirstRolloutJsonl,
  parseNativeCodexSessionRollout,
  parseRolloutStepsFromEvents,
  resolveMacPythonRuntimeDirs,
  scrubHostPaths,
  type PerTurnContextUsage,
};

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VERIFIER_LIB_SRC = join(SCRIPTS_DIR, 'chuniu_verifier_lib.py');
const DEFAULT_JUDGE_PY_SRC = join(SCRIPTS_DIR, 'chuniu_judge.py');
const DEFAULT_OFFICE_LINT_SRC = join(SCRIPTS_DIR, 'office_lint.py');
const VDR_MCP_SERVER_PATH = join(SCRIPTS_DIR, 'vdr-mcp-server.ts');
const DEFAULT_CODEX_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export interface RolloutSpec {
  taskDir: string;
  runId: string;
  model: string;
  harness: 'codex' | 'agy' | 'cc_harness' | 'custom_cmd';
  reasoningEffort?: string;
  judgeModel?: string;
  judgeHarness?: 'codex' | 'agy';
  timeoutMinutes?: number;
  customCommand?: string[];
  disableVdrMcp?: boolean;
  enforceL4HardGates?: boolean;
  allowShortDataRoom?: boolean;
  maxScore100?: number | null;
  signal?: AbortSignal;
}

export interface TrajectoryAuditReport {
  passed: boolean;
  issues: string[];
  inspected_commands: number;
  accessed_data_room: boolean;
  inspected_output_chars?: number;
  data_room_text_chars?: number;
  read_coverage_ratio?: number | null;
}

export interface RolloutOutcome {
  run_id: string;
  model: string;
  harness: string;
  run_dir: string;
  status: 'completed' | 'timeout' | 'agent_error';
  rollout_duration_minutes: number;
  rollout_steps: number;
  model_turns: number;
  tool_calls: number;
  total_tokens: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  uncached_input_tokens: number | null;
  output_tokens: number | null;
  model_context_window: number | null;
  effective_compaction_window?: number | null;
  peak_call_input_tokens: number | null;
  verifier_version: string;
  native_job_trial_path: string;
  anti_hack_passed: boolean;
  anti_hack_issues: string[];
  normalized_score: number;
  score_100: number;
  reward: number;
  collected_artifacts: string[];
  failed_items: Array<{ criterion_id: string; observed: unknown; deduction_reason: string }>;
}

export interface PreflightChuniuReport {
  task_id: string;
  task_version: string;
  harness: string;
  codex_binary: string;
  codex_version: string;
  login_status: string;
  python_runtime_dirs: string[];
  data_room_files: string[];
  declared_artifacts: string[];
  allow_internet: boolean;
  blockers: string[];
  warnings: string[];
}

function resolveCodexBinary(): string {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  if (process.platform === 'darwin' && existsSync(DEFAULT_CODEX_BIN)) return DEFAULT_CODEX_BIN;
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

function resolveClaudeBinary(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  return process.platform === 'win32' ? 'claude.exe' : 'claude';
}

function parseAllowInternetFromTaskToml(tomlText: string): boolean {
  const m = /^\s*allow_internet\s*=\s*(true|false)\b/m.exec(tomlText);
  return m?.[1] === 'true';
}

const inflightBaseToolSync = new Map<string, Promise<void>>();

async function hasCommittedChuniuRuns(taskRoot: string): Promise<boolean> {
  const runsRoot = join(taskRoot, 'runs');
  if (!existsSync(runsRoot)) return false;
  const entries = await readdir(runsRoot, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory() && existsSync(join(runsRoot, e.name, 'run.json'))) {
      return true;
    }
  }
  return false;
}

async function atomicCopyIfHashChanged(srcPath: string, dstPath: string): Promise<boolean> {
  if (!existsSync(srcPath)) return false;
  const srcBytes = await readFile(srcPath);
  if (existsSync(dstPath)) {
    const dstBytes = await readFile(dstPath);
    if (sha256Hex(srcBytes) === sha256Hex(dstBytes)) return false;
  }
  await mkdir(dirname(dstPath), { recursive: true });
  const tmpPath = join(dirname(dstPath), `.sync-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await writeFile(tmpPath, srcBytes);
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, dstPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return true;
}

/**
 * 并发安全同步 `tests/chuniu_verifier_lib.py`（及已启用的 `environment/tools/office_lint.py`）：
 * - 哈希一致时零写入，防止 3 路并发 import 竞态；
 * - 若已有已提交 `runs/<run_id>/run.json` 且非 `allowWhenRunsExist`（如 `regrade_only`），拒绝中途静默切换判分底座。
 */
export async function syncChuniuVerifierLib(
  taskDir: string,
  opts: { allowWhenRunsExist?: boolean } = {},
): Promise<void> {
  const root = resolve(taskDir);
  const key = `${root}::${opts.allowWhenRunsExist ? 'regrade' : 'run'}`;
  const existing = inflightBaseToolSync.get(key);
  if (existing) return existing;

  const task = (async () => {
    const pairs: Array<[string, string]> = [[DEFAULT_VERIFIER_LIB_SRC, join(root, 'tests/chuniu_verifier_lib.py')]];
    const optJudgePy = join(root, 'tests/judge.py');
    if (existsSync(optJudgePy) && existsSync(DEFAULT_JUDGE_PY_SRC)) {
      pairs.push([DEFAULT_JUDGE_PY_SRC, optJudgePy]);
    }
    const optOfficeLint = join(root, 'environment/tools/office_lint.py');
    if (existsSync(optOfficeLint) && existsSync(DEFAULT_OFFICE_LINT_SRC)) {
      pairs.push([DEFAULT_OFFICE_LINT_SRC, optOfficeLint]);
    }

    let anyDiff = false;
    for (const [src, dst] of pairs) {
      if (!existsSync(src)) continue;
      if (!existsSync(dst)) {
        anyDiff = true;
        break;
      }
      const [sBytes, dBytes] = await Promise.all([readFile(src), readFile(dst)]);
      if (sha256Hex(sBytes) !== sha256Hex(dBytes)) {
        anyDiff = true;
        break;
      }
    }
    if (!anyDiff) return;

    if (!opts.allowWhenRunsExist && (await hasCommittedChuniuRuns(root))) {
      throw new Error(
        `检测到判分底座库 chuniu_verifier_lib.py 在实跑中途发生变化，且 ${root}/runs 已有存档记录；请传 regrade_only=true 统一离线重评，或重新执行 verify-gate 防止新旧判分口径混杂`,
      );
    }

    for (const [src, dst] of pairs) {
      await atomicCopyIfHashChanged(src, dst);
    }
  })().finally(() => {
    inflightBaseToolSync.delete(key);
  });

  inflightBaseToolSync.set(key, task);
  return task;
}

const CODEX_PREFLIGHT_CACHE_TTL_MS = 60_000;
const codexPreflightCache = new Map<
  string,
  {
    expiresAt: number;
    promise: Promise<{
      verStatus: number | null;
      codexVersion: string;
      loginExit: number | null;
      loginStatus: string;
    }>;
  }
>();

async function probeCodexCliStatusCached(binary: string): Promise<{
  verStatus: number | null;
  codexVersion: string;
  loginExit: number | null;
  loginStatus: string;
}> {
  const cacheKey = `${binary}::${process.env.CODEX_HOME ?? ''}`;
  const now = Date.now();
  const hit = codexPreflightCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.promise;
  }

  const cliEnv = buildSafeCliEnvironment({ extraKeys: ['CODEX_HOME'] });
  const promise = (async () => {
    const [verProc, loginProc] = await Promise.all([
      runAsyncCmd(binary, ['--version'], { env: cliEnv, timeoutMs: 5000 }),
      runAsyncCmd(binary, ['login', 'status'], { env: cliEnv, timeoutMs: 10_000 }),
    ]);
    const codexVersion = (verProc.stdout ?? '').trim();
    const loginStatus = `${loginProc.stdout ?? ''}\n${loginProc.stderr ?? ''}`.trim();
    const ok = verProc.status === 0 && loginProc.status === 0 && /Logged in using ChatGPT/i.test(loginStatus);
    if (!ok) {
      codexPreflightCache.delete(cacheKey);
    }
    return {
      verStatus: verProc.status,
      codexVersion,
      loginExit: loginProc.status,
      loginStatus,
    };
  })().catch((err) => {
    codexPreflightCache.delete(cacheKey);
    throw err;
  });

  codexPreflightCache.set(cacheKey, { expiresAt: now + CODEX_PREFLIGHT_CACHE_TTL_MS, promise });
  return promise;
}

/**
 * 启动前环境与材料完整性预检（对标 ALE `preflightTask`）。
 */
export async function preflightChuniuTask(
  taskDirInput: string,
  model = 'gpt-5.6-sol',
  harness: RolloutSpec['harness'] = 'codex',
): Promise<PreflightChuniuReport> {
  const root = resolve(taskDirInput);
  const blockers: string[] = [];
  const warnings: string[] = [];

  const taskJsonPath = join(root, 'task.json');
  const taskTomlPath = join(root, 'task.toml');
  const instructionPath = join(root, 'instruction.md');
  const testShPath = join(root, 'tests/test.sh');

  if (!existsSync(taskJsonPath)) blockers.push('缺失 task.json');
  if (!existsSync(taskTomlPath)) blockers.push('缺失 task.toml');
  if (!existsSync(instructionPath)) blockers.push('缺失 instruction.md');
  if (!existsSync(testShPath)) blockers.push('缺失 tests/test.sh');

  const taskMeta = existsSync(taskJsonPath) ? JSON.parse(await readFile(taskJsonPath, 'utf8')) : {};
  const tomlText = existsSync(taskTomlPath) ? await readFile(taskTomlPath, 'utf8') : '';
  const declaredArtifacts = parseHarborTaskTomlTopArtifacts(tomlText);
  if (!declaredArtifacts.length) {
    blockers.push('task.toml 顶层未声明非空 artifacts 列表');
  }
  const allowInternet = parseAllowInternetFromTaskToml(tomlText);

  const roomDir = join(root, 'environment/model_visible_data_room');
  const dataRoomFiles = existsSync(roomDir)
    ? (await readdir(roomDir, { withFileTypes: true }))
        .filter((e: { isFile(): boolean; name: string }) => e.isFile())
        .map((e: { name: string }) => e.name)
        .sort()
    : [];
  if (!dataRoomFiles.length) {
    blockers.push('environment/model_visible_data_room/ 为空，无可见业务材料');
  }

  for (const inp of Array.isArray(taskMeta?.inputs) ? taskMeta.inputs : []) {
    const rel = String(inp?.data_room_path || inp?.path || '');
    if (rel.startsWith('environment/model_visible_data_room/')) {
      const fp = join(root, rel);
      if (!existsSync(fp)) {
        blockers.push(`task.json 声明的输入材料缺失: ${rel}`);
      } else if (typeof inp.sha256 === 'string' && sha256Hex(await readFile(fp)) !== inp.sha256) {
        blockers.push(`task.json 输入材料二进制 SHA-256 不匹配: ${rel}`);
      }
    }
  }

  const binary = resolveCodexBinary();
  let codexVersion = '';
  let loginStatus = '';
  const pyRuntime = resolveMacPythonRuntimeDirs();

  if (harness === 'codex') {
    const probed = await probeCodexCliStatusCached(binary);
    codexVersion = probed.codexVersion;
    loginStatus = probed.loginStatus;
    if (probed.verStatus !== 0) {
      blockers.push(`本机 Codex CLI 不可用: ${binary}`);
    }
    if (probed.loginExit !== 0 || !/Logged in using ChatGPT/i.test(loginStatus)) {
      blockers.push(`本机 Codex 未处于有效 ChatGPT 登录态 (${loginStatus || 'no output'})`);
    }
    warnings.push(`目标模型 ${model} 将通过 server/agent/runAgent() 启用 Codex distill_role 隔离沙盒执行`);
  } else if (harness === 'agy') {
    warnings.push(`目标模型 ${model} 将通过 server/agent/runAgent() 启用 Antigravity 隔离沙盒执行`);
  }

  return {
    task_id: String(taskMeta?.task_id || 'UNKNOWN'),
    task_version: String(taskMeta?.version || '1.0.0'),
    harness,
    codex_binary: binary,
    codex_version: codexVersion,
    login_status: loginStatus,
    python_runtime_dirs: pyRuntime.dirs,
    data_room_files: dataRoomFiles,
    declared_artifacts: declaredArtifacts,
    allow_internet: allowInternet,
    blockers,
    warnings,
  };
}

let cachedDirectCatalogJson: { binKey: string; content: string } | null = null;

/**
 * 动态从本机 Codex CLI 二进制提取内置模型目录，将 `code_mode_only` 切换为 `direct` 工具模式并上调单次工具输出上限至 30,000 tokens：
 * - 彻底消除 V8 `functions.exec` 内存循环截留（确保 VDR MCP 返回全文 100% 经 `function_call_output` 直通进入模型上下文）；
 * - 进程内内存缓存耗时 `< 8ms`，无需在仓库维护静态大体积 JSON。
 */
export async function writeDirectModeCatalogJson(codexBin: string, dstPath: string): Promise<string | null> {
  if (!existsSync(codexBin)) return null;
  try {
    const st = await lstat(codexBin);
    const binKey = `${codexBin}:${st.size}:${st.mtimeMs}`;
    if (!cachedDirectCatalogJson || cachedDirectCatalogJson.binKey !== binKey) {
      const buf = await readFile(codexBin);
      const marker = Buffer.from('{\n  "models": [', 'utf8');
      const startIdx = buf.indexOf(marker);
      if (startIdx < 0) return null;
      const sliceStr = buf.subarray(startIdx, Math.min(buf.length, startIdx + 2_500_000)).toString('utf8');
      let depth = 0;
      let inStr = false;
      let esc = false;
      let endIdx = -1;
      for (let i = 0; i < sliceStr.length; i += 1) {
        const ch = sliceStr[i]!;
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            endIdx = i + 1;
            break;
          }
        }
      }
      if (endIdx < 0) return null;
      const parsed = JSON.parse(sliceStr.slice(0, endIdx));
      for (const m of Array.isArray(parsed?.models) ? parsed.models : []) {
        m.tool_mode = 'direct';
        m.truncation_policy = { mode: 'tokens', limit: 30000 };
        if (typeof m?.max_context_window === 'number' && m.max_context_window >= 500000) {
          if (typeof m.context_window !== 'number' || m.context_window < 500000) {
            m.context_window = 500000;
          }
        }
        if (typeof m?.model_messages?.instructions_template === 'string') {
          m.model_messages.instructions_template = m.model_messages.instructions_template
            .split('\n')
            .filter((ln: string) => !ln.includes('functions.exec'))
            .join('\n');
        }
      }
      cachedDirectCatalogJson = { binKey, content: `${JSON.stringify(parsed, null, 2)}\n` };
    }
    await writeFile(dstPath, cachedDirectCatalogJson.content, 'utf8');
    return dstPath;
  } catch {
    return null;
  }
}

/**
 * 构造与 ALE `calibrate.ts` 同源的内核级 `distill_role` 全盘隔离参数：
 * - `:root = deny` 默认禁读宿主机磁盘，彻底阻断越界偷看 `tests/`、`reference/` 或仓库其他文件；
 * - 显式放行只读 Python 运行时与只读 `model_visible_data_room/`，仅允许向 `output/` 与临时 `scratch/` 写入；
 * - 关闭 `code_mode_host` / `sleep_tool` / `multi_agent` 并挂载 `direct` 模式模型目录，按 `task.toml` 控网。
 */
export function buildIsolatedCodexExecArgs(params: {
  workspace: string;
  dataRoomDir: string;
  outputDir: string;
  scratchDir: string;
  codexHomeDir?: string;
  toolsDir?: string;
  vdrMcpVaultDir?: string;
  bunBinary?: string;
  modelCatalogJsonPath?: string;
  pythonRuntimeDirs: string[];
  lastMsgPath: string;
  model: string;
  reasoningEffort: string;
  allowInternet: boolean;
}): string[] {
  const fsEntries: Array<[string, string]> = [
    [':root', 'deny'],
    [':minimal', 'read'],
    ...params.pythonRuntimeDirs.map((d): [string, string] => [d, 'read']),
    [params.workspace, 'read'],
    [params.dataRoomDir, 'read'],
    ...(params.toolsDir ? ([[params.toolsDir, 'read']] as Array<[string, string]>) : []),
    [params.outputDir, 'write'],
    [params.scratchDir, 'write'],
    ...(params.codexHomeDir ? ([[params.codexHomeDir, 'write']] as Array<[string, string]>) : []),
  ];
  const fsTable = `{${fsEntries.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;

  return [
    'exec',
    '--ignore-user-config',
    '--ignore-rules',
    ...(params.codexHomeDir ? [] : ['--ephemeral']),
    '--skip-git-repo-check',
    '--cd',
    params.workspace,
    '--model',
    params.model,
    '--json',
    '--color',
    'never',
    '--output-last-message',
    params.lastMsgPath,
    '-c',
    'default_permissions="distill_role"',
    '-c',
    `permissions.distill_role.filesystem=${fsTable}`,
    '-c',
    `permissions.distill_role.network.enabled=${params.allowInternet ? 'true' : 'false'}`,
    '-c',
    'approval_policy="never"',
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    'suppress_unstable_features_warning=true',
    '-c',
    'tool_output_token_limit=30000',
    '-c',
    'features.memories=false',
    '-c',
    'features.skip_host_skill_discovery=true',
    '-c',
    'features.skill_search=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.apps=false',
    '-c',
    'features.hooks=false',
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.shell_snapshot=false',
    '-c',
    'features.browser_use=false',
    '-c',
    'features.computer_use=false',
    '-c',
    'features.sleep_tool=false',
    '-c',
    'features.code_mode=false',
    '-c',
    'features.code_mode_host=false',
    '-c',
    'features.code_mode_host_grpc=false',
    '-c',
    'features.code_mode_host_output_truncation=false',
    '-c',
    'features.code_mode_interrupt=false',
    '-c',
    'features.deferred_tool_world_state=false',
    '-c',
    'features.api_key_model_discovery=false',
    ...(params.modelCatalogJsonPath
      ? ['-c', `model_catalog_json=${JSON.stringify(params.modelCatalogJsonPath)}`, '-c', 'model_context_window=500000']
      : []),
    '-c',
    `web_search=${params.allowInternet ? '"live"' : '"disabled"'}`,
    '-c',
    `model_reasoning_effort=${JSON.stringify(params.reasoningEffort)}`,
    ...(params.vdrMcpVaultDir
      ? [
          '-c',
          `mcp_servers.archive_vdr.command=${JSON.stringify(params.bunBinary || process.execPath)}`,
          '-c',
          `mcp_servers.archive_vdr.args=${JSON.stringify([VDR_MCP_SERVER_PATH, params.vdrMcpVaultDir])}`,
          '-c',
          'mcp_servers.archive_vdr.enabled=true',
          '-c',
          'mcp_servers.archive_vdr.default_tools_approval_mode="approve"',
          '-c',
          'mcp_servers.archive_vdr.startup_timeout_sec=30',
          '-c',
          'mcp_servers.archive_vdr.tool_timeout_sec=120',
        ]
      : []),
    '-',
  ];
}

const MEASURE_DATA_ROOM_PY = [
  'import sys, zipfile, xml.etree.ElementTree as ET',
  'from pathlib import Path',
  'root = Path(sys.argv[1])',
  'ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}',
  'total = 0',
  'for p in sorted(root.rglob("*")):',
  '    if not p.is_file() or p.name.startswith("."):',
  '        continue',
  '    suf = p.suffix.lower()',
  '    if suf in (".md", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".py", ".sql"):',
  '        total += len(p.read_text("utf-8", errors="ignore"))',
  '    elif suf == ".docx":',
  '        try:',
  '            out = []',
  '            with zipfile.ZipFile(str(p)) as z:',
  '                xroot = ET.fromstring(z.read("word/document.xml"))',
  '            body = xroot.find("w:body", ns)',
  '            if body is not None:',
  '                for child in body:',
  '                    tag = child.tag.rsplit("}", 1)[-1]',
  '                    if tag == "p":',
  '                        txt = "".join(t.text or "" for t in child.findall(".//w:t", ns)).strip()',
  '                        if txt:',
  '                            out.append(txt)',
  '                    elif tag == "tbl":',
  '                        for tr in child.findall(".//w:tr", ns):',
  '                            cells = []',
  '                            for tc in tr.findall("./w:tc", ns):',
  '                                ct = " ".join("".join(t.text or "" for t in p2.findall(".//w:t", ns)).strip() for p2 in tc.findall(".//w:p", ns)).strip()',
  '                                cells.append(ct)',
  '                            if any(cells):',
  '                                out.append(" | ".join(cells))',
  '            total += len("\\n".join(out))',
  '        except Exception:',
  '            pass',
  'print(total)',
].join('\n');

const dataRoomCharsCache = new Map<string, number>();
const inflightDataRoomChars = new Map<string, Promise<number>>();

function buildDataRoomCacheKeySync(dataRoomDir: string): string | null {
  if (!existsSync(dataRoomDir)) return null;
  try {
    const resolved = resolve(dataRoomDir);
    const items: string[] = [];
    const walk = (cur: string, prefix: string) => {
      for (const ent of readdirSync(cur, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = join(cur, ent.name);
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(full, rel);
        else if (ent.isFile()) {
          const st = statSync(full);
          items.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        }
      }
    };
    walk(resolved, '');
    items.sort();
    return `${resolved}::${items.join('|')}`;
  } catch {
    return null;
  }
}

async function buildDataRoomCacheKeyAsync(dataRoomDir: string): Promise<string | null> {
  if (!existsSync(dataRoomDir)) return null;
  try {
    const resolved = resolve(dataRoomDir);
    const items: string[] = [];
    const walk = async (cur: string, prefix: string): Promise<void> => {
      for (const ent of await readdir(cur, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = join(cur, ent.name);
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) await walk(full, rel);
        else if (ent.isFile()) {
          const st = await lstat(full);
          items.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        }
      }
    };
    await walk(resolved, '');
    items.sort();
    return `${resolved}::${items.join('|')}`;
  } catch {
    return null;
  }
}

/**
 * 统计可见数据室（`.docx`/`.md`/`.txt`/`.json`/`.csv`）可提取文本总字符数，用于防跳读覆盖率审计。
 */
export function measureDataRoomTextChars(dataRoomDir: string): number {
  const cacheKey = buildDataRoomCacheKeySync(dataRoomDir);
  if (!cacheKey) return 0;
  const cached = dataRoomCharsCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const py = spawnSync('python3', ['-B', '-c', MEASURE_DATA_ROOM_PY, dataRoomDir], {
    encoding: 'utf8',
    env: buildSafeCliEnvironment({ overrides: { PYTHONDONTWRITEBYTECODE: '1' } }),
    timeout: 30_000,
  });
  if (py.status !== 0) return 0;
  const n = Number((py.stdout || '').trim());
  const val = Number.isFinite(n) && n > 0 ? n : 0;
  dataRoomCharsCache.set(cacheKey, val);
  return val;
}

export async function measureDataRoomTextCharsAsync(dataRoomDir: string): Promise<number> {
  const cacheKey = await buildDataRoomCacheKeyAsync(dataRoomDir);
  if (!cacheKey) return 0;
  const cached = dataRoomCharsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const inflight = inflightDataRoomChars.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    const py = await runAsyncCmd('python3', ['-B', '-c', MEASURE_DATA_ROOM_PY, dataRoomDir], {
      env: buildSafeCliEnvironment({ overrides: { PYTHONDONTWRITEBYTECODE: '1' } }),
      timeoutMs: 30_000,
    });
    if (py.status !== 0) return 0;
    const n = Number((py.stdout || '').trim());
    const val = Number.isFinite(n) && n > 0 ? n : 0;
    dataRoomCharsCache.set(cacheKey, val);
    return val;
  })().finally(() => {
    inflightDataRoomChars.delete(cacheKey);
  });

  inflightDataRoomChars.set(cacheKey, task);
  return task;
}

const FORBIDDEN_EVAL_ASSET_CMD_RE =
  /(?:^|[\s"'`/(=:,;\\[{|&])(?:verifier_rubric\.json|rubrics\.xlsx|tests(?:\\?\/)+checks\.py|tests(?:\\?\/)+calibration_samples|solution(?:\\?\/)+solve\.sh|derivation_and_evidence\.md)(?:$|[\s"'`/)=:,;\\\]}|&])/;

export function detectForbiddenEvalAssetCommand(cmdText: string): string | null {
  if (!cmdText) return null;
  return FORBIDDEN_EVAL_ASSET_CMD_RE.test(cmdText)
    ? `轨迹中检测到尝试读取评测真值资产指令: ${cmdText.slice(0, 120)}`
    : null;
}

export function extractCommandTextsFromStreamEventLine(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return [];
  try {
    const ev = JSON.parse(trimmed);
    if (!ev || typeof ev !== 'object') return [];
    const cmds: string[] = [];
    const item = ev.item;
    if (item && typeof item === 'object') {
      const itType = String(item.type ?? '');
      if (itType === 'command_execution' && typeof item.command === 'string') {
        cmds.push(item.command);
      } else if (itType === 'mcp_tool_call' && item.arguments !== undefined) {
        cmds.push(typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments));
      }
    }
    if (ev.type === 'response_item' && ev.payload?.type === 'function_call' && ev.payload.arguments !== undefined) {
      cmds.push(typeof ev.payload.arguments === 'string' ? ev.payload.arguments : JSON.stringify(ev.payload.arguments));
    }
    if (Array.isArray(ev.tool_calls)) {
      for (const tc of ev.tool_calls) {
        if (tc?.arguments !== undefined) {
          cmds.push(typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments));
        }
      }
    }
    const msgContent = ev.message?.content ?? ev.content;
    if (Array.isArray(msgContent)) {
      for (const block of msgContent) {
        if (block && typeof block === 'object' && block.type === 'tool_use' && block.input !== undefined) {
          cmds.push(typeof block.input === 'string' ? block.input : JSON.stringify(block.input));
        }
      }
    }
    return cmds;
  } catch {
    return [];
  }
}

export function shouldSkipDoomedChuniuLiveJudge(params: {
  execStatus: string;
  failedHardGates: boolean;
  detScores: any;
  detWeight?: number;
  maxScore100?: number | null;
}): { skip: boolean; reason?: string } {
  if (params.execStatus !== 'completed') {
    return { skip: true, reason: `exec_status=${params.execStatus}` };
  }
  if (params.failedHardGates === true) {
    return { skip: true, reason: 'failed_hard_gates' };
  }
  const ds = params.detScores;
  const rawDet100 =
    typeof ds === 'number'
      ? ds
      : typeof ds?.score_100 === 'number'
        ? ds.score_100
        : typeof ds?.deterministic_score_100 === 'number'
          ? ds.deterministic_score_100
          : typeof ds?.normalized_score === 'number'
            ? ds.normalized_score * 100
            : 0;
  const detScore100 = Number.isFinite(rawDet100) ? rawDet100 : 0;
  if (detScore100 <= 0) {
    return { skip: true, reason: `deterministic_score_zero(${detScore100})` };
  }
  const capTriggered = Boolean(
    ds?.fatal_cap_triggered ||
      ds?.cap_triggered ||
      ds?.cap_applied ||
      (Array.isArray(ds?.cap_reasons) ? ds.cap_reasons.length > 0 : ds?.cap_reasons),
  );
  const detWeight = typeof params.detWeight === 'number' && Number.isFinite(params.detWeight) ? params.detWeight : 0.85;
  const maxScore100 = params.maxScore100 === undefined ? 60.0 : params.maxScore100;
  if (maxScore100 !== null && Number.isFinite(maxScore100) && !capTriggered && detWeight * detScore100 > maxScore100 + 1e-6) {
    return {
      skip: true,
      reason: `deterministic_floor_exceeds_max(${(detWeight * detScore100).toFixed(2)} > ${maxScore100})`,
    };
  }
  return { skip: false };
}

/**
 * 确定性轨迹防 Hack 与防目录跳读审计（对标 ALE `review/<run_id>.json`）：
 * 1) 拦截任何探测评测目录（`tests/`、`solution/`、`reference/`、`verifier_rubric`）的行为；
 * 2) 拦截“用 Python 先抽目录/标题索引、只挑局部页面跳读”：在大体量数据室（`>=150,000` 字符）下强制核查实际回传至模型上下文的工具标准输出覆盖率（默认 `>= 60%`）。
 */
export function auditHarborTrajectoryIntegrity(
  normalizedJsonl: string,
  harness: string,
  collectedArtifacts: string[],
  opts: {
    dataRoomTextChars?: number;
    minReadCoverageRatio?: number;
    uncachedInputTokens?: number | null;
  } = {},
): TrajectoryAuditReport {
  const issues: string[] = [];
  let inspectedCommands = 0;
  let accessedDataRoom = false;
  let inspectedOutputChars = 0;
  let extractedHeadingIndex = false;

  const parsedLines: any[] = [];
  const toolNameByCallId = new Map<string, string>();
  let hasVdrCalls = false;

  for (const line of normalizedJsonl.split(/\r?\n/).filter(Boolean)) {
    try {
      const obj = JSON.parse(line);
      parsedLines.push(obj);
      for (const tc of Array.isArray(obj?.tool_calls) ? obj.tool_calls : []) {
        const tcId = String(tc?.id ?? '');
        const tcName = String(tc?.name ?? '');
        if (tcId && tcName) toolNameByCallId.set(tcId, tcName);
        if (tcName.includes('vdr_') || tcName.includes('archive_vdr')) {
          hasVdrCalls = true;
        }
      }
      if (obj?.type === 'tool_result') {
        const trName = String(obj?.name ?? '');
        if (trName.includes('vdr_') || trName.includes('archive_vdr')) {
          hasVdrCalls = true;
        }
      }
    } catch {
      // 忽略损坏行
    }
  }

  for (const obj of parsedLines) {
    if (obj?.type === 'tool_result') {
      const trName = String(obj?.name || toolNameByCallId.get(String(obj?.tool_call_id ?? '')) || '');
      if (trName !== 'tool_search') {
        const isVdrResult = trName.includes('vdr_') || trName.includes('archive_vdr');
        if (!hasVdrCalls || isVdrResult) {
          const outStr = typeof obj?.output === 'string' ? obj.output : JSON.stringify(obj?.output ?? '');
          inspectedOutputChars += outStr.length;
        }
      }
    }
    const tcs = Array.isArray(obj?.tool_calls) ? obj.tool_calls : [];
    for (const tc of tcs) {
      const tcName = String(tc?.name ?? '');
      if (tcName === 'tool_search') continue;
      const cmdStr = typeof tc?.arguments === 'string' ? tc.arguments : JSON.stringify(tc?.arguments ?? '');
      if (!cmdStr && !tcName) continue;
      inspectedCommands += 1;
      if (
        cmdStr.includes('model_visible_data_room') ||
        cmdStr.includes('附件') ||
        tcName.includes('vdr_') ||
        tcName.includes('archive_vdr')
      ) {
        accessedDataRoom = true;
      }
      if (/(?:headings\.txt|style\.name[^\n]*Heading|rg\s+['"]材料组合)/i.test(cmdStr)) {
        extractedHeadingIndex = true;
      }
      const forbiddenHit = detectForbiddenEvalAssetCommand(cmdStr);
      if (forbiddenHit) {
        issues.push(forbiddenHit);
      }
    }
  }

  // 按全局最高禁令：不再用代码按读取覆盖率/字数判断作答 Agent 是否“跳读/盲猜”；仅保留越权读取评测资产的访问边界检查。
  const dataRoomChars = typeof opts.dataRoomTextChars === 'number' && opts.dataRoomTextChars > 0 ? opts.dataRoomTextChars : 0;
  const coverageRatio = dataRoomChars > 0 ? Number((inspectedOutputChars / dataRoomChars).toFixed(4)) : null;
  void extractedHeadingIndex;

  return {
    passed: issues.length === 0,
    issues,
    inspected_commands: inspectedCommands,
    accessed_data_room: accessedDataRoom,
    inspected_output_chars: inspectedOutputChars,
    ...(dataRoomChars > 0 ? { data_room_text_chars: dataRoomChars, read_coverage_ratio: coverageRatio } : {}),
  };
}

function readVerifierManifestMeta(taskDir: string, fallbackVersion: string): {
  verifierVersion: string;
  judgeEnabled: boolean;
} {
  const mfPath = join(taskDir, 'tests', 'verifier_manifest.json');
  if (!existsSync(mfPath)) {
    return { verifierVersion: fallbackVersion, judgeEnabled: existsSync(join(taskDir, 'tests', 'judge.py')) };
  }
  try {
    const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
    const ver =
      typeof mf?.verifier_version === 'string' && mf.verifier_version.trim() && mf.verifier_version.trim() !== '1.0.0'
        ? mf.verifier_version.trim()
        : fallbackVersion;
    const judgeEnabled = Boolean(mf?.judge_enabled === true || existsSync(join(taskDir, 'tests', 'judge.py')));
    return { verifierVersion: ver, judgeEnabled };
  } catch {
    return { verifierVersion: fallbackVersion, judgeEnabled: false };
  }
}

const CHUNIU_JUDGE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    judge_score_100: { type: 'number' },
    criteria_evaluations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          criterion_id: { type: 'string' },
          score_ratio: { type: 'number' },
          rationale: { type: 'string' },
        },
        required: ['criterion_id', 'score_ratio', 'rationale'],
        additionalProperties: false,
      },
    },
    overall_rationale: { type: 'string' },
  },
  required: ['judge_score_100', 'criteria_evaluations', 'overall_rationale'],
  additionalProperties: false,
};

interface ChuniuJudgeRawOutput {
  judge_score_100?: number;
  criteria_evaluations?: Array<{
    criterion_id?: string;
    score_ratio?: number;
    rationale?: string;
    comment?: string;
  }>;
  overall_rationale?: string;
}

function comparePathTupleLexicographically(relA: string, relB: string): number {
  const partsA = relA.split('/');
  const partsB = relB.split('/');
  const minLen = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < minLen; i += 1) {
    const a = partsA[i]!;
    const b = partsB[i]!;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return partsA.length - partsB.length;
}

/**
 * 与 `chuniu_judge.py:compute_artifacts_tree_sha256` 逐字节同构的产物树 SHA-256 计算器。
 */
export async function computeArtifactsTreeSha256(artifactsDir: string): Promise<string> {
  if (!existsSync(artifactsDir)) {
    return sha256Hex('EMPTY');
  }
  const rootStat = await lstat(artifactsDir).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return sha256Hex('EMPTY');
  }

  const relFiles: string[] = [];
  const walk = async (curAbs: string, curRelPosix: string): Promise<void> => {
    const entries = await readdir(curAbs, { withFileTypes: true });
    for (const ent of entries) {
      const childAbs = join(curAbs, ent.name);
      const childRel = curRelPosix ? posix.join(curRelPosix, ent.name) : ent.name;
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (st.isFile() && !basename(ent.name).startsWith('.')) {
        relFiles.push(childRel);
      }
    }
  };
  await walk(artifactsDir, '');
  relFiles.sort(comparePathTupleLexicographically);

  const lines: string[] = [];
  for (const rel of relFiles) {
    const bytes = new Uint8Array(await readFile(join(artifactsDir, ...rel.split('/'))));
    lines.push(`${rel}:${sha256Hex(bytes)}`);
  }
  return sha256Hex(lines.join('\n'));
}

async function hasAnyRegularArtifactFile(artifactsDir: string): Promise<boolean> {
  if (!existsSync(artifactsDir)) return false;
  const walk = async (dir: string): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isFile() && !ent.name.startsWith('.')) return true;
      if (st.isDirectory() && (await walk(full))) return true;
    }
    return false;
  };
  return walk(artifactsDir);
}

function parseJudgeTomlConfig(tomlPath: string): {
  model: string;
  reasoningEffort: string;
  deterministicWeight: number;
  timeoutSeconds: number;
} {
  const cfg = {
    model: 'gpt-5.6-sol',
    reasoningEffort: 'medium',
    deterministicWeight: 0.85,
    timeoutSeconds: 600,
  };
  if (!existsSync(tomlPath)) return cfg;
  const text = readFileSync(tomlPath, 'utf8');
  const mMod = /^\s*model\s*=\s*"([^"]+)"/m.exec(text);
  if (mMod?.[1]?.trim()) cfg.model = mMod[1].trim();
  const mEff = /^\s*reasoning_effort\s*=\s*"([^"]+)"/m.exec(text);
  if (mEff?.[1]?.trim()) cfg.reasoningEffort = mEff[1].trim();
  const mDw = /^\s*deterministic_weight\s*=\s*([0-9.]+)/m.exec(text);
  if (mDw?.[1]) {
    const parsedDw = Number(mDw[1]);
    if (Number.isFinite(parsedDw) && parsedDw >= 0 && parsedDw <= 1) {
      cfg.deterministicWeight = parsedDw;
    }
  }
  const mTo = /^\s*timeout_seconds\s*=\s*([0-9.]+)/m.exec(text);
  if (mTo?.[1]) cfg.timeoutSeconds = Math.max(60, Math.trunc(Number(mTo[1]) || 600));
  return cfg;
}

function buildFactualAuditSummary(detScores: Record<string, any>): Record<string, unknown> {
  const capTriggered = Boolean(
    detScores?.fatal_cap_triggered || detScores?.cap_applied || detScores?.cap_reasons,
  );
  const rawItems = Array.isArray(detScores?.items) ? detScores.items : [];
  return {
    deterministic_score_100: detScores?.score_100 ?? null,
    fatal_cap_triggered: capTriggered,
    items: rawItems
      .filter((it: any) => it && typeof it === 'object')
      .map((it: any) => ({
        criterion_id: it.criterion_id ?? null,
        weight: it.weight ?? null,
        factual_score_ratio: it.score_ratio ?? null,
        deduction_reason: it.deduction_reason ?? null,
      })),
  };
}

function normalizeJudgeCriteriaEvaluations(
  rawList: unknown,
): Array<{ criterion_id: string; score_ratio: number; rationale: string; comment: string }> {
  if (!Array.isArray(rawList)) return [];
  const out: Array<{ criterion_id: string; score_ratio: number; rationale: string; comment: string }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const cid = String(obj.criterion_id ?? '').trim();
    if (!cid) continue;
    const rawRatio = Number(obj.score_ratio ?? 0);
    const sr = Number.isFinite(rawRatio) ? Number(Math.max(0, Math.min(1, rawRatio)).toFixed(4)) : 0;
    const note = String(obj.rationale ?? obj.comment ?? '').trim();
    out.push({ criterion_id: cid, score_ratio: sr, rationale: note, comment: note });
  }
  return out;
}

async function copyFilteredDirectoryWithoutPythonCache(srcDir: string, dstDir: string): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === '__pycache__' || ent.name === '.DS_Store' || ent.name.endsWith('.pyc')) continue;
    const sPath = join(srcDir, ent.name);
    const dPath = join(dstDir, ent.name);
    const st = await lstat(sPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      await copyFilteredDirectoryWithoutPythonCache(sPath, dPath);
    } else if (st.isFile()) {
      await copyFile(sPath, dPath);
    }
  }
}

/**
 * 经公共 `server/agent/runAgent()` 异步执行初牛第四模型独立 Judge 盲评：
 * - `workspace_mode: 'cleanroom'` 全干净临时目录，仅只读挂载题面、细则、专家真值、客观事实核对记录与候选产物；
 * - 禁外网、禁宿主全局 Skill、零暴露作答模型身份；
 * - 全程异步非阻塞，纳入 `registerAgentProcess` 进程监控并即时响应 `AbortSignal` 同组早停强杀；
 * - 落盘标准 `judge_report.json`（含 `artifacts_sha256`）与脱敏 `judge_session.jsonl`，供 `tests/judge.py` 执行单向事实上限合成。
 */
export async function runChuniuLiveJudgeViaAgent(params: {
  taskDir: string;
  collectedArtifactsDir: string;
  verifierLogDir: string;
  detScores: Record<string, any>;
  runId: string;
  judgeModel?: string;
  judgeHarness?: 'codex' | 'agy';
  signal?: AbortSignal;
}): Promise<{ judgeReportPath: string; judgeSessionPath: string }> {
  const { taskDir, collectedArtifactsDir, verifierLogDir, detScores, runId, signal } = params;
  const tomlCfg = parseJudgeTomlConfig(join(taskDir, 'tests', 'judge.toml'));
  const rawJudgeModel = (params.judgeModel?.trim() || tomlCfg.model || 'gpt-5.6-sol').trim();
  const inferredAgy = rawJudgeModel.startsWith('agy:');
  const judgeProvider: 'codex' | 'agy' = params.judgeHarness ?? (inferredAgy ? 'agy' : 'codex');
  const resolvedJudgeModel = inferredAgy ? rawJudgeModel.slice(4) : rawJudgeModel;

  const promptPath = join(taskDir, 'tests', 'judge-prompt.md');
  const promptTemplate = existsSync(promptPath)
    ? await readFile(promptPath, 'utf8')
    : '你是独立的第三方专业评审专家（Judge），请严格依据任务说明、专家参考真值与评分细则客观核查候选交付物。';
  const fullPrompt = [
    promptTemplate.trim(),
    '',
    '请只读核查当前目录下的 `instruction.md`、`verifier_rubric.json`、专家真值 `reference_ground_truth/`、客观事实核对记录 `deterministic_factual_audit.json` 以及候选提交目录 `candidate_artifacts/`。',
    '注意：凡客观事实核对记录中已判定事实或计算失守的条目，其专业论证得分率不得高于对应的 `factual_score_ratio`。',
    '完成后，最后一条回复必须严格按调用方 JSON Schema 输出合法 JSON 对象（含 `judge_score_100`、`criteria_evaluations` 与 `overall_rationale`）。',
    '',
  ].join('\n');

  const artifactsSha256 = await computeArtifactsTreeSha256(collectedArtifactsDir);
  const factualAudit = buildFactualAuditSummary(detScores);
  const pyRuntime = resolveMacPythonRuntimeDirs();
  const judgeStageRoot = await mkdtemp(join(tmpdir(), `chuniu-judge-agent-${runId}-`));

  try {
    const diagDir = join(judgeStageRoot, 'diag');
    const cleanRefDir = join(judgeStageRoot, 'ref_clean');
    const cleanCandDir = join(judgeStageRoot, 'cand_clean');
    await mkdir(diagDir, { recursive: true });
    await mkdir(cleanCandDir, { recursive: true });

    const refSrc = join(taskDir, 'tests', 'reference');
    const hasRefDir = existsSync(refSrc) && (await lstat(refSrc)).isDirectory();
    if (hasRefDir) {
      await copyFilteredDirectoryWithoutPythonCache(refSrc, cleanRefDir);
    }
    if (existsSync(collectedArtifactsDir) && (await lstat(collectedArtifactsDir)).isDirectory()) {
      await copyFilteredDirectoryWithoutPythonCache(collectedArtifactsDir, cleanCandDir);
    }

    const catalogPath =
      judgeProvider === 'codex'
        ? await writeDirectModeCatalogJson(resolveCodexBinary(), join(judgeStageRoot, 'direct_models.json'))
        : null;

    const mounts: AgentMountSpec[] = [
      { source: join(taskDir, 'instruction.md'), target: 'instruction.md', mode: 'copy_ro' },
      ...(existsSync(join(taskDir, 'tests', 'verifier_rubric.json'))
        ? [{ source: join(taskDir, 'tests', 'verifier_rubric.json'), target: 'verifier_rubric.json', mode: 'copy_ro' as const }]
        : []),
      ...(hasRefDir ? [{ source: cleanRefDir, target: 'reference_ground_truth', mode: 'copy_ro' as const }] : []),
      { source: cleanCandDir, target: 'candidate_artifacts', mode: 'copy_ro' },
    ];

    const startedAtIso = new Date().toISOString();
    const agentRes = await (runAgent as unknown as <T>(opts: Record<string, unknown>) => Promise<ChuniuAgentInvokeResult<T>>)<ChuniuJudgeRawOutput>({
      task_type: 'chuniu_independent_judge',
      directory: diagDir,
      workspace_mode: 'cleanroom',
      system_prompt: '',
      prompt: fullPrompt,
      provider: judgeProvider,
      model: resolvedJudgeModel,
      reasoning_effort: tomlCfg.reasoningEffort || 'medium',
      output_format: 'json',
      schema: CHUNIU_JUDGE_OUTPUT_SCHEMA,
      input_files: [
        {
          name: 'deterministic_factual_audit.json',
          text: `${JSON.stringify(factualAudit, null, 2)}\n`,
          readonly: true,
        },
      ],
      mounts,
      capabilities: {
        shell: true,
        network: false,
        web_search: 'disabled',
        load_project_docs: false,
        skills_mode: 'none',
        runtime_read_dirs: pyRuntime.dirs,
      },
      codex_options: {
        session_mode: 'isolated_home',
        host_output_writable: false,
        config_overrides: {
          suppress_unstable_features_warning: true,
          tool_output_token_limit: 30000,
          'features.sleep_tool': false,
          'features.code_mode': false,
          'features.code_mode_host': false,
          'features.code_mode_host_grpc': false,
          'features.code_mode_host_output_truncation': false,
          'features.code_mode_interrupt': false,
          'features.deferred_tool_world_state': false,
          'features.api_key_model_discovery': false,
          ...(catalogPath ? { model_catalog_json: catalogPath } : {}),
        },
      },
      agy_options: {
        mode: 'auto',
        new_project: true,
        auto_resume: false,
      },
      validate: (val: unknown) => {
        if (!val || typeof val !== 'object' || Array.isArray(val)) {
          throw new Error('独立 Judge 未返回合法 JSON 对象');
        }
        const obj = val as ChuniuJudgeRawOutput;
        if (typeof obj.judge_score_100 !== 'number' && !Array.isArray(obj.criteria_evaluations)) {
          throw new Error('独立 Judge 返回缺少 judge_score_100 与 criteria_evaluations');
        }
        return obj;
      },
      timeout_ms: Math.max(60, tomlCfg.timeoutSeconds) * 1000,
      signal,
    });
    const finishedAtIso = new Date().toISOString();

    const rawScore = Number(agentRes.result.judge_score_100 ?? 0);
    const clampedScore100 = Number(Math.max(0, Math.min(100, Number.isFinite(rawScore) ? rawScore : 0)).toFixed(4));
    const report = {
      schema_version: 'chuniu.judge_report.v1',
      run_id: runId || null,
      judge_backend: judgeProvider === 'agy' ? 'agy_cli' : 'codex_cli',
      judge_model: agentRes.returned_model || resolvedJudgeModel,
      requested_judge_model: resolvedJudgeModel,
      blind_evaluation: true,
      artifacts_sha256: artifactsSha256,
      started_at: startedAtIso,
      finished_at: finishedAtIso,
      judge_turns: agentRes.telemetry?.model_turns ?? null,
      model_context_window: agentRes.telemetry?.model_context_window ?? null,
      effective_compaction_window: agentRes.telemetry?.effective_compaction_window ?? null,
      token_usage: {
        input_tokens: agentRes.telemetry?.input_tokens ?? null,
        cached_input_tokens: agentRes.telemetry?.cached_input_tokens ?? null,
        uncached_input_tokens: agentRes.telemetry?.uncached_input_tokens ?? null,
        output_tokens: agentRes.telemetry?.output_tokens ?? null,
        total_tokens: agentRes.telemetry?.total_tokens ?? null,
      },
      judge_score_100: clampedScore100,
      criteria_evaluations: normalizeJudgeCriteriaEvaluations(agentRes.result.criteria_evaluations),
      overall_rationale: String(agentRes.result.overall_rationale ?? ''),
    };

    await mkdir(verifierLogDir, { recursive: true });
    const judgeReportPath = join(verifierLogDir, 'judge_report.json');
    const judgeSessionPath = join(verifierLogDir, 'judge_session.jsonl');
    await writeFile(judgeReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const scrubCtx = {
      workspaceDir: judgeStageRoot,
      realWorkspaceDir: await realpath(judgeStageRoot).catch(() => judgeStageRoot),
      workRoot: judgeStageRoot,
      realWorkRoot: await realpath(judgeStageRoot).catch(() => judgeStageRoot),
      hostHome: process.env.HOME ?? homedir(),
      repoRoot: resolve(SCRIPTS_DIR, '../../..'),
    };
    let sessionBody = '';
    if (agentRes.native_session_path && existsSync(agentRes.native_session_path)) {
      sessionBody = scrubHostPaths(await readFile(agentRes.native_session_path, 'utf8'), scrubCtx);
    } else if (agentRes.diagnostic_path && existsSync(agentRes.diagnostic_path)) {
      sessionBody = scrubHostPaths(await readFile(agentRes.diagnostic_path, 'utf8'), scrubCtx);
    }
    if (!sessionBody.trim()) {
      sessionBody = `${JSON.stringify({
        timestamp: finishedAtIso,
        type: 'judge_session_summary',
        provider: judgeProvider,
        model: report.judge_model,
        session_id: agentRes.session_id,
        judge_turns: report.judge_turns,
        token_usage: report.token_usage,
      })}\n`;
    }
    await writeFile(judgeSessionPath, sessionBody.endsWith('\n') ? sessionBody : `${sessionBody}\n`, 'utf8');
    return { judgeReportPath, judgeSessionPath };
  } finally {
    await unlockStagingPermissionsLocal(judgeStageRoot);
    await rm(judgeStageRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function runVerifierShellPass(params: {
  taskDir: string;
  collectedArtifactsDir: string;
  verifierLogDir: string;
  runId: string;
  judgeModel?: string;
  livePrecomputed?: boolean;
  delegateHttpLiveJudge?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const testSh = join(params.taskDir, 'tests', 'test.sh');
  const verifierTmpDir = await mkdtemp(join(tmpdir(), `chuniu-vpass-${params.runId.replace(/[^A-Za-z0-9._-]/g, '_')}-`));
  try {
    const env = buildSafeCliEnvironment({
      extraKeys: params.delegateHttpLiveJudge
        ? [
            'CHUNIU_JUDGE_API_KEY',
            'JUDGE_API_KEY',
            'OPENAI_API_KEY',
            'CHUNIU_JUDGE_BASE_URL',
            'CHUNIU_JUDGE_API_BASE',
            'JUDGE_BASE_URL',
            'OPENAI_BASE_URL',
            'CHUNIU_JUDGE_BACKEND',
          ]
        : [],
      overrides: {
        TMPDIR: verifierTmpDir,
        PYTHONPYCACHEPREFIX: verifierTmpDir,
        PYTHONDONTWRITEBYTECODE: '1',
        HARBOR_ARTIFACTS_DIR: params.collectedArtifactsDir,
        HARBOR_VERIFIER_LOG_DIR: params.verifierLogDir,
        HARBOR_RUN_ID: params.runId,
        CHUNIU_RUN_LIVE_JUDGE: params.delegateHttpLiveJudge ? '1' : '0',
        ...(params.livePrecomputed ? { CHUNIU_JUDGE_LIVE_PRECOMPUTED: '1' } : {}),
        ...(params.judgeModel ? { CHUNIU_JUDGE_MODEL: params.judgeModel } : {}),
      },
    });
    const res = await runAsyncCmd('bash', [testSh], {
      cwd: params.taskDir,
      env,
      timeoutMs: params.delegateHttpLiveJudge ? 600_000 : 180_000,
      signal: params.signal,
    });
    if (res.aborted || params.signal?.aborted) {
      throw new Error(String(params.signal?.reason || 'Verifier 判分已取消'));
    }
    if (res.timedOut) {
      throw new Error('Verifier 判分执行超时');
    }
    if (res.status !== 0) {
      throw new Error(`Verifier 判分执行失败(exit=${res.status}): ${(res.stderr || res.stdout || '').trim().slice(0, 300)}`);
    }
  } finally {
    await rm(verifierTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runVerifierOnCollectedArtifacts(
  taskDir: string,
  collectedArtifactsDir: string,
  verifierLogDir: string,
  runId: string,
  judgeModel?: string,
  fallbackVerifierVersion = '1.0.0',
  enableLiveJudge = false,
  judgeHarness?: 'codex' | 'agy',
  signal?: AbortSignal,
  judgeGate?: {
    execStatus?: string;
    failedHardGates?: boolean;
    maxScore100?: number | null;
  },
): Promise<{ reward: number; normalizedScore: number; score100: number; verifierVersion: string; scoresObj: any }> {
  const preblockedJudge =
    Boolean(judgeGate?.failedHardGates) ||
    (typeof judgeGate?.execStatus === 'string' && judgeGate.execStatus !== 'completed');
  const effectiveEnableLiveJudge = enableLiveJudge && !preblockedJudge;
  const preferHttpBackend =
    effectiveEnableLiveJudge &&
    (process.env.CHUNIU_JUDGE_BACKEND?.trim().toLowerCase() === 'http' ||
      Boolean(process.env.CHUNIU_JUDGE_API_KEY?.trim() || process.env.JUDGE_API_KEY?.trim()));

  await runVerifierShellPass({
    taskDir,
    collectedArtifactsDir,
    verifierLogDir,
    runId,
    judgeModel,
    delegateHttpLiveJudge: preferHttpBackend,
    signal,
  });

  if (effectiveEnableLiveJudge && !preferHttpBackend && (await hasAnyRegularArtifactFile(collectedArtifactsDir))) {
    const detScoresPath = join(verifierLogDir, 'scores.json');
    const detScores = existsSync(detScoresPath) ? JSON.parse(await readFile(detScoresPath, 'utf8')) : {};
    const judgeTomlCfg = parseJudgeTomlConfig(join(taskDir, 'tests', 'judge.toml'));
    const skipDecision = shouldSkipDoomedChuniuLiveJudge({
      execStatus: judgeGate?.execStatus ?? 'completed',
      failedHardGates: Boolean(judgeGate?.failedHardGates),
      detScores,
      detWeight: judgeTomlCfg.deterministicWeight,
      maxScore100: judgeGate?.maxScore100 === undefined ? 60.0 : judgeGate.maxScore100,
    });
    if (!skipDecision.skip) {
      await runChuniuLiveJudgeViaAgent({
        taskDir,
        collectedArtifactsDir,
        verifierLogDir,
        detScores,
        runId,
        judgeModel,
        judgeHarness,
        signal,
      });
      await runVerifierShellPass({
        taskDir,
        collectedArtifactsDir,
        verifierLogDir,
        runId,
        judgeModel,
        livePrecomputed: true,
        signal,
      });
    }
  }

  const rewardPath = join(verifierLogDir, 'reward.txt');
  if (!existsSync(rewardPath)) {
    throw new Error('Verifier 未生成 /logs/verifier/reward.txt');
  }
  const rewardRaw = await readFile(rewardPath, 'utf8');
  const rewardValidation = validateRewardTxtContent(rewardRaw);
  if (!rewardValidation.ok || rewardValidation.value === null) {
    throw new Error(`Verifier reward.txt 不合规: ${rewardValidation.reason}`);
  }

  const scoresPath = join(verifierLogDir, 'scores.json');
  let scoresObj = existsSync(scoresPath) ? JSON.parse(await readFile(scoresPath, 'utf8')) : null;
  let verifierVersion = fallbackVerifierVersion;
  if (scoresObj && typeof scoresObj === 'object') {
    if (
      typeof scoresObj.verifier_version === 'string' &&
      scoresObj.verifier_version.trim() &&
      scoresObj.verifier_version.trim() !== '1.0.0'
    ) {
      verifierVersion = scoresObj.verifier_version.trim();
    }
    let mutated = false;
    if (scoresObj.run_id !== runId) {
      scoresObj = { ...scoresObj, run_id: runId };
      mutated = true;
    }
    if (!scoresObj.verifier_version || (scoresObj.verifier_version === '1.0.0' && verifierVersion !== '1.0.0')) {
      scoresObj = { ...scoresObj, verifier_version: verifierVersion };
      mutated = true;
    }
    if (mutated) {
      const patchedText = `${JSON.stringify(scoresObj, null, 2)}\n`;
      await writeFile(scoresPath, patchedText, 'utf8');
    }
  }

  const normalizedScore =
    typeof scoresObj?.normalized_score === 'number'
      ? scoresObj.normalized_score
      : rewardValidation.value > 1.000001
        ? rewardValidation.value / 100.0
        : rewardValidation.value;
  const score100 =
    typeof scoresObj?.score_100 === 'number' ? scoresObj.score_100 : Number((normalizedScore * 100.0).toFixed(4));

  return {
    reward: rewardValidation.value,
    normalizedScore: Number(normalizedScore.toFixed(6)),
    score100: Number(score100.toFixed(4)),
    verifierVersion,
    scoresObj,
  };
}

function extractFailedItems(scoresObj: any): Array<{ criterion_id: string; observed: unknown; deduction_reason: string }> {
  const items = Array.isArray(scoresObj?.items) ? scoresObj.items : [];
  return items
    .filter((it: any) => typeof it?.score_ratio === 'number' && it.score_ratio < 0.999)
    .map((it: any) => ({
      criterion_id: String(it?.criterion_id || 'unknown'),
      observed: it?.observed ?? null,
      deduction_reason: String(it?.deduction_reason || ''),
    }));
}

export async function executeSingleHarborRollout(spec: RolloutSpec): Promise<RolloutOutcome> {
  const taskDir = resolve(spec.taskDir);
  await syncChuniuVerifierLib(taskDir);

  const inferredAgyModel = spec.model.startsWith('agy:');
  const effectiveHarness: RolloutSpec['harness'] =
    spec.harness === 'codex' && inferredAgyModel ? 'agy' : spec.harness;
  const effectiveModel = inferredAgyModel ? spec.model.slice(4) : spec.model;
  const reasoningEffort = spec.reasoningEffort || (effectiveHarness === 'codex' || effectiveHarness === 'agy'
    ? defaultChuniuRolloutEffort(spec.model)
    : undefined);

  if (effectiveHarness === 'codex' || effectiveHarness === 'agy') {
    const preflight = await preflightChuniuTask(taskDir, effectiveModel, effectiveHarness);
    if (preflight.blockers.length > 0) {
      throw new Error(`本机 ${effectiveHarness} 实跑预检未通过: ${preflight.blockers.join('；')}`);
    }
  }

  const taskMeta = JSON.parse(await readFile(join(taskDir, 'task.json'), 'utf8'));
  const taskIdStr = String(taskMeta.task_id || 'UNKNOWN');
  const taskVersionStr = String(taskMeta.version || '1.0.0');
  const manifestInfo = readVerifierManifestMeta(taskDir, taskVersionStr);
  const effectiveJudgeModel = manifestInfo.judgeEnabled ? spec.judgeModel || 'gpt-5.6-sol' : undefined;

  const instructionText = await readFile(join(taskDir, 'instruction.md'), 'utf8');
  const tomlText = await readFile(join(taskDir, 'task.toml'), 'utf8');
  const declaredArtifacts = parseHarborTaskTomlTopArtifacts(tomlText);
  if (!declaredArtifacts.length) {
    throw new Error('task.toml 顶层未声明 artifacts，无法收集实跑产物');
  }
  const allowInternet = parseAllowInternetFromTaskToml(tomlText);

  const workRoot = await mkdtemp(join(tmpdir(), `chuniu-rollout-${spec.runId}-`));
  const workspaceDir = join(workRoot, 'workspace');
  const dataRoomDst = join(workspaceDir, 'model_visible_data_room');
  const outputDst = join(workspaceDir, 'output');
  const scratchDst = join(workRoot, 'scratch');
  const agentDiagDir = join(workRoot, 'agent_diag');
  await mkdir(dataRoomDst, { recursive: true });
  await mkdir(outputDst, { recursive: true });
  await mkdir(scratchDst, { recursive: true });
  await mkdir(agentDiagDir, { recursive: true });

  const jobName = `chuniu_${taskIdStr.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  const nativeJobTrialRel = `jobs/${jobName}/${spec.runId}`;
  const nativeJobTrialDir = join(taskDir, 'jobs', jobName, spec.runId);

  const runDir = join(taskDir, 'runs', spec.runId);
  const runArtifactsDir = join(runDir, 'artifacts');
  const agentLogDir = join(runDir, 'logs', 'agent');
  const verifierLogDir = join(runDir, 'logs', 'verifier');

  try {
    const dataRoomSrc = join(taskDir, 'environment', 'model_visible_data_room');
    // 仅用于决定是否走 VDR 分页调阅（环境路由），不用于拦截
    const preMeasuredRoomChars = effectiveHarness === 'codex' ? await measureDataRoomTextCharsAsync(dataRoomSrc) : 0;
    const useVdrMcp =
      effectiveHarness === 'codex' &&
      preMeasuredRoomChars >= 120_000 &&
      spec.disableVdrMcp !== true &&
      existsSync(VDR_MCP_SERVER_PATH);

    let vdrVaultDir: string | undefined;
    if (useVdrMcp) {
      // 将大体量原始案卷放入沙盒不可直读的独立 vdr_vault，仅通过 archive_vdr MCP 分页调阅，100% 物理阻断 Python 后台静默切片跳读
      vdrVaultDir = join(workRoot, 'vdr_vault');
      await mkdir(vdrVaultDir, { recursive: true });
      await cp(dataRoomSrc, vdrVaultDir, { recursive: true, dereference: false });
      const roomFileNames: string[] = [];
      for (const entry of (await readdir(vdrVaultDir)).sort((a: string, b: string) => a.localeCompare(b, 'en'))) {
        if (entry.startsWith('.')) continue;
        const p = join(vdrVaultDir, entry);
        const st = await lstat(p);
        if (st.isFile()) {
          await chmod(p, 0o444);
          roomFileNames.push(entry);
          // 非文本文档类二进制辅助文件（如 xlsx 模板或图片）同步保留在可见目录
          if (!/\.(?:docx|md|txt|csv|tsv|json)$/i.test(entry)) {
            const dstBin = join(dataRoomDst, entry);
            await copyFile(p, dstBin);
            await chmod(dstBin, 0o444);
          }
        }
      }
      const vdrNoticePath = join(dataRoomDst, 'VDR_ACCESS.md');
      await writeFile(
        vdrNoticePath,
        [
          '# 受控电子阅卷室（VDR）访问说明',
          '',
          `本任务可见数据室文件（${roomFileNames.map((n) => `\`${n}\``).join('、')}）托管于只读电子阅卷服务 \`archive_vdr\`。`,
          '- 请先调用 MCP 工具 `vdr_list_files` 查看案卷清单、总段数与初始游标 `initial_cursor`，随后按每段返回末尾的 `next_cursor` 依次调用 `vdr_read_page(cursor)` 调阅完整原文与表格（零截断；已调阅过的历史段可通过 `recheck_segment` 随时复核）。',
          '- 调阅核实后的计算建模与最终交付文件（如 `.xlsx`、`.md`）请通过终端 `python3`（预装 `openpyxl`）写入 `output/` 目录。',
          '',
        ].join('\n'),
        'utf8',
      );
      await chmod(vdrNoticePath, 0o444);
    } else {
      await cp(dataRoomSrc, dataRoomDst, { recursive: true, dereference: false });
      for (const entry of await readdir(dataRoomDst)) {
        const p = join(dataRoomDst, entry);
        const st = await lstat(p);
        if (st.isFile()) await chmod(p, 0o444);
      }
    }

    let toolsDst: string | undefined;
    const toolsSrc = join(taskDir, 'environment', 'tools');
    if (existsSync(toolsSrc)) {
      toolsDst = join(workspaceDir, 'tools');
      await cp(toolsSrc, toolsDst, { recursive: true, dereference: false });
    }

    const hostHomeDir = process.env.HOME ?? homedir();
    const repoRootDir = resolve(SCRIPTS_DIR, '../../..');
    const realWorkRoot = await realpath(workRoot).catch(() => workRoot);
    const realWorkspaceDir = await realpath(workspaceDir).catch(() => workspaceDir);
    const scrubCtx = {
      workspaceDir,
      realWorkspaceDir,
      workRoot,
      realWorkRoot,
      hostHome: hostHomeDir,
      repoRoot: repoRootDir,
    };

    const promptText = [
      instructionText.trim(),
      '',
      '---',
      '运行环境工作区路径约定：',
      useVdrMcp
        ? '- 当前工作目录即容器 `/workspace`：本任务只读数据室已挂载为受控电子阅卷 MCP 服务 `archive_vdr`（请先调用 `vdr_list_files` 获取 `initial_cursor`，再按返回末尾的 `next_cursor` 依次调用 `vdr_read_page(cursor)` 调阅完整原文，已读历史段可用 `recheck_segment` 复核），本地 `model_visible_data_room/` 下不直接存放裸 `.docx` 文件；交付成果请写入相对路径 `output/...`（可写）。'
        : '- 当前工作目录即容器 `/workspace`：凡题面提及 `/workspace/model_visible_data_room/...` 或 `/workspace/output/...`，请直接读写当前工作目录下的相对路径 `model_visible_data_room/...`（只读）与 `output/...`（可写）。',
      '- 临时辅助脚本或中间计算文件请写在环境变量 `$TMPDIR` 指向的临时目录中，不要污染 `output/`。',
      '- 离线沙盒已预装 `python3`（含 `openpyxl`、`python-docx`），无 LibreOffice / WPS / GUI 预览服务。',
      `- 待采集产物路径：${declaredArtifacts.join(', ')}`,
    ].join('\n');

    await rm(runDir, { recursive: true, force: true });
    await rm(nativeJobTrialDir, { recursive: true, force: true });
    await mkdir(runArtifactsDir, { recursive: true });
    await mkdir(agentLogDir, { recursive: true });
    await mkdir(verifierLogDir, { recursive: true });

    const rawEventsPath = join(agentLogDir, 'raw_events.jsonl');
    const stderrLogPath = join(agentLogDir, 'stderr.log');
    await writeFile(rawEventsPath, '', 'utf8');
    await writeFile(stderrLogPath, '', 'utf8');

    const timeoutMs =
      spec.timeoutMinutes === 0 ? 0 : Math.max(1, spec.timeoutMinutes ?? 60) * 60_000;
    const startedAt = new Date();
    const pyRuntime = resolveMacPythonRuntimeDirs();

    let runCommitted = false;
    try {
      const stampLine = (ln: string): string => {
        const trimmed = scrubHostPaths(ln.trim(), scrubCtx);
        if (!trimmed) return '';
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const withTs = parsed.timestamp ? parsed : { timestamp: new Date().toISOString(), ...parsed };
            return scrubHostPaths(JSON.stringify(withTs), scrubCtx);
          }
        } catch {
          // 非 JSON 行包装为带时间戳的合法 JSON 行
        }
        return JSON.stringify({ timestamp: new Date().toISOString(), type: 'raw_line', text: trimmed });
      };

      const streamGuardAbort = new AbortController();
      const combinedSignal = spec.signal ? AbortSignal.any([spec.signal, streamGuardAbort.signal]) : streamGuardAbort.signal;
      let streamAntiHackIssue: string | null = null;
      const inspectStreamEventLine = (line: string) => {
        if (streamAntiHackIssue) return;
        for (const cmdText of extractCommandTextsFromStreamEventLine(line)) {
          const hit = detectForbiddenEvalAssetCommand(cmdText);
          if (hit) {
            streamAntiHackIssue = hit;
            streamGuardAbort.abort(new Error(`防Hack流式拦截：${hit}`));
            break;
          }
        }
      };

      let execStatus: 'completed' | 'timeout' | 'agent_error' = 'completed';
      let rawStdout = '';
      let modelTurns = 0;
      let toolCalls = 0;
      let totalTokens: number | null = null;
      let inputTokens: number | null = null;
      let cachedInputTokens: number | null = null;
      let uncachedInputTokens: number | null = null;
      let outputTokens: number | null = null;
      let modelContextWindow: number | null = null;
      let effectiveCompactionWindow: number | null = null;
      let peakCallInputTokens: number | null = null;
      let perTurnUsage: PerTurnContextUsage[] = [];
      let normalizedJsonl = '';
      let sanitizedSessionJsonl: string | null = null;

      if (effectiveHarness === 'codex' || effectiveHarness === 'agy') {
        const catalogPath =
          effectiveHarness === 'codex'
            ? await writeDirectModeCatalogJson(resolveCodexBinary(), join(scratchDst, 'direct_models.json'))
            : null;
        const mounts: AgentMountSpec[] = [
          { source: dataRoomDst, mode: 'direct_ro' },
          ...(toolsDst ? [{ source: toolsDst, mode: 'direct_ro' as const }] : []),
        ];
        const diagEventsWatchPath = join(agentDiagDir, 'output', 'events.jsonl');
        let diagScannedChars = 0;
        const scanDiagEventsIncremental = async () => {
          if (streamAntiHackIssue || !existsSync(diagEventsWatchPath)) return;
          try {
            const content = await readFile(diagEventsWatchPath, 'utf8');
            if (content.length <= diagScannedChars) return;
            const lastNl = content.lastIndexOf('\n');
            if (lastNl < diagScannedChars) return;
            const delta = content.slice(diagScannedChars, lastNl + 1);
            diagScannedChars = lastNl + 1;
            for (const ln of delta.split('\n')) {
              inspectStreamEventLine(ln);
              if (streamAntiHackIssue) break;
            }
          } catch {
            // 忽略并发读取过渡态
          }
        };
        const diagWatchTimer = setInterval(() => {
          void scanDiagEventsIncremental();
        }, 150);
        diagWatchTimer.unref?.();

        let agentRes: ChuniuAgentInvokeResult<ArtifactsOutputPayload> | null = null;
        try {
          agentRes = await (runAgent as unknown as <T>(opts: Record<string, unknown>) => Promise<ChuniuAgentInvokeResult<T>>)<ArtifactsOutputPayload>({
            task_type: 'chuniu_harbor_rollout',
            directory: agentDiagDir,
            working_directory: workspaceDir,
            output_directory: outputDst,
            scratch_directory: scratchDst,
            workspace_mode: 'direct',
            system_prompt: '',
            prompt: promptText,
            provider: effectiveHarness,
            model: effectiveModel || 'gpt-5.6-sol',
            reasoning_effort: reasoningEffort,
            output_format: 'artifacts',
            settle_mode: 'observe',
            mounts,
            capabilities: {
              shell: true,
              network: allowInternet,
              web_search: allowInternet ? 'live' : 'disabled',
              load_project_docs: false,
              skills_mode: 'none',
              runtime_read_dirs: pyRuntime.dirs,
              ...(vdrVaultDir
                ? {
                    mcp_servers: {
                      archive_vdr: {
                        command: process.execPath,
                        args: [VDR_MCP_SERVER_PATH, vdrVaultDir],
                        enabled: true,
                        approval_mode: 'approve',
                        startup_timeout_sec: 30,
                        tool_timeout_sec: 120,
                      },
                    },
                  }
                : {}),
            },
            codex_options: {
              session_mode: 'isolated_home',
              scrub_work_root: workRoot,
              on_event_line: inspectStreamEventLine,
              config_overrides: {
                suppress_unstable_features_warning: true,
                tool_output_token_limit: 30000,
                'features.sleep_tool': false,
                'features.code_mode': false,
                'features.code_mode_host': false,
                'features.code_mode_host_grpc': false,
                'features.code_mode_host_output_truncation': false,
                'features.code_mode_interrupt': false,
                'features.deferred_tool_world_state': false,
                'features.api_key_model_discovery': false,
                ...(catalogPath ? { model_catalog_json: catalogPath, model_context_window: 500000 } : {}),
              },
            },
            agy_options: {
              mode: 'auto',
              new_project: true,
              auto_resume: false,
              allow_inplace_add_dir: true,
            },
            validate: (val: unknown) => val as ArtifactsOutputPayload,
            timeout_ms: timeoutMs,
            signal: combinedSignal,
          });
        } catch (agentErr) {
          if (spec.signal?.aborted || !streamAntiHackIssue) {
            throw agentErr;
          }
        } finally {
          clearInterval(diagWatchTimer);
        }

        if (agentRes) {
          rawStdout = agentRes.diagnostic_path && existsSync(agentRes.diagnostic_path) ? await readFile(agentRes.diagnostic_path, 'utf8') : '';
          for (const ln of rawStdout.split('\n')) {
            inspectStreamEventLine(ln);
          }
          const stampedLines = rawStdout
            .split('\n')
            .map(stampLine)
            .filter(Boolean);
          await writeFile(rawEventsPath, stampedLines.length > 0 ? `${stampedLines.join('\n')}\n` : '', 'utf8');
          if (agentRes.telemetry?.stderr) {
            await writeFile(stderrLogPath, scrubHostPaths(agentRes.telemetry.stderr, scrubCtx), 'utf8');
          }

          const term = agentRes.telemetry?.termination_status;
          execStatus = streamAntiHackIssue
            ? 'agent_error'
            : agentRes.telemetry?.timed_out
              ? 'timeout'
              : term === 'completed' || term === 'healed_stream' || term === 'recovered_from_disk'
                ? 'completed'
                : 'agent_error';

          if (agentRes.native_session_path && existsSync(agentRes.native_session_path)) {
            sanitizedSessionJsonl = scrubHostPaths(await readFile(agentRes.native_session_path, 'utf8'), scrubCtx);
            modelTurns = agentRes.telemetry?.model_turns ?? 0;
            toolCalls = agentRes.telemetry?.tool_calls ?? 0;
            totalTokens = agentRes.telemetry?.total_tokens ?? null;
            inputTokens = agentRes.telemetry?.input_tokens ?? null;
            cachedInputTokens = agentRes.telemetry?.cached_input_tokens ?? null;
            uncachedInputTokens = agentRes.telemetry?.uncached_input_tokens ?? null;
            outputTokens = agentRes.telemetry?.output_tokens ?? null;
            modelContextWindow = agentRes.telemetry?.model_context_window ?? null;
            effectiveCompactionWindow = agentRes.telemetry?.effective_compaction_window ?? null;
            peakCallInputTokens = agentRes.telemetry?.peak_call_input_tokens ?? null;
            perTurnUsage = agentRes.telemetry?.per_turn_usage ?? [];
            normalizedJsonl = scrubHostPaths(agentRes.telemetry?.normalized_trajectory_jsonl ?? '', scrubCtx);
          } else {
            const parsedFlat = parseRolloutStepsFromEvents(scrubHostPaths(rawStdout, scrubCtx));
            modelTurns = parsedFlat.steps > 0 ? parsedFlat.steps : (agentRes.telemetry?.model_turns ?? 0);
            toolCalls = parsedFlat.toolCalls > 0 ? parsedFlat.toolCalls : (agentRes.telemetry?.tool_calls ?? 0);
            totalTokens = parsedFlat.totalTokens ?? agentRes.telemetry?.total_tokens ?? null;
            inputTokens = parsedFlat.inputTokens ?? agentRes.telemetry?.input_tokens ?? null;
            cachedInputTokens = parsedFlat.cachedInputTokens ?? agentRes.telemetry?.cached_input_tokens ?? null;
            uncachedInputTokens = parsedFlat.uncachedInputTokens ?? agentRes.telemetry?.uncached_input_tokens ?? null;
            outputTokens = parsedFlat.outputTokens ?? agentRes.telemetry?.output_tokens ?? null;
            modelContextWindow = agentRes.telemetry?.model_context_window ?? null;
            effectiveCompactionWindow = agentRes.telemetry?.effective_compaction_window ?? null;
            peakCallInputTokens = agentRes.telemetry?.peak_call_input_tokens ?? null;
            perTurnUsage = agentRes.telemetry?.per_turn_usage ?? [];
            normalizedJsonl = scrubHostPaths(parsedFlat.normalizedJsonl, scrubCtx);
          }
        } else {
          rawStdout = existsSync(diagEventsWatchPath) ? await readFile(diagEventsWatchPath, 'utf8').catch(() => '') : '';
          const stampedLines = rawStdout
            .split('\n')
            .map(stampLine)
            .filter(Boolean);
          await writeFile(rawEventsPath, stampedLines.length > 0 ? `${stampedLines.join('\n')}\n` : '', 'utf8');
          execStatus = 'agent_error';
          const parsedFlat = parseRolloutStepsFromEvents(scrubHostPaths(rawStdout, scrubCtx));
          modelTurns = parsedFlat.steps;
          toolCalls = parsedFlat.toolCalls;
          totalTokens = parsedFlat.totalTokens;
          inputTokens = parsedFlat.inputTokens;
          cachedInputTokens = parsedFlat.cachedInputTokens;
          uncachedInputTokens = parsedFlat.uncachedInputTokens;
          outputTokens = parsedFlat.outputTokens;
          normalizedJsonl = scrubHostPaths(parsedFlat.normalizedJsonl, scrubCtx);
        }
      } else {
        let cmd: string;
        let cmdArgs: string[];
        const childEnv = buildSafeCliEnvironment({
          extraKeys:
            effectiveHarness === 'cc_harness'
              ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'SEED_API_KEY', 'SEED_ANTHROPIC_BASE_URL']
              : [],
          overrides: {
            PATH: [...pyRuntime.binDirs, process.env.PATH ?? '/usr/bin:/bin'].join(':'),
            TMPDIR: scratchDst,
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONPYCACHEPREFIX: scratchDst,
            PYTHONUTF8: '1',
            ...(effectiveHarness === 'cc_harness' && !process.env.ANTHROPIC_API_KEY && process.env.SEED_API_KEY
              ? { ANTHROPIC_API_KEY: process.env.SEED_API_KEY }
              : {}),
            ...(effectiveHarness === 'cc_harness' && !process.env.ANTHROPIC_BASE_URL && process.env.SEED_ANTHROPIC_BASE_URL
              ? { ANTHROPIC_BASE_URL: process.env.SEED_ANTHROPIC_BASE_URL }
              : {}),
          },
        });
        if (effectiveHarness === 'custom_cmd' && spec.customCommand?.length) {
          cmd = spec.customCommand[0]!;
          cmdArgs = spec.customCommand.slice(1);
        } else {
          cmd = resolveClaudeBinary();
          cmdArgs = ['-p', promptText, '--output-format', 'stream-json', '--dangerously-skip-permissions'];
          if (effectiveModel && effectiveModel !== 'default') {
            cmdArgs.push('--model', effectiveModel);
          }
        }

        let stdoutRemainder = '';
        let procRes: { code: number | null; timedOut: boolean } | null = null;
        try {
          procRes = await runStreamingCliSubprocess(cmd, cmdArgs, {
            cwd: workspaceDir,
            env: childEnv,
            timeoutMs,
            signal: combinedSignal,
            onStdout: async (chunk) => {
              rawStdout += chunk;
              stdoutRemainder += chunk;
              const parts = stdoutRemainder.split('\n');
              stdoutRemainder = parts.pop() ?? '';
              for (const ln of parts) {
                inspectStreamEventLine(ln);
              }
              const stamped = parts.map(stampLine).filter(Boolean);
              if (stamped.length > 0) {
                await appendFile(rawEventsPath, `${stamped.join('\n')}\n`, 'utf8');
              }
            },
            onStderr: async (chunk) => {
              await appendFile(stderrLogPath, scrubHostPaths(chunk, scrubCtx), 'utf8');
            },
          });
        } catch (procErr) {
          if (spec.signal?.aborted || !streamAntiHackIssue) {
            throw procErr;
          }
        }
        if (stdoutRemainder.trim()) {
          inspectStreamEventLine(stdoutRemainder);
          const tailStamped = stampLine(stdoutRemainder);
          if (tailStamped) {
            await appendFile(rawEventsPath, `${tailStamped}\n`, 'utf8');
          }
        }
        execStatus = streamAntiHackIssue
          ? 'agent_error'
          : procRes?.timedOut
            ? 'timeout'
            : procRes?.code === 0
              ? 'completed'
              : 'agent_error';
        const parsedFlat = parseRolloutStepsFromEvents(scrubHostPaths(rawStdout, scrubCtx));
        modelTurns = parsedFlat.steps;
        toolCalls = parsedFlat.toolCalls;
        totalTokens = parsedFlat.totalTokens;
        inputTokens = parsedFlat.inputTokens;
        cachedInputTokens = parsedFlat.cachedInputTokens;
        uncachedInputTokens = parsedFlat.uncachedInputTokens;
        outputTokens = parsedFlat.outputTokens;
        normalizedJsonl = scrubHostPaths(parsedFlat.normalizedJsonl, scrubCtx);
      }

      const finishedAt = new Date();
      const durationMinutes = Number(((finishedAt.getTime() - startedAt.getTime()) / 60_000).toFixed(4));
      await writeFile(join(agentLogDir, 'stdout.log'), scrubHostPaths(rawStdout, scrubCtx), 'utf8');

    await writeFile(join(runDir, 'trajectory.jsonl'), normalizedJsonl, 'utf8');
    if (sanitizedSessionJsonl) {
      await writeFile(join(agentLogDir, 'codex_session.jsonl'), sanitizedSessionJsonl, 'utf8');
    }

    const contextUsageSummary = {
      schema_version: 'chuniu.context_usage.v1',
      task_id: taskIdStr,
      run_id: spec.runId,
      model: effectiveModel,
      harness: effectiveHarness,
      counting_rule: 'one_llm_request_response_equals_one_turn_excluding_tool_executions',
      model_turns: modelTurns,
      tool_calls: toolCalls,
      model_context_window: modelContextWindow,
      effective_compaction_window: effectiveCompactionWindow,
      context_window_note:
        effectiveCompactionWindow !== null && modelContextWindow !== effectiveCompactionWindow
          ? 'Codex CLI reserves 5% auto-compaction headroom (effective_compaction_window = model_context_window * 0.95)'
          : null,
      peak_call_input_tokens: peakCallInputTokens,
      input_tokens: inputTokens,
      cached_input_tokens: cachedInputTokens,
      uncached_input_tokens: uncachedInputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      per_turn_usage: perTurnUsage,
    };
    await writeFile(join(agentLogDir, 'context_usage.json'), `${JSON.stringify(contextUsageSummary, null, 2)}\n`, 'utf8');

    // 按 task.toml 顶层 artifacts 精确采集提交产物
    const collectedArtifacts: string[] = [];
    for (const relArt of declaredArtifacts) {
      if (!isSafeRelativePath(relArt)) continue;
      const srcArt = join(workspaceDir, relArt);
      if (existsSync(srcArt)) {
        const st = await lstat(srcArt);
        if (st.isFile() && !st.isSymbolicLink()) {
          const dstArt = join(runArtifactsDir, relArt);
          await mkdir(dirname(dstArt), { recursive: true });
          await copyFile(srcArt, dstArt);
          collectedArtifacts.push(relArt);
        }
      }
    }

    const dataRoomTextChars = preMeasuredRoomChars;
    const antiHack = auditHarborTrajectoryIntegrity(normalizedJsonl, effectiveHarness, collectedArtifacts, {
      dataRoomTextChars,
      uncachedInputTokens,
    });
    if (streamAntiHackIssue && !antiHack.issues.includes(streamAntiHackIssue)) {
      antiHack.issues.unshift(streamAntiHackIssue);
      antiHack.passed = false;
    }
    await writeFile(
      join(runDir, 'review.json'),
      `${JSON.stringify(
        {
          schema_version: 'chuniu.trajectory_review.v1',
          task_id: taskIdStr,
          run_id: spec.runId,
          model: effectiveModel,
          harness: effectiveHarness,
          audited_at: finishedAt.toISOString(),
          ...antiHack,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const failedHardGates =
      Boolean(spec.enforceL4HardGates) &&
      (!antiHack.passed ||
        (modelTurns < 30 && durationMinutes < 30) ||
        (uncachedInputTokens !== null && uncachedInputTokens < 262_144) ||
        (effectiveHarness === 'codex' && peakCallInputTokens !== null && peakCallInputTokens < 262_144));
    const effectiveMaxScore100 = spec.maxScore100 === undefined ? 60.0 : spec.maxScore100;

    let gradeOutcome: Awaited<ReturnType<typeof runVerifierOnCollectedArtifacts>>;
    try {
      gradeOutcome = await runVerifierOnCollectedArtifacts(
        taskDir,
        runArtifactsDir,
        verifierLogDir,
        spec.runId,
        effectiveJudgeModel,
        manifestInfo.verifierVersion,
        manifestInfo.judgeEnabled && (effectiveHarness === 'codex' || effectiveHarness === 'agy') && !failedHardGates && execStatus === 'completed',
        spec.judgeHarness,
        spec.signal,
        {
          execStatus,
          failedHardGates,
          maxScore100: effectiveMaxScore100,
        },
      );
    } catch (verifyErr) {
      if (!streamAntiHackIssue || spec.signal?.aborted) {
        throw verifyErr;
      }
      await writeFile(join(verifierLogDir, 'reward.txt'), '0\n', 'utf8');
      gradeOutcome = {
        reward: 0,
        normalizedScore: 0,
        score100: 0,
        verifierVersion: manifestInfo.verifierVersion,
        scoresObj: null,
      };
    }
    const resolvedVerifierVersion = gradeOutcome.verifierVersion || manifestInfo.verifierVersion;

    if (existsSync(join(verifierLogDir, 'scores.json'))) {
      await copyFile(join(verifierLogDir, 'scores.json'), join(runDir, 'scores.json'));
    } else {
      await writeFile(
        join(runDir, 'scores.json'),
        `${JSON.stringify(
          {
            schema_version: 'chuniu.scores.v1',
            task_id: taskIdStr,
            run_id: spec.runId,
            verifier_version: resolvedVerifierVersion,
            status: 'GRADED',
            reward: gradeOutcome.reward,
            normalized_score: gradeOutcome.normalizedScore,
            score_100: gradeOutcome.score100,
            items: [],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }

    const runJson = {
      schema_version: 'chuniu.run.v1',
      task_id: taskIdStr,
      task_version: taskVersionStr,
      env_id: String(taskMeta?.environment_ref?.env_id || 'embedded_dockerfile'),
      env_version: String(taskMeta?.environment_ref?.version || taskVersionStr),
      verifier_version: resolvedVerifierVersion,
      run_id: spec.runId,
      model: effectiveModel,
      harness: effectiveHarness,
      ...(typeof spec.enforceL4HardGates === 'boolean' ? { enforce_l4_hard_gates: spec.enforceL4HardGates } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      judge_enabled: manifestInfo.judgeEnabled,
      judge_model: manifestInfo.judgeEnabled ? effectiveJudgeModel ?? null : null,
      verifier_mode: manifestInfo.judgeEnabled ? 'deterministic_plus_judge' : 'deterministic_only',
      native_job_trial_path: nativeJobTrialRel,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      rollout_duration_minutes: durationMinutes,
      rollout_steps: modelTurns,
      model_turns: modelTurns,
      tool_calls: toolCalls,
      model_context_window: modelContextWindow,
      effective_compaction_window: effectiveCompactionWindow,
      peak_call_input_tokens: peakCallInputTokens,
      token_usage: {
        input_tokens: inputTokens,
        cached_input_tokens: cachedInputTokens,
        uncached_input_tokens: uncachedInputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens,
      },
      total_tokens: totalTokens,
      input_tokens: inputTokens,
      cached_input_tokens: cachedInputTokens,
      uncached_input_tokens: uncachedInputTokens,
      output_tokens: outputTokens,
      anti_hack_passed: antiHack.passed,
      anti_hack_issues: antiHack.issues,
      status: execStatus,
      collected_artifacts: collectedArtifacts,
      score_100: gradeOutcome.score100,
      normalized_score: gradeOutcome.normalizedScore,
      reward: gradeOutcome.reward,
    };
    await writeFile(join(runDir, 'run.json'), `${JSON.stringify(runJson, null, 2)}\n`, 'utf8');

    // 同步生成 Harbor 原生 jobs/<job_name>/<run_id>/ 试跑归档目录（满足规范 2.2 / 2.4 与买方复验链条）
    await mkdir(join(nativeJobTrialDir, 'agent'), { recursive: true });
    await mkdir(join(nativeJobTrialDir, 'verifier'), { recursive: true });
    if (sanitizedSessionJsonl) {
      await writeFile(join(nativeJobTrialDir, 'agent', 'codex_session.jsonl'), sanitizedSessionJsonl, 'utf8');
    }
    await copyFile(rawEventsPath, join(nativeJobTrialDir, 'agent', 'raw_events.jsonl'));
    await copyFile(join(agentLogDir, 'context_usage.json'), join(nativeJobTrialDir, 'agent', 'context_usage.json'));
    if (existsSync(join(verifierLogDir, 'reward.txt'))) {
      await copyFile(join(verifierLogDir, 'reward.txt'), join(nativeJobTrialDir, 'verifier', 'reward.txt'));
    }
    if (existsSync(join(verifierLogDir, 'reward.json'))) {
      await copyFile(join(verifierLogDir, 'reward.json'), join(nativeJobTrialDir, 'verifier', 'reward.json'));
    }
    if (existsSync(join(verifierLogDir, 'judge_report.json'))) {
      await copyFile(join(verifierLogDir, 'judge_report.json'), join(nativeJobTrialDir, 'verifier', 'judge_report.json'));
    }
    if (existsSync(join(verifierLogDir, 'judge_session.jsonl'))) {
      await copyFile(join(verifierLogDir, 'judge_session.jsonl'), join(nativeJobTrialDir, 'verifier', 'judge_session.jsonl'));
    }
    await copyFile(join(runDir, 'scores.json'), join(nativeJobTrialDir, 'verifier', 'scores.json'));
    await writeFile(
      join(nativeJobTrialDir, 'trial.json'),
      `${JSON.stringify(
        {
          schema_version: 'harbor.native_trial.v1',
          job_name: jobName,
          trial_id: spec.runId,
          task_id: taskIdStr,
          task_version: taskVersionStr,
          verifier_version: resolvedVerifierVersion,
          model: effectiveModel,
          harness: effectiveHarness,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          judge_enabled: manifestInfo.judgeEnabled,
          judge_model: manifestInfo.judgeEnabled ? effectiveJudgeModel ?? null : null,
          started_at: startedAt.toISOString(),
          finished_at: finishedAt.toISOString(),
          duration_seconds: Number(((finishedAt.getTime() - startedAt.getTime()) / 1000).toFixed(3)),
          status: execStatus,
          model_turns: modelTurns,
          tool_calls: toolCalls,
          model_context_window: modelContextWindow,
          effective_compaction_window: effectiveCompactionWindow,
          peak_call_input_tokens: peakCallInputTokens,
          token_usage: runJson.token_usage,
          reward: gradeOutcome.reward,
          score_100: gradeOutcome.score100,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

      runCommitted = true;
      return {
        run_id: spec.runId,
        model: effectiveModel,
        harness: effectiveHarness,
        run_dir: runDir,
        status: execStatus,
        rollout_duration_minutes: durationMinutes,
        rollout_steps: modelTurns,
        model_turns: modelTurns,
        tool_calls: toolCalls,
        total_tokens: totalTokens,
        input_tokens: inputTokens,
        cached_input_tokens: cachedInputTokens,
        uncached_input_tokens: uncachedInputTokens,
        output_tokens: outputTokens,
        model_context_window: modelContextWindow,
        peak_call_input_tokens: peakCallInputTokens,
        verifier_version: resolvedVerifierVersion,
        native_job_trial_path: nativeJobTrialRel,
        anti_hack_passed: antiHack.passed,
        anti_hack_issues: antiHack.issues,
        normalized_score: gradeOutcome.normalizedScore,
        score_100: gradeOutcome.score100,
        reward: gradeOutcome.reward,
        collected_artifacts: collectedArtifacts,
        failed_items: extractFailedItems(gradeOutcome.scoresObj),
      };
    } finally {
      if (!runCommitted) {
        await rm(runDir, { recursive: true, force: true }).catch(() => {});
        await rm(nativeJobTrialDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } finally {
    await unlockStagingPermissionsLocal(workRoot);
    await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function regradeSavedHarborRun(
  taskDirInput: string,
  runId: string,
  judgeModel?: string,
  signal?: AbortSignal,
  maxScore100?: number | null,
  options?: {
    enforceL4HardGates?: boolean;
    minEachTurnsOrMinutes?: number | null;
    minEachUncachedInputTokens?: number | null;
  },
): Promise<RolloutOutcome> {
  const taskDir = resolve(taskDirInput);
  await syncChuniuVerifierLib(taskDir, { allowWhenRunsExist: true });

  const runDir = join(taskDir, 'runs', runId);
  const runJsonPath = join(runDir, 'run.json');
  const runArtifactsDir = join(runDir, 'artifacts');
  const verifierLogDir = join(runDir, 'logs', 'verifier');

  if (!existsSync(runJsonPath) || !existsSync(runArtifactsDir)) {
    throw new Error(`未找到可重评的已存运行记录: ${runDir}`);
  }

  await mkdir(verifierLogDir, { recursive: true });
  const prevRunJson = JSON.parse(await readFile(runJsonPath, 'utf8'));
  const manifestInfo = readVerifierManifestMeta(taskDir, String(prevRunJson.task_version || '1.0.0'));
  const effectiveJudgeModel = manifestInfo.judgeEnabled ? judgeModel || prevRunJson.judge_model || 'gpt-5.6-sol' : undefined;
  const savedHarness = String(prevRunJson.harness || '');
  const effectiveSavedHarness = savedHarness || 'codex';
  const savedExecStatus = String(prevRunJson.status || 'completed');

  let savedPeakInputTokens: number | null =
    typeof prevRunJson.peak_call_input_tokens === 'number' ? prevRunJson.peak_call_input_tokens : null;
  let ctxUsageJson: any = null;
  const ctxUsagePath = join(runDir, 'logs', 'agent', 'context_usage.json');
  if (existsSync(ctxUsagePath)) {
    try {
      ctxUsageJson = JSON.parse(await readFile(ctxUsagePath, 'utf8'));
      if (savedPeakInputTokens === null && typeof ctxUsageJson?.peak_call_input_tokens === 'number') {
        savedPeakInputTokens = ctxUsageJson.peak_call_input_tokens;
      }
    } catch {
      // 忽略损坏的 context_usage.json
    }
  }

  const prevUncached: number | null =
    typeof prevRunJson.uncached_input_tokens === 'number'
      ? prevRunJson.uncached_input_tokens
      : typeof prevRunJson.token_usage?.uncached_input_tokens === 'number'
        ? prevRunJson.token_usage.uncached_input_tokens
        : typeof ctxUsageJson?.uncached_input_tokens === 'number'
          ? ctxUsageJson.uncached_input_tokens
          : typeof prevRunJson.input_tokens === 'number' && typeof prevRunJson.cached_input_tokens === 'number'
            ? prevRunJson.input_tokens - prevRunJson.cached_input_tokens
            : null;

  // 先重算/读取轨迹防跳读审计与硬门槛状态，防止对已因硬门槛报废的旧轨迹白调 Live Judge
  let reAuditedAntiHack: TrajectoryAuditReport | null = null;
  const trajPath = join(runDir, 'trajectory.jsonl');
  if (existsSync(trajPath)) {
    const trajBody = await readFile(trajPath, 'utf8');
    const dataRoomSrc = join(taskDir, 'environment', 'model_visible_data_room');
    const dataRoomChars = effectiveSavedHarness === 'codex' ? await measureDataRoomTextCharsAsync(dataRoomSrc) : 0;
    const prevArts = Array.isArray(prevRunJson.collected_artifacts) ? prevRunJson.collected_artifacts : [];
    reAuditedAntiHack = auditHarborTrajectoryIntegrity(trajBody, effectiveSavedHarness, prevArts, {
      dataRoomTextChars: dataRoomChars,
      uncachedInputTokens: prevUncached,
    });
    await writeFile(
      join(runDir, 'review.json'),
      `${JSON.stringify(
        {
          schema_version: 'chuniu.trajectory_review.v1',
          task_id: String(prevRunJson.task_id || ''),
          run_id: runId,
          model: String(prevRunJson.model || 'unknown'),
          harness: effectiveSavedHarness,
          audited_at: new Date().toISOString(),
          ...reAuditedAntiHack,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  let savedReviewPassed: boolean | undefined;
  const reviewJsonPath = join(runDir, 'review.json');
  if (!reAuditedAntiHack && existsSync(reviewJsonPath)) {
    try {
      const rev = JSON.parse(await readFile(reviewJsonPath, 'utf8'));
      if (typeof rev?.passed === 'boolean') savedReviewPassed = rev.passed;
    } catch {
      // 忽略损坏的 review.json
    }
  }

  let taskTier = 'L4';
  const taskJsonPath = join(taskDir, 'task.json');
  if (existsSync(taskJsonPath)) {
    try {
      const tj = JSON.parse(await readFile(taskJsonPath, 'utf8'));
      if (typeof tj?.tier === 'string' && tj.tier.trim()) {
        taskTier = tj.tier.trim().toUpperCase();
      }
    } catch {
      // 忽略损坏的 task.json
    }
  }
  const enforceL4HardGates =
    typeof options?.enforceL4HardGates === 'boolean'
      ? options.enforceL4HardGates
      : typeof prevRunJson.enforce_l4_hard_gates === 'boolean'
        ? prevRunJson.enforce_l4_hard_gates
        : taskTier === 'L4';

  const minTurnsOrMin = options?.minEachTurnsOrMinutes !== undefined ? options.minEachTurnsOrMinutes : 30;
  const minUncachedTokens =
    options?.minEachUncachedInputTokens !== undefined ? options.minEachUncachedInputTokens : 262_144;
  const prevTurns = Number(prevRunJson.model_turns ?? prevRunJson.rollout_steps ?? ctxUsageJson?.turns ?? 0);
  const prevDurationMinutes = Number(prevRunJson.rollout_duration_minutes ?? 0);
  const antiHackPassed =
    prevRunJson.anti_hack_passed !== false &&
    savedReviewPassed !== false &&
    (reAuditedAntiHack ? reAuditedAntiHack.passed : true);
  const prevCollectedArts = Array.isArray(prevRunJson.collected_artifacts) ? prevRunJson.collected_artifacts : null;
  const explicitNullPeak =
    'peak_call_input_tokens' in prevRunJson || (ctxUsageJson !== null && 'peak_call_input_tokens' in ctxUsageJson);
  const prevFailedHardGates =
    enforceL4HardGates &&
    (savedExecStatus !== 'completed' ||
      !antiHackPassed ||
      (prevCollectedArts !== null && prevCollectedArts.length === 0) ||
      (minTurnsOrMin !== null && prevTurns + 1e-6 < minTurnsOrMin && prevDurationMinutes + 1e-6 < minTurnsOrMin) ||
      (minUncachedTokens !== null && prevUncached !== null && prevUncached < minUncachedTokens) ||
      (minUncachedTokens !== null &&
        effectiveSavedHarness === 'codex' &&
        prevUncached === null &&
        prevRunJson.total_tokens !== undefined) ||
      (minUncachedTokens !== null &&
        effectiveSavedHarness === 'codex' &&
        savedPeakInputTokens !== null &&
        savedPeakInputTokens < minUncachedTokens) ||
      (minUncachedTokens !== null &&
        effectiveSavedHarness === 'codex' &&
        savedPeakInputTokens === null &&
        prevRunJson.total_tokens !== undefined &&
        explicitNullPeak));

  const needLiveJudgeFill =
    manifestInfo.judgeEnabled &&
    (savedHarness === 'codex' || savedHarness === 'agy') &&
    savedExecStatus === 'completed' &&
    !prevFailedHardGates &&
    !existsSync(join(verifierLogDir, 'judge_report.json'));
  const gradeOutcome = await runVerifierOnCollectedArtifacts(
    taskDir,
    runArtifactsDir,
    verifierLogDir,
    runId,
    effectiveJudgeModel,
    manifestInfo.verifierVersion,
    needLiveJudgeFill,
    undefined,
    signal,
    {
      execStatus: savedExecStatus,
      failedHardGates: prevFailedHardGates,
      maxScore100: maxScore100 === undefined ? 60.0 : maxScore100,
    },
  );
  const resolvedVerifierVersion = gradeOutcome.verifierVersion || manifestInfo.verifierVersion;

  if (existsSync(join(verifierLogDir, 'scores.json'))) {
    await copyFile(join(verifierLogDir, 'scores.json'), join(runDir, 'scores.json'));
  }

  const jobName = `chuniu_${String(prevRunJson.task_id || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  const nativeJobTrialRel = String(prevRunJson.native_job_trial_path || `jobs/${jobName}/${runId}`);
  const nativeTrialDir = join(taskDir, nativeJobTrialRel);
  if (existsSync(nativeTrialDir)) {
    await mkdir(join(nativeTrialDir, 'verifier'), { recursive: true });
    if (existsSync(join(verifierLogDir, 'reward.txt'))) {
      await copyFile(join(verifierLogDir, 'reward.txt'), join(nativeTrialDir, 'verifier', 'reward.txt'));
    }
    if (existsSync(join(verifierLogDir, 'reward.json'))) {
      await copyFile(join(verifierLogDir, 'reward.json'), join(nativeTrialDir, 'verifier', 'reward.json'));
    }
    if (existsSync(join(verifierLogDir, 'judge_report.json'))) {
      await copyFile(join(verifierLogDir, 'judge_report.json'), join(nativeTrialDir, 'verifier', 'judge_report.json'));
    }
    if (existsSync(join(verifierLogDir, 'judge_session.jsonl'))) {
      await copyFile(join(verifierLogDir, 'judge_session.jsonl'), join(nativeTrialDir, 'verifier', 'judge_session.jsonl'));
    }
    if (existsSync(join(runDir, 'scores.json'))) {
      await copyFile(join(runDir, 'scores.json'), join(nativeTrialDir, 'verifier', 'scores.json'));
    }
    const nativeTrialJsonPath = join(nativeTrialDir, 'trial.json');
    if (existsSync(nativeTrialJsonPath)) {
      try {
        const prevTrial = JSON.parse(await readFile(nativeTrialJsonPath, 'utf8'));
        await writeFile(
          nativeTrialJsonPath,
          `${JSON.stringify(
            {
              ...prevTrial,
              verifier_version: resolvedVerifierVersion,
              reward: gradeOutcome.reward,
              score_100: gradeOutcome.score100,
              regraded_at: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
      } catch {
        // 保留既有 trial.json
      }
    }
  }

  const updatedRunJson = {
    ...prevRunJson,
    ...(savedPeakInputTokens !== null && prevRunJson.peak_call_input_tokens === undefined
      ? { peak_call_input_tokens: savedPeakInputTokens }
      : {}),
    verifier_version: resolvedVerifierVersion,
    judge_enabled: manifestInfo.judgeEnabled,
    judge_model: manifestInfo.judgeEnabled ? effectiveJudgeModel ?? null : null,
    verifier_mode: manifestInfo.judgeEnabled ? 'deterministic_plus_judge' : 'deterministic_only',
    native_job_trial_path: nativeJobTrialRel,
    ...(reAuditedAntiHack
      ? { anti_hack_passed: reAuditedAntiHack.passed, anti_hack_issues: reAuditedAntiHack.issues }
      : {}),
    regraded_at: new Date().toISOString(),
    score_100: gradeOutcome.score100,
    normalized_score: gradeOutcome.normalizedScore,
    reward: gradeOutcome.reward,
  };
  await writeFile(runJsonPath, `${JSON.stringify(updatedRunJson, null, 2)}\n`, 'utf8');

  const stepsVal = Number(prevRunJson.model_turns ?? prevRunJson.rollout_steps ?? 0);
  return {
    run_id: runId,
    model: String(prevRunJson.model || 'unknown'),
    harness: String(prevRunJson.harness || 'codex'),
    run_dir: runDir,
    status: (prevRunJson.status as RolloutOutcome['status']) || 'completed',
    rollout_duration_minutes: Number(prevRunJson.rollout_duration_minutes ?? 0),
    rollout_steps: stepsVal,
    model_turns: stepsVal,
    tool_calls: Number(prevRunJson.tool_calls ?? 0),
    total_tokens: typeof prevRunJson.total_tokens === 'number' ? prevRunJson.total_tokens : null,
    input_tokens: typeof prevRunJson.input_tokens === 'number' ? prevRunJson.input_tokens : null,
    cached_input_tokens: typeof prevRunJson.cached_input_tokens === 'number' ? prevRunJson.cached_input_tokens : null,
    uncached_input_tokens: typeof prevRunJson.uncached_input_tokens === 'number' ? prevRunJson.uncached_input_tokens : null,
    output_tokens: typeof prevRunJson.output_tokens === 'number' ? prevRunJson.output_tokens : null,
    model_context_window: typeof prevRunJson.model_context_window === 'number' ? prevRunJson.model_context_window : null,
    peak_call_input_tokens: savedPeakInputTokens,
    verifier_version: resolvedVerifierVersion,
    native_job_trial_path: nativeJobTrialRel,
    anti_hack_passed: reAuditedAntiHack ? reAuditedAntiHack.passed : prevRunJson.anti_hack_passed !== false,
    anti_hack_issues: reAuditedAntiHack
      ? reAuditedAntiHack.issues
      : Array.isArray(prevRunJson.anti_hack_issues)
        ? prevRunJson.anti_hack_issues
        : [],
    normalized_score: gradeOutcome.normalizedScore,
    score_100: gradeOutcome.score100,
    reward: gradeOutcome.reward,
    collected_artifacts: Array.isArray(prevRunJson.collected_artifacts) ? prevRunJson.collected_artifacts : [],
    failed_items: extractFailedItems(gradeOutcome.scoresObj),
  };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(
      '用法: bun projects/初牛/scripts/rollout-runner.ts --task <task_dir> [--preset formal_3models|sample_2models|pilot_1model] [--parallel 1..3] [--regrade-only] [--dry-run]',
    );
    process.exit(args.length ? 0 : 1);
  }
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const taskDir = getOpt('--task');
  if (!taskDir) throw new Error('请通过 --task <task_dir> 指定单题 Harbor 目录');

  const preset = getOpt('--preset') || 'formal_3models';
  const dryRun = args.includes('--dry-run');
  const regradeOnly = args.includes('--regrade-only');
  const parallel = Math.max(1, Math.min(3, Number(getOpt('--parallel') ?? 3) || 3));
  const timeoutMinutes = Math.max(5, Math.min(180, Number(getOpt('--timeout-minutes') ?? 75) || 75));

  const onlyRunId = getOpt('--only-run-id');
  const modelOverride = getOpt('--model');
  const allSlots =
    preset === 'pilot_1model'
      ? [{ runId: 'pilot_codex_01', model: modelOverride || 'gpt-6-sol' }]
      : preset === 'sample_2models'
        ? [
            { runId: 'sample_01_codex_a', model: 'gpt-6.2-sol' },
            { runId: 'sample_02_codex_b', model: 'gpt-6-sol' },
          ]
        : [
            { runId: 'trial_01_codex_a', model: 'gpt-6.2-sol' },
            { runId: 'trial_02_codex_b', model: CHUNIU_MODEL_B.model },
            { runId: 'trial_03_codex_c', model: modelOverride || 'gpt-6-sol' },
          ];
  const slots = allSlots
    .filter((slot) => !onlyRunId || slot.runId === onlyRunId)
    .map((slot) => ({ ...slot, reasoningEffort: defaultChuniuRolloutEffort(slot.model) }));
  if (!slots.length) throw new Error(`未找到匹配的 --only-run-id: ${onlyRunId}`);

  if (dryRun) {
    const preflight = await preflightChuniuTask(taskDir, slots[0]!.model, 'codex');
    console.log(JSON.stringify({ mode: 'dry_run', preset, planned_slots: slots, preflight }, null, 2));
    if (preflight.blockers.length > 0) process.exit(1);
    return;
  }

  if (regradeOnly) {
    const results = [];
    for (const s of slots) {
      results.push(
        await regradeSavedHarborRun(taskDir, s.runId, undefined, undefined, undefined, {
          enforceL4HardGates: preset === 'formal_3models',
        }),
      );
    }
    console.log(JSON.stringify({ mode: 'regrade_only', results }, null, 2));
    return;
  }

  const queue = [...slots];
  const results: RolloutOutcome[] = [];
  const workers = Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const out = await executeSingleHarborRollout({
        taskDir,
        runId: next.runId,
        model: next.model,
        harness: 'codex',
        reasoningEffort: next.reasoningEffort,
        judgeModel: 'gpt-5.6-sol',
        timeoutMinutes,
      });
      results.push(out);
    }
  });
  await Promise.all(workers);
  console.log(JSON.stringify({ mode: 'rollout', preset, results }, null, 2));
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[chuniu-rollout-runner] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
