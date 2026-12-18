/** ALE Agent、Verifier 与软件移除对照镜像的构建入口；仅在同一 Colima daemon 上借用 VM 的 BuildKit。 */
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, basename, join, relative, resolve, sep } from 'node:path';
import { runAsyncCmd, type AsyncCmdOptions, type AsyncCmdResult } from './contracts';

/** 与 Docker CLI 对齐：显式 context > 显式 host > 当前 context。 */
async function activeEndpoint(env: NodeJS.ProcessEnv, inspect: typeof runAsyncCmd): Promise<AsyncCmdResult> {
  const context = env.DOCKER_CONTEXT?.trim();
  const host = env.DOCKER_HOST?.trim();
  if (!context && host) return { status: 0, stdout: host, stderr: '', timedOut: false, aborted: false };
  return inspect('docker', ['context', 'inspect', ...(context ? [context] : []),
    '--format', '{{.Endpoints.docker.Host}}'], { timeoutMs: 5000, env });
}

function requireEndpoint(result: AsyncCmdResult): string {
  const host = result.status === 0 ? result.stdout.trim() : '';
  if (!host) throw new Error('无法确定本次 Docker endpoint');
  return host;
}

export async function resolveActiveDockerHostAsync(
  env: NodeJS.ProcessEnv = process.env,
  inspect: typeof runAsyncCmd = runAsyncCmd,
): Promise<string> {
  return requireEndpoint(await activeEndpoint(env, inspect));
}

export async function runAleDockerBuild(
  command: string, args: readonly string[], options: AsyncCmdOptions = {},
  runner: typeof runAsyncCmd = runAsyncCmd, platform: NodeJS.Platform = process.platform,
): Promise<AsyncCmdResult> {
  if (command !== 'docker' || args[0] !== 'build' || platform !== 'darwin') return runner(command, args, options);
  const deadline = options.timeoutMs && options.timeoutMs > 0 ? Date.now() + options.timeoutMs : Infinity;
  async function invoke(cmd: string, argv: readonly string[], probe = false): Promise<AsyncCmdResult> {
    const remaining = deadline - Date.now();
    if (options.signal?.aborted || remaining <= 0) {
      return { status: options.signal?.aborted ? null : 124, stdout: '', stderr: options.signal?.aborted ? 'aborted' : 'timeout',
        aborted: Boolean(options.signal?.aborted), timedOut: !options.signal?.aborted };
    }
    const budget = Math.min(remaining, probe ? 5000 : Infinity);
    return runner(cmd, argv, { ...options, timeoutMs: Number.isFinite(budget) ? budget : undefined });
  }
  const hostPlugin = await invoke('docker', ['buildx', 'version'], true);
  if (hostPlugin.aborted || hostPlugin.timedOut) return hostPlugin;
  if (hostPlugin.status === 0) return invoke(command, args);
  const env = options.env ?? process.env;
  const endpointProbe = await activeEndpoint(env, (cmd, argv) => invoke(cmd, argv, true));
  if (endpointProbe.timedOut || endpointProbe.aborted) return endpointProbe;
  const endpoint = requireEndpoint(endpointProbe);
  const home = homedir();
  const match = /^unix:\/\/(\/[^?#]*)$/.exec(endpoint);
  const socket = match?.[1];
  const profileDir = socket && dirname(socket);
  if (!socket || !profileDir || dirname(profileDir) !== join(home, '.colima') || basename(socket) !== 'docker.sock') {
    return invoke(command, args);
  }
  const profile = basename(profileDir);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) throw new Error('无效的 Colima profile');
  const vm = ['ssh', '--profile', profile, '--'];
  const engine = ['docker', '--host', 'unix:///var/run/docker.sock'];
  const id = ['info', '--format', '{{.ID}}'];
  const [hostId, guestId, guestPlugin] = await Promise.all([
    invoke('docker', id, true), invoke('colima', [...vm, ...engine, ...id], true),
    invoke('colima', [...vm, ...engine, 'buildx', 'version'], true),
  ]);
  const failed = [hostId, guestId, guestPlugin].find(result => result.timedOut || result.aborted);
  if (failed) return failed;
  if (hostId.status !== 0 || guestId.status !== 0 || !hostId.stdout.trim() ||
      hostId.stdout.trim() !== guestId.stdout.trim()) throw new Error('Colima 与宿主 Docker daemon 身份不一致或无法核实');
  if (guestPlugin.status !== 0) throw new Error('宿主与选定 Colima VM 均没有可用 Buildx');
  const contextArg = args.at(-1);
  if (!contextArg || contextArg === '-') throw new Error('Colima 构建需要本机共享目录上下文');
  const context = await realpath(resolve(options.cwd ?? process.cwd(), contextArg));
  const local = relative(home, context);
  if (!local || local === '..' || local.startsWith('..' + sep)) throw new Error('构建上下文不在 Colima 共享家目录下');
  const accessible = await invoke('colima', [...vm, 'test', '-d', context], true);
  if (accessible.status !== 0) {
    if (accessible.aborted || accessible.timedOut) return accessible;
    throw new Error('Colima VM 无法读取共享构建上下文');
  }
  return invoke('colima', [...vm, ...engine, 'buildx', 'build', '--builder', 'default', '--load',
    ...args.slice(1, -1), context]);
}
