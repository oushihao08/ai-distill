#!/usr/bin/env bun
/**
 * 职责：ALE 正式订单（Harbor v2.0）标准隔离单容器 Stdio MCP 桥接服务（`ale_container`），及固定头部+环形真尾部流式 UTF-8 安全截断器。
 * 主要公开入口：
 *   - CLI（`import.meta.main`）：由宿主机 `codex exec` 通过 `-c mcp_servers.ale_container=...` 启动，命令行仅接受唯一锁定的容器名 `ale-run-<uuid>`。
 *   - 纯函数导出：`MAX_OUTPUT_BYTES`、`MAX_SPILL_BYTES`、`alignUtf8Head()`、`alignUtf8Tail()`、`createHeadTailCollector()`、`truncateUtf8Buffer()`。
 * 安全边界：模型沙盒内零 `docker` CLI、零 `docker.sock`、零宿主机 shell；本桥在进程内存锁死单一 `--network none` 容器 ID，仅通过参数数组调用 `docker exec -i -w /workspace <containerId> bash -lc <command>`，拒绝任何容器切换或宿主机命令执行。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/** 使用创建容器时冻结的 endpoint，防止 Agent 子进程继承的 context 将 exec 路由至另一 daemon。 */
export function frozenDockerBridgeEnv(host: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  if (host) {
    result.DOCKER_HOST = host;
    delete result.DOCKER_CONTEXT;
  }
  return result;
}

export const MAX_OUTPUT_BYTES = 48 * 1024;
export const MAX_SPILL_BYTES = 8 * 1024 * 1024;
const MAX_TIMEOUT_SEC = 600;

/**
 * 裁掉头部 Buffer 末尾因字节截断产生的不完整 UTF-8 多字节序列，保证 `.toString('utf8')` 零 `U+FFFD` 乱码。
 */
export function alignUtf8Head(buf: Buffer): Buffer {
  if (buf.byteLength === 0) return buf;
  const minIdx = Math.max(0, buf.byteLength - 4);
  for (let i = buf.byteLength - 1; i >= minIdx; i -= 1) {
    const b = buf[i]!;
    if ((b & 0xc0) === 0x80) {
      continue;
    }
    let expectedLen = 1;
    if (b < 0x80) {
      expectedLen = 1;
    } else if ((b & 0xe0) === 0xc0) {
      expectedLen = 2;
    } else if ((b & 0xf0) === 0xe0) {
      expectedLen = 3;
    } else if ((b & 0xf8) === 0xf0) {
      expectedLen = 4;
    } else {
      return buf.subarray(0, i);
    }
    const available = buf.byteLength - i;
    if (expectedLen > 1 && available < expectedLen) {
      return buf.subarray(0, i);
    }
    return buf;
  }
  return buf.subarray(0, minIdx);
}

/**
 * 跳过尾部 Buffer 开头孤立的 UTF-8 延续字节（`0x80..0xbf`），对齐至首个完整字符边界。
 */
export function alignUtf8Tail(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return start === 0 ? buf : buf.subarray(start);
}

export interface HeadTailCollectorOptions {
  maxBytes?: number;
  headBytes?: number;
  tailBytes?: number;
  maxSpillBytes?: number;
}

export interface HeadTailFinalizedOutput {
  text: string;
  truncated: boolean;
  totalBytes: number;
  omittedBytes: number;
}

/**
 * 按 Buffer 流式维护固定头部（默认 `0.65 * maxBytes`）+ 滑动环形真尾部（默认 `0.30 * maxBytes`）+ 总字节数，
 * 无论命令输出超 `128KiB` 还是数 `MiB`，始终完整保留真实末尾输出并严格对齐 UTF-8 多字节字符边界。
 */
export function createHeadTailCollector(options: HeadTailCollectorOptions = {}) {
  const maxBytes = Math.max(64, Math.trunc(options.maxBytes ?? MAX_OUTPUT_BYTES));
  const headBytes = Math.max(1, Math.min(maxBytes, Math.trunc(options.headBytes ?? Math.floor(maxBytes * 0.65))));
  const tailBytes = Math.max(1, Math.min(maxBytes, Math.trunc(options.tailBytes ?? Math.floor(maxBytes * 0.30))));
  const maxSpillBytes = Math.max(maxBytes, Math.trunc(options.maxSpillBytes ?? MAX_SPILL_BYTES));

  const prefixBuf = Buffer.allocUnsafe(maxBytes);
  let prefixLen = 0;

  const tailRing = Buffer.allocUnsafe(tailBytes);
  let ringPos = 0;
  let ringFilled = 0;

  let totalBytes = 0;
  const spillChunks: Buffer[] = [];
  let spillBytes = 0;
  let spillOverflowed = false;

  return {
    push(chunk: Buffer | Uint8Array | string): void {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const len = buf.byteLength;
      if (len === 0) return;

      totalBytes += len;

      if (prefixLen < maxBytes) {
        const copyLen = Math.min(len, maxBytes - prefixLen);
        buf.copy(prefixBuf, prefixLen, 0, copyLen);
        prefixLen += copyLen;
      }

      if (len >= tailBytes) {
        buf.copy(tailRing, 0, len - tailBytes, len);
        ringPos = 0;
        ringFilled = tailBytes;
      } else {
        const firstCopy = Math.min(len, tailBytes - ringPos);
        buf.copy(tailRing, ringPos, 0, firstCopy);
        if (firstCopy < len) {
          buf.copy(tailRing, 0, firstCopy, len);
        }
        ringPos = (ringPos + len) % tailBytes;
        ringFilled = Math.min(tailBytes, ringFilled + len);
      }

      if (!spillOverflowed) {
        if (spillBytes + len <= maxSpillBytes) {
          spillChunks.push(Buffer.from(buf));
          spillBytes += len;
        } else {
          spillChunks.length = 0;
          spillBytes = 0;
          spillOverflowed = true;
        }
      }
    },

    getTotalBytes(): number {
      return totalBytes;
    },

    isTruncated(): boolean {
      return totalBytes > maxBytes;
    },

    getSpillBuffer(): Buffer | null {
      if (totalBytes <= maxBytes || spillOverflowed || spillChunks.length === 0) {
        return null;
      }
      return spillChunks.length === 1 ? spillChunks[0]! : Buffer.concat(spillChunks, spillBytes);
    },

    finalize(savedLogPath?: string | null): HeadTailFinalizedOutput {
      if (totalBytes <= maxBytes) {
        const clean = alignUtf8Head(prefixBuf.subarray(0, prefixLen));
        return {
          text: clean.toString('utf8'),
          truncated: false,
          totalBytes,
          omittedBytes: 0,
        };
      }

      const rawHead = prefixBuf.subarray(0, Math.min(headBytes, prefixLen));
      const rawTail =
        ringFilled < tailBytes
          ? tailRing.subarray(0, ringFilled)
          : ringPos === 0
            ? tailRing.subarray(0, tailBytes)
            : Buffer.concat([tailRing.subarray(ringPos, tailBytes), tailRing.subarray(0, ringPos)], tailBytes);

      const headAligned = alignUtf8Head(rawHead);
      const tailAligned = alignUtf8Head(alignUtf8Tail(rawTail));
      const omittedBytes = Math.max(1, totalBytes - headAligned.byteLength - tailAligned.byteLength);
      const marker = savedLogPath
        ? `...[truncated ${omittedBytes} bytes; full output saved to ${savedLogPath}]...`
        : `...[truncated ${omittedBytes} bytes]...`;

      return {
        text: `${headAligned.toString('utf8')}\n${marker}\n${tailAligned.toString('utf8')}`,
        truncated: true,
        totalBytes,
        omittedBytes,
      };
    },
  };
}

export function truncateUtf8Buffer(
  input: Buffer | Uint8Array | string,
  maxBytes = MAX_OUTPUT_BYTES,
  savedLogPath?: string | null,
): string {
  const collector = createHeadTailCollector({ maxBytes });
  collector.push(input);
  return collector.finalize(savedLogPath).text;
}

export function buildLockedContainerExecArgs(params: {
  workdir: string;
  containerId: string;
  command: string;
  timeoutSec: number;
}): { args: string[]; clampedSec: number; hostGuardMs: number } {
  const clampedSec = Math.max(5, Math.min(MAX_TIMEOUT_SEC, Math.trunc(params.timeoutSec || 180)));
  const hostGuardMs = (clampedSec + 6) * 1000;
  const inContainerScript = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 5s ${clampedSec}s bash -lc "$1"; else exec bash -lc "$1"; fi`;
  return {
    args: ['exec', '-i', '-w', params.workdir, params.containerId, 'bash', '-c', inContainerScript, 'ale_container_exec', params.command],
    clampedSec,
    hostGuardMs,
  };
}

function resolveDockerBin(): string {
  const candidates = [
    process.env.ALE_DOCKER_BIN,
    '/opt/homebrew/bin/docker',
    join(homedir(), '.local', 'bin', 'docker'),
    '/usr/local/bin/docker',
    '/usr/bin/docker',
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'docker';
}

function saveSpillLogToContainer(params: {
  dockerBin: string;
  containerId: string;
  workdir: string;
  childEnv: NodeJS.ProcessEnv;
  targetPath: string;
  payload: Buffer;
}): Promise<boolean> {
  if (!/^\/(?:workspace\/)?tmp\/\.ale_cmd_\d+_(?:stdout|stderr)\.log$/.test(params.targetPath)) {
    return Promise.resolve(false);
  }
  const targetDir = params.targetPath.startsWith('/workspace/tmp/') ? '/workspace/tmp' : '/tmp';
  return new Promise((resolveDone) => {
    const child = spawn(
      params.dockerBin,
      [
        'exec',
        '-i',
        '-w',
        params.workdir,
        params.containerId,
        'bash',
        '-lc',
        `mkdir -p ${targetDir} && cat > ${params.targetPath}`,
      ],
      {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: params.childEnv,
      },
    );
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(ok);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, 10_000);
    child.on('error', () => finish(false));
    child.stdin?.on('error', () => {});
    child.on('close', (code) => finish(code === 0));
    child.stdin?.end(params.payload);
  });
}

function startLockedContainerMcpServer(): void {
  const containerId = process.argv[2]?.trim() ?? '';
  if (!/^ale-run-[a-zA-Z0-9_-]{8,64}$/.test(containerId)) {
    process.stderr.write(`Invalid locked container ID: ${containerId}\n`);
    process.exit(2);
  }

  const workdir = process.argv[3]?.trim() || '/workspace';
  const dockerHostArg = process.argv[4]?.trim() || '';
  const dockerBin = resolveDockerBin();
  let cmdSeq = 0;

  const runInLockedContainer = (
    command: string,
    timeoutSec: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> => {
    const seq = ++cmdSeq;
    const { args: execArgs, hostGuardMs } = buildLockedContainerExecArgs({
      workdir,
      containerId,
      command,
      timeoutSec,
    });
    const childEnv = frozenDockerBridgeEnv(dockerHostArg);

    return new Promise((resolveRun) => {
      const child = spawn(dockerBin, execArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      const stdoutCollector = createHeadTailCollector({ maxBytes: MAX_OUTPUT_BYTES, maxSpillBytes: MAX_SPILL_BYTES });
      const stderrCollector = createHeadTailCollector({ maxBytes: MAX_OUTPUT_BYTES, maxSpillBytes: MAX_SPILL_BYTES });
      let timedOut = false;
      let done = false;

      const finish = async (exitCode: number) => {
        if (done) return;
        done = true;
        clearTimeout(timer);

        let stdoutSavedPath: string | null = null;
        const stdoutSpill = stdoutCollector.getSpillBuffer();
        if (stdoutSpill) {
          const target = `/tmp/.ale_cmd_${seq}_stdout.log`;
          if (
            await saveSpillLogToContainer({
              dockerBin,
              containerId,
              workdir,
              childEnv,
              targetPath: target,
              payload: stdoutSpill,
            })
          ) {
            stdoutSavedPath = target;
          }
        }

        let stderrSavedPath: string | null = null;
        const stderrSpill = stderrCollector.getSpillBuffer();
        if (stderrSpill) {
          const target = `/tmp/.ale_cmd_${seq}_stderr.log`;
          if (
            await saveSpillLogToContainer({
              dockerBin,
              containerId,
              workdir,
              childEnv,
              targetPath: target,
              payload: stderrSpill,
            })
          ) {
            stderrSavedPath = target;
          }
        }

        resolveRun({
          exitCode,
          stdout: stdoutCollector.finalize(stdoutSavedPath).text,
          stderr: stderrCollector.finalize(stderrSavedPath).text,
          timedOut,
        });
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutCollector.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrCollector.push(chunk);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      }, hostGuardMs);

      child.on('error', (err) => {
        stderrCollector.push(`\nale_container error: ${err.message}`);
        void finish(1);
      });
      child.on('close', (code) => {
        if (code === 124 || code === 137) {
          if (code === 124) timedOut = true;
        }
        void finish(timedOut ? 124 : (code ?? 1));
      });
    });
  };

  const sendJson = (msg: Record<string, unknown>) => {
    process.stdout.write(JSON.stringify(msg) + '\n');
  };

  const tools = [
    {
      name: 'run_shell',
      description:
        'Execute a shell command inside the isolated offline ALE Linux sandbox at /workspace. Keep every deliverable in /workspace/submission.',
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command string executed inside /workspace in the isolated container.',
          },
          timeout_seconds: {
            type: 'number',
            description: 'Optional command timeout in seconds (5 to 600, default 180).',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  ];

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: any;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    const id = req?.id;
    const method = req?.method;

    if (method === 'initialize') {
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: req?.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ale_container', version: '1.0.0' },
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || id === undefined) {
      return;
    }
    if (method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = req?.params?.name;
      const args = req?.params?.arguments ?? {};
      const commandText =
        typeof args.command === 'string'
          ? args.command
          : typeof args.cmd === 'string'
            ? args.cmd
            : undefined;
      if ((toolName !== 'run_shell' && toolName !== 'container_bash') || typeof commandText !== 'string') {
        sendJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Only run_shell(command, timeout_seconds?) is supported.' },
        });
        return;
      }
      const timeoutVal = Number(args.timeout_seconds ?? args.timeout_sec ?? 180);
      const res = await runInLockedContainer(commandText, Number.isFinite(timeoutVal) ? timeoutVal : 180);
      let body = `Exit code: ${res.exitCode}${res.timedOut ? ' (TIMED_OUT)' : ''}\n`;
      if (res.stdout) {
        body += res.stdout;
        if (!body.endsWith('\n') && res.stderr) {
          body += '\n';
        }
      }
      if (res.stderr) {
        body += res.stderr;
      }
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: body }],
          structured_content: null,
        },
      });
      return;
    }
    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  });
}

const isMainModule =
  typeof import.meta.main === 'boolean'
    ? import.meta.main
    : Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (isMainModule) {
  startLockedContainerMcpServer();
}
