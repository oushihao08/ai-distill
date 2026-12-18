/**
 * 职责：ALE 正式订单标准（Harbor v2.0 双容器隔离，`formal_5`）校准执行器与零模型调用离线重评器。
 * 主要公开入口：`buildOrderV2TaskImage()`、`buildOrderV2VerifierImage()`、`executeOrderV2SingleRun()`、`regradeOrderV2SavedRun()`、`runOrderV2Calibration5x()`。
 * 安全边界：
 *   1) 模型宿主侧禁用本地 shell（`shell: false`）、禁用外网与网页搜索，绝不暴露 `docker` CLI 或 `docker.sock`；
 *   2) 宿主机预启硬化 `--network none --cpus=2 --memory=4g` 答题容器并通过单容器锁定 Stdio MCP 桥（`ale_container` / `run_shell`）供模型在 `/workspace` 执行专业软件并将产物写入 `/workspace/submission`；
 *   3) 独立评分在全新 `--network none --cpus=1 --memory=1g` Verifier 容器内无参执行 `bash /tests/test.sh`，从 `/logs/verifier/reward.txt` 读取 `reward` 并写入 `trajectories/run_00X/metadata.json.verifier`。
 */
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runAgent } from '../../../server/agent';
import { resolveMacPythonRuntimeDirs, type ScrubHostPathsContext } from '../../../server/codex/trajectory';
import { runAsyncCmd, sha256Hex } from './contracts';
import { resolveActiveDockerHostAsync, runAleDockerBuild } from './docker-build';
export { resolveActiveDockerHostAsync } from './docker-build';
import {
  ALE_V2_DEFAULT_DEVELOPER_INSTRUCTIONS,
  assertNoSymlinksRecursive,
  classifyProfessionalSoftware,
  convertCodexEventsToV2Messages,
  countCl100kLogicalTokensAsync,
  createOrderV2EvidenceBinding,
  countProfessionalSoftwareCalls,
  ensureOrderV2TaskEvidence,
  getColimaSafeSandboxParent,
  normalizeOrderV2RunDirName,
  normalizeOrderV2TestsDockerfile,
  runEphemeralDockerCmd,
  orderV2VerifierArgs,
  scrubOrderV2CodexEventsJsonl,
  scrubOrderV2MessagesAndToolCalls,
  syncVerifierRuntimeFromEnvironment,
  synthesizeOrderV2TestsDockerfile,
  type OrderV2MessageInput,
  type OrderV2ProviderUsage,
  type OrderV2RunMetadata,
  type OrderV2SoftwareEntry,
} from './order-v2';

type ArtifactsOutputPayload = Record<string, unknown>;

// 工作台和独立脚本共享本地标定配置。买方订单方案和既有轨迹仍按各自冻结值核对。
export const ALE_DEFAULT_CALIBRATION_MODEL = 'gpt-6.3-astra';
export function defaultAleReasoningEffort(model: string): string {
  return model === ALE_DEFAULT_CALIBRATION_MODEL ? 'medium' : 'high';
}

interface OrderV2AgentInvokeResult {
  diagnostic_path: string;
  telemetry?: {
    exit_code?: number | null;
    timed_out?: boolean;
    input_tokens?: number | null;
    cached_input_tokens?: number | null;
    output_tokens?: number | null;
    reasoning_output_tokens?: number | null;
    total_tokens?: number | null;
    tool_calls?: number | null;
  };
}

export const ORDER_V2_BUILT_IN_DATA_COPY_RE =
  /\bCOPY\s+(?:--chown=\S+\s+)?(?:\.\/)?data(?:\/\S*)?\s+\/workspace\/data(?:\b|\/|$)/im;
export const ORDER_V2_VERIFIER_DATA_COPY_RE =
  /\bCOPY\s+(?:--chown=\S+\s+)?(?:\.\/)?(?:runtime\/)?data(?:\/\S*)?\s+\/workspace\/data(?:\b|\/|$)/im;

export const ORDER_V2_OFFICIAL_BASE = 'agentslastexam/ale-ubuntu22-docker:v1.1@sha256:0b223c5042bedfa78f37f17881f6b410aa3d745310b667e5dff62637363c5085';
const IMAGE_LABEL = 'ai-distill.ale.';
export interface OrderV2ImageIdentity {
  image_id: string;
  base_ref: string;
  base_image_id: string;
  build_context_sha256: string;
  task_files_sha256: string;
  platform: string;
  formal_eligible: boolean;
}

export function assertOrderV2OfficialDockerfile(dockerfile: string): void {
  const stages = new Set<string>();
  const from = [...dockerfile.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/gim)];
  if (!from.length) throw new Error('Dockerfile 缺少固定基础镜像');
  for (const match of from) {
    if (match[1] !== ORDER_V2_OFFICIAL_BASE && !stages.has(match[1].toLowerCase())) {
      throw new Error('正式 ALE 仅允许买方固定摘要基础镜像');
    }
    if (match[2]) stages.add(match[2].toLowerCase());
  }
}

export async function hashOrderV2BuildContext(root: string): Promise<string> {
  await assertNoSymlinksRecursive(root);
  const entries: unknown[] = [];
  async function visit(dir: string, prefix: string): Promise<void> {
    const children = await readdir(dir, { withFileTypes: true });
    children.sort((a: {name: string}, b: {name: string}) => a.name.localeCompare(b.name));
    for (const item of children) {
      const path = join(dir, item.name);
      const relativePath = prefix + item.name;
      const stat = await lstat(path);
      if (item.isDirectory()) {
        entries.push([relativePath, 'directory', stat.mode & 0o777]);
        await visit(path, relativePath + '/');
      } else if (item.isFile()) {
        entries.push([relativePath, stat.mode & 0o777, sha256Hex(await readFile(path))]);
      } else {
        throw new Error('构建上下文包含非普通文件');
      }
    }
  }
  await visit(root, '');
  return sha256Hex(JSON.stringify(entries));
}

async function inspectOrderV2Image(image: string): Promise<any> {
  const result = await runAsyncCmd('docker', ['image', 'inspect', image], {timeoutMs: 10000});
  if (result.status !== 0) throw new Error('无法核实 Docker 镜像身份');
  const value = JSON.parse(result.stdout)[0];
  if (!/^sha256:[0-9a-f]{64}$/.test(value?.Id)) throw new Error('Docker 镜像 ID 无效');
  return value;
}

/** Explicit development work is confined to a real execution-observation subtree. */
export async function assertOrderV2DevelopmentDirectory(taskDir: string): Promise<void> {
  const root = await realpath(resolve(taskDir));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const cageObsCandidate = resolve(scriptDir, '../执行观察');
  const repoObsCandidate = resolve(scriptDir, '../../../执行观察');
  const observations = await realpath(existsSync(cageObsCandidate) ? cageObsCandidate : repoObsCandidate);
  const local = relative(observations, root);
  const parts = local.split(sep);
  if (resolve(taskDir) !== root || !local || local.startsWith('..') || resolve(observations, local) !== root ||
      !parts.includes('development_only') || parts.some((part: string) => ['.storage', 'staged', 'archive', 'archives', '归档'].includes(part))) {
    throw new Error('development_only 仅允许执行观察下独立 development_only 目录，禁止正式 staged/归档目录');
  }
  await assertNoSymlinksRecursive(root);
}

export function orderV2ExecutionFlags(developmentOnly = false): {development_only: boolean; formal_eligible: boolean} {
  return {development_only: developmentOnly, formal_eligible: !developmentOnly};
}

export function assertOrderV2ImageMode(identity: OrderV2ImageIdentity, requireFormal = true): void {
  if (requireFormal && (!identity.formal_eligible || identity.base_ref !== ORDER_V2_OFFICIAL_BASE || identity.platform !== 'linux/amd64')) {
    throw new Error('开发兼容镜像不能用于正式标定或门禁');
  }
}

export async function readOrderV2ImageIdentity(image: string, requireFormal = true): Promise<OrderV2ImageIdentity> {
  const value = await inspectOrderV2Image(image);
  const labels = value.Config?.Labels ?? {};
  const identity: OrderV2ImageIdentity = {
    image_id: value.Id,
    base_ref: labels[IMAGE_LABEL + 'base-ref'],
    base_image_id: labels[IMAGE_LABEL + 'base-image-id'],
    build_context_sha256: labels[IMAGE_LABEL + 'context-sha256'],
    task_files_sha256: labels[IMAGE_LABEL + 'task-files-sha256'],
    platform: value.Os + '/' + value.Architecture,
    formal_eligible: labels[IMAGE_LABEL + 'formal'] === 'true',
  };
  if (!/^[0-9a-f]{64}$/.test(identity.build_context_sha256 ?? '') ||
      !/^[0-9a-f]{64}$/.test(identity.task_files_sha256 ?? '') ||
      !/^sha256:[0-9a-f]{64}$/.test(identity.base_image_id ?? '')) {
    throw new Error('镜像缺少可追溯构建绑定，须重新构建');
  }
  assertOrderV2ImageMode(identity, requireFormal);
  return identity;
}

async function buildIdentityLabels(contextDir: string, taskHash: string, override?: string, network?: boolean): Promise<string[]> {
  const dockerfile = await readFile(join(contextDir, 'Dockerfile'), 'utf8');
  if (!override) {
    assertOrderV2OfficialDockerfile(dockerfile);
    if (network) throw new Error('正式构建禁止联网');
  }
  const baseRef = override || ORDER_V2_OFFICIAL_BASE;
  const base = await inspectOrderV2Image(baseRef);
  const digest = ORDER_V2_OFFICIAL_BASE.split('@')[1];
  const matchesDigest = (base.RepoDigests ?? []).some((value: string) => value.endsWith('@' + digest));
  if (!override && (base.Os !== 'linux' || base.Architecture !== 'amd64' || !matchesDigest)) {
    throw new Error('本机基础镜像摘要或架构与买方规定不一致');
  }
  const values = {
    'base-ref': baseRef,
    'base-image-id': base.Id,
    'context-sha256': await hashOrderV2BuildContext(contextDir),
    'task-files-sha256': taskHash,
    formal: String(!override),
  };
  return Object.entries(values).flatMap(([key, value]) => ['--label', IMAGE_LABEL + key + '=' + value]);
}

async function assertTaskUnchangedSinceBuild(root: string, taskHash: string): Promise<void> {
  const current = await createOrderV2EvidenceBinding(root);
  if (current.task_files_sha256 !== taskHash) throw new Error('题包在镜像构建期间改变，须重新构建');
}

export function buildOrderV2DockerBuildArgs(params: {
  imageTag: string;
  contextDir: string;
  localBaseImageOverride?: string;
  allowBuildNetwork?: boolean;
}): string[] {
  if (params.localBaseImageOverride) {
    if (params.allowBuildNetwork) throw new Error('开发构建同样禁止联网');
    return ['build', '--network=none', '--pull=false', '-t', params.imageTag, params.contextDir];
  }
  if (params.allowBuildNetwork === true) {
    return ['build', '--platform', 'linux/amd64', '-t', params.imageTag, params.contextDir];
  }
  return [
    'build',
    '--platform',
    'linux/amd64',
    '--network=none',
    '--pull=false',
    '-t',
    params.imageTag,
    params.contextDir,
  ];
}

export function resolveOrderV2DefaultTimeoutSec(
  taskCard: Record<string, unknown> | null | undefined,
  overrides?: { timeoutSec?: number | null; timeoutMs?: number | null; noTimeout?: boolean },
): { timeoutSec: number; timeoutMs: number } {
  if (
    overrides?.noTimeout === true ||
    overrides?.timeoutMs === 0 ||
    overrides?.timeoutMs === null ||
    overrides?.timeoutSec === 0 ||
    overrides?.timeoutSec === null
  ) {
    return { timeoutSec: 0, timeoutMs: 0 };
  }
  if (overrides?.timeoutMs !== undefined && Number.isFinite(overrides.timeoutMs) && overrides.timeoutMs > 0) {
    const ms = Math.trunc(overrides.timeoutMs);
    return { timeoutSec: Math.max(1, Math.ceil(ms / 1000)), timeoutMs: ms };
  }
  const vmObj =
    taskCard?.vm && typeof taskCard.vm === 'object' ? (taskCard.vm as Record<string, unknown>) : undefined;
  const rawVmTimeout = Number(vmObj?.timeout);
  const fallbackSec = Number.isFinite(rawVmTimeout) && rawVmTimeout > 0 ? rawVmTimeout : 3600;
  const rawSec =
    overrides?.timeoutSec !== undefined && Number.isFinite(overrides.timeoutSec) && overrides.timeoutSec > 0
      ? overrides.timeoutSec
      : fallbackSec;
  const clampedSec = Math.max(60, Math.min(86400, Math.trunc(rawSec)));
  return { timeoutSec: clampedSec, timeoutMs: clampedSec * 1000 };
}

export function resolveOrderV2AgentExitAndUsage(params: {
  timedOut: boolean;
  aborted: boolean;
  telemetry?: OrderV2AgentInvokeResult['telemetry'];
  eventUsage: OrderV2ProviderUsage;
  toolCalls: number;
}): {
  exitCode: number;
  terminationStatus: 'completed' | 'timeout' | 'infra_error';
  providerUsage: OrderV2ProviderUsage;
} {
  const exitCode = params.timedOut ? 124 : (params.telemetry?.exit_code ?? -1);
  let terminationStatus: 'completed' | 'timeout' | 'infra_error';
  if (params.timedOut) {
    terminationStatus = 'timeout';
  } else if (!params.aborted && exitCode !== 0 && params.toolCalls === 0) {
    terminationStatus = 'infra_error';
  } else if (!params.aborted && exitCode === 0) {
    terminationStatus = 'completed';
  } else {
    terminationStatus = 'infra_error';
  }

  let providerUsage = { ...params.eventUsage };
  if (providerUsage.input_tokens === 0 && providerUsage.output_tokens === 0 && params.telemetry) {
    const telIn = Number(params.telemetry.input_tokens ?? 0);
    const telOut = Number(params.telemetry.output_tokens ?? 0);
    const telCache = Number(params.telemetry.cached_input_tokens ?? 0);
    const telReason = Number(params.telemetry.reasoning_output_tokens ?? 0);
    if (telIn > 0 || telOut > 0 || telCache > 0 || telReason > 0) {
      providerUsage = {
        input_tokens: telIn,
        cached_input_tokens: telCache,
        cache_write_input_tokens: providerUsage.cache_write_input_tokens,
        output_tokens: telOut,
        reasoning_output_tokens: telReason,
      };
    }
  }

  return { exitCode, terminationStatus, providerUsage };
}

export function resolveOrderV2DeclaredSoftware(
  taskCard: Record<string, unknown> | null | undefined,
): Array<string | OrderV2SoftwareEntry> {
  if (Array.isArray(taskCard?.software)) return taskCard.software as Array<string | OrderV2SoftwareEntry>;
  if (Array.isArray(taskCard?.software_and_tools)) {
    return taskCard.software_and_tools as Array<string | OrderV2SoftwareEntry>;
  }
  return [];
}

export function summarizeOrderV2TaskCardSoftware(
  taskCard: Record<string, unknown> | null | undefined,
  messages: ReadonlyArray<OrderV2MessageInput>,
): {
  rawSoftware: Array<string | OrderV2SoftwareEntry>;
  softwareNamesPrompt: string;
  swStats: ReturnType<typeof countProfessionalSoftwareCalls>;
} {
  const rawSoftware = resolveOrderV2DeclaredSoftware(taskCard);
  const softwareNamesPrompt = rawSoftware
    .map((s: any) => (typeof s === 'string' ? s : `${s.name}${s.version ? ` (${s.version})` : ''}`))
    .join(', ');
  const reqPkgs = Array.isArray(taskCard?.requiredSystemPackages)
    ? (taskCard.requiredSystemPackages as string[])
    : undefined;
  const swStats = countProfessionalSoftwareCalls(messages, rawSoftware, reqPkgs);
  return { rawSoftware, softwareNamesPrompt, swStats };
}

export interface PreflightReport {
  task_id: string;
  task_version: string;
  python_runtime_dirs: string[];
  input_files: string[];
  blockers: string[];
  warnings: string[];
}

/**
 * 校验 ALE 题包输入文件完整性、SHA-256 哈希与 `.docx` ZIP 魔数（兼容 `environment/data/` 与 `environment/input/`）。
 */
export async function preflightTask(taskDir: string, model: string = ALE_DEFAULT_CALIBRATION_MODEL): Promise<PreflightReport> {
  const root = resolve(taskDir);
  const taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
  const activeInputDir = existsSync(join(root, 'environment/data'))
    ? join(root, 'environment/data')
    : join(root, 'environment/input');
  const inputFiles = existsSync(activeInputDir)
    ? (await readdir(activeInputDir, { withFileTypes: true }))
        .filter((e: { isFile(): boolean; name: string }) => e.isFile())
        .map((e: { name: string }) => e.name)
        .sort()
    : [];

  const blockers: string[] = [];
  const warnings: string[] = [];

  const declaredList = Array.isArray(taskCard.inputFiles)
    ? taskCard.inputFiles
    : Array.isArray(taskCard.inputs)
      ? taskCard.inputs
      : [];
  for (const decl of declaredList) {
    const rel = String(decl?.path ?? '');
    if (rel.startsWith('environment/data/') || rel.startsWith('environment/input/')) {
      const filePath = join(root, rel);
      const altName = rel.split('/').pop() || '';
      const altPath = join(activeInputDir, altName);
      const effectivePath = existsSync(filePath) ? filePath : existsSync(altPath) ? altPath : null;
      if (!effectivePath) {
        blockers.push(`task_card 声明的输入缺失: ${rel}`);
      } else if (typeof decl.sha256 === 'string' && sha256Hex(await readFile(effectivePath)) !== decl.sha256) {
        blockers.push(`task_card 输入文件哈希不匹配: ${rel}`);
      }
    }
  }

  for (const fileName of inputFiles) {
    if (!fileName.toLowerCase().endsWith('.docx')) continue;
    const head = await readFile(join(activeInputDir, fileName));
    if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) {
      blockers.push(`输入文件格式无效：${fileName} 不是合法的 DOCX ZIP 二进制文件`);
    }
  }

  if (model === ALE_DEFAULT_CALIBRATION_MODEL || model === 'gpt-6.1-sol' || model === 'gpt-5.6-sol') {
    warnings.push(`目标模型 ${model} 按本机 ChatGPT 套餐运行`);
  }

  return {
    task_id: String(taskCard.taskId ?? taskCard.task_id ?? ''),
    task_version: String(taskCard.version ?? '1.0.0'),
    python_runtime_dirs: resolveMacPythonRuntimeDirs().dirs,
    input_files: inputFiles,
    blockers,
    warnings,
  };
}

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, '../../..');
const MCP_BRIDGE_PATH = join(SCRIPTS_DIR, 'container-mcp-bridge.ts');

let cachedBunBin: string | null = null;

async function findBunBinaryAsync(): Promise<string> {
  if (process.execPath && existsSync(process.execPath)) return process.execPath;
  if (cachedBunBin) return cachedBunBin;
  const which = await runAsyncCmd('which', ['bun'], { timeoutMs: 5000 });
  if (which.status === 0 && which.stdout.trim()) {
    cachedBunBin = which.stdout.trim();
    return cachedBunBin;
  }
  return 'bun';
}

function rewriteForLocalOverride(dockerfileRaw: string, localBase: string): string {
  return dockerfileRaw.replace(
    /^FROM\s+\S+/m,
    [
      `FROM ${localBase}`,
      'USER root',
      "RUN sed -i 's|ports.ubuntu.com|mirrors.aliyun.com|g; s|archive.ubuntu.com|mirrors.aliyun.com|g; s|security.ubuntu.com|mirrors.aliyun.com|g' /etc/apt/sources.list || true",
      'RUN id -u user >/dev/null 2>&1 || useradd -m -s /bin/bash user',
      'RUN mkdir -p /workspace/data /workspace/submission /logs/verifier /tmp && chown -R user:user /workspace /logs/verifier && ([ -e /workspace/input ] || ln -s /workspace/data /workspace/input) && ([ -e /workspace/output ] || ln -s /workspace/submission /workspace/output)',
    ].join('\n'),
  );
}

const imageEvidenceWrites = new Map<string, Promise<void>>();
async function persistBuildLogAndImageDigest(
  params: Parameters<typeof persistBuildLogAndImageDigestUnlocked>[0],
): Promise<void> {
  const previous = imageEvidenceWrites.get(params.taskRoot) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(() => persistBuildLogAndImageDigestUnlocked(params));
  imageEvidenceWrites.set(params.taskRoot, write);
  try {
    await write;
  } finally {
    if (imageEvidenceWrites.get(params.taskRoot) === write) imageEvidenceWrites.delete(params.taskRoot);
  }
}

async function persistBuildLogAndImageDigestUnlocked(params: {
  taskRoot: string;
  role: 'agent' | 'verifier';
  imageTag: string;
  buildStdout: string;
  buildStderr: string;
  logOutputPath?: string;
  reused?: boolean;
}): Promise<void> {
  const identity = await readOrderV2ImageIdentity(params.imageTag, false);
  const validDigest = identity.image_id;
  await mkdir(join(params.taskRoot, 'reports'), { recursive: true });
  await writeFile(join(params.taskRoot, 'reports', `image-${params.role}.json`), JSON.stringify(identity, null, 2)+'\n');

  const targetLogPath =
    params.logOutputPath || join(params.taskRoot, 'reports', `build-${params.role}.log`);
  if (params.buildStdout || params.buildStderr || params.logOutputPath || (params.reused && !existsSync(targetLogPath))) {
    await mkdir(dirname(targetLogPath), { recursive: true, mode: 0o700 });
    const logContent = [
      `build_target: ${params.role}`,
      params.reused ? 'build_status: reused_verified_local_image' : 'build_status: built_on_docker_host',
      `image_tag: ${params.imageTag}`,
      ...(validDigest ? [`image_digest: ${validDigest}`] : []),
      '',
      params.buildStdout,
      params.buildStderr,
      '',
    ].join('\n');
    await writeFile(targetLogPath, logContent, { mode: 0o644 });
  }

  if (validDigest) {
    const imagesJsonPath = join(params.taskRoot, 'images.json');
    let existing: Record<string, any> = {};
    if (existsSync(imagesJsonPath)) {
      try {
        existing = JSON.parse(await readFile(imagesJsonPath, 'utf8'));
      } catch {
        existing = {};
      }
    }
    const cleanBuild = existing.clean_build && typeof existing.clean_build === 'object' ? existing.clean_build : {};
    const histImages =
      existing.historical_calibration_images && typeof existing.historical_calibration_images === 'object'
        ? existing.historical_calibration_images
        : { agent: null, verifier: null };
    cleanBuild[params.role] = {
      ...(cleanBuild[params.role] ?? {}),
      tag: params.imageTag,
      image: validDigest,
      ...identity,
      build_exit_code: 0,
    };
    histImages[params.role] = validDigest;
    for (const role of ['agent', 'verifier'] as const) {
      const path = join(params.taskRoot, 'reports', `image-${role}.json`);
      if (existsSync(path)) { const saved = JSON.parse(await readFile(path, 'utf8')); cleanBuild[role] = { ...cleanBuild[role], ...saved, image:saved.image_id }; histImages[role]=saved.image_id; }
    }
    const nextImages = {
      ...existing,
      clean_build: cleanBuild,
      historical_calibration_images: histImages,
    };
    await writeFile(imagesJsonPath, `${JSON.stringify(nextImages, null, 2)}\n`, { mode: 0o644 });
  }
}

// Receipts are emitted or label-verified by this worker's builder, never loaded from a task-supplied cache file.
const verifiedAgentBuilds = new Map<string, string>();
const verifiedVerifierBuilds = new Map<string, string>();
function rememberReceipt<T>(cache: Map<string,T>, key: string, value: T, limit: number): void {
  cache.delete(key); cache.set(key,value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

function parseExpectedBuildLabels(labels: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < labels.length; i += 2) {
    if (labels[i] === '--label' && typeof labels[i + 1] === 'string') {
      const raw = labels[i + 1]!;
      const eq = raw.indexOf('=');
      if (eq > 0) out[raw.slice(0, eq)] = raw.slice(eq + 1);
    }
  }
  return out;
}

export async function pinOrderV2LocalImageId(
  imageId: string,
  signal?: AbortSignal,
  runner: typeof runAsyncCmd = runAsyncCmd,
): Promise<string> {
  if (!/^sha256:[0-9a-f]{64}$/i.test(imageId)) {
    throw new Error(`无法固定非法镜像 ID: ${imageId}`);
  }
  const pinTag = `127.0.0.1:1/ale-pinned:${imageId.slice(7).toLowerCase()}`;
  const tagged = await runner('docker', ['image', 'tag', imageId, pinTag], { timeoutMs: 15_000, signal });
  signal?.throwIfAborted();
  if (tagged.status !== 0) {
    throw new Error(`无法绑定本地镜像 GC 保活标签 ${pinTag}: ${(tagged.stderr || tagged.stdout).slice(-240)}`);
  }
  return pinTag;
}

async function tryReuseVerifiedLocalBuild(params: {
  cache: Map<string, string>;
  buildKey: string;
  labels: readonly string[];
  requestedTag?: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  const expected = parseExpectedBuildLabels(params.labels);
  const candidates = [params.cache.get(params.buildKey), params.requestedTag].filter(
    (v): v is string => Boolean(v && v.trim()),
  );
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    let identity: OrderV2ImageIdentity;
    try {
      identity = await readOrderV2ImageIdentity(candidate, true);
    } catch {
      continue;
    }
    params.signal?.throwIfAborted();
    if (
      identity.formal_eligible !== true ||
      identity.platform !== 'linux/amd64' ||
      identity.base_ref !== expected[IMAGE_LABEL + 'base-ref'] ||
      identity.base_image_id !== expected[IMAGE_LABEL + 'base-image-id'] ||
      identity.build_context_sha256 !== expected[IMAGE_LABEL + 'context-sha256'] ||
      identity.task_files_sha256 !== expected[IMAGE_LABEL + 'task-files-sha256']
    ) {
      continue;
    }
    await pinOrderV2LocalImageId(identity.image_id, params.signal);
    if (params.requestedTag && params.requestedTag !== identity.image_id) {
      const tagged = await runAsyncCmd('docker', ['image', 'tag', identity.image_id, params.requestedTag], {
        signal: params.signal,
        timeoutMs: 10_000,
      });
      params.signal?.throwIfAborted();
      if (tagged.status !== 0) throw new Error(`无法绑定已验证的本地镜像别名 ${params.requestedTag}`);
    }
    rememberReceipt(params.cache, params.buildKey, identity.image_id, 32);
    return identity.image_id;
  }
  return null;
}

export async function buildOrderV2TaskImage(
  taskRoot: string,
  options: {
    imageTag?: string;
    localBaseImageOverride?: string;
    allowBuildNetwork?: boolean;
    logOutputPath?: string;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const root = resolve(taskRoot);
  if (options.localBaseImageOverride) await assertOrderV2DevelopmentDirectory(root);
  const envDir = join(root, 'environment');
  await assertNoSymlinksRecursive(envDir);
  const dockerfileRaw = await readFile(join(envDir, 'Dockerfile'), 'utf8');
  if (/\b(?:COPY|ADD)\b[^\n]*(?:tests\/|solution\/|rubric\.json|grade\.py|reference\/|\.\.)/i.test(dockerfileRaw)) {
    throw new Error('environment/Dockerfile 包含越权 COPY/ADD，拒绝构建');
  }
  const taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
  const rawTaskId = String(taskCard.taskId || taskCard.task_id || 'task');
  const taskSlug = rawTaskId.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  const imageTag = options.imageTag || `ale-v2-agent-${taskSlug}-${randomUUID().slice(0, 8)}`;

  const sandboxParent = getColimaSafeSandboxParent();
  await mkdir(sandboxParent, { recursive: true, mode: 0o700 });
  const buildTmp = await mkdtemp(join(sandboxParent, 'build-agent-'));
  const taskHash = (await createOrderV2EvidenceBinding(root)).task_files_sha256;
  try {
    await cp(envDir, buildTmp, { recursive: true });
    if (!existsSync(join(buildTmp, 'data')) && existsSync(join(buildTmp, 'input'))) {
      await cp(join(buildTmp, 'input'), join(buildTmp, 'data'), { recursive: true });
    }
    if (options.localBaseImageOverride) {
      await writeFile(
        join(buildTmp, 'Dockerfile'),
        rewriteForLocalOverride(dockerfileRaw, options.localBaseImageOverride),
        'utf8',
      );
    }
    const buildArgs = buildOrderV2DockerBuildArgs({
      imageTag,
      contextDir: buildTmp,
      localBaseImageOverride: options.localBaseImageOverride,
      allowBuildNetwork: options.allowBuildNetwork,
    });
    await normalizeContainerCopyPermissions(buildTmp);
    const labels = await buildIdentityLabels(buildTmp, taskHash, options.localBaseImageOverride, options.allowBuildNetwork);
    const buildKey = JSON.stringify(labels);
    if (!options.localBaseImageOverride && !options.allowBuildNetwork) {
      const reusedId = await tryReuseVerifiedLocalBuild({
        cache: verifiedAgentBuilds,
        buildKey,
        labels,
        requestedTag: options.imageTag ? imageTag : undefined,
        signal: options.signal,
      });
      if (reusedId) {
        await assertTaskUnchangedSinceBuild(root, taskHash);
        await persistBuildLogAndImageDigest({
          taskRoot: root,
          role: 'agent',
          imageTag: reusedId,
          buildStdout: '',
          buildStderr: '',
          logOutputPath: options.logOutputPath,
          reused: true,
        });
        return reusedId;
      }
    }
    buildArgs.splice(1, 0, ...labels);
    const res = await runAleDockerBuild('docker', buildArgs, {
      maxBufferBytes: 32 * 1024 * 1024,
      timeoutMs: 600_000,
      signal: options.signal,
    });
    if (res.aborted || options.signal?.aborted) {
      throw new Error('Docker build 已取消');
    }
    if (res.status !== 0) {
      throw new Error(`Agent Docker build 失败: ${(res.stderr || res.stdout).slice(-1200)}`);
    }
    await assertTaskUnchangedSinceBuild(root, taskHash);
    const imageId = (await readOrderV2ImageIdentity(imageTag, !options.localBaseImageOverride)).image_id;
    if (!options.localBaseImageOverride) {
      await pinOrderV2LocalImageId(imageId, options.signal);
      rememberReceipt(verifiedAgentBuilds, buildKey, imageId, 32);
    }
    await persistBuildLogAndImageDigest({
      taskRoot: root,
      role: 'agent',
      imageTag: imageId,
      buildStdout: res.stdout || '',
      buildStderr: res.stderr || '',
      logOutputPath: options.logOutputPath,
    });
    return imageId;
  } finally {
    await rm(buildTmp, { recursive: true, force: true });
  }
}

export async function buildOrderV2VerifierImage(
  taskRoot: string,
  options: {
    imageTag?: string;
    localBaseImageOverride?: string;
    allowBuildNetwork?: boolean;
    logOutputPath?: string;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const root = resolve(taskRoot);
  if (options.localBaseImageOverride) await assertOrderV2DevelopmentDirectory(root);
  const testsDir = join(root, 'tests');
  const envDir = join(root, 'environment');
  await assertNoSymlinksRecursive(testsDir);
  const taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
  const rawTaskId = String(taskCard.taskId || taskCard.task_id || 'task');
  const taskSlug = rawTaskId.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  const imageTag = options.imageTag || `ale-v2-verifier-${taskSlug}-${randomUUID().slice(0, 8)}`;

  const sandboxParent = getColimaSafeSandboxParent();
  await mkdir(sandboxParent, { recursive: true, mode: 0o700 });
  const buildTmp = await mkdtemp(join(sandboxParent, 'build-verifier-'));
  const taskHash = (await createOrderV2EvidenceBinding(root)).task_files_sha256;
  try {
    await cp(testsDir, buildTmp, { recursive: true });
    await rm(join(buildTmp, 'reference', 'variants'), { recursive: true, force: true }).catch(() => {});
    const verRuntime = await syncVerifierRuntimeFromEnvironment(envDir, buildTmp);
    if (!existsSync(join(buildTmp, 'Dockerfile'))) {
      const envDf = await readFile(join(envDir, 'Dockerfile'), 'utf8').catch(() => '');
      const synth = synthesizeOrderV2TestsDockerfile({
        envDockerfile: envDf,
        ...verRuntime,
      });
      await writeFile(join(buildTmp, 'Dockerfile'), synth, 'utf8');
    } else {
      const rawVerDf = await readFile(join(buildTmp, 'Dockerfile'), 'utf8');
      await writeFile(join(buildTmp, 'Dockerfile'), normalizeOrderV2TestsDockerfile(rawVerDf, verRuntime), 'utf8');
    }

    const verDfRaw = await readFile(join(buildTmp, 'Dockerfile'), 'utf8');
    if (/\b(?:COPY|ADD)\b[^\n]*\.\./i.test(verDfRaw)) {
      throw new Error('tests/Dockerfile 包含越权 .. 路径引用，拒绝构建');
    }
    if (options.localBaseImageOverride) {
      await writeFile(
        join(buildTmp, 'Dockerfile'),
        rewriteForLocalOverride(verDfRaw, options.localBaseImageOverride),
        'utf8',
      );
    }

    const buildArgs = buildOrderV2DockerBuildArgs({
      imageTag,
      contextDir: buildTmp,
      localBaseImageOverride: options.localBaseImageOverride,
      allowBuildNetwork: options.allowBuildNetwork,
    });
    await normalizeContainerCopyPermissions(buildTmp);
    const labels = await buildIdentityLabels(buildTmp, taskHash, options.localBaseImageOverride, options.allowBuildNetwork);
    const buildKey = JSON.stringify(labels);
    if (!options.localBaseImageOverride && !options.allowBuildNetwork) {
      const reusedId = await tryReuseVerifiedLocalBuild({
        cache: verifiedVerifierBuilds,
        buildKey,
        labels,
        requestedTag: options.imageTag ? imageTag : undefined,
        signal: options.signal,
      });
      if (reusedId) {
        await assertTaskUnchangedSinceBuild(root, taskHash);
        await persistBuildLogAndImageDigest({
          taskRoot: root,
          role: 'verifier',
          imageTag: reusedId,
          buildStdout: '',
          buildStderr: '',
          logOutputPath: options.logOutputPath,
          reused: true,
        });
        return reusedId;
      }
    }
    buildArgs.splice(1, 0, ...labels);
    const res = await runAleDockerBuild('docker', buildArgs, {
      maxBufferBytes: 32 * 1024 * 1024,
      timeoutMs: 600_000,
      signal: options.signal,
    });
    if (res.aborted || options.signal?.aborted) {
      throw new Error('Verifier Docker build 已取消');
    }
    if (res.status !== 0) {
      throw new Error(`Verifier Docker build 失败: ${(res.stderr || res.stdout).slice(-1200)}`);
    }
    await assertTaskUnchangedSinceBuild(root, taskHash);
    const imageId = (await readOrderV2ImageIdentity(imageTag, !options.localBaseImageOverride)).image_id;
    if (!options.localBaseImageOverride) {
      await pinOrderV2LocalImageId(imageId, options.signal);
      rememberReceipt(verifiedVerifierBuilds, buildKey, imageId, 32);
    }
    await persistBuildLogAndImageDigest({
      taskRoot: root,
      role: 'verifier',
      imageTag: imageId,
      buildStdout: res.stdout || '',
      buildStderr: res.stderr || '',
      logOutputPath: options.logOutputPath,
    });
    return imageId;
  } finally {
    await rm(buildTmp, { recursive: true, force: true });
  }
}

const verifiedArtifactProbes = new Map<string,{code:number;stdout:string;stderr:string;grade:any}>();
/** Prepare one pinned verifier for a group of QA/legacy-artifact checks; each candidate gets its own container and logs. */
export async function prepareOrderV2ArtifactVerifier(root: string, scratch: string, signal?: AbortSignal, existingImage?: string) {
  const verifier = existingImage ?? await buildOrderV2VerifierImage(root, {signal});
  const identity = await readOrderV2ImageIdentity(verifier);
  await assertTaskUnchangedSinceBuild(root, identity.task_files_sha256);
  const data = existsSync(join(root, 'environment/data')) ? join(root, 'environment/data') : join(root, 'environment/input');
  const dataMounts: string[] = [];
  const dockerfile = existsSync(join(root, 'tests/Dockerfile')) ? join(root, 'tests/Dockerfile') : join(root, 'environment/Dockerfile');
  const dataBakedIn = ORDER_V2_VERIFIER_DATA_COPY_RE.test(await readFile(dockerfile, 'utf8'));
  if (existsSync(data) && !dataBakedIn) {
    const stagedData = join(scratch, 'verifier-input');
    await stageOrderV2ContainerFiles(data, stagedData);
    dataMounts.push('-v', `${stagedData}:/workspace/data:ro`);
  }
  return {
    async checkBinding() { await assertTaskUnchangedSinceBuild(root, identity.task_files_sha256); },
    async grade(artifacts: string, probeId?: string, projected = false) {
      signal?.throwIfAborted();
      const subdir = projected ? artifacts : existsSync(join(artifacts, 'submission')) ? join(artifacts, 'submission') :
        existsSync(join(artifacts, 'output')) ? join(artifacts, 'output') : artifacts;
      const dir = await mkdtemp(join(scratch, 'probe-'));
      const sub = join(dir, 'submission');
      const logs = join(dir, 'logs');
      try {
        if (!(await lstat(subdir)).isDirectory()) throw new Error('动态评分产物目录无效');
        await Promise.all([stageOrderV2ContainerFiles(subdir, sub), ensureOrderV2WritableDirectory(logs)]);
        const cacheKey = probeId ? JSON.stringify([identity.image_id, identity.task_files_sha256,
          probeId, await hashOrderV2BuildContext(sub)]) : null;
        const previous = cacheKey && verifiedArtifactProbes.get(cacheKey);
        if (previous) return {...structuredClone(previous), reused:true, verifier_image:identity.image_id};
        const proc = await runEphemeralDockerCmd(orderV2VerifierArgs({image: identity.image_id, submissionDir: sub,
          logsDir: logs, dataMounts}), {timeoutMs: 600000, signal, maxBufferBytes: 1024 * 1024});
        signal?.throwIfAborted();
        if (proc.status !== 0) throw new Error(`正式评分容器执行失败(exit=${proc.status}): ${proc.stderr.slice(-500)}`);
        const metricPath = join(logs, 'metrics.json'), rewardPath = join(logs, 'reward.txt');
        for (const file of [metricPath, rewardPath]) {
          if (!(await lstat(file)).isFile()) throw new Error('正式评分回执不是普通文件');
        }
        const [raw, reward] = await Promise.all([readFile(metricPath, 'utf8'), readFile(rewardPath, 'utf8')]);
        const grade = JSON.parse(raw);
        grade.reward = resolveOrderV2VerifierReward(proc.status, reward, grade);
        const result = {code: proc.status, stdout: proc.stdout, stderr: proc.stderr, grade};
        if (cacheKey) rememberReceipt(verifiedArtifactProbes, cacheKey, structuredClone({...result, stdout:'', stderr:''}), 128);
        return {...result, reused:false, verifier_image:identity.image_id};
      } finally {
        await rm(dir, {recursive: true, force: true});
      }
    },
  };
}

/** Normalize only disposable build copies, so COPY preserves usable permissions for the image's non-root user. */
async function normalizeContainerCopyPermissions(root: string): Promise<void> {
  await chmod(root, 0o755);
  for (const entry of await readdir(root, {withFileTypes: true})) {
    const path = join(root, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('容器 staging 禁止符号链接');
    if (info.isDirectory()) await normalizeContainerCopyPermissions(path);
    else if (info.isFile()) await chmod(path, info.mode & 0o111 ? 0o755 : 0o644);
  }
}

export async function stageOrderV2ContainerFiles(srcDir: string, dstDir: string): Promise<void> {
  if (!existsSync(srcDir)) return;
  const rootStat = await lstat(srcDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`拒绝复制符号链接输出目录: ${srcDir}`);
  }
  if (!rootStat.isDirectory()) return;
  await mkdir(dstDir, { recursive: true });
  await chmod(dstDir, 0o755);
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === '__pycache__' || ent.name === '.DS_Store' || ent.name.endsWith('.pyc') || ent.name.endsWith('.pyo')) {
      continue;
    }
    const sPath = join(srcDir, ent.name);
    const dPath = join(dstDir, ent.name);
    const st = await lstat(sPath);
    if (st.isSymbolicLink()) {
      throw new Error(`检测到禁止交付的符号链接: ${sPath}`);
    }
    if (st.isDirectory()) {
      await stageOrderV2ContainerFiles(sPath, dPath);
    } else if (st.isFile()) {
      await copyFile(sPath, dPath);
      const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
      await chmod(dPath, mode);
    }
  }
}

/** Explicit chmod is necessary because mkdir modes are masked by the host umask. */
export async function ensureOrderV2WritableDirectory(path: string): Promise<void> {
  await mkdir(path, {recursive: true, mode: 0o777});
  await chmod(path, 0o777);
}

export interface OrderV2AnswerInputBinding {
  schema_version: 'ale.answer-input.v1';
  configuration: { model: string; reasoning_effort: string; timeout_ms: number; developer_instructions: string };
  input_sha256: string;
}

/** Only actual answer inputs are frozen. Scoring scripts and reference solutions are deliberately excluded. */
export async function createOrderV2AnswerInputBinding(
  taskDir: string,
  configuration: OrderV2AnswerInputBinding['configuration'],
): Promise<OrderV2AnswerInputBinding> {
  const input = {
    instruction_sha256: sha256Hex(await readFile(join(taskDir, 'instruction.md'))),
    environment_sha256: await hashOrderV2BuildContext(join(taskDir, 'environment')),
    configuration,
  };
  return {schema_version: 'ale.answer-input.v1', configuration, input_sha256: sha256Hex(JSON.stringify(input))};
}

export async function assertOrderV2SavedAnswerInput(taskDir: string, previous: unknown, configuration?: OrderV2AnswerInputBinding['configuration']): Promise<OrderV2AnswerInputBinding> {
  const saved = previous as OrderV2AnswerInputBinding | undefined;
  if (saved?.schema_version !== 'ale.answer-input.v1' || !saved.configuration || !/^[0-9a-f]{64}$/.test(saved.input_sha256)) {
    throw new Error('既有轨迹缺少冻结作答输入身份，不能正式重评');
  }
  const current = await createOrderV2AnswerInputBinding(taskDir, configuration ?? saved.configuration);
  if (current.input_sha256 !== saved.input_sha256) throw new Error('作答输入已改变，不能复用旧答案重评');
  return saved;
}

/** Container reward.txt is authoritative. Metrics may corroborate it, never override it. */
export function resolveOrderV2VerifierReward(
  exitCode: number | null,
  rewardText: string,
  metrics: unknown,
): 0 | 1 {
  if (exitCode !== 0) throw new Error('正式评分容器未成功退出');
  let reward: unknown;
  try {
    reward = JSON.parse(rewardText.trim());
  } catch {
    throw new Error('正式评分缺少有效 reward.txt');
  }
  if (reward !== 0 && reward !== 1) throw new Error('正式评分 reward.txt 必须为精确数值 0 或 1');
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
    throw new Error('正式评分 metrics 格式无效');
  }
  const observed = metrics as Record<string, unknown>;
  if (('reward' in observed && observed.reward !== reward) ||
      ('success' in observed && observed.success !== (reward === 1)) ||
      (reward === 1 && observed.key_gates_passed === false) ||
      (reward === 1 && 'normalized_score' in observed && observed.normalized_score !== 1)) {
    throw new Error('正式评分 reward.txt 与 metrics 矛盾');
  }
  return reward;
}

export function assertOrderV2ContainerRegradeResult(image: string | undefined, status: number | null, gradeData: unknown, reward: number): void {
  if (!image || status !== 0 || !gradeData || (reward !== 0 && reward !== 1)) {
    throw new Error('正式容器重评失败或未产出完整评分回执，禁止宿主回退');
  }
}

export async function executeOrderV2SingleRun(params: {
  taskDir: string;
  imageTag: string;
  verifierImageTag?: string;
  runIndex: number;
  runId?: string;
  model?: string;
  reasoningEffort?: string;
  timeoutSec?: number;
  timeoutMs?: number;
  developmentOnly?: boolean;
  abortSignal?: AbortSignal;
}): Promise<{
  metadata: OrderV2RunMetadata;
  runDir: string;
  failedItems: unknown[];
}> {
  const root = resolve(params.taskDir);
  if (params.developmentOnly) await assertOrderV2DevelopmentDirectory(root);
  const modeFlags = orderV2ExecutionFlags(params.developmentOnly);
  const hasSeparateVerifier = Boolean(params.verifierImageTag);
  const instruction = await readFile(join(root, 'instruction.md'), 'utf8');
  const [agentIdentity, verifierIdentity] = await Promise.all([readOrderV2ImageIdentity(params.imageTag, !params.developmentOnly),readOrderV2ImageIdentity(params.verifierImageTag || params.imageTag, !params.developmentOnly)]);
  if (agentIdentity.base_image_id !== verifierIdentity.base_image_id) throw new Error('Agent 与 Verifier 基础镜像身份不同');
  params = {...params, imageTag:agentIdentity.image_id, verifierImageTag:verifierIdentity.image_id};
  const environmentBinding = await createOrderV2EvidenceBinding(root, {agentImageDigest:agentIdentity.image_id,verifierImageDigest:verifierIdentity.image_id});
  if ([agentIdentity, verifierIdentity].some(identity => identity.task_files_sha256 !== environmentBinding.task_files_sha256)) {
    throw new Error('镜像与当前冻结题包不同，须重新构建');
  }
  const taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
  const rawRunKey = params.runId || `run_${String(params.runIndex).padStart(3, '0')}`;
  const normRun = normalizeOrderV2RunDirName(rawRunKey, params.runIndex);
  const model = params.model || ALE_DEFAULT_CALIBRATION_MODEL;
  const reasoningEffort = params.reasoningEffort || defaultAleReasoningEffort(model);
  const { timeoutSec, timeoutMs: effectiveTimeoutMs } = resolveOrderV2DefaultTimeoutSec(taskCard, {
    timeoutSec: params.timeoutSec,
    timeoutMs: params.timeoutMs,
  });

  const answerInputBinding = await createOrderV2AnswerInputBinding(root, {
    model, reasoning_effort: reasoningEffort, timeout_ms: effectiveTimeoutMs,
    developer_instructions: ALE_V2_DEFAULT_DEVELOPER_INSTRUCTIONS,
  });

  const trajBucket = normRun.isControl ? 'control_trajectories' : 'trajectories';
  const trajRunDir = join(root, trajBucket, normRun.dirName);
  const submissionOutDir = join(trajRunDir, 'submission');
  await rm(trajRunDir, { recursive: true, force: true });
  await mkdir(submissionOutDir, { recursive: true });

  const sandboxParent = getColimaSafeSandboxParent();
  await mkdir(sandboxParent, { recursive: true, mode: 0o700 });
  const runWorkRoot = await mkdtemp(join(sandboxParent, `${normRun.dirName}-`));
  // Keep working_directory 100% empty on host — zero task data, zero shared tmp, zero submission files inside agent_cwd!
  const hostEmptyWorkDir = join(runWorkRoot, 'agent_cwd');
  const containerRoDataStagingDir = join(runWorkRoot, '_container_ro_data');
  const wsSubmission = join(runWorkRoot, 'submission');
  const wsHostScratch = join(runWorkRoot, 'host_scratch');
  const verifierLogsDir = join(runWorkRoot, 'verifier-logs');
  const containerId = `ale-run-${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  let containerStarted = false;
  let containerStopped = false;
  const stopContainer = async (): Promise<void> => {
    if (!containerStarted || containerStopped) return;
    containerStopped = true;
    await runAsyncCmd('docker', ['rm', '-f', containerId], { timeoutMs: 15_000 }).catch(() => {});
  };

  let runCommitted = false;
  try {
    if (params.abortSignal?.aborted) {
      throw new Error('ALE Order v2 运行在启动前已取消');
    }

    await mkdir(hostEmptyWorkDir, { recursive: true, mode: 0o700 });
    await ensureOrderV2WritableDirectory(wsSubmission);
    await mkdir(wsHostScratch, { recursive: true, mode: 0o700 });
    await ensureOrderV2WritableDirectory(verifierLogsDir);

    const srcDataDir = existsSync(join(root, 'environment', 'data'))
      ? join(root, 'environment', 'data')
      : join(root, 'environment', 'input');
    const envDf = await readFile(join(root, 'environment', 'Dockerfile'), 'utf8').catch(() => '');
    const hasSubdirDataCopy = ORDER_V2_BUILT_IN_DATA_COPY_RE.test(envDf);

    let roDataHostDir = srcDataDir;
    if (existsSync(srcDataDir)) {
      await stageOrderV2ContainerFiles(srcDataDir, containerRoDataStagingDir);
      roDataHostDir = containerRoDataStagingDir;
    }
    const dataMounts = existsSync(srcDataDir) && !hasSubdirDataCopy ? ['-v', `${roDataHostDir}:/workspace/data:ro`] : [];

    // 1. 宿主机预启硬化 --network none --cpus=2 --memory=4g 答题容器（容器内 /tmp 独立可写，严禁绑定宿主 scratch 目录）
    containerStarted = true;
    const startProc = await runAsyncCmd(
      'docker',
      [
        'run',
        '-d',
        '--name',
        containerId,
        '--network',
        'none',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        '--pids-limit=256',
        '--memory=4g',
        '--cpus=2',
        ...dataMounts,
        '-v',
        `${wsSubmission}:/workspace/submission:rw`,
        '-w',
        '/workspace',
        params.imageTag,
        'bash',
        '-lc',
        `([ -e /workspace/input ] || ln -s /workspace/data /workspace/input 2>/dev/null || true); ([ -e /workspace/output ] || ln -s /workspace/submission /workspace/output 2>/dev/null || true); exec sleep ${timeoutSec > 0 ? timeoutSec + 600 : 'infinity'}`,
      ],
      { timeoutMs: 60_000, signal: params.abortSignal },
    );
    if (startProc.aborted || params.abortSignal?.aborted) {
      await stopContainer();
      throw new Error('ALE Order v2 容器启动期已取消');
    }
    if (startProc.status !== 0) {
      containerStarted = false;
      throw new Error(`启动隔离容器失败: ${startProc.stderr}`);
    }

    const [activeDockerHost, bunBin] = await Promise.all([
      resolveActiveDockerHostAsync(),
      findBunBinaryAsync(),
    ]);
    const bridgeArgs = [MCP_BRIDGE_PATH, containerId, '/workspace', ...(activeDockerHost ? [activeDockerHost] : [])];

    const agentMetaDir = join(runWorkRoot, '_agent_meta');
    await mkdir(agentMetaDir, { recursive: true, mode: 0o700 });
    const realWorkRoot = await realpath(runWorkRoot).catch(() => runWorkRoot);
    const realEmptyWorkDir = await realpath(hostEmptyWorkDir).catch(() => hostEmptyWorkDir);
    const codexEventsPath = join(trajRunDir, 'codex-events.jsonl');

    const scrubCtx: ScrubHostPathsContext = {
      workspaceDir: hostEmptyWorkDir,
      realWorkspaceDir: realEmptyWorkDir,
      workRoot: runWorkRoot,
      realWorkRoot,
      hostHome: homedir(),
      repoRoot: REPO_ROOT,
    };

    const startPerfMs = Date.now();
    const startedUtc = new Date(startPerfMs).toISOString();
    let execRes: {
      code: number;
      timedOut: boolean;
      aborted: boolean;
      scrubbedEvents: string;
      telemetry?: OrderV2AgentInvokeResult['telemetry'];
    };
    try {
      const agentRun = await (runAgent as unknown as (opts: Record<string, unknown>) => Promise<OrderV2AgentInvokeResult>)({
        task_type: 'ale_order_v2_rollout',
        provider: 'codex',
        model,
        reasoning_effort: reasoningEffort,
        directory: agentMetaDir,
        working_directory: hostEmptyWorkDir,
        workspace_mode: 'direct',
        output_directory: wsSubmission,
        scratch_directory: wsHostScratch,
        output_format: 'artifacts',
        settle_mode: 'observe',
        system_prompt: ALE_V2_DEFAULT_DEVELOPER_INSTRUCTIONS,
        prompt: instruction,
        timeout_ms: effectiveTimeoutMs,
        stall_timeout_ms: 0,
        signal: params.abortSignal,
        onKillCleanup: () => {
          void stopContainer();
        },
        capabilities: {
          shell: false,
          web_search: false,
          network: false,
          skills_mode: 'none',
          load_project_docs: false,
          mcp_servers: {
            ale_container: {
              command: bunBin,
              args: bridgeArgs,
              enabled: true,
              approval_mode: 'approve',
              startup_timeout_sec: 30,
              tool_timeout_sec: timeoutSec === 0 ? 86400 : 600,
            },
          },
        },
        codex_options: {
          session_mode: 'isolated_home',
          disable_host_tools: true,
          host_output_writable: false,
          omit_minimal_read: true,
          stall_timeout_ms: 0,
          scrub_work_root: realWorkRoot,
          config_overrides: {
            suppress_unstable_features_warning: true,
          },
        },
        validate: (v: unknown) => v as ArtifactsOutputPayload,
      });
      if (params.abortSignal?.aborted) {
        await stopContainer();
        throw new Error('ALE Order v2 运行已取消');
      }
      const rawEvents = await readFile(agentRun.diagnostic_path, 'utf8').catch(() => '');
      const scrubbedEvents = scrubOrderV2CodexEventsJsonl(rawEvents, scrubCtx);
      await writeFile(codexEventsPath, scrubbedEvents, 'utf8');
      const timedOut = Boolean(agentRun.telemetry?.timed_out);
      execRes = {
        code: timedOut ? 124 : (agentRun.telemetry?.exit_code ?? -1),
        timedOut,
        aborted: false,
        scrubbedEvents,
        telemetry: agentRun.telemetry,
      };
    } catch (err) {
      await stopContainer();
      throw err;
    }
    const elapsedSeconds = Number(((Date.now() - startPerfMs) / 1000).toFixed(2));
    await stopContainer();

    // 2. 拒收符号链接并拷贝提交目录 submission/
    let symlinkViolation = false;
    try {
      await stageOrderV2ContainerFiles(wsSubmission, submissionOutDir);
    } catch {
      symlinkViolation = true;
    }

    // 3. 在全新 --network none --cpus=1 --memory=1g 独立评分容器内无参执行 bash /tests/test.sh
    const verifierTag = params.verifierImageTag || params.imageTag;
    const containerTestsDir = join(runWorkRoot, '_container_ro_tests');
    if (!hasSeparateVerifier) await stageOrderV2ContainerFiles(join(root, 'tests'), containerTestsDir);
    const verDfForMount =
      params.verifierImageTag && existsSync(join(root, 'tests', 'Dockerfile'))
        ? await readFile(join(root, 'tests', 'Dockerfile'), 'utf8').catch(() => '')
        : envDf;
    const verHasSubdirDataCopy = ORDER_V2_VERIFIER_DATA_COPY_RE.test(verDfForMount);
    const verifierDataMounts =
      existsSync(srcDataDir) && !verHasSubdirDataCopy ? ['-v', `${roDataHostDir}:/workspace/data:ro`] : [];

    let verifierReward: 0 | 1 = 0;
    let verifierMetrics: Record<string, unknown> = { reward: 0.0, normalized_score: 0.0, success: false, items: [] };
    let verifierStdout = '';
    let verifierStderr = '';

    if (!symlinkViolation && !execRes.aborted && !execRes.timedOut) {
      const gradeProc = await runEphemeralDockerCmd(
        orderV2VerifierArgs({image: verifierTag, submissionDir: submissionOutDir, logsDir: verifierLogsDir,
          dataMounts: verifierDataMounts, legacyTestsDir: hasSeparateVerifier ? undefined : containerTestsDir}),
        { timeoutMs: 600_000, maxBufferBytes: 16 * 1024 * 1024, signal: params.abortSignal },
      );
      if (gradeProc.aborted || params.abortSignal?.aborted) {
        throw new Error('ALE Order v2 判分期已取消');
      }
      verifierStdout = gradeProc.stdout || '';
      verifierStderr = gradeProc.stderr || '';

      const rewardTxt = await readFile(join(verifierLogsDir, 'reward.txt'), 'utf8').catch(() => '');
      verifierMetrics = {};
      if (existsSync(join(verifierLogsDir, 'metrics.json'))) {
        try {
          verifierMetrics = JSON.parse(await readFile(join(verifierLogsDir, 'metrics.json'), 'utf8'));
        } catch {
          throw new Error('正式评分 metrics.json 无法解析');
        }
      }
      verifierReward = resolveOrderV2VerifierReward(gradeProc.status, rewardTxt, verifierMetrics);
    }

    // 4. 转换并全量脱敏 messages.json + sandbox-tool-calls.jsonl，再复算精确可观测 token 与专业软件调用
    const { messages: rawMessages, sandboxToolCalls: rawSandboxCalls } = convertCodexEventsToV2Messages({
      rawEventsJsonl: execRes.scrubbedEvents,
      userPrompt: instruction,
      systemPrompt: ALE_V2_DEFAULT_DEVELOPER_INSTRUCTIONS,
    });
    const { messages, sandboxToolCalls } = scrubOrderV2MessagesAndToolCalls(
      rawMessages,
      rawSandboxCalls,
      scrubCtx,
    );
    const tokStats = await countCl100kLogicalTokensAsync(messages, params.abortSignal);
    if (params.abortSignal?.aborted) {
      throw new Error('ALE Order v2 运行已取消');
    }
    const rawSoftware = resolveOrderV2DeclaredSoftware(taskCard);
    const swStats = countProfessionalSoftwareCalls(
      messages,
      rawSoftware,
      Array.isArray(taskCard.requiredSystemPackages) ? taskCard.requiredSystemPackages : undefined,
    );

    // 提取 thread_id 与 provider_usage_separate（超时 SIGKILL 未刷出 turn.completed 时从原生会话 telemetry 回填）
    let threadId = normRun.dirName;
    let inTok = 0;
    let outTok = 0;
    let cacheTok = 0;
    let cacheWriteTok = 0;
    let reasonTok = 0;
    for (const line of execRes.scrubbedEvents.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev?.type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id.trim()) {
          threadId = ev.thread_id.trim();
        }
        if (ev?.type === 'turn.completed' && ev.usage) {
          inTok += Number(ev.usage.input_tokens ?? 0);
          outTok += Number(ev.usage.output_tokens ?? 0);
          cacheTok += Number(ev.usage.cached_input_tokens ?? 0);
          cacheWriteTok += Number(ev.usage.cache_write_input_tokens ?? 0);
          reasonTok += Number(ev.usage.reasoning_output_tokens ?? 0);
        }
      } catch {
        // ignore malformed partial line
      }
    }

    const { exitCode, terminationStatus, providerUsage } = resolveOrderV2AgentExitAndUsage({
      timedOut: execRes.timedOut,
      aborted: execRes.aborted,
      telemetry: execRes.telemetry,
      eventUsage: {
        input_tokens: inTok,
        cached_input_tokens: cacheTok,
        cache_write_input_tokens: cacheWriteTok,
        output_tokens: outTok,
        reasoning_output_tokens: reasonTok,
      },
      toolCalls: swStats.allToolCalls,
    });

    const slugOrdinalFields: Record<string, number[]> = {};
    for (const [slug, ords] of Object.entries(swStats.per_slug_ordinals)) {
      slugOrdinalFields[`verified_${slug}_tool_call_ordinals`] = ords;
    }

    const finalReward: 0 | 1 = !symlinkViolation && !execRes.timedOut && !execRes.aborted ? verifierReward : 0;
    const finalBinding = await createOrderV2EvidenceBinding(root, {agentImageDigest:agentIdentity.image_id,verifierImageDigest:verifierIdentity.image_id});
    if (!environmentBinding || JSON.stringify(environmentBinding)!==JSON.stringify(finalBinding)) throw new Error('题包在标定期间改变，运行不能绑定正式证据');
    const metadata: OrderV2RunMetadata = {
      ...modeFlags,
      environment_identity: { agent:agentIdentity, verifier:verifierIdentity },
      answer_input_binding: answerInputBinding,
      run: normRun.runNumber,
      run_id: threadId,
      model,
      reasoning_effort: reasoningEffort,
      harness: 'Codex',
      timeout_sec: timeoutSec,
      started_utc: startedUtc,
      elapsed_seconds: elapsedSeconds,
      timeout: execRes.timedOut,
      termination_status: terminationStatus,
      codex_exit_code: exitCode,
      tool_calls: swStats.allToolCalls,
      audited_tool_calls: sandboxToolCalls.length,
      trajectory_tokens_cl100k_base_observable: tokStats.total_tokens,
      tokens_by_role: {
        system: tokStats.per_role.system ?? 0,
        user: tokStats.per_role.user ?? 0,
        assistant: tokStats.per_role.assistant ?? 0,
        tool: tokStats.per_role.tool ?? 0,
      },
      image_segments_excluded: tokStats.image_segments_excluded,
      provider_usage_separate: providerUsage,
      verifier: {
        ...modeFlags,
        binding: environmentBinding,
        reward: finalReward,
        metrics: verifierMetrics,
        stdout: verifierStdout,
        stderr: verifierStderr,
      },
      success: finalReward === 1,
      professional_calls: swStats.totalCalls,
      verified_professional_tool_call_ordinals: swStats.ordinals,
      ...slugOrdinalFields,
      professional_software_breakdown: swStats.perSoftware,
    };

    const sandboxJsonl = sandboxToolCalls.map((tc) => JSON.stringify(tc)).join('\n');
    await writeFile(
      join(trajRunDir, 'sandbox-tool-calls.jsonl'),
      sandboxJsonl ? `${sandboxJsonl}\n` : '',
      'utf8',
    );
    await writeFile(join(trajRunDir, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`, 'utf8');
    await writeFile(join(trajRunDir, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    runCommitted = true;

    const rawItems = Array.isArray((verifierMetrics as any)?.items) ? (verifierMetrics as any).items : [];
    const failedItems = rawItems
      .filter((it: any) => !it?.passed)
      .map((it: any) => ({ criterion_id: it.criterion_id, score: it.score, observed: it.observed }));

    return { metadata, runDir: trajRunDir, failedItems };
  } finally {
    await stopContainer();
    if (!runCommitted) {
      await rm(trajRunDir, { recursive: true, force: true }).catch(() => {});
    }
    try {
      await runAsyncCmd('chmod', ['-R', 'u+w', runWorkRoot], { timeoutMs: 10_000 });
      await rm(runWorkRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp sandbox cleanup
    }
  }
}

function resolveSavedRunDirAndSubmission(
  taskRoot: string,
  runIdOrSubRunKey: string,
): { runDir: string; submissionDir: string } {
  const norm = normalizeOrderV2RunDirName(runIdOrSubRunKey);
  const candidateRunDirs = norm.isControl
    ? [
        join(taskRoot, 'control_trajectories', runIdOrSubRunKey),
        join(taskRoot, 'control_trajectories', norm.dirName),
      ]
    : [
        join(taskRoot, 'trajectories', norm.dirName),
        join(taskRoot, 'trajectories', runIdOrSubRunKey),
      ];

  for (const rDir of candidateRunDirs) {
    if (!existsSync(rDir)) continue;
    const subCand = join(rDir, 'submission');
    if (existsSync(subCand)) {
      return { runDir: rDir, submissionDir: subCand };
    }
    const legacyOutCand = join(rDir, 'artifacts', 'output');
    if (existsSync(legacyOutCand)) {
      return { runDir: rDir, submissionDir: legacyOutCand };
    }
  }
  const primary = candidateRunDirs[0]!;
  throw new Error(`未找到 Order v2 已存轨迹产物目录: ${join(primary, 'submission')}`);
}

/**
 * 零模型调用离线重评 Order v2 已存轨迹提交（优先检查 `trajectories/run_00X/submission`，回退兼容 `trajectories/cal_run_0X/artifacts/output`）：
 * - 若传入 `verifierImageTag` / `imageTag`，在独立 `--network none` 评分容器内无参执行 `bash /tests/test.sh`；
 * - 缺少冻结评分镜像时失败关闭；不在宿主执行题包评分器。
 */
export async function regradeOrderV2SavedRun(params: {
  taskDir: string;
  runId: string;
  imageTag?: string;
  verifierImageTag?: string;
  model?: string;
  reasoningEffort?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
}): Promise<{
  success: boolean;
  reward: 0 | 1;
  normalized_score: number;
  termination_status: string;
  failed_items: unknown[];
  run_dir: string;
}> {
  if (params.signal?.aborted) {
    throw new Error('ALE Order v2 离线重评已取消');
  }
  const root = resolve(params.taskDir);
  const { runDir: trajRunDir, submissionDir } = resolveSavedRunDirAndSubmission(root, params.runId);
  const previousMetadata = JSON.parse(await readFile(join(trajRunDir,'metadata.json'),'utf8').catch(()=>'null'));
  const hasSeparateVerifier = Boolean(params.verifierImageTag);
  const verifierRef = params.verifierImageTag || params.imageTag;
  if (!verifierRef) throw new Error('Order v2 重评需要冻结的评分镜像，禁止宿主回退');
  let regradeIdentity: {agent:OrderV2ImageIdentity;verifier:OrderV2ImageIdentity} | undefined;
  if (verifierRef) {
    if (!params.model || !params.reasoningEffort || params.timeoutSec === undefined) {
      throw new Error('正式重评缺少当前作答配置');
    }
    const taskCard = JSON.parse(await readFile(join(root, 'task_card.json'), 'utf8'));
    const {timeoutMs} = resolveOrderV2DefaultTimeoutSec(taskCard, {timeoutSec: params.timeoutSec});
    await assertOrderV2SavedAnswerInput(root, previousMetadata?.answer_input_binding, {
      model: params.model, reasoning_effort: params.reasoningEffort, timeout_ms: timeoutMs,
      developer_instructions: ALE_V2_DEFAULT_DEVELOPER_INSTRUCTIONS,
    });
    const priorAgent = previousMetadata?.environment_identity?.agent?.image_id;
    if (!priorAgent) throw new Error('既有轨迹缺少真实 Agent 镜像身份，不能晋升正式重评');
    const [agent,verifier] = await Promise.all([readOrderV2ImageIdentity(priorAgent),readOrderV2ImageIdentity(verifierRef)]);
    if (agent.base_image_id!==verifier.base_image_id) throw new Error('重评与原作答基础镜像不同');
    regradeIdentity={agent,verifier}; params={...params,verifierImageTag:verifier.image_id};
  }
  const regradeBinding = regradeIdentity ? await createOrderV2EvidenceBinding(root,{agentImageDigest:regradeIdentity.agent.image_id,verifierImageDigest:regradeIdentity.verifier.image_id}) : null;
  if (regradeIdentity && regradeIdentity.verifier.task_files_sha256 !== regradeBinding?.task_files_sha256) {
    throw new Error('重评镜像与当前评分器不同，须重新构建');
  }
  const srcDataDir = existsSync(join(root, 'environment', 'data'))
    ? join(root, 'environment', 'data')
    : join(root, 'environment', 'input');

  const sandboxParent = getColimaSafeSandboxParent();
  await mkdir(sandboxParent, { recursive: true, mode: 0o700 });
  const gradeTmp = await mkdtemp(join(sandboxParent, `regrade-${params.runId}-`));
  try {
    const verifierLogsDir = join(gradeTmp, 'verifier-logs');
    await ensureOrderV2WritableDirectory(verifierLogsDir);
    const outJson = join(verifierLogsDir, 'metrics.json');

    let gradeData: any = null;
    let verifierStdout = '';
    let verifierStderr = '';
    let dockerRewardFloat = NaN;
    let gradeExitStatus: number | null = null;

    const effectiveVerifierImg = params.verifierImageTag || params.imageTag;
    if (effectiveVerifierImg) {
      const verDfPath =
        existsSync(join(root, 'tests', 'Dockerfile')) && (params.verifierImageTag || !existsSync(join(root, 'environment', 'Dockerfile')))
          ? join(root, 'tests', 'Dockerfile')
          : existsSync(join(root, 'tests', 'Dockerfile'))
            ? join(root, 'tests', 'Dockerfile')
            : join(root, 'environment', 'Dockerfile');
      const verDf = await readFile(verDfPath, 'utf8').catch(() => '');
      const hasSubdirDataCopy = ORDER_V2_VERIFIER_DATA_COPY_RE.test(verDf);
      let hostDataDir = srcDataDir;
      let hostSubDir = submissionDir;
      let hostTestsDir = join(root, 'tests');
      {
        if (existsSync(srcDataDir)) {
          hostDataDir = join(gradeTmp, 'data');
          await stageOrderV2ContainerFiles(srcDataDir, hostDataDir);
        }
        hostSubDir = join(gradeTmp, 'submission');
        hostTestsDir = join(gradeTmp, 'tests');
        await stageOrderV2ContainerFiles(submissionDir, hostSubDir);
        if (!hasSeparateVerifier) await stageOrderV2ContainerFiles(join(root, 'tests'), hostTestsDir);
      }
      const dataMounts = existsSync(hostDataDir) && !hasSubdirDataCopy ? ['-v', `${hostDataDir}:/workspace/data:ro`] : [];

      const dockerGrade = await runEphemeralDockerCmd(
        orderV2VerifierArgs({image: effectiveVerifierImg, submissionDir: hostSubDir, logsDir: verifierLogsDir,
          dataMounts, legacyTestsDir: hasSeparateVerifier ? undefined : hostTestsDir}),
        { timeoutMs: 300_000, maxBufferBytes: 16 * 1024 * 1024, signal: params.signal },
      );
      if (dockerGrade.aborted || params.signal?.aborted) {
        throw new Error('ALE Order v2 离线重评已取消');
      }
      gradeExitStatus = dockerGrade.status ?? 1;
      verifierStdout = dockerGrade.stdout || '';
      verifierStderr = dockerGrade.stderr || '';
      const rewardTxt = await readFile(join(verifierLogsDir, 'reward.txt'), 'utf8').catch(() => '');
      const hasContainerMetrics = existsSync(outJson);
      if (hasContainerMetrics) {
        try {
          gradeData = JSON.parse(await readFile(outJson, 'utf8'));
        } catch {
          throw new Error('正式重评 metrics.json 无法解析');
        }
      }
      dockerRewardFloat = resolveOrderV2VerifierReward(gradeExitStatus, rewardTxt, hasContainerMetrics ? gradeData : {});
      if (!gradeData) {
        const okReward = dockerRewardFloat === 1;
        gradeData = {
          reward: okReward ? 1 : 0,
          normalized_score: okReward ? 1.0 : 0.0,
          success: okReward,
          items: [],
        };
      }
    }

    assertOrderV2ContainerRegradeResult(effectiveVerifierImg, gradeExitStatus, gradeData, dockerRewardFloat);

    if (!gradeData) {
      throw new Error(`Order v2 离线重评未能生成评分结果: ${params.runId}`);
    }

    const rawScore = typeof gradeData?.normalized_score === 'number' ? gradeData.normalized_score : 0;
    const rawReward = dockerRewardFloat as 0 | 1;

    params.signal?.throwIfAborted();

    // Only update legacy grade.json if it already existed in an unmigrated cal_run_0X directory
    const legacyGradeJsonPath = join(trajRunDir, 'grade.json');
    if (existsSync(legacyGradeJsonPath)) {
      const gradeTmpPath = join(trajRunDir, `.grade.${randomUUID()}.tmp`);
      await writeFile(gradeTmpPath, `${JSON.stringify({ ...gradeData, reward: rawReward }, null, 2)}\n`, 'utf8');
      await rename(gradeTmpPath, legacyGradeJsonPath);
    }

    let prevMeta: any = null;
    const metaPath = join(trajRunDir, 'metadata.json');
    if (existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(await readFile(metaPath, 'utf8'));
      } catch {
        prevMeta = null;
      }
    }
    const timedOut = Boolean(prevMeta?.timeout ?? prevMeta?.timed_out ?? prevMeta?.termination_status === 'timeout');
    const finalReward: 0 | 1 = timedOut ? 0 : rawReward;
    const terminationStatus = String(prevMeta?.termination_status ?? (timedOut ? 'timeout' : 'completed'));

    if (prevMeta && typeof prevMeta === 'object') {
      const freshVerifierStdout =
        verifierStdout ||
        `ALE_REWARD=${finalReward} RAW_SCORE=${rawScore.toFixed(6)}\n`;
      const finalBinding = regradeIdentity ? await createOrderV2EvidenceBinding(root,{agentImageDigest:regradeIdentity.agent.image_id,verifierImageDigest:regradeIdentity.verifier.image_id}) : null;
      if (regradeIdentity && (!regradeBinding || JSON.stringify(regradeBinding)!==JSON.stringify(finalBinding))) throw new Error('题包在重评期间改变');
      const nextMeta: Record<string, unknown> = {
        ...prevMeta,
        environment_identity: regradeIdentity ?? null,
        formal_eligible: Boolean(regradeIdentity),
        timeout: timedOut,
        termination_status: terminationStatus,
        verifier: {
          binding: regradeBinding,
          reward: finalReward,
          metrics: { ...gradeData, reward: finalReward },
          stdout: freshVerifierStdout,
          stderr: verifierStderr,
        },
        success: finalReward === 1,
      };
      if ('reward' in prevMeta) nextMeta.reward = finalReward;
      if ('raw_score' in prevMeta) nextMeta.raw_score = rawScore;

      const metaTmpPath = join(trajRunDir, `.metadata.${randomUUID()}.tmp`);
      await writeFile(metaTmpPath, `${JSON.stringify(nextMeta, null, 2)}\n`, 'utf8');
      await rename(metaTmpPath, metaPath);
    }

    if (existsSync(join(root, 'trajectories')) || existsSync(join(root, 'control_trajectories'))) {
      await ensureOrderV2TaskEvidence({ taskDir: root, onlyTrajectoryDerived: true });
    }

    const failedItems = Array.isArray(gradeData?.items)
      ? gradeData.items
          .filter((it: any) => !it?.passed)
          .map((it: any) => ({ criterion_id: it.criterion_id, score: it.score, observed: it.observed }))
      : [];

    return {
      success: finalReward === 1,
      reward: finalReward,
      normalized_score: rawScore,
      termination_status: terminationStatus,
      failed_items: failedItems,
      run_dir: trajRunDir,
    };
  } finally {
    await rm(gradeTmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** One development-only reference/empty/variant probe. Caller owns parallel scheduling; no formal evidence is written. */
export async function executeOrderV2DevelopmentCheck(params: Parameters<typeof runOrderV2DevelopmentCheck>[0]): Promise<Record<string, unknown>> {
  const root = resolve(params.taskDir);
  await assertOrderV2DevelopmentDirectory(root);
  if (!/^[a-zA-Z0-9_-]+$/.test(params.checkId)) throw new Error('开发检查 ID 必须为安全路径段');
  const output = join(root, 'development-checks', params.checkId);
  if (existsSync(output)) throw new Error('开发检查目录已存在，须使用新的 checkId 保留历史回执');
  try {
    return await runOrderV2DevelopmentCheck(params);
  } catch (error) {
    await mkdir(output, {recursive: true});
    await writeFile(join(output, 'result.json'), JSON.stringify({
      ...orderV2ExecutionFlags(true), check_id: params.checkId, passed: false,
      cancelled: params.signal?.aborted === true,
      error: error instanceof Error ? error.message : String(error),
    }, null, 2) + '\n');
    throw error;
  }
}

async function runOrderV2DevelopmentCheck(params: {
  taskDir: string;
  imageTag: string;
  verifierImageTag: string;
  checkId: string;
  runReference?: boolean;
  submissionDir?: string;
  expectedReward: 0 | 1;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const root = resolve(params.taskDir);
  await assertOrderV2DevelopmentDirectory(root);
  params.signal?.throwIfAborted();
  if (!/^[a-zA-Z0-9_-]+$/.test(params.checkId)) throw new Error('开发检查 ID 必须为安全路径段');
  const checkDir = join(root, 'development-checks', params.checkId);
  if (existsSync(checkDir)) throw new Error('开发检查目录已存在，须使用新的 checkId 保留历史回执');
  const [agent, verifier] = await Promise.all([
    readOrderV2ImageIdentity(params.imageTag, false),
    readOrderV2ImageIdentity(params.verifierImageTag, false),
  ]);
  const binding = await createOrderV2EvidenceBinding(root, {agentImageDigest: agent.image_id, verifierImageDigest: verifier.image_id});
  if (agent.base_image_id !== verifier.base_image_id ||
      [agent, verifier].some(identity => identity.task_files_sha256 !== binding.task_files_sha256)) {
    throw new Error('开发检查镜像与题包身份不一致');
  }
  const submission = join(checkDir, 'submission');
  const logs = join(checkDir, 'verifier-logs');
  await ensureOrderV2WritableDirectory(submission);
  await ensureOrderV2WritableDirectory(logs);
  if (params.submissionDir) {
    const source = await realpath(params.submissionDir);
    if (!source.startsWith(root + sep)) throw new Error('开发检查提交物必须位于独立题包副本内');
    await assertNoSymlinksRecursive(source);
    await stageOrderV2ContainerFiles(source, submission);
    await ensureOrderV2WritableDirectory(submission);
  }
  const data = existsSync(join(root, 'environment/data')) ? join(root, 'environment/data') : join(root, 'environment/input');
  const stagedData = join(checkDir, '_mounts', 'data');
  const stagedSolution = join(checkDir, '_mounts', 'solution');
  await Promise.all([
    stageOrderV2ContainerFiles(data, stagedData),
    stageOrderV2ContainerFiles(join(root, 'solution'), stagedSolution),
  ]);
  const mounts = existsSync(data) ? ['-v', `${stagedData}:/workspace/data:ro`] : [];
  let solveExit: number | null = null;
  if (params.runReference) {
    const solve = await runEphemeralDockerCmd([
      '--network', 'none', '--cpus=2', '--memory=4g', ...mounts,
      '-v', `${stagedSolution}:/solution:ro`, '-v', `${submission}:/workspace/submission:rw`,
      '-w', '/workspace', agent.image_id, 'bash', '-lc', 'bash /solution/solve.sh',
    ], {timeoutMs: 300000, signal: params.signal});
    params.signal?.throwIfAborted();
    solveExit = solve.status;
    await writeFile(join(checkDir, 'solve.log'), solve.stdout + '\n' + solve.stderr);
  }
  const grade = await runEphemeralDockerCmd(orderV2VerifierArgs({
    image: verifier.image_id, submissionDir: submission, logsDir: logs, dataMounts: mounts,
  }), {timeoutMs: 300000, signal: params.signal});
  params.signal?.throwIfAborted();
  await writeFile(join(checkDir, 'grade.log'), grade.stdout + '\n' + grade.stderr);
  const rewardText = await readFile(join(logs, 'reward.txt'), 'utf8').catch(() => '');
  const metrics = existsSync(join(logs, 'metrics.json')) ? JSON.parse(await readFile(join(logs, 'metrics.json'), 'utf8')) : {};
  const reward = resolveOrderV2VerifierReward(grade.status, rewardText, metrics);
  const finalBinding = await createOrderV2EvidenceBinding(root, {agentImageDigest: agent.image_id, verifierImageDigest: verifier.image_id});
  if (JSON.stringify(binding) !== JSON.stringify(finalBinding)) throw new Error('开发检查期间题包改变');
  const receipt = {
    ...orderV2ExecutionFlags(true), check_id: params.checkId, environment_identity: {agent, verifier}, binding,
    solve_exit_code: solveExit, grade_exit_code: grade.status, reward, metrics,
    expected_reward: params.expectedReward,
    passed: (!params.runReference || solveExit === 0) && reward === params.expectedReward,
  };
  await writeFile(join(checkDir, 'result.json'), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

export async function runOrderV2Calibration5x(params: {
  taskDir: string;
  runs?: number;
  parallel?: number;
  model?: string;
  withDemo?: boolean;
  demoModel?: string;
  reasoningEffort?: string;
  timeoutSec?: number;
  developmentOnly?: boolean;
  localBaseImageOverride?: string;
}) {
  const root = resolve(params.taskDir);
  if (params.developmentOnly) await assertOrderV2DevelopmentDirectory(root);
  if (params.localBaseImageOverride && !params.developmentOnly) throw new Error('替代基镜必须显式 developmentOnly');
  const runs = params.runs ?? 5;
  const totalUnits = runs + (params.withDemo ? 1 : 0);
  const parallel = Math.max(1, Math.min(totalUnits, params.parallel ?? totalUnits));

  const runNonce = randomUUID().slice(0, 8);
  const requestedAgentTag = `ale-v2-cal5x-agent-${runNonce}`;
  const requestedVerifierTag = `ale-v2-cal5x-verifier-${runNonce}`;
  const [imageTag, verifierImageTag] = await Promise.all([
    buildOrderV2TaskImage(root, { imageTag: requestedAgentTag, localBaseImageOverride: params.localBaseImageOverride }),
    buildOrderV2VerifierImage(root, { imageTag: requestedVerifierTag, localBaseImageOverride: params.localBaseImageOverride }),
  ]);

  const results: Array<{ metadata: OrderV2RunMetadata; runDir: string; failedItems: unknown[] }> = new Array(runs);
  let demoResult: { metadata: OrderV2RunMetadata; runDir: string; failedItems: unknown[] } | null = null;
  let nextIdx = 0;
  try {
    await Promise.all(
      Array.from({ length: parallel }, async () => {
        while (true) {
          const i = nextIdx;
          nextIdx += 1;
          if (i >= totalUnits) break;
          if (i < runs) {
            results[i] = await executeOrderV2SingleRun({
              taskDir: root,
              developmentOnly: params.developmentOnly,
              imageTag,
              verifierImageTag,
              runIndex: i + 1,
              runId: `run_${String(i + 1).padStart(3, '0')}`,
              model: params.model,
              reasoningEffort: params.reasoningEffort,
              timeoutSec: params.timeoutSec,
            });
          } else {
            demoResult = await executeOrderV2SingleRun({
              taskDir: root,
              developmentOnly: params.developmentOnly,
              imageTag,
              verifierImageTag,
              runIndex: 1,
              runId: 'demo_run_01',
              model: params.demoModel || 'gpt-5.6-sol',
              reasoningEffort: params.reasoningEffort,
              timeoutSec: params.timeoutSec,
            });
          }
        }
      }),
    );
  } finally {
    if (!params.developmentOnly) await Promise.all([
      runAsyncCmd('docker', ['image', 'rm', requestedAgentTag], { timeoutMs: 30_000 }).catch(() => {}),
      runAsyncCmd('docker', ['image', 'rm', requestedVerifierTag], { timeoutMs: 30_000 }).catch(() => {}),
    ]);
  }

  if (params.developmentOnly) {
    const calibration = {...orderV2ExecutionFlags(true), run_count: results.length, results: results.map(result => ({
      run_id: result.metadata.run_id, reward: result.metadata.verifier.reward,
      tool_calls: result.metadata.tool_calls, trajectory_tokens: result.metadata.trajectory_tokens_cl100k_base_observable,
      environment_identity: result.metadata.environment_identity,
    }))};
    await writeFile(join(root, 'development-results.json'), JSON.stringify(calibration, null, 2) + '\n');
    return {calibration, results, ...(demoResult ? {demo_result: demoResult} : {})};
  }

  await ensureOrderV2TaskEvidence({ taskDir: root });
  const calibrationJson = JSON.parse(await readFile(join(root, 'evidence', 'calibration.json'), 'utf8'));

  return { calibration: calibrationJson, results, ...(demoResult ? { demo_result: demoResult } : {}) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let taskDir = '';
  let runs = 5;
  let parallel: number | undefined;
  let model: string | undefined;
  let withDemo = false;
  let demoModel = 'gpt-5.6-sol';
  let reasoningEffort: string | undefined;
  let localBase: string | undefined;
  let developmentOnly = false;
  let timeoutSec: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--task' && args[i + 1]) taskDir = args[++i]!;
    else if (a === '--runs' && args[i + 1]) runs = Number(args[++i]);
    else if (a === '--parallel' && args[i + 1]) parallel = Number(args[++i]);
    else if (a === '--model' && args[i + 1]) model = args[++i]!;
    else if (a === '--with-demo') withDemo = true;
    else if (a === '--demo-model' && args[i + 1]) demoModel = args[++i]!;
    else if (a === '--reasoning-effort' && args[i + 1]) reasoningEffort = args[++i]!;
    else if (a === '--development-only') developmentOnly = true;
    else if (a === '--local-base' && args[i + 1]) localBase = args[++i]!;
    else if (a === '--timeout-sec' && args[i + 1]) timeoutSec = Number(args[++i]);
  }
  if (!taskDir) {
    console.error(
      'Usage: bun projects/阿里ALE/scripts/order-v2-calibrate.ts --task <dir> [--runs 5] [--with-demo] [--parallel 5] [--development-only --local-base <existing-compatible-image>]',
    );
    process.exit(1);
  }
  const out = await runOrderV2Calibration5x({
    taskDir,
    runs,
    parallel,
    model,
    withDemo,
    demoModel,
    reasoningEffort,
    timeoutSec,
    localBaseImageOverride: localBase,
    developmentOnly,
  });
  console.log(JSON.stringify(out.calibration, null, 2));
}
