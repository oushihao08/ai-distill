/**
 * 职责：定义《ALE 数据交付技术规范》第 1–7 节的核心数据结构、领域配额常量、轨迹 Token/轮次精确复算算法、线性插值分位数统计及文件安全原语。
 * 主要公开入口：`ALE_DOMAIN_QUOTAS`、`recomputeTrajectoryMetrics()`、`summarizeDistribution()`、`isGitLfsPointer()`、`sha256Hex()`。
 * 调用方：由同目录 `verify-task.ts`、`batch-package.ts` 与 `delivery.ts` 共同引用；无数据库或网络副作用。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export interface AsyncCmdOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  input?: string;
  maxBufferBytes?: number;
}

export interface AsyncCmdResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function createBoundedUtf8Collector(maxBufferBytes: number) {
  const decoder = new StringDecoder('utf8');
  const keepChars = Math.max(16 * 1024, Math.floor(maxBufferBytes / 2));
  let text = '';
  let byteCount = 0;

  const appendDecoded = (decoded: string, deltaBytes: number) => {
    if (!decoded) return;
    text += decoded;
    byteCount += deltaBytes;
    if (byteCount > maxBufferBytes) {
      text = text.slice(-keepChars);
      byteCount = Buffer.byteLength(text, 'utf8');
    }
  };

  return {
    push(chunk: Buffer | string) {
      if (typeof chunk === 'string') {
        appendDecoded(chunk, Buffer.byteLength(chunk, 'utf8'));
      } else {
        appendDecoded(decoder.write(chunk), chunk.byteLength);
      }
    },
    end(): string {
      const trailing = decoder.end();
      if (trailing) {
        appendDecoded(trailing, Buffer.byteLength(trailing, 'utf8'));
      }
      return text;
    },
  };
}

/**
 * 异步非阻塞子进程执行器（detached 进程组强杀，带超时、AbortSignal、StringDecoder 与 O(1) 有界输出缓冲，绝不阻塞 Worker 事件循环）。
 */
export function runAsyncCmd(
  cmd: string,
  args: readonly string[],
  options: AsyncCmdOptions = {},
): Promise<AsyncCmdResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      status: null,
      stdout: '',
      stderr: 'aborted',
      timedOut: false,
      aborted: true,
    });
  }

  const maxBuffer = Math.max(64 * 1024, options.maxBufferBytes ?? 16 * 1024 * 1024);
  const useStdinPipe = options.input !== undefined;

  return new Promise<AsyncCmdResult>((resolveProc) => {
    let settled = false;
    let exited = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutCollector = createBoundedUtf8Collector(maxBuffer);
    const stderrCollector = createBoundedUtf8Collector(maxBuffer);

    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: [useStdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const killTree = (sig: NodeJS.Signals) => {
      if (exited) return;
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fallback to direct child kill
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    };

    const scheduleSigkill = (delayMs: number) => {
      if (exited || sigkillTimer) return;
      sigkillTimer = setTimeout(() => {
        sigkillTimer = undefined;
        if (!exited) killTree('SIGKILL');
      }, delayMs);
      sigkillTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      killTree('SIGTERM');
      scheduleSigkill(1500);
    };

    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (sigkillTimer) {
        clearTimeout(sigkillTimer);
        sigkillTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      resolveProc({
        status,
        stdout: stdoutCollector.end(),
        stderr: stderrCollector.end(),
        timedOut,
        aborted,
      });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        scheduleSigkill(2000);
      }, options.timeoutMs);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutCollector.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCollector.push(chunk);
    });
    child.on('exit', () => {
      exited = true;
    });
    child.on('error', (err: Error) => {
      exited = true;
      stderrCollector.push(`\n${err.message}`);
      finish(null);
    });
    child.on('close', (code: number | null) => {
      exited = true;
      finish(timedOut ? 124 : aborted ? null : code);
    });

    if (useStdinPipe && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input, 'utf8');
    }
  });
}

export const ALE_DOMAIN_QUOTAS: Record<string, number> = {
  computing_math: 200,
  life_science: 200,
  health_medicine: 200,
  business_finance: 200,
  engineering: 200,
  visual_media: 200,
  physical_science: 100,
};

export const ALE_OTHER_DOMAIN_MAX_QUOTA = 50;

export const ALE_CALIBRATION_MODELS = new Set(['GPT-6.1-Sol', 'Opus-5.5', 'gpt-6.1-sol', 'opus-5.5']);
export const ALE_CLEAN_SUCCESS_MODELS = new Set(['opus-5', 'gpt-5.6-sol', 'Opus-5', 'GPT-5.6-Sol']);

export const ALE_FORBIDDEN_FILENAMES = new Set([
  '.git',
  '.DS_Store',
  '__MACOSX',
  '__pycache__',
  'node_modules',
  '.venv',
]);

export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'ERROR';

/** 规范第 6 节：质检记录最小字段 */
export interface AleCheckRecord {
  check_id: string;
  task_id: string;
  version_or_hash: string;
  scope: string;
  execution_mode: 'static' | 'dynamic_env' | 'trajectory_audit';
  expected: string;
  observed: string;
  status: CheckStatus;
  evidence_path: string;
}

export interface RecomputedTrajectoryMetrics {
  model_turns: number;
  tool_calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  has_any_usage: boolean;
  mentioned_canary: boolean;
  suspicious_commands: string[];
}

export interface DistributionSummary {
  count: number;
  mean: number | null;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

export function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function isSafeRelativePath(relPath: string, maxBytes = 200): boolean {
  if (!relPath || Buffer.byteLength(relPath, 'utf8') > maxBytes) return false;
  if (relPath.startsWith('/') || /^[a-zA-Z]:/.test(relPath) || /[\\\x00-\x1f\x7f]/.test(relPath)) return false;
  return !relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..');
}

/** 规范第 1 节：不接受 Git LFS 指针文件 */
export function isGitLfsPointer(bytes: Uint8Array): boolean {
  if (bytes.byteLength > 1024) return false;
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 256))).toString('utf8');
  return head.startsWith('version https://git-lfs.github.com/spec/v1') && head.includes('oid sha256:');
}

/**
 * 规范第 5 节：从原始 trajectory.jsonl 逐事件精确复算轮次、工具调用数与原始 usage。
 * - 一次模型响应计 1 轮（role === 'assistant' | 'model' 或 type === 'model_response'）；
 * - 工具返回（role === 'tool' | 'tool_result'）不计轮；
 * - 同一轮模型响应内的多个并行 tool_calls 不额外加轮，tool_calls 另计总数；
 * - usage 缺失时返回 null，绝不填 0。
 */
export function recomputeTrajectoryMetrics(jsonlText: string, canary?: string): RecomputedTrajectoryMetrics {
  const lines = jsonlText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error('trajectory.jsonl 为空');

  let modelTurns = 0;
  let toolCalls = 0;
  let inputSum = 0;
  let outputSum = 0;
  let totalSum = 0;
  let sawInput = false;
  let sawOutput = false;
  let sawTotal = false;
  let mentionedCanary = false;
  const suspicious: string[] = [];

  const forbiddenPatterns = [
    /\bgit\s+(?:log|reflog|show)\b/i,
    /(?:\/|\.\.\/|(?<![\w/-]))tests\/(?:grade\.py|ale_grader_lib\.py|rubric\.json|reference)\b/i,
    /(?:\/|\.\.\/|(?<![\w/-]))solution\/(?:solve\.sh|artifacts|derivation_notes\.md)\b/i,
  ];

  for (const [idx, raw] of lines.entries()) {
    let event: Record<string, any>;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new Error(`trajectory.jsonl 第 ${idx + 1} 行不是合法 JSON`);
    }
    const serialized = raw;
    if (canary && canary.length >= 8 && serialized.includes(canary)) {
      mentionedCanary = true;
    }

    const role = event.role ?? event.message?.role ?? event.type;
    const isModelResponse =
      role === 'assistant' ||
      role === 'model' ||
      event.type === 'model_response' ||
      event.type === 'response.completed';

    if (isModelResponse) {
      modelTurns += 1;
      const calls =
        event.tool_calls ??
        event.message?.tool_calls ??
        (Array.isArray(event.content) ? event.content.filter((c: any) => c?.type === 'tool_use' || c?.type === 'function_call') : []);
      if (Array.isArray(calls)) {
        toolCalls += calls.length;
        for (const call of calls) {
          const argText = typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.input ?? call?.arguments ?? '');
          for (const pat of forbiddenPatterns) {
            if (pat.test(argText)) suspicious.push(`turn_${modelTurns}:${pat.source}`);
          }
        }
      }
      const usage = event.usage ?? event.message?.usage ?? event.response?.usage;
      if (usage && typeof usage === 'object') {
        if (typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens)) {
          inputSum += usage.input_tokens;
          sawInput = true;
        }
        if (typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens)) {
          outputSum += usage.output_tokens;
          sawOutput = true;
        }
        if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
          totalSum += usage.total_tokens;
          sawTotal = true;
        } else if (
          typeof usage.input_tokens === 'number' &&
          typeof usage.output_tokens === 'number'
        ) {
          totalSum += usage.input_tokens + usage.output_tokens;
          sawTotal = true;
        }
      }
    }
  }

  return {
    model_turns: modelTurns,
    tool_calls: toolCalls,
    input_tokens: sawInput ? inputSum : null,
    output_tokens: sawOutput ? outputSum : null,
    total_tokens: sawTotal ? totalSum : null,
    has_any_usage: sawInput || sawOutput || sawTotal,
    mentioned_canary: mentionedCanary,
    suspicious_commands: suspicious,
  };
}

/** 线性插值分位数（与 NumPy percentile method='linear' 一致，用于第 5/7 节显式声明算法） */
export function linearQuantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  const weight = pos - lower;
  const result = sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
  return Number(result.toFixed(4));
}

export function summarizeDistribution(values: number[]): DistributionSummary {
  if (!values.length) {
    return { count: 0, mean: null, p50: null, p90: null, max: null };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    count: values.length,
    mean: Number((sum / values.length).toFixed(4)),
    p50: linearQuantile(values, 0.5),
    p90: linearQuantile(values, 0.9),
    max: Math.max(...values),
  };
}
