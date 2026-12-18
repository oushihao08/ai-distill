/**
 * 职责：定义《初牛业务需求规范》的核心数据结构、L0–L4 档位常量、Harbor `task.toml` 解析原语及文件安全校验工具。
 * 主要公开入口：`CHUNIU_TIERS`、`runAsyncCmd()`、`parseHarborTaskTomlTopArtifacts()`、`validateRewardTxtContent()`、`sha256Hex()`、`isSafeRelativePath()`。
 * 调用方：由同目录 `verify-task.ts`、`delivery.ts` 与 `batch-package.ts` 共同引用；仅显式调用 runAsyncCmd 时启动受超时与取消约束的子进程，无数据库操作。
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

export const CHUNIU_TIERS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
export type ChuniuTier = (typeof CHUNIU_TIERS)[number];

export const CHUNIU_MODEL_B = { model: 'gpt-6.3-astra', reasoning_effort: 'medium' } as const;

export function defaultChuniuRolloutEffort(model: string): string {
  return model === CHUNIU_MODEL_B.model ? CHUNIU_MODEL_B.reasoning_effort : 'high';
}
export const CHUNIU_FORBIDDEN_FILENAMES = new Set([
  '.git', '.DS_Store', '__MACOSX', '__pycache__', 'node_modules', '.venv',
]);
export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'ERROR';
export interface ChuniuCheckRecord {
  check_id: string;
  task_id: string;
  tier: ChuniuTier;
  version_or_hash: string;
  scope: string;
  execution_mode: 'static' | 'dynamic_env' | 'trajectory_audit';
  expected: string;
  observed: string;
  status: CheckStatus;
  evidence_path: string;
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
 * 从 Harbor `task.toml` 顶层（首个 `[section]` 之前）提取 `artifacts = [...]` 字符串列表。
 */
export function parseHarborTaskTomlTopArtifacts(tomlText: string): string[] {
  const strippedComments = tomlText
    .split(/\r?\n/)
    .map((line) => {
      let inStr = false;
      let quote = '';
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if ((ch === '"' || ch === "'") && line[i - 1] !== '\\') {
          if (!inStr) {
            inStr = true;
            quote = ch;
          } else if (quote === ch) {
            inStr = false;
          }
        } else if (ch === '#' && !inStr) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');

  const firstSectionIdx = strippedComments.search(/^\s*\[[^\]]+\]/m);
  const topBlock = firstSectionIdx >= 0 ? strippedComments.slice(0, firstSectionIdx) : strippedComments;
  const match = /^\s*artifacts\s*=\s*\[([\s\S]*?)\]/m.exec(topBlock);
  if (!match || match[1] === undefined) return [];

  const items: string[] = [];
  const strRe = /"((?:\\.|[^"\\])*)"|'([^']*)'/g;
  let m: RegExpExecArray | null;
  while ((m = strRe.exec(match[1])) !== null) {
    const val = (m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] ?? '').trim();
    if (val) items.push(val);
  }
  return items;
}

/**
 * 规范 2.3 第 5 条：`reward.txt` 必须仅为单个合法有限数值，严禁混入说明文字。
 */
export function validateRewardTxtContent(rawText: string): { ok: boolean; value: number | null; reason?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, value: null, reason: 'reward.txt 为空' };
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return { ok: false, value: null, reason: `reward.txt 必须为单个纯数值，实测含非数值内容: ${JSON.stringify(trimmed.slice(0, 60))}` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, value: null, reason: 'reward.txt 数值非有限浮点数' };
  }
  return { ok: true, value: num };
}
